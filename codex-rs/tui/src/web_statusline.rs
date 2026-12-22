//! Shared provider discovery, selection, and resource validation for the local browser console.
use crate::bottom_pane::StatusLineItem;
use crate::statusline_provider::LOOKUP_TIMEOUT;
use crate::statusline_provider::ProviderId;
use crate::statusline_provider::ProviderSelection;
use crate::statusline_provider::ResolvedStatuslineProvider;
use crate::statusline_provider::StatuslineProvider;
use crate::statusline_provider::discovery;
use crate::statusline_provider::resource::decode_tree;
use crate::ui_tree::UI_EXTENSIONS_VERSION;
use codex_app_server_client::AppServerRequestHandle;
use codex_app_server_client::DEFAULT_IN_PROCESS_CHANNEL_CAPACITY;
use codex_app_server_client::RemoteAppServerClient;
use codex_app_server_client::RemoteAppServerConnectArgs;
use codex_app_server_client::RemoteAppServerEndpoint;
use codex_app_server_protocol::ClientRequest;
use codex_app_server_protocol::ConfigReadParams;
use codex_app_server_protocol::ConfigValueWriteParams;
use codex_app_server_protocol::MergeStrategy;
use codex_app_server_protocol::RequestId;
use codex_config::types::StatusLineProviderId;
use codex_config::types::StatusLineSelection;
use codex_protocol::ThreadId;
use codex_utils_absolute_path::AbsolutePathBuf;
use codex_utils_path_uri::PathUri;
use futures::StreamExt;
use serde::Deserialize;
use serde_json::Value;
use serde_json::json;
use std::path::Path;
use tokio::task::JoinHandle;
use tokio::time::Instant;
use uuid::Uuid;

pub struct StatusLineClient {
    client: AppServerRequestHandle,
    events: JoinHandle<()>,
    choices: std::sync::Mutex<Option<(ThreadId, Vec<StatuslineProvider>)>>,
}

impl Drop for StatusLineClient {
    fn drop(&mut self) {
        self.events.abort();
    }
}

#[derive(Deserialize)]
struct Settings {
    config: Value,
}

impl Settings {
    fn provider(&self) -> anyhow::Result<Option<StatusLineProviderId>> {
        let Some(value) = self.config["tui"]
            .get("status_line_provider")
            .filter(|v| !v.is_null())
        else {
            return Ok(None);
        };
        Ok(match StatusLineSelection::deserialize(value)? {
            StatusLineSelection::Builtin(_) => None,
            StatusLineSelection::Mcp(id) => Some(id),
        })
    }

    fn status_line_items(&self) -> Result<Vec<StatusLineItem>, &'static str> {
        let tui = &self.config["tui"];
        let items: Vec<String> =
            if let Some(rows) = tui.get("status_line_rows").filter(|value| !value.is_null()) {
                Vec::<Vec<String>>::deserialize(rows)
                    .map_err(
                        |_| "tui.status_line_rows must be an array of arrays of status item names.",
                    )?
                    .into_iter()
                    .flatten()
                    .collect()
            } else if let Some(items) = tui["status_line"].as_array() {
                items
                    .iter()
                    .filter_map(Value::as_str)
                    .map(str::to_owned)
                    .collect()
            } else {
                crate::chatwidget::DEFAULT_STATUS_LINE_ITEMS
                    .iter()
                    .map(|item| (*item).to_owned())
                    .collect()
            };
        Ok(items.iter().filter_map(|item| item.parse().ok()).collect())
    }
}

fn id() -> RequestId {
    RequestId::String(Uuid::new_v4().to_string())
}

impl StatusLineClient {
    pub async fn connect(socket: &Path) -> anyhow::Result<Self> {
        let mut remote = RemoteAppServerClient::connect(RemoteAppServerConnectArgs {
            endpoint: RemoteAppServerEndpoint::UnixSocket {
                socket_path: AbsolutePathBuf::from_absolute_path(socket)?,
            },
            client_name: "codex-web-statusline".to_string(),
            client_version: env!("CARGO_PKG_VERSION").to_string(),
            experimental_api: true,
            required_human_approval: false,
            mcp_server_openai_form_elicitation: false,
            opt_out_notification_methods: Vec::new(),
            channel_capacity: DEFAULT_IN_PROCESS_CHANNEL_CAPACITY,
        })
        .await?;
        let client = AppServerRequestHandle::Remote(remote.request_handle());
        let events = tokio::spawn(async move { while remote.next_event().await.is_some() {} });
        Ok(Self {
            client,
            events,
            choices: Default::default(),
        })
    }

    pub fn connected(&self) -> bool {
        !self.events.is_finished()
    }

    async fn settings(&self) -> anyhow::Result<Settings> {
        self.client
            .request_typed(ClientRequest::ConfigRead {
                request_id: id(),
                params: ConfigReadParams {
                    include_layers: false,
                    exclude_origins: None,
                    cwd: None,
                },
            })
            .await
            .map_err(|_| anyhow::anyhow!("The status line configuration could not be read."))
    }

