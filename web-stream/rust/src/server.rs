use crate::{
    Connection, ConnectionControl, Error, Limits, connection, http1,
    transport::{self, Socket},
};
use std::{
    collections::HashMap,
    future::Future,
    net::SocketAddr,
    sync::{
        Arc, Mutex,
        atomic::{AtomicU64, Ordering},
    },
    time::Duration,
};
use tokio::{
    net::{TcpListener, ToSocketAddrs},
    sync::{Semaphore, watch},
    task::JoinSet,
};

#[derive(Clone)]
pub struct ServerOptions {
    pub limits: Limits,
    pub tls: Option<Arc<rustls::ServerConfig>>,
    pub max_connections: usize,
    pub open_timeout: Duration,
    pub close_timeout: Duration,
    pub shutdown_timeout: Duration,
    pub on_error: Option<Arc<dyn Fn(Error) + Send + Sync>>,
}
impl Default for ServerOptions {
    fn default() -> Self {
        Self {
            limits: Limits::default(),
            tls: None,
            max_connections: 1024,
            open_timeout: Duration::from_secs(10),
            close_timeout: Duration::from_secs(5),
            shutdown_timeout: Duration::from_secs(5),
            on_error: None,
        }
    }
}
#[derive(Clone)]
pub struct ServerHandle {
    stop: watch::Sender<bool>,
}
impl ServerHandle {
    /// Request shutdown from a handler without joining that same handler.
    pub fn shutdown(&self) {
        self.stop.send_replace(true);
    }
}
pub struct Server {
    listener: TcpListener,
    options: ServerOptions,
    stop: watch::Sender<bool>,
}
impl ServerOptions {
    pub async fn bind(&self, address: impl ToSocketAddrs) -> Result<Server, Error> {
        self.limits.validate()?;
        if self.max_connections == 0
            || self.max_connections > Semaphore::MAX_PERMITS
            || self.open_timeout.is_zero()
            || self.close_timeout.is_zero()
        {
            return Err(Error::Configuration(
                "connection cap and I/O timeouts must be positive".into(),
            ));
        }
        Ok(Server {
            listener: TcpListener::bind(address).await?,
            options: self.clone(),
            stop: watch::channel(false).0,
        })
    }
}
impl Server {
    pub fn local_addr(&self) -> Result<SocketAddr, Error> {
        Ok(self.listener.local_addr()?)
    }
    pub fn handle(&self) -> ServerHandle {
        ServerHandle {
            stop: self.stop.clone(),
        }
    }

    pub async fn run<H, F>(self, handler: H) -> Result<(), Error>
    where
        H: Fn(Connection) -> F + Send + Sync + 'static,
        F: Future<Output = Result<(), Error>> + Send + 'static,
    {
        let handler = Arc::new(handler);
        let registry = Arc::new(Mutex::new(HashMap::<u64, ConnectionControl>::new()));
        let ids = AtomicU64::new(0);
        let permits = Arc::new(Semaphore::new(self.options.max_connections));
        let mut tasks = JoinSet::new();
        let mut stop = self.stop.subscribe();
        let mut listen_result = Ok(());
        loop {
            registry
                .lock()
                .unwrap()
                .retain(|_, control| !control.is_closed());
            if *stop.borrow() {
                break;
            }
            tokio::select! {
                _ = stop.changed() => break,
                Some(outcome) = tasks.join_next(), if !tasks.is_empty() => {
                    if let Err(error) = outcome { report(&self.options, Error::Io(error.to_string().into())); }
                }
                accepted = self.listener.accept() => {
                    let (tcp, _) = match accepted {
                        Ok(pair) => pair,
                        Err(error) => { listen_result = Err(error.into()); break; }
                    };
                    let Ok(permit) = permits.clone().try_acquire_owned() else { drop(tcp); continue; };
                    let options = self.options.clone();
                    let handler = handler.clone();
                    let registry = registry.clone();
                    let id = ids.fetch_add(1, Ordering::Relaxed);
                    let mut stop = self.stop.subscribe();
                    tasks.spawn(async move {
                        let _permit = permit;
                        let open = tokio::time::timeout(options.open_timeout, async {
                            tcp.set_nodelay(true)?;
                            let socket: Socket = match &options.tls {
                                Some(config) => Box::new(tokio_rustls::TlsAcceptor::from(config.clone()).accept(tcp).await
                                    .map_err(|e| Error::Tls(e.to_string().into()))?),
                                None => Box::new(tcp),
                            };
                            http1::server(socket).await
                        });
                        let opened = tokio::select! {
                            _ = stop.changed() => return,
                            result = open => result.unwrap_or(Err(Error::Timeout)),
                        };
                        let (io, path, headers) = match opened {
                            Ok(opened) => opened,
                            Err(error) => { report(&options, error); return; }
                        };
                        let (reader, writer) = transport::split(io);
                        let connection = connection::start(reader, writer, path, headers,
                            options.limits.clone(), options.close_timeout);
                        let control = connection.control();
                        registry.lock().unwrap().insert(id, control.clone());
                        // RAII removal also runs when a handler panics/is cancelled.
                        let _registration = Registration { id, registry };
                        if *stop.borrow() { let _ = control.close().await; return; }
                        if let Err(error) = handler(connection).await { report(&options, error); }
                        if let Err(error) = control.close().await { report(&options, error); }
                    });
                }
            }
        }
        self.stop.send_replace(true);
        drop(self.listener);
        let controls: Vec<_> = registry.lock().unwrap().values().cloned().collect();
        let mut cleanup = JoinSet::new();
        for control in controls {
            cleanup.spawn(async move { control.close().await });
        }
        let drained = tokio::time::timeout(self.options.shutdown_timeout, async {
            while tasks.join_next().await.is_some() {}
        })
        .await;
        if drained.is_err() {
            tasks.abort_all();
            while tasks.join_next().await.is_some() {}
        }
        // Handshakes may have completed during shutdown. Join their transports
        // too, including handlers that panicked or were aborted by the grace deadline.
        let late_controls: Vec<_> = registry.lock().unwrap().values().cloned().collect();
        for control in late_controls {
            cleanup.spawn(async move { control.close().await });
        }
        while let Some(result) = cleanup.join_next().await {
            match result {
                Ok(Err(error)) => report(&self.options, error),
                Err(error) => report(&self.options, Error::Io(error.to_string().into())),
                _ => {}
            }
        }
        listen_result
    }
}
struct Registration {
    id: u64,
    registry: Arc<Mutex<HashMap<u64, ConnectionControl>>>,
}
impl Drop for Registration {
    fn drop(&mut self) {
        if let Some(control) = self.registry.lock().unwrap().get(&self.id)
            && !control.is_closed()
        {
            control.request_abort();
        }
    }
}
fn report(options: &ServerOptions, error: Error) {
    if let Some(callback) = &options.on_error {
        callback(error);
    }
}
