//! Resolve a persistent fork from its source without acquiring the source writer.

use super::*;
use codex_protocol::protocol::ThreadSettingsSnapshot;

pub(crate) enum ForkConfig {
    Default,
    Parent(Option<ReasoningEffort>),
    Directory(Box<Config>),
}

impl ThreadRequestProcessor {
    #[allow(clippy::too_many_arguments)]
    pub(super) async fn parent_fork_options(
        &self,
        source: &StoredThread,
        history: &InitialHistory,
        live_settings: Option<&ThreadSettingsSnapshot>,
        environments: Option<Vec<TurnEnvironmentRequest>>,
        effort: Option<ReasoningEffort>,
        mut overrides: ConfigOverrides,
        client_mcp_extensions: ClientMcpExtensions,
    ) -> Result<StartThreadOptions, JSONRPCErrorError> {
        let latest = live_settings.or_else(|| latest_persisted_model_settings(history));
        let provider = latest
            .map(|s| s.model_provider_id.as_str())
            .filter(|id| !id.is_empty())
            .or_else(|| {
                (!source.model_provider.is_empty()).then_some(source.model_provider.as_str())
            });
        if overrides.model.is_none() {
            overrides.model = latest
                .map(|s| s.model.clone())
                .or_else(|| source.model.clone());
        }
        let effort = effort.or_else(|| {
            latest
                .map(|settings| settings.reasoning_effort.clone())
                .unwrap_or_else(|| source.reasoning_effort.clone())
        });
        let request = effort.as_ref().map(|effort| {
            HashMap::from([(
                "model_reasoning_effort".into(),
                serde_json::Value::String(effort.to_string()),
            )])
        });
        if let Some(settings) = live_settings.or_else(|| history.resumed_thread_settings()) {
            overrides.cwd = Some(settings.cwd.to_path_buf());
            overrides
                .workspace_roots
                .clone_from(&settings.runtime_workspace_roots);
        } else {
            // Older rollouts can record native roots only in the source's startup metadata.
            overrides.cwd = Some(source.cwd.clone());
            let (_, roots) = saved_resume_workspaces(history);
            overrides.workspace_roots = roots
                .map(|(_, roots)| {
                    roots
                        .into_iter()
                        .map(AbsolutePathBuf::from_absolute_path_checked)
                        .collect::<std::io::Result<Vec<_>>>()
                })
                .transpose()
                .map_err(|e| invalid_params(format!("Invalid saved workspace root: {e}")))?;
        }
        overrides.reviewer_workspace_roots = self.reviewer_workspace_roots(environments.as_deref());
        let mut config = self
            .config_manager
            .load_for_resume(provider, request, overrides, None)
            .await
            .map_err(|e| config_load_error(&e))?;
        if effort.is_none() {
            config.model_reasoning_effort = None;
        }
        Ok(StartThreadOptions {
            environments,
            client_mcp_extensions,
            ..StartThreadOptions::new(config)
        })
    }
}
