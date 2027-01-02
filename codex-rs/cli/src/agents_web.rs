//! Serves the local Command Center and attaches each browser tab to the shared daemon.

use anyhow::Context;
use axum::Router;
use axum::body::Bytes;
use axum::extract::Request;
use axum::extract::State;
use axum::extract::ws::Message as BrowserMessage;
use axum::extract::ws::WebSocketUpgrade;
use axum::middleware;
use axum::middleware::Next;
use axum::response::IntoResponse;
use axum::response::Response;
use axum::routing::get;
use axum::routing::post;
use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use browser_socket::BrowserSocket as WebSocket;
use codex_app_server_protocol::CommandExecutionApprovalKind;
use codex_app_server_protocol::FsChangedNotification;
use codex_app_server_protocol::McpServerElicitationRequestParams;
use codex_app_server_protocol::RequestId;
use codex_app_server_protocol::ServerRequestResolvedNotification;
use codex_app_server_protocol::ThreadBackgroundTerminalsListParams;
use codex_app_server_protocol::ThreadBackgroundTerminalsListResponse;
use codex_app_server_protocol::ThreadGoal;
use codex_app_server_protocol::ThreadGoalClearedNotification;
use codex_app_server_protocol::ThreadGoalUpdatedNotification;
use codex_app_server_protocol::ThreadReadState;
use codex_app_server_protocol::ThreadReadStateChangedNotification;
use codex_app_server_protocol::ThreadReadStateOperation;
use codex_app_server_protocol::ThreadReadStateUpdateParams;
use codex_app_server_protocol::rpc::JSONRPCMessage;
use codex_app_server_protocol::rpc::JSONRPCRequest;
use codex_build_info::BuildInfo;
use codex_protocol::ThreadId;
use codex_state::PINNED_THREAD_SECTION_ID;
use codex_websocket_auth::WebsocketAuthConfig;
use codex_websocket_auth::WebsocketAuthPolicy;
use codex_websocket_auth::WebsocketAuthSettings;
use codex_websocket_auth::WebsocketCapabilityTokenSource;
use codex_websocket_auth::authorize_upgrade;
use codex_websocket_auth::policy_from_settings;
use futures::FutureExt;
use futures::SinkExt;
use futures::StreamExt;
use futures::future::BoxFuture;
use futures::future::Shared;
use futures::future::WeakShared;
use http::HeaderMap;
use http::HeaderValue;
use http::StatusCode;
use http::header;
use serde::Deserialize;
use serde_json::json;
use sha2::Digest;
use sha2::Sha256;
use std::borrow::Cow;
use std::collections::HashMap;
use std::collections::HashSet;
use std::io::IsTerminal;
use std::io::Read;
use std::io::Write;
use std::net::Ipv4Addr;
use std::path::Path;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::LazyLock;
use std::sync::atomic::AtomicBool;
use std::sync::atomic::Ordering;
use std::time::Duration;
use tokio::net::TcpListener;
use tokio_tungstenite::WebSocketStream;
use tokio_tungstenite::tungstenite::Message as DaemonMessage;
use tokio_tungstenite::tungstenite::protocol::WebSocketConfig;
use tokio_util::task::TaskTracker;
use tokio_util::task::task_tracker::TaskTrackerToken;

#[cfg(windows)]
use codex_uds::UnixStream;
#[cfg(unix)]
use tokio::net::UnixStream;

const PROTOCOL: &str = "codex-web";
const TOKEN_PREFIX: &str = "codex-token.";
const STARTUP_PROTOCOL: &str = "codex-web-startup-v1";
// Match the maximum response accepted by the native remote app-server client.
const MAX_DAEMON_MESSAGE: usize = 128 << 20;

#[path = "agents_web/browser_socket.rs"]
mod browser_socket;

#[path = "agents_web/daemon_drain.rs"]
mod daemon_drain;
pub(crate) use daemon_drain::print_status as print_daemon_status;

#[path = "agents_web/workspace_terminal.rs"]
mod workspace_terminal;

#[path = "agents_web/agent_parent.rs"]
mod agent_parent;

#[path = "agents_web/answer_choices.rs"]
mod answer_choices;
#[path = "agents_web/auto_answer.rs"]
mod auto_answer;
#[path = "agents_web/auto_answer_control.rs"]
mod auto_answer_control;

const AUTO_ANSWER_GUIDANCE: &str = "Auto-answer is enabled for this task. Use the existing requirements and evidence to choose routine preferences yourself and continue until the task is complete. Follow the recommended choice when one is offered. If information is missing, proceed with reasonable assumptions where possible. This setting grants no new permissions. Follow any later user direction, pause, or stop. This guidance ends with this task or when auto-answer is turned off.";

#[path = "agents_web/async_replies.rs"]
mod async_replies;

#[path = "agents_web/catalog_membership.rs"]
mod catalog_membership;

#[path = "agents_web/catalog_preview.rs"]
mod catalog_preview;

#[path = "agents_web/catalog_projects.rs"]
mod catalog_projects;

#[path = "agents_web/catalog_views.rs"]
mod catalog_views;

#[path = "agents_web/fresh_terminal.rs"]
mod fresh_terminal;

#[path = "agents_web/context.rs"]
mod context;

#[path = "agents_web/elicitation.rs"]
mod elicitation;

#[path = "agents_web/goal_actions.rs"]
mod goal_actions;

#[path = "agents_web/goal_objective.rs"]
mod goal_objective;

#[path = "agents_web/file_encoding.rs"]
mod file_encoding;

#[path = "agents_web/local_files.rs"]
mod local_files;

#[path = "agents_web/mcp_inventory.rs"]
mod mcp_inventory;

#[path = "agents_web/prompt_attachment.rs"]
mod prompt_attachment;

#[path = "agents_web/preferences.rs"]
mod preferences;

#[cfg(target_os = "linux")]
#[path = "agents_web/process_network.rs"]
mod process_network;

#[path = "agents_web/processes.rs"]
mod processes;

#[path = "agents_web/resources.rs"]
mod resources;

#[path = "agents_web/model_defaults.rs"]
mod model_defaults;

#[path = "agents_web/model_summary.rs"]
mod model_summary;

#[path = "agents_web/model_launch.rs"]
mod model_launch;

#[path = "agents_web/model_trial.rs"]
mod model_trial;

#[path = "agents_web/saved_images.rs"]
mod saved_images;

#[path = "agents_web/saved_output.rs"]
mod saved_output;

#[path = "agents_web/queue_edit.rs"]
mod queue_edit;
#[path = "agents_web/queue_preview.rs"]
mod queue_preview;

#[path = "agents_web/session_directory.rs"]
mod session_directory;

#[path = "agents_web/transcript.rs"]
mod transcript;

#[path = "agents_web/session_revert.rs"]
mod session_revert;

#[path = "agents_web/side.rs"]
mod side;
mod side_recent;

#[path = "agents_web/statusline.rs"]
mod statusline;

#[path = "agents_web/current_worktree.rs"]
mod current_worktree;

#[path = "agents_web/worktree_diff.rs"]
mod worktree_diff;

#[cfg(any(target_os = "linux", target_os = "macos"))]
#[path = "agents_web/tmux.rs"]
mod tmux;

#[cfg(target_os = "linux")]
#[path = "agents_web/schedules.rs"]
mod schedules;

#[derive(Default)]
struct ThreadLocks(std::sync::Mutex<HashMap<ThreadId, std::sync::Weak<tokio::sync::Mutex<()>>>>);

impl ThreadLocks {
    fn for_thread(&self, thread: ThreadId) -> Arc<tokio::sync::Mutex<()>> {
        let mut owners = self.0.lock().unwrap_or_else(|e| e.into_inner());
        owners.retain(|_, owner| owner.strong_count() != 0);
        if let Some(owner) = owners.get(&thread).and_then(|owner| owner.upgrade()) {
            return owner;
        }
        let owner = Arc::new(tokio::sync::Mutex::new(()));
        owners.insert(thread, Arc::downgrade(&owner));
        owner
    }
}

#[derive(Clone)]
enum Restart {
    Check(u32, tokio::sync::mpsc::UnboundedSender<RestartVote>),
    Close(u32),
}

type RestartVote = Result<(), &'static str>;
const TAB_WAITING: &str = "a browser tab asked to stay connected";
const DOWNLOAD_OR_ANSWER_ACTIVE: &str = "a download or an automatic-answer session is still active";
const WEB_WORK_ACTIVE: &str = "the web server has other work in progress";
const WEB_WORK_CHANGED: &str =
    "connections or web server activity changed during the restart check";
const WEB_WORK_FINISHING: &str =
    "the web server is waiting for connections or accepted work to finish";

fn restart_vote_reason(reason: Option<&str>) -> &'static str {
    match reason {
        Some("turn") => "a browser tab is staying connected for an active turn",
        Some("queue") => "a browser tab is staying connected for a queued prompt",
        Some("request") => "a browser tab has a pending request",
        Some("dialog") => "a browser tab has an open dialog",
        Some("answer") => "a browser tab has an unsubmitted answer",
        Some("file") => "a browser tab is choosing files",
        Some("edit") => "a browser tab is editing a message",
        Some("archive") => "a browser tab can still undo an archive",
        Some("session") => "a browser tab is waiting for session work to finish",
        _ => TAB_WAITING,
    }
}

type WriterWatch = BoxFuture<'static, Option<ThreadId>>;

struct WebState {
    socket: PathBuf,
    host_drain_socket: Option<PathBuf>,
    native_drain_monitors: daemon_drain::Monitors,
    writer_watches: std::sync::Mutex<HashMap<(PathBuf, ThreadId), WeakShared<WriterWatch>>>,
    host_drain_monitors: daemon_drain::Monitors,
    requests: std::sync::Mutex<TaskTracker>,
    restarts: tokio::sync::broadcast::Sender<Restart>,
    restart_retry: tokio::sync::Notify,
    restart_requested: AtomicBool,
    statusline_changes: tokio::sync::watch::Sender<()>,
    cwd: String,
    authority: String,
    origin: String,
    auth: WebsocketAuthPolicy,
    content_policy: HeaderValue,
    preferences: preferences::Store,
    resources: resources::Resources,
    processes: processes::Processes,
    downloads: local_files::Downloads,
    fresh_terminals: fresh_terminal::Directories,
    side_locks: ThreadLocks,
    side_changes: tokio::sync::broadcast::Sender<ThreadId>,
    revert_locks: ThreadLocks,
    queue_edit_locks: ThreadLocks,
    goal_locks: ThreadLocks,
    answers: async_replies::Claims,
    auto_answers: answer_choices::Store,
    worktree_slots: Arc<tokio::sync::Semaphore>,
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    tmux: tmux::TmuxState,
    #[cfg(target_os = "linux")]
    wakes: tokio::sync::watch::Receiver<schedules::Schedule>,
}

impl WebState {
    fn watch_writer(&self, home: PathBuf, thread: ThreadId) -> Shared<WriterWatch> {
        let mut watches = self
            .writer_watches
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let key = (home, thread);
        if let Some(watch) = watches.get(&key).and_then(WeakShared::upgrade)
            && watch.peek().is_none()
        {
            return watch;
        }
        // The last waiting tab to leave drops the native watch.
        watches.retain(|_, slot| slot.upgrade().is_some_and(|watch| watch.peek().is_none()));
        let wait = wait_for_writer_release(key.0.clone(), thread);
        let watch = wait.map(Result::ok).boxed().shared();
        if let Some(slot) = watch.downgrade() {
            watches.insert(key, slot);
        }
        watch
    }

    fn admit_request(&self) -> Option<TaskTrackerToken> {
        let requests = self.requests.lock().unwrap_or_else(|err| err.into_inner());
        (!requests.is_closed()).then(|| requests.token())
    }

    #[cfg(any(unix, test))]
    fn close_if_idle(&self) -> bool {
        let requests = self.requests.lock().unwrap_or_else(|err| err.into_inner());
        requests.is_empty() && self.can_restart() && requests.close()
    }

    #[cfg(any(unix, test))]
    fn can_restart(&self) -> bool {
        !self.downloads.busy() && self.auto_answers.subscribe().borrow().is_empty()
    }

    #[cfg(any(unix, test))]
    async fn restart_if_idle(
        &self,
        stable_token: bool,
        report_wait: impl FnOnce(&'static str),
        recheck: impl Future<Output = ()>,
    ) -> RestartVote {
        if self.close_if_idle() {
            return Ok(());
        }
        let peers = self.restarts.receiver_count();
        let only_peers = |requests: &TaskTracker| {
            requests.len() == peers && self.restarts.receiver_count() == peers && self.can_restart()
        };
        if !self.can_restart() {
            return Err(DOWNLOAD_OR_ANSWER_ACTIVE);
        }
        if peers == 0 || !only_peers(&self.requests.lock().unwrap_or_else(|err| err.into_inner())) {
            return Err(WEB_WORK_ACTIVE);
        }
        if !stable_token {
            return Err("the open tabs need a reusable launch token to reconnect");
        }
        let round = rand::random::<u32>();
        let (vote, mut votes) = tokio::sync::mpsc::unbounded_channel();
        if self.restarts.send(Restart::Check(round, vote)).ok() != Some(peers) {
            return Err("the set of connected tabs changed");
        }
        let wait_for_votes = async {
            for _ in 0..peers {
                votes
                    .recv()
                    .await
                    .ok_or("the restart check was interrupted")??;
            }
            RestartVote::Ok(())
        };
        tokio::pin!(wait_for_votes);
        tokio::select! {
            result = async {
                match tokio::time::timeout(Duration::from_secs(1), &mut wait_for_votes).await {
                    Ok(result) => result,
                    Err(_) => {
                        report_wait("a browser tab did not answer the restart check in time");
                        wait_for_votes.await
                    }
                }
            } => result?,
            () = recheck => {
                self.restart_retry.notify_one();
                return Err("a new restart check was requested");
            }
        }
        let requests = {
            let requests = self.requests.lock().unwrap_or_else(|err| err.into_inner());
            if !only_peers(&requests)
                || self.restarts.send(Restart::Close(round)).ok() != Some(peers)
            {
                return Err(WEB_WORK_CHANGED);
            }
            // Close admission under the same lock that registers incoming requests.
            requests.close();
            requests.clone()
        };
        let result = match tokio::time::timeout(Duration::from_secs(1), requests.wait()).await {
            Ok(()) => self
                .can_restart()
                .then_some(())
                .ok_or(DOWNLOAD_OR_ANSWER_ACTIVE),
            Err(_) => Err(WEB_WORK_FINISHING),
        };
        if result.is_err() {
            self.requests
                .lock()
                .unwrap_or_else(|err| err.into_inner())
                .reopen();
        }
        result
    }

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
        let map_hash = STANDARD.encode(Sha256::digest(WEB_IMPORT_MAP.as_bytes()));
        let boot_hash = STANDARD.encode(Sha256::digest(BOOT_SCRIPT.as_bytes()));
        let content_policy = format!(
            "default-src 'none'; script-src 'self' 'sha256-{map_hash}' 'sha256-{boot_hash}'; style-src 'self'; img-src 'self' data:; media-src data:; font-src 'self'; connect-src 'self' ws://{authority}; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"
        ).parse()?;
        let auth = policy_from_settings(&WebsocketAuthSettings {
            config: Some(WebsocketAuthConfig::CapabilityToken {
                source: WebsocketCapabilityTokenSource::TokenSha256 {
                    token_sha256: Sha256::digest(token.as_bytes()).into(),
                },
            }),
        })?;
        let preferences = preferences::Store::new(codex_home);
        let resources = resources::Resources::start(preferences.subscribe());
        Ok(Self {
            statusline_changes: tokio::sync::watch::channel(()).0,
            socket: socket.to_owned(),
            native_drain_monitors: Default::default(),
            writer_watches: Default::default(),
            host_drain_monitors: Default::default(),
            host_drain_socket: std::env::var_os("CCX_DAEMON_DRAIN_SOCKET")
                .map(PathBuf::from)
                .filter(|path| path.is_absolute()),
            requests: std::sync::Mutex::default(),
            restarts: tokio::sync::broadcast::channel(2).0,
            restart_retry: tokio::sync::Notify::new(),
            restart_requested: false.into(),
            cwd: cwd
                .to_str()
                .context("session directory must be UTF-8")?
                .to_owned(),
            origin: format!("http://{authority}"),
            authority,
            auth,
            content_policy,
            preferences,
            resources,
            processes: processes::Processes::default(),
            downloads: local_files::Downloads::default(),
            fresh_terminals: fresh_terminal::Directories::default(),
            side_locks: ThreadLocks::default(),
            side_changes: tokio::sync::broadcast::channel(32).0,
            revert_locks: ThreadLocks::default(),
            queue_edit_locks: ThreadLocks::default(),
            goal_locks: ThreadLocks::default(),
            answers: async_replies::Claims::default(),
            auto_answers: answer_choices::Store::new(codex_home),
            worktree_slots: Arc::new(tokio::sync::Semaphore::new(2)),
            #[cfg(any(target_os = "linux", target_os = "macos"))]
            tmux: tmux::TmuxState::default(),
            #[cfg(target_os = "linux")]
            wakes: schedules::watch_timers(socket),
        })
    }
}

fn read_launch_token(reader: impl Read) -> anyhow::Result<String> {
    let mut input = String::new();
    // A 32-byte token takes 43 base64url characters, with an optional line ending.
    reader.take(46).read_to_string(&mut input)?;
    let token = input
        .strip_suffix("\r\n")
        .or_else(|| input.strip_suffix('\n'))
        .unwrap_or(&input);
    let mut bytes = [0; 32];
    anyhow::ensure!(
        token.len() == 43 && URL_SAFE_NO_PAD.decode_slice(token, &mut bytes).is_ok(),
        "Expected one unpadded base64url token encoding 32 bytes on stdin."
    );
    Ok(token.to_owned())
}

pub(crate) async fn run(
    socket_path: &Path,
    port: u16,
    cwd: &Path,
    web_token_stdin: bool,
) -> anyhow::Result<()> {
    let token = if web_token_stdin {
        let stdin = std::io::stdin();
        anyhow::ensure!(
            !stdin.is_terminal(),
            "Pipe the private browser token to stdin."
        );
        read_launch_token(stdin.lock())?
    } else {
        URL_SAFE_NO_PAD.encode(rand::random::<[u8; 32]>())
    };
    connect_daemon(socket_path).await.with_context(|| {
        format!("cannot connect to the shared daemon at {}; start it with `codex app-server daemon start`", socket_path.display())
    })?.close(None).await?;
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, port)).await?;
    let codex_home = codex_core::config::find_codex_home()?;
    let state = WebState::new(
        socket_path,
        listener.local_addr()?.port(),
        &token,
        cwd,
        codex_home.as_path(),
    )?;
    #[cfg(unix)]
    let mut restarts =
        tokio::signal::unix::signal(tokio::signal::unix::SignalKind::user_defined1())?;
    writeln!(
        std::io::stdout().lock(),
        "Open this private URL in your browser\n{}/#token={token}",
        state.origin
    )?;
    drop(token);
    let state = Arc::new(state);
    let auto_answers = auto_answer::start(Arc::clone(&state));
    let server = axum::serve(listener, routes(Arc::clone(&state)));
    #[cfg(unix)]
    let server = server.with_graceful_shutdown(async move {
        let mut waiting_for_server_work = false;
        let mut last_reason = None;
        let mut report_wait = |reason| {
            if last_reason != Some(reason) {
                let _ = writeln!(std::io::stderr(), "Web restart deferred because {reason}.");
                last_reason = Some(reason);
            }
        };
        loop {
            tokio::select! {
                signal = restarts.recv() => {
                    if signal.is_none() {
                        break;
                    }
                    state.restart_requested.store(true, Ordering::Relaxed);
                }
                () = state.restart_retry.notified(), if state.restart_requested.load(Ordering::Relaxed) => (),
                // File transfers, unused tickets and background jobs can finish without a tab event.
                () = tokio::time::sleep(Duration::from_secs(1)), if waiting_for_server_work => (),
            }
            let recheck = async {
                tokio::select! {
                    _ = restarts.recv() => (),
                    () = state.restart_retry.notified() => (),
                }
            };
            match state.restart_if_idle(web_token_stdin, &mut report_wait, recheck).await {
                Ok(()) => return,
                Err(reason) => {
                    waiting_for_server_work = matches!(
                        reason,
                        DOWNLOAD_OR_ANSWER_ACTIVE | WEB_WORK_ACTIVE | WEB_WORK_CHANGED | WEB_WORK_FINISHING
                    );
                    report_wait(reason);
                }
            }
        }
        std::future::pending::<()>().await;
    });
    let result = server.await;
    auto_answers.abort();
    result?;
    Ok(())
}

async fn connect_daemon(path: &Path) -> anyhow::Result<WebSocketStream<UnixStream>> {
    connect_daemon_with_limit(path, MAX_DAEMON_MESSAGE).await
}

async fn connect_daemon_with_limit(
    path: &Path,
    max_message: usize,
) -> anyhow::Result<WebSocketStream<UnixStream>> {
    Ok(connect_daemon_handshake(path, max_message).await?.0)
}

async fn connect_owned_socket(path: &Path) -> anyhow::Result<UnixStream> {
    #[cfg(unix)]
    let socket = codex_uds::connect_unix_stream(path).await?;
    #[cfg(windows)]
    let socket = UnixStream::connect(path).await?;
    #[cfg(unix)]
    anyhow::ensure!(
        // SAFETY: geteuid has no preconditions.
        socket.peer_cred()?.uid() == unsafe { libc::geteuid() },
        "the daemon must belong to the current user"
    );
    #[cfg(windows)]
    socket.ensure_non_elevated_peer()?;
    Ok(socket)
}

async fn connect_daemon_handshake(
    path: &Path,
    max_message: usize,
) -> anyhow::Result<(WebSocketStream<UnixStream>, bool)> {
    tokio::time::timeout(Duration::from_secs(10), async {
        let socket = connect_owned_socket(path).await?;
        let config = WebSocketConfig::default()
            .max_frame_size(Some(max_message))
            .max_message_size(Some(max_message));
        let (daemon, response) =
            tokio_tungstenite::client_async_with_config("ws://localhost/rpc", socket, Some(config))
                .await?;
        let has_drain = response
            .headers()
            .get(codex_app_server_transport::daemon_drain::CAPABILITY_HEADER)
            .is_some_and(|value| value == "1");
        anyhow::Ok((daemon, has_drain))
    })
    .await?
}

fn routes(state: Arc<WebState>) -> Router {
    Router::new()
        .route("/rpc", get(upgrade))
        .route("/transcript/export", post(transcript::export))
        .route("/local-file/preview", post(local_files::preview))
        .route("/local-file/directories", post(local_files::directories))
        .route("/local-file/download", post(local_files::prepare))
        .route("/local-file/download/{ticket}", get(local_files::download))
        .fallback(get(static_asset))
        .layer(middleware::from_fn_with_state(
            Arc::clone(&state),
            protect_origin,
        ))
        .with_state(state)
}

const WEB_IMPORT_MAP: &str = include_str!(concat!(env!("OUT_DIR"), "/web-import-map.json"));
const UI_REVISION: &str = include_str!(concat!(env!("OUT_DIR"), "/web-revision"));
const BOOT_SCRIPT: &str = include_str!(concat!(env!("OUT_DIR"), "/boot.js"));
const UI_REVISION_HEADER: &str = "x-codex-web-revision";
const STYLESHEET: &str = include_str!(concat!(env!("OUT_DIR"), "/style.css"));
const CATALOG_STYLESHEET: &str = include_str!(concat!(env!("OUT_DIR"), "/catalog.css"));
const DEFERRED_CATALOG_STYLES: &str =
    include_str!(concat!(env!("OUT_DIR"), "/catalog-styles.json"));
const VIEWER_STYLESHEET: &str = include_str!(concat!(env!("OUT_DIR"), "/viewer.css"));
const FILE_WINDOW_STYLESHEET: &str = include_str!(concat!(env!("OUT_DIR"), "/file-window.css"));
const TERMINAL_STYLESHEET: &str = include_str!(concat!(env!("OUT_DIR"), "/terminal.css"));

macro_rules! bundled_asset {
    ($body:expr, $file:literal) => {
        StaticAsset {
            body: (
                $body.as_bytes(),
                include_str!(concat!(env!("OUT_DIR"), "/", $file, ".etag")),
            ),
            gzip: encoded_asset!($file, ".gz"),
            br: encoded_asset!($file, ".br"),
            zstd: encoded_asset!($file, ".zst"),
        }
    };
}

macro_rules! encoded_asset {
    ($file:literal, $suffix:literal) => {
        (
            include_bytes!(concat!(env!("OUT_DIR"), "/", $file, $suffix)),
            include_str!(concat!(env!("OUT_DIR"), "/", $file, $suffix, ".etag")),
        )
    };
}

macro_rules! web_modules {
    ($($path:literal => $file:literal),+ $(,)?) => {
        #[cfg(test)]
        const JS_MODULES: &[(&str, &str)] = &[$(($path, include_str!(concat!(env!("OUT_DIR"), "/", $file)))),+];
        const JS_DIGESTS: &[(&str, &str)] = &[$(($path, include_str!(concat!(env!("OUT_DIR"), "/", $file, ".sha256")))),+];
        static JS_ASSETS: LazyLock<HashMap<&str, StaticAsset>> = LazyLock::new(|| HashMap::from([
            $(($path, bundled_asset!(include_str!(concat!(env!("OUT_DIR"), "/", $file)), $file))),+
        ]));
    };
}

include!(concat!(env!("OUT_DIR"), "/web-modules.rs"));

static CSS_ASSET: LazyLock<StaticAsset> = LazyLock::new(|| bundled_asset!(STYLESHEET, "style.css"));
static CATALOG_CSS_ASSET: LazyLock<StaticAsset> =
    LazyLock::new(|| bundled_asset!(CATALOG_STYLESHEET, "catalog.css"));
static DEFERRED_CATALOG_ASSET: LazyLock<StaticAsset> =
    LazyLock::new(|| bundled_asset!(DEFERRED_CATALOG_STYLES, "catalog-styles.json"));
static VIEWER_CSS_ASSET: LazyLock<StaticAsset> =
    LazyLock::new(|| bundled_asset!(VIEWER_STYLESHEET, "viewer.css"));
static FILE_WINDOW_CSS_ASSET: LazyLock<StaticAsset> =
    LazyLock::new(|| bundled_asset!(FILE_WINDOW_STYLESHEET, "file-window.css"));
static TERMINAL_CSS_ASSET: LazyLock<StaticAsset> =
    LazyLock::new(|| bundled_asset!(TERMINAL_STYLESHEET, "terminal.css"));

struct AssetManifest {
    paths: HashMap<String, &'static str>,
    urls: HashMap<&'static str, String>,
}

static ASSET_MANIFEST: LazyLock<AssetManifest> = LazyLock::new(|| {
    let mut paths = HashMap::new();
    let mut urls = HashMap::new();
    let styles = [
        (
            "/style.css",
            include_str!(concat!(env!("OUT_DIR"), "/style.css.sha256")),
        ),
        (
            "/catalog.css",
            include_str!(concat!(env!("OUT_DIR"), "/catalog.css.sha256")),
        ),
        (
            "/catalog-styles.json",
            include_str!(concat!(env!("OUT_DIR"), "/catalog-styles.json.sha256")),
        ),
        (
            "/file-window.css",
            include_str!(concat!(env!("OUT_DIR"), "/file-window.css.sha256")),
        ),
        (
            "/viewer.css",
            include_str!(concat!(env!("OUT_DIR"), "/viewer.css.sha256")),
        ),
        (
            "/terminal.css",
            include_str!(concat!(env!("OUT_DIR"), "/terminal.css.sha256")),
        ),
    ];
    for (path, digest) in JS_DIGESTS.iter().copied().chain(styles) {
        let name = path.trim_start_matches('/');
        let url = format!("/assets/{digest}-{name}");
        paths.insert(url.clone(), path);
        urls.insert(path, url);
    }
    AssetManifest { paths, urls }
});

fn historical_asset(path: &str) -> bool {
    let Some((digest, name)) = path
        .strip_prefix("/assets/")
        .and_then(|key| key.split_once('-'))
    else {
        return false;
    };
    digest.len() == 64
        && digest
            .bytes()
            .all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f'))
        && ASSET_MANIFEST
            .urls
            .keys()
            .any(|path| path.strip_prefix('/') == Some(name))
}

