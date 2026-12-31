//! Upload explicitly selected local files before adding their daemon paths to a queue.

use crate::AppServerPath;
use crate::AppServerRequestHandle;
use base64::engine::general_purpose::STANDARD;
use base64::write::EncoderWriter;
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
use std::io;
use std::io::BufReader;
use std::io::Read;
use std::path::Path;
use std::path::PathBuf;

fn read_attachment(path: PathBuf, thread_id: ThreadId) -> Result<ThreadQueueUploadFileParams> {
    let name = path
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or_else(|| eyre!("Choose an attachment with a UTF-8 filename."))?;
    let file = open_regular_file(&path, RegularFileMode::Read)
        .wrap_err_with(|| format!("Could not open attachment {}", path.display()))?;
    let limit = ThreadQueueUploadFileParams::MAX_FILE_BYTES;
    let size = file.metadata()?.len();
    ensure!(
        size <= limit as u64,
        "The attachment exceeds {limit} bytes."
    );
    let size = size as usize;
    let reader = file.take(limit as u64 + 1);
    let mut reader = BufReader::with_capacity((size + 1).min(48 * 1024), reader);
    let mut encoder = EncoderWriter::new(Vec::with_capacity(size.div_ceil(3) * 4), &STANDARD);
    let read = io::copy(&mut reader, &mut encoder)
        .wrap_err_with(|| format!("Could not read attachment {}", path.display()))?;
    ensure!(
        read <= limit as u64,
        "The attachment exceeds {limit} bytes."
    );
    Ok(ThreadQueueUploadFileParams {
        thread_id: thread_id.to_string(),
        name: name.to_owned(),
        data_base64: String::from_utf8(encoder.finish()?)?,
    })
}

/// Upload a private copy and return the prompt part referring to its daemon-host path.
pub async fn upload_prompt_file(
    handle: AppServerRequestHandle,
    request_id: RequestId,
    thread_id: ThreadId,
    path: &Path,
) -> Result<UserInput> {
    let path = path.to_owned();
    let params = tokio::task::spawn_blocking(move || read_attachment(path, thread_id)).await??;
    let request = ClientRequest::ThreadQueueUploadFile { request_id, params };
    let reply: ThreadQueueUploadFileResponse = match handle.request_typed(request).await {
        Err(err) if crate::is_method_not_found(&err) => {
            return Err(eyre!(
                "The selected app server does not support prompt file attachments. Update or restart it before retrying."
            ));
        }
        result => result.wrap_err("Could not upload the prompt file")?,
    };
    ensure!(
        AppServerPath::from_absolute_str(&reply.path).is_some(),
        "The app server returned an invalid attachment path."
    );
    Ok(UserInput::Text {
        text: format!("Attached file {}", serde_json::to_string(&reply.path)?),
        text_elements: Vec::new(),
    })
}
