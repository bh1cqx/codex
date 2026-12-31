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
        [] => (source.cwd, Vec::new()),
        [environment] if environment.environment_id == codex_exec_server::LOCAL_ENVIRONMENT_ID => (
            environment.cwd.clone(),
            environment.runtime_workspace_roots.clone(),
        ),
        _ => anyhow::bail!(
            "This daemon cannot preserve the parent's selected environments for this fork."
        ),
    };
    anyhow::ensure!(
        !source.model_provider.is_empty(),
        "app server did not report the parent's model provider"
    );
    let response: ThreadForkResponse = client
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
        .await?;
    let fork =
        Uuid::parse_str(&response.thread.id).context("app server returned an invalid fork ID")?;
    anyhow::ensure!(
        fork != parent,
        "app server returned the parent as its own fork"
    );
    Ok(response)
}
