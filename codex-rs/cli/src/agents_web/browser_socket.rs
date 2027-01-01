//! Bound negotiated browser messages without changing the JSON-RPC envelope.
use axum::body::Bytes;
use axum::extract::ws::Message;
use axum::extract::ws::WebSocket;

use super::MAX_DAEMON_MESSAGE;

pub(super) const CHUNKS_PROTOCOL: &str = "codex-rpc-chunks-v1";
const MAX_CHUNK: usize = 64 << 10;

pub(super) struct BrowserSocket {
    pub(super) socket: WebSocket,
    pub(super) chunks: bool,
}

impl BrowserSocket {
    pub(super) async fn recv(&mut self) -> Option<Result<Message, axum::Error>> {
        self.socket.recv().await
    }

    pub(super) async fn send(&mut self, message: Message) -> Result<(), axum::Error> {
        if self.chunks
            && let Message::Text(text) = &message
            && text.len() > MAX_CHUNK
        {
            if text.len() > MAX_DAEMON_MESSAGE {
                return Err(axum::Error::new("Browser message exceeds the size limit"));
            }
            // A four-byte length precedes the exact UTF-8 bytes in consecutive binary messages.
            let bytes = Bytes::from(text.clone());
            self.socket
                .send(Message::binary((bytes.len() as u32).to_be_bytes().to_vec()))
                .await?;
            for start in (0..bytes.len()).step_by(MAX_CHUNK) {
                let end = (start + MAX_CHUNK).min(bytes.len());
                self.socket
                    .send(Message::Binary(bytes.slice(start..end)))
                    .await?;
            }
            return Ok(());
        }
        self.socket.send(message).await
    }
}
