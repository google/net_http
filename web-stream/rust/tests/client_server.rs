use bytes::Bytes;
use std::{future::Future, sync::Arc, time::Duration};
use web_stream::{
    ClientOptions, Connection, Error, Message, ServerOptions,
    tls::{self, Identity, Trust},
};

fn run(test: impl Future<Output = ()>) {
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap()
        .block_on(async {
            tokio::time::timeout(Duration::from_secs(15), test)
                .await
                .expect("test deadline");
        });
}
async fn echo(mut connection: Connection) -> Result<(), Error> {
    while let Some(message) = connection.recv().await? {
        connection.send(message).await?;
    }
    Ok(())
}

#[test]
fn typed_exchange_headers_and_receive_cancellation() {
    run(async {
        let server = ServerOptions::default().bind("127.0.0.1:0").await.unwrap();
        let address = server.local_addr().unwrap();
        let stop = server.handle();
        let (observed, received) = tokio::sync::oneshot::channel();
        let observed = Arc::new(std::sync::Mutex::new(Some(observed)));
        let server_task = tokio::spawn(server.run(move |connection| {
            if let Some(sender) = observed.lock().unwrap().take() {
                sender
                    .send((connection.path.clone(), connection.request_headers.clone()))
                    .unwrap();
            }
            echo(connection)
        }));
        let options = ClientOptions {
            additional_headers: vec![
                ("x-test".parse().unwrap(), "one".parse().unwrap()),
                ("x-test".parse().unwrap(), "two".parse().unwrap()),
            ],
            ..Default::default()
        };
        let mut client = options
            .connect(&format!("webstream://{address}/echo?q=1"))
            .await
            .unwrap();
        let (path, headers) = received.await.unwrap();
        assert_eq!(path, "/echo?q=1");
        assert_eq!(
            headers
                .iter()
                .filter(|(n, _)| n == "x-test")
                .map(|(_, v)| v.to_str().unwrap())
                .collect::<Vec<_>>(),
            ["one", "two"]
        );
        assert!(
            tokio::time::timeout(Duration::from_millis(5), client.recv())
                .await
                .is_err()
        );
        for message in [
            Message::Text("hello 日本語".into()),
            Message::Binary(Bytes::from_static(b"\0\xff")),
            Message::Metadata(Bytes::from_static(b"meta")),
        ] {
            client.send(message.clone()).await.unwrap();
            assert_eq!(client.recv().await.unwrap(), Some(message));
        }
        client.write_eof().await.unwrap();
        assert_eq!(client.recv().await.unwrap(), None);
        assert_eq!(client.recv().await.unwrap(), None);
        client.close().await.unwrap();
        stop.shutdown();
        server_task.await.unwrap().unwrap();
    });
}

#[test]
fn half_close_allows_final_response_and_handler_can_stop_server() {
    run(async {
        let server = ServerOptions::default().bind("127.0.0.1:0").await.unwrap();
        let address = server.local_addr().unwrap();
        let stop = server.handle();
        let task = tokio::spawn(server.run(move |mut connection| {
            let stop = stop.clone();
            async move {
                assert!(connection.recv().await?.is_none());
                connection
                    .send(Message::Text("final response".into()))
                    .await?;
                stop.shutdown();
                Ok(())
            }
        }));
        let mut client = ClientOptions::default()
            .connect(&format!("http://{address}"))
            .await
            .unwrap();
        client.write_eof().await.unwrap();
        assert_eq!(
            client.send(Message::Text("too late".into())).await,
            Err(Error::Closed)
        );
        assert_eq!(
            client.recv().await.unwrap(),
            Some(Message::Text("final response".into()))
        );
        assert_eq!(client.recv().await.unwrap(), None);
        task.await.unwrap().unwrap();
    });
}

#[test]
fn cancelled_connect_releases_its_socket() {
    run(async {
        use tokio::io::AsyncReadExt;
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let peer = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut bytes = vec![];
            socket.read_to_end(&mut bytes).await.unwrap();
            assert!(bytes.starts_with(b"POST "));
        });
        let options = ClientOptions {
            open_timeout: Duration::from_millis(20),
            ..Default::default()
        };
        assert!(matches!(
            options.connect(&format!("http://{address}")).await,
            Err(Error::Timeout)
        ));
        peer.await.unwrap();
    });
}

