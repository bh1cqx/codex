//! Status-line requests for the conversation displayed by this browser tab.
use super::BrowserTab;
use super::JSONRPCRequest;
use codex_config::types::StatusLineProviderId;
use codex_protocol::ThreadId;
use codex_tui::web_statusline::StatusLineClient;
use serde::Deserialize;
use serde::Serialize;
use serde_json::Value;
use std::path::Path;
use std::path::PathBuf;
use std::sync::Arc;
use tokio::sync::Mutex;
use tokio::sync::watch;
use tokio::time::Duration;

#[derive(Default)]
pub(super) struct Connection(Mutex<Option<Arc<StatusLineClient>>>);

impl Connection {
    async fn client(&self, socket: &Path) -> anyhow::Result<Arc<StatusLineClient>> {
        let mut client = self.0.lock().await;
        if let Some(open) = client.as_ref().filter(|c| c.connected()) {
            return Ok(Arc::clone(open));
        }
        let open = Arc::new(StatusLineClient::connect(socket).await?);
        *client = Some(Arc::clone(&open));
        Ok(open)
    }
}

pub(super) struct Request {
    pub owner: String,
    cwd: PathBuf,
    operation: Operation,
    lifetime: watch::Receiver<()>,
}
enum Operation {
    List,
    Select(Option<StatusLineProviderId>),
    Read(Box<Snapshot>),
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct List {
    thread_id: String,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Select {
    thread_id: String,
    provider: Value,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Read {
    thread_id: String,
    snapshot: Box<Snapshot>,
}

impl Request {
    pub(super) fn parse(req: &JSONRPCRequest, tab: &mut BrowserTab) -> Result<Self, &'static str> {
        let params = req
            .params
            .as_ref()
            .ok_or("Expected a status line request.")?;
        let invalid = "Invalid status line parameters.";
        let (owner, operation) = match req.method.as_str() {
            "web/statusLine/list" => (
                List::deserialize(params).map_err(|_| invalid)?.thread_id,
                Operation::List,
            ),
            "web/statusLine/select" => {
                let select = Select::deserialize(params).map_err(|_| invalid)?;
                let id = if select.provider.is_null() {
                    None
                } else {
                    Some(StatusLineProviderId::deserialize(select.provider).map_err(|_| invalid)?)
                };
                (select.thread_id, Operation::Select(id))
            }
            "web/statusLine/read" => {
                let read = Read::deserialize(params).map_err(|_| invalid)?;
                (read.thread_id, Operation::Read(read.snapshot))
            }
            _ => return Err(invalid),
        };
        if !tab.owns_readable_thread(&owner) {
            return Err("Open this session to use its status line.");
        }
        let cwd = tab
            .thread
            .as_ref()
            .filter(|thread| !thread.ephemeral)
            .ok_or("Choose a saved local session for the status line.")?
            .cwd
            .clone();
        let lifetime = tab
            .statusline_lifetime
            .get_or_insert_with(|| watch::channel(()).0)
            .subscribe();
        Ok(Self {
            owner,
            cwd,
            operation,
            lifetime,
        })
    }

    pub(super) async fn execute(
        self,
        socket: &Path,
        pool: &Connection,
    ) -> anyhow::Result<(Value, bool)> {
        let Self {
            owner,
            cwd,
            operation,
            mut lifetime,
        } = self;
        let run = async {
            let thread = ThreadId::from_string(&owner)?;
            let client = pool.client(socket).await?;
            let changed = matches!(operation, Operation::Select(_));
            let reply = match operation {
                Operation::List => client.list(thread).await?,
                Operation::Select(selection) => {
                    client.select(thread, &cwd, selection.as_ref()).await?
                }
                Operation::Read(snapshot) => {
                    client
                        .read(thread, &cwd, serde_json::to_value(snapshot)?)
                        .await?
                }
            };
            anyhow::Ok((reply, changed))
        };
        tokio::select! {
            biased;
            _=lifetime.changed()=>anyhow::bail!("The selected session changed."),
            result=tokio::time::timeout(Duration::from_secs(15),run)=>result.map_err(|_|anyhow::anyhow!("The status line request timed out."))?,
        }
    }
}

// Only the displayed status fields are forwarded to the selected provider.
#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Snapshot {
    account: Account,
    thread: Thread,
}
#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Account {
    rate_limits: Vec<Limit>,
    #[serde(skip_serializing_if = "Option::is_none")]
    workspace: Option<Headline>,
}
#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Headline {
    headline: String,
}
#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Limit {
    limit_id: String,
    limit_name: Option<String>,
    primary: Option<Window>,
    secondary: Option<Window>,
}
#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Window {
    used_percent: f64,
    window_minutes: Option<i64>,
    resets_at: Option<i64>,
}
#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Thread {
    name: Option<String>,
    agent: Agent,
    model: Model,
    usage: Usage,
    #[serde(skip_serializing_if = "Option::is_none")]
    approval: Option<Approval>,
    #[serde(skip_serializing_if = "Option::is_none")]
    permissions: Option<Permissions>,
}
#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Agent {
    state: RunState,
}
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
enum RunState {
    Starting,
    Ready,
    Working,
    Waiting,
    Thinking,
}
#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Model {
    display_name: String,
    provider: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    reasoning_level: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    service_tier: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    service_tier_display_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    access_program: Option<String>,
}
#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Usage {
    context: Context,
    #[serde(skip_serializing_if = "Option::is_none")]
    total: Option<Counts>,
    #[serde(skip_serializing_if = "Option::is_none")]
    cost: Option<Cost>,
}
#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Context {
    #[serde(skip_serializing_if = "Option::is_none")]
    context_window_size: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    used_tokens: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    used_percentage: Option<u64>,
}
#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Counts {
    total_input_tokens: u64,
    cache_read_input_tokens: u64,
    cache_write_input_tokens: u64,
    other_input_tokens: u64,
    output_tokens: u64,
}
#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Cost {
    #[serde(skip_serializing_if = "Option::is_none")]
    total_cost_usd: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    total_credits: Option<f64>,
}
#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Approval {
    policy: String,
    reviewer: String,
}
#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Permissions {
    display_name: String,
    #[serde(rename = "type")]
    kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    profile_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    file_system: Option<FileSystem>,
    #[serde(skip_serializing_if = "Option::is_none")]
    network: Option<String>,
}
#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct FileSystem {
    #[serde(rename = "type")]
    kind: String,
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn footer_requests_require_the_selected_thread_and_only_accept_status_fields() {
        let mut tab = BrowserTab::default();
        let req = |method: &str, params| {
            serde_json::from_value::<JSONRPCRequest>(
                json!({"id":1,"method":method,"params":params}),
            )
            .unwrap()
        };
        assert_eq!(
            Request::parse(
                &req("web/statusLine/list", json!({"threadId":"one"})),
                &mut tab
            )
            .err(),
            Some("Open this session to use its status line.")
        );
        assert!(Request::parse(&req("web/statusLine/select",json!({"threadId":"one","provider":{"server":"a","tool":"footer","uri":"file:///extra"}})),&mut tab).is_err());
        let valid = json!({"account":{"rate_limits":[]},"thread":{"name":null,"agent":{"state":"waiting"},"model":{"display_name":"Test","provider":"local"},"usage":{"context":{}}}});
        let clean = Snapshot::deserialize(&valid).unwrap();
        assert_eq!(serde_json::to_value(clean).unwrap(), valid);
        let mut extra = valid.clone();
        extra["thread"]["messages"] = json!(["other data"]);
        assert!(Snapshot::deserialize(extra).is_err());
        let mut workspace = valid;
        workspace["thread"]["workspace"] = json!({"cwd":"/another"});
        assert!(Snapshot::deserialize(workspace).is_err());
    }
}
