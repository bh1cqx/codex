//! Serves the local Command Center and attaches each browser tab to the shared daemon.

use anyhow::Context;
use axum::Router;
use axum::extract::Request;
use axum::extract::State;
use axum::extract::ws::Message as BrowserMessage;
use axum::extract::ws::WebSocket;
use axum::extract::ws::WebSocketUpgrade;
use axum::middleware;
use axum::middleware::Next;
use axum::response::Html;
use axum::response::IntoResponse;
use axum::response::Response;
use axum::routing::get;
use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use codex_app_server_protocol::CommandExecutionApprovalKind;
use codex_app_server_protocol::RequestId;
use codex_app_server_protocol::ServerRequestResolvedNotification;
use codex_app_server_protocol::rpc::JSONRPCMessage;
use codex_app_server_protocol::rpc::JSONRPCRequest;
use codex_protocol::ThreadId;
use codex_state::PINNED_THREAD_SECTION_ID;
use codex_websocket_auth::WebsocketAuthConfig;
use codex_websocket_auth::WebsocketAuthPolicy;
use codex_websocket_auth::WebsocketAuthSettings;
use codex_websocket_auth::WebsocketCapabilityTokenSource;
use codex_websocket_auth::authorize_upgrade;
use codex_websocket_auth::policy_from_settings;
use futures::SinkExt;
use futures::StreamExt;
use http::HeaderMap;
use http::HeaderValue;
use http::StatusCode;
use http::header;
use serde::Deserialize;
use serde_json::json;
use sha2::Digest;
use sha2::Sha256;
use std::collections::HashMap;
use std::io::Write;
use std::net::Ipv4Addr;
use std::path::Path;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;
use tokio::net::TcpListener;
use tokio_tungstenite::WebSocketStream;
use tokio_tungstenite::tungstenite::Message as DaemonMessage;
use tokio_tungstenite::tungstenite::protocol::WebSocketConfig;

#[cfg(windows)]
use codex_uds::UnixStream;
#[cfg(unix)]
use tokio::net::UnixStream;

const PROTOCOL: &str = "codex-web";
const TOKEN_PREFIX: &str = "codex-token.";
// Match the maximum response accepted by the native remote app-server client.
const MAX_DAEMON_MESSAGE: usize = 128 << 20;

#[path = "agents_web/context.rs"]
mod context;

#[path = "agents_web/preferences.rs"]
mod preferences;

#[cfg(any(target_os = "linux", target_os = "macos"))]
#[path = "agents_web/tmux.rs"]
mod tmux;

#[cfg(target_os = "linux")]
#[path = "agents_web/schedules.rs"]
mod schedules;

struct WebState {
    socket: PathBuf,
    cwd: String,
    authority: String,
    origin: String,
    auth: WebsocketAuthPolicy,
    content_policy: HeaderValue,
    preferences: preferences::Store,
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    tmux: tmux::TmuxState,
    #[cfg(target_os = "linux")]
    wakes: tokio::sync::watch::Receiver<schedules::Schedule>,
}

impl WebState {
    fn new(
        socket: &Path,
        port: u16,
        token: &str,
        cwd: &Path,
        codex_home: &Path,
    ) -> anyhow::Result<Self> {
        let authority = if port == 80 {
            Ipv4Addr::LOCALHOST.to_string()
        } else {
            format!("127.0.0.1:{port}")
        };
        let content_policy = format!(
            "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src ws://{authority}; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"
        ).parse()?;
        let auth = policy_from_settings(&WebsocketAuthSettings {
            config: Some(WebsocketAuthConfig::CapabilityToken {
                source: WebsocketCapabilityTokenSource::TokenSha256 {
                    token_sha256: Sha256::digest(token.as_bytes()).into(),
                },
            }),
        })?;
        Ok(Self {
            socket: socket.to_owned(),
            cwd: cwd
                .to_str()
                .context("session directory must be UTF-8")?
                .to_owned(),
            origin: format!("http://{authority}"),
            authority,
            auth,
            content_policy,
            preferences: preferences::Store::new(codex_home),
            #[cfg(any(target_os = "linux", target_os = "macos"))]
            tmux: tmux::TmuxState::default(),
            #[cfg(target_os = "linux")]
            wakes: schedules::watch_timers(socket),
        })
    }
}