#[test]
fn invalid_options_fail_before_networking_without_panics() {
    run(async {
        for uri in [
            "http://localhost:99999/",
            "http://localhost:/",
            "http://user@localhost/",
            "http://localhost/#fragment",
        ] {
            assert!(matches!(
                ClientOptions::default().connect(uri).await,
                Err(Error::Configuration(_))
            ));
        }
        let options = ClientOptions {
            limits: web_stream::Limits {
                max_queued_messages: usize::MAX,
                ..Default::default()
            },
            ..Default::default()
        };
        assert!(matches!(
            options.connect("http://127.0.0.1:1").await,
            Err(Error::Configuration(_))
        ));
        let options = ServerOptions {
            max_connections: usize::MAX,
            ..Default::default()
        };
        assert!(matches!(
            options.bind("127.0.0.1:0").await,
            Err(Error::Configuration(_))
        ));
    });
}

struct Certificates {
    directory: std::path::PathBuf,
}
impl Certificates {
    fn new() -> Self {
        use std::sync::atomic::{AtomicUsize, Ordering};
        static NEXT: AtomicUsize = AtomicUsize::new(0);
        let directory = std::env::temp_dir().join(format!(
            "web-stream-certs-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        std::fs::create_dir(&directory).unwrap();
        let run = |args: &[&str]| {
            let result = std::process::Command::new("openssl")
                .args(args)
                .current_dir(&directory)
                .output()
                .unwrap();
            assert!(
                result.status.success(),
                "{}",
                String::from_utf8_lossy(&result.stderr)
            );
        };
        run(&[
            "req",
            "-x509",
            "-newkey",
            "rsa:2048",
            "-nodes",
            "-config",
            "/dev/null",
            "-subj",
            "/CN=Test CA",
            "-days",
            "1",
            "-keyout",
            "ca.key",
            "-out",
            "ca.pem",
            "-addext",
            "basicConstraints=critical,CA:TRUE",
        ]);
        run(&[
            "req",
            "-new",
            "-newkey",
            "rsa:2048",
            "-nodes",
            "-config",
            "/dev/null",
            "-subj",
            "/CN=Ignored Common Name",
            "-keyout",
            "peer.key",
            "-out",
            "peer.csr",
        ]);
        std::fs::write(directory.join("extensions"), "subjectAltName=IP:127.0.0.1\nbasicConstraints=critical,CA:FALSE\nextendedKeyUsage=serverAuth,clientAuth\nkeyUsage=critical,digitalSignature,keyEncipherment\n").unwrap();
        run(&[
            "x509",
            "-req",
            "-in",
            "peer.csr",
            "-CA",
            "ca.pem",
            "-CAkey",
            "ca.key",
            "-CAcreateserial",
            "-days",
            "1",
            "-extfile",
            "extensions",
            "-out",
            "peer.pem",
        ]);
        Self { directory }
    }
    fn roots(&self) -> Trust {
        Trust::Pem(std::fs::read(self.directory.join("ca.pem")).unwrap())
    }
    fn identity(&self) -> Identity {
        Identity {
            certificate_pem: std::fs::read(self.directory.join("peer.pem")).unwrap(),
            private_key_pem: std::fs::read(self.directory.join("peer.key")).unwrap(),
        }
    }
}
impl Drop for Certificates {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.directory);
    }
}

#[test]
fn tls_and_mtls_verify_identity_and_client_certificates() {
    let certificates = Certificates::new();
    run(async {
        for require_client in [false, true] {
            let server = ServerOptions {
                tls: Some(
                    tls::server_config(
                        certificates.identity(),
                        require_client.then(|| certificates.roots()),
                    )
                    .unwrap(),
                ),
                ..Default::default()
            }
            .bind("127.0.0.1:0")
            .await
            .unwrap();
            let address = server.local_addr().unwrap();
            let stop = server.handle();
            let task = tokio::spawn(server.run(echo));
            let options = ClientOptions {
                tls: Some(
                    tls::client_config(
                        certificates.roots(),
                        require_client.then(|| certificates.identity()),
                    )
                    .unwrap(),
                ),
                ..Default::default()
            };
            let mut client = options
                .connect(&format!("https://{address}"))
                .await
                .unwrap();
            client.send(Message::Text("TLS".into())).await.unwrap();
            assert_eq!(
                client.recv().await.unwrap(),
                Some(Message::Text("TLS".into()))
            );
            client.write_eof().await.unwrap();
            assert_eq!(client.recv().await.unwrap(), None);
            client.close().await.unwrap();
            let wrong_name = format!("https://localhost:{}", address.port());
            assert!(matches!(
                options.connect(&wrong_name).await,
                Err(Error::Tls(_))
            ));
            if require_client {
                let missing_identity = ClientOptions {
                    tls: Some(tls::client_config(certificates.roots(), None).unwrap()),
                    ..Default::default()
                };
                assert!(
                    missing_identity
                        .connect(&format!("https://{address}"))
                        .await
                        .is_err()
                );
            }
            stop.shutdown();
            task.await.unwrap().unwrap();
        }
        assert!(tls::client_config(Trust::Pem(vec![]), None).is_err());
    });
}
