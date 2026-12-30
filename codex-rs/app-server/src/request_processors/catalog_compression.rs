//! Deliver bounded catalog pages with optional gzip encoding.
use super::ThreadListDelivery;
use super::ThreadRequestProcessor;
use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use codex_app_server_protocol::ClientResponsePayload;
use codex_app_server_protocol::JSONRPCErrorError;
use codex_app_server_protocol::ThreadListCompressedParams;
use codex_app_server_protocol::ThreadListCompressedResponse;
use codex_app_server_protocol::ThreadListResponse;
use codex_utils_string::serialized_json_bytes;
use flate2::Compression;
use flate2::write::GzEncoder;
use std::io::Write;

impl ThreadRequestProcessor {
    pub(crate) async fn thread_list_compressed(
        &self,
        mut params: ThreadListCompressedParams,
    ) -> Result<Option<ClientResponsePayload>, JSONRPCErrorError> {
        let page = loop {
            let Some(ClientResponsePayload::ThreadList(page)) = self
                .thread_list(params.list.clone(), ThreadListDelivery::Rows)
                .await?
            else {
                return Err(super::internal_error(
                    "thread/list returned no catalog page",
                ));
            };
            let Some(max) = params.max_page_bytes else {
                break page;
            };
            let fitting = fitting_rows(&page, max as usize).map_err(|err| {
                super::internal_error(format!("could not measure the catalog page: {err}"))
            })?;
            match fitting {
                Some(rows) if rows == page.data.len() => break page,
                // Re-read the prefix so the store supplies its cursor after filtering.
                Some(rows) => params.list.limit = Some(rows as u32),
                None if params.allow_oversized_first_page == Some(true)
                    && !page.data.is_empty() =>
                {
                    break page;
                }
                // A shorter cursor can make a borderline first row fit.
                None if page.data.len() > 1
                    && page.next_cursor.is_some()
                    && page.data[0].preview.len() <= max as usize =>
                {
                    params.list.limit = Some(1)
                }
                None => {
                    return Ok(Some(
                        ThreadListCompressedResponse::Deferred {
                            web_catalog_deferred: true,
                        }
                        .into(),
                    ));
                }
            }
        };
        let result = if params.allow_gzip.unwrap_or(true) {
            encode(page).await?
        } else {
            ThreadListCompressedResponse::Page(page)
        };
        Ok(Some(result.into()))
    }
}

/// Count complete rows against the page envelope, receipts, and both cursors.
fn fitting_rows(page: &ThreadListResponse, max_bytes: usize) -> serde_json::Result<Option<usize>> {
    let envelope = ThreadListResponse {
        data: Vec::new(),
        read_states: page.read_states.as_ref().map(|_| Default::default()),
        creation_times_ms: page.creation_times_ms.as_ref().map(|_| Default::default()),
        next_cursor: page.next_cursor.clone(),
        backwards_cursor: page.backwards_cursor.clone(),
        model_provider_filter_applied: page.model_provider_filter_applied,
    };
    let mut bytes = serialized_json_bytes(&envelope)?;
    if bytes > max_bytes {
        return Ok(None);
    }
    let mut read_entries = 0;
    let mut creation_entries = 0;
    for (index, row) in page.data.iter().enumerate() {
        // The raw preview alone can rule out a row without serializing a large string.
        if row.preview.len() > max_bytes.saturating_sub(bytes) {
            return Ok((index > 0).then_some(index));
        }
        bytes += serialized_json_bytes(row)? + usize::from(index > 0);
        if let Some(read) = page.read_states.as_ref().and_then(|m| m.get(&row.id)) {
            bytes += serialized_json_bytes(&row.id)?
                + 1
                + serialized_json_bytes(read)?
                + usize::from(read_entries > 0);
            read_entries += 1;
        }
        if let Some(created) = page.creation_times_ms.as_ref().and_then(|m| m.get(&row.id)) {
            bytes += serialized_json_bytes(&row.id)?
                + 1
                + serialized_json_bytes(created)?
                + usize::from(creation_entries > 0);
            creation_entries += 1;
        }
        if bytes > max_bytes {
            return Ok((index > 0).then_some(index));
        }
    }
    Ok(Some(page.data.len()))
}