pub(crate) async fn run(socket_path: &Path, port: u16, cwd: &Path) -> anyhow::Result<()> {
    connect_daemon(socket_path).await.with_context(|| {
        format!("cannot connect to the shared daemon at {}; start it with `codex app-server daemon start`", socket_path.display())
    })?.close(None).await?;
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, port)).await?;
    let token = URL_SAFE_NO_PAD.encode(rand::random::<[u8; 32]>());
    let codex_home = codex_core::config::find_codex_home()?;
    let state = WebState::new(
        socket_path,
        listener.local_addr()?.port(),
        &token,
        cwd,
        codex_home.as_path(),
    )?;
    writeln!(
        std::io::stdout().lock(),
        "Open this private URL in your browser\n{}/#token={token}",
        state.origin
    )?;
    drop(token);
    axum::serve(listener, routes(Arc::new(state))).await?;
    Ok(())
}

async fn connect_daemon(path: &Path) -> anyhow::Result<WebSocketStream<UnixStream>> {
    tokio::time::timeout(Duration::from_secs(10), async {
        let socket = UnixStream::connect(path).await?;
        #[cfg(unix)]
        anyhow::ensure!(
            // SAFETY: geteuid has no preconditions.
            socket.peer_cred()?.uid() == unsafe { libc::geteuid() },
            "the daemon must belong to the current user"
        );
        #[cfg(windows)]
        socket.ensure_non_elevated_peer()?;
        let config = WebSocketConfig::default()
            .max_frame_size(Some(MAX_DAEMON_MESSAGE))
            .max_message_size(Some(MAX_DAEMON_MESSAGE));
        let (daemon, _) =
            tokio_tungstenite::client_async_with_config("ws://localhost/rpc", socket, Some(config))
                .await?;
        anyhow::Ok(daemon)
    })
    .await?
}

fn routes(state: Arc<WebState>) -> Router {
    Router::new()
        .route("/rpc", get(upgrade))
        .fallback(get(static_asset))
        .layer(middleware::from_fn_with_state(
            Arc::clone(&state),
            protect_origin,
        ))
        .with_state(state)
}

async fn static_asset(uri: http::Uri) -> Response {
    let (mime, body) = match uri.path() {
        "/" => {
            let mut html = include_str!("agents_web/index.html")
                .replace("__CODEX_PINNED_SECTION_ID__", PINNED_THREAD_SECTION_ID);
            if url::form_urlencoded::parse(uri.query().unwrap_or_default().as_bytes())
                .find(|(name, _)| name == "view")
                .is_some_and(|(_, view)| view == "session")
            {
                html = html.replacen("<html ", "<html data-session-window ", 1);
            }
            return Html(html).into_response();
        }
        "/style.css" => (
            "text/css; charset=utf-8",
            concat!(
                include_str!("agents_web/style.css"),
                "\n",
                include_str!("agents_web/navigation.css")
            ),
        ),
        "/navigation.js" => (
            "text/javascript; charset=utf-8",
            include_str!("agents_web/navigation.js"),
        ),
        "/row-actions.js" => (
            "text/javascript; charset=utf-8",
            include_str!("agents_web/row-actions.js"),
        ),
        "/diff.js" => (
            "text/javascript; charset=utf-8",
            include_str!("agents_web/diff.js"),
        ),
        "/diff-panel.js" => (
            "text/javascript; charset=utf-8",
            include_str!("agents_web/diff-panel.js"),
        ),
        "/app.js" => (
            "text/javascript; charset=utf-8",
            include_str!("agents_web/app.js"),
        ),
        "/daemon.js" => (
            "text/javascript; charset=utf-8",
            include_str!("agents_web/daemon.js"),
        ),
        _ => return StatusCode::NOT_FOUND.into_response(),
    };
    ([(header::CONTENT_TYPE, mime)], body).into_response()
}

