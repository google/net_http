use crate::{
    Error, Headers, Limits, Message,
    codec::{self, Decoder, FrameEvent},
    http1,
    model::{self, Effect, Event, State},
    transport::{Reader, Writer},
};
use bytes::Bytes;
use std::sync::{
    Arc, Mutex,
    atomic::{AtomicBool, Ordering},
};
use std::time::Duration;
use tokio::{
    io::AsyncWriteExt,
    sync::{OwnedSemaphorePermit, Semaphore, mpsc, oneshot, watch},
};

type Status = Option<Result<(), Error>>;
enum Stop {
    LocalClose(Result<(), Error>),
    Abort,
}
struct Shared {
    state: Mutex<State>,
    closing: AtomicBool,
    stop: watch::Sender<Option<Arc<Stop>>>,
    closed: watch::Sender<Status>,
    eof: watch::Sender<Status>,
}
impl Shared {
    fn transition(&self, event: Event) -> Vec<Effect> {
        model::step(&mut self.state.lock().unwrap(), event)
    }
    fn terminate(&self, result: Result<(), Error>) {
        self.transition(match result {
            Ok(()) => Event::ReceiveEof,
            Err(e) => Event::ReceiveError(e),
        });
    }
}
struct Owner(Arc<Shared>);
impl Drop for Owner {
    fn drop(&mut self) {
        self.0.stop.send_replace(Some(Arc::new(Stop::Abort)));
    }
}

#[derive(Clone)]
pub struct ConnectionControl {
    owner: Arc<Owner>,
    commands: mpsc::Sender<Command>,
    close_timeout: Duration,
}
impl ConnectionControl {
    pub(crate) fn is_closed(&self) -> bool {
        self.shared().closed.borrow().is_some()
    }
    pub(crate) fn request_abort(&self) {
        self.shared().stop.send_replace(Some(Arc::new(Stop::Abort)));
    }
    fn shared(&self) -> &Arc<Shared> {
        &self.owner.0
    }
    fn start_eof(&self) {
        if self
            .shared()
            .transition(Event::WriteEof)
            .contains(&Effect::QueueEof)
        {
            let sender = self.commands.clone();
            let shared = self.shared().clone();
            tokio::spawn(async move {
                if sender.send(Command::Eof).await.is_err() {
                    shared.eof.send_if_modified(|s| {
                        if s.is_none() {
                            *s = Some(Err(Error::Closed));
                            true
                        } else {
                            false
                        }
                    });
                }
            });
        }
    }
    pub async fn write_eof(&self) -> Result<(), Error> {
        self.start_eof();
        wait_status(self.shared().eof.subscribe()).await
    }
    /// Cleanup continues when the caller drops this future after it is polled.
    pub async fn close(&self) -> Result<(), Error> {
        if self.shared().closed.borrow().is_some() {
            return self.wait_closed().await;
        }
        if !self.shared().closing.swap(true, Ordering::AcqRel) {
            self.start_eof();
            let shared = self.shared().clone();
            let deadline = self.close_timeout;
            tokio::spawn(async move {
                let result = tokio::time::timeout(deadline, wait_status(shared.eof.subscribe()))
                    .await
                    .unwrap_or(Err(Error::Timeout));
                shared
                    .stop
                    .send_replace(Some(Arc::new(Stop::LocalClose(result))));
            });
        }
        self.wait_closed().await
    }
    pub async fn abort(&self) -> Result<(), Error> {
        self.shared().stop.send_replace(Some(Arc::new(Stop::Abort)));
        self.wait_closed().await
    }
    pub async fn wait_closed(&self) -> Result<(), Error> {
        wait_status(self.shared().closed.subscribe()).await
    }
}
async fn wait_status(mut receiver: watch::Receiver<Status>) -> Result<(), Error> {
    loop {
        if let Some(result) = receiver.borrow().clone() {
            return result;
        }
        receiver.changed().await.map_err(|_| Error::Closed)?;
    }
}

