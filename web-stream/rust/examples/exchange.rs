use bytes::Bytes;
use web_stream::{ClientOptions, Message};

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let uri = std::env::args().nth(1).ok_or("usage: exchange URI")?;
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?
        .block_on(async {
            let mut connection = ClientOptions::default().connect(&uri).await?;
            for message in [
                Message::Text("hello 日本語".into()),
                Message::Binary(Bytes::from_static(b"\0\xff")),
                Message::Metadata(Bytes::from_static(b"metadata")),
            ] {
                connection.send(message.clone()).await?;
                if connection.recv().await? != Some(message) {
                    return Err(web_stream::Error::Protocol("unexpected echo".into()));
                }
            }
            connection.write_eof().await?;
            if connection.recv().await?.is_some() {
                return Err(web_stream::Error::Protocol("expected EOF".into()));
            }
            connection.close().await
        })?;
    println!("exchange ok");
    Ok(())
}