async fn protect_origin(State(state): State<Arc<WebState>>, req: Request, next: Next) -> Response {
    if !exact_header(req.headers(), header::HOST, &state.authority) {
        return StatusCode::FORBIDDEN.into_response();
    }
    let mut response = next.run(req).await;
    let headers = response.headers_mut();
    headers.insert(
        header::CONTENT_SECURITY_POLICY,
        state.content_policy.clone(),
    );
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    headers.insert(
        header::REFERRER_POLICY,
        HeaderValue::from_static("no-referrer"),
    );
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    headers.insert(
        "cross-origin-resource-policy",
        HeaderValue::from_static("same-origin"),
    );
    response
}

fn exact_header(headers: &HeaderMap, name: header::HeaderName, expected: &str) -> bool {
    let mut values = headers.get_all(name).iter();
    values.next().is_some_and(|value| value == expected) && values.next().is_none()
}

fn browser_authorized(headers: &HeaderMap, policy: &WebsocketAuthPolicy) -> bool {
    // The browser WebSocket API exposes the subprotocol list for upgrade credentials.
    let protocols = || {
        headers
            .get_all(header::SEC_WEBSOCKET_PROTOCOL)
            .iter()
            .filter_map(|h| h.to_str().ok())
            .flat_map(|s| s.split(','))
            .map(str::trim)
    };
    if !protocols().any(|p| p == PROTOCOL) {
        return false;
    }
    let mut credentials = protocols().filter_map(|p| p.strip_prefix(TOKEN_PREFIX));
    let Some(token) = credentials.next() else {
        return false;
    };
    if credentials.next().is_some() {
        return false;
    }
    let Ok(value) = HeaderValue::from_str(&format!("Bearer {token}")) else {
        return false;
    };
    let mut bearer = HeaderMap::new();
    bearer.insert(header::AUTHORIZATION, value);
    authorize_upgrade(&bearer, policy).is_ok()
}

async fn upgrade(
    State(state): State<Arc<WebState>>,
    headers: HeaderMap,
    ws: WebSocketUpgrade,
) -> Response {
    if !exact_header(&headers, header::ORIGIN, &state.origin) {
        return StatusCode::FORBIDDEN.into_response();
    }
    if !browser_authorized(&headers, &state.auth) {
        return (
            StatusCode::UNAUTHORIZED,
            [(header::WWW_AUTHENTICATE, "Bearer")],
        )
            .into_response();
    }
    let Ok(daemon) = connect_daemon(&state.socket).await else {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            "The shared Codex daemon is unavailable.",
        )
            .into_response();
    };
    ws.protocols([PROTOCOL])
        .on_upgrade(move |browser| async move {
            if let Err(error) = relay(browser, daemon, state).await {
                tracing::debug!(%error, "browser connection closed");
            }
        })
}