async fn encode(
    page: ThreadListResponse,
) -> Result<ThreadListCompressedResponse, JSONRPCErrorError> {
    let preview_bytes: usize = page.data.iter().map(|row| row.preview.len()).sum();
    if page.data.len() <= 1 && preview_bytes < 32 * 1024 {
        return Ok(ThreadListCompressedResponse::Page(page));
    }
    tokio::task::spawn_blocking(move || {
        // Rows with short previews mostly repeat catalog metadata.
        let worth_encoding = preview_bytes < page.data.len() * 1024
            || page.data.iter().any(|row| {
                let preview = row.preview.as_bytes();
                let sample = &preview[..preview.len().min(2048)];
                preview.len() >= 1024 && gzip(sample).is_some()
            });
        if worth_encoding
            && let Ok(bytes) = serde_json::to_vec(&page)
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

    fn page() -> ThreadListResponse {
        let row = serde_json::json!({
            "id": "t", "sessionId": "t", "preview": "Read the receipt",
            "ephemeral": false, "modelProvider": "fixture", "createdAt": 0, "updatedAt": 0,
            "status": {"type": "idle"}, "cwd": "/project", "cliVersion": "test",
            "source": "cli", "turns": []
        });
        serde_json::from_value(serde_json::json!({
            "data": [row], "readStates": {}, "nextCursor": "more", "backwardsCursor": "previous"
        }))
        .unwrap()
    }

    #[test]
    fn decoded_byte_limits_include_escaped_strings_receipts_and_cursors() {
        let mut page = page();
        let mut row = page.data[0].clone();
        row.id = "b".into();
        row.preview = "read\n📎\t\"report\"".repeat(300);
        page.data.push(row);
        page.creation_times_ms = Some([("t".into(), 1), ("b".into(), 2)].into());
        page.read_states.as_mut().unwrap().insert(
            "b".into(),
            serde_json::from_value(serde_json::json!({"firstUnread":null, "revision":"r1"}))
                .unwrap(),
        );
        let bytes = serde_json::to_vec(&page).unwrap().len();
        assert_eq!(fitting_rows(&page, bytes).unwrap(), Some(2));
        assert_eq!(fitting_rows(&page, bytes - 1).unwrap(), Some(1));

        page.data.pop();
        page.read_states.as_mut().unwrap().clear();
        page.creation_times_ms.as_mut().unwrap().remove("b");
        let bytes = serde_json::to_vec(&page).unwrap().len();
        assert_eq!(fitting_rows(&page, bytes).unwrap(), Some(1));
        assert_eq!(fitting_rows(&page, bytes - 1).unwrap(), None);
    }

    #[tokio::test]
    async fn multiple_rows_compress_losslessly_even_on_short_pages() {
        let mut page = page();
        assert!(matches!(
            encode(page.clone()).await.unwrap(),
            ThreadListCompressedResponse::Page(_)
        ));
        for (rows, preview) in [
            (2, "Short note".to_owned()),
            (2, "Read the notes. ".repeat(200)),
            (25, "Short note".to_owned()),
        ] {
            page.data.resize(rows, page.data[0].clone());
            for (index, row) in page.data.iter_mut().enumerate() {
                row.id = index.to_string();
            }
            page.data[1].preview = preview;
            let ThreadListCompressedResponse::Gzip {
                decoded_bytes,
                web_catalog_gzip,
            } = encode(page.clone()).await.unwrap()
            else {
                panic!("expected a compressed catalog");
            };
            let compressed = STANDARD.decode(web_catalog_gzip).unwrap();
            let mut restored = Vec::new();
            GzDecoder::new(&compressed[..])
                .read_to_end(&mut restored)
                .unwrap();
            assert_eq!(restored.len(), decoded_bytes as usize);
            assert_eq!(
                serde_json::from_slice::<ThreadListResponse>(&restored).unwrap(),
                page
            );
        }
    }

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
