use super::ThreadListDelivery;
use super::ThreadRequestProcessor;
use super::thread_read_view_error;
use super::unmaterialized_turns_message;
use crate::error_code::internal_error;
use crate::error_code::invalid_request;
use codex_app_server_protocol::ClientResponsePayload;
use codex_app_server_protocol::JSONRPCErrorError;
use codex_app_server_protocol::ThreadSideChatCountParams;
use codex_app_server_protocol::ThreadWorktreeReadLinkedParams;
use codex_app_server_protocol::ThreadWorktreeReadParams;
use codex_app_server_protocol::ThreadWorktreeReadResponse;
use codex_protocol::ThreadId;

impl ThreadRequestProcessor {
    pub(crate) async fn thread_worktree_read_linked(
        &self,
        params: ThreadWorktreeReadLinkedParams,
    ) -> Result<Option<ClientResponsePayload>, JSONRPCErrorError> {
        let Some(side) = params.side_thread_id else {
            let id = ThreadId::from_string(&params.thread_id)
                .map_err(|err| invalid_request(format!("invalid main session id: {err}")))?;
            let result = self.active_main_worktree(id).await?;
            return Ok(Some(ClientResponsePayload::ThreadWorktreeReadLinked(
                result,
            )));
        };
        let main = ThreadId::from_string(&params.thread_id)
            .map_err(|err| invalid_request(format!("invalid main session id: {err}")))?;
        let child = ThreadId::from_string(&side)
            .map_err(|err| invalid_request(format!("invalid side chat id: {err}")))?;
        let visible = || async {
            let query = ThreadSideChatCountParams::for_link(main.to_string(), child.to_string());
            let page = self
                .thread_list(query.list, ThreadListDelivery::SideIds(None))
                .await?;
            Ok(
                matches!(page,Some(ClientResponsePayload::ThreadListSideChatIds(list)) if list.ids.as_slice()==[child.to_string()]),
            )
        };
        let result = catalog_worktree(visible, self.resolve_thread_worktree(child)).await?;
        Ok(Some(ClientResponsePayload::ThreadWorktreeReadLinked(
            result,
        )))
    }

    pub(crate) async fn thread_worktree_read(
        &self,
        params: ThreadWorktreeReadParams,
    ) -> Result<Option<ClientResponsePayload>, JSONRPCErrorError> {
        let id = ThreadId::from_string(&params.thread_id)
            .map_err(|err| invalid_request(format!("invalid thread id: {err}")))?;
        let result = if params.current_account_only == Some(true) {
            self.active_main_worktree(id).await?
        } else {
            self.resolve_thread_worktree(id).await?
        };
        Ok(Some(result.into()))
    }

    async fn active_main_worktree(
        &self,
        id: ThreadId,
    ) -> Result<ThreadWorktreeReadResponse, JSONRPCErrorError> {
        let db = self.saved_membership_db("thread/worktree/read").await?;
        catalog_worktree(
            || self.saved_thread_visible(&db, id),
            self.resolve_thread_worktree(id),
        )
        .await
    }

    async fn resolve_thread_worktree(
        &self,
        id: ThreadId,
    ) -> Result<ThreadWorktreeReadResponse, JSONRPCErrorError> {
        let cwd = if let Ok(thread) = self.thread_manager.get_thread(id).await {
            let snapshot = thread.configured_snapshot().await;
            if snapshot.ephemeral {
                return Err(invalid_request("The saved session is unavailable."));
            }
            match snapshot.environment_selections() {
                [] => snapshot.cwd().to_path_buf(),
                [local] if local.environment_id == codex_exec_server::LOCAL_ENVIRONMENT_ID => {
                    local.cwd.to_path_buf()
                }
                _ => {
                    return Err(invalid_request(
                        "This session has no single local execution environment.",
                    ));
                }
            }
        } else if let Some(store) = self.local_store()
            && let Some(cwd) = store.indexed_worktree_cwd(id).await
        {
            cwd
        } else {
            self.read_stored_thread_for_read(id, false)
                .await
                .map_err(thread_read_view_error)?
                .ok_or_else(|| invalid_request("The saved session is unavailable."))?
                .cwd
        };
        if !cwd.is_absolute() {
            return Err(invalid_request(
                "The session has no absolute working directory.",
            ));
        }
        let command = match self.latest_command_cwd(id.to_string()).await {
            Ok(command) => command.map(|path| path.to_path_buf()),
            Err(err)
                if err.message == format!("no rollout found for thread id {id}")
                    || err.message == unmaterialized_turns_message(id) =>
            {
                None
            }
            Err(err) => return Err(err),
        };
        crate::worktree::resolve(&cwd, command)
            .await
            .map_err(|err| internal_error(err.to_string()))
    }
}

async fn catalog_worktree<F: Future<Output = Result<bool, JSONRPCErrorError>>>(
    visible: impl Fn() -> F,
    lookup: impl Future<Output = Result<ThreadWorktreeReadResponse, JSONRPCErrorError>>,
) -> Result<ThreadWorktreeReadResponse, JSONRPCErrorError> {
    let unavailable = || invalid_request("The saved session is unavailable.");
    if !visible().await? {
        return Err(unavailable());
    }
    let result = lookup.await;
    if !visible().await? {
        return Err(unavailable());
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;

    #[tokio::test]
    async fn catalog_worktree_requires_membership_before_and_after_discovery() {
        let member = Cell::new(false);
        let calls = Cell::new(0);
        let lookup = async || {
            calls.set(calls.get() + 1);
            member.set(false);
            Ok(ThreadWorktreeReadResponse { worktree: None })
        };
        let visible = || std::future::ready(Ok(member.get()));
        let refused = catalog_worktree(visible, lookup()).await.unwrap_err();
        assert_eq!(calls.get(), 0);
        member.set(true);
        let withdrawn = catalog_worktree(visible, lookup()).await.unwrap_err();
        assert_eq!(calls.get(), 1);
        assert_eq!(withdrawn, refused);
    }
}