async fn relay(
    mut browser: WebSocket,
    mut daemon: WebSocketStream<UnixStream>,
    state: Arc<WebState>,
) -> anyhow::Result<()> {
    let mut tab = BrowserTab::default();
    let mut preferences = state.preferences.subscribe();
    let mut snapshots = tokio::task::JoinSet::new();
    let mut tmux_jobs = tokio::task::JoinSet::<String>::new();
    let mut next_snapshot: Option<ContextRead> = None;
    loop {
        tokio::select! {
            message = browser.recv() => match message.transpose()? {
                Some(BrowserMessage::Text(text)) => match client_message(&text, &mut tab, &state.cwd) {
                    Ok(Some(BrowserRequest::Preferences(id, operation))) => {
                        let service = Arc::clone(&state);
                        let result = tokio::task::spawn_blocking(move || service.preferences.execute(operation)).await?;
                        let reply = match result {
                            Ok(prefs) => json!({"id": id, "result": prefs}),
                            Err(error) => json!({"id": id, "error":{"code":-32000,"message":error.to_string()}}),
                        };
                        browser.send(BrowserMessage::text(reply.to_string())).await?;
                    }
                    #[cfg(any(target_os = "linux", target_os = "macos"))]
                    Ok(Some(BrowserRequest::Tmux(id, request))) => {
                        if tmux_jobs.len() >= 4 {
                            browser.send(BrowserMessage::text(json!({"id":id,"error":{"code":-32000,"message":"tmux already has pending requests from this tab."}}).to_string())).await?;
                        } else {
                            let service = Arc::clone(&state);
                            tmux_jobs.spawn(async move {
                                match request.run(&service.socket, Path::new(&service.cwd), &service.tmux).await {
                                    Ok(result) => json!({"id":id,"result":result}).to_string(),
                                    Err(error) => json!({"id":id,"error":{"code":-32000,"message":error.to_string()}}).to_string(),
                                }
                            });
                        }
                    }
                    Ok(Some(BrowserRequest::ThreadContext(read))) => {
                        if snapshots.is_empty() {
                            snapshots.spawn_blocking(move || read.response());
                        } else if let Some(superseded) = next_snapshot.replace(read) {
                            browser.send(BrowserMessage::text(json!({"id":superseded.id,"result":{"tokenUsage":null}}).to_string())).await?;
                        }
                    }
                    Ok(Some(BrowserRequest::ScheduledWakes(id))) => {
                        #[cfg(target_os = "linux")]
                        let wakes = serde_json::to_value(&*state.wakes.borrow())?;
                        #[cfg(not(target_os = "linux"))]
                        let wakes = json!({});
                        browser.send(BrowserMessage::text(json!({"id":id,"result":{"wakes":wakes}}).to_string())).await?;
                    }
                    Ok(Some(BrowserRequest::Forward(message))) => daemon.send(DaemonMessage::text(message)).await?,
                    Ok(None) => (),
                    Err(error) => browser.send(BrowserMessage::text(error)).await?,
                },
                Some(BrowserMessage::Ping(_) | BrowserMessage::Pong(_)) => (),
                _ => break,
            },
            Ok(()) = preferences.changed() => {
                let latest = *preferences.borrow_and_update();
                if let Some(prefs) = latest {
                    browser.send(BrowserMessage::text(json!({"method":"web/preferences/changed","params":prefs}).to_string())).await?;
                }
            }
            Some(reply) = tmux_jobs.join_next(), if !tmux_jobs.is_empty() => {
                browser.send(BrowserMessage::text(reply?)).await?;
            }
            Some(snapshot) = snapshots.join_next(), if !snapshots.is_empty() => {
                browser.send(BrowserMessage::text(snapshot?)).await?;
                if let Some(next) = next_snapshot.take() {
                    snapshots.spawn_blocking(move || next.response());
                }
            }
            message = daemon.next() => match message.transpose()? {
                Some(DaemonMessage::Text(text)) => {
                    if forward_daemon(&text, &mut tab) {
                        let bytes = axum::body::Bytes::from(text);
                        browser.send(BrowserMessage::Text(bytes.try_into()?)).await?;
                    }
                }
                Some(DaemonMessage::Ping(_) | DaemonMessage::Pong(_)) => (),
                _ => break,
            },
        }
    }
    Ok(())
}

enum BrowserRequest {
    Preferences(RequestId, preferences::Operation),
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    Tmux(RequestId, tmux::Request),
    Forward(String),
    ScheduledWakes(RequestId),
    ThreadContext(ContextRead),
}

struct ContextRead {
    cancel: tokio::sync::oneshot::Sender<()>,
    model: Option<String>,
    id: RequestId,
    thread: ThreadId,
    rollout: Option<(PathBuf, PathBuf)>,
}

