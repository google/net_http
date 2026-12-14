//! Verified TLS configurations. Explicit roots replace platform roots.
use crate::Error;
use rustls::{
    ClientConfig, RootCertStore, ServerConfig,
    pki_types::{CertificateDer, PrivateKeyDer, pem::PemObject},
};
use std::sync::Arc;

fn tls_error(error: impl std::fmt::Display) -> Error {
    Error::Tls(error.to_string().into())
}

// Keep the reviewed ring backend for this initial interoperable TLS profile.
// rustls deprecates this convenience constructor for its lack of post-quantum
// algorithms, not a reported vulnerability. Switching providers requires a
// separate dependency/native-build review and is not done implicitly.
#[allow(
    deprecated,
    reason = "explicitly reviewed ring provider; no post-quantum TLS claim"
)]
fn provider() -> Arc<rustls::crypto::CryptoProvider> {
    Arc::new(rustls::crypto::ring::default_provider())
}

pub enum Trust {
    Native,
    Pem(Vec<u8>),
}
pub struct Identity {
    pub certificate_pem: Vec<u8>,
    pub private_key_pem: Vec<u8>,
}

fn certificates(pem: &[u8]) -> Result<Vec<CertificateDer<'static>>, Error> {
    let certs = CertificateDer::pem_slice_iter(pem)
        .collect::<Result<Vec<_>, _>>()
        .map_err(tls_error)?;
    if certs.is_empty() {
        return Err(Error::Tls("empty certificate PEM".into()));
    }
    Ok(certs)
}
fn roots(trust: Trust) -> Result<RootCertStore, Error> {
    let mut store = RootCertStore::empty();
    let certs = match trust {
        Trust::Pem(pem) => certificates(&pem)?,
        Trust::Native => {
            let loaded = rustls_native_certs::load_native_certs();
            if !loaded.errors.is_empty() {
                return Err(Error::Tls(
                    format!("platform roots: {:?}", loaded.errors).into(),
                ));
            }
            loaded.certs
        }
    };
    for cert in certs {
        store.add(cert).map_err(tls_error)?;
    }
    if store.is_empty() {
        return Err(Error::Tls("empty trust store".into()));
    }
    Ok(store)
}
fn identity(id: Identity) -> Result<(Vec<CertificateDer<'static>>, PrivateKeyDer<'static>), Error> {
    Ok((
        certificates(&id.certificate_pem)?,
        PrivateKeyDer::from_pem_slice(&id.private_key_pem).map_err(tls_error)?,
    ))
}

/// Loads roots synchronously; call off the async executor when using Native.
pub fn client_config(
    trust: Trust,
    client_identity: Option<Identity>,
) -> Result<Arc<ClientConfig>, Error> {
    let builder = ClientConfig::builder_with_provider(provider())
        .with_safe_default_protocol_versions()
        .map_err(tls_error)?
        .with_root_certificates(roots(trust)?);
    let mut config = match client_identity {
        Some(id) => {
            let (certs, key) = identity(id)?;
            builder
                .with_client_auth_cert(certs, key)
                .map_err(tls_error)?
        }
        None => builder.with_no_client_auth(),
    };
    config.alpn_protocols = vec![b"http/1.1".to_vec()];
    Ok(Arc::new(config))
}

/// Normal TLS unless explicit client trust is supplied, which enables mTLS.
pub fn server_config(
    server_identity: Identity,
    client_trust: Option<Trust>,
) -> Result<Arc<ServerConfig>, Error> {
    let builder = ServerConfig::builder_with_provider(provider())
        .with_safe_default_protocol_versions()
        .map_err(tls_error)?;
    let builder = match client_trust {
        Some(trust) => builder.with_client_cert_verifier(
            rustls::server::WebPkiClientVerifier::builder_with_provider(
                Arc::new(roots(trust)?),
                provider(),
            )
            .build()
            .map_err(tls_error)?,
        ),
        None => builder.with_no_client_auth(),
    };
    let (certs, key) = identity(server_identity)?;
    let mut config = builder.with_single_cert(certs, key).map_err(tls_error)?;
    config.alpn_protocols = vec![b"http/1.1".to_vec()];
    Ok(Arc::new(config))
}
