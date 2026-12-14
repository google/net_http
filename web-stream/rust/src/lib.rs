//! Message-preserving, bidirectional web-stream over HTTP.
#![forbid(unsafe_code)]

mod client;
pub mod codec;
mod connection;
mod http1;
pub mod model;
mod server;
pub mod tls;
mod transport;
pub use client::ClientOptions;
pub use connection::{Connection, ConnectionControl, ReceiveHalf, SendHalf};
pub use server::{Server, ServerHandle, ServerOptions};

pub type Headers = Vec<(http::HeaderName, http::HeaderValue)>;

use bytes::Bytes;
use std::{fmt, sync::Arc};

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Message {
    Text(String),
    Binary(Bytes),
    Metadata(Bytes),
}

impl Message {
    pub fn payload(&self) -> &[u8] {
        match self {
            Self::Text(text) => text.as_bytes(),
            Self::Binary(bytes) | Self::Metadata(bytes) => bytes,
        }
    }
    pub fn opcode(&self) -> u8 {
        match self {
            Self::Text(_) => 1,
            Self::Binary(_) => 2,
            Self::Metadata(_) => 3,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Error {
    Configuration(Arc<str>),
    Protocol(Arc<str>),
    Limit,
    Io(Arc<str>),
    Handshake(Arc<str>),
    Tls(Arc<str>),
    Timeout,
    Closed,
    Aborted,
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{self:?}")
    }
}
impl std::error::Error for Error {}
impl From<std::io::Error> for Error {
    fn from(error: std::io::Error) -> Self {
        Self::Io(error.to_string().into())
    }
}

#[derive(Clone, Debug)]
pub struct Limits {
    pub max_message_size: usize,
    pub receive_buffer_bytes: usize,
    pub write_buffer_bytes: usize,
    pub max_queued_messages: usize,
}
impl Default for Limits {
    fn default() -> Self {
        Self {
            max_message_size: 1 << 20,
            receive_buffer_bytes: 4 << 20,
            write_buffer_bytes: 4 << 20,
            max_queued_messages: 64,
        }
    }
}
impl Limits {
    pub fn validate(&self) -> Result<(), Error> {
        if self.max_message_size == 0
            || self.max_queued_messages == 0
            || self.max_queued_messages > tokio::sync::Semaphore::MAX_PERMITS
            || self
                .max_message_size
                .checked_add(128)
                .is_none_or(|n| n > self.receive_buffer_bytes || n > self.write_buffer_bytes)
            || self.receive_buffer_bytes > u32::MAX as usize
            || self.write_buffer_bytes > u32::MAX as usize
        {
            return Err(Error::Configuration("invalid message/queue budgets".into()));
        }
        Ok(())
    }
}
