use web_stream::ServerOptions;

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let address = std::env::args()
        .nth(1)
        .unwrap_or_else(|| "127.0.0.1:0".into());
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?
        .block_on(async {
            let server = ServerOptions::default().bind(address.as_str()).await?;
            println!("{}", server.local_addr()?);
            let handle = server.handle();
            // Enter requests graceful shutdown; the run owner joins all handlers.
            std::thread::spawn(move || {
                let _ = std::io::stdin().read_line(&mut String::new());
                handle.shutdown();
            });
            server
                .run(|mut connection| async move {
                    while let Some(message) = connection.recv().await? {
                        connection.send(message).await?;
                    }
                    Ok(())
                })
                .await
        })?;
    Ok(())
}