fn viewer_preload(stylesheet: &str, modules: &[&str]) -> HeaderValue {
    let base = &ASSET_MANIFEST.urls["/style.css"];
    let mut hints =
        format!("<{base}>; rel=preload; as=style, <{stylesheet}>; rel=preload; as=style");
    // Fetch the bytes before the document's import map resolves module dependencies.
    for module in modules {
        hints.push_str(&format!(
            ", <{module}>; rel=preload; as=script; crossorigin=anonymous"
        ));
    }
    HeaderValue::from_str(&hints).expect("bundled asset URLs are valid header values")
}

static FILE_WINDOW_PRELOAD: LazyLock<HeaderValue> = LazyLock::new(|| {
    viewer_preload(
        &ASSET_MANIFEST.urls["/file-window.css"],
        &["/file-preview.js"],
    )
});
static DIFF_WINDOW_PRELOAD: LazyLock<HeaderValue> = LazyLock::new(|| {
    viewer_preload(
        "/style.css?panel=viewer",
        &[&ASSET_MANIFEST.urls["/diff-panel.js"], "/patch-view.js"],
    )
});

struct StaticAsset {
    body: (&'static [u8], &'static str),
    gzip: (&'static [u8], &'static str),
    br: (&'static [u8], &'static str),
    zstd: (&'static [u8], &'static str),
}

// The document's module tags let browsers stream-compile the scripts as modules.
static STYLESHEET_PRELOAD: LazyLock<HeaderValue> = LazyLock::new(|| {
    HeaderValue::from_str(&format!(
        "<{}>; rel=preload; as=style",
        ASSET_MANIFEST.urls["/style.css"]
    ))
    .expect("bundled asset URLs are valid header values")
});

static CATALOG_STYLESHEET_PRELOAD: LazyLock<HeaderValue> = LazyLock::new(|| {
    HeaderValue::from_str(&format!(
        "<{}>; rel=preload; as=style",
        ASSET_MANIFEST.urls["/catalog.css"]
    ))
    .expect("bundled asset URLs are valid header values")
});

static HTML_ASSETS: LazyLock<[StaticAsset; 5]> = LazyLock::new(|| {
    macro_rules! page {
        ($file:literal) => {
            bundled_asset!(include_str!(concat!(env!("OUT_DIR"), "/", $file)), $file)
        };
    }
    [
        page!("catalog.html"),
        page!("session.html"),
        page!("diff.html"),
        page!("file.html"),
        page!("workspace.html"),
    ]
});
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum AssetEncoding {
    Brotli,
    Zstd,
    Gzip,
    Identity,
}

// HTTP quality values have at most three decimal digits.
fn encoding_quality(parameter: &str) -> Option<u16> {
    let (name, value) = parameter.split_once('=')?;
    if !name.trim().eq_ignore_ascii_case("q") {
        return None;
    }
    let value = value.trim();
    let (whole, fraction) = value.split_once('.').unwrap_or((value, ""));
    if fraction.len() > 3 || !fraction.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    match whole {
        "0" => Some(
            fraction
                .bytes()
                .zip([100, 10, 1])
                .map(|(digit, place)| u16::from(digit - b'0') * place)
                .sum(),
        ),
        "1" if fraction.bytes().all(|digit| digit == b'0') => Some(1000),
        _ => None,
    }
}

fn asset_encoding(headers: &HeaderMap) -> Option<AssetEncoding> {
    let mut gzip = None;
    let mut br = None;
    let mut zstd = None;
    let mut identity = None;
    let mut wildcard = None;
    for value in headers.get_all(header::ACCEPT_ENCODING) {
        let Ok(value) = value.to_str() else { continue };
        for item in value.split(',') {
            let (name, quality) = match item.split_once(';') {
                Some((name, parameter)) => (name, encoding_quality(parameter).unwrap_or(0)),
                None => (item, 1000),
            };
            let preference = match name.trim() {
                name if name.eq_ignore_ascii_case("gzip")
                    || name.eq_ignore_ascii_case("x-gzip") =>
                {
                    &mut gzip
                }
                name if name.eq_ignore_ascii_case("br") => &mut br,
                name if name.eq_ignore_ascii_case("zstd") => &mut zstd,
                name if name.eq_ignore_ascii_case("identity") => &mut identity,
                "*" => &mut wildcard,
                _ => continue,
            };
            // A specific refusal still applies when duplicate fields list the coding again.
            *preference = match (*preference, quality) {
                (Some(0), _) | (_, 0) => Some(0),
                (old, quality) => old.max(Some(quality)),
            };
        }
    }
    let gzip = gzip.or(wildcard).unwrap_or(0);
    let br = br.or(wildcard).unwrap_or(0);
    let zstd = zstd.or(wildcard).unwrap_or(0);
    let identity_quality = identity.unwrap_or(0);
    if br > 0 && br >= zstd && br >= gzip && br >= identity_quality {
        Some(AssetEncoding::Brotli)
    } else if zstd > 0 && zstd >= gzip && zstd >= identity_quality {
        Some(AssetEncoding::Zstd)
    } else if gzip > 0 && gzip >= identity_quality {
        Some(AssetEncoding::Gzip)
    } else if identity.map_or(wildcard != Some(0), |quality| quality > 0) {
        Some(AssetEncoding::Identity)
    } else {
        None
    }
}

fn matches_etag(headers: &HeaderMap, name: header::HeaderName, etag: &str) -> bool {
    let weak = name == header::IF_NONE_MATCH;
    let fields = headers.get_all(name);
    fields.iter().any(|value| {
        let field = value.as_bytes().trim_ascii();
        if field == b"*" {
            return fields.iter().nth(1).is_none();
        }
        // Commas inside an opaque tag belong to that tag.
        let mut quoted = false;
        field
            .split(|&byte| {
                if byte == b'"' {
                    quoted = !quoted;
                }
                byte == b',' && !quoted
            })
            .any(|item| {
                let tag = item.trim_ascii();
                tag == etag.as_bytes() || (weak && tag.strip_prefix(b"W/") == Some(etag.as_bytes()))
            })
    })
}

async fn static_asset(uri: http::Uri, headers: HeaderMap) -> Response {
    let path = uri.path();
    let bundled = ASSET_MANIFEST.paths.get(path).copied();
    // Older servers serve their full resource monitor at this URL.
    let resource_details = path == "/navigation.js" && uri.query() == Some("panel=resources");
    let module = match path {
        // Its imports use the open tab's /assets module map.
        "/assets/workspace-terminal.js" => Some("/workspace-terminal.js"),
        _ if resource_details => Some("/resource-details.js"),
        _ => None,
    };
    // Older servers return their complete stylesheet for these panel queries.
    let style = match (path, uri.query()) {
        ("/style.css", Some("panel=terminal")) => Some("/terminal.css"),
        ("/style.css", Some("panel=viewer")) => Some("/viewer.css"),
        _ => None,
    };
    let mut preload = &STYLESHEET_PRELOAD;
    let (asset, content_type) = match bundled.or(module).or(style).unwrap_or(path) {
        "/" => {
            let mut params =
                url::form_urlencoded::parse(uri.query().unwrap_or_default().as_bytes());
            let index = if params.clone().all(|(name, _)| name == "open") {
                preload = &CATALOG_STYLESHEET_PRELOAD;
                0
            } else {
                let view = params.find(|(name, _)| name == "view");
                match view.as_ref().map(|(_, value)| value.as_ref()) {
                    Some("session") => 1,
                    Some("diff") => {
                        preload = &DIFF_WINDOW_PRELOAD;
                        2
                    }
                    Some("file") => {
                        preload = &FILE_WINDOW_PRELOAD;
                        3
                    }
                    _ => 4,
                }
            };
            (&HTML_ASSETS[index], "text/html; charset=utf-8")
        }
        "/viewer.css" => (&*VIEWER_CSS_ASSET, "text/css; charset=utf-8"),
        "/file-window.css" => (&*FILE_WINDOW_CSS_ASSET, "text/css; charset=utf-8"),
        "/style.css" => (&*CSS_ASSET, "text/css; charset=utf-8"),
        "/catalog.css" => (&*CATALOG_CSS_ASSET, "text/css; charset=utf-8"),
        "/catalog-styles.json" => (&*DEFERRED_CATALOG_ASSET, "application/json"),
        "/terminal.css" => (&*TERMINAL_CSS_ASSET, "text/css; charset=utf-8"),
        path => match JS_ASSETS.get(path) {
            Some(asset) => (asset, "text/javascript; charset=utf-8"),
            None if historical_asset(path) => return StatusCode::GONE.into_response(),
            None => return StatusCode::NOT_FOUND.into_response(),
        },
    };
    let vary = [(header::VARY, "Accept-Encoding")];
    let Some(encoding) = asset_encoding(&headers) else {
        return (StatusCode::NOT_ACCEPTABLE, vary).into_response();
    };
    let (body, etag) = match encoding {
        AssetEncoding::Brotli => asset.br,
        AssetEncoding::Zstd => asset.zstd,
        AssetEncoding::Gzip => asset.gzip,
        AssetEncoding::Identity => asset.body,
    };
    let mut response = Bytes::from_static(body).into_response();
    if path == "/" || style.is_some() || resource_details || uri.query().is_none() {
        if headers.contains_key(header::IF_MATCH) && !matches_etag(&headers, header::IF_MATCH, etag)
        {
            return (StatusCode::PRECONDITION_FAILED, vary).into_response();
        }
        if matches_etag(&headers, header::IF_NONE_MATCH, etag) {
            *response.status_mut() = StatusCode::NOT_MODIFIED;
            *response.body_mut() = Default::default();
            response
                .headers_mut()
                .insert(header::CONTENT_LENGTH, body.len().into());
        }
        response = (
            [
                (header::ETAG, HeaderValue::from_static(etag)),
                (
                    header::CACHE_CONTROL,
                    HeaderValue::from_static(if bundled.is_some() {
                        "private, max-age=31536000, immutable"
                    } else {
                        "private, no-cache"
                    }),
                ),
            ],
            response,
        )
            .into_response();
    }
    if path == "/" {
        response
            .headers_mut()
            .insert(header::LINK, LazyLock::force(preload).clone());
    }
    let coding = match encoding {
        AssetEncoding::Brotli => Some("br"),
        AssetEncoding::Zstd => Some("zstd"),
        AssetEncoding::Gzip => Some("gzip"),
        AssetEncoding::Identity => None,
    };
    if let Some(coding) = coding {
        response
            .headers_mut()
            .insert(header::CONTENT_ENCODING, HeaderValue::from_static(coding));
    }
    let response = ([(header::CONTENT_TYPE, content_type)], vary, response);
    if uri.path() == "/style.css" {
        ([(UI_REVISION_HEADER, UI_REVISION)], response).into_response()
    } else {
        response.into_response()
    }
}

