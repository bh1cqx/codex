//! Encode large catalog pages for clients that negotiated gzip.
use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use codex_app_server_protocol::JSONRPCErrorError;
use codex_app_server_protocol::ThreadListCompressedResponse;
use codex_app_server_protocol::ThreadListResponse;
use flate2::Compression;
use flate2::write::GzEncoder;
use std::io::Write;

pub(super) async fn encode(
    page: ThreadListResponse,
) -> Result<ThreadListCompressedResponse, JSONRPCErrorError> {
    let preview_bytes: usize = page.data.iter().map(|row| row.preview.len()).sum();
    if preview_bytes < 32 * 1024 {
        return Ok(ThreadListCompressedResponse::Page(page));
    }
    tokio::task::spawn_blocking(move || {
        if page.data.iter().any(|row| {
            let preview = row.preview.as_bytes();
            let sample = &preview[..preview.len().min(2048)];
            preview.len() >= 1024 && gzip(sample).is_some()
        }) && let Ok(bytes) = serde_json::to_vec(&page)
            && bytes.len() < 128 << 20
            && let Some(encoded) = gzip(&bytes)
        {
            return ThreadListCompressedResponse::Gzip {
                decoded_bytes: bytes.len() as u32,
                web_catalog_gzip: encoded,
            };
        }
        ThreadListCompressedResponse::Page(page)
    })
    .await
    .map_err(|err| super::internal_error(format!("could not encode the catalog page: {err}")))
}

fn gzip(bytes: &[u8]) -> Option<String> {
    let mut encoder = GzEncoder::new(Vec::new(), Compression::fast());
    encoder.write_all(bytes).ok()?;
    let encoded = encoder.finish().ok()?;
    (encoded.len().div_ceil(3) * 4 + 64 < bytes.len()).then(|| STANDARD.encode(encoded))
}

#[cfg(test)]
mod tests {
    use super::*;
    use flate2::read::GzDecoder;
    use std::io::Read;

    #[test]
    fn large_catalog_json_round_trips_without_expanding_small_or_incompressible_pages() {
        let original = "Different words and text 👋🏽 ".repeat(8192);
        let encoded = STANDARD.decode(gzip(original.as_bytes()).unwrap()).unwrap();
        let mut restored = String::new();
        GzDecoder::new(&encoded[..])
            .read_to_string(&mut restored)
            .unwrap();
        assert_eq!(original, restored);
        assert!(gzip(b"tiny page").is_none());
        let bytes: Vec<u8> = (0..=255).collect();
        assert!(gzip(&bytes).is_none());
    }
}