impl ContextRead {
    fn response(self) -> String {
        let usage = self.rollout.and_then(|(home, path)| {
            context::saved_usage(&home, &path, self.thread, self.model.as_deref(), || {
                self.cancel.is_closed()
            })
        });
        json!({"id":self.id,"result":{"tokenUsage":usage,"model":self.model}}).to_string()
    }
}

fn client_message(
    text: &str,
    tab: &mut BrowserTab,
    cwd: &str,
) -> Result<Option<BrowserRequest>, String> {
    let rpc_error = |id: Option<&RequestId>, code, message| {
        json!({"id":id,"error":{"code":code,"message":message}}).to_string()
    };
    let mut msg: JSONRPCMessage = serde_json::from_str(text)
        .map_err(|_| rpc_error(None, -32600, "Invalid browser request"))?;
    match &mut msg {
        JSONRPCMessage::Request(req)
            if matches!(
                req.method.as_str(),
                "web/preferences/get" | "web/preferences/update"
            ) =>
        {
            let op = preferences::Operation::parse(&req.method, req.params.as_ref()).ok_or_else(
                || {
                    rpc_error(
                        Some(&req.id),
                        -32602,
                        "Invalid web preference fields or values.",
                    )
                },
            )?;
            return Ok(Some(BrowserRequest::Preferences(req.id.clone(), op)));
        }
        #[cfg(any(target_os = "linux", target_os = "macos"))]
        JSONRPCMessage::Request(req)
            if matches!(req.method.as_str(), "web/tmux/list" | "web/tmux/open") =>
        {
            let op = tmux::Request::parse(&req.method, req.params.as_ref()).ok_or_else(|| {
                rpc_error(Some(&req.id), -32602, "Invalid tmux session or thread ID.")
            })?;
            return Ok(Some(BrowserRequest::Tmux(req.id.clone(), op)));
        }
        JSONRPCMessage::Request(req) if req.method == "web/scheduledWakes" => {
            return Ok(Some(BrowserRequest::ScheduledWakes(req.id.clone())));
        }
        JSONRPCMessage::Request(req) if req.method == "web/threadContext" => {
            let params = req.params.as_ref().and_then(|p| p.as_object());
            let id = params
                .filter(|p| p.len() == 1)
                .and_then(|p| p.get("threadId"))
                .and_then(|v| v.as_str());
            let thread = id
                .and_then(|id| ThreadId::from_string(id).ok())
                .ok_or_else(|| rpc_error(Some(&req.id), -32602, "Invalid session ID"))?;
            let selected = tab
                .thread
                .as_ref()
                .filter(|t| Some(t.id.as_str()) == id)
                .ok_or_else(|| {
                    rpc_error(
                        Some(&req.id),
                        -32602,
                        "Open the session before reading its context.",
                    )
                })?;
            let (cancel, lifetime) = tokio::sync::oneshot::channel();
            tab.context_lifetime = Some(lifetime);
            return Ok(Some(BrowserRequest::ThreadContext(ContextRead {
                cancel,
                model: selected.model.clone(),
                id: req.id.clone(),
                thread,
                rollout: tab.home.clone().zip(selected.path.clone()),
            })));
        }
        JSONRPCMessage::Request(req) if req.method == "initialize" => {
            tab.initializing = Some(req.id.clone());
            req.params = Some(json!({
                "clientInfo": {"name": "codex_agents_web", "version": env!("CARGO_PKG_VERSION")},
                "capabilities": {"experimentalApi": true, "requiredHumanApproval": true}
            }));
        }
        JSONRPCMessage::Request(req) if !allow_client_request(req) => {
            return Err(rpc_error(
                Some(&req.id),
                -32601,
                "Unsupported browser request",
            ));
        }
        JSONRPCMessage::Request(req) => {
            if req.method == "thread/start" {
                let params = req.params.get_or_insert_with(|| json!({}));
                if params["cwd"].is_null() {
                    params["cwd"] = json!(cwd);
                }
            }
            tab.prepare_request(req)
                .map_err(|message| rpc_error(Some(&req.id), -32602, message))?;
        }
        JSONRPCMessage::Notification(note) if note.method == "initialized" => (),
        JSONRPCMessage::Notification(_) => return Ok(None),
        JSONRPCMessage::Response(res) => {
            if !tab
                .pending
                .get(&res.id)
                .is_some_and(|rule| rule.allows(&res.result))
            {
                return Ok(None);
            }
            tab.pending.remove(&res.id);
        }
        JSONRPCMessage::Error(err) => {
            if !matches!(tab.pending.get(&err.id), Some(ReplyRule::Ordinary)) {
                return Ok(None);
            }
            tab.pending.remove(&err.id);
        }
    }
    serde_json::to_string(&msg)
        .map(|message| Some(BrowserRequest::Forward(message)))
        .map_err(|_| rpc_error(None, -32600, "Invalid browser request"))
}

