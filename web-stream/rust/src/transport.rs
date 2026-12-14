use crate::http1::ChunkReader;
use tokio::io::{AsyncRead, AsyncWrite, BufReader};

pub trait Io: AsyncRead + AsyncWrite + Unpin + Send {}
impl<T: AsyncRead + AsyncWrite + Unpin + Send> Io for T {}
pub type Socket = Box<dyn Io>;
pub type Reader = ChunkReader<Box<dyn AsyncRead + Unpin + Send>>;
pub type Writer = Box<dyn AsyncWrite + Unpin + Send>;

pub fn split(io: BufReader<Socket>) -> (Reader, Writer) {
    let (read, write) = tokio::io::split(io);
    (
        ChunkReader::new(BufReader::new(Box::new(read))),
        Box::new(write),
    )
}