enum Command {
    Send {
        bytes: Bytes,
        _credit: OwnedSemaphorePermit,
        done: oneshot::Sender<Result<(), Error>>,
    },
    Eof,
}
pub struct SendHalf {
    control: ConnectionControl,
    budget: Arc<Semaphore>,
    limit: usize,
}
impl SendHalf {
    /// Success means the local transport flushed the frame, not peer receipt.
    pub async fn send(&mut self, message: Message) -> Result<(), Error> {
        let bytes = codec::encode(&message, self.limit)?;
        drop(message);
        let credit = self
            .budget
            .clone()
            .acquire_many_owned((bytes.len() + 64) as u32)
            .await
            .map_err(|_| Error::Closed)?;
        let slot = self
            .control
            .commands
            .reserve()
            .await
            .map_err(|_| Error::Closed)?;
        let (done, result) = oneshot::channel();
        {
            let mut state = self.control.shared().state.lock().unwrap();
            if self.control.shared().closing.load(Ordering::Acquire)
                || !model::step(&mut state, Event::SubmitSend).contains(&Effect::AcceptSend)
            {
                return Err(Error::Closed);
            }
            slot.send(Command::Send {
                bytes,
                _credit: credit,
                done,
            });
        }
        result.await.map_err(|_| Error::Closed)?
    }
    pub async fn write_eof(&mut self) -> Result<(), Error> {
        self.control.write_eof().await
    }
    pub fn control(&self) -> ConnectionControl {
        self.control.clone()
    }
}

struct ReceiveCredit {
    permit: OwnedSemaphorePermit,
    bytes: u64,
    shared: Arc<Shared>,
}
impl ReceiveCredit {
    fn shrink(&mut self, bytes: usize) {
        let excess = self.bytes as usize - bytes;
        drop(self.permit.split(excess));
        self.shared.transition(Event::Consume {
            bytes: excess as u64,
        });
        self.bytes = bytes as u64;
    }
}
impl Drop for ReceiveCredit {
    fn drop(&mut self) {
        self.shared.transition(Event::Consume { bytes: self.bytes });
    }
}
struct Incoming {
    message: Message,
    _credit: ReceiveCredit,
}
pub struct ReceiveHalf {
    control: ConnectionControl,
    messages: mpsc::Receiver<Incoming>,
}
impl ReceiveHalf {
    /// Cancel-safe: a pending receive never removes a message from the queue.
    pub async fn recv(&mut self) -> Result<Option<Message>, Error> {
        if let Some(incoming) = self.messages.recv().await {
            return Ok(Some(incoming.message));
        }
        match self
            .control
            .shared()
            .state
            .lock()
            .unwrap()
            .receive_terminal
            .clone()
        {
            Some(Ok(())) => Ok(None),
            Some(Err(error)) => Err(error),
            None => Err(Error::Closed),
        }
    }
    pub fn control(&self) -> ConnectionControl {
        self.control.clone()
    }
}

pub struct Connection {
    pub path: String,
    pub request_headers: Headers,
    send: SendHalf,
    receive: ReceiveHalf,
}
impl Connection {
    pub fn control(&self) -> ConnectionControl {
        self.send.control()
    }
    pub fn split(self) -> (SendHalf, ReceiveHalf) {
        (self.send, self.receive)
    }
    pub async fn send(&mut self, message: Message) -> Result<(), Error> {
        self.send.send(message).await
    }
    pub async fn recv(&mut self) -> Result<Option<Message>, Error> {
        self.receive.recv().await
    }
    pub async fn write_eof(&mut self) -> Result<(), Error> {
        self.send.write_eof().await
    }
    pub async fn close(&self) -> Result<(), Error> {
        self.send.control.close().await
    }
}

pub(crate) fn start(
    reader: Reader,
    writer: Writer,
    path: String,
    request_headers: Headers,
    limits: Limits,
    close_timeout: Duration,
) -> Connection {
    let (stop, stop_receiver) = watch::channel(None);
    let shared = Arc::new(Shared {
        state: Mutex::new(State::default()),
        closing: AtomicBool::new(false),
        stop,
        closed: watch::channel(None).0,
        eof: watch::channel(None).0,
    });
    let (commands, command_receiver) = mpsc::channel(limits.max_queued_messages);
    let (messages, message_receiver) = mpsc::channel(limits.max_queued_messages);
    let control = ConnectionControl {
        owner: Arc::new(Owner(shared.clone())),
        commands,
        close_timeout,
    };
    let send = SendHalf {
        control: control.clone(),
        budget: Arc::new(Semaphore::new(limits.write_buffer_bytes)),
        limit: limits.max_message_size,
    };
    let receive = ReceiveHalf {
        control: control.clone(),
        messages: message_receiver,
    };
    // Control frames use a separate bounded queue: a blocked application send
    // must not prevent the receive driver from making progress.
    let (pongs, pong_receiver) = mpsc::channel(8);
    tokio::spawn(drive(
        reader,
        writer,
        command_receiver,
        messages,
        pongs,
        pong_receiver,
        stop_receiver,
        shared,
        limits,
    ));
    Connection {
        path,
        request_headers,
        send,
        receive,
    }
}

