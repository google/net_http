use crate::{
    Connection, Error, Headers, Limits, connection, http1, tls,
    transport::{self, Socket},
};
use http::Uri;
use std::{sync::Arc, time::Duration};
use tokio::net::TcpStream;

#[derive(Clone)]
pub struct ClientOptions {
    pub limits: Limits,
    pub additional_headers: Headers,
    pub tls: Option<Arc<rustls::ClientConfig>>,
    pub open_timeout: Duration,
    pub close_timeout: Duration,
}
impl Default for ClientOptions {
    fn default() -> Self {
        Self {
            limits: Limits::default(),
            additional_headers: vec![],
            tls: None,
            open_timeout: Duration::from_secs(10),
            close_timeout: Duration::from_secs(5),
        }
    }
}
impl ClientOptions {
    pub async fn connect(&self, uri: &str) -> Result<Connection, Error> {
        self.limits.validate()?;
        http1::validate_headers(&self.additional_headers)?;
        if self.open_timeout.is_zero() || self.close_timeout.is_zero() {
            return Err(Error::Configuration("timeouts must be positive".into()));
        }
        if uri.contains('#') {
            return Err(Error::Configuration("URI fragment".into()));
        }
        let normalized = uri
            .strip_prefix("webstreams://")
            .map(|s| format!("https://{s}"))
            .or_else(|| {
                uri.strip_prefix("webstream://")
                    .map(|s| format!("http://{s}"))
            })
            .unwrap_or_else(|| uri.to_owned());
        let uri: Uri = normalized
            .parse()
            .map_err(|_| Error::Configuration("invalid URI".into()))?;
        let secure = match uri.scheme_str() {
            Some("http") => false,
            Some("https") => true,
            _ => return Err(Error::Configuration("unsupported URI scheme".into())),
        };
        let authority = uri
            .authority()
            .ok_or_else(|| Error::Configuration("URI authority missing".into()))?;
        if authority.as_str().contains('@') {
            return Err(Error::Configuration("URI userinfo".into()));
        }
        let host = authority
            .host()
            .trim_start_matches('[')
            .trim_end_matches(']');
        if authority.as_str().len() > authority.host().len() && authority.port_u16().is_none() {
            return Err(Error::Configuration("invalid URI port".into()));
        }
        let port = authority
            .port_u16()
            .unwrap_or(if secure { 443 } else { 80 });
        let path = uri.path_and_query().map_or("/", |p| p.as_str());
        let header_bytes: usize = self
            .additional_headers
            .iter()
            .map(|(n, v)| n.as_str().len() + v.as_bytes().len() + 4)
            .sum();
        if path
            .len()
            .saturating_add(authority.as_str().len())
            .saturating_add(header_bytes)
            .saturating_add(128)
            > http1::MAX_HEADERS
        {
            return Err(Error::Limit);
        }
        tokio::time::timeout(self.open_timeout, async {
            let tls_config = if secure {
                match &self.tls {
                    Some(config) => Some(config.clone()),
                    None => Some(
                        tokio::task::spawn_blocking(|| {
                            tls::client_config(tls::Trust::Native, None)
                        })
                        .await
                        .map_err(|e| Error::Tls(e.to_string().into()))??,
                    ),
                }
            } else {
                None
            };
            let tcp = TcpStream::connect((host, port)).await?;
            tcp.set_nodelay(true)?;
            let io: Socket = match tls_config {
                Some(config) => {
                    let name = rustls::pki_types::ServerName::try_from(host.to_owned())
                        .map_err(|_| Error::Configuration("invalid TLS host".into()))?;
                    Box::new(
                        tokio_rustls::TlsConnector::from(config)
                            .connect(name, tcp)
                            .await
                            .map_err(|e| Error::Tls(e.to_string().into()))?,
                    )
                }
                None => Box::new(tcp),
            };
            let io = http1::client(io, path, authority.as_str(), &self.additional_headers).await?;
            let (reader, writer) = transport::split(io);
            Ok(connection::start(
                reader,
                writer,
                path.to_owned(),
                vec![],
                self.limits.clone(),
                self.close_timeout,
            ))
        })
        .await
        .map_err(|_| Error::Timeout)?
    }
}
