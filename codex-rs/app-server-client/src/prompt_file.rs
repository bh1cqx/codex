//! Upload ordinary files and refer to their daemon-host paths in prompts.

use crate::AppServerPath;
use crate::AppServerRequestHandle;
use base64_simd::STANDARD;
use codex_app_server_protocol::ClientRequest;
use codex_app_server_protocol::RequestId;
use codex_app_server_protocol::ThreadQueueUploadFileParams;
use codex_app_server_protocol::ThreadQueueUploadFileResponse;
use codex_app_server_protocol::UserInput;
use codex_protocol::ThreadId;
use codex_utils_path::RegularFileMode;
use codex_utils_path::open_regular_file;
use color_eyre::eyre::Result;
use color_eyre::eyre::WrapErr;
use color_eyre::eyre::ensure;
use color_eyre::eyre::eyre;
use futures::StreamExt;
use futures::TryStreamExt;
use futures::stream;
use std::io::Read;
use std::path::Path;
use std::path::PathBuf;

fn read_attachment(path: &Path, thread_id: ThreadId) -> Result<ThreadQueueUploadFileParams> {
    let name = path
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or_else(|| eyre!("Choose an attachment with a UTF-8 filename."))?;
    let file = open_regular_file(path, RegularFileMode::Read)?;
    let limit = ThreadQueueUploadFileParams::MAX_FILE_BYTES;
    let size = file.metadata()?.len();
    ensure!(
        size <= limit as u64,
        "The attachment exceeds {limit} bytes."
    );
    let size = size as usize;
    let data_base64 = encode_attachment(file, size, limit)?;
    Ok(ThreadQueueUploadFileParams {
        thread_id: thread_id.to_string(),
        name: name.to_owned(),
        data_base64,
    })
}

fn encode_attachment(reader: impl Read, size: usize, limit: usize) -> Result<String> {
    // Full chunks are multiples of three, so only the final chunk receives padding.
    const CHUNK: usize = 48 * 1024;
    let mut reader = reader.take(limit as u64 + 1);
    let mut encoded = String::with_capacity(STANDARD.encoded_length(size));
    let mut buffer = Vec::with_capacity((size + 1).min(CHUNK));
    let mut total = 0;
    loop {
        buffer.clear();
        reader
            .by_ref()
            .take(CHUNK as u64)
            .read_to_end(&mut buffer)?;
        total += buffer.len();
        ensure!(total <= limit, "The attachment exceeds {limit} bytes.");
        // Unoptimized builds spend more time dispatching vector operations than encoding.
        if cfg!(debug_assertions) {
            base64::Engine::encode_string(
                &base64::engine::general_purpose::STANDARD,
                &buffer,
                &mut encoded,
            );
        } else {
            STANDARD.encode_append(&buffer, &mut encoded);
        }
        if buffer.len() < CHUNK {
            return Ok(encoded);
        }
    }
}

/// Upload prompt files in argument order. Matching peers can overlap two transfers.
pub async fn upload_prompt_files(
    handle: AppServerRequestHandle,
    mut next_id: impl FnMut() -> RequestId,
    thread_id: ThreadId,
    paths: &[PathBuf],
    same_build: bool,
) -> Result<Vec<UserInput>> {
    stream::iter(paths)
        .map(|path| upload_prompt_file(handle.clone(), next_id(), thread_id, path))
        .buffered(if same_build { 2 } else { 1 })
        .try_collect()
        .await
}

/// Upload one file and return its quoted daemon-host path as prompt text.
pub async fn upload_prompt_file(
    handle: AppServerRequestHandle,
    request_id: RequestId,
    thread_id: ThreadId,
    path: &Path,
) -> Result<UserInput> {
    let local_path = path.to_owned();
    let params = tokio::task::spawn_blocking(move || {
        read_attachment(&local_path, thread_id)
            .wrap_err_with(|| format!("Could not read attachment {}", local_path.display()))
    })
    .await??;
    let request = ClientRequest::ThreadQueueUploadFile { request_id, params };
    let reply: ThreadQueueUploadFileResponse = match handle.request_typed(request).await {
        Err(err) if crate::is_method_not_found(&err) => {
            return Err(eyre!(
                "The selected app server does not support prompt file attachments. Update or restart it before retrying {}.",
                path.display()
            ));
        }
        result => {
            result.wrap_err_with(|| format!("Could not upload attachment {}", path.display()))?
        }
    };
    ensure!(
        AppServerPath::from_absolute_str(&reply.path).is_some(),
        "The app server returned an invalid attachment path for {}.",
        path.display()
    );
    Ok(UserInput::Text {
        text: format!("Attached file {}", serde_json::to_string(&reply.path)?),
        text_elements: Vec::new(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::AppServerClient;
    use crate::CloudClient;
    use crate::CloudOperation;
    use pretty_assertions::assert_eq;
    use std::time::Duration;

    #[test]
    fn short_reads_and_padding_preserve_the_attachment_bytes() -> Result<()> {
        struct ShortReads<'a>(&'a [u8]);

        impl Read for ShortReads<'_> {
            fn read(&mut self, buffer: &mut [u8]) -> std::io::Result<usize> {
                let len = buffer.len().min(7);
                self.0.read(&mut buffer[..len])
            }
        }

        const BOUNDARY: usize = 48 * 1024;
        let data: Vec<_> = (0..2 * BOUNDARY + 2).map(|i| i as u8).collect();
        for size in [0, 1, 2, 3, BOUNDARY - 1, BOUNDARY, BOUNDARY + 1, data.len()] {
            assert_eq!(
                encode_attachment(ShortReads(&data[..size]), 0, size)?,
                STANDARD.encode_to_string(&data[..size])
            );
        }
        let error = encode_attachment(ShortReads(&data), BOUNDARY, BOUNDARY).unwrap_err();
        assert!(error.to_string().contains("exceeds"));
        Ok(())
    }

    #[tokio::test]
    async fn matching_peer_can_receive_two_files_before_acknowledging_the_first() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let files = ["alpha", "beta"].map(|name| temp.path().join(name));
        for file in &files {
            std::fs::write(file, b"file")?;
        }
        let (client, mut requests, _events) = CloudClient::channel(2);
        let mut ids = (1..).map(RequestId::Integer);
        let upload = upload_prompt_files(
            AppServerClient::Cloud(client).request_handle(),
            || ids.next().unwrap(),
            ThreadId::new(),
            &files,
            true,
        );
        let reply = async {
            let mut pending = Vec::new();
            for _ in &files {
                let command = requests.recv().await.unwrap();
                let CloudOperation::Request(request) = command.operation else {
                    panic!("expected upload")
                };
                let ClientRequest::ThreadQueueUploadFile {
                    request_id: RequestId::Integer(id),
                    params,
                } = *request
                else {
                    panic!("expected file data")
                };
                pending.push((id, params.name, command.response));
            }
            pending.sort_by_key(|(id, _, _)| std::cmp::Reverse(*id));
            for (_, name, response) in pending {
                response
                    .send(Ok(Ok(serde_json::json!({"path":format!("/saved/{name}")}))))
                    .unwrap();
            }
        };
        let (result, ()) = tokio::time::timeout(Duration::from_secs(5), async {
            tokio::join!(upload, reply)
        })
        .await?;
        let texts: Vec<_> = result?
            .into_iter()
            .map(|part| match part {
                UserInput::Text { text, .. } => text,
                _ => panic!("expected an uploaded path"),
            })
            .collect();
        assert_eq!(
            texts,
            [
                r#"Attached file "/saved/alpha""#,
                r#"Attached file "/saved/beta""#
            ]
        );
        Ok(())
    }
}