async fn receive_loop(
    mut reader: Reader,
    messages: mpsc::Sender<Incoming>,
    pongs: mpsc::Sender<Bytes>,
    shared: Arc<Shared>,
    limits: Limits,
) -> Result<(), Error> {
    let budget = Arc::new(Semaphore::new(limits.receive_buffer_bytes));
    let mut decoder = Decoder::new(limits.max_message_size);
    loop {
        // Reserve space for an entire message before starting its reassembly.
        let reserved = limits.max_message_size + 64;
        let permit = budget
            .clone()
            .acquire_many_owned(reserved as u32)
            .await
            .map_err(|_| Error::Closed)?;
        let effects = shared.transition(Event::Charge {
            bytes: reserved as u64,
            limit: limits.receive_buffer_bytes as u64,
        });
        debug_assert!(effects.is_empty());
        let mut credit = ReceiveCredit {
            permit,
            bytes: reserved as u64,
            shared: shared.clone(),
        };
        loop {
            match decoder.next_event()? {
                Some(FrameEvent::Message(message)) => {
                    credit.shrink(message.payload().len() + 64);
                    messages
                        .send(Incoming {
                            message,
                            _credit: credit,
                        })
                        .await
                        .map_err(|_| Error::Aborted)?;
                    break;
                }
                Some(FrameEvent::Ping(payload)) => {
                    // Never await a blocked outbound peer from the read loop.
                    if !shared.state.lock().unwrap().send_eof {
                        pongs
                            .try_send(codec::encode_frame(10, true, &payload))
                            .map_err(|_| Error::Limit)?;
                    }
                }
                Some(FrameEvent::Pong(_)) => {}
                None => match reader.read().await? {
                    Some(bytes) => decoder.feed(&bytes)?,
                    None => {
                        decoder.finish()?;
                        shared.terminate(Ok(()));
                        return Ok(());
                    }
                },
            }
        }
    }
}

async fn write_loop(
    mut writer: Writer,
    mut commands: mpsc::Receiver<Command>,
    mut pongs: mpsc::Receiver<Bytes>,
    shared: Arc<Shared>,
) -> Result<(), Error> {
    loop {
        tokio::select! {
            command = commands.recv() => match command {
                Some(Command::Send { bytes, _credit, done }) => {
                    let result = http1::write_chunk(&mut writer, &bytes).await;
                    let _ = done.send(result.clone());
                    result?;
                }
                Some(Command::Eof) => {
                    let result = async { writer.write_all(b"0\r\n\r\n").await?; writer.flush().await?; Ok(()) }.await;
                    shared.eof.send_replace(Some(result.clone()));
                    return result;
                }
                None => return Err(Error::Aborted),
            },
            Some(bytes) = pongs.recv() => http1::write_chunk(&mut writer, &bytes).await?,
        }
    }
}