    pub async fn list(&self, thread: ThreadId) -> anyhow::Result<Value> {
        let settings = self.settings().await?;
        let selected = settings.provider()?;
        let mut known: Vec<_> = settings.config["mcp_servers"]
            .as_object()
            .into_iter()
            .flat_map(|servers| servers.keys())
            .map(|s| s.as_str().into())
            .collect();
        if let Some(provider) = &selected {
            known.push(provider.server.as_str().into());
        }
        known.sort();
        known.dedup();
        let mut updates = discovery::refresh_statusline_providers(self.client.clone(), known);
        let mut providers = Vec::new();
        let mut incomplete = false;
        while let Some(update) = updates.next().await {
            match update {
                discovery::DiscoveryUpdate::Server(_, Ok(found)) => providers.extend(found),
                discovery::DiscoveryUpdate::Server(_, Err(_))
                | discovery::DiscoveryUpdate::InventoryFailed(_) => incomplete = true,
            }
        }
        providers.sort_by(|a, b| a.title.cmp(&b.title).then_with(|| a.id.cmp(&b.id)));
        providers.dedup_by(|a, b| a.id == b.id);
        let rows:Vec<_>=providers.iter().map(|p|json!({"id":StatusLineProviderId::from(&p.id),"title":p.title,"plugin":p.plugin_label})).collect();
        *self
            .choices
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = Some((thread, providers));
        Ok(json!({"selected":selected,"providers":rows,"incomplete":incomplete}))
    }

    async fn resolve(
        &self,
        thread: ThreadId,
        cwd: &Path,
        selection: &StatusLineProviderId,
    ) -> anyhow::Result<ResolvedStatuslineProvider> {
        let cwd: PathUri = AbsolutePathBuf::from_absolute_path(cwd)?.into();
        let key = ProviderId::from(selection);
        ResolvedStatuslineProvider::lookup(
            &self.client,
            thread,
            &cwd,
            ProviderSelection::Saved(&key),
            Instant::now() + LOOKUP_TIMEOUT,
        )
        .await
        .map_err(|_| anyhow::anyhow!("Status line provider lookup failed."))?
        .ok_or_else(|| {
            anyhow::anyhow!("This status line provider is unavailable for the selected session.")
        })
    }

    pub async fn select(
        &self,
        thread: ThreadId,
        cwd: &Path,
        selected: Option<&StatusLineProviderId>,
    ) -> anyhow::Result<Value> {
        if let Some(choice) = selected {
            let key = ProviderId::from(choice);
            let advertisement = self
                .choices
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .as_ref()
                .filter(|(owner, _)| *owner == thread)
                .and_then(|(_, rows)| rows.iter().find(|p| p.id == key))
                .cloned()
                .ok_or_else(|| {
                    anyhow::anyhow!("Refresh the provider list before choosing a status line.")
                })?;
            let resolved = self.resolve(thread, cwd, choice).await?;
            anyhow::ensure!(
                resolved.provider() == &advertisement,
                "The status line provider changed. Refresh the list."
            );
        }
        let value = selected.map_or_else(|| json!("default"), |id| json!(id));
        let _: Value = self
            .client
            .request_typed(ClientRequest::ConfigValueWrite {
                request_id: id(),
                params: ConfigValueWriteParams {
                    key_path: "tui.status_line_provider".into(),
                    value,
                    merge_strategy: MergeStrategy::Replace,
                    file_path: None,
                    expected_version: None,
                },
            })
            .await
            .map_err(|_| anyhow::anyhow!("The status line setting could not be saved."))?;
        let active = self.settings().await?.provider()?;
        anyhow::ensure!(
            active.as_ref() == selected,
            "The effective configuration selected a different status line."
        );
        Ok(json!({"selected":active}))
    }

    pub async fn read(
        &self,
        thread: ThreadId,
        cwd: &Path,
        mut snapshot: Value,
    ) -> anyhow::Result<Value> {
        let settings = self.settings().await?;
        let selected = settings.provider()?;
        let Some(choice) = &selected else {
            return Ok(json!({"selected":null,"tree":null}));
        };
        let items = match settings.status_line_items() {
            Ok(items) => items,
            Err(error) => return Ok(json!({"selected":selected,"tree":null,"error":error})),
        };
        let provider = match self.resolve(thread, cwd, choice).await {
            Ok(provider) => provider,
            Err(_) => {
                return Ok(
                    json!({"selected":selected,"tree":null,"error":"The selected status line provider is unavailable."}),
                );
            }
        };
        snapshot["app"] = json!({"cli_version":env!("CARGO_PKG_VERSION"),"ui_extensions_version":UI_EXTENSIONS_VERSION,"display_mode":"standard"});
        snapshot["config"] = json!({"statusline_items":items});
        if let Some(profile) = settings.config["profile"].as_str() {
            snapshot["config"]["profile"] = json!(profile);
        }
        snapshot["thread"]["id"] = json!(thread.to_string());
        snapshot["thread"]["workspace"] = json!({"cwd":cwd});
        let result = tokio::time::timeout(LOOKUP_TIMEOUT, provider.read(snapshot)).await;
        let tree = match result {
            Ok(Ok(resource)) => match decode_tree(&provider.provider().uri, &resource.contents) {
                Ok(tree) => serde_json::to_value(tree)?,
                Err(issue) => {
                    return Ok(
                        json!({"selected":selected,"tree":null,"error":format!("Status line resource {issue}.")}),
                    );
                }
            },
            Ok(Err(_)) => {
                return Ok(
                    json!({"selected":selected,"tree":null,"error":"The status line resource could not be read."}),
                );
            }
            Err(_) => {
                return Ok(
                    json!({"selected":selected,"tree":null,"error":"The status line resource timed out."}),
                );
            }
        };
        Ok(json!({"selected":selected,"tree":tree}))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn malformed_web_status_groups_report_the_setting() {
        for invalid in [
            json!(42),
            json!(["model"]),
            json!([["model"], ["current-dir", 42]]),
        ] {
            let settings = Settings {
                config: json!({"tui": {"status_line_rows": invalid, "status_line": ["model"]}}),
            };
            assert_eq!(
                settings.status_line_items(),
                Err("tui.status_line_rows must be an array of arrays of status item names.")
            );
        }
    }
}
