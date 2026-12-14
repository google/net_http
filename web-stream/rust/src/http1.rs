use crate::{Error, Headers};
use bytes::Bytes;
use http::{HeaderName, HeaderValue};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader};

pub const MAX_HEADERS: usize = 64 * 1024;
const MEDIA: &str = "application/web-stream";

pub fn validate_headers(headers: &Headers) -> Result<(), Error> {
    const MANAGED: &[&str] = &[
        "host",
        "content-type",
        "content-length",
        "transfer-encoding",
        "content-encoding",
        "connection",
        "upgrade",
        "keep-alive",
        "proxy-connection",
        "te",
        "trailer",
        "expect",
        "web-stream-extensions",
    ];
    if headers.iter().any(|(n, _)| MANAGED.contains(&n.as_str())) {
        return Err(Error::Configuration(
            "protocol-managed additional header".into(),
        ));
    }
    Ok(())
}

fn convert(headers: &[httparse::Header<'_>]) -> Result<Headers, Error> {
    headers
        .iter()
        .map(|h| {
            Ok((
                HeaderName::from_bytes(h.name.as_bytes())
                    .map_err(|_| Error::Handshake("invalid header name".into()))?,
                HeaderValue::from_bytes(h.value)
                    .map_err(|_| Error::Handshake("invalid header value".into()))?,
            ))
        })
        .collect()
}

pub(crate) fn validate_media(headers: &Headers) -> Result<(), Error> {
    let values: Vec<_> = headers
        .iter()
        .filter(|(n, _)| *n == http::header::CONTENT_TYPE)
        .collect();
    if values.len() != 1
        || !values[0]
            .1
            .to_str()
            .unwrap_or("")
            .eq_ignore_ascii_case(MEDIA)
    {
        return Err(Error::Handshake("expected application/web-stream".into()));
    }
    Ok(())
}

fn validate_body(headers: &Headers) -> Result<(), Error> {
    validate_media(headers)?;
    let mut transfer = 0;
    for (name, value) in headers {
        match name.as_str() {
            "content-length"
            | "content-encoding"
            | "upgrade"
            | "web-stream-extensions"
            | "expect" => return Err(Error::Handshake("unsupported body/extension header".into())),
            "connection"
                if value.as_bytes().split(|b| *b == b',').any(|v| {
                    v.trim_ascii().eq_ignore_ascii_case(b"close")
                        || v.trim_ascii().eq_ignore_ascii_case(b"upgrade")
                }) =>
            {
                return Err(Error::Handshake("unsupported connection mode".into()));
            }
            "transfer-encoding" => {
                transfer += 1;
                if !value.as_bytes().eq_ignore_ascii_case(b"chunked") {
                    return Err(Error::Handshake(
                        "expected chunked transfer encoding".into(),
                    ));
                }
            }
            _ => {}
        }
    }
    if transfer != 1 {
        return Err(Error::Handshake(
            "expected one Transfer-Encoding field".into(),
        ));
    }
    Ok(())
}

async fn read_headers<R: AsyncRead + Unpin>(input: &mut BufReader<R>) -> Result<Vec<u8>, Error> {
    let mut bytes = Vec::new();
    while !bytes.ends_with(b"\r\n\r\n") {
        if bytes.len() == MAX_HEADERS {
            return Err(Error::Limit);
        }
        bytes.push(input.read_u8().await?);
    }
    Ok(bytes)
}

pub async fn client<S: AsyncRead + AsyncWrite + Unpin>(
    io: S,
    target: &str,
    authority: &str,
    headers: &Headers,
) -> Result<BufReader<S>, Error> {
    let mut io = BufReader::new(io);
    let mut request = format!("POST {target} HTTP/1.1\r\nHost: {authority}\r\nContent-Type: {MEDIA}\r\nTransfer-Encoding: chunked\r\n").into_bytes();
    for (name, value) in headers {
        request.extend_from_slice(name.as_str().as_bytes());
        request.extend_from_slice(b": ");
        request.extend_from_slice(value.as_bytes());
        request.extend_from_slice(b"\r\n");
    }
    request.extend_from_slice(b"\r\n");
    if request.len() > MAX_HEADERS {
        return Err(Error::Limit);
    }
    io.write_all(&request).await?;
    io.flush().await?;
    let response = read_headers(&mut io).await?;
    let mut fields = [httparse::EMPTY_HEADER; 100];
    let mut parsed = httparse::Response::new(&mut fields);
    if !parsed
        .parse(&response)
        .map_err(|e| Error::Handshake(e.to_string().into()))?
        .is_complete()
        || parsed.code != Some(200)
        || parsed.version != Some(1)
    {
        return Err(Error::Handshake("expected HTTP/1.1 200".into()));
    }
    validate_body(&convert(parsed.headers)?)?;
    Ok(io)
}

pub async fn server<S: AsyncRead + AsyncWrite + Unpin>(
    io: S,
) -> Result<(BufReader<S>, String, Headers), Error> {
    let mut io = BufReader::new(io);
    let request = read_headers(&mut io).await?;
    let mut fields = [httparse::EMPTY_HEADER; 100];
    let mut parsed = httparse::Request::new(&mut fields);
    let valid = parsed
        .parse(&request)
        .map_err(|e| Error::Handshake(e.to_string().into()))?
        .is_complete();
    let headers = convert(parsed.headers)?;
    let target = parsed.path.unwrap_or("/").to_owned();
    let hosts: Vec<_> = headers
        .iter()
        .filter(|(n, _)| *n == http::header::HOST)
        .collect();
    let valid_host = hosts.len() == 1
        && hosts[0].1.to_str().ok().is_some_and(|value| {
            !value.contains('@') && value.parse::<http::uri::Authority>().is_ok()
        });
    if !valid
        || parsed.method != Some("POST")
        || parsed.version != Some(1)
        || !valid_host
        || !target.starts_with('/')
        || validate_body(&headers).is_err()
    {
        io.write_all(b"HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
            .await?;
        io.flush().await?;
        return Err(Error::Handshake("invalid web-stream request".into()));
    }
    io.write_all(b"HTTP/1.1 200 OK\r\nContent-Type: application/web-stream\r\nTransfer-Encoding: chunked\r\n\r\n").await?;
    io.flush().await?;
    Ok((io, target, headers))
}

pub struct ChunkReader<R> {
    input: BufReader<R>,
    remaining: usize,
    trailer: bool,
    ended: bool,
}
impl<R: AsyncRead + Unpin> ChunkReader<R> {
    pub fn new(input: BufReader<R>) -> Self {
        Self {
            input,
            remaining: 0,
            trailer: false,
            ended: false,
        }
    }
    async fn line(&mut self, limit: usize) -> Result<Vec<u8>, Error> {
        let mut line = Vec::new();
        while !line.ends_with(b"\r\n") {
            if line.len() == limit {
                return Err(Error::Limit);
            }
            line.push(self.input.read_u8().await?);
        }
        line.truncate(line.len() - 2);
        Ok(line)
    }
    pub async fn read(&mut self) -> Result<Option<Bytes>, Error> {
        if self.ended {
            return Ok(None);
        }
        if self.remaining == 0 {
            if self.trailer {
                if self.line(2).await? != b"" {
                    return Err(Error::Protocol("chunk delimiter".into()));
                }
                self.trailer = false;
            }
            let line = self.line(1024).await?;
            let size = line.split(|b| *b == b';').next().unwrap_or_default();
            if size.is_empty() || !size.iter().all(u8::is_ascii_hexdigit) {
                return Err(Error::Protocol("invalid chunk size".into()));
            }
            self.remaining = usize::from_str_radix(std::str::from_utf8(size).expect("hex"), 16)
                .map_err(|_| Error::Limit)?;
            if self.remaining == 0 {
                // Trailers have no application meaning, but must be bounded.
                let mut total = 0;
                loop {
                    let line = self.line(MAX_HEADERS - total).await?;
                    total += line.len() + 2;
                    if line.is_empty() {
                        break;
                    }
                    if total >= MAX_HEADERS {
                        return Err(Error::Limit);
                    }
                }
                self.ended = true;
                return Ok(None);
            }
            self.trailer = true;
        }
        let mut data = vec![0; self.remaining.min(16 * 1024)];
        self.input.read_exact(&mut data).await?;
        self.remaining -= data.len();
        Ok(Some(Bytes::from(data)))
    }
}

pub async fn write_chunk<W: AsyncWrite + Unpin>(output: &mut W, bytes: &[u8]) -> Result<(), Error> {
    if bytes.is_empty() {
        return Ok(());
    }
    output
        .write_all(format!("{:x}\r\n", bytes.len()).as_bytes())
        .await?;
    output.write_all(bytes).await?;
    output.write_all(b"\r\n").await?;
    output.flush().await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use proptest::prelude::*;

    fn run(test: impl std::future::Future<Output = ()>) {
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap()
            .block_on(async {
                tokio::time::timeout(std::time::Duration::from_secs(3), test)
                    .await
                    .unwrap();
            });
    }

    proptest! {
        #[test]
        fn chunk_and_socket_boundaries_are_independent(
            payload in prop::collection::vec(any::<u8>(), 0..4096),
            chunk_size in 1usize..128, socket_width in 1usize..64,
        ) {
            run(async {
                let mut wire = vec![];
                for chunk in payload.chunks(chunk_size) {
                    wire.extend_from_slice(format!("{:x};ignored=value\r\n", chunk.len()).as_bytes());
                    wire.extend_from_slice(chunk);
                    wire.extend_from_slice(b"\r\n");
                }
                wire.extend_from_slice(b"0\r\nX-Trailer: ignored\r\n\r\n");
                let (mut peer, socket) = tokio::io::duplex(17);
                let sender = tokio::spawn(async move {
                    for part in wire.chunks(socket_width) { peer.write_all(part).await.unwrap(); }
                });
                let mut reader = ChunkReader::new(BufReader::new(socket));
                let mut observed = vec![];
                while let Some(bytes) = reader.read().await.unwrap() { observed.extend_from_slice(&bytes); }
                assert_eq!(observed, payload);
                sender.await.unwrap();
            });
        }
    }

    #[test]
    fn ambiguous_or_invalid_host_is_rejected() {
        run(async {
            for host in [
                "Host: localhost\r\nHost:\r\n",
                "Host:\r\n",
                "Host: user@localhost\r\n",
            ] {
                let (mut peer, socket) = tokio::io::duplex(4096);
                peer.write_all(format!("POST / HTTP/1.1\r\n{host}Content-Type: application/web-stream\r\nTransfer-Encoding: chunked\r\n\r\n").as_bytes()).await.unwrap();
                assert!(matches!(server(socket).await, Err(Error::Handshake(_))));
                let mut response = vec![];
                peer.read_to_end(&mut response).await.unwrap();
                assert!(response.starts_with(b"HTTP/1.1 400"));
            }
        });
    }

    #[test]
    fn body_buffered_with_headers_is_retained() {
        run(async {
            let (mut peer, socket) = tokio::io::duplex(4096);
            peer.write_all(b"POST /early?q=1 HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/web-stream\r\nTransfer-Encoding: chunked\r\n\r\n2\r\nab\r\n0\r\n\r\n").await.unwrap();
            let (socket, path, _) = server(socket).await.unwrap();
            assert_eq!(path, "/early?q=1");
            let mut reader = ChunkReader::new(socket);
            assert_eq!(
                reader.read().await.unwrap(),
                Some(Bytes::from_static(b"ab"))
            );
            assert_eq!(reader.read().await.unwrap(), None);
        });
    }
}