async fn protect_origin(State(state): State<Arc<WebState>>, req: Request, next: Next) -> Response {
    if !exact_header(req.headers(), header::HOST, &state.authority) {
        return StatusCode::FORBIDDEN.into_response();
    }
    let Some(_request) = state.admit_request() else {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    };
    let mut response = next.run(req).await;
    let headers = response.headers_mut();
    headers.insert(
        header::CONTENT_SECURITY_POLICY,
        state.content_policy.clone(),
    );
    headers
        .entry(header::CACHE_CONTROL)
        .or_insert(HeaderValue::from_static("no-store"));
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

fn browser_protocols(headers: &HeaderMap) -> impl Iterator<Item = &str> {
    headers
        .get_all(header::SEC_WEBSOCKET_PROTOCOL)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .flat_map(|value| value.split(','))
        .map(str::trim)
}

fn browser_authorized(headers: &HeaderMap, policy: &WebsocketAuthPolicy) -> bool {
    // The browser WebSocket API exposes the subprotocol list for upgrade credentials.
    if !browser_protocols(headers).any(|p| p == PROTOCOL) {
        return false;
    }
    let mut credentials = browser_protocols(headers).filter_map(|p| p.strip_prefix(TOKEN_PREFIX));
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

fn startup_initialize(headers: &HeaderMap) -> Option<String> {
    if !browser_protocols(headers).any(|value| value == STARTUP_PROTOCOL) {
        return None;
    }
    let mut routes = browser_protocols(headers).filter_map(|v| v.strip_prefix("codex-route."));
    let route = routes.next()?;
    if routes.next().is_some() {
        return None;
    }
    let mut params = json!({
        "webCatalogMessageExcerpts": true,
        "webCatalogItemPage": true,
        "webItemTypes": true,
        "webQueuePreview": true,
        "webModelSummary": true,
        "webUserSearchEdits": true,
        "webRingingTerminalViews": true,
        "webArchiveOccurrences": true,
        "webCatalogOccurrenceSearch": true,
        "webArchivePreview": true,
        "webTurnLocation": true,
        "webSideLinkOpen": true,
        "webSideOpeningReply": true,
        "webSideResume": true,
        "webSavedOpening": true,
        "webDaemonDrain": true,
        "webModelLaunchDefaults": true,
        "webIdleRestart": true,
    });
    if browser_protocols(headers).any(|p| p == "codex-binary-prompt-files") {
        params["webBinaryPromptFiles"] = true.into();
    }
    if browser_protocols(headers).any(|p| p == "codex-catalog-gzip") {
        params["webCatalogGzip"] = true.into();
    }
    if matches!(route, "catalog" | "catalog-budget" | "catalog-prefix") {
        params["webCatalogPages"] = true.into();
        if route == "catalog-budget" {
            params["webBoundedCatalogPages"] = true.into();
        } else if route == "catalog-prefix" {
            params["webCatalogPagePrefix"] = true.into();
        }
    } else {
        let (kind, id) = route.split_once('.')?;
        if !matches!(kind, "session" | "turn") {
            return None;
        }
        let id = ThreadId::from_string(id).ok()?;
        params["webInitialOpening"] = json!({"threadId": id, "preview": kind == "session"});
    }
    Some(json!({"id":"web-boot-init","method":"initialize","params":params}).to_string())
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
    let Ok((daemon, has_drain)) = connect_daemon_handshake(&state.socket, MAX_DAEMON_MESSAGE).await
    else {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            "The shared Codex daemon is unavailable.",
        )
            .into_response();
    };
    let Some(connection) = state.admit_request() else {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    };
    let chunks = browser_protocols(&headers).any(|p| p == browser_socket::CHUNKS_PROTOCOL);
    let initialize = startup_initialize(&headers);
    let protocol = if initialize.is_some() {
        STARTUP_PROTOCOL
    } else {
        PROTOCOL
    };
    ws.protocols([protocol])
        .on_upgrade(move |browser| async move {
            if let Err(error) = relay(
                WebSocket {
                    socket: browser,
                    chunks,
                },
                daemon,
                Arc::clone(&state),
                connection,
                has_drain,
                initialize,
            )
            .await
            {
                tracing::debug!(%error, "browser connection closed");
            }
            if state.restart_requested.load(Ordering::Relaxed) {
                state.restart_retry.notify_one();
            }
        })
}

async fn relay(
    mut browser: WebSocket,
    mut daemon: WebSocketStream<UnixStream>,
    state: Arc<WebState>,
    connection: TaskTrackerToken,
    has_drain: bool,
    initialize: Option<String>,
) -> anyhow::Result<()> {
    let drain_source = if has_drain {
        Some((&state.socket, &state.native_drain_monitors))
    } else {
        state
            .host_drain_socket
            .as_ref()
            .map(|path| (path, &state.host_drain_monitors))
    };
    let mut drain = None;
    let mut force_restarts = tokio::task::JoinSet::new();
    let tasks = connection.task_tracker();
    let mut tab = BrowserTab {
        terminal_registry: state.fresh_terminals.clone(),
        supports_drain: drain_source.is_some(),
        ..BrowserTab::default()
    };
    let mut directory_checks = tokio::task::JoinSet::new();
    let mut directory_results = tokio::task::JoinSet::new();
    let mut directory_reads = HashMap::new();
    let mut uploads = tokio::task::JoinSet::new();
    let mut file_preview: Option<local_files::watch::Subscription> = None;
    let mut writer_watch = None::<Shared<WriterWatch>>;
    let mut writer_scope = (0, 0);
    let mut preferences = state.preferences.subscribe();
    let mut auto_answer_runs = state.auto_answers.subscribe();
    let mut auto_answer_view: Option<auto_answer_control::View> = None;
    let mut auto_answer_jobs = tokio::task::JoinSet::new();
    let mut auto_answer_pending = None;
    let mut auto_answer_owner: Option<String> = None;
    let mut snapshots = tokio::task::JoinSet::new();
    let mut permission_jobs = tokio::task::JoinSet::<PermissionReply>::new();
    let mut model_reads = tokio::task::JoinSet::new();
    let mut default_checks = tokio::task::JoinSet::new();
    let mut default_writes = tokio::task::JoinSet::new();
    let mut pending_trials = 0usize;
    if let Some(request) = initialize {
        let Ok(Some(BrowserRequest::Forward(message))) =
            client_message(&request, &mut tab, &state.cwd)
        else {
            anyhow::bail!("Invalid startup initialization");
        };
        daemon.send(DaemonMessage::text(message)).await?;
    }
    let statusline_client = Arc::new(statusline::Connection::default());
    let mut statusline_jobs = tokio::task::JoinSet::new();
    let mut statusline_changes = state.statusline_changes.subscribe();
    let mut tmux_jobs = tokio::task::JoinSet::<String>::new();
    let mut process_reads = tokio::task::JoinSet::new();
    let mut worktree_jobs = tokio::task::JoinSet::new();
    let mut catalog_marks = tokio::task::JoinSet::new();
    let mut revert_checks = tokio::task::JoinSet::new();
    let mut reverting = None;
    let mut goal_checks = tokio::task::JoinSet::new();
    let mut goal_change = None;
    let mut catalog_lookups = tokio::task::JoinSet::new();
    let mut saved_openings = tokio::task::JoinSet::new();
    let mut next_saved_opening: Option<(RequestId, ThreadId, bool, Option<RequestId>)> = None;
    let mut occurrence_search: Option<catalog_membership::SearchLookup> = None;
    let mut project_lookup: Option<catalog_projects::Lookup> = None;
    let mut project_start: Option<catalog_projects::Start> = None;
    let mut model_starts = futures::stream::FuturesOrdered::new();
    let launch_slots = Arc::new(tokio::sync::Semaphore::new(4));
    let mut catalog_views = tokio::task::JoinSet::new();
    let mut view_request = None;
    let mut queue_reads = tokio::task::JoinSet::new();
    let mut side_lookups = tokio::task::JoinSet::new();
    let mut recent_side_lookup: Option<side_recent::Lookup> = None;
    let mut recent_side_owners = HashMap::<ThreadId, tokio::time::Instant>::new();
    let mut parent_lookups = tokio::task::JoinSet::new();
    let mut answer_jobs = tokio::task::JoinSet::new();
    let mut durable_answers = tokio::task::JoinSet::<anyhow::Result<async_replies::Claim>>::new();
    let mut outgoing_answers = HashMap::new();
    let mut queue_checks = tokio::task::JoinSet::new();
    let mut queue_write = None;
    let mut account_generation = 0_u64;
    let mut side_reads = tokio::task::JoinSet::new();
    let mut side_read_scope = None;
    let mut side_read_ids = HashMap::new();
    let mut side_changes = state.side_changes.subscribe();
    let mut side_mutation = None;
    let mut temporary: Option<side::Temporary> = None;
    let mut next_snapshot: Option<ContextRead> = None;
    let mut restarts = state.restarts.subscribe();
    let mut ballot: Option<(u32, tokio::sync::mpsc::UnboundedSender<RestartVote>)> = None;
    let mut approved = None;
    let mut retry_round = None;
    let mut reconnect_request = None;
    let mut retry_when_ready = false;
    loop {
        if let Some((id, thread, preview, resume)) = next_saved_opening.take() {
            if resume.is_some() {
                daemon
                    .send(DaemonMessage::text(r#"{"method":"initialized"}"#))
                    .await?;
            }
            let socket = state.socket.clone();
            if saved_openings.len() < 4 {
                let selection = tab.selection_generation;
                saved_openings.spawn(async move {
                    let result = catalog_membership::saved_opening(&socket, thread, preview).await;
                    (id, thread, resume, selection, account_generation, result)
                });
            } else {
                browser
                    .send(BrowserMessage::text(rpc_error(
                        Some(&id),
                        -32000,
                        "Session lookups are busy. Try again.",
                    )))
                    .await?;
            }
        }
        if retry_when_ready && tab.restart_blocker(temporary.is_some()).is_none() {
            retry_when_ready = false;
            state.restart_retry.notify_one();
        }

        if tab.requested_drain && tab.home.is_some() && drain.is_none() {
            drain = drain_source.map(|(path, monitors)| monitors.subscribe(path));
        }
        if writer_scope != (tab.selection_generation, account_generation) {
            writer_watch = None;
        }
        tokio::select! {
            result = async { writer_watch.as_mut().expect("active writer watch").await }, if writer_watch.is_some() => {
                writer_watch = None;
                if let Some(id) = result {
                    browser.send(BrowserMessage::text(json!({"method":"web/session/writerReleased","params":{"threadId":id}}).to_string())).await?;
                }
            }
            status = async { drain.as_mut().expect("observer present").next().await }, if drain.is_some() => {
                let status = status?;
                browser.send(BrowserMessage::text(json!({"method":"web/daemon/drainState","params":status}).to_string())).await?;
            }
            Some(done) = uploads.join_next() => {
                let (id, owner, generation, result): (_, _, _, anyhow::Result<PathBuf>) = done?;
                let reply = if generation != (tab.selection_generation, account_generation) || !prompt_attachment::selected(&tab, owner) {
                    rpc_error(Some(&id), -32602, "The selected session changed. Attach the file again.")
                } else {
                    match result {
                        Ok(path) => json!({"id":id,"result":{"path":path}}).to_string(),
                        Err(err) => rpc_error(Some(&id), -32000, &err.to_string()),
                    }
                };
                browser.send(BrowserMessage::text(reply)).await?;
            }
            Some(reply) = force_restarts.join_next() => {
                browser.send(BrowserMessage::text(reply?)).await?;
            }
            Ok(step) = restarts.recv() => {
                let blocker = tab.restart_blocker(temporary.is_some());
                match step {
                    Restart::Check(round, vote) => {
                        approved = None;
                        retry_round = None;
                        ballot = None;
                        retry_when_ready = blocker.is_some();
                        if let Some((reason, detail)) = blocker {
                            let _ = vote.send(Err(reason));
                            if tab.requested_idle_restart && tab.home.is_some() {
                                browser.send(BrowserMessage::text(json!({"method":"web/restart/waiting","params":{"reason":detail}}).to_string())).await?;
                            }
                        } else {
                            ballot = Some((round, vote));
                            let mut params=json!({"round":round});
                            if tab.interactive_attachment && tab.account_attached && tab.restartable_root {
                                params["canPrepareReconnect"]=true.into();
                            }
                            browser.send(BrowserMessage::text(json!({"method":"web/restart/check","params":params}).to_string())).await?;
                        }
                    }
                    Restart::Close(round) if approved == Some(round) && blocker.is_none() => {
                        approved = None;
                        retry_round = Some(round);
                        browser.send(BrowserMessage::text(json!({"method":"web/restart/close","params":{"round":round}}).to_string())).await?;
                    }
                    Restart::Close(round) => {
                        if approved == Some(round) || retry_round == Some(round) {
                            approved = None;
                            retry_round = None;
                            state.restart_retry.notify_one();
                        }
                    }
                }
            }
            message = browser.recv() => {
                let request = match message.transpose()? {
                    Some(BrowserMessage::Text(text)) => client_message(&text, &mut tab, &state.cwd),
                    Some(BrowserMessage::Binary(frame)) => {
                        tab.received_message = true;
                        prompt_attachment::binary_request(frame, &tab).map(Some)
                    }
                    Some(BrowserMessage::Ping(_) | BrowserMessage::Pong(_)) => continue,
                    _ => break,
                };
                match request {
                    Ok(Some(BrowserRequest::PrepareReconnect(id, thread, round))) => {
                        if ballot.as_ref().is_some_and(|(current, _)| *current == round) && reconnect_request.is_none() {
                            reconnect_request = Some(id.clone());
                            daemon.send(DaemonMessage::text(json!({"id":id,"method":"thread/prepareReconnect","params":{"threadId":thread}}).to_string())).await?;
                        } else {
                            browser.send(BrowserMessage::text(rpc_error(Some(&id), -32600, "The restart check has ended."))).await?;
                        }
                    }
                    Ok(Some(BrowserRequest::WatchWriter(thread, home))) => {
                        if writer_watch.is_none() {
                            writer_watch = Some(state.watch_writer(home, thread));
                            writer_scope = (tab.selection_generation, account_generation);
                            browser.send(BrowserMessage::text(json!({"method":"web/session/writerWatch","params":{"threadId":thread}}).to_string())).await?;
                        }
                    }
                    Ok(Some(BrowserRequest::RestartVote(round, browser_vote))) => {
                        if let Some((_, vote)) = ballot.take_if(|(current, _)| *current == round) {
                            let reply = if let Some((reason, _)) = tab.restart_blocker(temporary.is_some()) {
                                retry_when_ready = true;
                                Err(reason)
                            } else {
                                browser_vote
                            };
                            if vote.send(reply).is_ok() && reply.is_ok() {
                                approved = Some(round);
                            } else if reply.is_err() {
                                retry_round = Some(round);
                            }
                        } else if browser_vote.is_ok() && retry_round == Some(round) {
                            // A daemon event invalidated this vote. Ask every tab again.
                            retry_round = None;
                            state.restart_retry.notify_one();
                        }
                    }
                    Ok(Some(BrowserRequest::RestartRetry(round))) => {
                        if retry_round == Some(round) {
                            retry_round = None;
                            state.restart_retry.notify_one();
                        }
                    }
                    Ok(Some(BrowserRequest::ForceRestart(id, request))) => {
                        if let Some(path) = drain.as_ref().and_then(|observer| observer.endpoint_for(request.drain_id))
                            && force_restarts.is_empty()
                        {
                            force_restarts.spawn(async move {
                                match daemon_drain::force(path, request.drain_id).await {
                                    Ok(()) => json!({"id":id,"result":{"accepted":true}}).to_string(),
                                    Err(err) => rpc_error(Some(&id), -32000, &format!("Restart could not be confirmed: {err}")),
                                }
                            });
                        } else {
                            let reply = rpc_error(Some(&id), -32600, "This drain cannot accept a restart request.");
                            browser.send(BrowserMessage::text(reply)).await?;
                        }
                    }
                    Ok(Some(BrowserRequest::WorkspaceTerminal(open))) => {
                        drop(restarts);
                        return workspace_terminal::serve(browser.socket, daemon, &state.cwd, open, &state.fresh_terminals).await;
                    }
                    Ok(Some(BrowserRequest::PrepareTerminal(id, thread))) => {
                        let ticket = state.fresh_terminals.prepare(&mut tab, thread);
                        browser.send(BrowserMessage::text(json!({"id":id,"result":{"ticket":ticket}}).to_string())).await?;
                    }
                    Ok(Some(BrowserRequest::PromptAttachment(id, upload))) => {
                        if uploads.len() < 4 {
                            let socket = state.socket.clone();
                            let generation = (tab.selection_generation, account_generation);
                            let owner = upload.thread_id;
                            uploads.spawn(async move { (id, owner, generation, upload.save(&socket).await) });
                        } else {
                            browser.send(BrowserMessage::text(rpc_error(Some(&id), -32000, "File uploads are busy. Try again."))).await?;
                        }
                    }
                    Ok(Some(BrowserRequest::FilePreview(id, request))) => {
                        let (previous, stopped) = match request {
                            local_files::watch::Request::Watch { watch_id, path } => {
                                (file_preview.replace(local_files::watch::Subscription::new(id, watch_id, path, &state)), None)
                            }
                            local_files::watch::Request::Unwatch { watch_id } => {
                                (file_preview.take_if(|active| active.watch_id == watch_id), Some(id))
                            }
                        };
                        if let Some(message) = previous.and_then(local_files::watch::Subscription::cancel) {
                            browser.send(BrowserMessage::text(message)).await?;
                        }
                        if let Some(id) = stopped {
                            browser.send(BrowserMessage::text(json!({"id":id,"result":{}}).to_string())).await?;
                        }
                    }
                    Ok(Some(BrowserRequest::AutoAnswer(id, op))) => {
                        let generation = (tab.selection_generation, account_generation);
                        match auto_answer_pending.take() {
                            Some((previous, scope)) if scope == generation => {
                                auto_answer_pending = Some((previous, scope));
                                browser.send(BrowserMessage::text(auto_answer_control::error(&id, "Another auto-answer request is pending. Try again."))).await?;
                                continue;
                            }
                            Some((previous, _)) => {
                                auto_answer_jobs.abort_all();
                                browser.send(BrowserMessage::text(auto_answer_control::error(&previous, "The selected session changed."))).await?;
                            }
                            None => (),
                        }
                        auto_answer_pending = Some((id.clone(), generation));
                        let service = Arc::clone(&state);
                        let owner = auto_answer_owner.clone();
                        auto_answer_jobs.spawn(async move { (id, generation, op.prepare(&service, owner).await) });
                    }
                    Ok(Some(BrowserRequest::Side(id, request @ side::Request::Read(kind, parent), home, None))) => {
                        let scope = (tab.selection_generation, account_generation, parent);
                        if side_read_scope != Some(scope) {
                            side_reads.abort_all();
                            for (_, previous) in side_read_ids.drain() {
                                if previous != id {
                                    browser.send(BrowserMessage::text(rpc_error(Some(&previous), -32000, "The selected session changed."))).await?;
                                }
                            }
                            side_read_scope = Some(scope);
                        }
                        if let Some(previous) = side_read_ids.get(&kind) {
                            if previous != &id {
                                browser.send(BrowserMessage::text(rpc_error(Some(&id), -32000, "A matching side conversation read is already pending."))).await?;
                            }
                            continue;
                        }
                        side_read_ids.insert(kind, id.clone());
                        let saved_only = !tab.interactive_attachment;
                        let local = temporary.as_ref().filter(|side| !saved_only && side.parent == parent).map(|side| side.chat());
                        let local_id = local.as_ref().map(|side| side.id);
                        let service = Arc::clone(&state);
                        side_reads.spawn(async move {
                            let reply = if saved_only {
                                side::read_saved_roster(&service.socket, &home, parent, kind).await
                            } else {
                                side::run(service, home, request, local, None).await
                            };
                            (id, kind, scope, local_id, reply)
                        });
                    }
                    Ok(Some(BrowserRequest::Side(id,request,home,resume)))=>{
                        if side_mutation.is_some() {
                            browser.send(BrowserMessage::text(json!({"id":id,"error":{"code":-32000,"message":"A side conversation operation is already in progress."}}).to_string())).await?;
                        }else{
                            let parent=request.parent();
                            let selected=tab.thread.as_ref().map(|t|t.id.clone());
                            let settings=tab.thread.as_ref().filter(|t|t.id==parent.to_string()).map(|t|t.side_settings.clone());
                            let generation=tab.selection_generation;
                            let local=temporary.as_ref().filter(|t|t.parent==parent).map(|t|t.chat());
                            let service=Arc::clone(&state);
                            let archive=matches!(request,side::Request::Archive{..});
                            // Dropping a JoinHandle detaches it. A disconnect must not interrupt a fork between creation and its boundary or rollback.
                            side_mutation=Some(tasks.spawn(async move{(id,selected,generation,account_generation,archive,resume,side::run(service,home,request,local,settings).await)}));
                        }
                    }
                    Ok(Some(BrowserRequest::StatusLine(id, request))) => {
                        if statusline_jobs.len() >= 4 {
                            browser.send(BrowserMessage::text(rpc_error(Some(&id), -32000, "Status line requests are busy."))).await?;
                        } else {
                            let socket=state.socket.clone();let pool=Arc::clone(&statusline_client);
                            let generation=(tab.selection_generation,account_generation);let owner=request.owner.clone();
                            statusline_jobs.spawn(async move {(id, owner, generation, request.execute(&socket,&pool).await)});
                        }
                    }
                    Ok(Some(BrowserRequest::ModelDefault(id, thread, request))) => {
                        if default_checks.len() >= 4 {
                            browser.send(BrowserMessage::text(rpc_error(Some(&id), -32000, "Model preferences are busy. Try again."))).await?;
                        } else {
                            let socket = state.socket.clone();
                            let scope = (tab.selection_generation, account_generation, tab.checkpoint_activity);
                            default_checks.spawn(async move {
                                let result = tokio::time::timeout(Duration::from_secs(8), request.check(&socket)).await;
                                (id, thread, scope, result)
                            });
                        }
                    }
                    Ok(Some(BrowserRequest::ModelRead(id, thread, read))) => {
                        let (busy, unavailable) = match &read {
                            ModelRead::ServiceTiers => ("Service tier discovery is busy.", "Could not read service tiers for this session."),
                            ModelRead::Trial(_, _) => ("Model discovery is busy.", "Could not check the model invitation for this session."),
                        };
                        let trial = matches!(&read, ModelRead::Trial(_, _));
                        let restore_activity = matches!(&read, ModelRead::Trial(_, Some(_))).then_some(tab.checkpoint_activity);
                        let pending = if trial { pending_trials } else { model_reads.len() - pending_trials };
                        if pending >= 4 {
                            browser.send(BrowserMessage::text(rpc_error(Some(&id), -32000, busy))).await?;
                        } else {
                            pending_trials += usize::from(trial);
                            let socket = state.socket.clone();
                            let generation = tab.selection_generation;
                            model_reads.spawn(async move {
                                let result = tokio::time::timeout(Duration::from_secs(8), async {
                                    match read {
                                        ModelRead::ServiceTiers => service_tier_modes(&socket, &thread).await,
                                        ModelRead::Trial(view, home) => model_trial::read(&socket, &thread, view, home.as_deref()).await,
                                    }
                                }).await;
                                (id, thread, generation, account_generation, result, unavailable, trial, restore_activity)
                            });
                        }
                    }
                    Ok(Some(BrowserRequest::PermissionModes(id, scope, request))) => {
                        if permission_jobs.len() >= 4 {
                            browser.send(BrowserMessage::text(json!({"id": id, "error":{"code":-32000,"message":"Permission discovery is already running."}}).to_string())).await?;
                        } else {
                            let service=Arc::clone(&state);
                            permission_jobs.spawn(async move {
                                let modes=match tokio::time::timeout(Duration::from_secs(8),discover_permissions(&service.socket,&scope)).await {
                                    Ok(result)=>result,
                                    Err(_)=>Err(anyhow::anyhow!("Permission discovery timed out.")),
                                };
                                PermissionReply{id,scope,request,modes}
                            });
                        }
                    }
                    Ok(Some(BrowserRequest::Preferences(id, operation))) => {
                        let service = Arc::clone(&state);
                        let result = tokio::task::spawn_blocking(move || service.preferences.execute(operation)).await?;
                        let reply = match result {
                            Ok(prefs) => json!({"id": id, "result": prefs.for_browser()}),
                            Err(error) => json!({"id": id, "error":{"code":-32000,"message":error.to_string()}}),
                        };
                        browser.send(BrowserMessage::text(reply.to_string())).await?;
                    }
                    Ok(Some(BrowserRequest::CatalogViews(id, operation, home))) => {
                        if view_request.is_none() {
                            let socket = state.socket.clone();
                            let write = Arc::new(catalog_views::WriteState::default());
                            let pending = Arc::clone(&write);
                            let request_id = id.clone();
                            let task = catalog_views.spawn(async move {
                                let result = operation.run(&socket, home, Arc::clone(&write)).await;
                                (id, account_generation, write, result)
                            });
                            view_request = Some((request_id, task, pending));
                        } else {
                            browser.send(BrowserMessage::text(rpc_error(Some(&id), -32000, "Another saved views request is in progress."))).await?;
                        }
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
                    Ok(Some(BrowserRequest::HostResources(id, after))) => {
                        let snapshot = state.resources.snapshot(after);
                        browser.send(BrowserMessage::text(json!({"id":id,"result":snapshot}).to_string())).await?;
                    }
                    Ok(Some(BrowserRequest::Processes(id, sort, query))) => {
                        if process_reads.len() >= 4 {
                            browser.send(BrowserMessage::text(rpc_error(Some(&id), -32000, "Process readings are busy."))).await?;
                        } else {
                            let state = Arc::clone(&state);
                            process_reads.spawn(async move {
                                (id, account_generation, state.processes.snapshot(sort, query).await)
                            });
                        }
                    }
                    Ok(Some(BrowserRequest::Worktree(id, scope, operation))) => {
                        if let Ok(slot) = Arc::clone(&state.worktree_slots).try_acquire_owned() {
                            let socket = state.socket.clone();
                            worktree_jobs.spawn(async move {
                                let _slot = slot;
                                let current = matches!(operation, WorktreeRead::Current(..));
                                let result = operation.read(&scope, &socket).await;
                                (id, scope, account_generation, current, result)
                            });
                        } else {
                            browser.send(BrowserMessage::text(json!({"id":id,"error":{"code":-32000,"message":"Git is reviewing other checkouts. Refresh to try again."}}).to_string())).await?;
                        }
                    }
                    Ok(Some(BrowserRequest::AsyncAnswer(request))) => {
                        let claim = match state.answers.reserve(&request.keys) {
                            Ok(claim) => claim,
                            Err(phase) => {
                                browser.send(BrowserMessage::text(answer_conflict(&request.id, phase))).await?;
                                continue;
                            }
                        };
                        let generation = (tab.selection_generation, account_generation);
                        let legacy = tab.thread.as_ref().is_some_and(|t| t.history_mode.as_deref() == Some("legacy"));
                        let temporary_status = temporary.as_ref().filter(|t| t.id == request.thread).map(|t| t.check_answer(&request));
                        let reservation = AnswerPreflight { service: Arc::clone(&state), claim: Some(claim) };
                        answer_jobs.spawn(async move {
                            let result = match temporary_status {
                                Some(status) => Ok(status),
                                None => tokio::time::timeout(Duration::from_secs(30), async_replies::check(&reservation.service.socket, &request, legacy))
                                    .await.context("Question verification timed out.").and_then(|result| result),
                            };
                            (request, generation, result, reservation)
                        });
                    }
                    Ok(Some(BrowserRequest::AgentParent(id, relation))) => {
                        if parent_lookups.is_empty() {
                            let generation = (tab.selection_generation, tab.catalog_projects_generation);
                            let socket = state.socket.clone();
                            parent_lookups.spawn(async move {
                                (id, relation, generation, relation.available(&socket).await)
                            });
                        } else {
                            browser.send(BrowserMessage::text(rpc_error(Some(&id), -32000, "A parent lookup is in progress."))).await?;
                        }
                    }
                    Ok(Some(BrowserRequest::RecentSides(id, scope, home))) => {
                        if recent_side_lookup.is_none() {
                            let socket = state.socket.clone();
                            let (parents, active) = match &scope {
                                side_recent::Scope::Parents(parents) => (parents.clone(), None),
                                side_recent::Scope::Active(child) => {
                                    let now = tokio::time::Instant::now();
                                    let watched = recent_side_owners.iter().filter_map(|(id, until)| (*until > now).then_some(*id)).collect();
                                    (watched, Some(*child))
                                }
                            };
                            let local = temporary.as_ref().filter(|side| parents.contains(&side.parent)).map(side::Temporary::recent_chat);
                            recent_side_lookup = Some(side_recent::Lookup { id, scope, changed: HashSet::new(), result: Box::pin(async move {
                                side_recent::list(&socket, &home, parents, active, local).await
                            }) });
                        } else {
                            browser.send(BrowserMessage::text(rpc_error(Some(&id), -32000, "A recent side chat lookup is in progress."))).await?;
                        }
                    }
                    Ok(Some(BrowserRequest::SavedOpening(id, thread, preview, resume))) => {
                        next_saved_opening = Some((id, thread, preview, resume));
                    }
                    Ok(Some(BrowserRequest::LinkedSide(id, parent, child, home, for_open, preview))) => {
                        if side_lookups.is_empty() {
                            let socket = state.socket.clone();
                            side_lookups.spawn(async move {
                                (id, account_generation, side::linked_side(&socket, &home, parent, child, for_open, preview).await)
                            });
                        } else {
                            browser.send(BrowserMessage::text(rpc_error(Some(&id), -32000, "A side chat lookup is in progress."))).await?;
                        }
                    }
                    Ok(Some(BrowserRequest::OccurrenceSearch(id, scope, search))) => {
                        let lookup = catalog_membership::SearchLookup::new(id, account_generation, tab.selection_generation, scope, state.socket.clone(), search);
                        if let Some(previous) = occurrence_search.replace(lookup) {
                            let message = format!("A newer {} search replaced this one.", previous.scope.name());
                            browser.send(BrowserMessage::text(rpc_error(Some(&previous.id), -32000, &message))).await?;
                        }
                    }
                    Ok(Some(BrowserRequest::CatalogWorktree(message))) => {
                        daemon.send(DaemonMessage::text(message)).await?;
                    }
                    Ok(Some(BrowserRequest::CatalogMembership(id, ids))) => {
                        if !catalog_lookups.is_empty() {
                            browser.send(BrowserMessage::text(json!({"id":id,"error":{"code":-32000,"message":"Session lookup is already running."}}).to_string())).await?;
                        } else {
                            let service = Arc::clone(&state);
                            catalog_lookups.spawn(async move {
                                (id, account_generation, catalog_membership::outside_catalog(&service.socket, ids).await)
                            });
                        }
                    }
                    Ok(Some(BrowserRequest::ModelStart(mut req, home))) => {
                        let socket = state.socket.clone();
                        let slots = Arc::clone(&launch_slots);
                        model_starts.push_back(async move {
                            if let Some(params) = req.params.as_mut()
                                && let Some(cwd) = params["cwd"].as_str()
                                && let Some(choice) = model_launch::for_start(&socket, Some(&home), cwd, &slots).await
                            {
                                choice.apply(params);
                            }
                            (account_generation, req)
                        });
                    }
                    Ok(Some(BrowserRequest::ProjectStart(req))) => {
                        if tab.account_lookup == catalog_membership::AccountLookup::Unavailable {
                            browser.send(BrowserMessage::text(rpc_error(Some(&req.id), -32601, "This daemon cannot verify session projects."))).await?;
                        } else if project_start.is_some() {
                            browser.send(BrowserMessage::text(rpc_error(Some(&req.id), -32000, "Another project session is being verified."))).await?;
                        } else {
                            project_start = Some(catalog_projects::Start::new(req, state.socket.clone(), tab.selection_generation, tab.model_launch_home().map(Path::to_path_buf), Arc::clone(&launch_slots)));
                        }
                    }
                    Ok(Some(BrowserRequest::ProjectNames(id, ids))) => {
                        if tab.account_lookup == catalog_membership::AccountLookup::Unavailable {
                            browser.send(BrowserMessage::text(json!({"id":id,"result":{"names":{}}}).to_string())).await?;
                        } else if project_lookup.is_none() {
                            project_lookup = Some(catalog_projects::Lookup::new(id, state.socket.clone(), ids));
                        } else {
                            browser.send(BrowserMessage::text(rpc_error(Some(&id), -32000, "A project name lookup is in progress."))).await?;
                        }
                    }
                    Ok(Some(BrowserRequest::Goal(id, change))) => {
                        let guard = state.goal_locks.for_thread(change.thread).try_lock_owned();
                        if let Ok(guard) = guard && goal_checks.is_empty() && goal_change.is_none() {
                            let socket = state.socket.clone();
                            let scope = (tab.selection_generation, account_generation);
                            let owner = change.thread.to_string();
                            goal_checks.spawn(async move {
                                (id, owner, scope, change.prepare(&socket).await, guard)
                            });
                        } else {
                            browser.send(BrowserMessage::text(rpc_error(Some(&id), -32000, "A goal change is already in progress."))).await?;
                        }
                    }
                    Ok(Some(BrowserRequest::QueueRead(id, scope, read))) => {
                        if let Some(temp) = temporary.as_ref().filter(|temp| temp.id == read.thread_id) {
                            let reply = queue_preview::Read::reply(&id, temp.read_queue_input(&read));
                            browser.send(BrowserMessage::text(reply)).await?;
                        } else if queue_reads.len() < 4 {
                            let socket = state.socket.clone();
                            let parent = tab.thread.as_ref().and_then(|thread| thread.attached_to.clone());
                            let attached = tab.interactive_attachment && tab.account_attached;
                            queue_reads.spawn(async move {
                                let result = tokio::time::timeout(Duration::from_secs(15),
                                    read.execute(&socket, parent.as_deref(), &scope.cwd, attached)).await;
                                (id, scope, result.map_err(anyhow::Error::from).and_then(|r| r))
                            });
                        } else {
                            browser.send(BrowserMessage::text(rpc_error(Some(&id), -32000, "Queue reads are busy. Try again."))).await?;
                        }
                    }
                    Ok(Some(BrowserRequest::QueueEdit(id, edit))) => {
                        if let Some(side) = temporary.as_mut().filter(|side| side.id == edit.thread) {
                            side.edit_queued(edit, &id, &mut browser).await?;
                            continue;
                        }
                        let guard = state.queue_edit_locks.for_thread(edit.thread).try_lock_owned();
                        if let Ok(guard) = guard && queue_checks.is_empty() && queue_write.is_none() {
                            let socket = state.socket.clone();
                            let scope = (tab.selection_generation, account_generation, tab.checkpoint_activity, tab.queue_turn_activity);
                            queue_checks.spawn(async move {
                                let prepared = edit.prepare(&socket).await;
                                (id, edit, scope, prepared, guard)
                            });
                        } else {
                            browser.send(BrowserMessage::text(auto_answer_control::error(&id, "A queued message is already being edited."))).await?;
                        }
                    }
                    Ok(Some(BrowserRequest::Directory(id,op,home))) => {
                        if directory_checks.len() + directory_results.len() >= 4 {
                            browser.send(BrowserMessage::text(rpc_error(Some(&id),-32000,"Directory operations are busy. Check the current request again."))).await?;
                        } else {
                            let scope=(tab.selection_generation,account_generation,tab.checkpoint_activity);
                            directory_reads.retain(|_,sender: &mut tokio::sync::oneshot::Sender<anyhow::Result<codex_app_server_protocol::ThreadDirectoryPreview>>| !sender.is_closed());
                            let original=if let Some(path)=op.directory(){
                                let internal=format!("{}{}",session_directory::INTERNAL_ID_PREFIX,uuid::Uuid::new_v4());
                                let (tx,rx)=tokio::sync::oneshot::channel();
                                directory_reads.insert(internal.clone(),tx);
                                daemon.send(DaemonMessage::text(json!({"id":internal,"method":"thread/directory/continue","params":{"threadId":op.thread(),"directory":path,"action":"preview"}}).to_string())).await?;
                                Some(rx)
                            }else{None};
                            let socket=state.socket.clone();
                            directory_checks.spawn(async move {
                                let prepare=async {
                                    let view=match original {
                                        Some(rx)=>Some(rx.await.context("The selected session disconnected.")??),
                                        None=>None,
                                    };
                                    session_directory::check(socket,home,op,view).await
                                };
                                let result=tokio::time::timeout(std::time::Duration::from_secs(30),prepare).await.map_err(anyhow::Error::from).and_then(|r|r);
                                (id,scope,result)
                            });
                        }
                    }
                    Ok(Some(BrowserRequest::Revert(id, request))) => {
                        let guard = state.revert_locks.for_thread(request.thread).try_lock_owned();
                        if let Ok(guard) = guard && revert_checks.is_empty() && reverting.is_none() {
                            let socket = state.socket.clone();
                            let scope = (tab.selection_generation, account_generation);
                            let activity = tab.checkpoint_activity;
                            revert_checks.spawn(async move {
                                let peer = request.check(&socket).await;
                                (id, request, scope, activity, peer, guard)
                            });
                        } else {
                            browser.send(BrowserMessage::text(session_revert::error(&id, "A checkpoint restore is already in progress."))).await?;
                        }
                    }
                    Ok(Some(BrowserRequest::CatalogMark(mark))) => {
                        if catalog_marks.len() >= 4 {
                            browser.send(BrowserMessage::text(json!({"id":mark.id,"error":{"code":-32000,"message":"Read-state updates are busy. Try again."}}).to_string())).await?;
                        } else {
                            let service = Arc::clone(&state);
                            catalog_marks.spawn(async move {
                                let receipt = mark.current(&service.socket).await;
                                (mark, account_generation, receipt)
                            });
                        }
                    }
                    Ok(Some(BrowserRequest::Forward(message))) => {
                        if let Some(temp)=temporary.as_mut() && temp.outgoing(&message,&mut tab,&mut browser).await? {continue}
                        daemon.send(DaemonMessage::text(message)).await?;
                    }
                    Ok(None) => (),
                    Err(error) => browser.send(BrowserMessage::text(error)).await?,
                }
            },
            update = async { file_preview.as_mut().expect("active file preview").next().await }, if file_preview.is_some() => {
                if let Some(message) = update {
                    browser.send(BrowserMessage::text(message)).await?;
                } else {
                    file_preview = None;
                }
            }
            Some(done) = auto_answer_jobs.join_next(), if !auto_answer_jobs.is_empty() => {
                let (id, generation, prepared) = match done {
                    Ok(value) => value,
                    Err(error) if error.is_cancelled() => continue,
                    Err(error) => return Err(error.into()),
                };
                if !auto_answer_pending.as_ref().is_some_and(|(request, scope)| *request == id && *scope == generation) { continue; }
                auto_answer_pending = None;
                let result = match prepared {
                    Ok(change) if generation == (tab.selection_generation, account_generation) && auto_answer_control::writable(&tab, change.thread) => {
                        change.apply(Arc::clone(&state), tasks).await
                    }
                    Ok(_) => Err(anyhow::anyhow!("The selected session changed. Reopen the session and try again.")),
                    Err(error) => Err(error),
                };
                let reply = match result {
                    Ok(mut view) => {
                        auto_answer_owner = Some(view.owner.clone());
                        view.sync(&auto_answer_runs.borrow());
                        let result = view.value();
                        auto_answer_view = Some(view);
                        json!({"id":id,"result":result}).to_string()
                    }
                    Err(err) => auto_answer_control::error(&id, &err.to_string()),
                };
                browser.send(BrowserMessage::text(reply)).await?;
            }
            Ok(()) = auto_answer_runs.changed() => {
                let note = {
                    let runs = auto_answer_runs.borrow_and_update();
                    auto_answer_view.as_mut().and_then(|view| {
                        (auto_answer_control::writable(&tab, view.thread) && view.sync(&runs)).then(|| view.value())
                    })
                };
                if let Some(params) = note {
                    browser.send(BrowserMessage::text(json!({"method":"web/autoAnswer/changed","params":params}).to_string())).await?;
                }
            }
            Ok(()) = preferences.changed() => {
                let latest = preferences.borrow_and_update().clone();
                if let Some(prefs) = latest {
                    browser.send(BrowserMessage::text(json!({"method":"web/preferences/changed","params":prefs.for_browser()}).to_string())).await?;
                }
            }
            Some(done) = answer_jobs.join_next(), if !answer_jobs.is_empty() => {
                let (request, generation, result, mut reservation) = done?;
                let error = if generation != (tab.selection_generation, account_generation) || !request.selected(&tab) {
                    Some("The selected session changed before sending the answer.")
                } else {
                    match result {
                        Ok(async_replies::Check::Open) => None,
                        Ok(async_replies::Check::Answered) => {
                            browser.send(BrowserMessage::text(answer_conflict(&request.id, async_replies::Phase::Accepted))).await?;
                            continue;
                        }
                        Ok(async_replies::Check::Missing) => Some("The question is no longer available in this session."),
                        Err(_) => Some("Could not verify the question in saved history. Reopen the session and try again."),
                    }
                };
                if let Some(message) = error {
                    browser.send(BrowserMessage::text(json!({"id":request.id,"error":{"code":-32602,"message":message}}).to_string())).await?;
                    continue;
                }
                // Once a send starts, losing the connection cannot prove that delivery failed.
                let claim = reservation.claim.take().expect("reserved answer");
                state.answers.phase(&claim, async_replies::Phase::Sent);
                outgoing_answers.insert(request.id, claim);
                if let Some(temp) = temporary.as_mut() && temp.outgoing(&request.message, &mut tab, &mut browser).await? {
                    continue;
                }
                daemon.send(DaemonMessage::text(request.message)).await?;
            }
            Some(done) = durable_answers.join_next(), if !durable_answers.is_empty() => {
                if let Ok(Ok(confirmed)) = done { state.answers.release(&confirmed); }
            }
            Ok(()) = statusline_changes.changed() => {
                browser.send(BrowserMessage::text(json!({"method":"web/statusLine/changed","params":{}}).to_string())).await?;
            }
            Some(done)=statusline_jobs.join_next(), if !statusline_jobs.is_empty() => {
                let (id,owner,generation,result)=done?;
                if matches!(&result,Ok((_,true))) {state.statusline_changes.send_replace(());}
                let reply=if generation!=(tab.selection_generation,account_generation) || !tab.owns_readable_thread(&owner){
                    rpc_error(Some(&id),-32602,"The selected session changed.")
                } else {match result{
                    Ok((value,_))=>json!({"id":id,"result":value}).to_string(),
                    Err(error)=>rpc_error(Some(&id),-32000,&error.to_string()),
                }};
                browser.send(BrowserMessage::text(reply)).await?;
            }
            Some(done) = default_checks.join_next(), if !default_checks.is_empty() => {
                let (id, thread, scope, result) = done?;
                let selected = tab.model_settings_thread(&thread).is_some_and(|owner| {
                    result.as_ref().ok().and_then(|checked| checked.as_ref().ok()).is_none_or(|step| step.belongs_to(owner))
                });
                let reply = if scope != (tab.selection_generation, account_generation, tab.checkpoint_activity) || !selected {
                    rpc_error(Some(&id), -32602, "The selected session or account changed.")
                } else {
                    match result {
                        Ok(Ok(model_defaults::Step::Preview(ticket, grant))) => {
                            let value = ticket.as_ref().map(|ticket| ticket.response(grant));
                            if grant { tab.default_ticket = ticket; }
                            json!({"id":id,"result":value}).to_string()
                        }
                        Ok(Ok(model_defaults::Step::Write(write))) => {
                            default_writes.spawn(async move { (id, write.commit().await) });
                            continue;
                        }
                        _ => rpc_error(Some(&id), -32000, "Could not verify the saved model preferences. Check the current settings.")
                    }
                };
                browser.send(BrowserMessage::text(reply)).await?;
            }
            Some(done) = default_writes.join_next(), if !default_writes.is_empty() => {
                let (id, result) = done?;
                let reply = match result {
                    Ok(status) => json!({"id":id,"result":status}).to_string(),
                    Err(error) => rpc_error(Some(&id), -32000, model_defaults::write_error(&error)),
                };
                browser.send(BrowserMessage::text(reply)).await?;
            }
            Some(done) = model_reads.join_next(), if !model_reads.is_empty() => {
                let (id, thread, generation, account, result, unavailable, trial, restore_activity) = done?;
                pending_trials -= usize::from(trial);
                let message = if generation != tab.selection_generation
                    || account != account_generation
                    || restore_activity.is_some_and(|before| before != tab.checkpoint_activity)
                    || tab.model_settings_thread(&thread).is_none()
                {
                    rpc_error(Some(&id), -32602, "The selected session changed.")
                } else if let Ok(Ok(value)) = result {
                    json!({"id":id,"result":value}).to_string()
                } else {
                    rpc_error(Some(&id), -32000, unavailable)
                };
                browser.send(BrowserMessage::text(message)).await?;
            }
            Some(reply) = permission_jobs.join_next(), if !permission_jobs.is_empty() => {
                match reply?.route(&tab) {
                    PermissionRoute::Browser(message)=>browser.send(BrowserMessage::text(message.to_string())).await?,
                    PermissionRoute::Daemon(request)=>daemon.send(DaemonMessage::text(request)).await?,
                }
            }
            Some(done) = parent_lookups.join_next(), if !parent_lookups.is_empty() => {
                let (id, relation, generation, result) = done?;
                let message = match result {
                    Ok(available) if generation == (tab.selection_generation, tab.catalog_projects_generation) && relation.matches(&tab) => {
                        tab.confirmed_agent_parent = available.then_some(relation);
                        json!({"id":id,"result":{"available":available}}).to_string()
                    }
                    _ => rpc_error(Some(&id), -32000, "Could not verify the parent session. Try again."),
                };
                browser.send(BrowserMessage::text(message)).await?;
            }
            result = async { recent_side_lookup.as_mut().expect("pending recent side lookup").result.as_mut().await }, if recent_side_lookup.is_some() => {
                let lookup = recent_side_lookup.take().expect("pending recent side lookup");
                let now = tokio::time::Instant::now();
                recent_side_owners.retain(|parent, until| *until > now && !lookup.scope.requests(parent));
                match result {
                    Ok(page) => {
                        let until = now + side_recent::WATCH_TTL;
                        let mut result = json!({"chats":page.chats});
                        if !page.idle_chats.is_empty() {
                            result["idleChats"] = json!(page.idle_chats);
                        }
                        if matches!(lookup.scope, side_recent::Scope::Active(_)) {
                            result["threadIds"] = json!(page.owners);
                        }
                        browser.send(BrowserMessage::text(json!({"id":lookup.id,"result":result}).to_string())).await?;
                        for parent in page.owners {
                            recent_side_owners.insert(parent, until);
                            if lookup.changed.contains(&parent) {
                                browser.send(BrowserMessage::text(side_recent::changed(parent))).await?;
                            }
                        }
                    }
                    Err(_) => browser.send(BrowserMessage::text(rpc_error(Some(&lookup.id), -32000, "Could not check recent side chats."))).await?,
                }
            }
            Some(done) = saved_openings.join_next(), if !saved_openings.is_empty() => {
                let (id, thread, resume, selection, account, result) = done?;
                let Some(opening) = result.ok().filter(|_| account == account_generation
                    && (resume.is_none() || selection == tab.selection_generation)) else {
                    browser.send(BrowserMessage::text(rpc_error(Some(&id), -32000, "Could not verify this saved session for the current account."))).await?;
                    continue;
                };
                browser.send(BrowserMessage::text(json!({"id":id,"result":opening}).to_string())).await?;
                if let Some(resume_id) = resume {
                    let mut request = side::resume_request(resume_id, thread, true);
                    match tab.prepare_request(&mut request) {
                        Ok(()) => daemon.send(DaemonMessage::text(serde_json::to_string(&request)?)).await?,
                        Err(message) => browser.send(BrowserMessage::text(rpc_error(Some(&request.id), -32602, message))).await?,
                    }
                }
            }
            Some(done) = side_lookups.join_next(), if !side_lookups.is_empty() => {
                let (id, account, result) = done?;
                let message = match result {
                    Ok(side) if account == account_generation => json!({"id":id,"result":{"side":side}}).to_string(),
                    _ => rpc_error(Some(&id), -32000, "Could not verify the side chat. Try again."),
                };
                browser.send(BrowserMessage::text(message)).await?;
            }
            result = async { occurrence_search.as_mut().expect("pending occurrence search").result.as_mut().await }, if occurrence_search.is_some() => {
                let lookup = occurrence_search.take().expect("completed occurrence search");
                let id = lookup.id;
                let reply = match result {
                    _ if lookup.account != account_generation => rpc_error(Some(&id), -32000, &format!("The active account changed. Reopen the {}.", lookup.scope.name())),
                    _ if lookup.scope == catalog_membership::SearchScope::Catalog && lookup.selection != tab.selection_generation =>
                        rpc_error(Some(&id), -32000, "The selected session changed."),
                    Ok(page) => json!({"id":id,"result":page}).to_string(),
                    Err(error) => match error.downcast_ref::<catalog_membership::SearchUnavailable>() {
                        Some(unavailable) => json!({"id":id,"error":{"code":-32602,"message":unavailable.to_string(),"data":{"reason":unavailable.reason()}}}).to_string(),
                        None => rpc_error(Some(&id), -32000, &format!("{error:#}")),
                    },
                };
                browser.send(BrowserMessage::text(reply)).await?;
            }
            Some(done) = catalog_lookups.join_next(), if !catalog_lookups.is_empty() => {
                let (id, account, result) = done?;
                let excluded = if account == account_generation { result.unwrap_or_default() } else { Vec::new() };
                browser.send(BrowserMessage::text(json!({"id":id,"result":{"excludedThreadIds":excluded}}).to_string())).await?;
            }
            Some((account, req)) = model_starts.next(), if !model_starts.is_empty() => {
                if account != account_generation {
                    browser.send(BrowserMessage::text(rpc_error(Some(&req.id), -32000, "The active account changed before starting the session."))).await?;
                } else {
                    daemon.send(DaemonMessage::text(serde_json::to_string(&req)?)).await?;
                }
            }
            (allowed, choice) = async { project_start.as_mut().expect("guarded project start").allowed.as_mut().await }, if project_start.is_some() => {
                let start = project_start.take().expect("completed project start");
                let mut req = start.request;
                if let (Some(choice), Some(params)) = (choice, req.params.as_mut()) {
                    choice.apply(params);
                }
                let error = if tab.selection_generation != start.selection {
                    Some("The selected session changed. Retry creating the session.")
                } else if !allowed {
                    Some("Could not verify access to this session project. Retry when it is available.")
                } else {
                    tab.prepare_request(&mut req).err()
                };
                if let Some(error) = error {
                    browser.send(BrowserMessage::text(rpc_error(Some(&req.id), -32000, error))).await?;
                } else {
                    daemon.send(DaemonMessage::text(serde_json::to_string(&req)?)).await?;
                }
            }
            result = async { project_lookup.as_mut().expect("guarded project lookup").result.as_mut().await }, if project_lookup.is_some() => {
                let lookup = project_lookup.take().expect("completed project lookup");
                browser.send(BrowserMessage::text(json!({"id":lookup.id,"result":result}).to_string())).await?;
            }
            Some(done) = catalog_views.join_next(), if !catalog_views.is_empty() => {
                let (id, account, write, result) = match done {
                    Ok(value) => value,
                    Err(error) if error.is_cancelled() => continue,
                    Err(error) => return Err(error.into()),
                };
                if write.cancelled() { continue; }
                let reply = if account != account_generation {
                    // A reserved write must acknowledge its outcome without exposing the old views.
                    match result {
                        Ok(_) => json!({"id":id,"result":{}}).to_string(),
                        Err(_) => rpc_error(Some(&id), -32000, "Could not save the previous account's views."),
                    }
                } else {
                    view_request = None;
                    match result {
                        Ok(value) => json!({"id":id,"result":value}).to_string(),
                        Err(error) => rpc_error(Some(&id), -32000, &error.to_string()),
                    }
                };
                browser.send(BrowserMessage::text(reply)).await?;
            }
            Some(done) = goal_checks.join_next(), if !goal_checks.is_empty() => {
                let (id, owner, scope, prepared, guard) = done?;
                match prepared {
                    Ok(operation) if scope == (tab.selection_generation, account_generation) && goal_actions::writable(&tab, &owner) => {
                        goal_change = Some(tasks.spawn(async move {
                            let _guard = guard;
                            (id, owner, scope, operation.apply().await)
                        }));
                    }
                    Ok(_) => browser.send(BrowserMessage::text(rpc_error(Some(&id), -32000, goal_actions::SELECT))).await?,
                    Err(error) => browser.send(BrowserMessage::text(rpc_error(Some(&id), -32000, &error.to_string()))).await?,
                }
            }
            done = async { goal_change.as_mut().expect("pending goal change").await }, if goal_change.is_some() => {
                goal_change = None;
                let (id, owner, scope, result) = done?;
                let message = if scope == (tab.selection_generation, account_generation) && goal_actions::writable(&tab, &owner) {
                    match result {
                        Ok(value) => json!({"id":id,"result":value}).to_string(),
                        Err(error) => rpc_error(Some(&id), -32000, &error.to_string()),
                    }
                } else {
                    rpc_error(Some(&id), -32000, goal_actions::SELECT)
                };
                browser.send(BrowserMessage::text(message)).await?;
            }
            Some(done) = queue_checks.join_next(), if !queue_checks.is_empty() => {
                let (id, edit, scope, prepared, guard) = done?;
                match prepared {
                    Ok((peer, params, guarded)) if scope.0 == tab.selection_generation && scope.1 == account_generation
                        && scope.3 == tab.queue_turn_activity && edit.selected(&tab)
                        && (scope.2 == tab.checkpoint_activity || guarded) => {
                        queue_write = Some(tasks.spawn(async move {
                            let _guard = guard;
                            queue_edit::save(peer, params, &id).await
                        }));
                    }
                    Ok(_) => browser.send(BrowserMessage::text(auto_answer_control::error(&id, queue_edit::CHANGED))).await?,
                    Err(error) => browser.send(BrowserMessage::text(auto_answer_control::error(&id, &error.to_string()))).await?,
                }
            }
            done = async { queue_write.as_mut().expect("pending queue edit").await }, if queue_write.is_some() => {
                queue_write = None;
                browser.send(BrowserMessage::text(done?)).await?;
            }
            Some(result) = queue_reads.join_next() => {
                let (id, scope, result) = result?;
                let reply = if scope.matches_readable(&tab) && tab.owns_readable_thread(&scope.thread_id) {
                    queue_preview::Read::reply(&id, result)
                } else {
                    rpc_error(Some(&id), -32602, queue_preview::OWNER)
                };
                browser.send(BrowserMessage::text(reply)).await?;
            }
            Some(done)=directory_checks.join_next(), if !directory_checks.is_empty() => {
                let (id,scope,review)=done?;
                match review {
                    Ok(checked) if scope==(tab.selection_generation,account_generation,tab.checkpoint_activity) && checked.selected(&tab)=>{
                        let source=checked.source();let task=tasks.spawn(checked.run());
                        directory_results.spawn(async move{(id,source,scope,task.await)});
                    }
                    Ok(_)=>browser.send(BrowserMessage::text(rpc_error(Some(&id),-32602,"The selected session changed. Review its directory again."))).await?,
                    Err(e)=>browser.send(BrowserMessage::text(session_directory::error(&id,e))).await?,
                }
            }
            Some(done)=directory_results.join_next(), if !directory_results.is_empty() => {
                let (id,source,scope,result)=done?;
                let response=if scope.0!=tab.selection_generation || scope.1!=account_generation || tab.permission_thread(&source.to_string()).is_none() {
                    rpc_error(Some(&id),-32602,"The selected session changed. Check the original session for the result.")
                }else{match result?{Ok(v)=>json!({"id":id,"result":v}).to_string(),Err(e)=>session_directory::error(&id,e)}};
                browser.send(BrowserMessage::text(response)).await?;
            }
            Some(done) = revert_checks.join_next(), if !revert_checks.is_empty() => {
                let (id, request, scope, activity, peer, guard) = done?;
                match peer {
                    Ok(_) if tab.checkpoint_activity != activity => browser.send(BrowserMessage::text(session_revert::error(&id, session_revert::CHANGED))).await?,
                    Ok(peer) if scope == (tab.selection_generation, account_generation) && request.selected(&tab) => {
                        // A browser disconnect cannot cancel a native history change already dispatched.
                        reverting = Some(tasks.spawn(async move {
                            let _guard = guard;
                            request.apply(peer, &id).await
                        }));
                    }
                    Ok(_) => browser.send(BrowserMessage::text(session_revert::error(&id, "The selected session changed. Reopen checkpoints to continue."))).await?,
                    Err(e) => browser.send(BrowserMessage::text(session_revert::error(&id, &e.to_string()))).await?,
                }
            }
            done = async { reverting.as_mut().expect("pending revert").await }, if reverting.is_some() => {
                reverting = None;
                browser.send(BrowserMessage::text(done?)).await?;
            }
            Some(done) = catalog_marks.join_next(), if !catalog_marks.is_empty() => {
                let (mark, account, receipt) = done?;
                let receipt = receipt.and_then(|receipt| {
                    anyhow::ensure!(account == account_generation, "The account changed. Reopen the session menu.");
                    Ok(receipt)
                });
                match mark.update(receipt) {
                    Ok(message) => daemon.send(DaemonMessage::text(message)).await?,
                    Err(reply) => browser.send(BrowserMessage::text(reply)).await?,
                }
            }
            Some(reply) = tmux_jobs.join_next(), if !tmux_jobs.is_empty() => {
                browser.send(BrowserMessage::text(reply?)).await?;
            }
            Some(done) = process_reads.join_next(), if !process_reads.is_empty() => {
                let (id, account, result) = done?;
                let message = if account != account_generation {
                    rpc_error(Some(&id), -32000, "The account changed during the process read.")
                } else if let Ok(snapshot) = result {
                    json!({"id":id,"result":snapshot}).to_string()
                } else {
                    rpc_error(Some(&id), -32000, "Process readings unavailable.")
                };
                browser.send(BrowserMessage::text(message)).await?;
            }
            Some(reply) = worktree_jobs.join_next(), if !worktree_jobs.is_empty() => {
                let (id, scope, account, current, result) = reply?;
                let reply = if account != account_generation || !scope.matches_readable(&tab)
                    || current && !tab.owns_readable_thread(&scope.thread_id) {
                    json!({"id":id,"error":{"code":-32602,"message":"The selected session changed during Git review."}})
                } else {
                    match result {
                        Ok(value) => json!({"id":id,"result":value}),
                        Err(error) => json!({"id":id,"error":{"code":-32000,"message":error.to_string()}}),
                    }
                };
                browser.send(BrowserMessage::text(reply.to_string())).await?;
            }
            change = side_changes.recv() => {
                let selected = tab.side_parent().and_then(|id| ThreadId::from_string(id).ok());
                let parent = match change {
                    Ok(parent) if selected == Some(parent) || recent_side_owners.get(&parent).is_some_and(|until| *until > tokio::time::Instant::now()) => parent,
                    Ok(parent) => {
                        if let Some(lookup) = recent_side_lookup.as_mut() && lookup.scope.requests(&parent) {
                            lookup.changed.insert(parent);
                        }
                        continue;
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                        let Some(parent) = selected else { continue };
                        parent
                    }
                };
                browser.send(BrowserMessage::text(side_recent::changed(parent))).await?;
            }
            Some(done) = side_reads.join_next(), if !side_reads.is_empty() => {
                let (id, kind, scope, local_id, result) = match done {
                    Ok(value) => value,
                    Err(error) if error.is_cancelled() => continue,
                    Err(error) => return Err(error.into()),
                };
                if side_read_scope != Some(scope) || side_read_ids.get(&kind) != Some(&id) { continue; }
                side_read_ids.remove(&kind);
                let (selection, account, parent) = scope;
                let message = if selection != tab.selection_generation || account != account_generation || tab.side_read_parent() != Some(parent.to_string().as_str()) {
                    rpc_error(Some(&id), -32000, "The selected session changed.")
                } else if local_id != temporary.as_ref().filter(|side| tab.interactive_attachment && side.parent == parent).map(|side| side.id) {
                    rpc_error(Some(&id), -32000, "The temporary side conversation changed.")
                } else {
                    match result {
                        Ok(side::ResultView::Reply(value)) => json!({"id":id,"result":value}).to_string(),
                        Err(error) => rpc_error(Some(&id), -32000, &format!("{error:#}")),
                        Ok(side::ResultView::Temporary(_)) => rpc_error(Some(&id), -32603, "Unexpected side conversation response."),
                    }
                };
                browser.send(BrowserMessage::text(message)).await?;
            }
            reply=async { side_mutation.as_mut().expect("guarded side mutation").await }, if side_mutation.is_some()=>{
                side_mutation=None;
                let (id,selected,generation,account,archive,resume,result)=reply?;
                // A selected child's archive/close notification can precede its acknowledgement.
                let result = if account != account_generation || (!archive && (tab.selection_generation!=generation || tab.thread.as_ref().map(|t|&t.id)!=selected.as_ref())){
                    Err(anyhow::anyhow!("The selected session changed before opening the side conversation."))
                }else{result};
                if let Some(resume) = resume {
                    let error = match &result {
                        Ok(side::ResultView::Reply(value)) if *value == side::opened(resume.child(),false) => None,
                        Ok(_) => Some("This side conversation is no longer available.".to_owned()),
                        Err(error) => Some(format!("{error:#}")),
                    };
                    if let Some(message) = error {
                        browser.send(BrowserMessage::text(rpc_error(Some(&id), -32000, &message))).await?;
                        continue;
                    }
                    let mut request = resume.request(id.clone());
                    if let Err(message) = tab.prepare_request(&mut request) {
                        browser.send(BrowserMessage::text(rpc_error(Some(&id), -32602, message))).await?;
                        continue;
                    }
                    // Only a verified side may use the normal read-only fallback if native resume fails.
                    browser.send(BrowserMessage::text(json!({
                        "method":"web/sideConversation/attaching",
                        "params":{"requestId":id,"threadId":resume.parent(),"sideThreadId":resume.child()}
                    }).to_string())).await?;
                    daemon.send(DaemonMessage::text(serde_json::to_string(&request)?)).await?;
                    continue;
                }
                let reply=match result {
                    Ok(side::ResultView::Reply(value))=>json!({"id":id,"result":value}),
                    Ok(side::ResultView::Temporary(temp))=>{
                        let value=side::opened(temp.id,true);
                        if let Some(previous)=temporary.replace(temp){
                            tab.temporary_owner = None;
                            state.answers.forget_thread(previous.id);
                            previous.forget_queue(&mut browser).await?;
                            for wire_id in &previous.requests {
                                if let Some(id) = tab.interrupted_read_id(wire_id) {
                                    browser.send(BrowserMessage::text(rpc_error(Some(&id),-32602,"The selected session changed."))).await?;
                                }
                            }
                        }
                        json!({"id":id,"result":value})
                    }
                    Err(error)=>json!({"id":id,"error":{"code":-32000,"message":format!("{error:#}")}}),
                };
                browser.send(BrowserMessage::text(reply.to_string())).await?;
            }
            frame=async{temporary.as_mut().expect("guarded temporary side").socket.next().await},if temporary.is_some()=>{
                match frame {
                    Some(Ok(DaemonMessage::Text(text))) => {
                        if !outgoing_answers.is_empty() { state.answers.settled(&mut outgoing_answers, &text); }
                        temporary.as_mut().expect("active temporary side").incoming(&text, &mut tab, &mut browser).await?;
                    }
                    Some(Ok(DaemonMessage::Pong(_) | DaemonMessage::Ping(_)))=>(),
                    _=>{
                        let temp=temporary.take().expect("active temporary side");
                        temp.disconnected(&state, &mut tab, &mut browser).await?;
                    }
                }
            }
            Some(snapshot) = snapshots.join_next(), if !snapshots.is_empty() => {
                browser.send(BrowserMessage::text(snapshot?)).await?;
                if let Some(next) = next_snapshot.take() {
                    snapshots.spawn_blocking(move || next.response());
                }
            }
            message = daemon.next() => match message.transpose()? {
                Some(DaemonMessage::Text(text)) => {
                    let envelope = serde_json::from_str::<DaemonEnvelope<'_>>(&text).ok();
                    if ballot.is_some() || approved.is_some() || reconnect_request.is_some() {
                        if envelope.as_ref().is_some_and(|frame| unrelated_restart_notification(&text, frame, &tab)) { continue; }
                        let harmless = envelope.as_ref().is_some_and(|envelope| {
                            if envelope.method.is_none() && envelope.id.is_some() {
                                return reconnect_request.take_if(|id| Some(&*id) == envelope.id.as_ref()).is_some()
                                    || envelope.id.as_ref().is_some_and(|id| tab.catalog_refreshes.contains(id))
                                    || matches!(envelope.id.as_ref(), Some(RequestId::String(id)) if id.starts_with(current_worktree::CATALOG_PREFIX));
                            }
                            envelope.id.is_none() && matches!(envelope.method, Some("item/agentMessage/delta" | "item/reasoning/textDelta" | "item/reasoning/summaryTextDelta" | "item/plan/delta" | "item/commandExecution/outputDelta"))
                        });
                        if !harmless && let Some(round) = ballot.take().map(|(round, _)| round).or(approved.take()) {
                            retry_round = Some(round);
                        }
                    }
                    if envelope.as_ref().is_none_or(|frame| matches!(&frame.id,
                        Some(RequestId::String(id)) if id.starts_with(session_directory::INTERNAL_ID_PREFIX)))
                        && let Ok(reply)=serde_json::from_str::<serde_json::Value>(&text)
                        && session_directory::accept_internal(&reply,&mut directory_reads) {continue;}
                    let mut cancelled_view = None;
                    if !outgoing_answers.is_empty() { state.answers.settled(&mut outgoing_answers, &text); }
                    if state.answers.has_claims()
                        && let Some((thread, turn, item, keys)) = async_replies::recorded_item(&text)
                        && let Some(claim) = state.answers.recorded_claim(&keys) {
                        let service = Arc::clone(&state);
                        durable_answers.spawn(async move { async_replies::verify_recorded(&service.socket, thread, &turn, &item, claim).await });
                    }
                    if envelope.as_ref().is_none_or(|frame| matches!(frame.method,
                        Some("thread/reverted" | "thread/deleted" | "account/updated"))) {
                        if let Ok(note) = serde_json::from_str::<serde_json::Value>(&text) {
                            match note["method"].as_str() {
                                Some("account/updated") if !workspace_routing_ready(&note["params"]) => {
                                    account_generation = account_generation.wrapping_add(1);
                                    recent_side_owners.clear();
                                    if let Some(lookup) = recent_side_lookup.take() {
                                        browser.send(BrowserMessage::text(rpc_error(Some(&lookup.id), -32000, "Could not check recent side chats."))).await?;
                                    }
                                    if let Some((id, task, write)) = view_request.take()
                                        && write.cancel() {
                                        task.abort();
                                        cancelled_view = Some(id);
                                    }
                                    auto_answer_view = None;
                                    auto_answer_owner = None;
                                    state.fresh_terminals.clear();
                                    tab.account_attached = false;
                                    tab.contended_writer = None;
                                    tab.default_ticket = None;
                                    if let Some(temp) = temporary.take() {
                                        temp.disconnected(&state, &mut tab, &mut browser).await?;
                                    }
                                }
                                Some("thread/reverted" | "thread/deleted") => {
                                    if let Some(id) = note["params"]["threadId"].as_str().and_then(|s| ThreadId::from_string(s).ok()) {
                                        state.answers.forget_thread(id);
                                    }
                                }
                                _ => (),
                            }
                        }
                    }
                    if let Some(step) = tab.catalog_item_pages.advance(
                        &text, tab.daemon_release >= Some((0,178,0,true)), tab.matching_daemon_build,
                    ) {
                        match step {
                            catalog_preview::FirstItemReply::Request(request) => daemon.send(DaemonMessage::text(request.to_string())).await?,
                            catalog_preview::FirstItemReply::Response(reply) => browser.send(BrowserMessage::text(reply.to_string())).await?,
                        }
                        continue;
                    }
                    let projects_before = tab.catalog_projects_generation;
                    if let Some(response) = tab.terminal_response(&text).or_else(|| tab.goal_response(&text)) {
                        browser.send(BrowserMessage::text(response)).await?;
                    } else if let Some(message) = envelope.and_then(|frame| browser_daemon_envelope(&text, &mut tab, true, frame)) {
                        let bytes = match message {
                            Cow::Borrowed(_) => axum::body::Bytes::from(text),
                            Cow::Owned(projected) => axum::body::Bytes::from(projected),
                        };
                        browser.send(BrowserMessage::Text(bytes.try_into()?)).await?;
                        if tab.initializing.is_none() && let Some(opening) = tab.initial_opening.take()
                            && tab.supports_saved_opening_resume()
                        {
                            next_saved_opening = Some((RequestId::String("web-boot-opening".into()), opening.thread_id,
                                opening.preview, Some(RequestId::String("web-boot-resume".into()))));
                        }
                        if tab.initializing.is_none() && std::mem::take(&mut tab.requested_catalog_pages)
                            && tab.supports_catalog_boot()
                        {
                            for mut page in initial_catalog_pages() {
                                tab.prepare_boot_catalog_page(&mut page).map_err(anyhow::Error::msg)?;
                                daemon.send(DaemonMessage::text(serde_json::to_string(&page)?)).await?;
                            }
                        }
                    }
                    if projects_before != tab.catalog_projects_generation && let Some(lookup) = project_lookup.take() {
                        browser.send(BrowserMessage::text(rpc_error(Some(&lookup.id), -32000, "The session catalog changed. Retry the project name lookup."))).await?;
                    }
                    if projects_before != tab.catalog_projects_generation && let Some(start) = project_start.take() {
                        browser.send(BrowserMessage::text(rpc_error(Some(&start.request.id), -32000, "The session catalog changed. Retry creating the session."))).await?;
                    }
                    // Invalidate the browser's queued views before rejecting their pending request.
                    if let Some(id) = cancelled_view {
                        browser.send(BrowserMessage::text(rpc_error(Some(&id), -32000, catalog_views::ACCOUNT_CHANGED))).await?;
                    }
                }
                Some(DaemonMessage::Ping(_) | DaemonMessage::Pong(_)) => (),
                _ => break,
            },
        }
    }
    if let Some(temp) = temporary {
        state.answers.forget_thread(temp.id);
    }
    Ok(())
}

struct AnswerPreflight {
    service: Arc<WebState>,
    claim: Option<async_replies::Claim>,
}
impl Drop for AnswerPreflight {
    fn drop(&mut self) {
        if let Some(claim) = &self.claim {
            self.service.answers.release(claim);
        }
    }
}
fn answer_conflict(id: &RequestId, phase: async_replies::Phase) -> String {
    let (reason, message) = match phase {
        async_replies::Phase::Checking | async_replies::Phase::Sent => (
            "asyncQuestionPending",
            "Another answer is awaiting confirmation. Check the conversation before trying again.",
        ),
        async_replies::Phase::Accepted => (
            "asyncQuestionClaimed",
            "An answer to this question was already accepted. Check the conversation for the recorded choice.",
        ),
    };
    json!({"id":id,"error":{"code":-32600,"message":message,"data":{"reason":reason}}}).to_string()
}

enum ModelRead {
    ServiceTiers,
    Trial(model_trial::TrialView, Option<PathBuf>),
}

enum BrowserRequest {
    PrepareReconnect(RequestId, String, u32),
    WatchWriter(ThreadId, PathBuf),
    RestartVote(u32, RestartVote),
    RestartRetry(u32),
    WorkspaceTerminal(workspace_terminal::Open),
    ForceRestart(
        RequestId,
        codex_app_server_transport::daemon_drain::ForceRestart,
    ),
    PrepareTerminal(RequestId, ThreadId),
    QueueEdit(RequestId, queue_edit::Edit),
    QueueRead(RequestId, ThreadScope, queue_preview::Read),
    Goal(RequestId, goal_actions::Change),
    Directory(RequestId, session_directory::Operation, PathBuf),
    Revert(RequestId, session_revert::Request),
    FilePreview(RequestId, local_files::watch::Request),
    PromptAttachment(RequestId, prompt_attachment::Upload),
    AsyncAnswer(async_replies::Submission),
    AutoAnswer(RequestId, auto_answer_control::Operation),
    Side(RequestId, side::Request, PathBuf, Option<side::Resume>),
    PermissionModes(RequestId, ThreadScope, PermissionRequest),
    ModelRead(RequestId, String, ModelRead),
    ModelDefault(RequestId, String, model_defaults::Request),
    StatusLine(RequestId, statusline::Request),
    Preferences(RequestId, preferences::Operation),
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    Tmux(RequestId, tmux::Request),
    Forward(String),
    ScheduledWakes(RequestId),
    HostResources(RequestId, Option<u64>),
    Processes(RequestId, processes::Sort, String),
    Worktree(RequestId, ThreadScope, WorktreeRead),
    ThreadContext(ContextRead),
    CatalogMark(CatalogMark),
    CatalogMembership(RequestId, Vec<ThreadId>),
    CatalogWorktree(String),
    SavedOpening(RequestId, ThreadId, bool, Option<RequestId>),
    OccurrenceSearch(
        RequestId,
        catalog_membership::SearchScope,
        catalog_membership::OccurrenceSearch,
    ),
    ProjectNames(RequestId, Vec<String>),
    ProjectStart(JSONRPCRequest),
    ModelStart(JSONRPCRequest, PathBuf),
    CatalogViews(RequestId, catalog_views::Operation, PathBuf),
    LinkedSide(RequestId, ThreadId, ThreadId, PathBuf, bool, bool),
    RecentSides(RequestId, side_recent::Scope, PathBuf),
    AgentParent(RequestId, agent_parent::Relation),
}

struct CatalogMark {
    id: RequestId,
    params: ThreadReadStateUpdateParams,
}

impl CatalogMark {
    fn parse(req: &JSONRPCRequest) -> Option<Self> {
        let value = req.params.as_ref()?;
        if value.as_object()?.len() != 3 || value.get("operation")?.as_object()?.len() != 1 {
            return None;
        }
        let params: ThreadReadStateUpdateParams = serde_json::from_value(value.clone()).ok()?;
        if params.expected_revision.is_empty()
            || ThreadId::from_string(&params.thread_id).ok()?.to_string() != params.thread_id
        {
            return None;
        }
        Some(Self {
            id: req.id.clone(),
            params,
        })
    }

    async fn current(&self, socket: &Path) -> anyhow::Result<ThreadReadState> {
        let mut peer = DaemonRpc::new(socket, "codex_agents_web_read_state").await?;
        let id = &self.params.thread_id;
        let page = peer.call("thread/list", json!({"includedThreadIds":[id],"currentAccountOnly":true,
            "archived":false,"useStateDbOnly":true,"modelProviders":[],"sourceKinds":["cli","vscode","exec","appServer"],"limit":1})).await?;
        self.receipt_from_page(&page)
            .context("Read state is unavailable for this session. Refresh the list.")
    }

    fn receipt_from_page(&self, page: &serde_json::Value) -> Option<ThreadReadState> {
        let id = &self.params.thread_id;
        let [row] = page.get("data")?.as_array()?.as_slice() else {
            return None;
        };
        if row["id"].as_str()? != id
            || row["ephemeral"] != false
            || !row["attachedToThreadId"].is_null()
        {
            return None;
        }
        let receipt: ThreadReadState =
            serde_json::from_value(page.get("readStates")?.get(id)?.clone()).ok()?;
        (!receipt.revision.is_empty()).then_some(receipt)
    }

    fn update(&self, receipt: anyhow::Result<ThreadReadState>) -> Result<String, String> {
        let receipt = receipt.map_err(|e| {
            json!({"id":self.id,"error":{"code":-32000,"message":e.to_string()}}).to_string()
        })?;
        if self.params.expected_revision != receipt.revision
            || receipt.first_unread.is_some()
                != matches!(self.params.operation, ThreadReadStateOperation::Read)
        {
            return Err(json!({"id":self.id,"error":{"code":-32600,"message":"Read state changed. Reopen the session menu.","data":{"reason":"readStateConflict","readState":receipt}}}).to_string());
        }
        Ok(
            json!({"id":self.id,"method":"thread/readState/update","params":self.params})
                .to_string(),
        )
    }
}

enum WorktreeRead {
    Current(current_worktree::Lookup, PathBuf),
    List,
    Diff(PathBuf, worktree_diff::Mode),
}

impl WorktreeRead {
    async fn read(self, scope: &ThreadScope, socket: &Path) -> anyhow::Result<serde_json::Value> {
        let cwd = &scope.cwd;
        match self {
            Self::Current(lookup, cwd) => lookup.read(&scope.thread_id, &cwd, socket).await,
            Self::List => Ok(json!({"worktrees":worktree_diff::list(cwd).await?})),
            Self::Diff(path, mode) => Ok(serde_json::to_value(
                worktree_diff::read(cwd, &path, mode).await?,
            )?),
        }
    }
}

#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct PermissionMode {
    id: String,
    label: String,
    description: String,
    disabled_reason: Option<&'static str>,
    requires_confirmation: bool,
}

struct ThreadScope {
    generation: u64,
    thread_id: String,
    cwd: PathBuf,
}

impl ThreadScope {
    fn matches_readable(&self, tab: &BrowserTab) -> bool {
        self.generation == tab.selection_generation
            && tab
                .readable_thread(&self.thread_id)
                .is_some_and(|t| t.cwd == self.cwd)
    }
}

enum PermissionRequest {
    List,
    Set(String),
}

struct PermissionReply {
    id: RequestId,
    scope: ThreadScope,
    request: PermissionRequest,
    modes: anyhow::Result<Vec<PermissionMode>>,
}

enum PermissionRoute {
    Browser(serde_json::Value),
    Daemon(String),
}

impl PermissionReply {
    fn route(self, tab: &BrowserTab) -> PermissionRoute {
        let scope = &self.scope;
        let current = self.modes.and_then(|modes| {
            anyhow::ensure!(
                tab.selection_generation == scope.generation
                    && tab
                        .permission_thread(&scope.thread_id)
                        .is_some_and(|selected| selected.cwd == scope.cwd),
                "The selected session changed."
            );
            match self.request {
                PermissionRequest::List => Ok(PermissionRoute::Browser(
                    json!({"id":self.id,"result":{"modes":modes}}),
                )),
                PermissionRequest::Set(id) => {
                    let choice = modes
                        .iter()
                        .find(|mode| mode.id == id)
                        .context("This permission mode is unavailable for the session.")?;
                    anyhow::ensure!(
                        choice.disabled_reason.is_none(),
                        "This permission mode is disabled by requirements."
                    );
                    let (profile, policy, reviewer) = mode_settings(&id);
                    let mut params = json!({"threadId":scope.thread_id,"permissions":profile});
                    if let Some(policy) = policy {
                        params["approvalPolicy"] = json!(policy);
                    }
                    if let Some(reviewer) = reviewer {
                        params["approvalsReviewer"] = json!(reviewer);
                    }
                    Ok(PermissionRoute::Daemon(
                        json!({"id":self.id,"method":"thread/settings/update","params":params})
                            .to_string(),
                    ))
                }
            }
        });
        current.unwrap_or_else(|error| {
            PermissionRoute::Browser(
                json!({"id":self.id,"error":{"code":-32000,"message":error.to_string()}}),
            )
        })
    }
}

fn mode_settings(id: &str) -> (&str, Option<&str>, Option<&str>) {
    match id {
        ":approve-for-me" => (":workspace", Some("on-request"), Some("auto_review")),
        ":workspace" | ":read-only" => (id, Some("on-request"), Some("user")),
        ":danger-full-access" => (id, Some("never"), Some("user")),
        _ => (id, None, None),
    }
}

#[derive(Default, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct PermissionLimits {
    allowed_permission_profiles: Option<HashMap<String, bool>>,
    allowed_approval_policies: Option<Vec<serde_json::Value>>,
    allowed_approvals_reviewers: Option<Vec<String>>,
    allowed_sandbox_modes: Option<Vec<String>>,
}

fn permission_modes(
    profiles: Vec<codex_app_server_protocol::PermissionProfileSummary>,
    limits: &PermissionLimits,
    guardian: bool,
) -> Vec<PermissionMode> {
    let mut out = Vec::new();
    let mut add =
        |id: &str,
         label: &str,
         description: &str,
         profile: &codex_app_server_protocol::PermissionProfileSummary| {
            let (key, policy, reviewer) = mode_settings(id);
            let sandbox = match key {
                ":workspace" => Some("workspace-write"),
                ":read-only" => Some("read-only"),
                ":danger-full-access" => Some("danger-full-access"),
                _ => None,
            };
            let permitted = profile.allowed
                && limits
                    .allowed_permission_profiles
                    .as_ref()
                    .is_none_or(|allowed| allowed.get(key) == Some(&true))
                && limits
                    .allowed_approval_policies
                    .as_ref()
                    .is_none_or(|allowed| {
                        policy
                            .is_none_or(|policy| allowed.iter().any(|p| p.as_str() == Some(policy)))
                    })
                && limits
                    .allowed_approvals_reviewers
                    .as_ref()
                    .is_none_or(|allowed| {
                        reviewer.is_none_or(|reviewer| {
                            allowed.iter().any(|r| {
                                r == reviewer
                                    || (reviewer == "auto_review" && r == "guardian_subagent")
                            })
                        })
                    })
                && limits.allowed_sandbox_modes.as_ref().is_none_or(|allowed| {
                    sandbox.is_none_or(|sandbox| allowed.iter().any(|mode| mode == sandbox))
                });
            out.push(PermissionMode {
                id: id.to_owned(),
                label: label.to_owned(),
                description: description.to_owned(),
                disabled_reason: (!permitted).then_some("Disabled by requirements"),
                requires_confirmation: key == ":danger-full-access",
            });
        };
    for (id, label, description) in [
        (
            ":workspace",
            "Ask for approval",
            "Read and edit workspace files. Ask before accessing the internet or editing outside the workspace.",
        ),
        (
            ":approve-for-me",
            "Approve for me",
            "Let an agent review approval requests for workspace commands.",
        ),
        (
            ":danger-full-access",
            "Full Access",
            "Access files outside the workspace and the internet without approval.",
        ),
        (
            ":read-only",
            "Read Only",
            "Read workspace files. Ask before editing files or accessing the internet.",
        ),
    ] {
        if id == ":approve-for-me" && !guardian {
            continue;
        }
        if let Some(profile) = profiles
            .iter()
            .find(|profile| profile.id == mode_settings(id).0)
        {
            add(id, label, description, profile);
        }
    }
    for profile in &profiles {
        if !profile.id.is_empty() && !profile.id.starts_with(':') {
            add(
                &profile.id,
                &profile.id,
                profile
                    .description
                    .as_deref()
                    .unwrap_or("Configured permission profile"),
                profile,
            );
        }
    }
    out
}

#[derive(Debug)]
struct DaemonError {
    code: i64,
    config_write_error: Option<codex_app_server_protocol::ConfigWriteErrorCode>,
    message: String,
}

impl std::fmt::Display for DaemonError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for DaemonError {}

fn rpc_method_unavailable(code: i64, message: &str, method: &str) -> bool {
    code == -32601
        || code == -32600
            && message.starts_with(&format!("Invalid request: unknown variant `{method}`"))
}

fn method_unavailable(error: &anyhow::Error, method: &str) -> bool {
    error.to_string() == method
        && error
            .downcast_ref::<DaemonError>()
            .is_some_and(|rpc| rpc_method_unavailable(rpc.code, &rpc.message, method))
}

struct DaemonRpc {
    socket: WebSocketStream<UnixStream>,
    id: u32,
    account_lookup: catalog_membership::AccountLookup,
    matching_build: bool,
}

#[cfg(target_os = "linux")]
async fn wait_for_writer_close(home: &Path, id: ThreadId) -> anyhow::Result<()> {
    use rustix::fs::inotify;
    use tokio::io::unix::AsyncFd;

    let locks = Arc::new(codex_rollout::WriterLockCoordinator::new(home));
    let path = locks.lock_path(id);
    loop {
        // A crash or contended cleanup closes the writer without unlinking its file.
        let fd = inotify::init(inotify::CreateFlags::CLOEXEC | inotify::CreateFlags::NONBLOCK)?;
        match inotify::add_watch(
            &fd,
            &path,
            inotify::WatchFlags::CLOSE_WRITE
                | inotify::WatchFlags::DELETE_SELF
                | inotify::WatchFlags::MOVE_SELF,
        ) {
            Err(rustix::io::Errno::NOENT) => return Ok(()),
            result => {
                result?;
            }
        }
        let owner = Arc::clone(&locks);
        if tokio::task::spawn_blocking(move || owner.writer_is_available(id)).await?? {
            return Ok(());
        }
        // Another contender can also close a descriptor. Re-arm and recheck actual ownership.
        let events = AsyncFd::new(fd)?;
        let _ready = events.readable().await?;
    }
}

async fn wait_for_writer_release(home: PathBuf, id: ThreadId) -> anyhow::Result<ThreadId> {
    #[cfg(target_os = "linux")]
    if wait_for_writer_close(&home, id).await.is_ok() {
        return Ok(id);
    }
    poll_writer_release(&home, id).await?;
    Ok(id)
}

async fn poll_writer_release(home: &Path, id: ThreadId) -> anyhow::Result<()> {
    // Closing the writer can leave a stale file without a directory change.
    let locks = Arc::new(codex_rollout::WriterLockCoordinator::new(home));
    loop {
        let owner = Arc::clone(&locks);
        if tokio::task::spawn_blocking(move || owner.writer_is_available(id)).await?? {
            return Ok(());
        }
        tokio::time::sleep(Duration::from_secs(1)).await;
    }
}

impl DaemonRpc {
    async fn new(path: &Path, client_name: &str) -> anyhow::Result<Self> {
        Self::new_with_human_approval(path, client_name, true).await
    }
    async fn new_with_human_approval(
        path: &Path,
        client_name: &str,
        required_human_approval: bool,
    ) -> anyhow::Result<Self> {
        let (peer, _) = Self::initialized(path, client_name, required_human_approval).await?;
        Ok(peer)
    }
    async fn initialized(
        path: &Path,
        client_name: &str,
        required_human_approval: bool,
    ) -> anyhow::Result<(Self, serde_json::Value)> {
        Self::initialize(
            connect_daemon(path).await?,
            client_name,
            required_human_approval,
        )
        .await
    }
    async fn initialize(
        socket: WebSocketStream<UnixStream>,
        client_name: &str,
        required_human_approval: bool,
    ) -> anyhow::Result<(Self, serde_json::Value)> {
        let mut peer = Self {
            socket,
            id: 0,
            account_lookup: Default::default(),
            matching_build: false,
        };
        let initialized = peer.call("initialize",json!({"clientInfo":{"name":client_name,"version":env!("CARGO_PKG_VERSION")},"capabilities":{"experimentalApi":true,"requiredHumanApproval":required_human_approval}})).await?;
        peer.account_lookup = catalog_membership::account_lookup(&initialized);
        peer.matching_build = side::matching_build(&initialized);
        peer.socket
            .send(DaemonMessage::text(r#"{"method":"initialized"}"#))
            .await?;
        Ok((peer, initialized))
    }
    async fn call(
        &mut self,
        method: &str,
        params: serde_json::Value,
    ) -> anyhow::Result<serde_json::Value> {
        self.id += 1;
        tokio::time::timeout(
            Duration::from_secs(30),
            daemon_rpc(&mut self.socket, self.id, method, Some(params)),
        )
        .await
        .context("The daemon request timed out")?
    }
    async fn list_thread_metadata(
        &mut self,
        params: serde_json::Value,
    ) -> anyhow::Result<serde_json::Value> {
        let method = if self.matching_build {
            "thread/list/metadata"
        } else {
            "thread/list"
        };
        self.call(method, params).await
    }

    async fn read_thread_metadata(&mut self, id: ThreadId) -> anyhow::Result<serde_json::Value> {
        if self.matching_build {
            self.call("thread/readMetadata", json!({"threadId":id}))
                .await
        } else {
            self.call("thread/read", json!({"threadId":id,"includeTurns":false}))
                .await
        }
    }

    async fn read_catalog_pages(
        &mut self,
        method: &str,
        mut params: serde_json::Value,
    ) -> anyhow::Result<Vec<serde_json::Value>> {
        let mut values = Vec::new();
        let mut cursors = HashSet::new();
        params["limit"] = json!(100);
        loop {
            let mut page = self.call(method, params.clone()).await?;
            values.append(
                page["data"]
                    .as_array_mut()
                    .context("Missing catalog entries")?,
            );
            if page["nextCursor"].is_null() {
                return Ok(values);
            }
            let cursor = page["nextCursor"]
                .as_str()
                .context("Invalid catalog cursor")?;
            anyhow::ensure!(
                !cursor.is_empty() && cursors.insert(cursor.to_owned()),
                "Invalid or repeated catalog cursor"
            );
            params["cursor"] = json!(cursor);
        }
    }
}

async fn daemon_rpc(
    daemon: &mut WebSocketStream<UnixStream>,
    id: u32,
    method: &str,
    params: Option<serde_json::Value>,
) -> anyhow::Result<serde_json::Value> {
    let mut req = json!({"id":id,"method":method});
    if let Some(params) = params {
        req["params"] = params;
    }
    daemon.send(DaemonMessage::text(req.to_string())).await?;
    while let Some(frame) = daemon.next().await {
        if let DaemonMessage::Text(text) = frame? {
            let mut message: serde_json::Value = serde_json::from_str(&text)?;
            if message["id"].as_u64() != Some(u64::from(id)) || message.get("method").is_some() {
                continue;
            }
            if let Some(reason) = message["error"]["message"].as_str() {
                return Err(anyhow::Error::new(DaemonError {
                    code: message["error"]["code"].as_i64().unwrap_or(-32603),
                    message: reason.to_owned(),
                    config_write_error: serde_json::from_value(
                        message["error"]["data"]["config_write_error_code"].clone(),
                    )
                    .ok(),
                })
                .context(method.to_owned()));
            }
            return message
                .get_mut("result")
                .map(serde_json::Value::take)
                .context("Invalid reply from the daemon.");
        }
    }
    anyhow::bail!("The daemon disconnected during {method}.")
}

async fn permission_pages(
    daemon: &mut WebSocketStream<UnixStream>,
    method: &str,
    mut params: serde_json::Value,
) -> anyhow::Result<Vec<serde_json::Value>> {
    let mut cursors = std::collections::HashSet::new();
    let mut values = Vec::new();
    params["limit"] = json!(100);
    for id in 3..13 {
        let mut result = daemon_rpc(daemon, id, method, Some(params.clone())).await?;
        let data = result["data"]
            .as_array_mut()
            .context("Invalid permission catalog from the daemon.")?;
        anyhow::ensure!(data.len() <= 100, "Invalid permission catalog page size.");
        values.append(data);
        if result["nextCursor"].is_null() {
            return Ok(values);
        }
        let cursor = result["nextCursor"]
            .as_str()
            .context("Invalid permission catalog cursor.")?;
        if !cursors.insert(cursor.to_owned()) {
            break;
        }
        params["cursor"] = json!(cursor);
    }
    anyhow::bail!("Permission discovery exceeded its pagination limit.")
}

async fn service_tier_modes(socket: &Path, thread: &str) -> anyhow::Result<serde_json::Value> {
    let mut peer = DaemonRpc::new(socket, "codex_agents_web_service_tiers").await?;
    // The thread-scoped feature list incorporates managed requirements and project-local settings.
    let features = permission_pages(
        &mut peer.socket,
        "experimentalFeature/list",
        json!({"threadId":thread}),
    )
    .await?;
    service_tier_flags(&features)
}

fn service_tier_flags(features: &[serde_json::Value]) -> anyhow::Result<serde_json::Value> {
    let enabled = |name: &str| {
        features
            .iter()
            .find(|feature| feature["name"] == name)
            .map(|feature| {
                feature["enabled"]
                    .as_bool()
                    .context("Invalid feature state.")
            })
            .transpose()
    };
    let fast = enabled("fast_mode")?.unwrap_or(false);
    // Servers predating the independent Ultra Fast switch use the Fast switch for both.
    let ultrafast = enabled("ultrafast_mode")?.unwrap_or(fast);
    Ok(json!({"fast":fast,"ultrafast":ultrafast}))
}

async fn discover_permissions(
    socket: &Path,
    scope: &ThreadScope,
) -> anyhow::Result<Vec<PermissionMode>> {
    let mut daemon = connect_daemon(socket).await?;
    daemon_rpc(&mut daemon,1,"initialize",Some(json!({"clientInfo":{"name":"codex_agents_web_permissions","version":env!("CARGO_PKG_VERSION")},"capabilities":{"experimentalApi":true}}))).await?;
    daemon
        .send(DaemonMessage::text(r#"{"method":"initialized"}"#))
        .await?;
    let mut policy = daemon_rpc(&mut daemon, 2, "configRequirements/read", None).await?;
    let limits = serde_json::from_value::<Option<PermissionLimits>>(
        policy
            .get_mut("requirements")
            .map(serde_json::Value::take)
            .context("Daemon did not return permission requirements.")?,
    )?
    .unwrap_or_default();
    let data = permission_pages(
        &mut daemon,
        "permissionProfile/list",
        json!({"cwd":scope.cwd}),
    )
    .await?;
    let profiles = data
        .into_iter()
        .map(serde_json::from_value)
        .collect::<Result<Vec<codex_app_server_protocol::PermissionProfileSummary>, _>>()?;
    let mut ids = std::collections::HashSet::new();
    anyhow::ensure!(
        profiles.iter().all(|p| ids.insert(&p.id)),
        "The server returned duplicate permission profiles."
    );
    let features = permission_pages(
        &mut daemon,
        "experimentalFeature/list",
        json!({"threadId":scope.thread_id}),
    )
    .await?;
    let guardian = features
        .iter()
        .any(|f| f["name"] == "guardian_approval" && f["enabled"] == true);
    Ok(permission_modes(profiles, &limits, guardian))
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

fn rpc_error(id: Option<&RequestId>, code: i64, message: &str) -> String {
    json!({"id":id,"error":{"code":code,"message":message}}).to_string()
}

fn client_message(
    text: &str,
    tab: &mut BrowserTab,
    cwd: &str,
) -> Result<Option<BrowserRequest>, String> {
    let first = !std::mem::replace(&mut tab.received_message, true);
    let mut msg: JSONRPCMessage = serde_json::from_str(text)
        .map_err(|_| rpc_error(None, -32600, "Invalid browser request"))?;
    match &mut msg {
        JSONRPCMessage::Request(req) if req.method == "web/restart/prepare" => {
            let params = req.params.as_ref();
            let thread = params.and_then(|p| p["threadId"].as_str());
            let round = params
                .and_then(|p| p["round"].as_u64())
                .and_then(|n| u32::try_from(n).ok());
            if let (Some(thread), Some(round)) = (thread, round)
                && tab.requested_idle_restart
                && tab.interactive_attachment
                && tab.account_attached
                && tab.thread.as_ref().is_some_and(|t| t.id == thread)
                && tab.restart_blocker(false).is_none()
            {
                return Ok(Some(BrowserRequest::PrepareReconnect(
                    req.id.clone(),
                    thread.to_owned(),
                    round,
                )));
            }
            return Err(rpc_error(
                Some(&req.id),
                -32602,
                "Open a saved session before preparing to reconnect.",
            ));
        }
        JSONRPCMessage::Request(req) if req.method == "web/daemon/forceRestart" => {
            if !tab.requested_drain || !tab.supports_drain || tab.home.is_none() {
                return Err(rpc_error(
                    Some(&req.id),
                    -32600,
                    "Daemon restart is unavailable.",
                ));
            }
            let params = req
                .params
                .take()
                .and_then(|p| serde_json::from_value(p).ok())
                .ok_or_else(|| {
                    rpc_error(Some(&req.id), -32602, "Expected the current drain ID.")
                })?;
            return Ok(Some(BrowserRequest::ForceRestart(req.id.clone(), params)));
        }
        JSONRPCMessage::Request(req) if first && req.method == "web/terminal/open" => {
            return workspace_terminal::Open::parse(req)
                .map(|open| Some(BrowserRequest::WorkspaceTerminal(open)))
                .ok_or_else(|| {
                    rpc_error(
                        Some(&req.id),
                        -32602,
                        "Expected positive terminal rows and columns and an optional saved session ID.",
                    )
                });
        }
        JSONRPCMessage::Request(req)
            if tab.saved_searches.contains(&req.id)
                || tab.catalog_refreshes.contains(&req.id)
                || tab.catalog_item_pages.contains(&req.id)
                || tab.terminal_reads.contains_key(&req.id)
                || tab.mcp_inventory_reads.contains_key(&req.id)
                || matches!(&req.id, RequestId::String(id) if id.starts_with(TERMINAL_REQUEST_PREFIX) || id.starts_with(catalog_preview::PREFIX) || id.starts_with(current_worktree::CATALOG_PREFIX) || id.starts_with(mcp_inventory::PREFIX) || id.starts_with(model_summary::PREFIX) || id.starts_with(queue_preview::PREFIX)) =>
        {
            return Err(rpc_error(
                Some(&req.id),
                -32600,
                "Request ID is unavailable.",
            ));
        }
        JSONRPCMessage::Request(req) if req.method == "web/terminal/prepareSession" => {
            let thread = req
                .params
                .as_ref()
                .and_then(serde_json::Value::as_object)
                .filter(|params| params.len() == 1)
                .and_then(|params| params.get("threadId")?.as_str())
                .and_then(|text| {
                    ThreadId::from_string(text)
                        .ok()
                        .filter(|id| id.to_string() == text)
                })
                .ok_or_else(|| {
                    rpc_error(
                        Some(&req.id),
                        -32602,
                        "Expected a session ID for the terminal.",
                    )
                })?;
            return Ok(Some(BrowserRequest::PrepareTerminal(
                req.id.clone(),
                thread,
            )));
        }
        JSONRPCMessage::Request(req) if req.method == "thread/search/cancel" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase", deny_unknown_fields)]
            struct Cancel {
                request_id: RequestId,
            }
            let target = req
                .params
                .as_ref()
                .and_then(|p| Cancel::deserialize(p).ok());
            if !target.is_some_and(|target| tab.saved_searches.contains(&target.request_id)) {
                return Err(rpc_error(
                    Some(&req.id),
                    -32602,
                    "No matching pending session search.",
                ));
            }
        }
        JSONRPCMessage::Request(req) if req.method == "web/promptAttachment/upload" => {
            let upload = prompt_attachment::Upload::parse(req.params.take(), text.len(), tab)
                .map_err(|err| rpc_error(Some(&req.id), -32602, err))?;
            return Ok(Some(BrowserRequest::PromptAttachment(
                req.id.clone(),
                upload,
            )));
        }
        JSONRPCMessage::Request(req) if req.method == "web/goal/change" => {
            let change = goal_actions::Change::parse(req, tab)
                .map_err(|e| rpc_error(Some(&req.id), -32602, e))?;
            return Ok(Some(BrowserRequest::Goal(req.id.clone(), change)));
        }
        JSONRPCMessage::Request(req) if matches!(&req.id, RequestId::String(id) if id.starts_with(session_directory::INTERNAL_ID_PREFIX)) =>
        {
            return Err(rpc_error(Some(&req.id), -32602, "Reserved request ID."));
        }
        JSONRPCMessage::Request(req) if req.method == "web/mcp/list" => {
            mcp_inventory::prepare(req, tab)
                .map_err(|message| rpc_error(Some(&req.id), -32602, message))?;
        }
        JSONRPCMessage::Request(req) if req.method.starts_with("web/sessionDirectory/") => {
            let op = session_directory::Operation::parse(&req.method, req.params.as_ref())
                .ok_or_else(|| {
                    rpc_error(Some(&req.id), -32602, "Invalid session directory request.")
                })?;
            if !op.selected(tab) {
                return Err(rpc_error(
                    Some(&req.id),
                    -32602,
                    "Select the saved primary session before changing its directory.",
                ));
            }
            let home = tab.home.clone().ok_or_else(|| {
                rpc_error(
                    Some(&req.id),
                    -32602,
                    "The daemon's session home is unavailable.",
                )
            })?;
            return Ok(Some(BrowserRequest::Directory(req.id.clone(), op, home)));
        }
        JSONRPCMessage::Request(req) if req.method == "web/thread/revert" => {
            let request = session_revert::Request::parse(req, tab)
                .map_err(|e| rpc_error(Some(&req.id), -32602, e))?;
            return Ok(Some(BrowserRequest::Revert(req.id.clone(), request)));
        }
        JSONRPCMessage::Request(req) if req.method.starts_with("web/catalogViews/") => {
            let operation = catalog_views::Operation::parse(&req.method, req.params.as_ref())
                .ok_or_else(|| rpc_error(Some(&req.id), -32602, "Invalid saved view request."))?;
            let home = tab.home.clone().ok_or_else(|| {
                rpc_error(
                    Some(&req.id),
                    -32000,
                    "The daemon did not provide its Codex home.",
                )
            })?;
            return Ok(Some(BrowserRequest::CatalogViews(
                req.id.clone(),
                operation,
                home,
            )));
        }
        JSONRPCMessage::Request(req)
            if matches!(
                req.method.as_str(),
                "web/filePreview/watch" | "web/filePreview/unwatch"
            ) =>
        {
            let request = req
                .params
                .as_ref()
                .and_then(|params| local_files::watch::Request::parse(&req.method, params))
                .ok_or_else(|| {
                    rpc_error(Some(&req.id), -32602, "Invalid file preview watch request.")
                })?;
            return Ok(Some(BrowserRequest::FilePreview(req.id.clone(), request)));
        }
        JSONRPCMessage::Request(req)
            if matches!(
                req.method.as_str(),
                "web/autoAnswer/get" | "web/autoAnswer/set"
            ) =>
        {
            let mut op = auto_answer_control::Operation::parse(req)
                .ok_or_else(|| rpc_error(Some(&req.id), -32602, "Invalid auto-answer request."))?;
            if !auto_answer_control::writable(tab, op.thread) {
                return Err(rpc_error(
                    Some(&req.id),
                    -32602,
                    "Open the writable saved session before changing auto-answer.",
                ));
            }
            op.parent = tab.thread.as_ref().and_then(|t| t.attached_to.clone());
            op.just_created = tab.started_here;
            return Ok(Some(BrowserRequest::AutoAnswer(req.id.clone(), op)));
        }
        JSONRPCMessage::Request(req) if req.method == "web/sideConversation/resume" => {
            let resume: side::Resume = req
                .params
                .take()
                .and_then(|value| serde_json::from_value(value).ok())
                .ok_or_else(|| {
                    rpc_error(Some(&req.id), -32602, "Invalid saved side conversation.")
                })?;
            if resume.parent() == resume.child()
                || tab.side_parent() != Some(resume.parent().to_string().as_str())
                || !tab.requested_side_resume
            {
                return Err(rpc_error(
                    Some(&req.id),
                    -32602,
                    "Open the main conversation first.",
                ));
            }
            let home = tab.home.clone().ok_or_else(|| {
                rpc_error(
                    Some(&req.id),
                    -32602,
                    "The daemon did not provide its Codex home.",
                )
            })?;
            return Ok(Some(BrowserRequest::Side(
                req.id.clone(),
                resume.open(),
                home,
                Some(resume),
            )));
        }
        JSONRPCMessage::Request(req)
            if matches!(
                req.method.as_str(),
                "web/sideConversation/open"
                    | "web/sideConversation/list"
                    | "web/sideConversation/availability"
                    | "web/sideConversation/archive"
            ) =>
        {
            let side = side::Request::parse(&req.method, req.params.as_ref()).ok_or_else(|| {
                rpc_error(Some(&req.id), -32602, "Invalid side conversation request.")
            })?;
            let id = side.parent().to_string();
            let selected = if matches!(&side, side::Request::Read(..)) {
                tab.side_read_parent()
            } else {
                tab.side_parent()
            };
            if selected != Some(id.as_str()) {
                return Err(rpc_error(
                    Some(&req.id),
                    -32602,
                    "Open the main conversation first.",
                ));
            }
            let home = tab.home.clone().ok_or_else(|| {
                rpc_error(
                    Some(&req.id),
                    -32602,
                    "The daemon did not provide its Codex home.",
                )
            })?;
            return Ok(Some(BrowserRequest::Side(req.id.clone(), side, home, None)));
        }
        JSONRPCMessage::Request(req) if req.method == "web/modelTrial/defaultPreview" => {
            let request = req
                .params
                .clone()
                .and_then(|p| serde_json::from_value::<model_defaults::PreviewRequest>(p).ok())
                .filter(|r| {
                    tab.daemon_release >= Some((0, 178, 0, true))
                        && tab.model_settings_thread(&r.thread_id).is_some_and(|t| {
                            model_defaults::matches_view(
                                t,
                                r.view.mode,
                                r.view.service_tier.as_deref(),
                            )
                        })
                        && (r.view.resumed || tab.started_here)
                });
            let (Some(request), Some(home)) = (request, tab.home.clone()) else {
                return Err(rpc_error(
                    Some(&req.id),
                    -32602,
                    "Open a writable session to check its model default.",
                ));
            };
            if request.prepare {
                tab.default_ticket = None;
            }
            return Ok(Some(BrowserRequest::ModelDefault(
                req.id.clone(),
                request.thread_id.clone(),
                model_defaults::Request::Preview(request, home),
            )));
        }
        JSONRPCMessage::Request(req) if req.method == "web/modelTrial/saveDefault" => {
            let request = req
                .params
                .clone()
                .and_then(|p| serde_json::from_value::<model_defaults::SaveRequest>(p).ok())
                .filter(|r| {
                    tab.model_settings_thread(&r.thread_id).is_some()
                        && tab
                            .default_ticket
                            .as_ref()
                            .is_some_and(|t| t.owner == r.thread_id && t.id == r.ticket)
                });
            let Some(request) = request else {
                return Err(rpc_error(
                    Some(&req.id),
                    -32602,
                    "The model default must be checked again in the selected session.",
                ));
            };
            let ticket = tab.default_ticket.take().expect("validated model choice");
            return Ok(Some(BrowserRequest::ModelDefault(
                req.id.clone(),
                request.thread_id,
                model_defaults::Request::Save(ticket),
            )));
        }
        JSONRPCMessage::Request(req)
            if matches!(
                req.method.as_str(),
                "web/modelTrial/read" | "web/modelRestore/read"
            ) =>
        {
            let restoring = req.method == "web/modelRestore/read";
            let request = req
                .params
                .clone()
                .and_then(|params| serde_json::from_value::<model_trial::Request>(params).ok())
                .filter(|r| {
                    tab.daemon_release >= Some((0, 178, 0, true))
                        && tab.model_settings_thread(&r.thread_id).is_some()
                        && (!restoring
                            || (tab.resumed_here && r.view.resumed && tab.home.is_some()))
                })
                .ok_or_else(|| {
                    rpc_error(
                        Some(&req.id),
                        -32602,
                        "Select a writable session to check its model invitation.",
                    )
                })?;
            return Ok(Some(BrowserRequest::ModelRead(
                req.id.clone(),
                request.thread_id,
                ModelRead::Trial(
                    request.view,
                    if restoring { tab.home.clone() } else { None },
                ),
            )));
        }
        JSONRPCMessage::Request(req) if req.method == "web/serviceTiers/read" => {
            let thread = req
                .params
                .as_ref()
                .and_then(|p| p.as_object())
                .filter(|p| p.len() == 1)
                .and_then(|p| p.get("threadId")?.as_str())
                .and_then(|id| tab.model_settings_thread(id))
                .ok_or_else(|| {
                    rpc_error(
                        Some(&req.id),
                        -32602,
                        "Service tiers require a writable session on Codex 0.133.0 or later.",
                    )
                })?;
            return Ok(Some(BrowserRequest::ModelRead(
                req.id.clone(),
                thread.id.clone(),
                ModelRead::ServiceTiers,
            )));
        }
        JSONRPCMessage::Request(req)
            if matches!(
                req.method.as_str(),
                "web/permissionModes/list" | "web/permissionModes/set"
            ) =>
        {
            let params = req.params.as_ref().and_then(|v| v.as_object());
            let thread = params
                .and_then(|p| p.get("threadId"))
                .and_then(|id| id.as_str())
                .and_then(|id| tab.permission_thread(id))
                .ok_or_else(|| {
                    rpc_error(
                        Some(&req.id),
                        -32602,
                        "Open a writable session to change its permissions.",
                    )
                })?;
            let request = if req.method.ends_with("/list") && params.is_some_and(|p| p.len() == 1) {
                Some(PermissionRequest::List)
            } else if req.method.ends_with("/set") && params.is_some_and(|p| p.len() == 2) {
                params
                    .and_then(|p| p.get("id"))
                    .and_then(|v| v.as_str())
                    .filter(|id| !id.is_empty())
                    .map(|id| PermissionRequest::Set(id.to_owned()))
            } else {
                None
            };
            let request = request.ok_or_else(|| {
                rpc_error(Some(&req.id), -32602, "Invalid permission mode request.")
            })?;
            return Ok(Some(BrowserRequest::PermissionModes(
                req.id.clone(),
                ThreadScope {
                    generation: tab.selection_generation,
                    thread_id: thread.id.clone(),
                    cwd: thread.cwd.clone(),
                },
                request,
            )));
        }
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
                        preferences::Operation::invalid_message(req.params.as_ref()),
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
        JSONRPCMessage::Request(req) if req.method == "web/resources/read" => {
            #[derive(Deserialize)]
            #[serde(deny_unknown_fields, rename_all = "camelCase")]
            struct Params {
                after_ms: Option<u64>,
            }
            let params: Params = serde_json::from_value(req.params.clone().unwrap_or_default())
                .map_err(|_| rpc_error(Some(&req.id), -32602, "Invalid host resource cursor."))?;
            return Ok(Some(BrowserRequest::HostResources(
                req.id.clone(),
                params.after_ms,
            )));
        }
        JSONRPCMessage::Request(req) if req.method == "web/resources/processes" => {
            #[derive(Default, Deserialize)]
            #[serde(default, deny_unknown_fields)]
            struct Params {
                sort: processes::Sort,
                query: String,
            }
            let invalid = || rpc_error(Some(&req.id), -32602, "Invalid process ranking request.");
            let params: Params =
                serde_json::from_value(req.params.clone().unwrap_or_else(|| json!({})))
                    .map_err(|_| invalid())?;
            if params.query.chars().count() > 128 {
                return Err(invalid());
            }
            return Ok(Some(BrowserRequest::Processes(
                req.id.clone(),
                params.sort,
                params.query,
            )));
        }
        JSONRPCMessage::Request(req)
            if matches!(
                req.method.as_str(),
                "web/worktree/current" | "web/worktree/list" | "web/worktree/diff"
            ) =>
        {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase", deny_unknown_fields)]
            struct DiffParams {
                thread_id: String,
                path: String,
                mode: worktree_diff::Mode,
            }
            let params = req.params.take().unwrap_or_default();
            let invalid = || rpc_error(Some(&req.id), -32602, "Invalid Git worktree request.");
            let (id, operation) = if req.method == "web/worktree/current" {
                let (id, lookup, cwd) =
                    current_worktree::Lookup::parse(params, tab).ok_or_else(invalid)?;
                (id, WorktreeRead::Current(lookup, cwd))
            } else if req.method == "web/worktree/list" {
                let id = params
                    .as_object()
                    .filter(|p| p.len() == 1)
                    .and_then(|p| p.get("threadId")?.as_str())
                    .ok_or_else(invalid)?;
                (id.to_owned(), WorktreeRead::List)
            } else {
                let p: DiffParams = serde_json::from_value(params).map_err(|_| invalid())?;
                if p.path.len() > 4096 || p.path.contains('\0') || !Path::new(&p.path).is_absolute()
                {
                    return Err(invalid());
                }
                (p.thread_id, WorktreeRead::Diff(p.path.into(), p.mode))
            };
            let thread = tab.readable_thread(&id).ok_or_else(|| {
                rpc_error(
                    Some(&req.id),
                    -32602,
                    "Open this session before reviewing its Git worktrees.",
                )
            })?;
            let scope = ThreadScope {
                generation: tab.selection_generation,
                thread_id: id,
                cwd: thread.cwd.clone(),
            };
            return Ok(Some(BrowserRequest::Worktree(
                req.id.clone(),
                scope,
                operation,
            )));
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
            let catalog = req
                .params
                .as_ref()
                .filter(|p| first && p["webCatalogPages"] == true);
            tab.requested_catalog_pages = catalog.is_some();
            tab.catalog_page_budget = catalog.and_then(|p| {
                if p["webBoundedCatalogPages"] == true {
                    Some(CatalogPageBudget::StartupBuffer)
                } else if p["webCatalogPagePrefix"] == true {
                    Some(CatalogPageBudget::FirstRows)
                } else {
                    None
                }
            });
            tab.initial_opening = if first && !tab.requested_catalog_pages {
                req.params
                    .as_ref()
                    .and_then(|p| p.get("webInitialOpening"))
                    .and_then(|p| serde_json::from_value(p.clone()).ok())
            } else {
                None
            };
            tab.requested_drain = req
                .params
                .as_ref()
                .is_some_and(|p| p["webDaemonDrain"] == true);
            tab.requested_idle_restart = req
                .params
                .as_ref()
                .is_some_and(|p| p["webIdleRestart"] == true);
            tab.requested_catalog_items = req
                .params
                .as_ref()
                .is_some_and(|p| p["webCatalogItemPage"] == true);
            tab.requested_catalog_gzip = req
                .params
                .as_ref()
                .is_some_and(|p| p["webCatalogGzip"] == true);
            tab.requested_catalog_excerpts = req
                .params
                .as_ref()
                .is_some_and(|params| params["webCatalogMessageExcerpts"] == true);
            tab.requested_binary_prompt_files = req
                .params
                .as_ref()
                .is_some_and(|p| p["webBinaryPromptFiles"] == true);
            tab.requested_model_summary = req
                .params
                .as_ref()
                .is_some_and(|p| p["webModelSummary"] == true);
            tab.requested_queue_preview = req
                .params
                .as_ref()
                .is_some_and(|p| p["webQueuePreview"] == true);
            tab.requested_item_types = req
                .params
                .as_ref()
                .is_some_and(|params| params["webItemTypes"] == true);
            tab.requested_saved_opening = req
                .params
                .as_ref()
                .is_some_and(|p| p["webSavedOpening"] == true);
            tab.requested_side_resume = req
                .params
                .as_ref()
                .is_some_and(|p| p["webSideResume"] == true);
            tab.requested_side_opening_reply = req
                .params
                .as_ref()
                .is_some_and(|p| p["webSideOpeningReply"] == true);
            tab.requested_side_link_open = req
                .params
                .as_ref()
                .is_some_and(|p| p["webSideLinkOpen"] == true);
            tab.requested_turn_location = req
                .params
                .as_ref()
                .is_some_and(|params| params["webTurnLocation"] == true);
            tab.requested_archive_preview = req
                .params
                .as_ref()
                .is_some_and(|params| params["webArchivePreview"] == true);
            tab.requested_catalog_occurrence_search = req
                .params
                .as_ref()
                .is_some_and(|params| params["webCatalogOccurrenceSearch"] == true);
            tab.requested_archive_occurrences = req
                .params
                .as_ref()
                .is_some_and(|params| params["webArchiveOccurrences"] == true);
            tab.requested_user_search_edits = req
                .params
                .as_ref()
                .is_some_and(|params| params["webUserSearchEdits"] == true);
            tab.requested_ringing_terminal_views = req
                .params
                .as_ref()
                .is_some_and(|params| params["webRingingTerminalViews"] == true);
            tab.requested_model_launch = req
                .params
                .as_ref()
                .is_some_and(|params| params["webModelLaunchDefaults"] == true);
            tab.daemon_release = None;
            tab.matching_daemon_build = false;
            req.params = Some(json!({
                "clientInfo": {"name": "codex_agents_web", "version": env!("CARGO_PKG_VERSION")},
                "capabilities": {"experimentalApi": true, "requiredHumanApproval": true}
            }));
        }
        JSONRPCMessage::Request(req) if req.method == "web/agentParent/available" => {
            let relation = req
                .params
                .as_ref()
                .and_then(agent_parent::Relation::parse)
                .filter(|relation| relation.matches(tab))
                .ok_or_else(|| {
                    rpc_error(Some(&req.id), -32602, "Open the agent to check its parent.")
                })?;
            return Ok(Some(BrowserRequest::AgentParent(req.id.clone(), relation)));
        }
        JSONRPCMessage::Request(req) if req.method == "web/sideConversation/recent" => {
            let scope = side_recent::scope(req.params.as_ref()).ok_or_else(|| {
                rpc_error(
                    Some(&req.id),
                    -32602,
                    "Expected up to 100 distinct main session IDs or an active session ID.",
                )
            })?;
            let home = tab
                .home
                .clone()
                .filter(|_| tab.account_lookup == catalog_membership::AccountLookup::Indexed)
                .ok_or_else(|| {
                    rpc_error(Some(&req.id), -32601, "Recent side chats are unavailable.")
                })?;
            return Ok(Some(BrowserRequest::RecentSides(
                req.id.clone(),
                scope,
                home,
            )));
        }
        JSONRPCMessage::Request(req) if req.method == "web/session/opening" => {
            let parse = || {
                let params = req.params.as_ref()?.as_object()?;
                let text = params.get("threadId")?.as_str()?;
                let id = ThreadId::from_string(text).ok()?;
                let preview = params.get("preview")?.as_bool()?;
                let resume: Option<RequestId> = params
                    .get("resumeId")
                    .map(|value| serde_json::from_value(value.clone()))
                    .transpose()
                    .ok()?;
                if resume.as_ref().is_some_and(|resume_id| {
                    resume_id == &req.id || !tab.supports_saved_opening_resume()
                }) {
                    return None;
                }
                (params.len() == 2 + usize::from(resume.is_some())
                    && id.to_string() == text
                    && tab.requested_saved_opening)
                    .then_some((id, preview, resume))
            };
            let (thread, preview, resume) = parse().ok_or_else(|| {
                rpc_error(Some(&req.id), -32602, "Choose a saved session to open.")
            })?;
            return Ok(Some(BrowserRequest::SavedOpening(
                req.id.clone(),
                thread,
                preview,
                resume,
            )));
        }
        JSONRPCMessage::Request(req) if req.method == "web/catalog/linkedSide" => {
            let parse = || {
                let params = req.params.as_ref()?.as_object()?;
                let id = |field: &str| {
                    let text = params.get(field)?.as_str()?;
                    let id = ThreadId::from_string(text).ok()?;
                    (id.to_string() == text).then_some(id)
                };
                let parent = id("threadId")?;
                let child = id("sideThreadId")?;
                let for_open = params.get("forOpen").is_some();
                if for_open && (!tab.requested_side_link_open || params["forOpen"] != true) {
                    return None;
                }
                let preview = params.get("preview").is_some();
                if preview
                    && (!for_open
                        || !tab.requested_side_opening_reply
                        || !tab.matching_daemon_build
                        || params["preview"] != true)
                {
                    return None;
                }
                (params.len() == 2 + usize::from(for_open) + usize::from(preview)
                    && parent != child)
                    .then_some((parent, child, for_open, preview))
            };
            let (parent, child, for_open, preview) = parse().ok_or_else(|| {
                rpc_error(
                    Some(&req.id),
                    -32602,
                    "Expected a main session and a distinct side chat ID.",
                )
            })?;
            let home = tab
                .home
                .clone()
                .filter(|_| tab.account_lookup == catalog_membership::AccountLookup::Indexed)
                .ok_or_else(|| {
                    rpc_error(
                        Some(&req.id),
                        -32602,
                        "Saved side chat lookup is unavailable.",
                    )
                })?;
            return Ok(Some(BrowserRequest::LinkedSide(
                req.id.clone(),
                parent,
                child,
                home,
                for_open,
                preview,
            )));
        }
        JSONRPCMessage::Request(req)
            if matches!(
                req.method.as_str(),
                "web/archive/searchOccurrences" | "web/catalog/searchOccurrences"
            ) =>
        {
            use catalog_membership::SearchScope;
            let scope = if req.method == "web/archive/searchOccurrences" {
                SearchScope::Archive
            } else {
                SearchScope::Catalog
            };
            if !scope.supported(tab.account_lookup) {
                let message = match scope {
                    SearchScope::Archive => "Archive message search is unavailable.",
                    SearchScope::Catalog => "Catalog message search is unavailable.",
                };
                return Err(rpc_error(Some(&req.id), -32601, message));
            }
            let search = catalog_membership::OccurrenceSearch::parse(req.params.as_ref(), scope)
                .ok_or_else(|| {
                    rpc_error(
                        Some(&req.id),
                        -32602,
                        &format!("Invalid {} message search.", scope.name()),
                    )
                })?;
            return Ok(Some(BrowserRequest::OccurrenceSearch(
                req.id.clone(),
                scope,
                search,
            )));
        }
        JSONRPCMessage::Request(req) if req.method == "web/catalog/worktree" => {
            let message = tab
                .catalog_worktree
                .request(req)
                .ok_or_else(|| rpc_error(Some(&req.id), -32602, "Expected a saved session ID."))?;
            return Ok(Some(BrowserRequest::CatalogWorktree(message)));
        }
        JSONRPCMessage::Request(req) if req.method == "web/catalog/loadedMembership" => {
            let ids = tab
                .catalog_membership
                .request(req.params.as_ref())
                .ok_or_else(|| {
                    rpc_error(
                        Some(&req.id),
                        -32602,
                        "Expected up to 100 observed loaded session IDs.",
                    )
                })?;
            return Ok(Some(BrowserRequest::CatalogMembership(req.id.clone(), ids)));
        }
        JSONRPCMessage::Request(req) if req.method == "web/catalog/projectNames" => {
            let ids = catalog_projects::project_ids(req.params.as_ref())
                .ok_or_else(|| rpc_error(Some(&req.id), -32602, "Expected 1 to 25 project IDs."))?;
            return Ok(Some(BrowserRequest::ProjectNames(req.id.clone(), ids)));
        }
        JSONRPCMessage::Request(req) if req.method == "web/catalog/readState/update" => {
            let mark = CatalogMark::parse(req).ok_or_else(|| {
                rpc_error(Some(&req.id), -32602, "Invalid catalog read-state update.")
            })?;
            return Ok(Some(BrowserRequest::CatalogMark(mark)));
        }
        JSONRPCMessage::Request(req) if req.method == "thread/readState/update" => {
            let params = req.params.as_ref().and_then(|value| value.as_object());
            let (Some(params), Some(thread), Some(receipt)) =
                (params, tab.thread.as_ref(), tab.read_state.as_ref())
            else {
                return Err(rpc_error(
                    Some(&req.id),
                    -32602,
                    "No observed read receipt.",
                ));
            };
            if params.len() != 3
                || params.get("threadId").and_then(|v| v.as_str()) != Some(thread.id.as_str())
                || params.get("operation") != Some(&json!({"type":"read"}))
                || !params
                    .get("expectedRevision")
                    .and_then(|v| v.as_str())
                    .is_some_and(|v| !v.is_empty())
            {
                return Err(rpc_error(Some(&req.id), -32602, "Invalid read receipt."));
            }
            if params["expectedRevision"] != receipt.revision {
                return Err(json!({"id":req.id,"error":{"code":-32600,"message":"Read state changed.","data":{"reason":"readStateConflict","readState":receipt}}}).to_string());
            }
            if receipt.first_unread.is_none() {
                return Err(rpc_error(Some(&req.id), -32602, "Session is already read."));
            }
        }
        JSONRPCMessage::Request(req)
            if saved_images::is_image_read(req)
                && (tab.opening.is_some()
                    || !req
                        .params
                        .as_ref()
                        .and_then(|p| p["threadId"].as_str())
                        .is_some_and(|id| tab.owns_readable_thread(id))) =>
        {
            return Err(rpc_error(
                Some(&req.id),
                -32602,
                "Open this session to read its saved images.",
            ));
        }
        JSONRPCMessage::Request(req)
            if matches!(
                req.method.as_str(),
                "thread/searchOccurrences"
                    | "thread/searchOccurrences/reverse"
                    | "thread/items/read"
                    | "thread/turns/countByStatus"
                    | "thread/turns/locate"
            ) && (tab.opening.is_some()
                || tab.thread.as_ref().is_none_or(|thread| {
                    req.params
                        .as_ref()
                        .and_then(|p| p.get("threadId"))
                        .and_then(|v| v.as_str())
                        != Some(thread.id.as_str())
                })) =>
        {
            return Err(rpc_error(
                Some(&req.id),
                -32602,
                match req.method.as_str() {
                    "thread/turns/locate" => "Open the session before locating a turn.",
                    "thread/turns/countByStatus" => "Open the session before counting its turns.",
                    _ => "Open the session before searching its messages.",
                },
            ));
        }
        JSONRPCMessage::Request(req)
            if matches!(
                req.method.as_str(),
                "web/statusLine/list" | "web/statusLine/read" | "web/statusLine/select"
            ) =>
        {
            let request = statusline::Request::parse(req, tab)
                .map_err(|e| rpc_error(Some(&req.id), -32602, e))?;
            return Ok(Some(BrowserRequest::StatusLine(req.id.clone(), request)));
        }
        JSONRPCMessage::Request(req)
            if req.method == "thread/queue/list"
                && req
                    .params
                    .as_ref()
                    .is_some_and(|p| p.get("deferMedia").is_some()) =>
        {
            queue_preview::prepare(req, tab)
                .map_err(|message| rpc_error(Some(&req.id), -32602, message))?;
        }
        JSONRPCMessage::Request(req) if req.method == "web/queue/read" => {
            let (read, scope) = queue_preview::Read::parse(req.params.take(), tab)
                .ok_or_else(|| rpc_error(Some(&req.id), -32602, queue_preview::OWNER))?;
            return Ok(Some(BrowserRequest::QueueRead(req.id.clone(), scope, read)));
        }
        JSONRPCMessage::Request(req) if req.method == "web/queue/edit" => {
            let edit = queue_edit::Edit::parse(req, tab)
                .map_err(|message| rpc_error(Some(&req.id), -32602, message))?;
            return Ok(Some(BrowserRequest::QueueEdit(req.id.clone(), edit)));
        }
        JSONRPCMessage::Request(req) if req.method == model_summary::METHOD => {
            model_summary::prepare(req)
                .map_err(|message| rpc_error(Some(&req.id), -32602, message))?;
        }
        JSONRPCMessage::Request(req) if !allow_client_request(req) => {
            return Err(rpc_error(
                Some(&req.id),
                -32601,
                "Unsupported browser request",
            ));
        }
        JSONRPCMessage::Request(req) => {
            if let Some(answer) = async_replies::Submission::from_request(req) {
                if !answer.selected(tab) {
                    return Err(rpc_error(
                        Some(&req.id),
                        -32602,
                        "Open the session that asked this question.",
                    ));
                }
                return Ok(Some(BrowserRequest::AsyncAnswer(answer)));
            }
            if req
                .params
                .as_ref()
                .is_some_and(|p| p.get("webQuestionTurnId").is_some())
            {
                return Err(rpc_error(
                    Some(&req.id),
                    -32602,
                    "Invalid question submission.",
                ));
            }
            if req.method == "thread/start" {
                let params = req.params.get_or_insert_with(|| json!({}));
                if params["cwd"].is_null() {
                    params["cwd"] = json!(cwd);
                }
                if params.get("projectId").is_some() {
                    return Ok(Some(BrowserRequest::ProjectStart(req.clone())));
                }
                if let Some(home) = tab.model_launch_home().map(Path::to_path_buf) {
                    tab.prepare_request(req)
                        .map_err(|message| rpc_error(Some(&req.id), -32602, message))?;
                    return Ok(Some(BrowserRequest::ModelStart(req.clone(), home)));
                }
            }
            // Apply the selected daemon session’s folders after validating the browser request.
            if req.method == "thread/fork"
                && tab.account_attached
                && let Some(params) = req.params.as_mut()
                && let Some(thread) = params["threadId"]
                    .as_str()
                    .and_then(|id| tab.permission_thread(id))
            {
                thread
                    .environments
                    .fork_roots
                    .apply(&thread.side_settings, params)
                    .map_err(|message| rpc_error(Some(&req.id), -32602, message))?;
            }
            tab.prepare_request(req)
                .map_err(|message| rpc_error(Some(&req.id), -32602, message))?;
        }
        JSONRPCMessage::Notification(note) if note.method == "web/restart/vote" => {
            #[derive(Deserialize)]
            struct Vote {
                round: u32,
                ready: bool,
            }
            let reason =
                restart_vote_reason(note.params.as_ref().and_then(|p| p["reason"].as_str()));
            return Ok(note
                .params
                .take()
                .and_then(|params| serde_json::from_value::<Vote>(params).ok())
                .map(|vote| {
                    BrowserRequest::RestartVote(
                        vote.round,
                        if vote.ready { Ok(()) } else { Err(reason) },
                    )
                }));
        }
        JSONRPCMessage::Notification(note) if note.method == "web/restart/retry" => {
            return Ok(note
                .params
                .as_ref()
                .and_then(|p| p["round"].as_u64())
                .and_then(|n| u32::try_from(n).ok())
                .map(BrowserRequest::RestartRetry));
        }
        JSONRPCMessage::Notification(note) if note.method == "web/session/watchWriter" => {
            let thread = note
                .params
                .as_ref()
                .and_then(|p| p["threadId"].as_str())
                .and_then(|id| ThreadId::from_string(id).ok());
            return Ok(thread
                .filter(|id| tab.contended_writer == Some(*id))
                .and_then(|thread| Some(BrowserRequest::WatchWriter(thread, tab.home.clone()?))));
        }
        JSONRPCMessage::Notification(note) if note.method == "initialized" => (),
        JSONRPCMessage::Notification(_) => return Ok(None),
        JSONRPCMessage::Response(res) => {
            if !tab
                .pending
                .get(&res.id)
                .is_some_and(|rule| rule.prepare_reply(&mut res.result, tab))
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

fn archive_search_sources(params: &serde_json::Value) -> bool {
    let Some(sources) = params["sourceKinds"].as_array() else {
        return false;
    };
    !sources.is_empty()
        && sources.iter().all(|source| {
            matches!(
                source.as_str(),
                Some("cli" | "vscode" | "exec" | "appServer" | "subAgent")
            )
        })
}

fn allow_client_request(req: &JSONRPCRequest) -> bool {
    let fields: &[&str] = match req.method.as_str() {
        "thread/list"
        | "thread/loaded/list"
        | "thread/turns/list"
        | "thread/items/list"
        | catalog_preview::METHOD
        | "thread/unsubscribe"
        | "thread/read" => return true,
        "thread/start" if req.params.is_none() => return true,
        "thread/start" => {
            if let Some(config) = req.params.as_ref().and_then(|p| p.get("config")) {
                let Some(settings) = config.as_object() else {
                    return false;
                };
                if settings.len() != 1
                    || !matches!(
                        settings
                            .get("model_reasoning_summary")
                            .and_then(serde_json::Value::as_str),
                        Some("auto" | "concise" | "detailed" | "none")
                    )
                {
                    return false;
                }
            }
            if req
                .params
                .as_ref()
                .and_then(|p| p.get("projectId"))
                .is_some_and(|value| !catalog_projects::valid_id(value))
            {
                return false;
            }
            &["cwd", "config", "projectId"]
        }
        "thread/section/move" => {
            let Some(section) = req.params.as_ref().and_then(|p| p.get("sectionId")) else {
                return false;
            };
            if !section.is_null() && section.as_str() != Some(PINNED_THREAD_SECTION_ID) {
                return false;
            }
            if let Some(anchor) = req.params.as_ref().and_then(|p| p.get("beforeThreadId")) {
                let Some(id) = req
                    .params
                    .as_ref()
                    .and_then(|p| p.get("threadId"))
                    .and_then(serde_json::Value::as_str)
                else {
                    return false;
                };
                if section.as_str() != Some(PINNED_THREAD_SECTION_ID)
                    || id.is_empty()
                    || anchor
                        .as_str()
                        .is_none_or(|before| before.is_empty() || before == id)
                {
                    return false;
                }
            }
            &["threadId", "sectionId", "beforeThreadId"]
        }
        "web/threadFileSearch" => &["threadId", "query"],
        "skills/list" => &["cwds"],
        "model/list" => {
            if let Some(value) = req.params.as_ref().and_then(|p| p.get("modelProvider"))
                && !value.is_null()
                && !value
                    .as_str()
                    .is_some_and(|id| !id.trim().is_empty() && !id.chars().any(char::is_control))
            {
                return false;
            }
            &["cursor", "limit", "modelProvider"]
        }
        "review/start" => &["threadId", "target"],
        "account/rateLimits/read" if req.params.is_none() => return true,
        "account/rateLimits/read" => {
            if let Some(id) = req.params.as_ref().and_then(|p| p.get("threadId"))
                && id
                    .as_str()
                    .is_none_or(|s| ThreadId::from_string(s).is_err())
            {
                return false;
            }
            &["threadId"]
        }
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
                if let Some(tier) = req.params.as_ref().and_then(|p| p.get("serviceTier"))
                    && !tier.is_null()
                    && !tier.as_str().is_some_and(|id| {
                        !id.is_empty() && id.trim() == id && !id.chars().any(char::is_control)
                    })
                {
                    return false;
                }
                &["threadId", "model", "effort", "serviceTier"]
            }
        }
        "thread/compact/start" | "thread/readMetadata" => &["threadId"],
        "thread/name/set" => &["threadId", "name"],
        "thread/turns/countByStatus" => &["threadId"],
        "thread/turns/locate" => &["threadId", "turnId"],
        "thread/searchOccurrences" | "thread/searchOccurrences/reverse" => {
            if let Some(role) = req.params.as_ref().and_then(|p| p.get("role"))
                && !role.is_null()
                && !matches!(role.as_str(), Some("user" | "assistant"))
            {
                return false;
            }
            if let Some(turn) = req.params.as_ref().and_then(|params| params.get("turnId"))
                && !turn.is_null()
                && !turn.is_string()
            {
                return false;
            }
            for option in ["caseSensitive", "wholeWord"] {
                if req
                    .params
                    .as_ref()
                    .and_then(|params| params.get(option))
                    .is_some_and(|value| !value.is_boolean())
                {
                    return false;
                }
            }
            &[
                "threadId",
                "searchTerm",
                "cursor",
                "limit",
                "role",
                "turnId",
                "caseSensitive",
                "wholeWord",
            ]
        }
        "thread/images/read" if saved_images::valid_image_request(req) => {
            &["threadId", "turnId", "itemId", "index", "sourceKey"]
        }
        "thread/items/read" => {
            if req
                .params
                .as_ref()
                .and_then(|params| params.get("deferImages"))
                .is_some_and(|value| !value.is_boolean())
            {
                return false;
            }
            &[
                "threadId",
                "turnId",
                "itemIds",
                "deferImages",
                "webItemTypes",
                "webUserSearchItem",
            ]
        }
        "thread/search"
            if req.params.as_ref().is_some_and(|p| {
                p["currentAccountOnly"] == true
                    && p.get("role")
                        .is_none_or(|v| matches!(v.as_str(), Some("user" | "assistant")))
                    && p["searchTerm"]
                        .as_str()
                        .is_some_and(|s| !s.trim().is_empty())
                    && (p["cursor"].is_null()
                        || p["cursor"].as_str().is_some_and(|s| !s.is_empty()))
                    && p.get("cwd")
                        .is_none_or(|cwd| cwd.as_str().is_some_and(catalog_views::valid_directory))
                    && p.get("gitBranch").is_none_or(|branch| {
                        branch.as_str().is_some_and(|name| !name.trim().is_empty())
                    })
                    && [
                        "updatedSince",
                        "updatedBefore",
                        "createdSince",
                        "createdBefore",
                    ]
                    .iter()
                    .all(|key| p[*key].is_null() || p[*key].is_i64())
                    && p.get("archived")
                        .is_none_or(|archived| *archived == true && archive_search_sources(p))
            }) =>
        {
            &[
                "searchTerm",
                "role",
                "cwd",
                "gitBranch",
                "updatedSince",
                "updatedBefore",
                "createdSince",
                "createdBefore",
                "currentAccountOnly",
                "sourceKinds",
                "archived",
                "limit",
                "sortKey",
                "cursor",
            ]
        }
        "thread/archive" | "thread/unarchive" => &["threadId"],
        "thread/fork" => &["threadId", "excludeTurns", "lastTurnId", "beforeTurnId"],
        "thread/queue/add" => &["threadId", "input", "clientUserMessageId"],
        "thread/queue/list" => &["threadId", "limit", "cursor", "watchDuringDrain"],
        "thread/queue/delete" => &["threadId", "queuedSubmissionId"],
        "thread/queue/reorder" => &["threadId", "queuedSubmissionIds"],
        "thread/goal/get" => &["threadId"],
        "thread/backgroundTerminals/list" => &["threadId", "cursor", "limit"],
        "thread/resume" => &["threadId", "excludeTurns", "initialTurnsPage"],
        "turn/start" => &[
            "threadId",
            "input",
            "clientUserMessageId",
            "webQuestionTurnId",
        ],
        "turn/steer" => &[
            "threadId",
            "input",
            "clientUserMessageId",
            "expectedTurnId",
            "webQuestionTurnId",
        ],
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

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ThreadReference {
    thread_id: String,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum CatalogPageBudget {
    StartupBuffer,
    FirstRows,
}

#[derive(Default)]
struct BrowserTab {
    received_message: bool,
    selection_generation: u64,
    statusline_lifetime: Option<tokio::sync::watch::Sender<()>>,
    checkpoint_activity: u64,
    queue_turn_activity: u64,
    catalog_membership: catalog_membership::LoadedSessions,
    catalog_projects_generation: u64,
    interactive_attachment: bool,
    account_attached: bool,
    account_lookup: catalog_membership::AccountLookup,
    daemon_release: Option<(u32, u32, u32, bool)>,
    matching_daemon_build: bool,
    confirmed_agent_parent: Option<agent_parent::Relation>,
    worktree_commands: current_worktree::Commands,
    worktree_page: Option<RequestId>,
    started_here: bool,
    resumed_here: bool,
    restartable_root: bool,
    fresh_terminal: Option<Arc<fresh_terminal::Directory>>,
    terminal_registry: fresh_terminal::Directories,
    terminal_start_generation: u64,
    pending: HashMap<RequestId, ReplyRule>,
    saved_searches: HashSet<RequestId>,
    output_reads: HashMap<RequestId, saved_output::Projection>,
    catalog_message_excerpts: HashMap<RequestId, Vec<String>>,
    catalog_item_pages: catalog_preview::FirstItemPages,
    catalog_worktree: current_worktree::CatalogPreview,
    requested_catalog_items: bool,
    initial_opening: Option<InitialOpening>,
    requested_catalog_pages: bool,
    catalog_page_budget: Option<CatalogPageBudget>,
    requested_idle_restart: bool,
    catalog_refreshes: HashSet<RequestId>,
    requested_drain: bool,
    supports_drain: bool,
    requested_catalog_excerpts: bool,
    requested_catalog_gzip: bool,
    requested_item_types: bool,
    requested_binary_prompt_files: bool,
    requested_queue_preview: bool,
    requested_model_summary: bool,
    queue_previews: HashMap<RequestId, ThreadScope>,
    requested_user_search_edits: bool,
    requested_ringing_terminal_views: bool,
    requested_archive_occurrences: bool,
    requested_catalog_occurrence_search: bool,
    requested_turn_location: bool,
    requested_side_link_open: bool,
    requested_side_opening_reply: bool,
    requested_side_resume: bool,
    requested_saved_opening: bool,
    requested_archive_preview: bool,
    requested_model_launch: bool,
    default_ticket: Option<model_defaults::Ticket>,
    goal_reads: HashMap<RequestId, (String, u64)>,
    terminal_reads: HashMap<RequestId, (String, u64)>,
    mcp_inventory_reads: HashMap<RequestId, (String, u64)>,
    readable_selection: bool,
    goal_owner: Option<String>,
    opening: Option<RequestId>,
    initializing: Option<RequestId>,
    context_lifetime: Option<tokio::sync::oneshot::Receiver<()>>,
    reading: Option<(RequestId, String)>,
    read_state: Option<ThreadReadState>,
    receipt_query: Option<RequestId>,
    resume_selection: Option<String>,
    contended_writer: Option<ThreadId>,
    saved_writer_retry: Option<SavedWriterRetry>,
    drain_queue_selection: Option<ThreadId>,
    home: Option<PathBuf>,
    thread: Option<ThreadDirectory>,
    search_token: Option<String>,
    temporary_owner: Option<(String, String)>,
}

struct SavedWriterRetry {
    receipt: Option<ThreadReadState>,
    commands: current_worktree::Commands,
}

#[derive(Default, Deserialize)]
#[serde(from = "serde_json::Value")]
enum ForkWorkspaceRoots {
    #[default]
    TopLevel,
    Local(Vec<String>),
    Unavailable,
    Invalid,
}

impl From<serde_json::Value> for ForkWorkspaceRoots {
    fn from(value: serde_json::Value) -> Self {
        if value.is_null() {
            return Self::TopLevel;
        }
        let Some(environments) = value.as_array() else {
            return Self::Invalid;
        };
        if environments.is_empty() {
            return Self::Local(Vec::new());
        }
        let mut local = environments
            .iter()
            .filter(|env| env["environmentId"] == codex_exec_server::LOCAL_ENVIRONMENT_ID);
        let Some(environment) = local.next() else {
            return Self::Unavailable;
        };
        if local.next().is_some() {
            return Self::Invalid;
        }
        match environment
            .get("runtimeWorkspaceRoots")
            .filter(|roots| !roots.is_null())
        {
            Some(roots) => serde_json::from_value(roots.clone()).map_or(Self::Invalid, Self::Local),
            None => Self::Invalid,
        }
    }
}

impl ForkWorkspaceRoots {
    fn update(&mut self, settings: &serde_json::Value, cwd_changed: bool) {
        if let Some(environments) = settings.get("environments").filter(|v| !v.is_null()) {
            *self = Self::from(environments.clone());
        } else if let Some(flat) = settings.get("runtimeWorkspaceRoots") {
            // A flat update identifies the primary environment on legacy daemons.
            if !matches!(self, Self::TopLevel) || flat.is_null() {
                *self = Self::Unavailable;
            } else if !flat
                .as_array()
                .is_some_and(|roots| roots.iter().all(serde_json::Value::is_string))
            {
                *self = Self::Invalid;
            }
        } else if cwd_changed || settings.get("environments").is_some() {
            *self = Self::Unavailable;
        }
    }

    fn apply(
        &self,
        settings: &side::ParentSettings,
        params: &mut serde_json::Value,
    ) -> Result<(), &'static str> {
        const INVALID: &str = "The source session reported invalid workspace folders.";
        let roots = match self {
            Self::TopLevel => settings.runtime_workspace_roots.as_deref(),
            Self::Local(roots) => Some(roots.as_slice()),
            Self::Unavailable => None,
            Self::Invalid => return Err(INVALID),
        };
        if let Some(roots) = roots {
            if roots
                .iter()
                .any(|root| root.is_empty() || root.contains('\0'))
            {
                return Err(INVALID);
            }
            params["runtimeWorkspaceRoots"] = json!(roots);
        }
        Ok(())
    }
}

#[derive(Deserialize)]
#[serde(from = "serde_json::Value")]
struct ThreadEnvironments {
    fork_roots: ForkWorkspaceRoots,
    checkout: WorktreeDirectory,
}

#[derive(Default, PartialEq, Eq)]
enum WorktreeDirectory {
    #[default]
    Session,
    Local(PathBuf),
    Unavailable,
}

impl Default for ThreadEnvironments {
    fn default() -> Self {
        Self::from(serde_json::Value::Null)
    }
}

impl From<serde_json::Value> for ThreadEnvironments {
    fn from(value: serde_json::Value) -> Self {
        let checkout = match value.as_array().map(Vec::as_slice) {
            None if value.is_null() => WorktreeDirectory::Session,
            Some([]) => WorktreeDirectory::Session,
            Some([env]) if env["environmentId"] == codex_exec_server::LOCAL_ENVIRONMENT_ID => {
                match env.get("cwd").and_then(serde_json::Value::as_str) {
                    Some(path) if Path::new(path).is_absolute() => {
                        WorktreeDirectory::Local(path.into())
                    }
                    None => WorktreeDirectory::Session,
                    _ => WorktreeDirectory::Unavailable,
                }
            }
            _ => WorktreeDirectory::Unavailable,
        };
        Self {
            checkout,
            fork_roots: value.into(),
        }
    }
}

#[derive(Deserialize)]
struct ThreadDirectory {
    #[serde(skip)]
    side_settings: side::ParentSettings,
    #[serde(skip)]
    collaboration_mode: Option<String>,
    #[serde(default)]
    environments: ThreadEnvironments,
    #[serde(rename = "historyMode")]
    history_mode: Option<String>,
    #[serde(rename = "canAcceptDirectInput")]
    direct_input: Option<bool>,
    #[serde(default)]
    ephemeral: bool,
    #[serde(rename = "attachedToThreadId")]
    attached_to: Option<String>,
    #[serde(rename = "threadSource")]
    source: Option<String>,
    #[serde(rename = "source")]
    agent_source: Option<serde_json::Value>,
    #[serde(rename = "parentThreadId")]
    claimed_parent: Option<serde_json::Value>,
    id: String,
    path: Option<PathBuf>,
    model: Option<String>,
    cwd: PathBuf,
}

#[derive(Deserialize)]
struct ThreadViewReply<'a> {
    #[serde(borrow)]
    result: ThreadView<'a>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ThreadView<'a> {
    #[serde(borrow)]
    initial_turns_page: Option<&'a serde_json::value::RawValue>,
    collaboration_mode: Option<serde_json::Value>,
    runtime_workspace_roots: Option<Vec<String>>,
    service_tier: Option<String>,
    thread: ThreadDirectory,
    model: Option<String>,
    cwd: Option<PathBuf>,
    read_state: Option<ThreadReadState>,
}

const TERMINAL_REQUEST_PREFIX: &str = "web-background-list:";

fn prefixed_browser_id(wire_id: &RequestId, prefix: &str) -> Option<RequestId> {
    let RequestId::String(wire_id) = wire_id else {
        return None;
    };
    serde_json::from_str(wire_id.strip_prefix(prefix)?).ok()
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct InitialOpening {
    thread_id: ThreadId,
    preview: bool,
}

impl BrowserTab {
    fn supports_saved_opening_resume(&self) -> bool {
        self.requested_saved_opening && self.daemon_release >= Some((0, 178, 0, true))
    }

    fn supports_catalog_boot(&self) -> bool {
        self.daemon_release >= Some((0, 180, 0, false))
    }

    fn restart_blocker(&self, temporary: bool) -> Option<(&'static str, &'static str)> {
        if self.initializing.is_some() || self.home.is_none() {
            return Some(("a browser connection is initializing", "opening"));
        }
        if !self.requested_idle_restart {
            return Some((
                "a browser connection does not support managed updates",
                "session",
            ));
        }
        if self.opening.is_some() || self.reading.is_some() || self.resume_selection.is_some() {
            return Some(("a browser tab is opening a session", "opening"));
        }
        if !self.pending.is_empty() {
            return Some(("a browser tab has a pending request", "request"));
        }
        if temporary
            || self.temporary_owner.is_some()
            || self.thread.as_ref().is_some_and(|thread| {
                thread.ephemeral
                    || thread.attached_to.as_ref().is_some_and(|parent| {
                        parent == &thread.id
                            || !self.interactive_attachment
                            || !self.account_attached
                            || thread.direct_input != Some(true)
                            || !self.requested_side_link_open
                            || self.account_lookup != catalog_membership::AccountLookup::Indexed
                    })
            })
        {
            return Some(("a browser tab has a side or temporary session open", "side"));
        }
        if self.thread.as_ref().is_some_and(|thread| {
            !self.restartable_root
                || !self.owns_readable_thread(&thread.id)
                || thread.path.is_none()
        }) {
            return Some((
                "a browser tab has a session that cannot yet be reopened",
                "unsaved",
            ));
        }
        None
    }

    fn interrupted_read_id(&mut self, wire_id: &RequestId) -> Option<RequestId> {
        if let Some(id) = prefixed_browser_id(wire_id, TERMINAL_REQUEST_PREFIX) {
            self.terminal_reads.remove(&id);
            Some(id)
        } else if let Some((id, _)) = model_summary::key(wire_id) {
            Some(id)
        } else if let Some(id) = prefixed_browser_id(wire_id, queue_preview::PREFIX) {
            self.queue_previews.remove(&id);
            Some(id)
        } else if let Some(id) = prefixed_browser_id(wire_id, mcp_inventory::PREFIX) {
            self.mcp_inventory_reads.remove(&id);
            Some(id)
        } else {
            self.catalog_message_excerpts.remove(wire_id);
            self.catalog_item_pages
                .interrupted(wire_id)
                .or_else(|| catalog_preview::browser_id(wire_id).map(|(id, _)| id))
        }
    }

    fn owns_readable_thread(&self, id: &str) -> bool {
        self.readable_selection
            && self.readable_thread(id).is_some_and(|thread| {
                if thread.ephemeral {
                    self.temporary_owner
                        .as_ref()
                        .is_some_and(|(child, _)| child == id)
                } else {
                    thread.attached_to.is_some() == (thread.source.as_deref() == Some(side::SOURCE))
                }
            })
    }

    fn terminal_response(&mut self, text: &str) -> Option<String> {
        if self.terminal_reads.is_empty() {
            return None;
        }
        let envelope: DaemonEnvelope<'_> = serde_json::from_str(text).ok()?;
        if envelope.method.is_some() {
            return None;
        }
        let id = prefixed_browser_id(&envelope.id?, TERMINAL_REQUEST_PREFIX)?;
        let (owner, generation) = self.terminal_reads.remove(&id)?;
        if generation != self.selection_generation || !self.owns_readable_thread(&owner) {
            return Some(rpc_error(
                Some(&id),
                -32602,
                "The selected session changed.",
            ));
        }
        #[derive(Deserialize)]
        struct Reply {
            result: ThreadBackgroundTerminalsListResponse,
        }
        match serde_json::from_str::<Reply>(text) {
            Ok(reply) => Some(json!({"id": id, "result": reply.result}).to_string()),
            Err(_) => {
                let reply: serde_json::Value = serde_json::from_str(text).unwrap_or_default();
                let error = &reply["error"];
                let mut code = error["code"].as_i64().unwrap_or(-32603);
                if code == -32600
                    && error["message"].as_str().is_some_and(|message| {
                        message.starts_with(
                            "Invalid request: unknown variant `thread/backgroundTerminals/list`",
                        )
                    })
                {
                    code = -32601;
                }
                Some(rpc_error(
                    Some(&id),
                    code,
                    "Background commands unavailable.",
                ))
            }
        }
    }

    fn shows_goal(&self, thread_id: &str) -> bool {
        self.goal_owner.as_deref() == Some(thread_id) && self.readable_thread(thread_id).is_some()
    }

    fn goal_response(&mut self, text: &str) -> Option<String> {
        if self.goal_reads.is_empty() {
            return None;
        }
        let envelope: DaemonEnvelope<'_> = serde_json::from_str(text).ok()?;
        if envelope.method.is_some() {
            return None;
        }
        let id = envelope.id?;
        let (owner, generation) = self.goal_reads.remove(&id)?;
        let current = generation == self.selection_generation && self.shows_goal(&owner);
        // Resolve obsolete reads without exposing an old objective or leaving a pending browser request.
        if !current {
            return Some(json!({"id":id,"result":{"goal":null}}).to_string());
        }
        let reply = serde_json::from_str::<serde_json::Value>(text).ok()?;
        if let Some(code) = reply["error"]["code"].as_i64() {
            return Some(rpc_error(Some(&id), code, "Session goal unavailable."));
        }
        let goal = reply["result"]
            .get("goal")
            .and_then(|value| serde_json::from_value::<Option<ThreadGoal>>(value.clone()).ok());
        match goal {
            Some(goal) if goal.as_ref().is_none_or(|g| g.thread_id == owner) => {
                let can_manage = goal_actions::writable(self, &owner);
                let goal = goal.map(goal_actions::browser_goal);
                Some(json!({"id":id,"result":{"goal":goal,"canManage":can_manage}}).to_string())
            }
            _ => Some(rpc_error(Some(&id), -32603, "Session goal unavailable.")),
        }
    }
    fn readable_thread(&self, id: &str) -> Option<&ThreadDirectory> {
        self.thread.as_ref().filter(|t| {
            self.opening.is_none()
                && self.resume_selection.is_none()
                && t.id == id
                && t.cwd.is_absolute()
        })
    }
    fn side_read_parent(&self) -> Option<&str> {
        let thread = self.thread.as_ref()?;
        if !self.owns_readable_thread(&thread.id) {
            return None;
        }
        if let Some((child, parent)) = &self.temporary_owner
            && &thread.id == child
        {
            return Some(parent);
        }
        if let Some(parent) = &thread.attached_to {
            return (thread.source.as_deref() == Some(side::SOURCE)).then_some(parent.as_str());
        }
        Some(&thread.id)
    }
    fn side_parent(&self) -> Option<&str> {
        if self.interactive_attachment && self.account_attached {
            self.side_read_parent()
        } else {
            None
        }
    }
    fn permission_thread(&self, id: &str) -> Option<&ThreadDirectory> {
        self.thread.as_ref().filter(|t| {
            self.interactive_attachment
                && self.opening.is_none()
                && t.direct_input == Some(true)
                && t.id == id
                && t.cwd.is_absolute()
        })
    }

    fn model_launch_home(&self) -> Option<&Path> {
        if self.requested_model_launch && self.daemon_release >= Some((0, 178, 0, true)) {
            self.home.as_deref()
        } else {
            None
        }
    }

    fn model_settings_thread(&self, id: &str) -> Option<&ThreadDirectory> {
        // 0.133.0 supports both thread-scoped feature reads and persisted tier updates.
        if !self.account_attached || self.daemon_release < Some((0, 133, 0, true)) {
            return None;
        }
        self.permission_thread(id)
    }

    fn invalidate_selection(&mut self) {
        self.queue_previews.clear();
        self.drain_queue_selection = None;
        self.worktree_page = None;
        self.worktree_commands = Default::default();
        self.contended_writer = None;
        self.saved_writer_retry = None;
        self.statusline_lifetime = None;
        self.selection_generation += 1;
        self.confirmed_agent_parent = None;
        self.readable_selection = false;
        self.account_attached = false;
        self.started_here = false;
        self.resumed_here = false;
        self.restartable_root = false;
        self.default_ticket = None;
        self.fresh_terminal = None;
        self.goal_owner = None;
        self.pending
            .retain(|_, rule| !matches!(rule, ReplyRule::Elicitation { .. }));
    }

    fn check_fork_boundary(&self, params: &serde_json::Value) -> Result<(), &'static str> {
        let before = params.get("beforeTurnId");
        if before.is_some() && params.get("lastTurnId").is_some() {
            return Err("Choose only one fork boundary.");
        }
        if before.is_some() && self.daemon_release < Some((0, 145, 0, true)) {
            return Err("This Codex daemon does not support forking before a turn.");
        }
        if self.daemon_release < Some((0, 143, 0, true)) {
            return Err("This Codex daemon does not support forking through a turn.");
        }
        if !before
            .unwrap_or(&params["lastTurnId"])
            .as_str()
            .is_some_and(|id| {
                !id.trim().is_empty() && id.len() <= 512 && !id.chars().any(char::is_control)
            })
            || params.get("excludeTurns").is_some_and(|v| !v.is_boolean())
        {
            return Err("Invalid fork parameters.");
        }
        let owner = params["threadId"].as_str().unwrap_or_default();
        if !ThreadId::from_string(owner).is_ok_and(|id| id.to_string() == owner) {
            return Err("Invalid fork session ID.");
        }
        const SELECT_MAIN: &str = "Open a writable main session before forking through a turn.";
        let thread = self.permission_thread(owner).ok_or(SELECT_MAIN)?;
        if !self.account_attached
            || thread.ephemeral
            || thread.attached_to.is_some()
            || thread.source.as_deref() == Some(side::SOURCE)
            || self
                .temporary_owner
                .as_ref()
                .is_some_and(|(child, _)| child == owner)
        {
            return Err(SELECT_MAIN);
        }
        match thread.history_mode.as_deref() {
            None | Some("legacy") => Ok(()),
            Some("paginated") if self.daemon_release >= Some((0, 146, 0, true)) => Ok(()),
            _ => Err("This Codex daemon does not support forking this session through a turn."),
        }
    }

    fn prepare_boot_catalog_page(&mut self, req: &mut JSONRPCRequest) -> Result<(), &'static str> {
        self.prepare_request(req)?;
        if let Some(budget) = self.catalog_page_budget
            && self.matching_daemon_build
        {
            // The inline reader shares its 1 MiB buffer between recent rows, pins and other frames.
            let params = req
                .params
                .as_mut()
                .expect("boot catalog request has parameters");
            params["maxPageBytes"] = ((1_u32 << 20) / 3).into();
            params["allowGzip"] = self.requested_catalog_gzip.into();
            if budget == CatalogPageBudget::FirstRows {
                params["allowOversizedFirstPage"] = true.into();
            }
            req.method = "thread/list/compressed".into();
        }
        Ok(())
    }

    fn prepare_request(&mut self, req: &mut JSONRPCRequest) -> Result<(), &'static str> {
        self.catalog_item_pages.prepare(
            req,
            self.temporary_owner.as_ref().map(|(id, _)| id.as_str()),
        )?;
        if catalog_preview::prepare(
            req,
            &mut self.catalog_message_excerpts,
            self.matching_daemon_build,
        )? && self.matching_daemon_build
            && let Some(params) = req.params.as_mut()
        {
            params["omitAudioData"] = true.into();
        }
        let params = req.params.as_ref();
        let thread_id = params.and_then(|p| p["threadId"].as_str());
        match req.method.as_str() {
            "thread/settings/update" if params.is_some_and(|p| p.get("serviceTier").is_some()) => {
                if thread_id
                    .and_then(|id| self.model_settings_thread(id))
                    .is_none()
                {
                    return Err("Select a writable session to change its service tier.");
                }
            }
            "account/rateLimits/read" => {
                if let Some(id) = thread_id {
                    if self.daemon_release < Some((0, 175, 0, true)) {
                        return Err("This daemon does not support thread-specific usage reads.");
                    }
                    if !self.account_attached || !self.owns_readable_thread(id) {
                        return Err("Open a loaded session before reading its usage limits.");
                    }
                }
            }
            "thread/search" if self.daemon_release >= Some((0, 171, 0, true)) => {
                self.saved_searches.insert(req.id.clone());
            }
            "thread/list" if self.requested_idle_restart => {
                self.catalog_refreshes.insert(req.id.clone());
            }
            "thread/loaded/list" => {
                if self.requested_idle_restart {
                    self.catalog_refreshes.insert(req.id.clone());
                }
                self.catalog_membership.listing(req);
            }
            "thread/backgroundTerminals/list" => {
                let params: ThreadBackgroundTerminalsListParams =
                    serde_json::from_value(req.params.clone().ok_or("Missing list parameters.")?)
                        .map_err(|_| "Invalid background command list parameters.")?;
                if !self.owns_readable_thread(&params.thread_id) {
                    return Err("Open the selected session to list its background commands.");
                }
                if params.cursor.as_deref().is_some_and(str::is_empty)
                    || params
                        .limit
                        .is_some_and(|limit| !(1..=100).contains(&limit))
                {
                    return Err("Invalid background command page.");
                }
                if self.terminal_reads.len() >= 16 {
                    return Err("Too many pending background command reads.");
                }
                // An omitted native limit returns every terminal in this session.
                req.params.as_mut().expect("validated parameters")["limit"] =
                    json!(params.limit.unwrap_or(100));
                self.terminal_reads.insert(
                    req.id.clone(),
                    (params.thread_id, self.selection_generation),
                );
                req.id = RequestId::String(format!("{TERMINAL_REQUEST_PREFIX}{}", json!(req.id)));
            }
            "thread/goal/get" => {
                let owner = thread_id
                    .and_then(|id| self.readable_thread(id))
                    .ok_or("Open this session to read its goal.")?
                    .id
                    .clone();
                if self
                    .temporary_owner
                    .as_ref()
                    .is_some_and(|(id, _)| id == &owner)
                {
                    return Err("Session goals are unavailable for temporary side conversations.");
                }
                if self
                    .goal_reads
                    .values()
                    .any(|(_, generation)| *generation == self.selection_generation)
                    || self.goal_reads.contains_key(&req.id)
                {
                    return Err("A session goal read is already pending.");
                }
                self.goal_owner = Some(owner.clone());
                self.goal_reads
                    .insert(req.id.clone(), (owner, self.selection_generation));
            }
            "thread/resume" | "thread/start" | "thread/fork" => {
                if req.method == "thread/fork"
                    && let Some(params) = params.filter(|p| {
                        p.get("lastTurnId").is_some() || p.get("beforeTurnId").is_some()
                    })
                {
                    self.check_fork_boundary(params)?;
                }
                let retrying = req.method == "thread/resume"
                    && thread_id.is_some_and(|id| {
                        self.contended_writer
                            .is_some_and(|writer| writer.to_string() == id)
                            && self.owns_readable_thread(id)
                    });
                let receipt = self.read_state.take();
                let saved = retrying.then(|| SavedWriterRetry {
                    receipt,
                    commands: std::mem::take(&mut self.worktree_commands),
                });
                self.receipt_query = None;
                let parent_visit = self.confirmed_agent_parent.filter(|r| {
                    req.method == "thread/resume"
                        && thread_id.is_some_and(|id| id == r.parent_thread_id.to_string())
                        && self.readable_thread(&r.thread_id.to_string()).is_some()
                });
                self.invalidate_selection();
                self.saved_writer_retry = saved;
                self.confirmed_agent_parent = parent_visit;
                // An account change while this request is in flight invalidates its attachment.
                self.account_attached = true;
                self.readable_selection = true;
                self.interactive_attachment = false;
                self.context_lifetime = None;
                self.opening = Some(req.id.clone());
                self.reading = None;
                self.started_here = req.method == "thread/start";
                self.resumed_here = req.method == "thread/resume";
                self.restartable_root =
                    matches!(req.method.as_str(), "thread/resume" | "thread/fork");
                if self.started_here {
                    self.terminal_start_generation = self.terminal_registry.generation();
                }
                self.resume_selection = (req.method == "thread/resume")
                    .then(|| thread_id.map(str::to_owned))
                    .flatten();
            }
            "thread/turns/list"
                if thread_id.is_some_and(|id| self.owns_readable_thread(id))
                    && params.is_some_and(|p| {
                        p["cursor"].is_null()
                            && p["sortDirection"] == "desc"
                            && p["itemsView"] == "full"
                    })
                    && self.worktree_commands.is_empty() =>
            {
                self.worktree_page = Some(req.id.clone());
            }
            "thread/read"
                if self.opening.is_none()
                    && let Some(id) = thread_id
                    && (self.resume_selection.as_deref() == Some(id)
                        || (self.contended_writer.is_some()
                            && self.readable_thread(id).is_some())) =>
            {
                self.reading = Some((req.id.clone(), id.to_owned()));
            }
            "thread/read" | "thread/readMetadata"
                if self.interactive_attachment
                    && self
                        .thread
                        .as_ref()
                        .is_some_and(|t| Some(t.id.as_str()) == thread_id) =>
            {
                self.receipt_query = Some(req.id.clone());
            }
            "thread/unsubscribe" => {
                if self
                    .thread
                    .as_ref()
                    .is_some_and(|t| Some(t.id.as_str()) == thread_id)
                {
                    self.invalidate_selection();
                    self.interactive_attachment = false;
                    self.thread = None;
                    self.context_lifetime = None;
                    self.read_state = None;
                    self.receipt_query = None;
                }
                if self.resume_selection.as_deref() == thread_id {
                    self.readable_selection = false;
                    self.opening = None;
                    self.resume_selection = None;
                    self.reading = None;
                }
            }
            "thread/queue/reorder" => {
                if !self.interactive_attachment
                    || self.opening.is_some()
                    || self.thread.as_ref().is_none_or(|thread| {
                        Some(thread.id.as_str()) != thread_id || thread.direct_input == Some(false)
                    })
                {
                    return Err("Open a writable session before reordering its queue.");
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
        if req.method == "thread/list" && self.requested_catalog_gzip && self.matching_daemon_build
        {
            req.method = "thread/list/compressed".into();
        }
        if let Some(projection) = saved_output::Projection::take(req, self.matching_daemon_build)? {
            self.output_reads.insert(req.id.clone(), projection);
        }
        Ok(())
    }

    fn observe_directory(&mut self, envelope: &DaemonEnvelope<'_>, text: &str) {
        if envelope.method == Some("turn/completed")
            && !self.restartable_root
            && self.interactive_attachment
            && let Some(thread) = &self.thread
            && thread.path.is_some()
            && !thread.ephemeral
            && thread.attached_to.is_none()
            && serde_json::from_str::<WithParams<ThreadReference>>(text)
                .is_ok_and(|note| note.params.thread_id == thread.id)
        {
            // A new thread's path can be allocated before its first turn materializes it.
            self.restartable_root = true;
        }
        if matches!(
            envelope.method,
            Some("turn/started" | "thread/queue/changed" | "thread/reverted")
        ) && let Some(thread) = &self.thread
            && serde_json::from_str::<WithParams<ThreadReference>>(text)
                .is_ok_and(|note| note.params.thread_id == thread.id)
        {
            if envelope.method == Some("thread/reverted") {
                self.worktree_page = None;
                self.worktree_commands = Default::default();
            }
            self.checkpoint_activity = self.checkpoint_activity.wrapping_add(1);
            if envelope.method != Some("thread/queue/changed") {
                self.queue_turn_activity = self.queue_turn_activity.wrapping_add(1);
            }
        }
        if envelope.method == Some("thread/readState/changed") {
            if self.interactive_attachment
                && let Ok(note) =
                    serde_json::from_str::<WithParams<ThreadReadStateChangedNotification>>(text)
                && self
                    .thread
                    .as_ref()
                    .is_some_and(|t| t.id == note.params.thread_id)
            {
                self.read_state = Some(note.params.read_state);
                self.receipt_query = None;
            }
        } else if envelope.method.is_none()
            && envelope.id.is_some()
            && self.receipt_query == envelope.id
        {
            self.receipt_query = None;
            if let Ok(reply) = serde_json::from_str::<ThreadViewReply<'_>>(text)
                && self
                    .thread
                    .as_ref()
                    .is_some_and(|t| t.id == reply.result.thread.id)
            {
                self.read_state = reply.result.read_state;
            }
        } else if envelope.method.is_none()
            && envelope.id.is_some()
            && self.initializing == envelope.id
        {
            self.initializing = None;
            if let Ok(reply) = serde_json::from_str::<serde_json::Value>(text) {
                self.daemon_release = catalog_membership::daemon_release(&reply["result"]);
                self.matching_daemon_build = BuildInfo::get().git_commit().is_some_and(|commit| {
                    reply["result"]["buildCommit"].as_str() == Some(commit.as_str())
                });
                self.account_lookup = catalog_membership::account_lookup(&reply["result"]);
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
            let attached = self.opening == envelope.id;
            let expected_id = if attached {
                self.opening = None;
                self.resume_selection.clone()
            } else {
                self.reading.take().map(|(_, id)| id)
            };
            let retry = self.saved_writer_retry.take();
            // Read selection metadata and command directories from the attached turn page.
            if let Ok(ThreadViewReply { result }) = serde_json::from_str(text)
                && expected_id.is_none_or(|id| id == result.thread.id)
            {
                self.resume_selection = None;
                self.read_state = result.read_state;
                let mut thread = result.thread;
                thread.side_settings = side::ParentSettings {
                    runtime_workspace_roots: result.runtime_workspace_roots,
                    service_tier: result.service_tier,
                };
                thread.collaboration_mode = result
                    .collaboration_mode
                    .and_then(|m| m["mode"].as_str().map(str::to_owned));
                if result.model.is_some() {
                    thread.model = result.model;
                }
                if let Some(cwd) = result.cwd {
                    thread.cwd = cwd;
                }
                self.account_attached &= attached;
                self.interactive_attachment = attached;
                let page = result
                    .initial_turns_page
                    .and_then(|raw| serde_json::from_str(raw.get()).ok());
                self.worktree_commands = current_worktree::initial_commands(page, &thread.id);
                self.thread = Some(thread);
            } else if let Some(id) = &self.resume_selection {
                if attached
                    && self.account_attached
                    && let Ok(reply) =
                        serde_json::from_str::<codex_app_server_protocol::JSONRPCError>(text)
                {
                    let busy =
                        reply.error.message == format!("thread {id} already has an active writer");
                    if busy || (retry.is_some() && reply.error.code == -32001) {
                        self.contended_writer = ThreadId::from_string(id).ok();
                        if let Some(saved) = retry {
                            self.read_state = saved.receipt;
                            self.worktree_commands = saved.commands;
                            self.account_attached = false;
                            self.resume_selection = None;
                        }
                    } else if reply.error.data.as_ref().is_some_and(|data| {
                        data["reason"] == "serverShuttingDown" && data["queueDuringDrain"] == true
                    }) {
                        self.drain_queue_selection = ThreadId::from_string(id).ok();
                    }
                }
            } else {
                self.readable_selection = false;
            }
        } else if matches!(
            envelope.method,
            Some("thread/archived" | "thread/deleted" | "thread/closed")
        ) && let Ok(note) = serde_json::from_str::<WithParams<serde_json::Value>>(text)
        {
            let id = note.params["threadId"].as_str();
            if matches!(envelope.method, Some("thread/archived" | "thread/deleted"))
                && self.catalog_worktree.thread.as_deref() == id
            {
                self.catalog_worktree.thread = None;
            }
            if matches!(envelope.method, Some("thread/archived" | "thread/deleted"))
                && self.confirmed_agent_parent.is_some_and(|r| {
                    id.is_some_and(|id| {
                        id == r.thread_id.to_string() || id == r.parent_thread_id.to_string()
                    })
                })
            {
                self.confirmed_agent_parent = None;
            }
            if matches!(envelope.method, Some("thread/archived" | "thread/deleted"))
                && let (Some(id), Some(thread)) = (id, &self.thread)
                && (thread.attached_to.as_deref() == Some(id)
                    || self
                        .temporary_owner
                        .as_ref()
                        .is_some_and(|(child, parent)| child == &thread.id && parent == id))
            {
                self.readable_selection = false;
            }
            if id.is_some() && self.resume_selection.as_deref() == id {
                self.readable_selection = false;
                self.opening = None;
                self.reading = None;
                self.resume_selection = None;
            }
            if self
                .thread
                .as_ref()
                .is_some_and(|thread| Some(thread.id.as_str()) == id)
            {
                self.read_state = None;
                self.receipt_query = None;
                self.interactive_attachment = false;
                self.invalidate_selection();
            }
        } else if envelope.method == Some("thread/settings/updated")
            && let Some(thread) = self.thread.as_mut()
            && let Ok(note) = serde_json::from_str::<WithParams<serde_json::Value>>(text)
            && note.params["threadId"].as_str() == Some(thread.id.as_str())
        {
            let settings = &note.params["threadSettings"];
            let cwd_changed = settings["cwd"]
                .as_str()
                .is_some_and(|cwd| thread.cwd != Path::new(cwd));
            let environment_changed =
                if let Some(envs) = settings.get("environments").filter(|v| !v.is_null()) {
                    let updated = ThreadEnvironments::from(envs.clone());
                    let changed = thread.environments.checkout != updated.checkout;
                    thread.environments = updated;
                    changed
                } else {
                    thread.environments.fork_roots.update(settings, cwd_changed);
                    false
                };
            if environment_changed || cwd_changed {
                self.saved_writer_retry = None;
                self.worktree_page = None;
                self.worktree_commands = Default::default();
                self.selection_generation += 1;
            }
            thread.side_settings.update(settings);
            if let Some(mode) = settings.get("collaborationMode") {
                thread.collaboration_mode = mode["mode"].as_str().map(str::to_owned);
            }
            if let Some(cwd) = settings["cwd"].as_str() {
                if cwd_changed {
                    self.fresh_terminal = None;
                }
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
    Elicitation {
        owner: String,
        generation: u64,
        kind: elicitation::Kind,
    },
}

impl ReplyRule {
    fn prepare_reply(&self, result: &mut serde_json::Value, tab: &BrowserTab) -> bool {
        match self {
            Self::Ordinary => true,
            Self::Elicitation {
                owner,
                generation,
                kind,
            } => {
                *generation == tab.selection_generation
                    && tab.permission_thread(owner).is_some()
                    && kind.prepare_reply(result)
            }
            Self::HumanCommand(choices) => result.as_object().is_some_and(|object| {
                object.len() == 1
                    && object
                        .get("decision")
                        .and_then(|value| value.as_str())
                        .is_some_and(|value| choices.contains(&value))
            }),
        }
    }

    fn for_elicitation(wire: &serde_json::Value, tab: &BrowserTab) -> Option<Self> {
        let params: McpServerElicitationRequestParams =
            serde_json::from_value(wire.get("params")?.clone()).ok()?;
        if params.server_name.trim().is_empty() {
            return None;
        }
        // The built-in connector uses native verification and approval flows.
        if params.server_name == "codex_apps" && params.environment_id.is_none() {
            return None;
        }
        tab.permission_thread(&params.thread_id)?;
        Some(Self::Elicitation {
            owner: params.thread_id,
            generation: tab.selection_generation,
            kind: elicitation::Kind::from_request(
                params.request,
                &wire["params"]["requestedSchema"],
            )?,
        })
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

fn workspace_routing_ready(params: &serde_json::Value) -> bool {
    params["reason"].as_str() == Some("workspaceRoutingReady")
}

// Only well-formed notifications with no relay work may leave a restart round untouched.
fn unrelated_restart_notification(
    text: &str,
    envelope: &DaemonEnvelope<'_>,
    tab: &BrowserTab,
) -> bool {
    if envelope.id.is_some() {
        return false;
    }
    match envelope.method {
        Some("fs/changed") => {
            serde_json::from_str::<WithParams<FsChangedNotification>>(text).is_ok()
        }
        Some("thread/goal/updated") => serde_json::from_str::<
            WithParams<ThreadGoalUpdatedNotification>,
        >(text)
        .is_ok_and(|note| {
            note.params.goal.thread_id == note.params.thread_id
                && !tab.shows_goal(&note.params.thread_id)
        }),
        Some("thread/goal/cleared") => {
            serde_json::from_str::<WithParams<ThreadGoalClearedNotification>>(text)
                .is_ok_and(|note| !tab.shows_goal(&note.params.thread_id))
        }
        _ => false,
    }
}

fn initial_catalog_pages() -> [JSONRPCRequest; 2] {
    [
        ("web-boot-catalog-0", 26, "recency_at", "desc"),
        ("web-boot-catalog-1", 100, "section_position", "asc"),
    ]
    .map(|(id, limit, sort, direction)| {
        let mut params = json!({
            "sourceKinds":["interactive","exec","appServer","subAgent"],
            "cursor":null,"modelProviders":[],"currentAccountOnly":true,"useStateDbOnly":true,
            "limit":limit,"sortKey":sort,"sortDirection":direction,
        });
        if sort == "section_position" {
            params["sectionId"] = PINNED_THREAD_SECTION_ID.into();
        }
        JSONRPCRequest {
            id: RequestId::String(id.into()),
            method: "thread/list".into(),
            params: Some(params),
            trace: None,
        }
    })
}

fn browser_daemon_message<'a>(
    text: &'a str,
    tab: &mut BrowserTab,
    main_connection: bool,
) -> Option<Cow<'a, str>> {
    browser_daemon_envelope(text, tab, main_connection, serde_json::from_str(text).ok()?)
}

fn browser_daemon_envelope<'a>(
    text: &'a str,
    tab: &mut BrowserTab,
    main_connection: bool,
    envelope: DaemonEnvelope<'_>,
) -> Option<Cow<'a, str>> {
    if matches!(
        envelope.method,
        Some(
            "web/daemon/drainState"
                | "web/sideConversation/attaching"
                | "web/session/writerWatch"
                | "web/session/writerReleased"
        )
    ) {
        return None;
    }
    if envelope.method.is_none()
        && let Some(RequestId::String(wire)) = envelope.id.as_ref()
        && let Some(key) = wire.strip_prefix(current_worktree::CATALOG_PREFIX)
    {
        return if main_connection {
            tab.catalog_worktree.response(key, text).map(Cow::Owned)
        } else {
            None
        };
    }
    if envelope.method.is_none()
        && let Some((id, model)) = envelope.id.as_ref().and_then(model_summary::key)
    {
        return Some(Cow::Owned(model_summary::response(id, &model, text)));
    }
    if envelope.method.is_none()
        && let Some(id) = envelope
            .id
            .as_ref()
            .and_then(|wire| prefixed_browser_id(wire, queue_preview::PREFIX))
    {
        let reply = serde_json::from_str(text).ok()?;
        return Some(Cow::Owned(
            queue_preview::response(&id, reply, tab).to_string(),
        ));
    }
    if envelope.method.is_none()
        && let Some(wire_id @ RequestId::String(raw)) = &envelope.id
        && raw.starts_with(mcp_inventory::PREFIX)
    {
        let id = prefixed_browser_id(wire_id, mcp_inventory::PREFIX)?;
        let (owner, generation) = tab.mcp_inventory_reads.remove(&id)?;
        let response = if tab.selection_generation == generation && tab.owns_readable_thread(&owner)
        {
            mcp_inventory::response(&id, text)
        } else {
            rpc_error(Some(&id), -32602, "The selected session changed.")
        };
        return Some(Cow::Owned(response));
    }
    if envelope.method.is_none()
        && let Some(wire_id) = envelope.id.as_ref()
        && let Some((id, projection)) = catalog_preview::browser_id(wire_id)
    {
        let full = tab.catalog_message_excerpts.remove(wire_id);
        return Some(Cow::Owned(catalog_preview::response(
            &id,
            text,
            projection,
            full.as_deref(),
        )));
    }
    if main_connection && let (None, Some(id)) = (envelope.method, &envelope.id) {
        tab.saved_searches.remove(id);
        tab.catalog_refreshes.remove(id);
    }
    tab.catalog_membership.observe(&envelope, text);
    let initialized = main_connection
        && envelope.method.is_none()
        && envelope.id.is_some()
        && tab.initializing == envelope.id;
    tab.observe_directory(&envelope, text);
    if main_connection
        && envelope.method.is_none()
        && envelope.id.is_some()
        && envelope.id == tab.worktree_page
    {
        tab.worktree_page = None;
        current_worktree::observe_read_page(tab, text);
    }
    if envelope.id.is_none() && matches!(envelope.method, Some("item/started" | "item/completed")) {
        current_worktree::observe(tab, text, envelope.method == Some("item/started"));
    }
    if initialized
        && let Ok(mut wire) = serde_json::from_str::<serde_json::Value>(text)
        && let Some(result) = wire
            .get_mut("result")
            .and_then(serde_json::Value::as_object_mut)
    {
        if tab.requested_binary_prompt_files {
            result.insert("webBinaryPromptFiles".to_owned(), true.into());
        } else {
            result.remove("webBinaryPromptFiles");
        }
        if tab.requested_drain && tab.supports_drain {
            result.insert("webDaemonDrain".to_owned(), true.into());
        } else {
            result.remove("webDaemonDrain");
        }
        if tab.requested_side_resume {
            result.insert("webSideResume".into(), true.into());
        } else {
            result.remove("webSideResume");
        }
        result.remove("webSideOpeningReply");
        if tab.requested_side_link_open
            && tab.account_lookup == catalog_membership::AccountLookup::Indexed
        {
            result.insert("webSideLinkOpen".into(), true.into());
            if tab.requested_side_opening_reply && tab.matching_daemon_build {
                result.insert("webSideOpeningReply".into(), true.into());
            }
        } else {
            result.remove("webSideLinkOpen");
        }
        if tab.requested_saved_opening
            && tab.account_lookup != catalog_membership::AccountLookup::Unavailable
        {
            result.insert("webSavedOpening".to_owned(), true.into());
        } else {
            result.remove("webSavedOpening");
        }
        result.remove("webInitialOpening");
        if let Some(opening) = &tab.initial_opening
            && tab.supports_saved_opening_resume()
        {
            result.insert(
                "webInitialOpening".into(),
                opening.thread_id.to_string().into(),
            );
        }
        if tab.supports_saved_opening_resume() {
            result.insert("webSavedOpeningResume".into(), true.into());
            result.insert("webBootResume".into(), true.into());
        } else {
            result.remove("webBootResume");
            result.remove("webSavedOpeningResume");
        }
        if tab.requested_turn_location {
            result.insert("webTurnLocation".to_owned(), true.into());
        } else {
            result.remove("webTurnLocation");
        }
        if tab.requested_archive_preview {
            result.insert("webArchivePreview".to_owned(), true.into());
        } else {
            result.remove("webArchivePreview");
        }
        if tab.requested_catalog_occurrence_search
            && catalog_membership::SearchScope::Catalog.supported(tab.account_lookup)
        {
            result.insert("webCatalogOccurrenceSearch".to_owned(), true.into());
        } else {
            result.remove("webCatalogOccurrenceSearch");
        }
        if tab.requested_archive_occurrences
            && tab.account_lookup == catalog_membership::AccountLookup::Indexed
        {
            result.insert("webArchiveOccurrences".to_owned(), true.into());
        } else {
            result.remove("webArchiveOccurrences");
        }
        if tab.supports_catalog_boot()
            && tab.catalog_page_budget.is_some()
            && tab.matching_daemon_build
        {
            result.insert("webBoundedCatalogPages".into(), true.into());
        } else {
            result.remove("webBoundedCatalogPages");
        }
        if tab.supports_catalog_boot() {
            result.insert("webCatalogBoot".into(), true.into());
            if tab.requested_catalog_pages {
                result.insert("webCatalogPages".into(), true.into());
            } else {
                result.remove("webCatalogPages");
            }
        } else {
            result.remove("webCatalogBoot");
            result.remove("webCatalogPages");
        }
        if tab.requested_catalog_items {
            result.insert("webCatalogItemPage".into(), true.into());
        } else {
            result.remove("webCatalogItemPage");
        }
        if tab.requested_catalog_excerpts {
            result.insert("webCatalogMessageExcerpts".to_owned(), true.into());
        }
        if tab.requested_model_summary {
            result.insert("webModelSummary".into(), true.into());
        } else {
            result.remove("webModelSummary");
        }
        if tab.requested_queue_preview {
            result.insert("webQueuePreview".into(), true.into());
            result.insert("webQueueRevisionEdits".into(), true.into());
        } else {
            result.remove("webQueuePreview");
            result.remove("webQueueRevisionEdits");
        }
        if tab.requested_item_types {
            result.insert("webItemTypes".to_owned(), true.into());
        }
        if tab.requested_user_search_edits {
            result.insert("webUserSearchEdits".to_owned(), true.into());
            result.insert("webReverseOccurrenceSearch".to_owned(), true.into());
        }
        if tab.requested_ringing_terminal_views {
            result.insert("webRingingTerminalViews".to_owned(), true.into());
        }
        result.insert(
            "webServerVersion".to_owned(),
            env!("CARGO_PKG_VERSION").into(),
        );
        result.insert("webUiRevision".to_owned(), UI_REVISION.into());
        if let Some(commit) = BuildInfo::get().git_commit() {
            result.insert("webServerBuildCommit".to_owned(), commit.into());
        } else {
            result.remove("webServerBuildCommit");
        }
        return Some(Cow::Owned(wire.to_string()));
    }
    if main_connection
        && let (None, Some(id)) = (envelope.method, &envelope.id)
        && let Some(projection) = tab.output_reads.remove(id)
        && let Some(projected) = projection.response(id, text)
    {
        return Some(Cow::Owned(projected));
    }
    match (envelope.method, envelope.id) {
        (
            Some(
                "fs/changed"
                | "web/filePreview/changed"
                | "web/filePreview/watchEnded"
                | "web/restart/check"
                | "web/restart/close",
            ),
            _,
        ) => {
            return None;
        }
        (Some("thread/goal/updated"), None) => {
            let note = serde_json::from_str::<WithParams<ThreadGoalUpdatedNotification>>(text)
                .ok()?
                .params;
            if note.goal.thread_id != note.thread_id || !tab.shows_goal(&note.thread_id) {
                return None;
            }
            let mut counts = goal_actions::wide_token_counts(&note.goal).peekable();
            if counts.peek().is_some() {
                let mut wire: serde_json::Value = serde_json::from_str(text).ok()?;
                for (field, number) in counts {
                    wire["params"]["goal"][field] = json!(number);
                }
                return Some(Cow::Owned(wire.to_string()));
            }
        }
        (Some("thread/goal/cleared"), None) => {
            let note = serde_json::from_str::<WithParams<ThreadGoalClearedNotification>>(text)
                .ok()?
                .params;
            if !tab.shows_goal(&note.thread_id) {
                return None;
            }
        }
        (Some("mcpServer/elicitation/request"), Some(id)) => {
            let mut wire: serde_json::Value = serde_json::from_str(text).ok()?;
            let rule = ReplyRule::for_elicitation(&wire, tab)?;
            tab.pending.insert(id, rule);
            if let Some(schema) = wire["params"].get_mut("requestedSchema")
                && elicitation::encode_browser_numbers(schema)
            {
                return Some(Cow::Owned(wire.to_string()));
            }
        }
        (Some("item/commandExecution/requestApproval"), Some(id)) => {
            let Some(rule) = ReplyRule::for_command(text) else {
                return None;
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
        (Some(_), Some(_)) => return None,
        (
            Some(
                "project/changed"
                | "thread/project/updated"
                | "thread/archived"
                | "thread/deleted"
                | "thread/unarchived",
            ),
            None,
        ) => {
            tab.catalog_projects_generation = tab.catalog_projects_generation.wrapping_add(1);
        }
        (Some("account/updated"), None) => {
            let same_owner = serde_json::from_str::<WithParams<serde_json::Value>>(text)
                .is_ok_and(|note| workspace_routing_ready(&note.params));
            if !same_owner {
                tab.catalog_membership = Default::default();
                tab.catalog_item_pages.account_changed();
                tab.catalog_worktree.thread = None;
                tab.catalog_projects_generation = tab.catalog_projects_generation.wrapping_add(1);
                // A start or fork still awaiting its thread ID belongs to the previous account.
                if tab.resume_selection.is_none() {
                    tab.opening = None;
                }
                tab.invalidate_selection();
            }
        }
        (Some("serverRequest/resolved"), None) => {
            if let Ok(resolved) =
                serde_json::from_str::<WithParams<ServerRequestResolvedNotification>>(text)
            {
                if !matches!(tab.pending.get(&resolved.params.request_id), Some(ReplyRule::Elicitation { owner, .. }) if owner != &resolved.params.thread_id)
                {
                    tab.pending.remove(&resolved.params.request_id);
                }
            }
        }
        _ => (),
    }
    Some(Cow::Borrowed(text))
}

// Observe frames whose browser representation is unchanged.
fn forward_daemon(text: &str, tab: &mut BrowserTab) -> bool {
    browser_daemon_message(text, tab, false).is_some()
}

#[cfg(test)]
#[path = "agents_web/tests.rs"]
mod tests;