fn allow_client_request(req: &JSONRPCRequest) -> bool {
    let fields: &[&str] = match req.method.as_str() {
        "thread/list" | "thread/loaded/list" | "thread/turns/list" | "thread/items/list"
        | "thread/unsubscribe" | "thread/read" => return true,
        "thread/start" if req.params.is_none() => return true,
        "thread/start" => &["cwd"],
        "thread/section/move" => {
            let Some(section) = req.params.as_ref().and_then(|p| p.get("sectionId")) else {
                return false;
            };
            if !section.is_null() && section.as_str() != Some(PINNED_THREAD_SECTION_ID) {
                return false;
            }
            &["threadId", "sectionId"]
        }
        "web/threadFileSearch" => &["threadId", "query"],
        "skills/list" => &["cwds"],
        "model/list" => &["cursor", "limit"],
        "review/start" => &["threadId", "target"],
        "collaborationMode/list" => &[],
        "thread/settings/update" => {
            if let Some(mode) = req.params.as_ref().and_then(|p| p.get("collaborationMode")) {
                let Some(settings) = mode.get("settings").and_then(serde_json::Value::as_object)
                else {
                    return false;
                };
                if !matches!(mode["mode"].as_str(), Some("plan" | "default"))
                    || mode.as_object().is_none_or(|m| {
                        m.keys().any(|k| !matches!(k.as_str(), "mode" | "settings"))
                    })
                    || settings.keys().any(|k| {
                        !matches!(
                            k.as_str(),
                            "model" | "reasoning_effort" | "developer_instructions"
                        )
                    })
                    || !mode["settings"]["developer_instructions"].is_null()
                {
                    return false;
                }
                &["threadId", "collaborationMode"]
            } else {
                &["threadId", "model", "effort"]
            }
        }
        "thread/compact/start" => &["threadId"],
        "thread/name/set" => &["threadId", "name"],
        "thread/search" => &[
            "searchTerm",
            "currentAccountOnly",
            "sourceKinds",
            "limit",
            "sortKey",
        ],
        "thread/archive" | "thread/unarchive" => &["threadId"],
        "thread/fork" => &["threadId", "excludeTurns"],
        "thread/queue/add" => &["threadId", "input", "clientUserMessageId"],
        "thread/queue/list" => &["threadId", "limit", "cursor"],
        "thread/queue/delete" => &["threadId", "queuedSubmissionId"],
        "thread/resume" => &["threadId", "excludeTurns", "initialTurnsPage"],
        "turn/start" => &["threadId", "input", "clientUserMessageId"],
        "turn/steer" => &["threadId", "input", "clientUserMessageId", "expectedTurnId"],
        "turn/interrupt" => &["threadId", "turnId"],
        _ => return false,
    };
    req.params
        .as_ref()
        .and_then(serde_json::Value::as_object)
        .is_some_and(|params| params.keys().all(|key| fields.contains(&key.as_str())))
}