#[allow(clippy::too_many_arguments)]
async fn drive(
    reader: Reader,
    writer: Writer,
    commands: mpsc::Receiver<Command>,
    messages: mpsc::Sender<Incoming>,
    pongs: mpsc::Sender<Bytes>,
    pong_receiver: mpsc::Receiver<Bytes>,
    mut stop: watch::Receiver<Option<Arc<Stop>>>,
    shared: Arc<Shared>,
    limits: Limits,
) {
    let receive = receive_loop(reader, messages, pongs, shared.clone(), limits);
    let send = write_loop(writer, commands, pong_receiver, shared.clone());
    let mut result = Ok(());
    {
        tokio::pin!(receive, send);
        let (mut received, mut sent) = (false, false);
        loop {
            if received && sent {
                break;
            }
            tokio::select! {
                r = &mut receive, if !received => { received = true; if r.is_err() { result = r; break; } }
                r = &mut send, if !sent => { sent = true; if r.is_err() { result = r; break; } }
                _ = stop.changed() => {
                    let reason = stop.borrow().clone();
                    match reason.as_deref() {
                        Some(Stop::LocalClose(r)) => { result = r.clone(); shared.terminate(r.clone()); }
                        _ => { shared.terminate(Err(Error::Aborted)); }
                    }
                    break;
                }
            }
        }
        shared.terminate(result.clone());
    } // Drop both I/O futures before announcing transport destruction.
    shared.transition(Event::Release);
    if shared.eof.borrow().is_none() {
        shared.eof.send_replace(Some(Err(Error::Closed)));
    }
    shared.closed.send_replace(Some(result));
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt, BufReader};

    fn run(test: impl std::future::Future<Output = ()>) {
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap()
            .block_on(async {
                tokio::time::timeout(Duration::from_secs(3), test)
                    .await
                    .unwrap();
            });
    }
    fn pair(close_timeout: Duration) -> (Connection, tokio::io::DuplexStream) {
        let (io, peer) = tokio::io::duplex(64);
        let (reader, writer) = crate::transport::split(BufReader::new(Box::new(io)));
        (
            start(
                reader,
                writer,
                "/".into(),
                vec![],
                Limits::default(),
                close_timeout,
            ),
            peer,
        )
    }

    #[test]
    fn submitted_send_survives_cancellation_without_interleaving() {
        run(async {
            let (connection, peer) = pair(Duration::from_millis(100));
            let control = connection.control();
            let (mut send, _receive) = connection.split();
            let first = Message::Binary(Bytes::from(vec![42; 4096]));
            assert!(
                tokio::time::timeout(Duration::from_millis(5), send.send(first.clone()))
                    .await
                    .is_err()
            );
            let second = Message::Text("next".into());
            let observed = tokio::spawn(async move {
                let mut input = http1::ChunkReader::new(BufReader::new(peer));
                let mut decoder = Decoder::new(8192);
                let mut messages = vec![];
                while let Some(bytes) = input.read().await.unwrap() {
                    decoder.feed(&bytes).unwrap();
                    while let Some(FrameEvent::Message(message)) = decoder.next_event().unwrap() {
                        messages.push(message);
                    }
                }
                decoder.finish().unwrap();
                messages
            });
            send.send(second.clone()).await.unwrap();
            send.write_eof().await.unwrap();
            assert_eq!(observed.await.unwrap(), [first, second]);
            // The peer drops TCP without an inbound HTTP EOF; this is an error,
            // but must not undo either completed outbound message.
            let _ = control.wait_closed().await;
        });
    }

    #[test]
    fn cancelled_close_keeps_cleanup_and_enforces_flush_deadline() {
        run(async {
            let (mut connection, _blocked_peer) = pair(Duration::from_millis(30));
            let control = connection.control();
            assert!(
                tokio::time::timeout(
                    Duration::from_millis(5),
                    connection.send(Message::Binary(Bytes::from(vec![7; 4096])))
                )
                .await
                .is_err()
            );
            assert!(
                tokio::time::timeout(Duration::from_millis(5), control.close())
                    .await
                    .is_err()
            );
            assert_eq!(control.wait_closed().await, Err(Error::Timeout));
            assert!(connection.recv().await.is_err());
        });
    }

    #[test]
    fn queued_message_precedes_sticky_protocol_failure() {
        run(async {
            let (mut connection, mut peer) = pair(Duration::from_millis(100));
            let data = codec::encode(&Message::Text("before error".into()), 1024).unwrap();
            let producer = tokio::spawn(async move {
                http1::write_chunk(&mut peer, &data).await.unwrap();
                http1::write_chunk(&mut peer, &[0x82, 3, 1]).await.unwrap();
                peer.write_all(b"0\r\n\r\n").await.unwrap();
                let mut sink = vec![];
                let _ = peer.read_to_end(&mut sink).await;
            });
            assert_eq!(
                connection.recv().await.unwrap(),
                Some(Message::Text("before error".into()))
            );
            let first = connection.recv().await.unwrap_err();
            assert!(matches!(first, Error::Protocol(_)));
            assert_eq!(connection.recv().await, Err(first.clone()));
            let _ = connection.close().await;
            assert_eq!(connection.recv().await, Err(first));
            producer.await.unwrap();
        });
    }
}
