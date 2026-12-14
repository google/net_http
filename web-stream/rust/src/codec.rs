//! Incremental web-stream framing, independent of HTTP and the executor.
use crate::{Error, Message};
use bytes::{Buf, Bytes, BytesMut};

#[derive(Debug, PartialEq, Eq)]
pub enum FrameEvent {
    Message(Message),
    Ping(Bytes),
    Pong(Bytes),
}

pub struct Decoder {
    input: BytesMut,
    partial: Option<(u8, BytesMut)>,
    limit: usize,
    failed: bool,
}

impl Decoder {
    pub fn new(limit: usize) -> Self {
        Self {
            input: BytesMut::new(),
            partial: None,
            limit,
            failed: false,
        }
    }

    /// The transport must bound input batches; this method copies one batch.
    pub fn feed(&mut self, data: &[u8]) -> Result<(), Error> {
        if self.failed {
            return Err(Error::Closed);
        }
        let capacity = self.limit.checked_add(16 * 1024 + 10).ok_or(Error::Limit)?;
        if self
            .input
            .len()
            .checked_add(data.len())
            .is_none_or(|n| n > capacity)
        {
            self.failed = true;
            return Err(Error::Limit);
        }
        self.input.extend_from_slice(data);
        Ok(())
    }

    pub fn next_event(&mut self) -> Result<Option<FrameEvent>, Error> {
        if self.failed {
            return Err(Error::Closed);
        }
        let result = self.parse();
        if result.is_err() {
            self.failed = true;
        }
        result
    }

    fn parse(&mut self) -> Result<Option<FrameEvent>, Error> {
        loop {
            if self.input.len() < 2 {
                return Ok(None);
            }
            let first = self.input[0];
            let second = self.input[1];
            let fin = first & 0x80 != 0;
            let opcode = first & 0x0f;
            if first & 0x70 != 0 || second & 0x80 != 0 {
                return Err(Error::Protocol("compression/reserved bits or mask".into()));
            }
            let short = second & 0x7f;
            let header = match short {
                126 => 4,
                127 => 10,
                _ => 2,
            };
            if self.input.len() < header {
                return Ok(None);
            }
            let length = match short {
                126 => u16::from_be_bytes([self.input[2], self.input[3]]) as u64,
                127 => u64::from_be_bytes(self.input[2..10].try_into().expect("header length")),
                _ => short as u64,
            };
            if (short == 126 && length < 126)
                || (short == 127 && (length < 65536 || length >> 63 != 0))
            {
                return Err(Error::Protocol("non-canonical frame length".into()));
            }
            let control = opcode & 8 != 0;
            // The draft ignores WebSocket close frames; they never signal EOF.
            if !matches!(opcode, 0..=3 | 8..=10)
                || (control && (!fin || length > 125))
                || (!control && ((opcode == 0) != self.partial.is_some()))
            {
                return Err(Error::Protocol("invalid opcode/fragment sequence".into()));
            }
            let length = usize::try_from(length).map_err(|_| Error::Limit)?;
            if !control {
                let previous = self.partial.as_ref().map_or(0, |(_, p)| p.len());
                if previous.checked_add(length).is_none_or(|n| n > self.limit) {
                    return Err(Error::Limit);
                }
            }
            let end = header.checked_add(length).ok_or(Error::Limit)?;
            if self.input.len() < end {
                return Ok(None);
            }
            self.input.advance(header);
            let payload = self.input.split_to(length).freeze();
            match opcode {
                8 => continue,
                9 => return Ok(Some(FrameEvent::Ping(payload))),
                10 => return Ok(Some(FrameEvent::Pong(payload))),
                _ => {}
            }
            let (kind, mut data) = self
                .partial
                .take()
                .unwrap_or_else(|| (opcode, BytesMut::new()));
            data.extend_from_slice(&payload);
            if !fin {
                self.partial = Some((kind, data));
                continue;
            }
            let message = match kind {
                1 => Message::Text(
                    String::from_utf8(data.to_vec())
                        .map_err(|_| Error::Protocol("invalid UTF-8 text".into()))?,
                ),
                2 => Message::Binary(data.freeze()),
                3 => Message::Metadata(data.freeze()),
                _ => unreachable!("validated initial opcode"),
            };
            return Ok(Some(FrameEvent::Message(message)));
        }
    }

    pub fn finish(&mut self) -> Result<(), Error> {
        if self.failed {
            return Err(Error::Closed);
        }
        if !self.input.is_empty() || self.partial.is_some() {
            self.failed = true;
            return Err(Error::Protocol("EOF inside frame or message".into()));
        }
        Ok(())
    }
}

pub fn encode(message: &Message, limit: usize) -> Result<Bytes, Error> {
    if message.payload().len() > limit {
        return Err(Error::Limit);
    }
    Ok(encode_frame(message.opcode(), true, message.payload()))
}

pub fn encode_frame(opcode: u8, fin: bool, payload: &[u8]) -> Bytes {
    let mut bytes = BytesMut::with_capacity(payload.len().saturating_add(10));
    bytes.extend_from_slice(&[opcode | if fin { 0x80 } else { 0 }]);
    match payload.len() {
        n @ 0..=125 => bytes.extend_from_slice(&[n as u8]),
        n @ 126..=65535 => {
            bytes.extend_from_slice(&[126]);
            bytes.extend_from_slice(&(n as u16).to_be_bytes());
        }
        n => {
            bytes.extend_from_slice(&[127]);
            bytes.extend_from_slice(&(n as u64).to_be_bytes());
        }
    }
    bytes.extend_from_slice(payload);
    bytes.freeze()
}