#[derive(Deserialize)]
struct DaemonEnvelope<'a> {
    method: Option<&'a str>,
    id: Option<RequestId>,
}

#[derive(Deserialize)]
struct WithParams<T> {
    params: T,
}

#[derive(Default)]
struct BrowserTab {
    pending: HashMap<RequestId, ReplyRule>,
    opening: Option<RequestId>,
    initializing: Option<RequestId>,
    context_lifetime: Option<tokio::sync::oneshot::Receiver<()>>,
    reading: Option<(RequestId, String)>,
    resume_selection: Option<String>,
    home: Option<PathBuf>,
    thread: Option<ThreadDirectory>,
    search_token: Option<String>,
}

#[derive(Deserialize)]
struct ThreadDirectory {
    id: String,
    path: Option<PathBuf>,
    model: Option<String>,
    cwd: PathBuf,
}

impl BrowserTab {
    fn prepare_request(&mut self, req: &mut JSONRPCRequest) -> Result<(), &'static str> {
        let params = req.params.as_ref();
        let thread_id = params.and_then(|p| p["threadId"].as_str());
        match req.method.as_str() {
            "thread/resume" | "thread/start" | "thread/fork" => {
                self.context_lifetime = None;
                self.opening = Some(req.id.clone());
                self.reading = None;
                self.resume_selection = (req.method == "thread/resume")
                    .then(|| thread_id.map(str::to_owned))
                    .flatten();
            }
            "thread/read"
                if thread_id.is_some() && self.resume_selection.as_deref() == thread_id =>
            {
                self.reading = self.resume_selection.clone().map(|id| (req.id.clone(), id));
            }
            "thread/unsubscribe" => {
                if self
                    .thread
                    .as_ref()
                    .is_some_and(|t| Some(t.id.as_str()) == thread_id)
                {
                    self.thread = None;
                    self.context_lifetime = None;
                }
                if self.resume_selection.as_deref() == thread_id {
                    self.resume_selection = None;
                    self.reading = None;
                }
            }
            "web/threadFileSearch" => {
                let directory = self
                    .thread
                    .as_ref()
                    .filter(|t| Some(t.id.as_str()) == thread_id && t.cwd.is_absolute())
                    .ok_or("Open a local session before reading its workspace.")?;
                let query = params
                    .and_then(|p| p["query"].as_str())
                    .filter(|q| !q.trim().is_empty() && q.chars().count() <= 256)
                    .ok_or("Enter a file name of up to 256 characters.")?;
                let token = self
                    .search_token
                    .get_or_insert_with(|| format!("codex-web-{:032x}", rand::random::<u128>()));
                req.method = "fuzzyFileSearch".to_owned();
                req.params =
                    Some(json!({"roots":[directory.cwd],"query":query,"cancellationToken":token}));
            }
            _ => (),
        }
        Ok(())
    }

    fn observe_directory(&mut self, envelope: &DaemonEnvelope<'_>, text: &str) {
        if envelope.method.is_none() && envelope.id.is_some() && self.initializing == envelope.id {
            self.initializing = None;
            if let Ok(reply) = serde_json::from_str::<serde_json::Value>(text) {
                self.home = reply["result"]["codexHome"]
                    .as_str()
                    .map(PathBuf::from)
                    .filter(|path| path.is_absolute());
            }
        } else if envelope.method.is_none()
            && envelope.id.is_some()
            && (self.opening == envelope.id
                || self
                    .reading
                    .as_ref()
                    .is_some_and(|(id, _)| Some(id) == envelope.id.as_ref()))
        {
            let expected_id = if self.opening == envelope.id {
                self.opening = None;
                self.resume_selection.clone()
            } else {
                self.reading.take().map(|(_, id)| id)
            };
            #[derive(Deserialize)]
            struct Opened {
                thread: ThreadDirectory,
                model: Option<String>,
                cwd: Option<PathBuf>,
            }
            #[derive(Deserialize)]
            struct OpenResponse {
                result: Opened,
            }
            // Skip the transcript when reading the daemon's confirmed session and directory.
            if let Ok(OpenResponse { result }) = serde_json::from_str(text)
                && expected_id.is_none_or(|id| id == result.thread.id)
            {
                self.resume_selection = None;
                let mut thread = result.thread;
                if result.model.is_some() {
                    thread.model = result.model;
                }
                if let Some(cwd) = result.cwd {
                    thread.cwd = cwd;
                }
                self.thread = Some(thread);
            }
        } else if envelope.method == Some("thread/settings/updated")
            && let Some(thread) = self.thread.as_mut()
            && let Ok(note) = serde_json::from_str::<WithParams<serde_json::Value>>(text)
            && note.params["threadId"].as_str() == Some(thread.id.as_str())
        {
            let settings = &note.params["threadSettings"];
            if let Some(cwd) = settings["cwd"].as_str() {
                thread.cwd = PathBuf::from(cwd);
            }
            if let Some(model) = settings["model"].as_str()
                && thread.model.as_deref() != Some(model)
            {
                thread.model = Some(model.to_owned());
                self.context_lifetime = None;
            }
        }
    }
}

