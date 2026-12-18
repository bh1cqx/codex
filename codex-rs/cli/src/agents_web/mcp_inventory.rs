use super::BrowserTab;
use super::JSONRPCRequest;
use super::RequestId;
use super::rpc_error;
use codex_app_server_protocol::McpAuthStatus;
use codex_app_server_protocol::McpServerConnectionStatus;
use codex_app_server_protocol::McpServerStatusDetail;
use codex_app_server_protocol::rpc::JSONRPCError;
use serde::Deserialize;
use serde::Deserializer;
use serde::Serialize;
use serde::de::IgnoredAny;
use serde_json::json;
use std::collections::BTreeMap;

pub(super) const PREFIX: &str = "web-mcp-list:";

pub(super) fn prepare(req: &mut JSONRPCRequest, tab: &mut BrowserTab) -> Result<(), &'static str> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    struct Params {
        thread_id: String,
        cursor: Option<String>,
    }
    let invalid = "Expected a session ID and an optional MCP inventory cursor.";
    let params = Params::deserialize(req.params.as_ref().ok_or(invalid)?).map_err(|_| invalid)?;
    if params.cursor.as_deref() == Some("") {
        return Err(invalid);
    }
    if !tab.owns_readable_thread(&params.thread_id) {
        return Err("Open this session before listing its MCP tools.");
    }
    // Earlier daemons ignore threadId and list the global configuration.
    if tab.daemon_release < Some((0, 135, 0, true)) {
        return Err("This daemon does not support session-specific MCP inventory.");
    }
    if tab.mcp_inventory_reads.len() >= 16 {
        return Err("Too many pending MCP inventory reads.");
    }
    req.method = "mcpServerStatus/list".to_owned();
    req.params = Some(json!({
        "threadId": params.thread_id,
        "cursor": params.cursor,
        "limit": 25,
        "detail": McpServerStatusDetail::ToolsAndAuthOnly,
    }));
    tab.mcp_inventory_reads
        .insert(req.id.clone(), (params.thread_id, tab.selection_generation));
    req.id = RequestId::String(format!("{PREFIX}{}", json!(req.id)));
    Ok(())
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Page {
    data: Vec<Server>,
    #[serde(deserialize_with = "Option::deserialize")]
    next_cursor: Option<String>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Server {
    name: String,
    environment_id: Option<String>,
    runtime_status: Option<McpServerConnectionStatus>,
    auth_status: McpAuthStatus,
    #[serde(deserialize_with = "sorted_tools")]
    tools: Vec<Tool>,
    #[serde(
        default,
        rename(deserialize = "toolsError"),
        deserialize_with = "discovery_failed"
    )]
    discovery_failed: bool,
}

#[derive(Serialize)]
struct Tool {
    name: String,
    description: Option<String>,
}

fn sorted_tools<'de, D: Deserializer<'de>>(input: D) -> Result<Vec<Tool>, D::Error> {
    #[derive(Deserialize)]
    struct Details {
        description: Option<String>,
    }
    Ok(BTreeMap::<String, Details>::deserialize(input)?
        .into_iter()
        .map(|(name, details)| Tool {
            name,
            description: details.description,
        })
        .collect())
}

fn discovery_failed<'de, D: Deserializer<'de>>(input: D) -> Result<bool, D::Error> {
    Ok(Option::<IgnoredAny>::deserialize(input)?.is_some())
}

pub(super) fn response(id: &RequestId, text: &str) -> String {
    #[derive(Deserialize)]
    struct Reply {
        result: Page,
    }
    match serde_json::from_str::<Reply>(text) {
        Ok(reply) => json!({"id":id,"result":reply.result}).to_string(),
        Err(_) => {
            let code = serde_json::from_str::<JSONRPCError>(text).map_or(-32603, |e| e.error.code);
            rpc_error(Some(id), code, "MCP inventory unavailable.")
        }
    }
}
