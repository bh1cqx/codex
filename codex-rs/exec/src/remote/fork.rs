use super::*;
use codex_app_server_protocol::ThreadReadMetadataParams;
use codex_protocol::openai_models::ReasoningEffort;

pub(super) async fn create(
    client: &AppServerClient,
    ids: &mut RequestIdSequencer,
    parent: Uuid,
    model: Option<String>,
    effort: Option<&ReasoningEffort>,
) -> anyhow::Result<ThreadForkResponse> {
    let response: ThreadForkResponse = match client
        .request_typed(ClientRequest::ThreadForkWithParentSettings {
            request_id: ids.next(),
            params: codex_app_server_protocol::ThreadForkWithParentSettingsParams {
                thread_id: parent.to_string(),
                model: model.clone(),
                effort: effort.cloned(),
            },
        })
        .await
    {
        Err(error) if fork_method_unavailable(&error) => {
            legacy_fork(client, ids, parent, model, effort).await?
        }
        result => result?,
    };
    let fork =
        Uuid::parse_str(&response.thread.id).context("app server returned an invalid fork ID")?;
    anyhow::ensure!(
        fork != parent,
        "app server returned the parent as its own fork"
    );
    if let Some(source) = &response.thread.forked_from_id {
        anyhow::ensure!(
            Uuid::parse_str(source).ok() == Some(parent),
            "app server returned a fork of a different session"
        );
    }
    Ok(response)
}

// A dispatch error confirms the server never began creating a fork.
fn fork_method_unavailable(error: &TypedRequestError) -> bool {
    let TypedRequestError::Server { method, source } = error else {
        return false;
    };
    let message = source
        .message
        .strip_prefix("Invalid request: ")
        .unwrap_or(&source.message);
    let reason = message
        .split_once(", expected")
        .map_or(message, |(reason, _)| reason);
    (source.code == -32601 && reason.eq_ignore_ascii_case("method not found"))
        || (matches!(source.code, -32602..=-32600)
            && (reason == format!("unknown variant `{method}`")
                || reason == format!("unknown method `{method}`")
                || reason == format!("Method not found: {method}")))
}

async fn legacy_fork(
    client: &AppServerClient,
    ids: &mut RequestIdSequencer,
    parent: Uuid,
    model: Option<String>,
    effort: Option<&ReasoningEffort>,
) -> anyhow::Result<ThreadForkResponse> {
    let thread_id = parent.to_string();
    let metadata: ThreadReadResponse = match client
        .request_typed(ClientRequest::ThreadReadMetadata {
            request_id: ids.next(),
            params: ThreadReadMetadataParams {
                thread_id: thread_id.clone(),
                expected_label: None,
            },
        })
        .await
    {
        Err(error) if codex_app_server_client::is_method_not_found(&error) => {
            client
                .request_typed(ClientRequest::ThreadRead {
                    request_id: ids.next(),
                    params: ThreadReadParams {
                        thread_id: thread_id.clone(),
                        include_turns: false,
                    },
                })
                .await?
        }
        result => result?,
    };
    let source = metadata.thread;
    anyhow::ensure!(
        source.id == thread_id,
        "app server returned a different fork source"
    );
    let environments = source.environments.as_deref().context(
        "This daemon cannot report the saved workspace roots for an unloaded fork source. Update the daemon or open the parent session first.",
    )?;
    let (cwd, roots) = match environments {
        [environment] if environment.environment_id == codex_exec_server::LOCAL_ENVIRONMENT_ID => (
            environment.cwd.clone(),
            environment.runtime_workspace_roots.clone(),
        ),
        _ => anyhow::bail!(
            "This daemon cannot preserve the parent's executor selection. Update the daemon to fork this session."
        ),
    };
    anyhow::ensure!(
        !source.model_provider.is_empty(),
        "app server did not report the parent's model provider"
    );
    Ok(client
        .request_typed(ClientRequest::ThreadFork {
            request_id: ids.next(),
            params: ThreadForkParams {
                thread_id,
                exclude_turns: true,
                defer_goal_continuation: true,
                cwd: Some(cwd.as_str().to_owned()),
                runtime_workspace_roots: Some(roots),
                model: model.or(source.model),
                model_provider: Some(source.model_provider),
                config: effort.or(source.reasoning_effort.as_ref()).map(|level| {
                    HashMap::from([("model_reasoning_effort".into(), serde_json::json!(level))])
                }),
                ..Default::default()
            },
        })
        .await?)
}

#[cfg(test)]
mod tests {
    use super::*;
    use codex_app_server_protocol::JSONRPCErrorError;

    #[test]
    fn fallback_only_retries_an_unrecognized_fork_method() {
        let method = "thread/fork/withParentSettings";
        for (code, message, unavailable) in [
            (
                -32600,
                "Invalid request: unknown variant `thread/fork/withParentSettings`, expected one of `thread/start`, `thread/fork`",
                true,
            ),
            (-32601, "Method not found", true),
            (
                -32602,
                "unknown method `thread/fork/withParentSettings`",
                true,
            ),
            (-32601, "paginated_threads is not supported yet", false),
            (
                -32600,
                "unknown variant `feature`, expected another value",
                false,
            ),
            (-32001, "server busy", false),
        ] {
            let error = TypedRequestError::Server {
                method: method.into(),
                source: JSONRPCErrorError {
                    code,
                    message: message.into(),
                    data: None,
                },
            };
            assert_eq!(fork_method_unavailable(&error), unavailable, "{message}");
        }
        let disconnected = TypedRequestError::Transport {
            method: method.into(),
            source: std::io::ErrorKind::ConnectionReset.into(),
        };
        assert!(!fork_method_unavailable(&disconnected));
    }
}