enum ReplyRule {
    Ordinary,
    HumanCommand(Vec<&'static str>),
}

impl ReplyRule {
    fn allows(&self, result: &serde_json::Value) -> bool {
        match self {
            Self::Ordinary => true,
            Self::HumanCommand(choices) => result.as_object().is_some_and(|object| {
                object.len() == 1
                    && object
                        .get("decision")
                        .and_then(|value| value.as_str())
                        .is_some_and(|value| choices.contains(&value))
            }),
        }
    }

    fn for_command(text: &str) -> Option<Self> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Approval {
            #[serde(default)]
            kind: CommandExecutionApprovalKind,
            command: Option<String>,
            available_decisions: Option<Vec<serde_json::Value>>,
        }
        let request = serde_json::from_str::<WithParams<Approval>>(text)
            .ok()?
            .params;
        if request.kind != CommandExecutionApprovalKind::HumanCommand {
            return Some(Self::Ordinary);
        }
        let has_command = request
            .command
            .as_ref()
            .is_some_and(|s| !s.trim().is_empty());
        let choices = ["accept", "decline", "cancel"]
            .into_iter()
            .filter(|choice| *choice != "accept" || has_command)
            .filter(|choice| {
                request
                    .available_decisions
                    .as_ref()
                    .is_none_or(|offered| offered.iter().any(|v| v.as_str() == Some(*choice)))
            })
            .collect();
        Some(Self::HumanCommand(choices))
    }
}

fn forward_daemon(text: &str, tab: &mut BrowserTab) -> bool {
    let Ok(envelope) = serde_json::from_str::<DaemonEnvelope>(text) else {
        return false;
    };
    tab.observe_directory(&envelope, text);
    match (envelope.method, envelope.id) {
        (Some("item/commandExecution/requestApproval"), Some(id)) => {
            let Some(rule) = ReplyRule::for_command(text) else {
                return false;
            };
            tab.pending.insert(id, rule);
        }
        (
            Some(
                "item/fileChange/requestApproval"
                | "item/permissions/requestApproval"
                | "item/tool/requestUserInput",
            ),
            Some(id),
        ) => {
            tab.pending.insert(id, ReplyRule::Ordinary);
        }
        (Some(_), Some(_)) => return false,
        (Some("serverRequest/resolved"), None) => {
            if let Ok(resolved) =
                serde_json::from_str::<WithParams<ServerRequestResolvedNotification>>(text)
            {
                tab.pending.remove(&resolved.params.request_id);
            }
        }
        _ => (),
    }
    true
}

#[cfg(test)]
#[path = "agents_web/tests.rs"]
mod tests;
