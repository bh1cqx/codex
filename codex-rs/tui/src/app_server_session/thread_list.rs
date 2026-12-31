//! Session listing and the TUI's hosted discovery scope.

use super::*;
use codex_app_server_protocol::ThreadListCwdFilter;

// Match desktop's hosted app-server discovery allowlist.
pub(crate) const CLOUD_ORIGINATORS: [&str; 2] = ["codex_cloud", "codex_work_cca"];

pub(crate) fn discovery_originators(handle: &AppServerRequestHandle) -> Option<Vec<String>> {
    matches!(handle, AppServerRequestHandle::Cloud(_))
        .then(|| CLOUD_ORIGINATORS.map(str::to_owned).into())
}

impl AppServerSession {
    pub(crate) fn require_history_account_filter(&self) -> Result<()> {
        color_eyre::eyre::ensure!(
            self.uses_embedded_app_server()
                || self
                    .server_version()
                    .and_then(|version| semver::Version::parse(version).ok())
                    .is_some_and(|version| version >= semver::Version::new(0, 170, 0)),
            "This daemon cannot verify the saved session’s account."
        );
        Ok(())
    }

    pub(crate) async fn discover_threads(
        &mut self,
        mut params: ThreadListParams,
    ) -> Result<ThreadListResponse> {
        params.originators = discovery_originators(&self.request_handle);
        self.thread_list(params).await
    }

    pub(crate) async fn discover_latest_thread(
        &mut self,
        mut params: ThreadListParams,
    ) -> Result<ThreadListResponse> {
        params.originators = discovery_originators(&self.request_handle);
        self.thread_list_metadata(params).await
    }

    pub(crate) async fn thread_list_metadata(
        &mut self,
        params: ThreadListParams,
    ) -> Result<ThreadListResponse> {
        if self.thread_params_mode() == ThreadParamsMode::Cloud
            || !crate::session_export_command::same_history_build(self)
        {
            return self.thread_list(params).await;
        }
        let request_id = self.next_request_id();
        self.request_handle
            .request_typed(ClientRequest::ThreadListMetadata { request_id, params })
            .await
            .wrap_err("thread/list/metadata failed during TUI session lookup")
    }

    pub(crate) async fn thread_list(
        &mut self,
        mut params: ThreadListParams,
    ) -> Result<ThreadListResponse> {
        let Some(ThreadListCwdFilter::Many(cwds)) = &params.cwd else {
            return self.thread_list_exact(params).await;
        };
        let result = self.thread_list_exact(params.clone()).await;
        if let Err(error) = &result
            && rejects_cwd_array(error)
            && let Some(cwd) = cwds.first()
        {
            // Repository discovery puts the originally requested CWD first.
            params.cwd = Some(ThreadListCwdFilter::One(cwd.clone()));
            return self.thread_list_exact(params).await;
        }
        result
    }

    pub(crate) async fn thread_list_exact(
        &mut self,
        params: ThreadListParams,
    ) -> Result<ThreadListResponse> {
        let request_id = self.next_request_id();
        self.request_handle
            .request_typed(ClientRequest::ThreadList { request_id, params })
            .await
            .wrap_err("thread/list failed during TUI session lookup")
    }
}

pub(crate) fn rejects_cwd_array(error: &color_eyre::Report) -> bool {
    let Some(TypedRequestError::Server { source, .. }) = error.downcast_ref() else {
        return false;
    };
    matches!(
        source.code,
        JSONRPC_INVALID_REQUEST | JSONRPC_INVALID_PARAMS
    ) && source.message.contains("invalid type: sequence")
        && source.message.contains("expected a string")
}

#[cfg(test)]
#[path = "thread_list_tests.rs"]
mod tests;
