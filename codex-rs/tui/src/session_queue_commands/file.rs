//! Upload explicitly selected local files before adding their daemon paths to a queue.

use super::AppServerSession;
use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use codex_app_server_client::AppServerPath;
use codex_app_server_protocol::ClientRequest;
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
        "The attachment exceeds the 12 MiB file limit."
    );
    let mut bytes = Vec::with_capacity(size as usize);
    file.take(limit as u64 + 1)
        .read_to_end(&mut bytes)
        .wrap_err_with(|| format!("Could not read attachment {}", path.display()))?;
    ensure!(
        bytes.len() <= limit,
        "The attachment exceeds the 12 MiB file limit."
    );
    Ok(ThreadQueueUploadFileParams {
        thread_id: thread_id.to_string(),
        name: name.to_owned(),
        data_base64: STANDARD.encode(bytes),
    })
}

pub(super) async fn upload(
    server: &mut AppServerSession,
    thread_id: ThreadId,
    path: &Path,
) -> Result<UserInput> {
    let path = path.to_owned();
    let params = tokio::task::spawn_blocking(move || read_attachment(path, thread_id)).await??;
    let request = ClientRequest::ThreadQueueUploadFile {
        request_id: server.next_request_id(),
        params,
    };
    let reply: ThreadQueueUploadFileResponse = match server
        .request_handle()
        .request_typed(request)
        .await
    {
        Err(err) if crate::app_server_session::is_method_not_found(&err) => {
            return Err(eyre!(
                "The selected app server does not support queued file attachments. Update or restart it before retrying."
            ));
        }
        result => result.wrap_err("Could not upload the queued file")?,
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
