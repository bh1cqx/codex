#[path = "daemon_continuation.rs"]
mod daemon_continuation;

#[path = "daemon_snapshot.rs"]
mod daemon_snapshot;

#[path = "realtime_history.rs"]
mod realtime_history;

#[path = "directory_continuation.rs"]
mod directory_continuation;

#[path = "thread_worktree.rs"]
mod thread_worktree;

mod parent_fork;
mod resume_permit;
mod workspace_switching;
pub(crate) use parent_fork::ForkConfig;
use resume_permit::ResumePermit;

#[path = "thread_resume_account.rs"]
mod thread_resume_account;

use super::persisted_resume_settings::PersistedResumeSettings;
use super::persisted_resume_settings::latest_persisted_model_settings;
use super::thread_enrichment::enrich_loaded_threads;
use super::thread_fork_goal::inherit_thread_goal_snapshot;
use super::thread_input::can_accept_direct_input;
use super::thread_input::ensure_direct_input_allowed;
use super::thread_lifecycle::thread_closing_for_resume;
use super::*;
use crate::connection_rpc_gate::ConnectionRpcGate;
use crate::error_code::method_not_found;
use crate::thread_image_references as images;
use crate::thread_sample::SampleTask;
use crate::thread_sample::SampleThread;
use crate::thread_sample::generate_sample;
use crate::turn_metadata::TurnCache;
use codex_app_server_protocol::SelectedCapabilityRoot;
use codex_app_server_protocol::ThreadFirstPromptParams;
use codex_app_server_protocol::ThreadFirstPromptResponse;
use codex_app_server_protocol::ThreadHistoryMode as ApiThreadHistoryMode;
use codex_app_server_protocol::ThreadImageReadParams;
use codex_app_server_protocol::ThreadItem;
use codex_app_server_protocol::ThreadItemOutputDeferral;
use codex_app_server_protocol::ThreadItemPayload;
use codex_app_server_protocol::ThreadItemRows;
use codex_app_server_protocol::ThreadItemsListAnchor;
use codex_app_server_protocol::ThreadItemsListCursor;
use codex_app_server_protocol::ThreadItemsListPage;
use codex_app_server_protocol::ThreadLatestCommandCwdParams;
use codex_app_server_protocol::ThreadLatestCommandCwdResponse;
use codex_app_server_protocol::ThreadLatestReplyParams;
use codex_app_server_protocol::ThreadLatestReplyResponse;
use codex_app_server_protocol::ThreadListRows;
use codex_app_server_protocol::ThreadMetadataListParams;
use codex_app_server_protocol::ThreadReadMetadataParams;
use codex_app_server_protocol::ThreadRevertParams;
use codex_app_server_protocol::ThreadRevertResponse;
use codex_app_server_protocol::ThreadRevertedNotification;
use codex_app_server_protocol::ThreadSampleParams;
use codex_app_server_protocol::ThreadSampleResponse;
use codex_app_server_protocol::ThreadSavedCountResponse;
use codex_app_server_protocol::ThreadSavedIdsResponse;
use codex_app_server_protocol::ThreadSavedMembershipParams;
use codex_app_server_protocol::ThreadSavedMembershipResponse;
use codex_app_server_protocol::ThreadSearchPartialNotification;
use codex_app_server_protocol::ThreadSection;
use codex_app_server_protocol::ThreadSectionAppearance;
use codex_app_server_protocol::ThreadSectionChangedNotification;
use codex_app_server_protocol::ThreadSectionMoveParams;
use codex_app_server_protocol::ThreadSectionMoveResponse;
use codex_app_server_protocol::ThreadTurnStartRange;
use codex_app_server_protocol::ThreadTurnsCountByStatusParams;
use codex_app_server_protocol::ThreadTurnsCountByStatusResponse;
use codex_app_server_protocol::ThreadTurnsListIdsParams;
use codex_app_server_protocol::ThreadTurnsListIdsResponse;
use codex_app_server_protocol::ThreadTurnsListTurn;
use codex_app_server_protocol::ThreadTurnsLocateParams;
use codex_app_server_protocol::ThreadTurnsLocateResponse;
use codex_config::types::WindowsSandboxModeToml;
use codex_core::ExplicitSessionInstructions;
use codex_extension_api::SessionIsolation;
use codex_extension_api::ThreadIdleCause;
use codex_extension_api::ToolPolicy;
use codex_protocol::SanitizedGitUrl;
use codex_protocol::config_types::MultiAgentMode;
use codex_protocol::error::CodexErrorDetails;
use codex_protocol::items::TurnItem;
use codex_protocol::mcp::ClientMcpExtensions;
use codex_protocol::protocol::ItemCompletedEvent;
use codex_protocol::protocol::ThreadHistoryMode;
use codex_protocol::queue_display::matches_session_label;
use codex_thread_store::ImageHydration;
use codex_thread_store::LocalHistoryAccount;
use codex_thread_store::PendingDaybreakPreference;
use codex_thread_store::PersistContext;
use codex_thread_store::StoredThreadSearchResult;
use codex_thread_store::ThreadHistoryHead;
use codex_thread_store::ThreadSearchObserver;
use codex_thread_store::ThreadSearchSourceKind;
use codex_thread_store::TurnErrorProjection;
use codex_utils_path_uri::LegacyAppPathString;
use futures::FutureExt;
use std::ops::ControlFlow;
use tokio::sync::mpsc;

#[path = "side_chat_count.rs"]
mod side_chat_count;

pub(super) const THREAD_LIST_DEFAULT_LIMIT: usize = 25;
pub(super) const THREAD_LIST_MAX_LIMIT: usize = 100;
const THREAD_LIST_MAX_FILTER_IDS: usize = 100;
const PAGINATED_FULL_HISTORY_DEPRECATION_SUMMARY: &str = "Full-history hydration is deprecated for paginated threads; use `excludeTurns: true`, then page with `thread/turns/list` and `thread/items/list`.";
const PAGINATED_THREAD_READ_DEPRECATION_SUMMARY: &str = "Full-history hydration is deprecated for paginated threads; omit `includeTurns` or set it to `false`, then page with `thread/turns/list` and `thread/items/list`.";

const MAX_STREAM_SEARCH_TERM_BYTES: usize = 64 * 1024;

#[derive(Clone, Copy)]
pub(crate) enum ThreadListDelivery {
    Rows,
    Table,
    Metadata,
    ByLabel,
    TitleMatches,
    TitleMatchTable,
    TitleMatchIds,
    TitleMatchCount,
    LabelMetadata,
    SavedIds,
    SavedCount,
    SideCount(Option<codex_app_server_protocol::SideChatCountStatus>),
    SideIds(Option<codex_app_server_protocol::SideChatCountStatus>),
}

#[derive(Clone, Copy)]
pub(crate) enum ThreadSearchDelivery {
    FinalOnly,
    Table,
    Streaming,
    SavedIds,
    SavedCount,
}

#[derive(Clone, Copy)]
pub(crate) enum OccurrenceSearch {
    Forward,
    Reverse,
    Count,
    ReverseCount,
}

impl OccurrenceSearch {
    fn direction(self) -> StoreSortDirection {
        match self {
            Self::Forward | Self::Count => StoreSortDirection::Asc,
            Self::Reverse | Self::ReverseCount => StoreSortDirection::Desc,
        }
    }
}

enum OccurrencePage {
    Count(codex_thread_store::ThreadOccurrenceCountPage),
    Excerpts(codex_thread_store::ThreadOccurrenceSearchPage),
}

async fn stage_pending_thread_metadata(
    thread_manager: &ThreadManager,
    thread_store: &dyn ThreadStore,
    patch: StoreThreadMetadataPatch,
    operation: &'static str,
) -> Result<Option<ThreadId>, JSONRPCErrorError> {
    if patch.is_empty() {
        return Ok(None);
    }
    let thread_id = thread_manager.reserve_thread_id();
    thread_store
        .stage_pending_thread_metadata(thread_id, patch)
        .await
        .map_err(|error| match error {
            ThreadStoreError::Unsupported { .. } => {
                method_not_found(format!("{operation} is unavailable without sqlite state"))
            }
            ThreadStoreError::InvalidRequest { message } => invalid_request(message),
            error => internal_error(format!("failed to stage {operation} metadata: {error}")),
        })?;
    Ok(Some(thread_id))
}

async fn retain_new_thread(
    store: &dyn ThreadStore,
    thread: &CodexThread,
    thread_id: ThreadId,
) -> Result<(), ThreadStoreError> {
    if let Some(local) = store.as_any().downcast_ref::<LocalThreadStore>()
        && local.state_db().await.is_some()
    {
        local.persist_indexed_thread_header(thread_id).await?;
    } else {
        store
            .persist_thread(thread_id, PersistContext::Standard)
            .await?;
    }
    // Apply staged creation metadata to the newly materialized thread under the store's lock.
    thread
        .update_thread_metadata(StoreThreadMetadataPatch::default(), false)
        .await?;
    Ok(())
}

async fn remove_pending_thread_metadata(
    thread_store: &dyn ThreadStore,
    thread_id: Option<ThreadId>,
) {
    let Some(thread_id) = thread_id else {
        return;
    };
    if let Err(error) = thread_store.remove_pending_thread_metadata(thread_id).await {
        warn!("failed to remove staged thread metadata for {thread_id}: {error}");
    }
}

struct ThreadListFilters {
    resolve_names: bool,
    git_branch: Option<String>,
    update_window: codex_state::ThreadUpdateWindow,
    creation_window: codex_state::ThreadTimeWindow,
    account: Option<LocalHistoryAccount>,
    model_providers: Option<Vec<String>>,
    source_kinds: Option<Vec<ThreadSourceKind>>,
    archived: bool,
    section_id: Option<Option<String>>,
    project_id: StoreClearableField<String>,
    cwd_filters: Option<Vec<PathBuf>>,
    search_term: Option<String>,
    use_state_db_only: bool,
    relation_filter: Option<StoreThreadRelationFilter>,
    included_thread_ids: Option<Vec<ThreadId>>,
    excluded_thread_ids: HashSet<ThreadId>,
}

// Persisted inputs that can change while loading configuration without the metadata permit.
#[derive(PartialEq)]
struct ResumeConfigState {
    history_cwd: Option<PathBuf>,
    workspace_roots: Option<Vec<AbsolutePathBuf>>,
    persisted_metadata: Option<ThreadMetadata>,
    persisted_settings: Option<PersistedResumeSettings>,
}

#[derive(Default)]
struct ResumeRetryState<'a> {
    prepared_config: Option<PreparedResumeConfig>,
    force_exclusive: bool,
    held_permit: Option<ResumePermit<'a>>,
}

impl<'a> ResumeRetryState<'a> {
    async fn upgrade(&mut self, permit: ResumePermit<'a>) -> Result<(), JSONRPCErrorError> {
        self.force_exclusive = true;
        self.held_permit = Some(permit.upgrade().await?);
        Ok(())
    }
}

struct PreparedResumeConfig {
    state: ResumeConfigState,
    config: Config,
    history: Option<ResumedHistory>,
}

struct ThreadRevertRuntimeSnapshot {
    config: Config,
    settings: CodexThreadSettingsOverrides,
    client_mcp_extensions: ClientMcpExtensions,
}

fn native_runtime_workspace_roots(
    roots: Vec<LegacyAppPathString>,
) -> Result<Vec<AbsolutePathBuf>, JSONRPCErrorError> {
    let roots = roots
        .into_iter()
        .map(|root| {
            if !root.as_path().is_absolute() {
                return Err(invalid_request(format!(
                    "invalid runtimeWorkspaceRoots: path is not absolute: {}",
                    root.as_str(),
                )));
            }
            AbsolutePathBuf::try_from(root)
                .map_err(|err| invalid_request(format!("invalid runtimeWorkspaceRoots: {err}")))
        })
        .collect::<Result<_, _>>()?;
    Ok(resolve_runtime_workspace_roots(roots))
}

fn collect_resume_override_mismatches(
    request: &ThreadResumeParams,
    config_snapshot: &ThreadConfigSnapshot,
    selected_service_tier: Option<&str>,
) -> Result<Vec<String>, JSONRPCErrorError> {
    let mut mismatch_details = Vec::new();

    if let Some(requested_model) = request.model.as_deref()
        && requested_model != config_snapshot.model
    {
        mismatch_details.push(format!(
            "model requested={requested_model} active={}",
            config_snapshot.model
        ));
    }
    if let Some(requested_provider) = request.model_provider.as_deref()
        && requested_provider != config_snapshot.model_provider_id
    {
        mismatch_details.push(format!(
            "model_provider requested={requested_provider} active={}",
            config_snapshot.model_provider_id
        ));
    }
    if let Some(requested_service_tier) = request.service_tier.as_ref()
        && Some(requested_service_tier.as_deref().unwrap_or("default")) != selected_service_tier
    {
        mismatch_details.push(format!(
            "service_tier requested={requested_service_tier:?} active={:?}",
            config_snapshot.service_tier
        ));
    }
    if let Some(requested_cwd) = request.cwd.as_deref() {
        let requested_cwd_path = std::path::PathBuf::from(requested_cwd);
        if requested_cwd_path != config_snapshot.cwd().as_path() {
            mismatch_details.push(format!(
                "cwd requested={} active={}",
                requested_cwd_path.display(),
                config_snapshot.cwd().display()
            ));
        }
    }
    if let Some(requested_runtime_workspace_roots) = request.runtime_workspace_roots.as_ref() {
        let requested_runtime_workspace_roots =
            native_runtime_workspace_roots(requested_runtime_workspace_roots.to_vec())?;
        if requested_runtime_workspace_roots != config_snapshot.workspace_roots {
            mismatch_details.push(format!(
                "runtime_workspace_roots requested={requested_runtime_workspace_roots:?} active={:?}",
                config_snapshot.workspace_roots
            ));
        }
    }
    if let Some(requested_approval) = request.approval_policy.as_ref() {
        let active_approval: AskForApproval = config_snapshot.approval_policy.into();
        if requested_approval != &active_approval {
            mismatch_details.push(format!(
                "approval_policy requested={requested_approval:?} active={active_approval:?}"
            ));
        }
    }
    if let Some(requested_review_policy) = request.approvals_reviewer.as_ref() {
        let active_review_policy: codex_app_server_protocol::ApprovalsReviewer =
            config_snapshot.approvals_reviewer.into();
        if requested_review_policy != &active_review_policy {
            mismatch_details.push(format!(
                "approvals_reviewer requested={requested_review_policy:?} active={active_review_policy:?}"
            ));
        }
    }
    if let Some(requested_sandbox) = request.sandbox.as_ref() {
        let active_sandbox_label = config_snapshot
            .permission_profile
            .legacy_sandbox_policy_label(config_snapshot.cwd().as_path());
        let sandbox_matches = match requested_sandbox {
            SandboxMode::ReadOnly => active_sandbox_label == "read-only",
            SandboxMode::WorkspaceWrite => active_sandbox_label == "workspace-write",
            SandboxMode::DangerFullAccess => {
                matches!(
                    active_sandbox_label,
                    "danger-full-access" | "external-sandbox"
                )
            }
        };
        if !sandbox_matches {
            mismatch_details.push(format!(
                "sandbox requested={requested_sandbox:?} active={active_sandbox_label}"
            ));
        }
    }
    if request.permissions.is_some() {
        mismatch_details.push(format!(
            "permissions override was provided and ignored while running; active={:?}",
            config_snapshot.active_permission_profile
        ));
    }
    if let Some(requested_personality) = request.personality.as_ref()
        && config_snapshot.personality.as_ref() != Some(requested_personality)
    {
        mismatch_details.push(format!(
            "personality requested={requested_personality:?} active={:?}",
            config_snapshot.personality
        ));
    }

    if request.config.is_some() {
        mismatch_details
            .push("config overrides were provided and ignored while running".to_string());
    }
    if request.base_instructions.is_some() {
        mismatch_details
            .push("baseInstructions override was provided and ignored while running".to_string());
    }
    if request.developer_instructions.is_some() {
        mismatch_details.push(
            "developerInstructions override was provided and ignored while running".to_string(),
        );
    }
    Ok(mismatch_details)
}

fn merge_persisted_resume_metadata(
    request_overrides: &mut Option<HashMap<String, serde_json::Value>>,
    typesafe_overrides: &mut ConfigOverrides,
    persisted_metadata: &ThreadMetadata,
) {
    let has_model_override =
        has_model_resume_override(request_overrides.as_ref(), typesafe_overrides);

    // Model and reasoning overrides do not imply a provider change.
    if typesafe_overrides.model_provider.is_none()
        && !request_overrides
            .as_ref()
            .is_some_and(|overrides| overrides.contains_key("model_provider"))
    {
        typesafe_overrides.model_provider = Some(persisted_metadata.model_provider.clone());
    }

    if has_model_override {
        return;
    }

    typesafe_overrides.model = persisted_metadata.model.clone();

    if let Some(reasoning_effort) = persisted_metadata.reasoning_effort.as_ref() {
        request_overrides.get_or_insert_with(HashMap::new).insert(
            "model_reasoning_effort".to_string(),
            serde_json::Value::String(reasoning_effort.to_string()),
        );
    }
}

fn normalize_thread_cwd_filters(
    cwd: Option<ThreadListCwdFilter>,
    method: &str,
) -> Result<Option<Vec<PathBuf>>, JSONRPCErrorError> {
    let Some(cwd) = cwd else {
        return Ok(None);
    };

    let cwds = match cwd {
        ThreadListCwdFilter::One(cwd) => vec![cwd],
        ThreadListCwdFilter::Many(cwds) => cwds,
    };
    let mut normalized_cwds = Vec::with_capacity(cwds.len());
    for cwd in cwds {
        let cwd = AbsolutePathBuf::relative_to_current_dir(cwd.as_str())
            .map(AbsolutePathBuf::into_path_buf)
            .map_err(|err| invalid_params(format!("invalid {method} cwd filter `{cwd}`: {err}")))?;
        normalized_cwds.push(cwd);
    }

    Ok(Some(normalized_cwds))
}

fn has_model_resume_override(
    request_overrides: Option<&HashMap<String, serde_json::Value>>,
    typesafe_overrides: &ConfigOverrides,
) -> bool {
    typesafe_overrides.model.is_some()
        || typesafe_overrides.model_provider.is_some()
        || request_overrides.is_some_and(|overrides| {
            overrides.contains_key("model") || overrides.contains_key("model_provider")
        })
        || request_overrides
            .is_some_and(|overrides| overrides.contains_key("model_reasoning_effort"))
}

fn has_permission_override(
    request_overrides: Option<&HashMap<String, serde_json::Value>>,
    typesafe_overrides: &ConfigOverrides,
) -> bool {
    typesafe_overrides.sandbox_mode.is_some()
        || typesafe_overrides.permission_profile.is_some()
        || typesafe_overrides.default_permissions.is_some()
        || request_overrides.is_some_and(|overrides| {
            overrides.contains_key("sandbox_mode") || overrides.contains_key("default_permissions")
        })
}

fn apply_persisted_permission_profile(
    settings: &PersistedResumeSettings,
    request_overrides: Option<&HashMap<String, serde_json::Value>>,
    config_overrides: &mut ConfigOverrides,
) {
    if has_permission_override(request_overrides, config_overrides) {
        return;
    }
    config_overrides.persisted_permission_profile_id = settings
        .active_permission_profile
        .as_ref()
        .map(|profile| profile.id.clone());
    if !request_overrides.is_some_and(|overrides| {
        overrides.keys().any(|key| {
            key == "sandbox_workspace_write" || key.starts_with("sandbox_workspace_write.")
        })
    }) {
        config_overrides
            .persisted_permission_profile
            .clone_from(&settings.unnamed_permission_profile);
    }
}

fn validate_dynamic_tools(tools: &[DynamicToolSpec]) -> Result<(), String> {
    const DYNAMIC_TOOL_NAME_MAX_LEN: usize = 128;
    const DYNAMIC_TOOL_NAMESPACE_MAX_LEN: usize = 64;
    const DYNAMIC_TOOL_NAMESPACE_DESCRIPTION_MAX_LEN: usize = 1024;
    const DYNAMIC_TOOL_IDENTIFIER_PATTERN: &str = "^[a-zA-Z0-9_-]+$";
    const RESERVED_RESPONSES_NAMESPACES: &[&str] = &[
        "api_tool",
        "browser",
        "computer",
        "container",
        "file_search",
        "functions",
        "image_gen",
        "multi_tool_use",
        "python",
        "python_user_visible",
        "submodel_delegator",
        "terminal",
        "tool_search",
        "web",
    ];

    fn escape_identifier_for_error(value: &str) -> String {
        value.escape_default().to_string()
    }

    fn validate_dynamic_tool_identifier(
        value: &str,
        label: &str,
        max_len: usize,
    ) -> Result<(), String> {
        if !value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
        {
            return Err(format!(
                "{label} must match {DYNAMIC_TOOL_IDENTIFIER_PATTERN} to match Responses API: {}",
                escape_identifier_for_error(value),
            ));
        }
        if value.chars().count() > max_len {
            return Err(format!(
                "{label} must be at most {max_len} characters to match Responses API: {}",
                escape_identifier_for_error(value),
            ));
        }
        Ok(())
    }

    fn validate_dynamic_tool<'a>(
        tool: &'a DynamicToolFunctionSpec,
        namespace: Option<&str>,
        seen: &mut HashSet<&'a str>,
    ) -> Result<(), String> {
        let name = tool.name.trim();
        if name.is_empty() {
            return Err("dynamic tool name must not be empty".to_string());
        }
        if name != tool.name {
            return Err(format!(
                "dynamic tool name has leading/trailing whitespace: {}",
                escape_identifier_for_error(&tool.name),
            ));
        }
        validate_dynamic_tool_identifier(name, "dynamic tool name", DYNAMIC_TOOL_NAME_MAX_LEN)?;
        if name == "mcp" || name.starts_with("mcp__") {
            return Err(format!("dynamic tool name is reserved: {name}"));
        }
        if !seen.insert(name) {
            if let Some(namespace) = namespace {
                return Err(format!(
                    "duplicate dynamic tool name in namespace {namespace}: {name}"
                ));
            }
            return Err(format!("duplicate dynamic tool name: {name}"));
        }
        if tool.defer_loading && namespace.is_none() {
            return Err(format!(
                "deferred dynamic tool must include a namespace: {name}"
            ));
        }

        if let Err(err) = codex_tools::parse_tool_input_schema(&tool.input_schema) {
            return Err(format!(
                "dynamic tool input schema is not supported for {name}: {err}"
            ));
        }
        Ok(())
    }

    let mut seen_tools = HashSet::new();
    let mut seen_namespaces = HashSet::new();
    for spec in tools {
        match spec {
            DynamicToolSpec::Function(tool) => {
                validate_dynamic_tool(tool, /*namespace*/ None, &mut seen_tools)?;
            }
            DynamicToolSpec::Namespace(namespace) => {
                let name = namespace.name.trim();
                if name.is_empty() {
                    return Err("dynamic tool namespace must not be empty".to_string());
                }
                if name != namespace.name {
                    return Err(format!(
                        "dynamic tool namespace has leading/trailing whitespace: {}",
                        escape_identifier_for_error(&namespace.name),
                    ));
                }
                validate_dynamic_tool_identifier(
                    name,
                    "dynamic tool namespace",
                    DYNAMIC_TOOL_NAMESPACE_MAX_LEN,
                )?;
                if namespace.description.chars().count()
                    > DYNAMIC_TOOL_NAMESPACE_DESCRIPTION_MAX_LEN
                {
                    return Err(format!(
                        "dynamic tool namespace description must be at most {DYNAMIC_TOOL_NAMESPACE_DESCRIPTION_MAX_LEN} characters"
                    ));
                }
                if name == "mcp" || name.starts_with("mcp__") {
                    return Err(format!("dynamic tool namespace is reserved: {name}"));
                }
                if RESERVED_RESPONSES_NAMESPACES.contains(&name) {
                    return Err(format!(
                        "dynamic tool namespace collides with a reserved Responses API namespace: {name}",
                    ));
                }
                if !seen_namespaces.insert(name) {
                    return Err(format!("duplicate dynamic tool namespace: {name}"));
                }
                if namespace.tools.is_empty() {
                    return Err(format!(
                        "dynamic tool namespace must contain at least one tool: {name}"
                    ));
                }
                let mut seen_namespace_tools = HashSet::new();
                for tool in &namespace.tools {
                    let DynamicToolNamespaceTool::Function(tool) = tool;
                    validate_dynamic_tool(tool, Some(name), &mut seen_namespace_tools)?;
                }
            }
        }
    }
    Ok(())
}

#[derive(Clone)]
pub(crate) struct ThreadRequestProcessor {
    turn_cache: Arc<TurnCache>,
    pub(super) auth_manager: Arc<AuthManager>,
    pub(crate) thread_manager: Arc<ThreadManager>,
    pub(super) outgoing: Arc<OutgoingMessageSender>,
    pub(super) arg0_paths: Arg0DispatchPaths,
    pub(super) config: Arc<Config>,
    pub(super) config_manager: ConfigManager,
    pub(super) thread_store: Arc<dyn ThreadStore>,
    pub(crate) pending_thread_unloads: PendingThreadUnloads,
    pub(super) thread_state_manager: ThreadStateManager,
    pub(super) thread_watch_manager: ThreadWatchManager,
    pub(super) thread_list_state_permit: Arc<ThreadListState>,
    pub(super) thread_goal_processor: ThreadGoalRequestProcessor,
    turn_admission: crate::turn_admission::TurnAdmission,
    pub(super) state_db: Option<StateDbHandle>,
    pub(super) log_db: Option<LogDbLayer>,
    pub(crate) background_tasks: TaskTracker,
    pub(super) sample_responses: Arc<crate::thread_sample::SampleResponseRegistry>,
    pub(super) skills_watcher: Arc<SkillsWatcher>,
    pub(super) turn_cost_worker: Option<crate::turn_cost_worker::TurnCostWorkerHandle>,
    pending_daemon_turns:
        Arc<std::sync::Mutex<HashMap<ThreadId, daemon_snapshot::SavedDaemonTurn>>>,
    pub(super) initial_config_warnings: Arc<Vec<ConfigWarningNotification>>,
}

/// Whether resume attaches a client or restores a cold runtime during daemon startup.
pub(crate) enum ThreadResumeTarget {
    Client(ConnectionRequestId),
    ObserveDuringDrain(ConnectionRequestId),
    DaemonRecovery,
}

/// Outcome of trying to satisfy a resume request from an already loaded thread.
enum RunningThreadResumeResult {
    /// The request was delegated to the loaded thread.
    Handled(tokio::sync::oneshot::Receiver<()>),
    /// No loaded thread handled the request.
    ///
    /// The optional stored thread contains the history-bearing probe that cold
    /// resume can reuse instead of reading the rollout again.
    NotRunning(Option<Box<StoredThread>>),
    /// The source changed ownership and must use exclusive list ordering.
    NeedsExclusive,
}

fn saved_resume_workspaces(
    thread_history: &InitialHistory,
) -> (Option<PathBuf>, Option<(&Path, Vec<&Path>)>) {
    let history_settings = thread_history.resumed_thread_settings();
    let history_cwd = history_settings
        .map(|settings| settings.cwd.to_path_buf())
        .or_else(|| thread_history.session_cwd());
    let saved_workspaces: Option<(&Path, Vec<&Path>)> = match history_settings {
        Some(settings) => settings.runtime_workspace_roots.as_ref().map(|roots| {
            (
                settings.cwd.as_path(),
                roots.iter().map(AbsolutePathBuf::as_path).collect(),
            )
        }),
        None => {
            if let InitialHistory::Resumed(resumed) = &thread_history
                && let Some(RolloutItem::SessionMeta(meta)) = resumed.history.first()
                && meta.meta.id == resumed.conversation_id
                && let Some(roots) = &meta.meta.runtime_workspace_roots
            {
                Some((
                    meta.meta.cwd.as_path(),
                    roots.iter().map(PathBuf::as_path).collect(),
                ))
            } else {
                None
            }
        }
    };
    (history_cwd, saved_workspaces)
}

impl ThreadRequestProcessor {
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn new(
        auth_manager: Arc<AuthManager>,
        thread_manager: Arc<ThreadManager>,
        outgoing: Arc<OutgoingMessageSender>,
        arg0_paths: Arg0DispatchPaths,
        config: Arc<Config>,
        config_manager: ConfigManager,
        thread_store: Arc<dyn ThreadStore>,
        pending_thread_unloads: PendingThreadUnloads,
        thread_state_manager: ThreadStateManager,
        thread_watch_manager: ThreadWatchManager,
        thread_list_state_permit: Arc<ThreadListState>,
        thread_goal_processor: ThreadGoalRequestProcessor,
        turn_admission: crate::turn_admission::TurnAdmission,
        state_db: Option<StateDbHandle>,
        log_db: Option<LogDbLayer>,
        skills_watcher: Arc<SkillsWatcher>,
        turn_cost_worker: Option<crate::turn_cost_worker::TurnCostWorkerHandle>,
        initial_config_warnings: Vec<ConfigWarningNotification>,
        sample_responses: Arc<crate::thread_sample::SampleResponseRegistry>,
    ) -> Self {
        Self {
            turn_cache: TurnCache::start(config.sqlite_config(), &thread_store),
            pending_daemon_turns: Arc::default(),
            auth_manager,
            thread_manager,
            outgoing,
            arg0_paths,
            config,
            config_manager,
            thread_store,
            pending_thread_unloads,
            thread_state_manager,
            thread_watch_manager,
            thread_list_state_permit,
            thread_goal_processor,
            turn_admission,
            state_db,
            log_db,
            background_tasks: TaskTracker::new(),
            sample_responses,
            skills_watcher,
            turn_cost_worker,
            initial_config_warnings: Arc::new(initial_config_warnings),
        }
    }

    pub(crate) async fn thread_start(
        &self,
        request_id: ConnectionRequestId,
        params: ThreadStartParams,
        app_server_client_name: Option<String>,
        app_server_client_version: Option<String>,
        client_mcp_extensions: ClientMcpExtensions,
        request_context: RequestContext,
    ) -> Result<Option<ClientResponsePayload>, JSONRPCErrorError> {
        self.thread_start_inner(
            request_id,
            params,
            app_server_client_name,
            app_server_client_version,
            client_mcp_extensions,
            request_context,
            None,
        )
        .await
        .map(|()| None)
    }

    pub(crate) async fn thread_unsubscribe(
        &self,
        request_id: &ConnectionRequestId,
        params: ThreadUnsubscribeParams,
    ) -> Result<Option<ClientResponsePayload>, JSONRPCErrorError> {
        self.thread_unsubscribe_response_inner(params, request_id.connection_id)
            .await
            .map(|response| Some(response.into()))
    }

    pub(crate) fn is_observation_resume(params: &ThreadResumeParams) -> bool {
        *params
            == ThreadResumeParams {
                thread_id: params.thread_id.clone(),
                exclude_turns: params.exclude_turns,
                initial_turns_page: params.initial_turns_page.clone(),
                ..Default::default()
            }
    }

    pub(crate) async fn thread_resume(
        &self,
        target: ThreadResumeTarget,
        params: ThreadResumeParams,
        app_server_client_name: Option<String>,
        app_server_client_version: Option<String>,
        client_mcp_extensions: ClientMcpExtensions,
    ) -> Result<Option<ClientResponsePayload>, JSONRPCErrorError> {
        let mut retry = ResumeRetryState::default();
        // Keep the resume future off the request handler's stack.
        while Box::pin(self.thread_resume_inner(
            &target,
            &params,
            app_server_client_name.clone(),
            app_server_client_version.clone(),
            client_mcp_extensions.clone(),
            &mut retry,
        ))
        .await?
        .is_continue()
        {}
        Ok(None)
    }

    pub(crate) async fn thread_fork(
        &self,
        request_id: ConnectionRequestId,
        params: ThreadForkParams,
        fork_config: ForkConfig,
        app_server_client_name: Option<String>,
        app_server_client_version: Option<String>,
        client_mcp_extensions: ClientMcpExtensions,
    ) -> Result<Option<ClientResponsePayload>, JSONRPCErrorError> {
        // Keep the large fork future out of the shared request dispatcher's stack frame.
        Box::pin(self.thread_fork_inner(
            request_id,
            params,
            app_server_client_name,
            app_server_client_version,
            client_mcp_extensions,
            fork_config,
        ))
        .await
        .map(|()| None)
    }

    pub(crate) async fn thread_sample(
        &self,
        request_id: &ConnectionRequestId,
        params: ThreadSampleParams,
        rpc_gate: Arc<ConnectionRpcGate>,
        context: RequestContext,
    ) -> Result<ThreadSampleResponse, JSONRPCErrorError> {
        let id = ThreadId::from_string(&params.thread_id)
            .map_err(|error| invalid_request(error.to_string()))?;
        let parent = self
            .thread_manager
            .get_thread(id)
            .await
            .map_err(|_| invalid_request("thread/sample requires a loaded source"))?;
        self.config_manager
            .check_thread_model_provider(parent.config().await.as_ref())
            .await
            .map_err(|error| config_load_error(&error))?;
        generate_sample(
            SampleTask {
                manager: Arc::clone(&self.thread_manager),
                store: Arc::clone(&self.thread_store),
                parent,
                samples: Arc::clone(&self.sample_responses),
                params,
                trace: context.request_trace(),
                cancellation: context.cancellation,
            },
            &self.background_tasks,
            rpc_gate,
            &self.outgoing,
            request_id,
        )
        .await
    }

    pub(crate) async fn thread_revert(
        &self,
        request_id: ConnectionRequestId,
        params: ThreadRevertParams,
        app_server_client_name: Option<String>,
        app_server_client_version: Option<String>,
    ) -> Result<Option<ClientResponsePayload>, JSONRPCErrorError> {
        // Keep checkpoint reconstruction out of the shared request dispatcher's poll frame.
        let (response, thread_id) = Box::pin(self.thread_revert_response(
            &request_id,
            params,
            app_server_client_name,
            app_server_client_version,
        ))
        .await?;
        self.outgoing.send_response(request_id, response).await;
        self.outgoing
            .send_server_notification(ServerNotification::ThreadReverted(
                ThreadRevertedNotification { thread_id },
            ))
            .await;
        Ok(None)
    }

    pub(crate) async fn thread_archive(
        &self,
        request_id: ConnectionRequestId,
        params: ThreadArchiveParams,
    ) -> Result<Option<ClientResponsePayload>, JSONRPCErrorError> {
        let _thread_list_state_permit = self.acquire_thread_list_state_permit().await?;
        match self.thread_archive_response(params).await {
            Ok((response, archived_thread_ids)) => {
                self.outgoing
                    .send_response(request_id.clone(), response)
                    .await;
                for thread_id in archived_thread_ids {
                    self.outgoing
                        .send_server_notification(ServerNotification::ThreadArchived(
                            ThreadArchivedNotification { thread_id },
                        ))
                        .await;
                }
                Ok(None)
            }
            Err(error) => Err(error),
        }
    }

    pub(crate) async fn thread_increment_elicitation(
        &self,
        params: ThreadIncrementElicitationParams,
    ) -> Result<Option<ClientResponsePayload>, JSONRPCErrorError> {
        self.thread_increment_elicitation_inner(params)
            .await
            .map(|response| Some(response.into()))
    }

    pub(crate) async fn thread_decrement_elicitation(
        &self,
        params: ThreadDecrementElicitationParams,
    ) -> Result<Option<ClientResponsePayload>, JSONRPCErrorError> {
        self.thread_decrement_elicitation_inner(params)
            .await
            .map(|response| Some(response.into()))
    }

    pub(crate) async fn thread_set_name(
        &self,
        request_id: ConnectionRequestId,
        params: ThreadSetNameParams,
    ) -> Result<Option<ClientResponsePayload>, JSONRPCErrorError> {
        match self.thread_set_name_response_inner(params).await {
            Ok((response, notification)) => {
                self.outgoing
                    .send_response(request_id.clone(), response)
                    .await;
                if let Some(notification) = notification {
                    self.outgoing
                        .send_server_notification(ServerNotification::ThreadNameUpdated(
                            notification,
                        ))
                        .await;
                }
                Ok(None)
            }
            Err(error) => Err(error),
        }
    }

    pub(crate) async fn thread_metadata_update(
        &self,
        params: ThreadMetadataUpdateParams,
    ) -> Result<Option<ClientResponsePayload>, JSONRPCErrorError> {
        self.thread_metadata_update_response_inner(params)
            .await
            .map(|response| Some(response.into()))
    }

    pub(crate) async fn thread_section_move(
        &self,
        request_id: ConnectionRequestId,
        params: ThreadSectionMoveParams,
    ) -> Result<Option<ClientResponsePayload>, JSONRPCErrorError> {
        let ThreadSectionMoveParams {
            thread_id,
            section_id,
            before_thread_id,
        } = params;
        let thread_uuid = ThreadId::from_string(&thread_id)
            .map_err(|err| invalid_request(format!("invalid thread id: {err}")))?;
        if section_id
            .as_deref()
            .is_some_and(|section| section.trim().is_empty())
        {
            return Err(invalid_request("sectionId must not be empty"));
        }
        if section_id.is_none() && before_thread_id.is_some() {
            return Err(invalid_request(
                "beforeThreadId requires a non-null sectionId",
            ));
        }
        let before_thread_uuid = before_thread_id
            .map(|thread_id| {
                ThreadId::from_string(&thread_id)
                    .map_err(|err| invalid_request(format!("invalid before thread id: {err}")))
            })
            .transpose()?;

        let _thread_list_state_permit = self.acquire_thread_list_state_permit().await?;
        self.thread_manager
            .move_thread_to_section(thread_uuid, section_id.as_deref(), before_thread_uuid)
            .await
            .map_err(|err| core_thread_write_error("move thread in section", err))?;
        self.outgoing
            .send_response(request_id, ThreadSectionMoveResponse {})
            .await;
        self.outgoing
            .send_server_notification(ServerNotification::ThreadSectionChanged(
                ThreadSectionChangedNotification {
                    thread_id: thread_uuid.to_string(),
                    section_id,
                },
            ))
            .await;
        Ok(None)
    }

    pub(crate) async fn thread_memory_mode_set(
        &self,
        params: ThreadMemoryModeSetParams,
    ) -> Result<Option<ClientResponsePayload>, JSONRPCErrorError> {
        self.thread_memory_mode_set_response_inner(params)
            .await
            .map(|response| Some(response.into()))
    }

    pub(crate) async fn memory_reset(
        &self,
    ) -> Result<Option<ClientResponsePayload>, JSONRPCErrorError> {
        self.memory_reset_response_inner()
            .await
            .map(|response: MemoryResetResponse| Some(response.into()))
    }

    pub(crate) async fn thread_unarchive(
        &self,
        request_id: ConnectionRequestId,
        params: ThreadUnarchiveParams,
    ) -> Result<Option<ClientResponsePayload>, JSONRPCErrorError> {
        // Queue every restoration notification before another list mutation can run.
        let _thread_list_state_permit = self.acquire_thread_list_state_permit().await?;
        match self.thread_unarchive_response(params).await {
            Ok((response, unarchived_thread_ids)) => {
                self.outgoing
                    .send_response(request_id.clone(), response)
                    .await;
                for thread_id in unarchived_thread_ids {
                    self.outgoing
                        .send_server_notification(ServerNotification::ThreadUnarchived(
                            ThreadUnarchivedNotification {
                                thread_id: thread_id.to_string(),
                            },
                        ))
                        .await;
                }
                Ok(None)
            }
            Err(error) => Err(error),
        }
    }

    pub(crate) async fn thread_compact_start(
        &self,
        request_id: &ConnectionRequestId,
        params: ThreadCompactStartParams,
    ) -> Result<Option<ClientResponsePayload>, JSONRPCErrorError> {
        self.thread_compact_start_inner(request_id, params)
            .await
            .map(|response| Some(response.into()))
    }

    pub(crate) async fn thread_background_terminals_clean(
        &self,
        request_id: &ConnectionRequestId,
        params: ThreadBackgroundTerminalsCleanParams,
    ) -> Result<Option<ClientResponsePayload>, JSONRPCErrorError> {
        self.thread_background_terminals_clean_inner(request_id, params)
            .await
            .map(|response| Some(response.into()))
    }

    pub(crate) async fn thread_background_terminals_list(
        &self,
        params: ThreadBackgroundTerminalsListParams,
    ) -> Result<Option<ClientResponsePayload>, JSONRPCErrorError> {
        self.thread_background_terminals_list_inner(params)
            .await
            .map(|response| Some(response.into()))
    }

    pub(crate) async fn thread_background_terminals_terminate(
        &self,
        params: ThreadBackgroundTerminalsTerminateParams,
    ) -> Result<Option<ClientResponsePayload>, JSONRPCErrorError> {
        self.thread_background_terminals_terminate_inner(params)
            .await
            .map(|response| Some(response.into()))
    }

    async fn send_deprecation_notice(&self, connection_id: ConnectionId, summary: &str) {
        self.outgoing
            .send_server_notification_to_connections(
                &[connection_id],
                ServerNotification::DeprecationNotice(DeprecationNoticeNotification {
                    summary: summary.to_string(),
                    details: None,
                }),
            )
            .await;
    }

    pub(crate) async fn thread_loaded_list(
        &self,
        params: ThreadLoadedListParams,
    ) -> Result<Option<ClientResponsePayload>, JSONRPCErrorError> {
        self.thread_loaded_list_response_inner(params)
            .await
            .map(|response| Some(response.into()))
    }

    pub(crate) async fn thread_read(
        &self,
        request_id: &ConnectionRequestId,
        params: ThreadReadParams,
    ) -> Result<Option<ClientResponsePayload>, JSONRPCErrorError> {
        let include_turns = params.include_turns;
        let response = self.thread_read_response_inner(params).await?;
        if include_turns
            && matches!(
                response.thread.history_mode,
                ApiThreadHistoryMode::Paginated
            )
        {
            self.send_deprecation_notice(
                request_id.connection_id,
                PAGINATED_THREAD_READ_DEPRECATION_SUMMARY,
            )
            .await;
        }
        Ok(Some(response.into()))
    }

    pub(crate) async fn thread_read_metadata(
        &self,
        params: ThreadReadMetadataParams,
    ) -> Result<Option<ClientResponsePayload>, JSONRPCErrorError> {
        let mut response = self
            .thread_read_response_inner(ThreadReadParams {
                thread_id: params.thread_id,
                include_turns: false,
            })
            .await?;
        omit_unneeded_preview(&mut response.thread, params.expected_label.as_deref());
        Ok(Some(ClientResponsePayload::ThreadReadMetadata(response)))
    }

    pub(crate) async fn thread_turns_list(
        &self,
        params: ThreadTurnsListParams,
        experimental_api_enabled: bool,
    ) -> Result<Option<ClientResponsePayload>, JSONRPCErrorError> {
        let (page, projection) = self
            .read_thread_turns_page(params, experimental_api_enabled, None)
            .await?;
        images::project_turns(page, projection)
            .await
            .map(Some)
            .map_err(|_| internal_error("history projection worker failed"))
    }

    pub(crate) async fn thread_turns_locate(
        &self,
        params: ThreadTurnsLocateParams,
    ) -> Result<Option<ClientResponsePayload>, JSONRPCErrorError> {
        let thread_id = ThreadId::from_string(&params.thread_id)
            .map_err(|err| invalid_request(format!("invalid thread id: {err}")))?;
        if params.turn_id.trim().is_empty() {
            return Err(invalid_params("turnId must not be empty"));
        }
        let store = self
            .local_store()
            .ok_or_else(|| unsupported_thread_store_operation("thread/turns/locate"))?;
        let turn_cursor = match store.locate_turn_cursor(thread_id, &params.turn_id).await {
            Ok(cursor) => cursor,
            Err(ThreadStoreError::Unsupported { .. })
                if self.stored_turns_history_mode(thread_id).await?
                    != Some(ThreadHistoryMode::Paginated) =>
            {
                let turns = self.legacy_turns_for_page(thread_id).await?;
                let mut matches = turns.iter().filter(|turn| turn.id == params.turn_id);
                let first = matches.next();
                if matches.next().is_some() {
                    return Err(invalid_request(
                        "This turn ID belongs to multiple attempts. Choose another turn.",
                    ));
                }
                first
                    .map(|turn| {
                        ThreadTurnsCursor::encode(&turn.id, /*include_anchor*/ true, 0)
                    })
                    .transpose()?
            }
            Err(error) => return Err(paginated_history_list_error(error)),
        };
        Ok(Some(ThreadTurnsLocateResponse { turn_cursor }.into()))
    }

    pub(crate) async fn thread_turns_list_ids(
        &self,
        params: ThreadTurnsListIdsParams,
    ) -> Result<Option<ClientResponsePayload>, JSONRPCErrorError> {
        let filter = params.filter.unwrap_or_default();
        let mut repeated = params.include_repeated_ids.then(HashSet::new);
        let (page, _) = self
            .read_thread_turns_page(
                ThreadTurnsListParams {
                    thread_id: params.thread_id,
                    cursor: params.cursor,
                    limit: params.limit,
                    sort_direction: params.sort_direction,
                    items_view: Some(TurnItemsView::NotLoaded),
                    started_at_range: Some(ThreadTurnStartRange {
                        since: filter.started_since,
                        before: filter.started_before,
                    }),
                    omit_errors: true,
                    error_filter: None,
                    defer_tool_output: false,
                    defer_images: false,
                    omit_audio_data: false,
                },
                /*experimental_api_enabled*/ true,
                repeated.as_mut(),
            )
            .await?;
        let data: Vec<_> = page
            .data
            .into_iter()
            .map(|row| row.turn)
            .filter(|turn| filter.matches(&turn.status, turn.started_at, turn.duration_ms))
            .map(|turn| turn.id)
            .collect();
        let repeated_ids = repeated.map(|mut repeated| {
            data.iter()
                .filter(|id| repeated.remove(*id))
                .cloned()
                .collect()
        });
        Ok(Some(
            ThreadTurnsListIdsResponse {
                data,
                repeated_ids,
                next_cursor: page.next_cursor,
                items_revision: page.items_revision,
            }
            .into(),
        ))
    }

    pub(crate) async fn thread_turns_count_by_status(
        &self,
        params: ThreadTurnsCountByStatusParams,
    ) -> Result<Option<ClientResponsePayload>, JSONRPCErrorError> {
        let thread_id = ThreadId::from_string(&params.thread_id)
            .map_err(|err| invalid_request(format!("invalid thread id: {err}")))?;
        let stored_mode = self.stored_turns_history_mode(thread_id).await?;
        let sort = params.sort_direction.unwrap_or(SortDirection::Desc);
        let filter = params.filter.unwrap_or_default();
        let range = ThreadTurnStartRange {
            since: filter.started_since,
            before: filter.started_before,
        };
        let mut remaining = params.limit.unwrap_or(u64::MAX);
        let first_page = remaining.min(THREAD_TURNS_MAX_LIMIT as u64) as u32;
        let mut counts = ThreadTurnsCountByStatusResponse::default();
        if remaining == 0 {
            if stored_mode.is_none() {
                self.load_thread_turns_list_history(thread_id)
                    .await
                    .map_err(thread_read_view_error)?;
            }
            return Ok(Some(counts.into()));
        }
        let mode = stored_mode.unwrap_or(ThreadHistoryMode::Legacy);
        if mode == ThreadHistoryMode::Paginated
            && let Some(store) = self.local_store()
        {
            let direction = match sort {
                SortDirection::Asc => StoreSortDirection::Asc,
                SortDirection::Desc => StoreSortDirection::Desc,
            };
            let loaded = self.thread_manager.get_thread(thread_id).await.ok();
            let counts = store
                .count_turns_by_status(
                    thread_id,
                    direction,
                    &filter,
                    remaining,
                    |(id, status)| async move {
                        self.running_turn_for_read(
                            thread_id,
                            loaded.as_deref(),
                            Some((&id, &status)),
                        )
                        .await
                    },
                )
                .await
                .map_err(paginated_history_list_error)?;
            return Ok(Some(counts.into()));
        }
        let mut count = |turn: Turn| -> Result<bool, JSONRPCErrorError> {
            if filter.matches(&turn.status, turn.started_at, turn.duration_ms) {
                if turn.id.is_empty() {
                    return Err(internal_error("empty saved turn ID"));
                }
                counts.add_turn(&turn.status);
                remaining -= 1;
            }
            Ok(remaining == 0)
        };
        match mode {
            ThreadHistoryMode::Legacy => {
                let mut turns = self.legacy_turns_for_page(thread_id).await?;
                if sort == SortDirection::Desc {
                    turns.reverse();
                }
                for turn in turns {
                    if count(turn)? {
                        break;
                    }
                }
            }
            ThreadHistoryMode::Paginated => {
                let mut cursor = None;
                let mut revision = None;
                let mut seen_cursors = HashSet::new();
                let mut seen_ids = HashSet::new();
                loop {
                    let first = cursor.is_none();
                    let page = self
                        .paginated_thread_turns_page(
                            thread_id,
                            cursor,
                            Some(if first {
                                first_page
                            } else {
                                THREAD_TURNS_MAX_LIMIT as u32
                            }),
                            Some(sort),
                            TurnItemsView::NotLoaded,
                            TurnPageProjection {
                                started_at_range: range,
                                errors: TurnErrorProjection::Omit,
                                ..Default::default()
                            },
                        )
                        .await?;
                    if first {
                        revision = page.items_revision;
                    } else if revision != page.items_revision {
                        return Err(invalid_request(
                            "Saved turns changed during the count. Try again.",
                        ));
                    }
                    for row in page.data {
                        if !seen_ids.insert(row.turn.id.clone()) {
                            return Err(invalid_request(
                                "Repeated saved turn during the count. Try again.",
                            ));
                        }
                        if count(row.turn)? {
                            return Ok(Some(counts.into()));
                        }
                    }
                    let Some(next) = page.next_cursor else { break };
                    if revision.is_none() {
                        return Err(internal_error(
                            "The store cannot verify a multi-page turn count without a history revision.",
                        ));
                    }
                    if next.is_empty() || !seen_cursors.insert(next.clone()) {
                        return Err(internal_error("invalid or repeated saved turn cursor"));
                    }
                    cursor = Some(next);
                }
            }
        }
        Ok(Some(counts.into()))
    }

    pub(crate) async fn prepare_reconnect(
        &self,
        connection: ConnectionId,
        id: &str,
    ) -> Result<Option<ClientResponsePayload>, JSONRPCErrorError> {
        let id = ThreadId::from_string(id)
            .map_err(|err| invalid_request(format!("invalid thread id: {err}")))?;
        let ready = self
            .thread_state_manager
            .owns_subscription(connection, id)
            .await
            && self
                .outgoing
                .prepare_approval_reconnect(connection, id)
                .await;
        Ok(Some(
            codex_app_server_protocol::ThreadPrepareReconnectResponse { ready }.into(),
        ))
    }

    pub(crate) async fn thread_saved_membership(
        &self,
        params: ThreadSavedMembershipParams,
    ) -> Result<Option<ClientResponsePayload>, JSONRPCErrorError> {
        let id = ThreadId::from_string(&params.thread_id)
            .map_err(|err| invalid_request(format!("invalid thread id: {err}")))?;
        let db = self.saved_membership_db("thread/savedMembership").await?;
        let mut visible = self.saved_thread_visible(&db, id).await?;
        let side_workspace_enabled = if visible && params.include_side_workspace == Some(true) {
            let config = if let Ok(thread) = self.thread_manager.get_thread(id).await {
                let config = thread.config().await;
                self.config_manager
                    .load_latest_config_with_session_layers(&config.config_layer_stack, &config.cwd)
                    .await
            } else {
                let metadata = db
                    .get_thread(id)
                    .await
                    .map_err(|err| {
                        internal_error(format!("failed to read saved workspace: {err}"))
                    })?
                    .filter(|thread| thread.archived_at.is_none() && thread.cwd.is_absolute())
                    .ok_or_else(|| invalid_request("The saved workspace is unavailable."))?;
                self.config_manager
                    .load_for_resume(
                        Some(&metadata.model_provider),
                        None,
                        ConfigOverrides::default(),
                        Some(metadata.cwd),
                    )
                    .await
            }
            .map_err(|err| config_load_error(&err))?;
            Some(config.features.enabled(Feature::TuiWorkspace))
        } else {
            None
        };
        let latest_reply = if visible && params.include_latest_reply == Some(true) {
            // A failed preview still allows a verified session to resume.
            let message = self.latest_saved_reply(id).await.ok().flatten();
            visible = self.saved_thread_visible(&db, id).await?;
            visible.then_some(codex_app_server_protocol::SavedReplyPreview { message })
        } else {
            None
        };
        Ok(Some(
            ThreadSavedMembershipResponse {
                visible,
                side_workspace_enabled: side_workspace_enabled.filter(|_| visible),
                latest_reply,
            }
            .into(),
        ))
    }

    async fn saved_membership_db(
        &self,
        operation: &'static str,
    ) -> Result<codex_rollout::StateDbHandle, JSONRPCErrorError> {
        let store = self
            .local_store()
            .ok_or_else(|| unsupported_thread_store_operation(operation))?;
        let db = store
            .state_db()
            .await
            .ok_or_else(|| unsupported_thread_store_operation(operation))?;
        if db.sqlite() != self.config.sqlite_config() {
            return Err(internal_error("Saved thread database location changed."));
        }
        Ok(db)
    }

    async fn saved_thread_visible(
        &self,
        db: &codex_state::StateRuntime,
        id: ThreadId,
    ) -> Result<bool, JSONRPCErrorError> {
        let listed = db
            .saved_thread_listing(id)
            .await
            .map_err(|err| internal_error(format!("failed to check saved thread: {err}")))?;
        Ok(
            if let Some((source, path)) = listed
                && (codex_rollout::state_db::stored_session_sources(
                    &codex_rollout::INTERACTIVE_SESSION_SOURCES,
                )
                .contains(&source)
                    || source_kind_matches(
                        &codex_state::session_source_from_storage(source),
                        &[
                            ThreadSourceKind::Cli,
                            ThreadSourceKind::VsCode,
                            ThreadSourceKind::Exec,
                            ThreadSourceKind::AppServer,
                            ThreadSourceKind::SubAgent,
                            ThreadSourceKind::Unknown,
                        ],
                    ))
                && let Some(path) = codex_rollout::existing_rollout_path(&path).await
            {
                match self.local_history_account(true) {
                    Some(account) => {
                        account
                            .includes(
                                &self.config.codex_home,
                                id,
                                Some(&codex_rollout::plain_rollout_path(&path)),
                                &[id],
                                &Default::default(),
                            )
                            .await
                    }
                    None => true,
                }
            } else {
                false
            },
        )
    }

    pub(crate) async fn thread_first_prompt(
        &self,
        params: ThreadFirstPromptParams,
    ) -> Result<Option<ClientResponsePayload>, JSONRPCErrorError> {
        let mut cursor = None;
        let mut message = None;
        let defer_images = self.can_defer_images().await;
        // Most side chats start with a prompt. Scan the next 15 items only as needed.
        for limit in [1, 15] {
            let page = self
                .thread_items_list_response_inner(ThreadItemsListParams {
                    thread_id: params.thread_id.clone(),
                    turn_id: None,
                    cursor,
                    limit: Some(limit),
                    sort_direction: Some(SortDirection::Asc),
                    defer_images,
                    omit_audio_data: true,
                    defer_output: None,
                })
                .await?;
            message = page
                .data
                .iter()
                .find_map(|entry| ThreadFirstPromptResponse::from_item(&entry.item.payload));
            if message.is_some() || page.next_cursor.is_none() {
                break;
            }
            cursor = page.next_cursor.map(ThreadItemsListCursor::Opaque);
        }
        Ok(Some(ThreadFirstPromptResponse { message }.into()))
    }

    pub(crate) async fn thread_latest_command_cwd(
        &self,
        params: ThreadLatestCommandCwdParams,
    ) -> Result<Option<ClientResponsePayload>, JSONRPCErrorError> {
        let cwd = self.latest_command_cwd(params.thread_id).await?;
        Ok(Some(ThreadLatestCommandCwdResponse { cwd }.into()))
    }

    async fn latest_command_cwd(
        &self,
        thread_id: String,
    ) -> Result<Option<LegacyAppPathString>, JSONRPCErrorError> {
        let id = ThreadId::from_string(&thread_id)
            .map_err(|err| invalid_request(format!("invalid thread id: {err}")))?;
        let loaded = self.thread_manager.get_thread(id).await.ok();
        let unloaded = loaded.is_none();
        if let Some(thread) = loaded
            && let Some(turn_id) = thread.current_turn_id().await
            && !thread.config().await.ephemeral
        {
            let state = self.thread_state_manager.thread_state(id).await;
            let state = state.lock().await;
            if state.listener_matches(&thread)
                && !state.listener_shutdown
                && let Some(cwd) = state.live_thread_projection().latest_command_cwd(&turn_id)
            {
                return Ok(Some(cwd.clone()));
            }
        }
        let limit = ThreadLatestCommandCwdParams::TURN_LIMIT;
        let legacy_limit = limit as usize;
        if unloaded
            && let Some(store) = self.local_store()
            && matches!(
                store.live_history_mode(id).await,
                Err(ThreadStoreError::ThreadNotFound { .. })
            )
        {
            match store.latest_command_cwd(id, limit).await {
                Ok(cwd) => return Ok(cwd.map(LegacyAppPathString::from_string)),
                Err(ThreadStoreError::Unsupported { .. }) => {
                    // Legacy replay verifies the file's owner and history mode before yielding turns.
                    if let Some(turns) = self
                        .indexed_legacy_command_turns(id, legacy_limit, true)
                        .await
                        && self.thread_manager.get_thread(id).await.is_err()
                        && matches!(
                            store.live_history_mode(id).await,
                            Err(ThreadStoreError::ThreadNotFound { .. })
                        )
                    {
                        return Ok(legacy_command_cwd::latest(turns, legacy_limit));
                    }
                }
                Err(_) => {}
            }
        }
        let cwd = if let Some(store) = self.local_store()
            && self.stored_turns_history_mode(id).await? == Some(ThreadHistoryMode::Paginated)
        {
            store
                .latest_command_cwd(id, limit)
                .await
                .map_err(|error| match error {
                    ThreadStoreError::Unsupported { .. } => invalid_request(
                        "Paginated command history is unavailable for this session. Retry the lookup.",
                    ),
                    other => paginated_history_list_error(other),
                })?
                .map(LegacyAppPathString::from_string)
        } else {
            self.legacy_command_cwd(id, legacy_limit).await?
        };
        Ok(cwd)
    }

    pub(crate) async fn thread_latest_reply(
        &self,
        params: ThreadLatestReplyParams,
    ) -> Result<Option<ClientResponsePayload>, JSONRPCErrorError> {
        let id = ThreadId::from_string(&params.thread_id)
            .map_err(|err| invalid_request(format!("invalid thread id: {err}")))?;
        let message = self.latest_saved_reply(id).await?;
        Ok(Some(ThreadLatestReplyResponse { message }.into()))
    }

    async fn latest_saved_reply(&self, id: ThreadId) -> Result<Option<String>, JSONRPCErrorError> {
        // The paginated read already verifies the selected rollout's header.
        let paginated_error = match self.local_store() {
            Some(store) => match store.latest_reply_excerpt(id).await {
                Ok(message) => return Ok(message),
                Err(error) => error,
            },
            None => ThreadStoreError::Unsupported {
                operation: "thread/latestReply",
            },
        };
        if self.stored_turns_history_mode(id).await? == Some(ThreadHistoryMode::Paginated) {
            return Err(paginated_history_list_error(paginated_error));
        }
        let message = self
            .legacy_turns_for_page(id)
            .await?
            .into_iter()
            .rev()
            .flat_map(|turn| turn.items.into_iter().rev())
            .find_map(|item| match item.payload {
                ThreadItemPayload::AgentMessage { text, .. } if !text.is_empty() => Some(text),
                _ => None,
            });
        Ok(message.map(ThreadLatestReplyResponse::excerpt))
    }

    pub(crate) async fn thread_turns_messages(
        &self,
        params: ThreadTurnsMessagesParams,
    ) -> Result<Option<ClientResponsePayload>, JSONRPCErrorError> {
        let thread_id = ThreadId::from_string(&params.thread_id)
            .map_err(|err| invalid_request(format!("invalid thread id: {err}")))?;
        let stored_mode = self.stored_turns_history_mode(thread_id).await?;
        let page = if stored_mode == Some(ThreadHistoryMode::Paginated) {
            self.paginated_turn_messages(thread_id, params, self.local_store())
                .await?
        } else {
            let turns = self.legacy_turns_for_page(thread_id).await?;
            let page = paginate_thread_turns(
                turns,
                params.cursor.as_deref(),
                params.limit,
                params.sort_direction.unwrap_or(SortDirection::Desc),
                TurnItemsView::Full,
                ThreadTurnStartRange::default(),
            )?;
            ThreadTurnsMessagesResponse {
                data: page
                    .turns
                    .into_iter()
                    .map(ThreadMessageTurn::from)
                    .collect(),
                next_cursor: page.next_cursor,
                backwards_cursor: page.backwards_cursor,
            }
        };
        Ok(Some(page.into()))
    }

    async fn paginated_turn_messages(
        &self,
        thread_id: ThreadId,
        params: ThreadTurnsMessagesParams,
        local: Option<&LocalThreadStore>,
    ) -> Result<ThreadTurnsMessagesResponse, JSONRPCErrorError> {
        let view = if local.is_some() {
            TurnItemsView::NotLoaded
        } else {
            TurnItemsView::Full
        };
        let page = self
            .paginated_thread_turns_page(
                thread_id,
                params.cursor,
                params.limit,
                params.sort_direction,
                view,
                TurnPageProjection {
                    errors: TurnErrorProjection::Omit,
                    ..Default::default()
                },
            )
            .await?;
        let mut data: Vec<ThreadMessageTurn> =
            page.data.into_iter().map(|row| row.turn.into()).collect();
        if let Some(store) = local {
            store
                .read_turn_messages(thread_id, &mut data)
                .await
                .map_err(paginated_history_list_error)?;
        }
        Ok(ThreadTurnsMessagesResponse {
            data,
            next_cursor: page.next_cursor,
            backwards_cursor: page.backwards_cursor,
        })
    }

    pub(super) fn local_store(&self) -> Option<&LocalThreadStore> {
        self.thread_store.as_any().downcast_ref()
    }

    pub(crate) async fn thread_metadata_list(
        &self,
        params: ThreadMetadataListParams,
    ) -> Result<Option<ClientResponsePayload>, JSONRPCErrorError> {
        let store = self
            .local_store()
            .ok_or_else(|| unsupported_thread_store_operation("list_metadata"))?;
        self.turn_cache
            .list(store, params)
            .await
            .map(|response| Some(response.into()))
            .map_err(paginated_history_list_error)
    }

    pub(crate) async fn thread_items_list(
        &self,
        request_id: &ConnectionRequestId,
        mut params: ThreadItemsListParams,
    ) -> Result<Option<ClientResponsePayload>, JSONRPCErrorError> {
        let cursor_kind = match &params.cursor {
            None => "none",
            Some(ThreadItemsListCursor::Opaque(_)) => "opaque",
            Some(ThreadItemsListCursor::Anchor(ThreadItemsListAnchor::Item { .. })) => {
                "item_anchor"
            }
        };
        let started = std::time::Instant::now();
        params.defer_images = params.defer_images && self.can_defer_images().await;
        let options = images::ListProjection {
            defer_tool_output: false,
            defer_images: params.defer_images,
            omit_audio_data: params.omit_audio_data,
        };
        let result = self.thread_items_list_response_inner(params).await;
        let page = result.as_ref().ok();
        tracing::debug!(
            request_id = %request_id.request_id,
            cursor_kind,
            item_count = page.map(|page| page.data.len()),
            has_next_page = page.map(|page| page.next_cursor.is_some()),
            duration_ms = started.elapsed().as_millis() as u64,
            success = result.is_ok(),
            "thread/items/list page load finished"
        );
        let page = result?;
        let data = self.thread_item_rows(page.data, options).await?;
        let page = ThreadItemsListPage {
            data,
            next_cursor: page.next_cursor,
            backwards_cursor: page.backwards_cursor,
        };
        Ok(Some(page.into()))
    }

    async fn thread_item_rows(
        &self,
        entries: Vec<ThreadItemEntry>,
        options: images::ListProjection,
    ) -> Result<ThreadItemRows, JSONRPCErrorError> {
        if (options.defer_images || options.omit_audio_data)
            && entries.iter().any(|entry| options.may_project(&entry.item))
        {
            return tokio::task::spawn_blocking(move || images::project_items(entries, options))
                .await
                .map_err(|_| internal_error("image reference worker failed"));
        }
        Ok(ThreadListRows::Original(entries))
    }

    async fn can_defer_images(&self) -> bool {
        // Each deferred image read reloads the containing SQLite item. Keep images
        // inline on NFS and when we cannot determine the filesystem type.
        matches!(self.config.sqlite_config().is_nfs().await, Ok(false))
    }

    async fn can_defer_full_turn_images(&self) -> bool {
        // Only these platforms probe the SQLite filesystem.
        cfg!(any(target_os = "linux", target_os = "macos"))
            && self.local_store().is_some()
            && self.can_defer_images().await
    }

    pub(crate) async fn thread_items_read(
        &self,
        mut params: ThreadItemsReadParams,
    ) -> Result<Option<ClientResponsePayload>, JSONRPCErrorError> {
        params.defer_images = params.defer_images && self.can_defer_images().await;
        let options = images::ListProjection {
            defer_tool_output: false,
            defer_images: params.defer_images,
            omit_audio_data: false,
        };
        let response = Self::read_thread_items(self.thread_store.as_ref(), params).await?;
        let data = self.thread_item_rows(response.data, options).await?;
        Ok(Some(ThreadItemsReadResponse { data }.into()))
    }

    pub(crate) async fn thread_image_read(
        &self,
        params: ThreadImageReadParams,
    ) -> Result<Option<ClientResponsePayload>, JSONRPCErrorError> {
        let items = Self::read_stored_items(
            self.thread_store.as_ref(),
            &params.thread_id,
            params.turn_id.clone(),
            vec![params.item_id.clone()],
            ImageHydration::Single(params.index as usize),
        )
        .await?;
        let item = items
            .into_iter()
            .find(|entry| entry.turn_id == params.turn_id && entry.payload.id() == params.item_id)
            .ok_or_else(|| invalid_request("image is unavailable"))?;
        let image = tokio::task::spawn_blocking(move || {
            images::read_image(
                item.payload,
                params.index as usize,
                params.source_key.as_deref(),
            )
        })
        .await
        .map_err(|_| internal_error("image read worker failed"))?
        .ok_or_else(|| invalid_request("image is unavailable"))?;
        Ok(Some(image.into()))
    }

    pub(crate) async fn thread_timeline_list(
        &self,
        params: ThreadTimelineListParams,
    ) -> Result<Option<ClientResponsePayload>, JSONRPCErrorError> {
        let thread_id = ThreadId::from_string(&params.thread_id)
            .map_err(|error| invalid_request(format!("invalid thread id: {error}")))?;
        let page = self
            .thread_store
            .list_timeline(StoreListTimelineParams {
                thread_id,
                cursor: params.cursor,
                page_size: params
                    .limit
                    .map(|limit| limit as usize)
                    .unwrap_or(THREAD_ITEMS_DEFAULT_LIMIT)
                    .clamp(1, THREAD_ITEMS_MAX_LIMIT),
            })
            .await
            .map_err(paginated_history_list_error)?;
        Ok(Some(
            ThreadTimelineListResponse {
                data: page.items,
                next_cursor: page.next_cursor,
                active_realtime_session_at_page_start: page.active_realtime_session_at_page_start,
            }
            .into(),
        ))
    }

    pub(crate) async fn thread_shell_command(
        &self,
        request_id: &ConnectionRequestId,
        params: ThreadShellCommandParams,
    ) -> Result<Option<ClientResponsePayload>, JSONRPCErrorError> {
        self.thread_shell_command_inner(request_id, params)
            .await
            .map(|response| Some(response.into()))
    }

    pub(crate) async fn thread_approve_guardian_denied_action(
        &self,
        request_id: &ConnectionRequestId,
        params: ThreadApproveGuardianDeniedActionParams,
    ) -> Result<Option<ClientResponsePayload>, JSONRPCErrorError> {
        self.thread_approve_guardian_denied_action_inner(request_id, params)
            .await
            .map(|response| Some(response.into()))
    }

    pub(crate) async fn conversation_summary(
        &self,
        params: GetConversationSummaryParams,
    ) -> Result<Option<ClientResponsePayload>, JSONRPCErrorError> {
        self.get_thread_summary_response_inner(params)
            .await
            .map(|response| Some(response.into()))
    }

    pub(super) async fn load_thread(
        &self,
        thread_id: &str,
    ) -> Result<(ThreadId, Arc<CodexThread>), JSONRPCErrorError> {
        // Resolve the core conversation handle from a v2 thread id string.
        let thread_id = ThreadId::from_string(thread_id)
            .map_err(|err| invalid_request(format!("invalid thread id: {err}")))?;

        let thread = self
            .thread_manager
            .get_thread(thread_id)
            .await
            .map_err(|_| invalid_request(format!("thread not found: {thread_id}")))?;

        Ok((thread_id, thread))
    }

    pub(super) async fn acquire_thread_list_state_permit(
        &self,
    ) -> Result<SemaphorePermit<'_>, JSONRPCErrorError> {
        self.thread_list_state_permit.acquire_exclusive().await
    }

    async fn set_app_server_client_info(
        thread: &CodexThread,
        app_server_client_name: Option<String>,
        app_server_client_version: Option<String>,
    ) -> Result<(), JSONRPCErrorError> {
        thread
            .set_app_server_client_info(app_server_client_name, app_server_client_version)
            .await
            .map_err(|err| internal_error(format!("failed to set app server client info: {err}")))
    }

    async fn finalize_thread_teardown(&self, thread_id: ThreadId) {
        self.outgoing
            .cancel_requests_for_thread(thread_id, /*error*/ None)
            .await;
        // The state entry owns the resume lock. Remove the watch while a cold resume
        // still has to wait for this teardown to finish.
        self.thread_watch_manager
            .remove_thread(&thread_id.to_string())
            .await;
        self.thread_state_manager
            .remove_thread_state(thread_id)
            .await;
    }

    async fn thread_unsubscribe_response_inner(
        &self,
        params: ThreadUnsubscribeParams,
        connection_id: ConnectionId,
    ) -> Result<ThreadUnsubscribeResponse, JSONRPCErrorError> {
        let thread_id = ThreadId::from_string(&params.thread_id)
            .map_err(|err| invalid_request(format!("invalid thread id: {err}")))?;

        // Terminal cleanup must not remove a replacement published by a cold resume.
        let _goal_resume_guard = self.thread_state_manager.lock_goal_resume(thread_id).await;
        let was_subscribed = self
            .thread_state_manager
            .unsubscribe_connection_from_thread(thread_id, connection_id)
            .await;

        if self.thread_manager.get_thread(thread_id).await.is_err() {
            if !self.thread_state_manager.has_subscribers(thread_id).await {
                self.finalize_thread_teardown(thread_id).await;
            }
            return Ok(ThreadUnsubscribeResponse {
                status: ThreadUnsubscribeStatus::NotLoaded,
            });
        };

        let status = if was_subscribed {
            ThreadUnsubscribeStatus::Unsubscribed
        } else {
            ThreadUnsubscribeStatus::NotSubscribed
        };
        Ok(ThreadUnsubscribeResponse { status })
    }

    async fn prepare_thread_for_archive(
        &self,
        thread_id: ThreadId,
    ) -> Result<(), JSONRPCErrorError> {
        self.prepare_thread_for_removal(thread_id, "archive").await
    }

    pub(super) async fn prepare_thread_for_removal(
        &self,
        thread_id: ThreadId,
        operation: &str,
    ) -> Result<(), JSONRPCErrorError> {
        let removed_conversation = self
            .thread_manager
            .remove_thread_for_client(&thread_id)
            .await
            .map_err(|err| core_thread_write_error(operation, err))?;
        if let Some(conversation) = removed_conversation {
            info!("thread {thread_id} was active; shutting down");
            match wait_for_thread_shutdown(&conversation).await {
                ThreadShutdownResult::Complete => {}
                ThreadShutdownResult::SubmitFailed => {
                    error!(
                        "failed to submit Shutdown to thread {thread_id}; proceeding with {operation}"
                    );
                }
                ThreadShutdownResult::TimedOut => {
                    warn!("thread {thread_id} shutdown timed out; proceeding with {operation}");
                }
            }
        }
        self.finalize_thread_teardown(thread_id).await;
        Ok(())
    }

    fn listener_task_context(&self) -> ListenerTaskContext {
        ListenerTaskContext {
            thread_manager: Arc::clone(&self.thread_manager),
            thread_store: Arc::clone(&self.thread_store),
            thread_state_manager: self.thread_state_manager.clone(),
            outgoing: Arc::clone(&self.outgoing),
            pending_thread_unloads: Arc::clone(&self.pending_thread_unloads),
            thread_watch_manager: self.thread_watch_manager.clone(),
            codex_home: self.config.codex_home.to_path_buf(),
            skills_watcher: Arc::clone(&self.skills_watcher),
            turn_cost_worker: self.turn_cost_worker.clone(),
        }
    }

    async fn ensure_conversation_listener(
        &self,
        conversation_id: ThreadId,
        connection_id: ConnectionId,
        raw_events_enabled: bool,
    ) -> Result<EnsureConversationListenerResult, JSONRPCErrorError> {
        super::thread_lifecycle::ensure_conversation_listener(
            self.listener_task_context(),
            conversation_id,
            connection_id,
            raw_events_enabled,
        )
        .await
    }

    async fn ensure_listener_task_running(
        &self,
        conversation_id: ThreadId,
        conversation: Arc<CodexThread>,
        thread_state: Arc<Mutex<ThreadState>>,
    ) -> Result<(), JSONRPCErrorError> {
        super::thread_lifecycle::ensure_listener_task_running(
            self.listener_task_context(),
            conversation_id,
            conversation,
            thread_state,
        )
        .await
    }

    async fn thread_start_inner(
        &self,
        request_id: ConnectionRequestId,
        params: ThreadStartParams,
        app_server_client_name: Option<String>,
        app_server_client_version: Option<String>,
        client_mcp_extensions: ClientMcpExtensions,
        request_context: RequestContext,
        directory_config: Option<Config>,
    ) -> Result<(), JSONRPCErrorError> {
        let ThreadStartParams {
            use_search_mcp,
            model,
            model_provider,
            allow_provider_model_fallback,
            service_tier,
            cwd,
            disable_implicit_project_trust,
            runtime_workspace_roots,
            approval_policy,
            approvals_reviewer,
            sandbox,
            permissions,
            config,
            service_name,
            mut base_instructions,
            mut developer_instructions,
            dynamic_tools,
            isolated_dynamic_tools,
            selected_capability_roots,
            mock_experimental_field: _mock_experimental_field,
            experimental_raw_events,
            personality,
            multi_agent_mode: _multi_agent_mode,
            ephemeral,
            history_mode,
            session_start_source,
            thread_source,
            project_id,
            daybreak_enabled,
            daybreak_program_propagation_enrolled: _,
            environments,
        } = params;
        let explicit_instructions = if isolated_dynamic_tools {
            let (Some(base), Some(developer)) =
                (base_instructions.take(), developer_instructions.take())
            else {
                return Err(invalid_request(
                    "isolated dynamic tools require explicit baseInstructions and developerInstructions",
                ));
            };
            Some(ExplicitSessionInstructions::new(base, developer))
        } else {
            None
        };
        if matches!(
            history_mode,
            Some(codex_app_server_protocol::ThreadHistoryMode::Paginated)
        ) && !self.thread_store.supports_paginated_history_lists()
        {
            return Err(invalid_request(
                "paginated threads require thread/turns/list and thread/items/list support",
            ));
        }
        if sandbox.is_some() && permissions.is_some() {
            return Err(invalid_request(
                "`permissions` cannot be combined with `sandbox`",
            ));
        }
        if let Some(project_id) = project_id.as_ref() {
            if project_id.is_empty() {
                return Err(invalid_request("projectId must not be empty"));
            }
            let project = self
                .thread_store
                .read_project(project_id.clone())
                .await
                .map_err(|err| match err {
                    ThreadStoreError::Unsupported { operation } => {
                        unsupported_thread_store_operation(operation)
                    }
                    err => internal_error(format!("failed to read project: {err}")),
                })?;
            if project.is_none() {
                return Err(invalid_request(format!("project not found: {project_id}")));
            }
        }
        let runtime_workspace_roots = runtime_workspace_roots
            .map(native_runtime_workspace_roots)
            .transpose()?;
        let environment_requests =
            resolve_turn_environment_requests(self.thread_manager.as_ref(), environments)?;
        let mut typesafe_overrides = self.build_thread_config_overrides(
            model,
            model_provider,
            service_tier,
            cwd,
            runtime_workspace_roots,
            approval_policy,
            approvals_reviewer,
            sandbox,
            permissions,
            base_instructions,
            developer_instructions,
            personality,
        );
        typesafe_overrides.use_search_mcp = use_search_mcp;
        typesafe_overrides.ephemeral = ephemeral;
        typesafe_overrides.reviewer_workspace_roots =
            self.reviewer_workspace_roots(environment_requests.as_deref());
        let listener_task_context = self.listener_task_context();
        let request_trace = request_context.request_trace();
        let config_manager = self.config_manager.clone();
        let thread_store = Arc::clone(&self.thread_store);
        let initial_config_warnings = Arc::clone(&self.initial_config_warnings);
        let outgoing = Arc::clone(&listener_task_context.outgoing);
        let error_request_id = request_id.clone();
        let directory_creator = directory_continuation::identity(&self.auth_manager);
        let thread_start_task = async move {
            if let Err(error) = Self::thread_start_task(
                listener_task_context,
                thread_store,
                config_manager,
                request_id,
                app_server_client_name,
                app_server_client_version,
                client_mcp_extensions,
                config,
                typesafe_overrides,
                disable_implicit_project_trust,
                dynamic_tools,
                explicit_instructions,
                selected_capability_roots.unwrap_or_default(),
                history_mode.map(Into::into),
                session_start_source,
                thread_source.map(Into::into),
                project_id,
                daybreak_enabled,
                environment_requests,
                service_name,
                allow_provider_model_fallback,
                experimental_raw_events,
                request_trace,
                initial_config_warnings,
                directory_config,
                directory_creator,
            )
            .await
            {
                outgoing.send_error(error_request_id, error).await;
            }
        };
        self.background_tasks
            .spawn(thread_start_task.instrument(request_context.span()))
            .await
            .map_err(|_| internal_error("thread startup task stopped before completing"))?;
        Ok(())
    }

    pub(crate) async fn drain_background_tasks(&self) {
        self.background_tasks.close();
        if tokio::time::timeout(Duration::from_secs(10), self.background_tasks.wait())
            .await
            .is_err()
        {
            warn!("timed out waiting for background tasks to shut down; proceeding");
        }
    }

    pub(crate) async fn clear_all_thread_listeners(&self) {
        let registrations = self.thread_state_manager.clear_all_listeners().await;
        // Stopping filesystem watches can block for seconds on macOS.
        // Keep the watcher alive on the blocking worker so cleanup
        // doesn't delay SessionEnd hooks.
        let watcher = Arc::clone(&self.skills_watcher);
        tokio::task::spawn_blocking(move || {
            drop(registrations);
            drop(watcher);
        });
    }

    pub(crate) async fn shutdown_threads(&self) {
        let report = self
            .thread_manager
            .shutdown_all_threads_bounded(Duration::from_secs(10))
            .await;
        for thread_id in report.submit_failed {
            warn!("failed to submit Shutdown to thread {thread_id}");
        }
        for thread_id in report.timed_out {
            warn!("timed out waiting for thread {thread_id} to shut down");
        }
    }

    async fn request_trace_context(
        &self,
        request_id: &ConnectionRequestId,
    ) -> Option<codex_protocol::protocol::W3cTraceContext> {
        self.outgoing.request_trace_context(request_id).await
    }

    async fn submit_core_op(
        &self,
        request_id: &ConnectionRequestId,
        thread: &CodexThread,
        op: Op,
    ) -> CodexResult<String> {
        thread
            .submit_with_trace(op, self.request_trace_context(request_id).await)
            .await
    }

    #[allow(clippy::too_many_arguments)]
    async fn thread_start_task(
        listener_task_context: ListenerTaskContext,
        thread_store: Arc<dyn ThreadStore>,
        config_manager: ConfigManager,
        request_id: ConnectionRequestId,
        app_server_client_name: Option<String>,
        app_server_client_version: Option<String>,
        client_mcp_extensions: ClientMcpExtensions,
        config_overrides: Option<HashMap<String, serde_json::Value>>,
        typesafe_overrides: ConfigOverrides,
        disable_implicit_project_trust: bool,
        dynamic_tools: Option<Vec<DynamicToolSpec>>,
        explicit_instructions: Option<ExplicitSessionInstructions>,
        selected_capability_roots: Vec<SelectedCapabilityRoot>,
        history_mode: Option<ThreadHistoryMode>,
        session_start_source: Option<codex_app_server_protocol::ThreadStartSource>,
        thread_source: Option<codex_protocol::protocol::ThreadSource>,
        project_id: Option<String>,
        daybreak_enabled: Option<bool>,
        environment_requests: Option<Vec<TurnEnvironmentRequest>>,
        service_name: Option<String>,
        allow_provider_model_fallback: bool,
        experimental_raw_events: bool,
        request_trace: Option<W3cTraceContext>,
        initial_config_warnings: Arc<Vec<ConfigWarningNotification>>,
        directory_config: Option<Config>,
        directory_creator: String,
    ) -> Result<(), JSONRPCErrorError> {
        let thread_start_started_at = std::time::Instant::now();
        let requested_cwd = typesafe_overrides.cwd.clone();
        let directory_expected = directory_config
            .as_ref()
            .map(directory_continuation::Expected::capture);
        let mut config = match directory_config {
            Some(config) => config,
            None => config_manager
                .load_with_overrides(config_overrides.clone(), typesafe_overrides.clone())
                .await
                .map_err(|err| config_load_error(&err))?,
        };
        if config.ephemeral && daybreak_enabled.is_some() {
            return Err(invalid_request(
                "daybreakEnabled is not supported for ephemeral threads",
            ));
        }
        // Project-local config can launch host processes, so only the effective
        // permissions after managed constraints can imply project trust.
        let effective_permission_profile = config.permissions.effective_permission_profile();
        let effective_permissions_trust_project = match &effective_permission_profile {
            codex_protocol::models::PermissionProfile::Disabled
            | codex_protocol::models::PermissionProfile::External { .. } => true,
            codex_protocol::models::PermissionProfile::Managed { .. } => {
                effective_permission_profile
                    .file_system_sandbox_policy()
                    .can_write_local_path_with_cwd(config.cwd.as_path(), config.cwd.as_path())
            }
        };

        if explicit_instructions.is_none()
            && requested_cwd.is_some()
            && config.active_project.trust_level.is_none()
            && !config.config_layer_stack.is_projectless()
            && effective_permissions_trust_project
        {
            if disable_implicit_project_trust {
                return Err(invalid_request(
                    "thread start would implicitly trust the project",
                ));
            }
            let trust_target = resolve_root_git_project_for_trust(LOCAL_FS.as_ref(), &config.cwd)
                .await
                .unwrap_or_else(|| config.cwd.clone());
            let current_cli_overrides = config_manager.current_cli_overrides();
            let cli_overrides_with_trust;
            let cli_overrides_for_reload = if let Err(err) =
                codex_core::config::set_project_trust_level(
                    &listener_task_context.codex_home,
                    trust_target.as_path(),
                    TrustLevel::Trusted,
                ) {
                warn!(
                    "failed to persist trusted project state for {}; continuing with in-memory trust for this thread: {err}",
                    trust_target.display()
                );
                let mut project = toml::map::Map::new();
                project.insert(
                    "trust_level".to_string(),
                    TomlValue::String("trusted".to_string()),
                );
                let mut projects = toml::map::Map::new();
                projects.insert(
                    project_trust_key(trust_target.as_path()),
                    TomlValue::Table(project),
                );
                cli_overrides_with_trust = current_cli_overrides
                    .iter()
                    .cloned()
                    .chain(std::iter::once((
                        "projects".to_string(),
                        TomlValue::Table(projects),
                    )))
                    .collect::<Vec<_>>();
                cli_overrides_with_trust.as_slice()
            } else {
                current_cli_overrides.as_slice()
            };

            config = config_manager
                .load_with_cli_overrides(
                    cli_overrides_for_reload,
                    config_overrides,
                    typesafe_overrides,
                    /*fallback_cwd*/ None,
                )
                .await
                .map_err(|err| config_load_error(&err))?;
        }

        // Thread config can include project-local warnings absent at initialization.
        let mut config_warnings = config
            .startup_warnings
            .iter()
            .map(|summary| ConfigWarningNotification {
                summary: summary.clone(),
                details: None,
                path: None,
                range: None,
            })
            .collect::<Vec<_>>();
        if let Ok(Some(err)) =
            codex_core::check_execpolicy_for_warnings(&config.config_layer_stack).await
        {
            config_warnings.push(crate::exec_policy_config_warning(&err));
        }
        for notification in config_warnings {
            if !initial_config_warnings.contains(&notification) {
                listener_task_context
                    .outgoing
                    .send_server_notification_to_connections(
                        &[request_id.connection_id],
                        ServerNotification::ConfigWarning(notification),
                    )
                    .await;
            }
        }

        let environment_requests = environment_requests.unwrap_or_else(|| {
            listener_task_context
                .thread_manager
                .default_environment_requests(&config.cwd, &config.workspace_roots)
        });
        let dynamic_tools = dynamic_tools.unwrap_or_default();
        if !dynamic_tools.is_empty() {
            validate_dynamic_tools(&dynamic_tools).map_err(invalid_request)?;
        }
        // Count callable functions rather than top-level namespace containers.
        let dynamic_tool_count: usize = dynamic_tools
            .iter()
            .map(|tool| match tool {
                DynamicToolSpec::Function(_) => 1,
                DynamicToolSpec::Namespace(namespace) => namespace.tools.len(),
            })
            .sum();
        let history_mode = history_mode.or_else(|| {
            (!config.ephemeral && thread_store.supports_paginated_history_lists())
                .then_some(ThreadHistoryMode::Paginated)
        });
        let plugin_scan = Arc::default();
        config.config_layer_stack.startup_plugin_scan = Arc::downgrade(&plugin_scan);
        let mut start_options = StartThreadOptions::new(config);
        if let Some(instructions) = explicit_instructions {
            start_options.set_explicit_isolation(instructions);
            start_options.thread_extension_init.insert(ToolPolicy {
                dynamic_tools_only: true,
                ..Default::default()
            });
        }
        if experimental_raw_events {
            start_options
                .thread_extension_init
                .insert(codex_core::UsageAttributionPolicy::Retain);
        }
        if !selected_capability_roots.is_empty() {
            start_options
                .thread_extension_init
                .insert(selected_capability_roots);
        }
        let reserved_thread_id = if start_options.config.ephemeral {
            None
        } else {
            stage_pending_thread_metadata(
                listener_task_context.thread_manager.as_ref(),
                thread_store.as_ref(),
                StoreThreadMetadataPatch {
                    project_id: project_id.clone().map(Some),
                    daybreak_enabled,
                    ..Default::default()
                },
                "thread/start",
            )
            .await?
        };
        let thread_id = reserved_thread_id
            .unwrap_or_else(|| listener_task_context.thread_manager.reserve_thread_id());
        start_options.reserved_thread_id = Some(thread_id);
        // Startup can prewarm the Responses socket before start_thread returns.
        // Register the creating client first so that handshake can request attestation.
        listener_task_context
            .thread_state_manager
            .try_add_connection_to_thread(thread_id, request_id.connection_id)
            .await;
        let create_thread_started_at = std::time::Instant::now();
        let new_thread = listener_task_context
            .thread_manager
            .start_thread(StartThreadOptions {
                allow_provider_model_fallback,
                initial_history: match session_start_source
                    .unwrap_or(codex_app_server_protocol::ThreadStartSource::Startup)
                {
                    codex_app_server_protocol::ThreadStartSource::Startup => InitialHistory::New,
                    codex_app_server_protocol::ThreadStartSource::Clear => InitialHistory::Cleared,
                },
                history_mode,
                thread_source,
                dynamic_tools,
                metrics_service_name: service_name,
                parent_trace: request_trace,
                environments: Some(environment_requests),
                client_mcp_extensions,
                ..start_options
            })
            .instrument(tracing::info_span!(
                "app_server.thread_start.create_thread",
                otel.name = "app_server.thread_start.create_thread",
                thread_start.dynamic_tool_count = dynamic_tool_count,
            ))
            .await;
        let NewThread {
            thread_id, thread, ..
        } = match new_thread {
            Ok(new_thread) => new_thread,
            Err(err) => {
                listener_task_context
                    .thread_state_manager
                    .remove_thread_state(thread_id)
                    .await;
                remove_pending_thread_metadata(thread_store.as_ref(), reserved_thread_id).await;
                return Err(match err.details() {
                    CodexErrorDetails::InvalidRequest(message) => invalid_request(message.clone()),
                    CodexErrorDetails::UnsupportedOperation(message) => {
                        method_not_found(message.clone())
                    }
                    _ => internal_error(format!("error creating thread: {err}")),
                });
            }
        };
        listener_task_context
            .thread_state_manager
            .thread_state(thread_id)
            .await
            .lock()
            .await
            .directory_creator = Some((request_id.connection_id, directory_creator));
        let session_telemetry = thread.session_telemetry();
        session_telemetry.record_startup_phase(
            "thread_start_create_thread",
            create_thread_started_at.elapsed(),
            Some("ready"),
        );

        // Web tabs keep unsent drafts locally and need the same session after a daemon restart.
        let retain_for_web_draft = app_server_client_name.as_deref() == Some("codex_agents_web");
        Self::set_app_server_client_info(
            thread.as_ref(),
            app_server_client_name,
            app_server_client_version,
        )
        .await?;

        let isolated_dynamic_tools = thread.session_isolation() == SessionIsolation::Explicit
            && thread.tool_policy().dynamic_tools_only;
        let instruction_sources = thread.legacy_instruction_sources().await;
        let config_snapshot = thread
            .config_snapshot()
            .instrument(tracing::info_span!(
                "app_server.thread_start.config_snapshot",
                otel.name = "app_server.thread_start.config_snapshot",
            ))
            .await;
        if let Some(expected) = directory_expected {
            expected.verify(&config_snapshot)?;
            // The requesting tab resumes this empty replacement after the helper disconnects.
            thread_store
                .as_any()
                .downcast_ref::<LocalThreadStore>()
                .ok_or_else(|| {
                    invalid_request("Continuing an empty session requires local history storage.")
                })?
                .retain_empty_session(thread_id)
                .await
                .map_err(|e| {
                    internal_error(format!(
                        "Could not save the new session and its first history page: {e}"
                    ))
                })?;
            let saved = thread_store
                .read_thread(StoreReadThreadParams {
                    thread_id,
                    include_archived: false,
                    include_history: false,
                })
                .await
                .map_err(|e| internal_error(format!("Could not verify the saved session: {e}")))?;
            if saved.thread_id != thread_id
                || saved
                    .rollout_path
                    .as_deref()
                    .is_none_or(|path| !path.is_file())
                || saved.forked_from_id.is_some()
            {
                return Err(internal_error(
                    "The new session has no resumable history file.",
                ));
            }
        } else if retain_for_web_draft
            && !config_snapshot.ephemeral
            && let Err(error) = retain_new_thread(thread_store.as_ref(), &thread, thread_id).await
        {
            let _ = thread.shutdown_and_wait().await;
            listener_task_context
                .thread_manager
                .remove_thread_if_matches(&thread_id, &thread)
                .await;
            listener_task_context
                .thread_state_manager
                .remove_thread_state(thread_id)
                .await;
            remove_pending_thread_metadata(thread_store.as_ref(), Some(thread_id)).await;
            return Err(thread_store_mutation_error("save the new thread", error));
        }
        let mut thread = build_thread_from_loaded_snapshot(&thread, &config_snapshot)?;
        thread.project_id = project_id.clone();
        thread.daybreak_enabled = daybreak_enabled;

        // Auto-attach a thread listener when starting a thread.
        log_listener_attach_result(
            super::thread_lifecycle::ensure_conversation_listener(
                listener_task_context.clone(),
                thread_id,
                request_id.connection_id,
                experimental_raw_events,
            )
            .instrument(tracing::info_span!(
                "app_server.thread_start.attach_listener",
                otel.name = "app_server.thread_start.attach_listener",
                thread_start.experimental_raw_events = experimental_raw_events,
            ))
            .await,
            thread_id,
            request_id.connection_id,
            "thread",
        );

        listener_task_context
            .thread_watch_manager
            .upsert_thread_silently(&thread.id)
            .instrument(tracing::info_span!(
                "app_server.thread_start.upsert_thread",
                otel.name = "app_server.thread_start.upsert_thread",
            ))
            .await;

        thread.status = resolve_thread_status(
            listener_task_context
                .thread_watch_manager
                .loaded_status_for_thread(&thread.id)
                .instrument(tracing::info_span!(
                    "app_server.thread_start.resolve_status",
                    otel.name = "app_server.thread_start.resolve_status",
                ))
                .await,
            /*has_in_progress_turn*/ false,
        );

        let sandbox = config_snapshot.sandbox_policy().into();
        let cwd = thread.cwd.clone();
        let active_permission_profile =
            thread_response_active_permission_profile(config_snapshot.active_permission_profile);
        let thread_originator = config_snapshot.originator.clone();

        drop(plugin_scan);
        let response = ThreadStartResponse {
            isolated_dynamic_tools,
            thread: thread.clone(),
            disabled_plugin_ids: config_snapshot.disabled_plugin_ids,
            model: config_snapshot.model,
            model_provider: config_snapshot.model_provider_id,
            service_tier: config_snapshot.service_tier,
            cwd,
            runtime_workspace_roots: LegacyAppPathString::from_abs_paths(
                &config_snapshot.workspace_roots,
            ),
            instruction_sources,
            approval_policy: config_snapshot.approval_policy.into(),
            approvals_reviewer: config_snapshot.approvals_reviewer.into(),
            sandbox,
            active_permission_profile,
            reasoning_effort: config_snapshot.reasoning_effort,
            multi_agent_mode: MultiAgentMode::ExplicitRequestOnly,
        };
        let notif = thread_started_notification(thread);
        listener_task_context
            .outgoing
            .send_response_with_thread_originator(request_id, response, thread_originator)
            .instrument(tracing::info_span!(
                "app_server.thread_start.send_response",
                otel.name = "app_server.thread_start.send_response",
            ))
            .await;

        listener_task_context
            .outgoing
            .send_server_notification(ServerNotification::ThreadStarted(notif))
            .instrument(tracing::info_span!(
                "app_server.thread_start.notify_started",
                otel.name = "app_server.thread_start.notify_started",
            ))
            .await;
        session_telemetry.record_startup_phase(
            "thread_start_total",
            thread_start_started_at.elapsed(),
            Some("ready"),
        );
        Ok(())
    }

    fn reviewer_workspace_roots(
        &self,
        environments: Option<&[TurnEnvironmentRequest]>,
    ) -> Option<Vec<codex_utils_path_uri::PathUri>> {
        // Only a single implicit environment inherits the thread's roots for review.
        match environments {
            Some([only]) => Some(only.workspace_roots.clone()),
            Some(_) => Some(Vec::new()),
            None => (self
                .thread_manager
                .environment_manager()
                .default_environment_ids()
                .len()
                != 1)
                .then(Vec::new),
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn build_thread_config_overrides(
        &self,
        model: Option<String>,
        model_provider: Option<String>,
        service_tier: Option<Option<String>>,
        cwd: Option<String>,
        runtime_workspace_roots: Option<Vec<AbsolutePathBuf>>,
        approval_policy: Option<codex_app_server_protocol::AskForApproval>,
        approvals_reviewer: Option<codex_app_server_protocol::ApprovalsReviewer>,
        sandbox: Option<SandboxMode>,
        permissions: Option<String>,
        base_instructions: Option<String>,
        developer_instructions: Option<String>,
        personality: Option<Personality>,
    ) -> ConfigOverrides {
        ConfigOverrides {
            model,
            model_provider,
            service_tier,
            cwd: cwd.map(PathBuf::from),
            workspace_roots: runtime_workspace_roots,
            default_permissions: permissions,
            approval_policy: approval_policy
                .map(codex_app_server_protocol::AskForApproval::to_core),
            approvals_reviewer: approvals_reviewer
                .map(codex_app_server_protocol::ApprovalsReviewer::to_core),
            sandbox_mode: sandbox.map(SandboxMode::to_core),
            codex_linux_sandbox_exe: self.arg0_paths.codex_linux_sandbox_exe.clone(),
            base_instructions,
            developer_instructions,
            personality,
            ..Default::default()
        }
    }

    async fn thread_archive_response(
        &self,
        params: ThreadArchiveParams,
    ) -> Result<(ThreadArchiveResponse, Vec<String>), JSONRPCErrorError> {
        let thread_id = ThreadId::from_string(&params.thread_id)
            .map_err(|err| invalid_request(format!("invalid session id: {err}")))?;

        let subtree_thread_ids = self.state_db_spawn_subtree_thread_ids(thread_id).await?;

        // Fresh threads have no rollout until their first turn. Materialize the
        // loaded persistent thread before looking it up for archival.
        if let Ok(thread) = self.thread_manager.get_thread(thread_id).await
            && !thread.config_snapshot().await.ephemeral
        {
            self.thread_store
                .persist_thread(thread_id, PersistContext::Standard)
                .await
                .map_err(|err| thread_store_mutation_error("archive", err))?;
        }

        let mut archive_thread_ids = Vec::new();
        match self
            .thread_store
            .read_thread(StoreReadThreadParams {
                thread_id,
                include_archived: false,
                include_history: false,
            })
            .await
        {
            Ok(thread) => {
                if thread.archived_at.is_none() {
                    archive_thread_ids.push(thread_id);
                }
            }
            Err(err) => return Err(thread_store_mutation_error("archive", err)),
        }
        for descendant_thread_id in subtree_thread_ids.iter().copied().skip(1) {
            match self
                .thread_store
                .read_thread(StoreReadThreadParams {
                    thread_id: descendant_thread_id,
                    include_archived: true,
                    include_history: false,
                })
                .await
            {
                Ok(thread) => {
                    if thread.archived_at.is_none() {
                        archive_thread_ids.push(descendant_thread_id);
                    }
                }
                Err(err) => {
                    warn!(
                        "failed to read spawned descendant thread {descendant_thread_id} while archiving {thread_id}: {err}"
                    );
                }
            }
        }

        if archive_thread_ids.is_empty() {
            return Ok((ThreadArchiveResponse {}, Vec::new()));
        }

        archive_thread_ids[1..].reverse();
        // Collaboration may resume an archived descendant without unarchiving it.
        self.prepare_thread_for_archive(thread_id).await?;
        for &descendant_thread_id in subtree_thread_ids.iter().skip(1).rev() {
            self.prepare_thread_for_archive(descendant_thread_id)
                .await?;
        }

        let archived_thread_ids = self
            .thread_store
            .archive_threads(StoreArchiveThreadsParams {
                thread_ids: archive_thread_ids,
                writer_lock_thread_ids: subtree_thread_ids,
            })
            .await
            .map_err(|err| thread_store_mutation_error("archive", err))?
            .into_iter()
            .map(|thread_id| thread_id.to_string())
            .collect();
        Ok((ThreadArchiveResponse {}, archived_thread_ids))
    }

    pub(super) async fn state_db_spawn_subtree_thread_ids(
        &self,
        thread_id: ThreadId,
    ) -> Result<Vec<ThreadId>, JSONRPCErrorError> {
        self.thread_manager
            .list_agent_subtree_thread_ids(thread_id)
            .await
            .map_err(|err| {
                internal_error(format!(
                    "failed to list spawned descendants for thread id {thread_id}: {err}"
                ))
            })
    }

    async fn thread_increment_elicitation_inner(
        &self,
        params: ThreadIncrementElicitationParams,
    ) -> Result<ThreadIncrementElicitationResponse, JSONRPCErrorError> {
        let (_, thread) = self.load_thread(&params.thread_id).await?;
        let count = thread
            .increment_out_of_band_elicitation_count()
            .await
            .map_err(|err| {
                internal_error(format!(
                    "failed to increment out-of-band elicitation counter: {err}"
                ))
            })?;
        Ok(ThreadIncrementElicitationResponse {
            count,
            paused: count > 0,
        })
    }

    async fn thread_decrement_elicitation_inner(
        &self,
        params: ThreadDecrementElicitationParams,
    ) -> Result<ThreadDecrementElicitationResponse, JSONRPCErrorError> {
        let (_, thread) = self.load_thread(&params.thread_id).await?;
        let count = thread
            .decrement_out_of_band_elicitation_count()
            .await
            .map_err(|err| match err.details() {
                CodexErrorDetails::InvalidRequest(message) => invalid_request(message.clone()),
                _ => internal_error(format!(
                    "failed to decrement out-of-band elicitation counter: {err}"
                )),
            })?;
        Ok(ThreadDecrementElicitationResponse {
            count,
            paused: count > 0,
        })
    }

    async fn thread_set_name_response_inner(
        &self,
        params: ThreadSetNameParams,
    ) -> Result<(ThreadSetNameResponse, Option<ThreadNameUpdatedNotification>), JSONRPCErrorError>
    {
        let ThreadSetNameParams { thread_id, name } = params;
        let thread_id = ThreadId::from_string(&thread_id)
            .map_err(|err| invalid_request(format!("invalid thread id: {err}")))?;
        let Some(name) = codex_core::util::normalize_thread_name(&name) else {
            return Err(invalid_request("thread name must not be empty"));
        };

        let _thread_list_state_permit = self.acquire_thread_list_state_permit().await?;
        self.thread_manager
            .update_thread_metadata(
                thread_id,
                StoreThreadMetadataPatch {
                    name: Some(Some(name.clone())),
                    ..Default::default()
                },
                /*include_archived*/ false,
            )
            .await
            .map_err(|err| core_thread_write_error("set thread name", err))?;

        Ok((
            ThreadSetNameResponse {},
            Some(ThreadNameUpdatedNotification {
                thread_id: thread_id.to_string(),
                thread_name: Some(name),
            }),
        ))
    }

    async fn thread_memory_mode_set_response_inner(
        &self,
        params: ThreadMemoryModeSetParams,
    ) -> Result<ThreadMemoryModeSetResponse, JSONRPCErrorError> {
        let ThreadMemoryModeSetParams { thread_id, mode } = params;
        let thread_id = ThreadId::from_string(&thread_id)
            .map_err(|err| invalid_request(format!("invalid thread id: {err}")))?;

        self.thread_manager
            .update_thread_metadata(
                thread_id,
                StoreThreadMetadataPatch {
                    memory_mode: Some(mode.to_core()),
                    ..Default::default()
                },
                /*include_archived*/ false,
            )
            .await
            .map_err(|err| core_thread_write_error("set thread memory mode", err))?;

        Ok(ThreadMemoryModeSetResponse {})
    }

    async fn memory_reset_response_inner(&self) -> Result<MemoryResetResponse, JSONRPCErrorError> {
        let state_db = self
            .state_db
            .clone()
            .ok_or_else(|| internal_error("sqlite state db unavailable for memory reset"))?;

        state_db.clear_all_memory_data().await.map_err(|err| {
            internal_error(format!("failed to clear memory rows in memories db: {err}"))
        })?;

        clear_memory_roots_contents(&self.config.codex_home)
            .await
            .map_err(|err| {
                internal_error(format!(
                    "failed to clear memory directories under {}: {err}",
                    self.config.codex_home.display()
                ))
            })?;

        Ok(MemoryResetResponse {})
    }

    async fn thread_metadata_update_response_inner(
        &self,
        params: ThreadMetadataUpdateParams,
    ) -> Result<ThreadMetadataUpdateResponse, JSONRPCErrorError> {
        let ThreadMetadataUpdateParams {
            thread_id,
            project_id,
            git_info,
            daybreak_enabled,
        } = params;
        let thread_uuid = ThreadId::from_string(&thread_id)
            .map_err(|err| invalid_request(format!("invalid thread id: {err}")))?;

        if let Some(project_id) = project_id.as_ref()
            && !project_id.is_empty()
        {
            let project = self
                .thread_store
                .read_project(project_id.clone())
                .await
                .map_err(|err| match err {
                    ThreadStoreError::Unsupported { operation } => {
                        unsupported_thread_store_operation(operation)
                    }
                    err => internal_error(format!("failed to read project: {err}")),
                })?;
            if project.is_none() {
                return Err(invalid_request(format!("project not found: {project_id}")));
            }
        }

        if git_info.is_none() && project_id.is_none() && daybreak_enabled.is_none() {
            return Err(invalid_request(
                "thread metadata update must include at least one field",
            ));
        }

        let git_info = git_info
            .map(
                |ThreadMetadataGitInfoUpdateParams {
                     sha,
                     branch,
                     origin_url,
                 }| {
                    if sha.is_none() && branch.is_none() && origin_url.is_none() {
                        return Err(invalid_request("gitInfo must include at least one field"));
                    }

                    let origin_url =
                        Self::normalize_thread_metadata_git_field(origin_url, "gitInfo.originUrl")?;
                    let origin_url = match origin_url {
                        Some(Some(origin_url)) => {
                            Some(Some(SanitizedGitUrl::try_from(origin_url).map_err(
                                |_| invalid_request("gitInfo.originUrl must be a valid Git remote"),
                            )?))
                        }
                        Some(None) => Some(None),
                        None => None,
                    };

                    Ok(StoreGitInfoPatch {
                        sha: Self::normalize_thread_metadata_git_field(sha, "gitInfo.sha")?,
                        branch: Self::normalize_thread_metadata_git_field(
                            branch,
                            "gitInfo.branch",
                        )?,
                        origin_url,
                    })
                },
            )
            .transpose()?;

        let project_update: StoreClearableField<String> = if let Some(project_id) = project_id {
            if project_id.is_empty() {
                Some(None)
            } else {
                Some(Some(project_id))
            }
        } else {
            None
        };
        let updated_thread = {
            let _thread_list_state_permit = self.acquire_thread_list_state_permit().await?;
            let previous_project_id = if project_update.is_some() {
                Some(
                    self.read_thread_view(thread_uuid, /*include_turns*/ false)
                        .await
                        .map_err(thread_read_view_error)?
                        .project_id,
                )
            } else {
                None
            };
            let patch = StoreThreadMetadataPatch {
                git_info,
                project_id: project_update.clone(),
                daybreak_enabled,
                ..Default::default()
            };
            let updated_thread = self
                .thread_manager
                .update_thread_metadata(thread_uuid, patch, /*include_archived*/ true)
                .await
                .map_err(|err| core_thread_write_error("update thread metadata", err))?;
            if let Some(project_id) = project_update.as_ref()
                && previous_project_id.as_ref() != Some(project_id)
            {
                self.outgoing
                    .send_server_notification(ServerNotification::ThreadProjectUpdated(
                        ThreadProjectUpdatedNotification {
                            thread_id: thread_id.clone(),
                            project_id: project_id.clone(),
                        },
                    ))
                    .await;
            }
            updated_thread
        };
        let (mut thread, _) = thread_from_stored_thread(
            updated_thread,
            self.config.model_provider_id.as_str(),
            &self.config.cwd,
        )?;
        if let Ok(loaded_thread) = self.thread_manager.get_thread(thread_uuid).await {
            thread.session_id = loaded_thread.startup_metadata().session_id.to_string();
            let config_snapshot = loaded_thread.config_snapshot().await;
            apply_live_thread_settings(&mut thread, &loaded_thread, &config_snapshot);
        }
        self.attach_thread_name(thread_uuid, &mut thread).await;
        thread.status = resolve_thread_status(
            self.thread_watch_manager
                .loaded_status_for_thread(&thread.id)
                .await,
            /*has_in_progress_turn*/ false,
        );

        Ok(ThreadMetadataUpdateResponse { thread })
    }

    fn normalize_thread_metadata_git_field(
        value: Option<Option<String>>,
        name: &str,
    ) -> Result<Option<Option<String>>, JSONRPCErrorError> {
        match value {
            Some(Some(value)) => {
                let value = value.trim().to_string();
                if value.is_empty() {
                    return Err(invalid_request(format!("{name} must not be empty")));
                }
                Ok(Some(Some(value)))
            }
            Some(None) => Ok(Some(None)),
            None => Ok(None),
        }
    }

    async fn thread_unarchive_response(
        &self,
        params: ThreadUnarchiveParams,
    ) -> Result<(ThreadUnarchiveResponse, Vec<ThreadId>), JSONRPCErrorError> {
        let thread_id = ThreadId::from_string(&params.thread_id)
            .map_err(|err| invalid_request(format!("invalid session id: {err}")))?;

        let subtree_thread_ids = self
            .state_db_spawn_subtree_thread_ids(thread_id)
            .await
            .unwrap_or_else(|err| {
                warn!("failed to list spawned descendants while unarchiving {thread_id}: {err:?}");
                vec![thread_id]
            });
        let fallback_provider = self.config.model_provider_id.clone();
        let (stored_thread, restored_thread_ids) = self
            .thread_store
            .unarchive_threads(
                StoreArchiveThreadParams { thread_id },
                subtree_thread_ids.into_iter().skip(1).collect(),
            )
            .await
            .map_err(|err| thread_store_mutation_error("unarchive", err))?;
        let (mut thread, _) =
            thread_from_stored_thread(stored_thread, fallback_provider.as_str(), &self.config.cwd)?;

        if let Ok(loaded_thread) = self.thread_manager.get_thread(thread_id).await {
            let config_snapshot = loaded_thread.config_snapshot().await;
            apply_live_thread_settings(&mut thread, &loaded_thread, &config_snapshot);
        }
        thread.status = resolve_thread_status(
            self.thread_watch_manager
                .loaded_status_for_thread(&thread.id)
                .await,
            /*has_in_progress_turn*/ false,
        );
        self.attach_thread_name(thread_id, &mut thread).await;
        Ok((ThreadUnarchiveResponse { thread }, restored_thread_ids))
    }

    async fn thread_revert_response(
        &self,
        request_id: &ConnectionRequestId,
        params: ThreadRevertParams,
        app_server_client_name: Option<String>,
        app_server_client_version: Option<String>,
    ) -> Result<(ThreadRevertResponse, String), JSONRPCErrorError> {
        let _thread_list_state_permit = self.acquire_thread_list_state_permit().await?;
        let ThreadRevertParams {
            thread_id,
            before_turn_id,
        } = params;
        let (thread_id, thread) = self.load_thread(&thread_id).await?;
        ensure_direct_input_allowed(thread.as_ref()).await?;
        let config_snapshot = thread.config_snapshot().await;
        if config_snapshot.ephemeral {
            return Err(invalid_request(
                "ephemeral threads do not support thread/revert",
            ));
        }
        if !matches!(config_snapshot.history_mode, ThreadHistoryMode::Paginated) {
            return Err(invalid_request(
                "thread/revert only supports paginated threads",
            ));
        }
        // Give the replacement its own pending lifetime before removal revokes the old runtime.
        let ema_cancellation = thread
            .config()
            .await
            .config_layer_stack
            .mcp_ema_cancellation()
            .for_startup();

        // Subscribe before shutdown so a pending idle unload either rejects this request or can
        // no longer race the replacement runtime. The same listener then drains Core's shutdown
        // events before we replace it.
        if matches!(
            self.ensure_conversation_listener(
                thread_id,
                request_id.connection_id,
                /*raw_events_enabled*/ false,
            )
            .await?,
            EnsureConversationListenerResult::ConnectionClosed
        ) {
            return Err(internal_error(format!(
                "connection closed before thread {thread_id} could be reverted"
            )));
        }
        let thread_state = self.thread_state_manager.thread_state(thread_id).await;
        let mut shutdown_drain = thread_state
            .lock()
            .await
            .shutdown_drain
            .clone()
            .ok_or_else(|| {
                internal_error(format!(
                    "thread {thread_id} has no listener to drain shutdown events"
                ))
            })?;

        match wait_for_thread_shutdown(&thread).await {
            ThreadShutdownResult::Complete => {}
            ThreadShutdownResult::SubmitFailed => {
                return Err(internal_error(format!(
                    "failed to shut down thread {thread_id} before revert"
                )));
            }
            ThreadShutdownResult::TimedOut => {
                return Err(internal_error(format!(
                    "timed out shutting down thread {thread_id} before revert"
                )));
            }
        }
        tokio::time::timeout(
            Duration::from_secs(10),
            shutdown_drain.wait_for(|drained| *drained),
        )
        .await
        .map_err(|_| {
            internal_error(format!(
                "timed out waiting for thread {thread_id} listener to drain shutdown events"
            ))
        })?
        .map_err(|_| {
            internal_error(format!(
                "thread {thread_id} listener stopped before draining shutdown events"
            ))
        })?;
        // Shutdown drains accepted settings changes. Capture their final values
        // before replacing the runtime, even if the user reverted during a save.
        let mut config = thread.config().await.as_ref().clone();
        config.config_layer_stack = config
            .config_layer_stack
            .with_mcp_ema_cancellation(ema_cancellation);
        let runtime_snapshot = ThreadRevertRuntimeSnapshot {
            config,
            settings: thread.restorable_thread_settings().await,
            client_mcp_extensions: thread.client_mcp_extensions(),
        };

        // The listener is drained: even an interrupted turn is durable now. Inspect only the
        // suffix being reverted and remember the revision, not a collection of turn IDs.
        let receipt_to_retire = async {
            let Some(db) = self.state_db.as_ref() else {
                return anyhow::Ok(None);
            };
            let Some(state) = db
                .thread_read_states(&[thread_id])
                .await?
                .remove(&thread_id)
            else {
                return Ok(None);
            };
            let Some(turn_id) = state.first_unread_turn.as_ref().filter(|id| !id.is_empty()) else {
                return Ok(None);
            };
            let mut cursor = None;
            loop {
                let page = self
                    .thread_store
                    .list_turns(codex_thread_store::ListTurnsParams {
                        thread_id,
                        include_archived: false,
                        cursor: cursor.clone(),
                        page_size: THREAD_TURNS_MAX_LIMIT,
                        sort_direction: codex_thread_store::SortDirection::Desc,
                        items_view: codex_thread_store::StoredTurnItemsView::NotLoaded,
                    })
                    .await?;
                for turn in page.turns {
                    if turn.turn_id == *turn_id {
                        return Ok(Some(state.revision));
                    }
                    if turn.turn_id == before_turn_id {
                        return Ok(None);
                    }
                }
                let Some(next) = page.next_cursor else {
                    return Ok(None);
                };
                if cursor.as_ref() == Some(&next) {
                    anyhow::bail!("thread/revert turn cursor did not advance");
                }
                cursor = Some(next);
            }
        }
        .await;
        if self
            .thread_manager
            .remove_thread(&thread_id)
            .await
            .is_none()
        {
            return Err(internal_error(format!(
                "thread {thread_id} disappeared before revert"
            )));
        }
        // Keep thread state and subscriptions across the internal reload. Full teardown would
        // force clients to call thread/resume after a successful revert.
        self.outgoing
            .cancel_requests_for_thread(thread_id, /*error*/ None)
            .await;

        let revert_result = self
            .thread_store
            .revert_thread(codex_thread_store::RevertThreadParams {
                thread_id,
                before_turn_id,
                multi_agent_version: thread.multi_agent_version(),
            })
            .await
            .map_err(|err| thread_store_mutation_error("revert", err));
        // Receipt lookup or update errors cannot prevent reload or misreport a committed revert.
        // A concurrent mark wins over this cleanup, even while the thread was being truncated.
        if revert_result.is_ok()
            && let Some(db) = self.state_db.as_ref()
        {
            let retirement = match receipt_to_retire {
                Ok(Some(revision)) => db
                    .update_thread_read_state(
                        thread_id,
                        &revision,
                        codex_state::ReadStateOperation::Read,
                    )
                    .await
                    .map(|update| matches!(update, codex_state::ReadStateUpdate::Applied(_))),
                Ok(None) => Ok(false),
                Err(err) => Err(err),
            };
            match retirement {
                Ok(true) => {
                    super::thread_read_state::notify(db, &self.outgoing, thread_id).await;
                }
                Ok(false) => {}
                Err(err) => {
                    tracing::warn!("reverted history but could not update unread position: {err}")
                }
            }
        }
        let response = self
            .reload_paginated_thread(
                request_id,
                thread_id,
                runtime_snapshot,
                app_server_client_name,
                app_server_client_version,
            )
            .await?;
        revert_result?;
        Ok((response, thread_id.to_string()))
    }

    async fn reload_paginated_thread(
        &self,
        request_id: &ConnectionRequestId,
        thread_id: ThreadId,
        runtime_snapshot: ThreadRevertRuntimeSnapshot,
        app_server_client_name: Option<String>,
        app_server_client_version: Option<String>,
    ) -> Result<ThreadRevertResponse, JSONRPCErrorError> {
        let ThreadRevertRuntimeSnapshot {
            mut config,
            mut settings,
            client_mcp_extensions,
        } = runtime_snapshot;
        // Resolve the saved reviewer request against the replacement's Guardian policy at startup.
        config.requested_approvals_reviewer = settings
            .requested_approvals_reviewer
            .or(settings.approvals_reviewer);
        settings.approvals_reviewer = None;
        if let Some(collaboration_mode) = settings.collaboration_mode.as_ref() {
            config.model = Some(collaboration_mode.model().to_string());
        }
        if let Some(service_tier) = settings.service_tier.as_ref() {
            config.service_tier.clone_from(service_tier);
        }
        config.personality = settings.personality;
        let thread_id_string = thread_id.to_string();
        let stored_thread = self
            .read_stored_thread_for_resume(
                thread_id_string.as_str(),
                /*path*/ None,
                /*include_history*/ false,
            )
            .await?;
        let (thread_history, resume_source_thread) = self
            .load_resume_initial_history_from_stored_thread(
                stored_thread,
                /*prepared_history*/ None,
            )
            .await?;
        let response_history = thread_history.clone();
        let NewThread {
            thread_id: resumed_thread_id,
            thread: codex_thread,
            session_configured,
            ..
        } = self
            .thread_manager
            .resume_thread_with_history(
                config,
                thread_history,
                self.auth_manager.clone(),
                self.request_trace_context(request_id).await,
                client_mcp_extensions,
            )
            .await
            .map_err(|err| internal_error(format!("error reloading thread after revert: {err}")))?;
        if resumed_thread_id != thread_id {
            return Err(internal_error(format!(
                "thread {thread_id} reloaded as {resumed_thread_id} after revert"
            )));
        }
        codex_thread
            .restore_thread_settings(settings)
            .await
            .map_err(|err| {
                internal_error(format!(
                    "failed to restore thread settings after revert: {err}"
                ))
            })?;
        // Replace the resume-time checkpoint written from the original config.
        codex_thread
            .checkpoint_thread_settings()
            .await
            .map_err(|err| {
                internal_error(format!(
                    "failed to persist restored thread settings after revert: {err}"
                ))
            })?;
        Self::set_app_server_client_info(
            codex_thread.as_ref(),
            app_server_client_name,
            app_server_client_version,
        )
        .await?;
        let SessionConfiguredEvent { rollout_path, .. } = session_configured;
        let rollout_path = rollout_path.ok_or_else(|| {
            internal_error(format!(
                "rollout path missing after reloading thread {thread_id}"
            ))
        })?;
        // Revert can drop a session-only override. Refresh subscribers before they
        // see thread/reverted and send their cached settings back on the next turn.
        if let Some(notification) =
            thread_settings_updated_notification(thread_id, &codex_thread).await
        {
            let subscribers = self
                .thread_state_manager
                .subscribed_connection_ids(thread_id)
                .await;
            ThreadScopedOutgoingMessageSender::new(
                Arc::clone(&self.outgoing),
                subscribers,
                thread_id,
            )
            .send_server_notification(ServerNotification::ThreadSettingsUpdated(notification))
            .await;
        }
        // Revert keeps the existing thread state and subscriptions across the internal reload.
        // Start the replacement listener from that state instead of depending on the requesting
        // connection still being open.
        let thread_state = self.thread_state_manager.thread_state(thread_id).await;
        self.ensure_listener_task_running(thread_id, Arc::clone(&codex_thread), thread_state)
            .await?;
        let config_snapshot = codex_thread.configured_snapshot().await;
        let mut thread = self
            .load_thread_from_resume_source_or_send_internal(
                codex_thread.as_ref(),
                &config_snapshot,
                &response_history,
                rollout_path.as_path(),
                Some(resume_source_thread),
                /*include_turns*/ false,
            )
            .await
            .map_err(internal_error)?;
        self.thread_watch_manager.upsert_thread(&thread.id).await;
        let thread_status = self
            .thread_watch_manager
            .loaded_status_for_thread(&thread.id)
            .await;
        set_thread_status_and_interrupt_stale_turns(
            &mut thread,
            thread_status,
            /*has_live_in_progress_turn*/ false,
            /*running_turn_id*/ None,
        );
        let history_head = Self::read_history_head(self.thread_store.as_ref(), thread_id).await?;
        Ok(ThreadRevertResponse {
            thread,
            turns_backwards_cursor: history_head.turns_backwards_cursor,
            items_backwards_cursor: history_head.items_backwards_cursor,
        })
    }

    async fn thread_compact_start_inner(
        &self,
        request_id: &ConnectionRequestId,
        params: ThreadCompactStartParams,
    ) -> Result<ThreadCompactStartResponse, JSONRPCErrorError> {
        let ThreadCompactStartParams { thread_id } = params;

        let (_, thread) = self.load_thread(&thread_id).await?;
        ensure_direct_input_allowed(thread.as_ref()).await?;
        self.config_manager
            .check_thread_model_provider(thread.config().await.as_ref())
            .await
            .map_err(|error| config_load_error(&error))?;
        self.submit_core_op(request_id, thread.as_ref(), Op::Compact)
            .await
            .map_err(|err| internal_error(format!("failed to start compaction: {err}")))?;
        Ok(ThreadCompactStartResponse {})
    }

    async fn thread_background_terminals_clean_inner(
        &self,
        request_id: &ConnectionRequestId,
        params: ThreadBackgroundTerminalsCleanParams,
    ) -> Result<ThreadBackgroundTerminalsCleanResponse, JSONRPCErrorError> {
        let ThreadBackgroundTerminalsCleanParams { thread_id } = params;

        let (_, thread) = self.load_thread(&thread_id).await?;
        self.submit_core_op(request_id, thread.as_ref(), Op::CleanBackgroundTerminals)
            .await
            .map_err(|err| {
                internal_error(format!("failed to clean background terminals: {err}"))
            })?;
        Ok(ThreadBackgroundTerminalsCleanResponse {})
    }

    async fn thread_background_terminals_list_inner(
        &self,
        params: ThreadBackgroundTerminalsListParams,
    ) -> Result<ThreadBackgroundTerminalsListResponse, JSONRPCErrorError> {
        let ThreadBackgroundTerminalsListParams {
            thread_id,
            cursor,
            limit,
        } = params;

        let (_, thread) = self.load_thread(&thread_id).await?;
        let terminals = thread
            .list_background_terminals()
            .await
            .into_iter()
            .map(|terminal| ThreadBackgroundTerminal {
                item_id: terminal.item_id,
                process_id: terminal.process_id,
                command: terminal.command,
                cwd: terminal.cwd.into(),
                os_pid: None,
                cpu_percent: None,
                rss_kb: None,
            })
            .collect::<Vec<_>>();

        let (data, next_cursor) = paginate_background_terminals(&terminals, cursor, limit)?;

        Ok(ThreadBackgroundTerminalsListResponse { data, next_cursor })
    }

    async fn thread_background_terminals_terminate_inner(
        &self,
        params: ThreadBackgroundTerminalsTerminateParams,
    ) -> Result<ThreadBackgroundTerminalsTerminateResponse, JSONRPCErrorError> {
        let ThreadBackgroundTerminalsTerminateParams {
            thread_id,
            process_id,
        } = params;
        let process_id = process_id.parse::<i32>().map_err(|err| {
            invalid_request(format!("invalid background terminal process id: {err}"))
        })?;

        let (_, thread) = self.load_thread(&thread_id).await?;
        let terminated = thread.terminate_background_terminal(process_id).await;
        Ok(ThreadBackgroundTerminalsTerminateResponse { terminated })
    }

    async fn thread_shell_command_inner(
        &self,
        request_id: &ConnectionRequestId,
        params: ThreadShellCommandParams,
    ) -> Result<ThreadShellCommandResponse, JSONRPCErrorError> {
        let ThreadShellCommandParams {
            thread_id,
            command,
            timeout_ms,
        } = params;
        let command = command.trim().to_string();
        if command.is_empty() {
            return Err(invalid_request("command must not be empty"));
        }

        let timeout_ms = timeout_ms
            .map(|timeout_ms| {
                u64::try_from(timeout_ms).map_err(|_| {
                    invalid_params(format!(
                        "thread/shellCommand timeoutMs must be non-negative, got {timeout_ms}"
                    ))
                })
            })
            .transpose()?;

        let (_, thread) = self.load_thread(&thread_id).await?;
        ensure_direct_input_allowed(thread.as_ref()).await?;

        // `thread/shellCommand` is app-server's local-host shell escape hatch,
        // not the normal turn-selected shell tool path.
        if self
            .thread_manager
            .environment_manager()
            .try_local_environment()
            .is_none()
        {
            return Err(internal_error("local environment is not configured"));
        }

        self.submit_core_op(
            request_id,
            thread.as_ref(),
            Op::RunUserShellCommand {
                command,
                timeout_ms,
            },
        )
        .await
        .map_err(|err| internal_error(format!("failed to start shell command: {err}")))?;
        Ok(ThreadShellCommandResponse {})
    }

    async fn thread_approve_guardian_denied_action_inner(
        &self,
        request_id: &ConnectionRequestId,
        params: ThreadApproveGuardianDeniedActionParams,
    ) -> Result<ThreadApproveGuardianDeniedActionResponse, JSONRPCErrorError> {
        let ThreadApproveGuardianDeniedActionParams { thread_id, event } = params;
        let event = serde_json::from_value(event)
            .map_err(|err| invalid_request(format!("invalid Guardian denial event: {err}")))?;
        let (_, thread) = self.load_thread(&thread_id).await?;
        ensure_direct_input_allowed(thread.as_ref()).await?;

        self.submit_core_op(
            request_id,
            thread.as_ref(),
            Op::ApproveGuardianDeniedAction { event },
        )
        .await
        .map_err(|err| internal_error(format!("failed to approve Guardian denial: {err}")))?;
        Ok(ThreadApproveGuardianDeniedActionResponse {})
    }

    pub(crate) async fn thread_list(
        &self,
        params: ThreadListParams,
        delivery: ThreadListDelivery,
    ) -> Result<Option<ClientResponsePayload>, JSONRPCErrorError> {
        if matches!(
            delivery,
            ThreadListDelivery::SideCount(_) | ThreadListDelivery::SideIds(_)
        ) && (!params.current_account_only
            || params.archived != Some(false)
            || !params.use_state_db_only
            || (matches!(delivery, ThreadListDelivery::SideCount(_)) && params.cursor.is_some())
            || !matches!(
                &params.attached_to_thread_id,
                Some(codex_app_server_protocol::ThreadListParentFilter::One(_))
            ))
        {
            return Err(invalid_params(
                "Side-chat projections require one active-account parent and an unarchived catalog query; sideChatCount does not accept a cursor",
            ));
        }
        let ThreadListParams {
            include_attached_threads,
            current_account_only,
            cursor,
            limit,
            included_thread_ids,
            excluded_thread_ids,
            git_branch,
            updated_since,
            updated_before,
            created_since,
            created_before,
            sort_key,
            sort_direction,
            model_providers,
            source_kinds,
            originators,
            archived,
            section_id,
            project_id,
            cwd,
            use_state_db_only,
            mut search_term,
            parent_thread_id,
            ancestor_thread_id,
            attached_to_thread_id,
        } = params;
        let included_thread_ids = included_thread_ids
            .map(|ids| parse_thread_list_ids(ids, "included"))
            .transpose()?;
        let excluded_thread_ids =
            parse_thread_list_ids(excluded_thread_ids.unwrap_or_default(), "excluded")?;
        if originators
            .as_ref()
            .is_some_and(|values| !values.is_empty())
        {
            return Err(invalid_params(
                "originator filtering is not supported by the local app-server",
            ));
        }
        if project_id.is_some() && !self.thread_store.supports_projects() {
            return Err(unsupported_thread_store_operation("projects"));
        }
        if let Some(Some(project_id)) = project_id.as_ref() {
            if project_id.is_empty() {
                return Err(invalid_params("projectId must not be empty"));
            }
            match self.thread_store.read_project(project_id.clone()).await {
                Ok(Some(_)) => {}
                Ok(None) => {
                    return Err(invalid_params(format!("project not found: {project_id}")));
                }
                Err(ThreadStoreError::Unsupported { operation }) => {
                    return Err(unsupported_thread_store_operation(operation));
                }
                Err(err) => {
                    return Err(internal_error(format!("failed to read project: {err}")));
                }
            }
        }
        let cwd_filters = normalize_thread_cwd_filters(cwd, "thread/list")?;
        if include_attached_threads
            && included_thread_ids.is_none()
            && search_term
                .as_ref()
                .is_none_or(|term| term.trim().is_empty())
        {
            return Err(invalid_request(
                "includeAttachedThreads requires a non-empty searchTerm or includedThreadIds",
            ));
        }
        let title_matcher = if matches!(
            delivery,
            ThreadListDelivery::TitleMatches
                | ThreadListDelivery::TitleMatchTable
                | ThreadListDelivery::TitleMatchIds
                | ThreadListDelivery::TitleMatchCount
        ) {
            let term = search_term
                .take()
                .filter(|s| !s.is_empty())
                .ok_or_else(|| {
                    invalid_params("case-insensitive title search requires a nonempty searchTerm")
                })?;
            Some(codex_thread_store::LiteralMatcher::new(&term))
        } else {
            None
        };
        let (label, search_term) = if matches!(
            delivery,
            ThreadListDelivery::ByLabel | ThreadListDelivery::LabelMetadata
        ) {
            let label = search_term
                .filter(|label| !label.trim().is_empty())
                .ok_or_else(|| {
                    invalid_params("thread/list/byLabel requires a nonempty searchTerm")
                })?;
            (Some(label), None)
        } else {
            (None, search_term)
        };
        let relation_filter = match (parent_thread_id, ancestor_thread_id, attached_to_thread_id) {
            (Some(_), Some(_), None) => {
                return Err(invalid_request(
                    "parentThreadId and ancestorThreadId are mutually exclusive",
                ));
            }
            (Some(parent_thread_id), None, None) => {
                Some(StoreThreadRelationFilter::DirectChildrenOf(
                    ThreadId::from_string(&parent_thread_id).map_err(|err| {
                        invalid_request(format!("invalid parent thread id: {err}"))
                    })?,
                ))
            }
            (None, Some(ancestors), None) => Some(StoreThreadRelationFilter::DescendantsOf(
                parse_thread_list_parents(ancestors, "ancestorThreadId", "ancestor")?,
            )),
            (None, None, Some(parents)) => {
                if self.state_db.is_none() || !self.thread_store.as_any().is::<LocalThreadStore>() {
                    return Err(unsupported_thread_store_operation("attached threads"));
                }
                Some(StoreThreadRelationFilter::AttachedThreadsOf(
                    parse_thread_list_parents(
                        parents,
                        "attachedToThreadId",
                        "attached thread parent",
                    )?,
                ))
            }
            (_, _, Some(_)) => {
                return Err(invalid_request(
                    "attachedToThreadId cannot be combined with parentThreadId or ancestorThreadId",
                ));
            }
            (None, None, None) if include_attached_threads => {
                Some(StoreThreadRelationFilter::IncludeAttached)
            }
            (None, None, None) => None,
        };

        let store_sort_key = match sort_key.unwrap_or(ThreadSortKey::CreatedAt) {
            ThreadSortKey::CreatedAt => StoreThreadSortKey::CreatedAt,
            ThreadSortKey::UpdatedAt => StoreThreadSortKey::UpdatedAt,
            ThreadSortKey::RecencyAt => StoreThreadSortKey::RecencyAt,
            ThreadSortKey::SectionPosition => StoreThreadSortKey::SectionPosition,
        };
        let sort_direction = sort_direction.unwrap_or(match store_sort_key {
            StoreThreadSortKey::SectionPosition => SortDirection::Asc,
            StoreThreadSortKey::CreatedAt
            | StoreThreadSortKey::UpdatedAt
            | StoreThreadSortKey::RecencyAt => SortDirection::Desc,
        });
        let model_provider_filter_applied =
            model_providers.as_ref().is_some_and(|ids| !ids.is_empty());
        let mut filters = ThreadListFilters {
            resolve_names: !matches!(
                delivery,
                ThreadListDelivery::SavedIds
                    | ThreadListDelivery::SavedCount
                    | ThreadListDelivery::SideCount(_)
                    | ThreadListDelivery::SideIds(_)
            ),
            git_branch,
            update_window: codex_state::ThreadUpdateWindow {
                since: updated_since,
                before: updated_before,
            },
            creation_window: codex_state::ThreadTimeWindow {
                since: created_since,
                before: created_before,
            },
            account: self.local_history_account(current_account_only),
            model_providers,
            source_kinds,
            archived: archived.unwrap_or(false),
            section_id,
            project_id,
            cwd_filters,
            search_term,
            use_state_db_only,
            relation_filter,
            included_thread_ids,
            excluded_thread_ids,
        };
        if let ThreadListDelivery::SideCount(status) | ThreadListDelivery::SideIds(status) =
            delivery
        {
            let Some(StoreThreadRelationFilter::AttachedThreadsOf(parents)) =
                &filters.relation_filter
            else {
                return Err(invalid_params("sideChatCount requires an attached parent"));
            };
            let [parent] = parents.as_slice() else {
                return Err(invalid_params("sideChatCount requires one parent"));
            };
            let parent = *parent;
            let db = self
                .saved_membership_db("thread/list/sideChatCount")
                .await?;
            if !self.saved_thread_visible(&db, parent).await? {
                return Err(invalid_request(
                    "The parent must be in the active Command Center catalog.",
                ));
            }
            if matches!(delivery, ThreadListDelivery::SideIds(_)) {
                let size = limit
                    .unwrap_or(THREAD_LIST_DEFAULT_LIMIT as u32)
                    .clamp(1, ThreadSavedIdsResponse::MAX_LIST_LIMIT)
                    as usize;
                let (ids, next) = self
                    .saved_side_id_page(
                        parent,
                        status,
                        size,
                        cursor,
                        store_sort_key,
                        sort_direction,
                        &filters,
                    )
                    .await?;
                return Ok(Some(ClientResponsePayload::ThreadListSideChatIds(
                    saved_ids_page(ids, next, model_provider_filter_applied, false),
                )));
            }
            let maximum = limit.map_or(usize::MAX, |n| n as usize);
            let count = self
                .count_saved_side_rows(
                    parent,
                    status,
                    maximum,
                    store_sort_key,
                    sort_direction,
                    &filters,
                )
                .await?;
            return Ok(Some(ClientResponsePayload::ThreadListSideChatCount(
                ThreadSavedCountResponse {
                    count: count as u64,
                    role_filter_applied: false,
                },
            )));
        }
        if matches!(
            delivery,
            ThreadListDelivery::SavedCount | ThreadListDelivery::TitleMatchCount
        ) {
            let maximum = limit.map_or(usize::MAX, |n| n as usize);
            let mut ids = HashSet::new();
            let mut cursor = cursor;
            let mut seen_cursors: HashSet<_> = cursor.iter().cloned().collect();
            let mut page_size = maximum.min(THREAD_LIST_MAX_LIMIT);
            while ids.len() < maximum {
                let remaining = maximum - ids.len();
                let page = self
                    .list_threads_common(
                        page_size,
                        cursor.clone(),
                        store_sort_key,
                        sort_direction,
                        &filters,
                        |thread| {
                            if title_matcher.as_ref().is_some_and(|matcher| {
                                !matcher
                                    .matches_session_title(thread.name.as_deref(), &thread.preview)
                            }) {
                                return None;
                            }
                            saved_root_id(thread)
                        },
                    )
                    .await;
                let (page_ids, next) = match page {
                    // A wider page can reach an unreadable row beyond the requested matches.
                    Err(_) if page_size > remaining => {
                        page_size = remaining;
                        continue;
                    }
                    result => result?,
                };
                ids.extend(page_ids);
                let Some(next) = next else { break };
                if next.is_empty() || !seen_cursors.insert(next.clone()) {
                    return Err(internal_error(
                        "thread listing returned an empty or repeated cursor",
                    ));
                }
                cursor = Some(next);
                page_size = THREAD_LIST_MAX_LIMIT;
            }
            let result = ThreadSavedCountResponse {
                role_filter_applied: false,
                count: ids.len().min(maximum) as u64,
            };
            return Ok(Some(
                if matches!(delivery, ThreadListDelivery::TitleMatchCount) {
                    ClientResponsePayload::ThreadListTitleMatchCount(result)
                } else {
                    ClientResponsePayload::ThreadListSavedCount(result)
                },
            ));
        }
        let page_size = limit.map_or(THREAD_LIST_DEFAULT_LIMIT, |n| n as usize);
        // A bounded root set fills one compact page. The general byLabel route keeps catalog cursors.
        if matches!(delivery, ThreadListDelivery::LabelMetadata)
            && cursor.is_none()
            && page_size > 0
            && filters.use_state_db_only
            && filters.relation_filter.is_none()
            && filters.included_thread_ids.is_none()
            && store_sort_key != StoreThreadSortKey::SectionPosition
            && self.thread_store.as_any().is::<LocalThreadStore>()
            && let (Some(label), Some(db)) = (label.as_deref(), &self.state_db)
            && label != codex_state::GUARDIAN_THREAD_TITLE
        {
            filters.included_thread_ids = db
                .saved_label_candidates(
                    label,
                    filters.archived,
                    filters.archived || matches!(filters.section_id, Some(Some(_))),
                    page_size.min(THREAD_LIST_MAX_FILTER_IDS),
                )
                .await
                .map_err(|err| internal_error(format!("failed to check saved labels: {err}")))?;
        }
        if matches!(delivery, ThreadListDelivery::SavedIds) {
            let (ids, next_cursor) = self
                .list_threads_common(
                    page_size.clamp(1, ThreadSavedIdsResponse::MAX_LIST_LIMIT as usize),
                    cursor,
                    store_sort_key,
                    sort_direction,
                    &filters,
                    saved_root_id,
                )
                .await?;
            return Ok(Some(ClientResponsePayload::ThreadListSavedIds(
                saved_ids_page(ids, next_cursor, model_provider_filter_applied, false),
            )));
        }
        let maximum = if label.is_some() {
            ThreadSavedIdsResponse::MAX_LIST_LIMIT as usize
        } else {
            THREAD_LIST_MAX_LIMIT
        };
        let read_page = |cursor| {
            self.list_threads_common(
                page_size.clamp(1, maximum),
                cursor,
                store_sort_key,
                sort_direction,
                &filters,
                Some,
            )
        };
        let (mut stored_threads, mut next_cursor) = read_page(cursor).await?;
        let side_labels = matches!(
            filters.relation_filter,
            Some(StoreThreadRelationFilter::AttachedThreadsOf(_))
        ) && matches!(
            delivery,
            ThreadListDelivery::Table | ThreadListDelivery::LabelMetadata
        );
        if side_labels {
            omit_inherited_side_chat_names(&self.config.codex_home, &mut stored_threads)
                .await
                .map_err(|err| {
                    internal_error(format!("failed to read saved side-chat names: {err}"))
                })?;
        }
        let backwards_cursor = stored_threads.first().and_then(|thread| {
            thread_backwards_cursor_for_sort_key(thread, store_sort_key, sort_direction)
        });
        if let Some(label) = label.as_deref() {
            stored_threads.retain(|thread| {
                matches_session_label(thread.name.as_deref(), &thread.preview, label)
            });
        }
        if let Some(matcher) = title_matcher {
            // Bound empty-page refills even for one-row requests.
            let max_pages = ThreadSavedIdsResponse::MAX_LIST_LIMIT as usize / THREAD_LIST_MAX_LIMIT;
            let mut cursors = HashSet::new();
            loop {
                stored_threads.retain(|thread| {
                    matcher.matches_session_title(thread.name.as_deref(), &thread.preview)
                });
                let Some(cursor) = &next_cursor else { break };
                if !stored_threads.is_empty() {
                    break;
                }
                if !cursors.insert(cursor.clone()) {
                    return Err(internal_error(
                        "thread title search returned a repeated cursor",
                    ));
                }
                if cursors.len() >= max_pages {
                    break;
                }
                (stored_threads, next_cursor) = read_page(next_cursor.take()).await?;
            }
            if matches!(delivery, ThreadListDelivery::TitleMatchIds) {
                return Ok(Some(ClientResponsePayload::ThreadListTitleMatchIds(
                    saved_ids_page(
                        stored_threads.into_iter().filter_map(saved_root_id),
                        next_cursor,
                        model_provider_filter_applied,
                        false,
                    ),
                )));
            }
        }
        let creation_times_ms = (store_sort_key == StoreThreadSortKey::CreatedAt
            && !stored_threads.is_empty())
        .then(|| {
            stored_threads
                .iter()
                .map(|thread| {
                    (
                        thread.thread_id.to_string(),
                        thread.created_at.timestamp_millis(),
                    )
                })
                .collect()
        });
        let mut data = Vec::with_capacity(stored_threads.len());
        let fallback_provider = self.config.model_provider_id.clone();

        for stored_thread in stored_threads {
            let (thread, _) = thread_from_stored_thread(
                stored_thread,
                fallback_provider.as_str(),
                &self.config.cwd,
            )?;
            data.push(thread);
        }

        enrich_loaded_threads(
            &self.thread_manager,
            &self.thread_watch_manager,
            data.as_mut_slice(),
            |thread| thread,
        )
        .await;
        if matches!(
            delivery,
            ThreadListDelivery::Metadata | ThreadListDelivery::LabelMetadata
        ) {
            for thread in &mut data {
                omit_unneeded_preview(thread, label.as_deref());
            }
        } else if matches!(
            delivery,
            ThreadListDelivery::Table | ThreadListDelivery::TitleMatchTable
        ) {
            for thread in &mut data {
                if side_labels {
                    thread.preview.clear();
                } else {
                    omit_named_preview(thread);
                }
            }
        }
        let read_states = super::thread_read_state::snapshots(self.state_db.as_ref(), &data).await;
        let response = ThreadListResponse {
            model_provider_filter_applied,
            data,
            creation_times_ms,
            read_states,
            next_cursor,
            backwards_cursor,
        };
        Ok(Some(match delivery {
            ThreadListDelivery::TitleMatches => {
                ClientResponsePayload::ThreadListTitleMatches(response)
            }
            ThreadListDelivery::TitleMatchTable => {
                ClientResponsePayload::ThreadListTitleMatchTable(response)
            }
            ThreadListDelivery::Table => ClientResponsePayload::ThreadListTable(response),
            ThreadListDelivery::Metadata => ClientResponsePayload::ThreadListMetadata(response),
            ThreadListDelivery::ByLabel => ClientResponsePayload::ThreadListByLabel(response),
            ThreadListDelivery::LabelMetadata => {
                ClientResponsePayload::ThreadListLabelMetadata(response)
            }
            _ => response.into(),
        }))
    }

    pub(crate) async fn thread_search(
        &self,
        params: ThreadSearchParams,
        request_id: ConnectionRequestId,
        cancellation: CancellationToken,
        delivery: ThreadSearchDelivery,
    ) -> Result<ClientResponsePayload, JSONRPCErrorError> {
        let ThreadSearchParams {
            included_thread_ids,
            model_providers,
            include_attached_threads,
            current_account_only,
            cursor,
            limit,
            git_branch,
            updated_since,
            updated_before,
            created_since,
            created_before,
            sort_key,
            sort_direction,
            source_kinds,
            archived,
            cwd,
            search_term,
            role,
        } = params;
        let search_term = search_term.trim().to_string();
        let search_term = (!search_term.is_empty())
            .then_some(search_term)
            .ok_or_else(|| invalid_request("thread/search requires a non-empty searchTerm"))?;
        if matches!(delivery, ThreadSearchDelivery::Streaming)
            && search_term.len() > MAX_STREAM_SEARCH_TERM_BYTES
        {
            return Err(invalid_params(format!(
                "thread/search/stream searchTerm exceeds {MAX_STREAM_SEARCH_TERM_BYTES} UTF-8 bytes"
            )));
        }
        let model_providers = model_providers.filter(|ids| !ids.is_empty());
        let model_provider_filter_applied = model_providers.is_some();
        let cwd_filters = normalize_thread_cwd_filters(cwd, "thread/search")?;
        let cwd_filter_applied = cwd_filters.is_some();
        let requested_page_size = limit
            .map(|value| value as usize)
            .unwrap_or(THREAD_LIST_DEFAULT_LIMIT)
            .clamp(1, THREAD_LIST_MAX_LIMIT);
        let store_sort_key = match sort_key.unwrap_or(ThreadSearchSortKey::CreatedAt) {
            ThreadSearchSortKey::CreatedAt => StoreThreadSortKey::CreatedAt,
            ThreadSearchSortKey::UpdatedAt => StoreThreadSortKey::UpdatedAt,
            ThreadSearchSortKey::RecencyAt => StoreThreadSortKey::RecencyAt,
        };
        let store_sort_direction = sort_direction.unwrap_or(SortDirection::Desc);
        let (allowed_sources, source_kind_filter) = compute_source_filters(source_kinds);
        let source_kinds = source_kind_filter.map(|kinds| {
            kinds
                .into_iter()
                .map(|kind| match kind {
                    ThreadSourceKind::Interactive => ThreadSearchSourceKind::Interactive,
                    ThreadSourceKind::Cli => ThreadSearchSourceKind::Cli,
                    ThreadSourceKind::VsCode => ThreadSearchSourceKind::VsCode,
                    ThreadSourceKind::Exec => ThreadSearchSourceKind::Exec,
                    ThreadSourceKind::AppServer => ThreadSearchSourceKind::AppServer,
                    ThreadSourceKind::SubAgent => ThreadSearchSourceKind::SubAgent,
                    ThreadSourceKind::SubAgentReview => ThreadSearchSourceKind::SubAgentReview,
                    ThreadSourceKind::SubAgentCompact => ThreadSearchSourceKind::SubAgentCompact,
                    ThreadSourceKind::SubAgentThreadSpawn => {
                        ThreadSearchSourceKind::SubAgentThreadSpawn
                    }
                    ThreadSourceKind::SubAgentOther => ThreadSearchSourceKind::SubAgentOther,
                    ThreadSourceKind::Unknown => ThreadSearchSourceKind::Unknown,
                })
                .collect()
        });
        let account = self.local_history_account(current_account_only);
        let (progress, mut batches) = if matches!(delivery, ThreadSearchDelivery::Streaming) {
            let (sender, receiver) = mpsc::channel(2);
            (Some(sender), Some(receiver))
        } else {
            (None, None)
        };
        let included_thread_ids = included_thread_ids
            .map(|ids| parse_thread_list_ids(ids, "included"))
            .transpose()?;
        let store_params = StoreSearchThreadsParams {
            included_thread_ids,
            model_providers: model_providers
                .map(|ids| provider_filter_with_legacy_rows(ids, &self.config.model_provider_id)),
            git_branch,
            update_window: codex_state::ThreadUpdateWindow {
                since: updated_since,
                before: updated_before,
            },
            creation_window: codex_state::ThreadTimeWindow {
                since: created_since,
                before: created_before,
            },
            include_attached_threads,
            account,
            page_size: requested_page_size,
            cursor,
            sort_key: store_sort_key,
            sort_direction: match store_sort_direction {
                SortDirection::Asc => StoreSortDirection::Asc,
                SortDirection::Desc => StoreSortDirection::Desc,
            },
            allowed_sources,
            source_kinds,
            cwd_filters,
            archived: archived.unwrap_or(false),
            search_term,
            role,
        };
        if matches!(delivery, ThreadSearchDelivery::SavedCount) {
            let count = self
                .thread_store
                .count_saved_search_matches(
                    store_params,
                    limit.map_or(usize::MAX, |n| n as usize),
                    Box::pin(cancellation.clone().cancelled_owned()),
                )
                .await;
            if cancellation.is_cancelled() {
                return Err(invalid_request("thread search cancelled"));
            }
            let count = count.map_err(thread_store_list_error)?;
            return Ok(ClientResponsePayload::ThreadSearchSavedCount(
                ThreadSavedCountResponse {
                    role_filter_applied: role.is_some(),
                    count,
                },
            ));
        }
        let search = self.thread_store.search_threads_observed(
            store_params,
            ThreadSearchObserver {
                progress,
                cancelled: Box::pin(cancellation.clone().cancelled_owned()),
            },
        );
        tokio::pin!(search);
        let mut emitted = HashSet::new();
        let page = loop {
            tokio::select! {
                biased;
                page = &mut search => break page,
                batch = async {
                    match &mut batches {
                        Some(receiver) => receiver.recv().await,
                        None => std::future::pending().await,
                    }
                } => {
                    let Some(batch) = batch else {
                        batches = None;
                        continue;
                    };
                    let mut batch_ids = HashSet::new();
                    let mut accepted = Vec::new();
                    for result in batch {
                        let id = result.thread.thread_id;
                        if !emitted.contains(&id) && batch_ids.insert(id) {
                            accepted.push(result);
                            if accepted.len() == requested_page_size.saturating_sub(emitted.len()) {
                                break;
                            }
                        }
                    }
                    let batch = accepted;
                    if batch.is_empty() {
                        continue;
                    }
                    let data = tokio::select! {
                        biased;
                        page = &mut search => break page,
                        data = self.thread_search_provisional_rows(batch) => data?,
                    };
                    if self.outgoing.try_send_server_notification(
                        crate::outgoing_message::NotificationTarget::Connection(request_id.connection_id),
                        ServerNotification::ThreadSearchPartial(ThreadSearchPartialNotification {
                            role_filter_applied: role.is_some(),
                            request_id: request_id.request_id.clone(),
                            data,
                        }),
                    ) {
                        emitted.extend(batch_ids);
                    }
                    if emitted.len() >= requested_page_size {
                        batches = None;
                    }
                }
            }
        };
        if cancellation.is_cancelled() {
            return Err(invalid_request("thread search cancelled"));
        }
        let page = page.map_err(|err| match err {
            ThreadStoreError::InvalidRequest { message }
                if matches!(delivery, ThreadSearchDelivery::Streaming) =>
            {
                invalid_params(message)
            }
            err => thread_store_list_error(err),
        })?;
        let search_results = page.items;
        let next_cursor = page.next_cursor;
        if matches!(delivery, ThreadSearchDelivery::SavedIds) {
            return Ok(ClientResponsePayload::ThreadSearchSavedIds(saved_ids_page(
                search_results
                    .into_iter()
                    .filter_map(|result| saved_root_id(result.thread)),
                next_cursor,
                model_provider_filter_applied,
                role.is_some(),
            )));
        }

        let backwards_cursor = search_results.first().and_then(|result| {
            thread_backwards_cursor_for_sort_key(
                &result.thread,
                store_sort_key,
                store_sort_direction,
            )
        });
        let mut data = tokio::select! {
            biased;
            () = cancellation.cancelled() => return Err(invalid_request("thread search cancelled")),
            data = self.thread_search_rows(search_results) => data?,
        };
        if matches!(delivery, ThreadSearchDelivery::Table) {
            for hit in &mut data {
                omit_named_preview(&mut hit.thread);
            }
        }
        let response = ThreadSearchResponse {
            role_filter_applied: role.is_some(),
            model_provider_filter_applied,
            cwd_filter_applied,
            data,
            next_cursor,
            backwards_cursor,
        };
        Ok(match delivery {
            ThreadSearchDelivery::Table => ClientResponsePayload::ThreadSearchTable(response),
            ThreadSearchDelivery::Streaming => ClientResponsePayload::ThreadSearchStream(response),
            _ => ClientResponsePayload::ThreadSearch(response),
        })
    }

    fn thread_search_stored_rows(
        &self,
        search_results: Vec<StoredThreadSearchResult>,
    ) -> Result<Vec<ThreadSearchResult>, JSONRPCErrorError> {
        let mut data = Vec::with_capacity(search_results.len());
        for result in search_results {
            let (thread, _) = thread_from_stored_thread(
                result.thread,
                &self.config.model_provider_id,
                &self.config.cwd,
            )?;
            data.push(ThreadSearchResult {
                thread,
                snippet: result.snippet,
            });
        }

        Ok(data)
    }

    async fn thread_search_provisional_rows(
        &self,
        search_results: Vec<StoredThreadSearchResult>,
    ) -> Result<Vec<ThreadSearchResult>, JSONRPCErrorError> {
        let mut data = self.thread_search_stored_rows(search_results)?;
        let statuses = self
            .thread_watch_manager
            .loaded_statuses_for_threads(data.iter().map(|result| result.thread.id.clone()))
            .await;
        for result in &mut data {
            if let Some(status) = statuses.get(&result.thread.id) {
                result.thread.status = status.clone();
            }
        }
        Ok(data)
    }

    async fn thread_search_rows(
        &self,
        search_results: Vec<StoredThreadSearchResult>,
    ) -> Result<Vec<ThreadSearchResult>, JSONRPCErrorError> {
        let mut data = self.thread_search_stored_rows(search_results)?;
        enrich_loaded_threads(
            &self.thread_manager,
            &self.thread_watch_manager,
            data.as_mut_slice(),
            |result| &mut result.thread,
        )
        .await;

        Ok(data)
    }

    async fn thread_loaded_list_response_inner(
        &self,
        params: ThreadLoadedListParams,
    ) -> Result<ThreadLoadedListResponse, JSONRPCErrorError> {
        let ThreadLoadedListParams { cursor, limit } = params;
        let mut ids: Vec<_> = self
            .thread_manager
            .list_loaded_threads()
            .await
            .into_iter()
            .filter_map(|(id, thread)| {
                thread
                    .thread_extension_data()
                    .get::<SampleThread>()
                    .is_none()
                    .then_some(id)
            })
            .collect();

        if ids.is_empty() {
            return Ok(ThreadLoadedListResponse {
                data: Vec::new(),
                next_cursor: None,
            });
        }

        // UUID byte order matches the canonical cursor strings.
        ids.sort_unstable();
        let start = match cursor {
            Some(cursor) => {
                let id = ThreadId::from_string(&cursor)
                    .map_err(|_| invalid_request(format!("invalid cursor: {cursor}")))?;
                ids.partition_point(|thread_id| *thread_id <= id)
            }
            None => 0,
        };

        let limit = limit.map_or(ids.len(), |size| size.max(1) as usize);
        let end = start.saturating_add(limit).min(ids.len());
        let data: Vec<_> = ids[start..end].iter().map(ToString::to_string).collect();
        let next_cursor = data.last().filter(|_| end < ids.len()).cloned();

        Ok(ThreadLoadedListResponse { data, next_cursor })
    }

    async fn thread_read_response_inner(
        &self,
        params: ThreadReadParams,
    ) -> Result<ThreadReadResponse, JSONRPCErrorError> {
        let ThreadReadParams {
            thread_id,
            include_turns,
        } = params;

        let thread_uuid = ThreadId::from_string(&thread_id)
            .map_err(|err| invalid_request(format!("invalid thread id: {err}")))?;

        let thread = self
            .read_thread_view(thread_uuid, include_turns)
            .await
            .map_err(thread_read_view_error)?;
        let read_state = super::thread_read_state::snapshots(
            self.state_db.as_ref(),
            std::slice::from_ref(&thread),
        )
        .await
        .and_then(|mut states| states.remove(&thread.id));
        Ok(ThreadReadResponse { thread, read_state })
    }

    /// Builds the API view for `thread/read` from persisted metadata plus optional live state.
    pub(super) async fn read_thread_view(
        &self,
        thread_id: ThreadId,
        include_turns: bool,
    ) -> Result<Thread, ThreadReadViewError> {
        // Capture the pending assignment before persistence consumes it.
        let pending_metadata = self
            .thread_store
            .read_pending_thread_metadata(thread_id)
            .await
            .map_err(|err| {
                ThreadReadViewError::Internal(format!(
                    "failed to read pending thread metadata: {err}"
                ))
            })?;
        let pending_preference = PendingDaybreakPreference::from_patch(pending_metadata.as_ref());
        let pending_project = pending_metadata
            .as_ref()
            .and_then(|patch| patch.project_id.as_ref()?.as_deref());
        let loaded_thread = self.thread_manager.get_thread(thread_id).await.ok();
        let mut thread = if let Some(loaded_thread) = loaded_thread.as_ref() {
            self.load_live_thread_view(thread_id, include_turns, loaded_thread, pending_project)
                .await?
        } else {
            self.load_persisted_thread_for_read(thread_id, include_turns)
                .await?
                .ok_or_else(|| {
                    ThreadReadViewError::InvalidRequest(format!("thread not loaded: {thread_id}"))
                })?
        };

        thread.daybreak_enabled = pending_preference.resolve(thread.daybreak_enabled);

        let has_live_in_progress_turn = if let Some(loaded_thread) = loaded_thread.as_ref() {
            matches!(loaded_thread.agent_status().await, AgentStatus::Running)
        } else {
            false
        };

        let thread_status = self
            .thread_watch_manager
            .loaded_status_for_thread(&thread.id)
            .await;

        thread.status = resolve_thread_status(thread_status, has_live_in_progress_turn);
        if thread.history_mode == ApiThreadHistoryMode::Legacy
            && thread
                .turns
                .iter()
                .any(|turn| turn.status == TurnStatus::InProgress)
        {
            let running = self
                .running_turn_for_read(
                    thread_id,
                    loaded_thread.as_deref(),
                    thread.turns.last().map(|t| (t.id.as_str(), &t.status)),
                )
                .await;
            interrupt_other_turns(thread.turns.iter_mut(), running.as_deref());
        }
        Ok(thread)
    }

    async fn running_turn_for_read(
        &self,
        thread_id: ThreadId,
        loaded: Option<&CodexThread>,
        newest: Option<(&str, &TurnStatus)>,
    ) -> Option<String> {
        if let Some(thread) = loaded {
            let current = thread.current_turn_id().await?;
            if newest.is_some_and(|(id, _)| id == current) {
                return Some(current);
            }
            let state = self.thread_state_manager.thread_state(thread_id).await;
            let forwarded = state
                .lock()
                .await
                .forwarded_turn_for(&current)
                .map(str::to_owned);
            return forwarded.or(Some(current));
        }
        let (id, _) = newest.filter(|(_, status)| **status == TurnStatus::InProgress)?;
        let store = self.local_store()?;
        match store.writer_may_own_turn(thread_id, id.to_owned()).await {
            Ok(false) => None,
            Ok(true) => Some(id.to_owned()),
            Err(err) => {
                warn!("could not verify the writer for {thread_id}: {err}");
                Some(id.to_owned())
            }
        }
    }

    async fn load_persisted_thread_for_read(
        &self,
        thread_id: ThreadId,
        include_turns: bool,
    ) -> Result<Option<Thread>, ThreadReadViewError> {
        let fallback_provider = self.config.model_provider_id.as_str();
        if include_turns {
            let Some(stored_thread) = self
                .read_stored_thread_for_read(thread_id, /*include_history*/ false)
                .await?
            else {
                return Ok(None);
            };
            if matches!(stored_thread.history_mode, ThreadHistoryMode::Paginated) {
                let (mut thread, _) =
                    thread_from_stored_thread(stored_thread, fallback_provider, &self.config.cwd)
                        .map_err(ThreadReadViewError::JsonRpc)?;
                thread.turns = self
                    .paginated_thread_full_turns(thread_id)
                    .await
                    .map_err(ThreadReadViewError::JsonRpc)?;
                return Ok(Some(thread));
            }
        }
        let Some(stored_thread) = self
            .read_stored_thread_for_read(thread_id, /*include_history*/ include_turns)
            .await?
        else {
            return Ok(None);
        };
        let (mut thread, history) =
            thread_from_stored_thread(stored_thread, fallback_provider, &self.config.cwd)
                .map_err(ThreadReadViewError::JsonRpc)?;
        if include_turns && let Some(history) = history {
            thread.turns = build_legacy_api_turns_from_rollout_items(&history.items);
        }
        Ok(Some(thread))
    }

    async fn read_stored_thread_for_read(
        &self,
        thread_id: ThreadId,
        include_history: bool,
    ) -> Result<Option<StoredThread>, ThreadReadViewError> {
        match self
            .thread_store
            .read_thread(StoreReadThreadParams {
                thread_id,
                include_archived: true,
                include_history,
            })
            .await
        {
            Ok(stored_thread) => Ok(Some(stored_thread)),
            Err(err) if err.is_missing_for_read(thread_id) => Ok(None),
            Err(ThreadStoreError::InvalidRequest { message }) => {
                Err(ThreadReadViewError::InvalidRequest(message))
            }
            Err(ThreadStoreError::Unsupported { operation }) => {
                Err(ThreadReadViewError::Unsupported(operation))
            }
            Err(err) => Err(ThreadReadViewError::Internal(format!(
                "failed to read thread: {err}"
            ))),
        }
    }

    /// Overlays live settings on persisted metadata, loading history only when turns are requested.
    async fn load_live_thread_view(
        &self,
        thread_id: ThreadId,
        include_turns: bool,
        loaded_thread: &CodexThread,
        pending_project: Option<&str>,
    ) -> Result<Thread, ThreadReadViewError> {
        if loaded_thread.config().await.ephemeral {
            if include_turns {
                return Err(ThreadReadViewError::InvalidRequest(
                    "ephemeral threads do not support includeTurns".to_string(),
                ));
            }
            let config_snapshot = loaded_thread.configured_snapshot().await;
            return build_thread_from_loaded_snapshot(loaded_thread, &config_snapshot)
                .map_err(ThreadReadViewError::JsonRpc);
        }

        let persisted = self
            .load_persisted_thread_for_read(thread_id, /*include_turns*/ false)
            .await?;
        let config_snapshot = loaded_thread.configured_snapshot().await;
        let mut thread = if let Some(mut thread) = persisted {
            if thread.path.is_none() {
                thread.path = loaded_thread.rollout_path();
            }
            thread.session_id = loaded_thread.startup_metadata().session_id.to_string();
            thread.ephemeral = config_snapshot.ephemeral;
            thread.can_accept_direct_input = Some(can_accept_direct_input(
                loaded_thread.multi_agent_version(),
                &config_snapshot.session_source,
            ));
            apply_live_thread_settings(&mut thread, loaded_thread, &config_snapshot);
            if !include_turns {
                if let Some(title) = display_thread_title(
                    thread.history_mode,
                    &thread.preview,
                    thread.name.as_deref(),
                ) {
                    thread.name = Some(title.to_owned());
                }
                return Ok(thread);
            }
            thread
        } else {
            let mut thread = build_thread_from_loaded_snapshot(loaded_thread, &config_snapshot)
                .map_err(ThreadReadViewError::JsonRpc)?;
            // A project can be deleted while its first member still has no durable history.
            if let Some(project) = pending_project {
                thread.project_id = self
                    .thread_store
                    .read_project(project.to_owned())
                    .await
                    .map_err(|err| {
                        ThreadReadViewError::Internal(format!(
                            "failed to read the project for thread {thread_id} ({err})"
                        ))
                    })?
                    .map(|project| project.id);
            }
            thread
        };
        self.attach_thread_name(thread_id, &mut thread).await;
        if include_turns {
            thread.turns = match thread.history_mode {
                ApiThreadHistoryMode::Paginated => {
                    self.thread_store
                        .persist_thread(thread_id, PersistContext::Standard)
                        .await
                        .map_err(|err| thread_read_history_load_error(thread_id, err))?;
                    self.paginated_thread_full_turns(thread_id)
                        .await
                        .map_err(ThreadReadViewError::JsonRpc)?
                }
                ApiThreadHistoryMode::Legacy => {
                    let history = loaded_thread
                        .load_history(/*include_archived*/ true)
                        .await
                        .map_err(|err| thread_read_history_load_error(thread_id, err))?;
                    build_legacy_api_turns_from_rollout_items(&history.items)
                }
            };
        }
        Ok(thread)
    }

    async fn stored_turns_history_mode(
        &self,
        thread_id: ThreadId,
    ) -> Result<Option<ThreadHistoryMode>, JSONRPCErrorError> {
        if let Some(store) = self.local_store() {
            match store.live_history_mode(thread_id).await {
                Ok(Some(mode)) => return Ok(Some(mode)),
                Ok(None) => {
                    if let Ok(thread) = self.thread_manager.get_thread(thread_id).await
                        && matches!(
                            thread.turn_admission_state().await,
                            codex_core::TurnAdmissionState::Admitted { .. }
                        )
                    {
                        // Admission can precede the writer's first flushed header.
                        store
                            .persist_thread(thread_id, PersistContext::Standard)
                            .await
                            .map_err(thread_store_resume_read_error)?;
                    } else {
                        return Err(invalid_request(unmaterialized_turns_message(thread_id)));
                    }
                }
                Err(_) => {}
            }
            if let Some(db) = store.state_db().await
                && let Ok(Some(path)) = db.find_rollout_path_by_id(thread_id, None).await
                && let Ok(header) = codex_rollout::read_session_meta_line(&path).await
                && header.meta.id == thread_id
            {
                return Ok(Some(header.meta.history_mode));
            }
        }
        let thread = self
            .read_stored_thread_for_read(thread_id, /*include_history*/ false)
            .await
            .map_err(thread_read_view_error)?;
        Ok(thread.map(|thread| thread.history_mode))
    }

    async fn read_thread_turns_page(
        &self,
        params: ThreadTurnsListParams,
        experimental_api_enabled: bool,
        repeated_ids: Option<&mut HashSet<String>>,
    ) -> Result<(ThreadTurnsListResponse, images::ListProjection), JSONRPCErrorError> {
        let ThreadTurnsListParams {
            thread_id,
            defer_tool_output,
            defer_images,
            omit_audio_data,
            omit_errors,
            error_filter,
            started_at_range,
            cursor,
            limit,
            sort_direction,
            items_view,
        } = params;
        let items_view = items_view.unwrap_or(TurnItemsView::Summary);
        let started_at_range = started_at_range
            .filter(|_| experimental_api_enabled && items_view == TurnItemsView::NotLoaded)
            .unwrap_or_default();
        let errors = if !experimental_api_enabled || items_view != TurnItemsView::NotLoaded {
            TurnErrorProjection::All
        } else if omit_errors {
            TurnErrorProjection::Omit
        } else if let Some(filter) = &error_filter {
            TurnErrorProjection::Matching(filter)
        } else {
            TurnErrorProjection::All
        };
        let thread_uuid = ThreadId::from_string(&thread_id)
            .map_err(|err| invalid_request(format!("invalid thread id: {err}")))?;
        // The local page reader validates the selected rollout's owner and history mode.
        let saved_local = self.local_store().is_some()
            && self.thread_manager.get_thread(thread_uuid).await.is_err();
        if saved_local
            || self.stored_turns_history_mode(thread_uuid).await?
                == Some(ThreadHistoryMode::Paginated)
        {
            let images = match items_view {
                TurnItemsView::Summary if experimental_api_enabled => Some(
                    ImageHydration::for_display(defer_images && self.can_defer_images().await),
                ),
                TurnItemsView::Full
                    if experimental_api_enabled
                        && defer_images
                        && self.can_defer_full_turn_images().await =>
                {
                    Some(ImageHydration::DeferDisplay)
                }
                _ => None,
            };
            let page = self
                .paginated_thread_turns_page(
                    thread_uuid,
                    cursor.clone(),
                    limit,
                    sort_direction,
                    items_view,
                    TurnPageProjection {
                        images,
                        errors,
                        started_at_range,
                    },
                )
                .await;
            match page {
                Ok(page) => {
                    return Ok((
                        page,
                        images::ListProjection {
                            defer_tool_output: experimental_api_enabled && defer_tool_output,
                            defer_images: images == Some(ImageHydration::DeferDisplay),
                            omit_audio_data: experimental_api_enabled && omit_audio_data,
                        },
                    ));
                }
                Err(error)
                    if !saved_local
                        || self.stored_turns_history_mode(thread_uuid).await?
                            == Some(ThreadHistoryMode::Paginated) =>
                {
                    return Err(error);
                }
                Err(_) => {}
            }
        }

        let turns = self.legacy_turns_for_page(thread_uuid).await?;
        let mut revision = None;
        if let Some(repeated_ids) = repeated_ids {
            let repeated = legacy_repeated_turn_ids(&turns)
                .ok_or_else(|| internal_error("empty saved turn ID"))?;
            repeated_ids.extend(repeated.into_iter().map(str::to_owned));
            revision = Some(legacy_turn_id_revision(&turns)?);
        }
        let mut page = build_thread_turns_page_response(
            turns,
            ThreadTurnsPageOptions {
                cursor: cursor.as_deref(),
                limit,
                sort_direction: sort_direction.unwrap_or(SortDirection::Desc),
                items_view,
                errors,
                started_at_range,
            },
        )?;
        page.items_revision = revision;
        Ok((
            page,
            images::ListProjection {
                defer_tool_output: false,
                defer_images: false,
                omit_audio_data: experimental_api_enabled && omit_audio_data,
            },
        ))
    }

    async fn indexed_legacy_command_turns(
        &self,
        id: ThreadId,
        limit: usize,
        cold: bool,
    ) -> Option<Vec<Turn>> {
        let db = self.local_store()?.state_db().await?;
        let path = db.find_rollout_path_by_id(id, None).await.ok()??;
        legacy_command_cwd::read(path, id, limit, cold).await
    }

    async fn legacy_command_cwd(
        &self,
        id: ThreadId,
        limit: usize,
    ) -> Result<Option<LegacyAppPathString>, JSONRPCErrorError> {
        let loaded = self.thread_manager.get_thread(id).await.ok();
        let mut turns = match self
            .indexed_legacy_command_turns(id, limit, loaded.is_none())
            .await
        {
            Some(turns) => turns,
            None => {
                let items = self
                    .load_thread_turns_list_history(id)
                    .await
                    .map_err(thread_read_view_error)?;
                legacy_command_cwd::replay(&items)
            }
        };
        if loaded.is_some() {
            let state = self.thread_state_manager.thread_state(id).await;
            if let Some(active) = state.lock().await.active_turn_snapshot() {
                merge_turn_history_with_active_turn(&mut turns, active);
            }
        }
        Ok(legacy_command_cwd::latest(turns, limit))
    }

    async fn legacy_turns_for_page(
        &self,
        thread_uuid: ThreadId,
    ) -> Result<Vec<Turn>, JSONRPCErrorError> {
        let items = self
            .load_thread_turns_list_history(thread_uuid)
            .await
            .map_err(thread_read_view_error)?;
        // This API optimizes network transfer by letting clients page through a
        // thread's turns incrementally, but it still replays the entire rollout on
        // every request. Rollback and compaction events can change earlier turns, so
        // the server has to rebuild the full turn list until turn metadata is indexed
        // separately.
        let loaded_thread = self.thread_manager.get_thread(thread_uuid).await.ok();
        let mut turns = build_legacy_api_turns_from_rollout_items(&items);
        let running = self
            .running_turn_for_read(
                thread_uuid,
                loaded_thread.as_deref(),
                turns.last().map(|t| (t.id.as_str(), &t.status)),
            )
            .await;
        let active_turn = if loaded_thread.is_some() {
            // Persisted history may not yet include the currently running turn. The
            // app-server listener has already projected live turn events into ThreadState,
            // so merge that in-memory snapshot before paginating.
            let thread_state = self.thread_state_manager.thread_state(thread_uuid).await;
            let state = thread_state.lock().await;
            state.active_turn_snapshot()
        } else {
            None
        };
        apply_live_turn_to_history(&mut turns, running.as_deref(), active_turn);
        Ok(turns)
    }

    pub(crate) async fn thread_search_occurrences(
        &self,
        params: ThreadSearchOccurrencesParams,
        search_mode: OccurrenceSearch,
    ) -> Result<Option<ClientResponsePayload>, JSONRPCErrorError> {
        let ThreadSearchOccurrencesParams {
            thread_id,
            case_sensitive,
            whole_word,
            turn_id,
            search_term,
            role,
            cursor,
            limit,
        } = params;
        let thread_id = ThreadId::from_string(&thread_id)
            .map_err(|err| invalid_request(format!("invalid thread id: {err}")))?;
        if search_term.trim().is_empty() {
            return Err(invalid_request(
                "thread/searchOccurrences requires a non-empty searchTerm",
            ));
        }
        let max_page_size = match search_mode {
            OccurrenceSearch::Count | OccurrenceSearch::ReverseCount => {
                ThreadSearchOccurrencesParams::MAX_COUNT_LIMIT as usize
            }
            OccurrenceSearch::Forward | OccurrenceSearch::Reverse => {
                THREAD_SEARCH_OCCURRENCES_MAX_LIMIT
            }
        };
        let page_size = limit
            .map(|value| value as usize)
            .unwrap_or(THREAD_SEARCH_OCCURRENCES_DEFAULT_LIMIT)
            .clamp(1, max_page_size);
        let search = StoreSearchThreadOccurrencesParams {
            thread_id,
            case_sensitive: case_sensitive.unwrap_or(false),
            whole_word: whole_word.unwrap_or(false),
            turn_id,
            search_term,
            role,
            cursor,
            page_size,
        };
        let result = match search_mode {
            OccurrenceSearch::Forward => self
                .thread_store
                .search_thread_occurrences(search.clone())
                .await
                .map(OccurrencePage::Excerpts),
            OccurrenceSearch::Reverse => self
                .thread_store
                .search_thread_occurrences_reverse(search.clone())
                .await
                .map(OccurrencePage::Excerpts),
            OccurrenceSearch::Count => self
                .thread_store
                .count_thread_occurrences(search.clone())
                .await
                .map(OccurrencePage::Count),
            OccurrenceSearch::ReverseCount => self
                .thread_store
                .count_thread_occurrences_reverse(search.clone())
                .await
                .map(OccurrencePage::Count),
        };
        let page = match result {
            Ok(page) => page,
            Err(ThreadStoreError::Unsupported { operation }) => {
                let thread = self
                    .thread_store
                    .read_thread(StoreReadThreadParams {
                        thread_id,
                        include_archived: true,
                        include_history: false,
                    })
                    .await
                    .map_err(|error| match error {
                        ThreadStoreError::Unsupported { .. } => {
                            unsupported_thread_store_operation(operation)
                        }
                        error => occurrence_store_error(error),
                    })?;
                if thread.history_mode != ThreadHistoryMode::Legacy {
                    return Err(unsupported_thread_store_operation(operation));
                }
                let turns = self.legacy_turns_for_page(thread_id).await?;
                let turn_cursor = legacy_search_turn_cursors(&turns);
                match search_mode {
                    OccurrenceSearch::Count | OccurrenceSearch::ReverseCount => {
                        codex_thread_store::count_legacy_turn_occurrences_in_order(
                            &turns,
                            &search,
                            search_mode.direction(),
                            turn_cursor,
                        )
                        .map(OccurrencePage::Count)
                    }
                    OccurrenceSearch::Forward | OccurrenceSearch::Reverse => {
                        codex_thread_store::search_legacy_turn_occurrences_in_order(
                            &turns,
                            &search,
                            search_mode.direction(),
                            turn_cursor,
                        )
                        .map(OccurrencePage::Excerpts)
                    }
                }
                .map_err(occurrence_store_error)?
            }
            Err(error) => return Err(occurrence_store_error(error)),
        };
        let response = match page {
            OccurrencePage::Count(page) => {
                let response = ThreadSearchOccurrencesCountResponse {
                    applied_case_sensitive: page.applied_case_sensitive.then_some(true),
                    applied_whole_word: page.applied_whole_word.then_some(true),
                    applied_turn_id: page.applied_turn_id,
                    count: u32::try_from(page.count)
                        .map_err(|_| internal_error("occurrence count exceeds u32"))?,
                    next_cursor: page.next_cursor,
                };
                if matches!(search_mode, OccurrenceSearch::ReverseCount) {
                    ClientResponsePayload::ThreadSearchOccurrencesReverseCount(response)
                } else {
                    response.into()
                }
            }
            OccurrencePage::Excerpts(page) => {
                let response = ThreadSearchOccurrencesResponse {
                    applied_case_sensitive: page.applied_case_sensitive.then_some(true),
                    applied_whole_word: page.applied_whole_word.then_some(true),
                    applied_turn_id: page.applied_turn_id,
                    data: page
                        .items
                        .into_iter()
                        .map(|item| ThreadSearchOccurrence {
                            turn_id: item.turn_id,
                            item_id: item.item_id,
                            role: item.role,
                            snippet: item.snippet,
                            snippet_match_range: ThreadSearchTextRange {
                                start: item.snippet_match_range.start,
                                end: item.snippet_match_range.end,
                            },
                            turn_cursor: item.turn_cursor,
                        })
                        .collect(),
                    next_cursor: page.next_cursor,
                };
                if matches!(search_mode, OccurrenceSearch::Reverse) {
                    ClientResponsePayload::ThreadSearchOccurrencesReverse(response)
                } else {
                    response.into()
                }
            }
        };
        Ok(Some(response))
    }

    async fn paginated_thread_turns_page(
        &self,
        thread_id: ThreadId,
        cursor: Option<String>,
        limit: Option<u32>,
        sort_direction: Option<SortDirection>,
        items_view: TurnItemsView,
        projection: TurnPageProjection<'_>,
    ) -> Result<ThreadTurnsListResponse, JSONRPCErrorError> {
        let TurnPageProjection {
            images,
            errors,
            started_at_range,
        } = projection;
        let page_size = thread_turns_page_size(limit);
        let sort_direction = match sort_direction.unwrap_or(SortDirection::Desc) {
            SortDirection::Asc => StoreSortDirection::Asc,
            SortDirection::Desc => StoreSortDirection::Desc,
        };
        // The local store hydrates full pages together. Other stores supply items per turn.
        let stored_items_view = match items_view {
            TurnItemsView::NotLoaded => StoredTurnItemsView::NotLoaded,
            TurnItemsView::Summary => StoredTurnItemsView::Summary,
            TurnItemsView::Full => StoredTurnItemsView::NotLoaded,
        };
        let from_start = cursor.is_none();
        let params = StoreListTurnsParams {
            thread_id,
            include_archived: true,
            cursor,
            page_size,
            sort_direction,
            items_view: stored_items_view,
        };
        let metadata_store = images
            .filter(|_| items_view == TurnItemsView::Summary)
            .zip(self.local_store());
        let local_full = self
            .local_store()
            .filter(|_| items_view == TurnItemsView::Full);
        let page = if let Some(store) = local_full {
            store
                .list_turns_with_full_items(params, images.unwrap_or_default())
                .await
        } else if items_view == TurnItemsView::NotLoaded
            && let Some(store) = self.local_store()
        {
            store
                .read_turn_headers_in_range(params, errors, started_at_range)
                .await
        } else if let Some((images, store)) = metadata_store {
            store
                .list_turns_with_sources(params, /*turn_id*/ None, images)
                .await
        } else {
            self.thread_store.list_turns(params).await
        }
        .map_err(paginated_history_list_error)?;
        let mut cache = self.turn_cache.open_reader(&page.turns).await;
        let mut turns = Vec::with_capacity(page.turns.len());
        for turn in page.turns {
            let metadata = TurnCache::records(
                cache.as_deref_mut(),
                thread_id,
                &turn,
                /*after*/ None,
                /*limit*/ 16,
            )
            .await;
            let mut turn = stored_turn_to_api_turn(turn, items_view);
            if matches!(items_view, TurnItemsView::Full) && local_full.is_none() {
                let images = if turn.status == TurnStatus::InProgress {
                    ImageHydration::Eager
                } else {
                    images.unwrap_or_default()
                };
                turn.items = self
                    .paginated_turn_full_items(thread_id, turn.id.as_str(), images)
                    .await?;
            }
            turns.push(ThreadTurnsListTurn { turn, metadata });
        }
        drop(cache);
        if turns
            .iter()
            .any(|entry| entry.turn.status == TurnStatus::InProgress)
        {
            let loaded = self.thread_manager.get_thread(thread_id).await.ok();
            let page_newest = match sort_direction {
                StoreSortDirection::Asc if page.next_cursor.is_none() => turns.last(),
                StoreSortDirection::Desc => turns.first(),
                _ => None,
            }
            .map(|entry| &entry.turn);
            // A window or inclusive backwards cursor can start below the true head.
            let read_head = !started_at_range.is_unbounded()
                || (loaded.is_none()
                    && !from_start
                    && sort_direction == StoreSortDirection::Desc
                    && page_newest.is_some_and(|turn| turn.status == TurnStatus::InProgress));
            let head;
            let newest = if read_head && let Some(store) = self.local_store() {
                head = store
                    .list_turn_headers_without_errors(StoreListTurnsParams {
                        thread_id,
                        include_archived: true,
                        cursor: None,
                        page_size: 1,
                        sort_direction: StoreSortDirection::Desc,
                        items_view: StoredTurnItemsView::NotLoaded,
                    })
                    .await
                    .map_err(paginated_history_list_error)?
                    .turns
                    .into_iter()
                    .next()
                    .map(|turn| stored_turn_to_api_turn(turn, TurnItemsView::NotLoaded));
                head.as_ref()
            } else {
                page_newest
            };
            let running = self
                .running_turn_for_read(
                    thread_id,
                    loaded.as_deref(),
                    newest.map(|t| (t.id.as_str(), &t.status)),
                )
                .await;
            interrupt_other_turns(
                turns.iter_mut().map(|entry| &mut entry.turn),
                running.as_deref(),
            );
        }
        if !matches!(errors, TurnErrorProjection::All) {
            for row in &mut turns {
                project_turn_error(&mut row.turn, errors);
            }
        }
        Ok(ThreadTurnsListResponse {
            data: turns,
            has_review_history: page.has_review_history,
            items_revision: page
                .items_revision
                .filter(|_| items_view == TurnItemsView::NotLoaded || metadata_store.is_some()),
            next_cursor: page.next_cursor,
            backwards_cursor: page.backwards_cursor,
        })
    }

    // Full turn pages include every item, including items omitted from summaries.
    async fn paginated_turn_full_items(
        &self,
        thread_id: ThreadId,
        turn_id: &str,
        images: ImageHydration,
    ) -> Result<Vec<ThreadItem>, JSONRPCErrorError> {
        let mut cursor = None;
        let mut items = Vec::new();
        loop {
            let page = Self::list_items_with_images(
                self.thread_store.as_ref(),
                StoreListItemsParams {
                    item_ids: None,
                    thread_id,
                    turn_id: Some(turn_id.to_string()),
                    include_archived: true,
                    position: cursor.clone().map(StoreListItemsPosition::Cursor),
                    page_size: THREAD_ITEMS_MAX_LIMIT,
                    sort_direction: StoreSortDirection::Asc,
                    sort_key: StoreItemSortKey::CreatedAtOrdinal,
                    after_updated_at_ordinal: None,
                    before_updated_at_ordinal: None,
                },
                images,
                false,
            )
            .await
            .map_err(paginated_history_list_error)?;
            items.extend(page.items.into_iter().map(stored_thread_item_to_api_item));
            let Some(next_cursor) = page.next_cursor else {
                return Ok(items);
            };
            if cursor.as_ref() == Some(&next_cursor) {
                return Err(internal_error(format!(
                    "failed to load full turn items for {turn_id}: thread store returned a repeated cursor"
                )));
            }
            cursor = Some(next_cursor);
        }
    }

    // Older clients expect full `thread.turns` from resume and `thread/read(includeTurns=true)`.
    // Keep this slow compatibility path until all clients page history directly.
    async fn paginated_thread_full_turns(
        &self,
        thread_id: ThreadId,
    ) -> Result<Vec<Turn>, JSONRPCErrorError> {
        let mut cursor = None;
        let mut turns = Vec::new();
        loop {
            let page = self
                .paginated_thread_turns_page(
                    thread_id,
                    cursor.clone(),
                    Some(THREAD_TURNS_MAX_LIMIT as u32),
                    Some(SortDirection::Asc),
                    TurnItemsView::Full,
                    TurnPageProjection::default(),
                )
                .await?;
            turns.extend(page.data.into_iter().map(|entry| entry.turn));
            let Some(next_cursor) = page.next_cursor else {
                return Ok(turns);
            };
            if cursor.as_ref() == Some(&next_cursor) {
                return Err(internal_error(format!(
                    "failed to load full thread turns for {thread_id}: thread store returned a repeated cursor"
                )));
            }
            cursor = Some(next_cursor);
        }
    }

    async fn defer_resume_images(&self, page: Option<&ThreadResumeInitialTurnsPageParams>) -> bool {
        page.is_some_and(|page| page.defer_images && page.items_view == Some(TurnItemsView::Full))
            && self.can_defer_full_turn_images().await
    }

    async fn paginated_resume_initial_turns_page(
        &self,
        thread_id: ThreadId,
        params: &ThreadResumeInitialTurnsPageParams,
        images: ImageHydration,
    ) -> Result<codex_app_server_protocol::TurnsPage, JSONRPCErrorError> {
        self.paginated_thread_turns_page(
            thread_id,
            /*cursor*/ None,
            params.limit,
            params.sort_direction,
            params.items_view.unwrap_or(TurnItemsView::Summary),
            TurnPageProjection {
                images: (images == ImageHydration::DeferDisplay).then_some(images),
                ..Default::default()
            },
        )
        .await
        .map(Into::into)
    }

    pub(super) async fn read_history_head(
        thread_store: &dyn ThreadStore,
        thread_id: ThreadId,
    ) -> Result<ThreadHistoryHead, JSONRPCErrorError> {
        thread_store
            .read_history_head(thread_id)
            .await
            .map_err(paginated_history_list_error)
    }

    async fn thread_items_list_response_inner(
        &self,
        params: ThreadItemsListParams,
    ) -> Result<ThreadItemsListResponse, JSONRPCErrorError> {
        let ThreadItemsListParams {
            thread_id,
            turn_id,
            cursor,
            limit,
            sort_direction,
            defer_output,
            defer_images,
            omit_audio_data: _,
        } = params;
        let defer_output = defer_output.filter(|_| turn_id.is_some());
        let position = cursor.map(|cursor| match cursor {
            ThreadItemsListCursor::Opaque(cursor) => StoreListItemsPosition::Cursor(cursor),
            ThreadItemsListCursor::Anchor(ThreadItemsListAnchor::Item { item_id }) => {
                StoreListItemsPosition::ItemAnchor { item_id }
            }
        });
        let has_anchor = matches!(position, Some(StoreListItemsPosition::ItemAnchor { .. }));
        if has_anchor && turn_id.as_deref().is_none_or(str::is_empty) {
            return Err(invalid_params(
                "turnId is required when cursor is an item anchor",
            ));
        }
        let thread_id = ThreadId::from_string(&thread_id)
            .map_err(|err| invalid_request(format!("invalid thread id: {err}")))?;
        let page_size = limit
            .map(|value| value as usize)
            .unwrap_or(THREAD_ITEMS_DEFAULT_LIMIT)
            .clamp(1, THREAD_ITEMS_MAX_LIMIT);
        let params = StoreListItemsParams {
            item_ids: None,
            thread_id,
            turn_id,
            include_archived: true,
            position,
            page_size,
            sort_direction: match sort_direction.unwrap_or(SortDirection::Asc) {
                SortDirection::Asc => StoreSortDirection::Asc,
                SortDirection::Desc => StoreSortDirection::Desc,
            },
            sort_key: StoreItemSortKey::CreatedAtOrdinal,
            after_updated_at_ordinal: None,
            before_updated_at_ordinal: None,
        };
        let page = Self::query_thread_items(
            self.thread_store.as_ref(),
            params,
            ImageHydration::for_display(defer_images),
            defer_output
                .as_ref()
                .is_some_and(|options| options.message_text),
        )
        .await?;
        Ok(ThreadItemsListResponse {
            data: stored_thread_items_to_entries(page.items, defer_output.as_ref()),
            next_cursor: page.next_cursor,
            backwards_cursor: page.backwards_cursor,
        })
    }

    pub(super) async fn read_thread_items(
        store: &dyn ThreadStore,
        params: ThreadItemsReadParams,
    ) -> Result<ThreadItemsReadResponse, JSONRPCErrorError> {
        let items = Self::read_stored_items(
            store,
            &params.thread_id,
            params.turn_id,
            params.item_ids,
            ImageHydration::for_display(params.defer_images),
        )
        .await?;
        Ok(ThreadItemsReadResponse {
            data: stored_thread_items_to_entries(items, params.defer_output.as_ref()),
        })
    }

    async fn read_stored_items(
        store: &dyn ThreadStore,
        thread_id: &str,
        turn_id: String,
        item_ids: Vec<String>,
        images: ImageHydration,
    ) -> Result<Vec<codex_thread_store::StoredThreadItem>, JSONRPCErrorError> {
        if !(1..=THREAD_ITEMS_MAX_LIMIT).contains(&item_ids.len()) {
            return Err(invalid_request("itemIds must contain 1 to 100 IDs"));
        }
        let thread_id = ThreadId::from_string(thread_id)
            .map_err(|err| invalid_request(format!("invalid thread id: {err}")))?;
        let page_size = item_ids.len();
        let params = StoreListItemsParams {
            item_ids: Some(item_ids),
            thread_id,
            turn_id: Some(turn_id),
            include_archived: true,
            position: None,
            page_size,
            sort_direction: StoreSortDirection::Asc,
            sort_key: StoreItemSortKey::CreatedAtOrdinal,
            after_updated_at_ordinal: None,
            before_updated_at_ordinal: None,
        };
        Ok(Self::query_thread_items(store, params, images, false)
            .await?
            .items)
    }

    async fn list_items_with_images(
        store: &dyn ThreadStore,
        params: StoreListItemsParams,
        images: ImageHydration,
        message_previews: bool,
    ) -> Result<codex_thread_store::ItemPage, ThreadStoreError> {
        if let Some(local) = store.as_any().downcast_ref::<LocalThreadStore>() {
            local
                .list_display_items(params, images, message_previews)
                .await
        } else {
            store.list_items(params).await
        }
    }

    async fn query_thread_items(
        store: &dyn ThreadStore,
        params: StoreListItemsParams,
        images: ImageHydration,
        message_previews: bool,
    ) -> Result<codex_thread_store::ItemPage, JSONRPCErrorError> {
        let operation = if params.item_ids.is_some() {
            "read"
        } else {
            "list"
        };
        let anchor = matches!(
            params.position,
            Some(StoreListItemsPosition::ItemAnchor { .. })
        );
        Self::list_items_with_images(store, params, images, message_previews)
            .await
            .map_err(|err| match err {
                ThreadStoreError::InvalidRequest { message } if anchor => invalid_params(message),
                ThreadStoreError::InvalidRequest { message } => invalid_request(message),
                ThreadStoreError::Unsupported { .. } => {
                    method_not_found(format!("thread/items/{operation} is not supported yet"))
                }
                ThreadStoreError::ThreadNotFound { thread_id } => {
                    invalid_request(format!("no rollout found for thread id {thread_id}"))
                }
                err => internal_error(format!("failed to {operation} thread items: {err}")),
            })
    }

    async fn load_thread_turns_list_history(
        &self,
        thread_id: ThreadId,
    ) -> Result<Vec<RolloutItem>, ThreadReadViewError> {
        match self
            .thread_store
            .read_thread(StoreReadThreadParams {
                thread_id,
                include_archived: true,
                include_history: true,
            })
            .await
        {
            Ok(stored_thread) => {
                let history = stored_thread.history.ok_or_else(|| {
                    ThreadReadViewError::Internal(format!(
                        "thread store did not return history for thread {thread_id}"
                    ))
                })?;
                return Ok(history.items);
            }
            Err(ThreadStoreError::InvalidRequest { message })
                if message == format!("no rollout found for thread id {thread_id}") => {}
            Err(ThreadStoreError::ThreadNotFound {
                thread_id: missing_thread_id,
            }) if missing_thread_id == thread_id => {}
            Err(ThreadStoreError::InvalidRequest { message }) => {
                return Err(ThreadReadViewError::InvalidRequest(message));
            }
            Err(ThreadStoreError::Unsupported { operation }) => {
                return Err(ThreadReadViewError::Unsupported(operation));
            }
            Err(err) => {
                return Err(ThreadReadViewError::Internal(format!(
                    "failed to read thread: {err}"
                )));
            }
        }

        let thread = self
            .thread_manager
            .get_thread(thread_id)
            .await
            .map_err(|_| {
                ThreadReadViewError::InvalidRequest(format!("thread not loaded: {thread_id}"))
            })?;
        let config_snapshot = thread.config_snapshot().await;
        if config_snapshot.ephemeral {
            return Err(ThreadReadViewError::InvalidRequest(
                "ephemeral threads do not support thread/turns/list".to_string(),
            ));
        }

        thread
            .load_history(/*include_archived*/ true)
            .await
            .map(|history| history.items)
            .map_err(|err| thread_turns_list_history_load_error(thread_id, err))
    }

    pub(crate) fn thread_created_receiver(&self) -> broadcast::Receiver<ThreadId> {
        self.thread_manager.subscribe_thread_created()
    }

    pub(crate) async fn connection_initialized(
        &self,
        connection_id: ConnectionId,
        capabilities: ConnectionCapabilities,
    ) {
        self.thread_state_manager
            .connection_initialized(connection_id, capabilities)
            .await;
    }

    pub(crate) async fn connection_closed(&self, connection_id: ConnectionId) {
        let thread_ids = self
            .thread_state_manager
            .remove_connection(connection_id)
            .await;

        for thread_id in thread_ids {
            let _goal_resume_guard = self.thread_state_manager.lock_goal_resume(thread_id).await;
            if self.thread_manager.get_thread(thread_id).await.is_err()
                && !self.thread_state_manager.has_subscribers(thread_id).await
            {
                // Reconcile stale app-server bookkeeping when the thread has already been
                // removed from the core manager.
                self.finalize_thread_teardown(thread_id).await;
            }
        }
    }

    pub(crate) fn subscribe_running_assistant_turn_counts(
        &self,
    ) -> watch::Receiver<crate::thread_status::RunningTurnCounts> {
        self.thread_watch_manager.subscribe_running_turn_counts()
    }

    pub(crate) async fn try_attach_thread_listener(
        &self,
        thread_id: ThreadId,
        thread: Arc<CodexThread>,
        connection_ids: Vec<ConnectionId>,
    ) {
        super::thread_lifecycle::attach_created_thread_listener(
            self.listener_task_context(),
            thread_id,
            thread,
            connection_ids,
        )
        .await;
    }

    async fn thread_resume_inner<'a>(
        &'a self,
        target: &ThreadResumeTarget,
        params: &ThreadResumeParams,
        app_server_client_name: Option<String>,
        app_server_client_version: Option<String>,
        client_mcp_extensions: ClientMcpExtensions,
        retry: &mut ResumeRetryState<'a>,
    ) -> Result<ControlFlow<()>, JSONRPCErrorError> {
        if let Ok(thread_id) = ThreadId::from_string(&params.thread_id)
            && self
                .pending_thread_unloads
                .lock()
                .await
                .contains_key(&thread_id)
        {
            return Err(thread_closing_for_resume(thread_id));
        }

        if params.sandbox.is_some() && params.permissions.is_some() {
            return Err(invalid_request(
                "`permissions` cannot be combined with `sandbox`",
            ));
        }
        let redact_resume_payloads =
            should_redact_thread_resume_payloads(app_server_client_name.as_deref());

        let exclusive =
            retry.force_exclusive || matches!(target, ThreadResumeTarget::DaemonRecovery);
        let mut permit = match retry.held_permit.take() {
            Some(permit) => permit,
            None => ResumePermit::acquire(self, params, exclusive).await?,
        };
        let warm_only = matches!(target, ThreadResumeTarget::ObserveDuringDrain(_));
        let stored_thread_from_running_probe = match target {
            ThreadResumeTarget::Client(request_id)
            | ThreadResumeTarget::ObserveDuringDrain(request_id) => match self
                .resume_running_thread(
                    request_id,
                    params,
                    &mut permit,
                    app_server_client_name.clone(),
                    app_server_client_version.clone(),
                    /*cold_resume_history*/ None,
                    warm_only,
                )
                .await?
            {
                RunningThreadResumeResult::Handled(completion) => {
                    // The listener may need this permit to finish the response.
                    drop(permit);
                    // A stopped listener can discard an accepted command before responding.
                    completion
                        .await
                        .map_err(|_| thread_closing_for_resume(&params.thread_id))?;
                    return Ok(ControlFlow::Break(()));
                }
                RunningThreadResumeResult::NotRunning(_) if warm_only => {
                    return Err(crate::error_code::managed_drain_queue_error());
                }
                RunningThreadResumeResult::NotRunning(stored_thread) => stored_thread,
                RunningThreadResumeResult::NeedsExclusive => {
                    retry.upgrade(permit).await?;
                    return Ok(ControlFlow::Continue(()));
                }
            },
            ThreadResumeTarget::DaemonRecovery => {
                let thread_id = ThreadId::from_string(&params.thread_id)
                    .map_err(|err| invalid_request(format!("invalid thread id: {err}")))?;
                // Recheck under the same permit as client resume, including after config loading.
                if let Ok(thread) = self.thread_manager.get_thread(thread_id).await {
                    self.finish_daemon_turn_restore(thread_id, &thread).await;
                    return Ok(ControlFlow::Break(()));
                }
                None
            }
        };

        let ThreadResumeParams {
            use_search_mcp,
            thread_id,
            history,
            path,
            model,
            model_provider,
            service_tier,
            cwd,
            runtime_workspace_roots,
            approval_policy,
            approvals_reviewer,
            sandbox,
            permissions,
            config: mut request_overrides,
            base_instructions,
            developer_instructions,
            personality,
            exclude_turns,
            initial_turns_page,
        } = params.clone();
        let include_turns = !exclude_turns;

        let prepared_history = retry
            .prepared_config
            .as_mut()
            .and_then(|prepared| prepared.history.take());
        let (thread_history, resume_source_thread) = if let Some(history) = history {
            (
                self.resume_thread_from_history(history.as_slice()).await?,
                None,
            )
        } else {
            let stored_thread = match stored_thread_from_running_probe {
                Some(stored_thread) => *stored_thread,
                None => {
                    self.read_stored_thread_for_resume(
                        &thread_id,
                        path.as_ref(),
                        /*include_history*/ false,
                    )
                    .await?
                }
            };
            permit.check_id(stored_thread.thread_id)?;
            if permit.is_shared() && !resume_permit::source_can_share(&stored_thread) {
                retry.upgrade(permit).await?;
                return Ok(ControlFlow::Continue(()));
            }
            thread_resume_account::check(
                &self.config.features,
                app_server_client_name.as_deref(),
                &self.auth_manager,
                &stored_thread,
            )?;
            let id = stored_thread.thread_id;
            // Skip replay for a contended root. Successful resumes still acquire the writer.
            if matches!(target, ThreadResumeTarget::Client(_))
                && Self::is_observation_resume(params)
                && resume_permit::source_can_share(&stored_thread)
                && let Some(store) = self.local_store()
                && store.writer_is_busy(id).await.unwrap_or(false)
            {
                return Err(invalid_request(format!(
                    "thread {id} already has an active writer"
                )));
            }
            // Legacy ID and path lookups can differ in preview, name and Git metadata.
            let stored_thread = if prepared_history.is_some()
                && stored_thread.history_mode == ThreadHistoryMode::Legacy
            {
                self.read_stored_thread_for_resume(
                    &id.to_string(),
                    stored_thread.rollout_path.as_ref(),
                    /*include_history*/ false,
                )
                .await?
            } else {
                stored_thread
            };
            let (thread_history, stored_thread) = self
                .load_resume_initial_history_from_stored_thread(stored_thread, prepared_history)
                .await?;
            permit.check_id(stored_thread.thread_id)?;
            if permit.is_shared() && !resume_permit::source_can_share(&stored_thread) {
                retry.upgrade(permit).await?;
                return Ok(ControlFlow::Continue(()));
            }
            (thread_history, Some(stored_thread))
        };
        if let InitialHistory::Resumed(resumed) = &thread_history {
            permit.check_id(resumed.conversation_id)?;
        }
        if permit.is_shared()
            && let Some((source, _)) = thread_history.get_resumed_session_sources()
            && !resume_permit::source_kind_can_share(
                &source,
                thread_history.get_resumed_parent_thread_id(),
            )
        {
            retry.upgrade(permit).await?;
            return Ok(ControlFlow::Continue(()));
        }
        // Path-based resume can use an empty request thread ID. Coordinate once its real
        // identity is known; unrelated loaded threads never wait for this cold startup.
        let _goal_resume_guard = if let InitialHistory::Resumed(resumed) = &thread_history {
            let guard = self
                .thread_state_manager
                .lock_goal_resume(resumed.conversation_id)
                .await;
            let state = self
                .thread_state_manager
                .thread_state(resumed.conversation_id)
                .await;
            let drain = state.lock().await.pending_shutdown_drain();
            if let Some(mut drain) = drain {
                // Core can remove the old runtime before its listener forwards ShutdownComplete.
                let _ = drain.wait_for(|drained| *drained).await;
            }
            Some(guard)
        } else {
            None
        };
        if let InitialHistory::Resumed(resumed) = &thread_history
            && self
                .pending_thread_unloads
                .lock()
                .await
                .contains_key(&resumed.conversation_id)
        {
            return Err(thread_closing_for_resume(resumed.conversation_id));
        }
        let paginated_thread_id = resume_source_thread.as_ref().and_then(|thread| {
            matches!(thread.history_mode, ThreadHistoryMode::Paginated).then_some(thread.thread_id)
        });
        let paginated_resume = paginated_thread_id.is_some();
        if paginated_resume
            && include_turns
            && retry.prepared_config.is_none()
            && let ThreadResumeTarget::Client(request_id) = target
        {
            self.send_deprecation_notice(
                request_id.connection_id,
                PAGINATED_FULL_HISTORY_DEPRECATION_SUMMARY,
            )
            .await;
        }

        // Parent-owned V2 children must resume through their owner, not caller configuration.
        if let InitialHistory::Resumed(resumed_history) = &thread_history
            && let Some((source, _)) = thread_history.get_resumed_session_sources()
            && !can_accept_direct_input(thread_history.get_multi_agent_version(), &source)
        {
            let ThreadResumeTarget::Client(request_id) = target else {
                return Ok(ControlFlow::Break(()));
            };
            let child_thread_id = resumed_history.conversation_id;
            self.thread_manager
                .ensure_multi_agent_v2_child_loaded(child_thread_id)
                .await
                .map_err(|err| {
                    tracing::warn!(
                        thread_id = %child_thread_id,
                        error = %err,
                        "failed to resume a multi-agent v2 child through its parent"
                    );
                    invalid_request(
                        "cannot resume an unloaded multi-agent v2 sub-agent through its parent; resume the parent first, or use thread/read to inspect it",
                    )
                })?;

            let cold_resume_history = paginated_resume.then(|| thread_history.get_rollout_items());
            // Attach to the resolved child with only the caller's history-paging preferences.
            let attach_params = ThreadResumeParams {
                thread_id: child_thread_id.to_string(),
                exclude_turns,
                initial_turns_page,
                ..Default::default()
            };
            return match self
                .resume_running_thread(
                    request_id,
                    &attach_params,
                    &mut permit,
                    app_server_client_name,
                    app_server_client_version,
                    cold_resume_history,
                    /*warm_only*/ false,
                )
                .await?
            {
                RunningThreadResumeResult::Handled(completion) => {
                    drop(permit);
                    completion
                        .await
                        .map_err(|_| thread_closing_for_resume(child_thread_id))?;
                    Ok(ControlFlow::Break(()))
                }
                RunningThreadResumeResult::NotRunning(_) => Err(invalid_request(
                    "cannot resume an unloaded multi-agent v2 sub-agent through its parent; resume the parent first, or use thread/read to inspect it",
                )),
                RunningThreadResumeResult::NeedsExclusive => {
                    retry.upgrade(permit).await?;
                    Ok(ControlFlow::Continue(()))
                }
            };
        }

        permit.finish_probe();
        // Copied or referenced history can contain another thread's settings. Only snapshots
        // explicitly owned by this thread can restore its cwd and workspace folders.
        let (history_cwd, saved_workspaces) = saved_resume_workspaces(&thread_history);
        let mut runtime_workspace_roots = runtime_workspace_roots
            .map(native_runtime_workspace_roots)
            .transpose()?;
        if runtime_workspace_roots.is_none() {
            // A retained owned snapshot is authoritative. Only use startup metadata when
            // no such snapshot exists; missing roots do not resurrect an older selection.
            if let Some((saved_cwd, saved_roots)) = saved_workspaces {
                let resume_cwd = resolve_request_cwd(cwd.as_ref().map(PathBuf::from))?;
                // Retarget before validation so an explicit cwd can replace a
                // startup cwd recorded on another operating system.
                let restored_roots = path_utils::replace_path_and_deduplicate(
                    saved_roots,
                    saved_cwd,
                    resume_cwd.as_ref().map_or(saved_cwd, AbsolutePathBuf::as_path),
                )
                    .into_iter()
                    .map(|root| {
                        AbsolutePathBuf::from_absolute_path_checked(root).map_err(|err| {
                            invalid_params(format!(
                                "cannot restore workspace root `{}` on this host: {err}. Pass `runtimeWorkspaceRoots` with valid local paths or an empty list.",
                                root.display()
                            ))
                        })
                    })
                    .collect::<Result<Vec<_>, _>>()?;
                // Validation can normalize distinct saved paths to the same root.
                runtime_workspace_roots = Some(resolve_runtime_workspace_roots(restored_roots));
            }
        }
        let mut typesafe_overrides = self.build_thread_config_overrides(
            model,
            model_provider,
            service_tier,
            cwd,
            runtime_workspace_roots,
            approval_policy,
            approvals_reviewer,
            sandbox,
            permissions,
            base_instructions,
            developer_instructions,
            personality,
        );
        typesafe_overrides.use_search_mcp = use_search_mcp;
        if typesafe_overrides.approval_policy.is_none()
            && let Some(value) = request_overrides
                .as_mut()
                .and_then(|overrides| overrides.remove("approval_policy"))
        {
            let approval_policy = serde_json::from_value(value).map_err(|err| {
                invalid_params(format!("invalid `approval_policy` config override: {err}"))
            })?;
            typesafe_overrides.approval_policy = Some(approval_policy);
        }
        let has_explicit_model_resume_override =
            has_model_resume_override(request_overrides.as_ref(), &typesafe_overrides);
        let persisted_model_settings = latest_persisted_model_settings(&thread_history);
        let has_override = |key| {
            request_overrides
                .as_ref()
                .is_some_and(|overrides| overrides.contains_key(key))
        };
        let restore_service_tier =
            typesafe_overrides.service_tier.is_none() && !has_override("service_tier");
        let restore_summary = !has_override("model_reasoning_summary");
        let restore_personality =
            typesafe_overrides.personality.is_none() && !has_override("personality");
        let persisted_settings = match &thread_history {
            InitialHistory::Resumed(resumed) => {
                PersistedResumeSettings::from_history(&resumed.history, resumed.conversation_id)
            }
            InitialHistory::New | InitialHistory::Cleared | InitialHistory::Forked(_) => None,
        };
        let persisted_metadata = self
            .load_and_apply_persisted_resume_metadata(
                &thread_history,
                persisted_settings.as_ref(),
                &mut request_overrides,
                &mut typesafe_overrides,
            )
            .await;

        let clear_reasoning_effort = !has_explicit_model_resume_override
            && persisted_metadata
                .as_ref()
                .is_some_and(|metadata| metadata.reasoning_effort.is_none());
        let config_state = ResumeConfigState {
            history_cwd: history_cwd.clone(),
            workspace_roots: typesafe_overrides.workspace_roots.clone(),
            persisted_metadata,
            persisted_settings,
        };
        let mut config = match retry.prepared_config.take() {
            Some(prepared) if prepared.state == config_state => prepared.config,
            _ => {
                // Config loading can call back into Desktop; release both locks during host work.
                drop(_goal_resume_guard);
                drop(permit);
                let config = self
                    .config_manager
                    .load_for_resume(
                        resume_source_thread
                            .as_ref()
                            .map(|thread| thread.model_provider.as_str())
                            .filter(|provider| !provider.is_empty())
                            .or_else(|| {
                                config_state
                                    .persisted_metadata
                                    .as_ref()
                                    .map(|metadata| metadata.model_provider.as_str())
                            })
                            .or_else(|| match &thread_history {
                                InitialHistory::Resumed(resumed) => {
                                    resumed.history.iter().find_map(|item| match item {
                                        RolloutItem::SessionMeta(meta) => {
                                            meta.meta.model_provider.as_deref()
                                        }
                                        _ => None,
                                    })
                                }
                                _ => None,
                            }),
                        request_overrides,
                        typesafe_overrides,
                        history_cwd,
                    )
                    .await
                    .map_err(|err| config_load_error(&err))?;
                retry.prepared_config = Some(PreparedResumeConfig {
                    state: config_state,
                    config,
                    history: match thread_history {
                        InitialHistory::Resumed(history)
                            if history.history_revision.is_some()
                                && (paginated_resume || self.local_store().is_some()) =>
                        {
                            Some(history)
                        }
                        _ => None,
                    },
                });
                // Recheck the thread and history after a possible archive, delete, or aliased resume.
                return Ok(ControlFlow::Continue(()));
            }
        };
        if clear_reasoning_effort {
            config.model_reasoning_effort = None;
        }
        if let Some(settings) = persisted_model_settings {
            if restore_service_tier {
                config.service_tier.clone_from(&settings.service_tier);
            }
            if restore_summary {
                config.model_reasoning_summary = settings.reasoning_summary;
            }
            if restore_personality {
                config.personality = settings.personality;
            }
        }
        let response_history = thread_history.clone();

        let has_saved_turn = matches!(&thread_history, InitialHistory::Resumed(history)
            if self.has_saved_daemon_turn(history.conversation_id));
        let mut options = StartThreadOptions {
            initial_history: thread_history,
            parent_trace: match target {
                ThreadResumeTarget::Client(request_id) => {
                    self.request_trace_context(request_id).await
                }
                ThreadResumeTarget::ObserveDuringDrain(_) => {
                    return Err(crate::error_code::managed_drain_queue_error());
                }
                ThreadResumeTarget::DaemonRecovery => None,
            },
            client_mcp_extensions,
            ..StartThreadOptions::new(config)
        };
        if has_saved_turn {
            options
                .thread_extension_init
                .insert(codex_core::PendingDaemonContinuation);
        }
        match self.thread_manager.start_thread(options).await {
            Ok(NewThread {
                thread_id,
                thread: codex_thread,
                session_configured,
                ..
            }) => {
                if has_saved_turn {
                    self.finish_daemon_turn_restore(thread_id, &codex_thread)
                        .await;
                }
                let ThreadResumeTarget::Client(request_id) = target else {
                    // Observe lifecycle events without attaching a client subscription.
                    self.thread_watch_manager
                        .upsert_thread(&thread_id.to_string())
                        .await;
                    // Resume the saved turn before offering the idle slot to queue and goal hooks.
                    codex_thread
                        .emit_thread_idle_lifecycle_if_idle(ThreadIdleCause::Completed)
                        .await;
                    let state = self.thread_state_manager.thread_state(thread_id).await;
                    self.ensure_listener_task_running(thread_id, Arc::clone(&codex_thread), state)
                        .await?;
                    return Ok(ControlFlow::Break(()));
                };
                let request_id = request_id.clone();
                if let Err(err) = Self::set_app_server_client_info(
                    codex_thread.as_ref(),
                    app_server_client_name,
                    app_server_client_version,
                )
                .await
                {
                    self.outgoing.send_error(request_id, err).await;
                    return Ok(ControlFlow::Break(()));
                }
                let instruction_sources = codex_thread.legacy_instruction_sources().await;
                let SessionConfiguredEvent { rollout_path, .. } = session_configured;
                let Some(rollout_path) = rollout_path else {
                    let error =
                        internal_error(format!("rollout path missing for thread {thread_id}"));
                    self.outgoing.send_error(request_id, error).await;
                    return Ok(ControlFlow::Break(()));
                };
                // Paginated JSONL is canonical, but its SQLite projection can lag after a
                // previous write failure. Persist after reopening the live writer so legacy
                // response hydration reads the latest durable turns and items.
                if paginated_resume
                    && let Err(error) = self
                        .thread_store
                        .persist_thread(thread_id, PersistContext::Standard)
                        .await
                        .map_err(thread_store_resume_read_error)
                {
                    self.outgoing.send_error(request_id, error).await;
                    return Ok(ControlFlow::Break(()));
                }
                let materialized_turns = if paginated_resume && include_turns {
                    match self.paginated_thread_full_turns(thread_id).await {
                        Ok(turns) => Some(turns),
                        Err(error) => {
                            self.outgoing.send_error(request_id, error).await;
                            return Ok(ControlFlow::Break(()));
                        }
                    }
                } else {
                    None
                };
                // Auto-attach a thread listener when resuming a thread.
                log_listener_attach_result(
                    self.ensure_conversation_listener(
                        thread_id,
                        request_id.connection_id,
                        /*raw_events_enabled*/ false,
                    )
                    .await,
                    thread_id,
                    request_id.connection_id,
                    "thread",
                );

                let config_snapshot = codex_thread.configured_snapshot().await;
                let mut thread = match self
                    .load_thread_from_resume_source_or_send_internal(
                        codex_thread.as_ref(),
                        &config_snapshot,
                        &response_history,
                        rollout_path.as_path(),
                        resume_source_thread,
                        include_turns && !paginated_resume,
                    )
                    .await
                {
                    Ok(thread) => thread,
                    Err(message) => {
                        self.outgoing
                            .send_error(request_id, internal_error(message))
                            .await;
                        return Ok(ControlFlow::Break(()));
                    }
                };
                thread.thread_source = config_snapshot.thread_source.clone().map(Into::into);
                if let Some(materialized_turns) = materialized_turns {
                    thread.turns = materialized_turns;
                }

                self.thread_watch_manager.upsert_thread(&thread.id).await;

                let thread_status = self
                    .thread_watch_manager
                    .loaded_status_for_thread(&thread.id)
                    .await;

                set_thread_status_and_interrupt_stale_turns(
                    &mut thread,
                    thread_status,
                    /*has_live_in_progress_turn*/ false,
                    /*running_turn_id*/ None,
                );
                let history_head =
                    if matches!(config_snapshot.history_mode, ThreadHistoryMode::Paginated) {
                        match Self::read_history_head(self.thread_store.as_ref(), thread_id).await {
                            Ok(history_head) => history_head,
                            Err(error) => {
                                self.outgoing.send_error(request_id, error).await;
                                return Ok(ControlFlow::Break(()));
                            }
                        }
                    } else {
                        ThreadHistoryHead::default()
                    };
                let sandbox = config_snapshot.sandbox_policy().into();
                let active_permission_profile = thread_response_active_permission_profile(
                    config_snapshot.active_permission_profile,
                );
                let defer_images =
                    paginated_resume && self.defer_resume_images(initial_turns_page.as_ref()).await;
                let defer_tool_output = paginated_resume
                    && initial_turns_page
                        .as_ref()
                        .is_some_and(|p| p.defer_tool_output);
                let mut initial_turns_page = if let Some(params) = initial_turns_page.as_ref() {
                    let initial_turns_page_result = if paginated_resume {
                        self.paginated_resume_initial_turns_page(
                            thread_id,
                            params,
                            ImageHydration::for_display(defer_images),
                        )
                        .await
                    } else {
                        build_thread_resume_initial_turns_page(
                            response_history.get_rollout_items(),
                            /*running_turn_id*/ None,
                            /*active_turn*/ None,
                            params,
                        )
                    };
                    match initial_turns_page_result {
                        Ok(page) => Some(page),
                        Err(error) => {
                            self.outgoing.send_error(request_id, error).await;
                            return Ok(ControlFlow::Break(()));
                        }
                    }
                } else {
                    None
                };
                let token_usage_turn_id = (include_turns || paginated_resume)
                    .then(|| {
                        let turns = if thread.turns.is_empty() {
                            initial_turns_page
                                .as_ref()
                                .map_or(&[][..], |page| page.data.as_slice())
                        } else {
                            thread.turns.as_slice()
                        };
                        restored_token_usage_turn_id(response_history.get_rollout_items(), turns)
                    })
                    .filter(|turn_id| !turn_id.is_empty())
                    .filter(|_| !paginated_resume || thread.forked_from_id.is_none());
                if redact_resume_payloads {
                    redact_thread_resume_payloads(&mut thread.turns);
                    if let Some(initial_turns_page) = initial_turns_page.as_mut() {
                        redact_thread_resume_payloads(&mut initial_turns_page.data);
                    }
                }

                let thread_originator = config_snapshot.originator.clone();
                let response = ThreadResumeResponse {
                    thread,
                    disabled_plugin_ids: config_snapshot.disabled_plugin_ids,
                    model: session_configured.model,
                    model_provider: session_configured.model_provider_id,
                    service_tier: session_configured.service_tier,
                    cwd: thread_cwd_for_api(&session_configured.cwd)?,
                    runtime_workspace_roots: LegacyAppPathString::from_abs_paths(
                        &config_snapshot.workspace_roots,
                    ),
                    instruction_sources,
                    approval_policy: session_configured.approval_policy.into(),
                    approvals_reviewer: session_configured.approvals_reviewer.into(),
                    sandbox,
                    active_permission_profile,
                    reasoning_effort: session_configured.reasoning_effort,
                    collaboration_mode: Some(config_snapshot.collaboration_mode),
                    multi_agent_mode: MultiAgentMode::ExplicitRequestOnly,
                    initial_turns_page,
                    turns_backwards_cursor: history_head.turns_backwards_cursor,
                    items_backwards_cursor: history_head.items_backwards_cursor,
                    items_revision: history_head.items_revision,
                };

                let connection_id = request_id.connection_id;
                let response = images::project_resume(response, defer_images, defer_tool_output)
                    .await
                    .map_err(|_| internal_error("image reference worker failed"))?;
                self.outgoing
                    .send_response_with_thread_originator(request_id, response, thread_originator)
                    .await;
                // `excludeTurns` is explicitly the cheap resume path, so avoid
                // rebuilding history only to attribute a replayed usage update.
                if let Some(token_usage_turn_id) = token_usage_turn_id {
                    // The client needs restored usage before it starts another turn.
                    // Sending after the response preserves JSON-RPC request ordering while
                    // still filling the status line before the next turn lifecycle begins.
                    send_thread_token_usage_update_to_connection(
                        &self.outgoing,
                        connection_id,
                        thread_id,
                        codex_thread.as_ref(),
                        token_usage_turn_id,
                    )
                    .await;
                }
                self.thread_goal_processor
                    .emit_resume_goal_snapshot(thread_id)
                    .await;
                codex_thread
                    .emit_thread_idle_lifecycle_if_idle(ThreadIdleCause::Completed)
                    .await;
            }
            Err(err) => {
                let error = match err.details() {
                    CodexErrorDetails::InvalidRequest(message) => invalid_request(message.clone()),
                    _ => internal_error(format!("error resuming thread: {err}")),
                };
                return Err(error);
            }
        }
        Ok(ControlFlow::Break(()))
    }

    async fn load_and_apply_persisted_resume_metadata(
        &self,
        thread_history: &InitialHistory,
        persisted_settings: Option<&PersistedResumeSettings>,
        request_overrides: &mut Option<HashMap<String, serde_json::Value>>,
        typesafe_overrides: &mut ConfigOverrides,
    ) -> Option<ThreadMetadata> {
        let InitialHistory::Resumed(resumed_history) = thread_history else {
            return None;
        };
        if let Some(persisted_settings) = persisted_settings {
            if typesafe_overrides.approval_policy.is_none() {
                typesafe_overrides.approval_policy = Some(persisted_settings.approval_policy);
            }
            if typesafe_overrides.approvals_reviewer.is_none()
                && !request_overrides
                    .as_ref()
                    .is_some_and(|overrides| overrides.contains_key("approvals_reviewer"))
            {
                typesafe_overrides.approvals_reviewer = persisted_settings.approvals_reviewer;
            }
            apply_persisted_permission_profile(
                persisted_settings,
                request_overrides.as_ref(),
                typesafe_overrides,
            );
        }
        let state_db_ctx = self.state_db.clone()?;
        let persisted_metadata = state_db_ctx
            .get_thread(resumed_history.conversation_id)
            .await
            .ok()
            .flatten()?;
        merge_persisted_resume_metadata(request_overrides, typesafe_overrides, &persisted_metadata);
        Some(persisted_metadata)
    }

    #[expect(
        clippy::await_holding_invalid_type,
        reason = "listener state creation must be serialized against terminal listener cleanup"
    )]
    #[tracing::instrument(level = "trace", skip_all)]
    async fn resume_running_thread(
        &self,
        request_id: &ConnectionRequestId,
        params: &ThreadResumeParams,
        permit: &mut ResumePermit<'_>,
        app_server_client_name: Option<String>,
        app_server_client_version: Option<String>,
        cold_resume_history: Option<&[RolloutItem]>,
        warm_only: bool,
    ) -> Result<RunningThreadResumeResult, JSONRPCErrorError> {
        let running_thread = if params.history.is_some() {
            if let Ok(existing_thread_id) = ThreadId::from_string(&params.thread_id)
                && self
                    .thread_manager
                    .get_thread(existing_thread_id)
                    .await
                    .is_ok()
            {
                return Err(invalid_request(format!(
                    "cannot resume thread {existing_thread_id} with history while it is already running"
                )));
            }
            None
        } else if let Ok(existing_thread_id) = ThreadId::from_string(&params.thread_id)
            && let Ok(existing_thread) = self.thread_manager.get_thread(existing_thread_id).await
        {
            if warm_only && !existing_thread.has_active_turn().await {
                return Err(crate::error_code::managed_drain_queue_error());
            }
            let source_thread = self
                .read_stored_thread_for_resume(
                    &params.thread_id,
                    /*path*/ None,
                    /*include_history*/ false,
                )
                .await?;
            Some((existing_thread_id, existing_thread, source_thread))
        } else if warm_only {
            if let Some(store) = self.local_store()
                && let Ok(id) = ThreadId::from_string(&params.thread_id)
                && !store
                    .writer_is_available(id)
                    .await
                    .map_err(|err| internal_error(format!("check session writer: {err}")))?
            {
                return Err(invalid_request(format!(
                    "thread {id} already has an active writer"
                )));
            }
            return Err(crate::error_code::managed_drain_queue_error());
        } else {
            let source_thread = self
                .read_stored_thread_for_resume(
                    &params.thread_id,
                    params.path.as_ref(),
                    /*include_history*/ false,
                )
                .await?;
            let existing_thread_id = source_thread.thread_id;
            match self.thread_manager.get_thread(existing_thread_id).await {
                Ok(existing_thread) => Some((existing_thread_id, existing_thread, source_thread)),
                Err(_) => {
                    return Ok(RunningThreadResumeResult::NotRunning(Some(Box::new(
                        source_thread,
                    ))));
                }
            }
        };

        if let Some((existing_thread_id, existing_thread, mut source_thread)) = running_thread {
            thread_resume_account::check(
                &self.config.features,
                app_server_client_name.as_deref(),
                &self.auth_manager,
                &source_thread,
            )?;
            if existing_thread.session_isolation() == SessionIsolation::Explicit {
                return Err(invalid_request(
                    "cannot resume an explicitly isolated thread",
                ));
            }
            let paginated_resume =
                matches!(source_thread.history_mode, ThreadHistoryMode::Paginated);
            let existing_thread_rollout_path = existing_thread.rollout_path();
            let active_path = existing_thread_rollout_path
                .as_ref()
                .or(source_thread.rollout_path.as_ref());
            if let (Some(requested_path), Some(active_path)) = (params.path.as_ref(), active_path)
                && !path_utils::paths_match_after_normalization(requested_path, active_path)
            {
                return Err(invalid_request(format!(
                    "cannot resume running thread {existing_thread_id} with stale path: requested `{}`, active `{}`",
                    requested_path.display(),
                    active_path.display()
                )));
            }
            permit.check_id(existing_thread_id)?;
            let (config_snapshot, selected_service_tier) =
                existing_thread.resume_config_snapshot().await;
            if permit.is_shared()
                && (!resume_permit::source_can_share(&source_thread)
                    || !resume_permit::source_kind_can_share(
                        &config_snapshot.session_source,
                        /*parent_thread_id*/ None,
                    ))
            {
                return Ok(RunningThreadResumeResult::NeedsExclusive);
            }
            let mismatch_details = collect_resume_override_mismatches(
                params,
                &config_snapshot,
                selected_service_tier.as_deref(),
            )?;
            if !mismatch_details.is_empty() {
                if warm_only {
                    return Err(crate::error_code::managed_drain_queue_error());
                }
                let has_subscribers = !self
                    .thread_state_manager
                    .subscribed_connection_ids(existing_thread_id)
                    .await
                    .is_empty();
                let loaded_status = self
                    .thread_watch_manager
                    .loaded_status_for_thread(&existing_thread_id.to_string())
                    .await;
                let is_running =
                    matches!(existing_thread.agent_status().await, AgentStatus::Running);

                // Parent-owned V2 children must not be rebuilt from public resume overrides.
                // A recovery turn can already own the core slot before either status changes.
                if can_accept_direct_input(
                    existing_thread.multi_agent_version(),
                    &config_snapshot.session_source,
                ) && !has_subscribers
                    && matches!(loaded_status, ThreadStatus::Idle)
                    && !is_running
                    && !existing_thread.has_active_turn().await
                {
                    // A loaded idle thread is only a cache entry. Shut it down
                    // before removing it so cold resume cannot duplicate a
                    // thread that timed out during shutdown.
                    match wait_for_thread_shutdown(&existing_thread).await {
                        ThreadShutdownResult::Complete => {
                            self.thread_manager.remove_thread(&existing_thread_id).await;
                            self.finalize_thread_teardown(existing_thread_id).await;
                            // Shutdown can flush newer rollout items, so reload the
                            // stored thread before starting the replacement session.
                            return Ok(RunningThreadResumeResult::NotRunning(None));
                        }
                        ThreadShutdownResult::SubmitFailed => {
                            warn!("failed to submit Shutdown to thread {existing_thread_id}");
                        }
                        ThreadShutdownResult::TimedOut => {
                            warn!("thread {existing_thread_id} shutdown timed out");
                        }
                    }
                }

                // Preserve rejoin semantics when another client can still observe
                // the loaded thread or shutdown did not complete.
                tracing::warn!(
                    "thread/resume overrides ignored for loaded thread {}: {}",
                    existing_thread_id,
                    mismatch_details.join("; ")
                );
            }
            permit.finish_probe();
            self.config_manager
                .check_thread_model_provider(existing_thread.config().await.as_ref())
                .await
                .map_err(|err| config_load_error(&err))?;
            if !warm_only && self.has_saved_daemon_turn(existing_thread_id) {
                self.finish_daemon_turn_restore(existing_thread_id, &existing_thread)
                    .await;
            }
            let redact_resume_payloads =
                should_redact_thread_resume_payloads(app_server_client_name.as_deref());
            let include_turns = !params.exclude_turns;
            if paginated_resume && include_turns {
                self.send_deprecation_notice(
                    request_id.connection_id,
                    PAGINATED_FULL_HISTORY_DEPRECATION_SUMMARY,
                )
                .await;
            }
            let needs_history =
                !paginated_resume && (include_turns || params.initial_turns_page.is_some());
            if needs_history {
                let source_thread_id = source_thread.thread_id.to_string();
                let source_rollout_path = source_thread.rollout_path.clone();
                source_thread = self
                    .read_stored_thread_for_resume(
                        &source_thread_id,
                        source_rollout_path.as_ref(),
                        /*include_history*/ true,
                    )
                    .await?;
            }
            if paginated_resume && (include_turns || params.initial_turns_page.is_some()) {
                self.thread_store
                    .persist_thread(existing_thread_id, PersistContext::Standard)
                    .await
                    .map_err(thread_store_resume_read_error)?;
            }
            let history_items = if needs_history {
                source_thread
                    .history
                    .take()
                    .map(|history| history.items)
                    .ok_or_else(|| {
                        internal_error(format!(
                            "thread {existing_thread_id} did not include persisted history"
                        ))
                    })?
            } else {
                Vec::new()
            };

            let thread_state = {
                let pending = self.pending_thread_unloads.lock().await;
                if pending.contains_key(&existing_thread_id)
                    || matches!(existing_thread.agent_status().await, AgentStatus::Shutdown)
                {
                    return Err(thread_closing_for_resume(existing_thread_id));
                }
                self.thread_state_manager
                    .thread_state(existing_thread_id)
                    .await
            };
            self.ensure_listener_task_running(
                existing_thread_id,
                existing_thread.clone(),
                thread_state.clone(),
            )
            .await?;
            if !warm_only {
                Self::set_app_server_client_info(
                    existing_thread.as_ref(),
                    app_server_client_name,
                    app_server_client_version,
                )
                .await?;
            }

            let mut thread_summary = self.stored_thread_to_api_thread(
                source_thread,
                config_snapshot.model_provider_id.as_str(),
                /*include_turns*/ false,
            )?;
            thread_summary.session_id = existing_thread.startup_metadata().session_id.to_string();
            thread_summary.thread_source = config_snapshot.thread_source.clone().map(Into::into);
            apply_live_thread_settings(&mut thread_summary, &existing_thread, &config_snapshot);
            thread_summary.can_accept_direct_input = Some(can_accept_direct_input(
                existing_thread.multi_agent_version(),
                &config_snapshot.session_source,
            ));
            let instruction_sources = existing_thread.legacy_instruction_sources().await;

            let listener_command_tx = {
                let thread_state = thread_state.lock().await;
                thread_state.listener_command_tx()
            };
            let Some(listener_command_tx) = listener_command_tx else {
                return Err(thread_closing_for_resume(existing_thread_id));
            };

            let (emit_thread_goal_update, thread_goal_state_db) = self
                .thread_goal_processor
                .pending_resume_goal_state(existing_thread.as_ref())
                .await;
            let paginated_turns = if paginated_resume && include_turns {
                Some(self.paginated_thread_full_turns(existing_thread_id).await?)
            } else {
                None
            };
            let defer_images = paginated_resume
                && self
                    .defer_resume_images(params.initial_turns_page.as_ref())
                    .await;
            let paginated_initial_turns_page = if paginated_resume {
                match params.initial_turns_page.as_ref() {
                    Some(params) => Some(
                        self.paginated_resume_initial_turns_page(
                            existing_thread_id,
                            params,
                            ImageHydration::for_display(defer_images),
                        )
                        .await?,
                    ),
                    None => None,
                }
            } else {
                None
            };
            let cold_resume_token_usage_turn_id = cold_resume_history
                .map(|history| {
                    let turns = paginated_turns
                        .as_deref()
                        .filter(|turns| !turns.is_empty())
                        .unwrap_or_else(|| {
                            paginated_initial_turns_page
                                .as_ref()
                                .map_or(&[][..], |page| page.data.as_slice())
                        });
                    restored_token_usage_turn_id(history, turns)
                })
                .filter(|turn_id| !turn_id.is_empty())
                .filter(|_| !paginated_resume || thread_summary.forked_from_id.is_none());
            let displaced_turn_cursor = paginated_initial_turns_page
                .as_ref()
                .zip(params.initial_turns_page.as_ref())
                .filter(|(page, params)| {
                    let limit = thread_turns_page_size(params.limit);
                    params.sort_direction != Some(SortDirection::Asc)
                        && limit > 1
                        && page.data.len() >= limit
                })
                .map(|(page, params)| {
                    let store = Arc::clone(&self.thread_store);
                    let anchor = page.backwards_cursor.clone();
                    let page_size = thread_turns_page_size(params.limit) - 1;
                    async move {
                        let anchor = anchor.ok_or_else(|| {
                            internal_error("missing cursor for the saved resume page")
                        })?;
                        store
                            .list_turns(StoreListTurnsParams {
                                thread_id: existing_thread_id,
                                include_archived: true,
                                cursor: Some(anchor),
                                page_size,
                                sort_direction: StoreSortDirection::Desc,
                                items_view: StoredTurnItemsView::NotLoaded,
                            })
                            .await
                            .map_err(paginated_history_list_error)
                    }
                    .boxed()
                });
            let resume_cursor_store = paginated_resume.then(|| Arc::clone(&self.thread_store));

            let (completion_tx, completion_rx) = tokio::sync::oneshot::channel();
            let command = crate::thread_state::ThreadListenerCommand::SendThreadResumeResponse {
                request: Box::new(crate::thread_state::PendingThreadResumeRequest {
                    request_id: request_id.clone(),
                    history_items,
                    cold_resume_token_usage_turn_id,
                    config_snapshot,
                    instruction_sources,
                    thread_summary,
                    emit_thread_goal_update,
                    thread_goal_state_db,
                    include_turns,
                    initial_turns_page: params.initial_turns_page.clone(),
                    paginated_turns,
                    paginated_initial_turns_page,
                    displaced_turn_cursor,
                    defer_images,
                    resume_cursor_store,
                    redact_resume_payloads,
                }),
                completion_tx,
            };
            if listener_command_tx.send(command).is_err() {
                return Err(thread_closing_for_resume(existing_thread_id));
            }
            return Ok(RunningThreadResumeResult::Handled(completion_rx));
        }
        Ok(RunningThreadResumeResult::NotRunning(None))
    }

    #[tracing::instrument(level = "trace", skip_all)]
    async fn resume_thread_from_history(
        &self,
        history: &[ResponseItem],
    ) -> Result<InitialHistory, JSONRPCErrorError> {
        if history.is_empty() {
            return Err(invalid_request("history must not be empty"));
        }
        Ok(InitialHistory::Forked(
            history
                .iter()
                .cloned()
                .map(|item| RolloutItem::ResponseItem(item.into()))
                .collect(),
        ))
    }

    async fn load_resume_initial_history_from_stored_thread(
        &self,
        stored_thread: StoredThread,
        prepared_history: Option<ResumedHistory>,
    ) -> Result<(InitialHistory, StoredThread), JSONRPCErrorError> {
        if let Some(context) = prepared_history
            && context.conversation_id == stored_thread.thread_id
            && context.rollout_path == stored_thread.rollout_path
            && let Some(revision) = context.history_revision.as_ref()
            && self
                .thread_store
                .is_model_context_current(
                    StoreLoadThreadHistoryParams {
                        thread_id: stored_thread.thread_id,
                        include_archived: true,
                    },
                    revision.clone(),
                )
                .await
                .unwrap_or(false)
        {
            return Ok((InitialHistory::Resumed(context), stored_thread));
        }
        if matches!(stored_thread.history_mode, ThreadHistoryMode::Paginated) {
            let model_context = self
                .thread_store
                .load_latest_model_context(StoreLoadThreadHistoryParams {
                    thread_id: stored_thread.thread_id,
                    include_archived: true,
                })
                .await
                .map_err(thread_store_resume_read_error)?;
            let history = InitialHistory::Resumed(ResumedHistory {
                history_revision: model_context.revision,
                conversation_id: model_context.thread_id,
                history: Arc::new(model_context.items),
                rollout_path: stored_thread.rollout_path.clone(),
            });
            return Ok((history, stored_thread));
        }

        let thread_id = stored_thread.thread_id.to_string();
        let rollout_path = stored_thread.rollout_path.clone();
        let mut stored_thread = self
            .read_stored_thread_for_resume(
                &thread_id,
                rollout_path.as_ref(),
                /*include_history*/ true,
            )
            .await?;
        let history = self
            .stored_thread_to_initial_history(&mut stored_thread)
            .await?;
        Ok((history, stored_thread))
    }

    async fn read_stored_thread_for_resume(
        &self,
        thread_id: &str,
        path: Option<&PathBuf>,
        include_history: bool,
    ) -> Result<StoredThread, JSONRPCErrorError> {
        let result = if let Some(path) = path {
            self.thread_store
                .read_thread_by_rollout_path(StoreReadThreadByRolloutPathParams {
                    rollout_path: path.clone(),
                    include_archived: true,
                    include_history,
                })
                .await
        } else {
            let existing_thread_id = match ThreadId::from_string(thread_id) {
                Ok(id) => id,
                Err(err) => {
                    return Err(invalid_request(format!("invalid session id: {err}")));
                }
            };
            let params = StoreReadThreadParams {
                thread_id: existing_thread_id,
                include_archived: true,
                include_history,
            };
            self.thread_store.read_thread(params).await
        };

        let stored_thread = result.map_err(thread_store_resume_read_error)?;
        if let Some(requested_path) = path
            && matches!(stored_thread.history_mode, ThreadHistoryMode::Paginated)
        {
            let current_thread = self
                .thread_store
                .read_thread(StoreReadThreadParams {
                    thread_id: stored_thread.thread_id,
                    include_archived: true,
                    include_history: false,
                })
                .await
                .map_err(thread_store_resume_read_error)?;
            if let Some(current_path) = current_thread.rollout_path.as_ref()
                && !path_utils::paths_match_after_normalization(
                    codex_rollout::plain_rollout_path(requested_path).as_path(),
                    codex_rollout::plain_rollout_path(current_path).as_path(),
                )
            {
                return Err(invalid_request(format!(
                    "cannot resume paginated thread {} with stale path: requested {}, current {}; omit path and resume by thread id",
                    stored_thread.thread_id,
                    requested_path.display(),
                    current_path.display()
                )));
            }
        }
        if stored_thread.archived_at.is_some() {
            let thread_id = stored_thread.thread_id;
            return Err(invalid_request(format!(
                "session {thread_id} is archived. Run `codex unarchive {thread_id}` to unarchive it first."
            )));
        }

        Ok(stored_thread)
    }

    #[tracing::instrument(level = "trace", skip_all)]
    async fn stored_thread_to_initial_history(
        &self,
        stored_thread: &mut StoredThread,
    ) -> Result<InitialHistory, JSONRPCErrorError> {
        let thread_id = stored_thread.thread_id;
        let history = stored_thread.history.take().ok_or_else(|| {
            internal_error(format!(
                "thread {thread_id} did not include persisted history"
            ))
        })?;
        Ok(InitialHistory::Resumed(ResumedHistory {
            history_revision: history.revision,
            conversation_id: thread_id,
            history: Arc::new(history.items),
            rollout_path: stored_thread.rollout_path.clone(),
        }))
    }

    fn stored_thread_to_api_thread(
        &self,
        stored_thread: StoredThread,
        fallback_provider: &str,
        include_turns: bool,
    ) -> Result<Thread, JSONRPCErrorError> {
        let (mut thread, history) =
            thread_from_stored_thread(stored_thread, fallback_provider, &self.config.cwd)?;
        if include_turns && let Some(history) = history {
            populate_thread_turns_from_history(
                &mut thread,
                &history.items,
                /*active_turn*/ None,
            );
        }
        Ok(thread)
    }

    async fn read_stored_thread_for_new_fork(
        &self,
        thread_id: ThreadId,
        include_history: bool,
    ) -> Result<StoredThread, JSONRPCErrorError> {
        self.thread_store
            .read_thread(StoreReadThreadParams {
                thread_id,
                include_archived: true,
                include_history,
            })
            .await
            .map_err(thread_store_resume_read_error)
    }

    async fn load_thread_from_resume_source_or_send_internal(
        &self,
        loaded_thread: &CodexThread,
        config_snapshot: &ThreadConfigSnapshot,
        thread_history: &InitialHistory,
        rollout_path: &Path,
        resume_source_thread: Option<StoredThread>,
        include_turns: bool,
    ) -> std::result::Result<Thread, String> {
        let metadata = loaded_thread.startup_metadata();
        let thread_id = metadata.thread_id;
        let can_accept_direct_input = can_accept_direct_input(
            loaded_thread.multi_agent_version(),
            &config_snapshot.session_source,
        );
        let thread = match thread_history {
            InitialHistory::Resumed(resumed) => {
                let fallback_provider = config_snapshot.model_provider_id.as_str();
                if let Some(stored_thread) = resume_source_thread {
                    let stored_thread =
                        if let Some(rollout_path) = stored_thread.rollout_path.clone() {
                            self.thread_store
                                .read_thread_by_rollout_path(StoreReadThreadByRolloutPathParams {
                                    rollout_path,
                                    include_archived: true,
                                    include_history: false,
                                })
                                .await
                                .unwrap_or(StoredThread {
                                    history: None,
                                    ..stored_thread
                                })
                        } else {
                            self.thread_store
                                .read_thread(StoreReadThreadParams {
                                    thread_id: stored_thread.thread_id,
                                    include_archived: true,
                                    include_history: false,
                                })
                                .await
                                .unwrap_or(StoredThread {
                                    history: None,
                                    ..stored_thread
                                })
                        };
                    thread_from_stored_thread(stored_thread, fallback_provider, &self.config.cwd)
                        .map(|(thread, _)| thread)
                        .map_err(|error| error.message)
                } else {
                    match self
                        .thread_store
                        .read_thread(StoreReadThreadParams {
                            thread_id: resumed.conversation_id,
                            include_archived: true,
                            include_history: false,
                        })
                        .await
                    {
                        Ok(stored_thread) => thread_from_stored_thread(
                            stored_thread,
                            fallback_provider,
                            &self.config.cwd,
                        )
                        .map(|(thread, _)| thread)
                        .map_err(|error| error.message),
                        Err(read_err) => {
                            Err(format!("failed to read thread from store: {read_err}"))
                        }
                    }
                }
            }
            InitialHistory::Forked(items) => {
                let mut thread = build_thread_from_loaded_snapshot(loaded_thread, config_snapshot)
                    .map_err(|error| error.message)?;
                thread.preview = preview_from_rollout_items(items);
                Ok(thread)
            }
            InitialHistory::New | InitialHistory::Cleared => Err(format!(
                "failed to build resume response for thread {thread_id}: initial history missing"
            )),
        };
        let mut thread = thread?;
        apply_live_thread_settings(&mut thread, loaded_thread, config_snapshot);
        thread.can_accept_direct_input = Some(can_accept_direct_input);
        thread.id = thread_id.to_string();
        thread.session_id = metadata.session_id.to_string();
        thread.path = Some(rollout_path.to_path_buf());
        if include_turns {
            let history_items = thread_history.get_rollout_items();
            populate_thread_turns_from_history(
                &mut thread,
                history_items,
                /*active_turn*/ None,
            );
        }
        self.attach_thread_name(thread_id, &mut thread).await;
        Ok(thread)
    }

    async fn attach_thread_name(&self, thread_id: ThreadId, thread: &mut Thread) {
        if let Ok(stored_thread) = self
            .thread_store
            .read_thread(StoreReadThreadParams {
                thread_id,
                include_archived: true,
                include_history: false,
            })
            .await
            && let Some(title) = display_thread_title(
                stored_thread.history_mode.into(),
                &thread.preview,
                stored_thread.name.as_deref(),
            )
        {
            thread.name = Some(title.to_owned());
        }
    }

    async fn thread_fork_inner(
        &self,
        request_id: ConnectionRequestId,
        params: ThreadForkParams,
        app_server_client_name: Option<String>,
        app_server_client_version: Option<String>,
        client_mcp_extensions: ClientMcpExtensions,
        fork_config: ForkConfig,
    ) -> Result<(), JSONRPCErrorError> {
        let directory_expected = match &fork_config {
            ForkConfig::Directory(config) => {
                Some(directory_continuation::Expected::capture(config))
            }
            _ => None,
        };
        let parent_settings = matches!(fork_config, ForkConfig::Parent(_));
        if params.experimental_disable_prediction_mcp && !params.experimental_prediction_mode {
            return Err(invalid_request(
                "`experimentalDisablePredictionMcp` requires `experimentalPredictionMode: true`",
            ));
        }
        let has_config_overrides = params.use_search_mcp.is_some()
            || params.model.is_some()
            || params.model_provider.is_some()
            || params.service_tier.is_some()
            || params.cwd.is_some()
            || params.runtime_workspace_roots.is_some()
            || params.approval_policy.is_some()
            || params.approvals_reviewer.is_some()
            || params.sandbox.is_some()
            || params.permissions.is_some()
            || params.base_instructions.is_some()
            || params.developer_instructions.is_some()
            || params
                .config
                .as_ref()
                .is_some_and(|config| config.keys().any(|key| key != "thread_unload_delay_secs"));
        if params.experimental_prediction_mode && has_config_overrides {
            return Err(invalid_request(
                "`experimentalPredictionMode` cannot be combined with configuration overrides",
            ));
        }
        if params.experimental_prediction_mode && !params.ephemeral {
            return Err(invalid_request(
                "`experimentalPredictionMode` requires `ephemeral: true`",
            ));
        }
        let ThreadForkParams {
            use_search_mcp,
            thread_id,
            experimental_prediction_mode,
            experimental_disable_prediction_mcp,
            last_turn_id,
            before_turn_id,
            path,
            model,
            model_provider,
            service_tier,
            cwd,
            runtime_workspace_roots,
            approval_policy,
            approvals_reviewer,
            sandbox,
            permissions,
            config: cli_overrides,
            base_instructions,
            developer_instructions,
            ephemeral,
            attach_to_source,
            thread_source,
            exclude_turns,
            defer_goal_continuation,
        } = params;
        let include_turns = !exclude_turns;
        if attach_to_source {
            if ephemeral || defer_goal_continuation {
                return Err(invalid_request(
                    "attachToSource cannot be combined with ephemeral or deferGoalContinuation",
                ));
            }
            if self.state_db.is_none() || !self.thread_store.as_any().is::<LocalThreadStore>() {
                return Err(unsupported_thread_store_operation("attached threads"));
            }
        }
        if sandbox.is_some() && permissions.is_some() {
            return Err(invalid_request(
                "`permissions` cannot be combined with `sandbox`",
            ));
        }
        if experimental_prediction_mode
            && (path.is_some() || last_turn_id.is_some() || before_turn_id.is_some())
        {
            return Err(invalid_request(
                "`experimentalPredictionMode` requires a thread id without a path or turn cutoff",
            ));
        }
        let source_thread = self
            .read_stored_thread_for_resume(
                &thread_id,
                path.as_ref(),
                /*include_history*/ false,
            )
            .await?;
        if parent_settings {
            thread_resume_account::check(
                &self.config.features,
                app_server_client_name.as_deref(),
                &self.auth_manager,
                &source_thread,
            )?;
        }
        let loaded_parent = self
            .thread_manager
            .get_thread(source_thread.thread_id)
            .await
            .ok();
        let inherited_fork = if experimental_prediction_mode {
            // Keep inherited state and its preparation off the fork handler's stack.
            let (mut options, settings) = Box::pin(async {
                self.thread_manager
                    .fork_options_from_parent(source_thread.thread_id)
                    .await
                    .map(|(options, settings)| (Box::new(options), Box::new(settings)))
            })
            .await
            .map_err(|err| match err.details() {
                CodexErrorDetails::ThreadNotFound(_) => {
                    invalid_request("`experimentalPredictionMode` requires a loaded parent")
                }
                _ => internal_error(format!("failed to inherit parent state: {err}")),
            })?;
            options.config.ephemeral = ephemeral;
            // Runtime retention does not change the inherited prompt or cache key.
            if let Some(value) = cli_overrides
                .as_ref()
                .and_then(|config| config.get("thread_unload_delay_secs"))
            {
                let seconds = value.as_u64().ok_or_else(|| {
                    invalid_request("`thread_unload_delay_secs` must be a non-negative integer")
                })?;
                let delay = Duration::from_secs(seconds);
                if std::time::Instant::now().checked_add(delay).is_none() {
                    return Err(invalid_request("`thread_unload_delay_secs` is too large"));
                }
                options.config.thread_unload_delay = delay;
            }
            options
                .thread_extension_init
                .insert(codex_core::compact::AutoCompactionDisabled);
            if experimental_disable_prediction_mcp
                && let Some(parent) = loaded_parent.as_ref()
                && parent
                    .conversation_history_snapshot()
                    .await
                    .items()
                    .any(|item| matches!(item, ResponseItem::AdditionalTools { .. }))
                && let Some(model) = options.config.model.as_deref()
                && parent
                    .model_info(model, &options.config.to_models_manager_config())
                    .await
                    .use_responses_lite
            {
                options
                    .thread_extension_init
                    .insert(codex_core::McpServersDisabled);
            }
            options
                .config
                .features
                .enable(Feature::ReasoningEffortOverride)
                .map_err(|err| invalid_request(err.to_string()))?;
            Some((options, settings))
        } else {
            None
        };
        let paginated_source = matches!(source_thread.history_mode, ThreadHistoryMode::Paginated);
        if attach_to_source && !paginated_source {
            return Err(invalid_request(
                "attachToSource requires a paginated parent",
            ));
        }
        if last_turn_id.is_some() && before_turn_id.is_some() {
            return Err(invalid_request(
                "`beforeTurnId` cannot be combined with `lastTurnId`",
            ));
        }
        if ephemeral && defer_goal_continuation {
            return Err(invalid_request(
                "`deferGoalContinuation` cannot be combined with `ephemeral`",
            ));
        }
        if paginated_source && ephemeral && include_turns {
            return Err(invalid_request(
                "ephemeral paginated thread/fork requires `excludeTurns: true`",
            ));
        }
        if paginated_source && include_turns {
            self.send_deprecation_notice(
                request_id.connection_id,
                PAGINATED_FULL_HISTORY_DEPRECATION_SUMMARY,
            )
            .await;
        }
        let source_thread_id = source_thread.thread_id;
        let source_thread_name = source_thread
            .name
            .as_deref()
            .and_then(codex_core::util::normalize_thread_name);
        let mut prepared_fork = if paginated_source {
            let boundary = match (last_turn_id.as_deref(), before_turn_id.as_deref()) {
                (Some(turn_id), None) => {
                    codex_thread_store::ForkBoundary::ThroughTurn(turn_id.to_string())
                }
                (None, Some(turn_id)) => {
                    codex_thread_store::ForkBoundary::BeforeTurn(turn_id.to_string())
                }
                (None, None) => codex_thread_store::ForkBoundary::Latest,
                (Some(_), Some(_)) => unreachable!("fork boundaries are mutually exclusive"),
            };
            Some(
                self.thread_store
                    .prepare_fork(codex_thread_store::PrepareForkParams {
                        thread_id: source_thread_id,
                        boundary,
                    })
                    .await
                    .map_err(|err| match err {
                        ThreadStoreError::InvalidRequest { message } => invalid_request(message),
                        ThreadStoreError::ThreadNotFound { thread_id } => {
                            invalid_request(format!("no rollout found for thread id {thread_id}"))
                        }
                        ThreadStoreError::Unsupported { .. } => {
                            method_not_found("paginated_threads is not supported yet")
                        }
                        err => internal_error(format!("failed to prepare paginated fork: {err}")),
                    })?,
            )
        } else {
            None
        };
        let source_history_items = if let Some(prepared_fork) = prepared_fork.as_ref() {
            Arc::clone(&prepared_fork.model_context)
        } else {
            let mut source_thread = self
                .read_stored_thread_for_resume(
                    &thread_id,
                    path.as_ref(),
                    /*include_history*/ true,
                )
                .await?;
            Arc::new(
                source_thread
                    .history
                    .take()
                    .map(|history| history.items)
                    .ok_or_else(|| {
                        internal_error(format!(
                            "thread {source_thread_id} did not include persisted history"
                        ))
                    })?,
            )
        };
        let history_cwd = Some(source_thread.cwd.clone());

        // Persist Windows sandbox mode.
        let mut cli_overrides = cli_overrides.unwrap_or_default();
        if cfg!(windows) && !experimental_prediction_mode {
            let mode = self.config.permissions.windows_sandbox_mode.or_else(|| {
                match WindowsSandboxLevel::from_config(&self.config) {
                    WindowsSandboxLevel::Elevated => Some(WindowsSandboxModeToml::Elevated),
                    WindowsSandboxLevel::RestrictedToken => {
                        Some(WindowsSandboxModeToml::Unelevated)
                    }
                    WindowsSandboxLevel::Disabled => None,
                }
            });
            if let Some(mode) = mode {
                cli_overrides.insert("windows.sandbox".to_string(), serde_json::json!(mode));
            }
        }
        let request_overrides = if cli_overrides.is_empty() {
            None
        } else {
            Some(cli_overrides)
        };
        let runtime_workspace_roots = runtime_workspace_roots
            .map(native_runtime_workspace_roots)
            .transpose()?;
        let mut typesafe_overrides = self.build_thread_config_overrides(
            model,
            model_provider,
            service_tier,
            cwd,
            runtime_workspace_roots,
            approval_policy,
            approvals_reviewer,
            sandbox,
            permissions,
            base_instructions,
            developer_instructions,
            /*personality*/ None,
        );
        typesafe_overrides.use_search_mcp = use_search_mcp;
        typesafe_overrides.ephemeral = ephemeral.then_some(true);
        let restore_approval_policy = typesafe_overrides.approval_policy.is_none();
        let restore_approvals_reviewer = typesafe_overrides.approvals_reviewer.is_none()
            && !request_overrides
                .as_ref()
                .is_some_and(|overrides| overrides.contains_key("approvals_reviewer"));
        let restore_permission_profile =
            !has_permission_override(request_overrides.as_ref(), &typesafe_overrides);
        let needs_latest_settings =
            restore_approval_policy || restore_approvals_reviewer || restore_permission_profile;
        let (live_settings, environments) = match loaded_parent.as_ref() {
            Some(parent) if parent_settings => {
                let (settings, environments) = parent.fork_parent_settings().await;
                (Some(settings), Some(environments))
            }
            Some(parent) if paginated_source && needs_latest_settings => {
                (Some(parent.thread_settings_snapshot().await), None)
            }
            _ => (None, None),
        };
        let latest_settings_history = if paginated_source
            && needs_latest_settings
            && loaded_parent.is_none()
            && (last_turn_id.is_some() || before_turn_id.is_some())
        {
            Some(Arc::new(
                self.thread_store
                    .load_latest_fork_settings(source_thread_id)
                    .await
                    .map_err(thread_store_resume_read_error)?,
            ))
        } else {
            None
        };
        // The fork cutoff can remove the only TurnContext that records the selected version.
        // Recover it from the untrimmed source or live parent, independently of permission overrides.
        let parent_history = InitialHistory::Resumed(ResumedHistory {
            history_revision: None,
            conversation_id: source_thread_id,
            history: Arc::clone(
                latest_settings_history
                    .as_ref()
                    .unwrap_or(&source_history_items),
            ),
            rollout_path: source_thread.rollout_path.clone(),
        });
        let source_multi_agent_version = parent_history.get_multi_agent_version().or_else(|| {
            loaded_parent
                .as_ref()
                .and_then(|parent| parent.multi_agent_version())
        });
        let persisted_settings = live_settings
            .as_ref()
            .map(PersistedResumeSettings::from)
            .or_else(|| {
                PersistedResumeSettings::from_history(
                    parent_history.get_rollout_items(),
                    source_thread_id,
                )
            });
        if let Some(persisted_settings) = persisted_settings {
            if restore_approval_policy {
                typesafe_overrides.approval_policy = Some(persisted_settings.approval_policy);
            }
            if restore_approvals_reviewer {
                typesafe_overrides.approvals_reviewer = persisted_settings.approvals_reviewer;
            }
            apply_persisted_permission_profile(
                &persisted_settings,
                request_overrides.as_ref(),
                &mut typesafe_overrides,
            );
        }
        let (inherited_options, inherited_settings) = inherited_fork.unzip();
        let options = if let ForkConfig::Directory(config) = fork_config {
            StartThreadOptions {
                client_mcp_extensions,
                ..StartThreadOptions::new(*config)
            }
        } else if let ForkConfig::Parent(effort) = fork_config {
            Box::pin(self.parent_fork_options(
                &source_thread,
                &parent_history,
                live_settings.as_ref(),
                environments,
                effort,
                typesafe_overrides,
                client_mcp_extensions,
            ))
            .await?
        } else if let Some(options) = inherited_options {
            *options
        } else {
            // Derive a Config using the same logic as new conversation, honoring overrides if provided.
            let config = self
                .config_manager
                .load_for_cwd(request_overrides, typesafe_overrides, history_cwd)
                .await
                .map_err(|err| config_load_error(&err))?;
            StartThreadOptions {
                client_mcp_extensions,
                ..StartThreadOptions::new(config)
            }
        };
        drop(parent_history);
        let goals_enabled = options.config.features.enabled(Feature::Goals);

        let fallback_model_provider = options.config.model_provider_id.clone();
        let parent_trace = self.request_trace_context(&request_id).await;
        let thread_source = thread_source.map(Into::into);

        let mut history_items = if prepared_fork.is_some() {
            source_history_items
        } else {
            let source_history_items = Arc::unwrap_or_clone(source_history_items);
            let history_items = match (last_turn_id.as_deref(), before_turn_id.as_deref()) {
                (Some(last_turn_id), None) => {
                    truncate_rollout_after_turn_id(source_history_items, last_turn_id)
                        .map_err(|err| core_thread_write_error("truncate thread for fork", err))?
                }
                (None, Some(before_turn_id)) => {
                    truncate_rollout_before_turn_id(source_history_items, before_turn_id)
                        .map_err(|err| core_thread_write_error("truncate thread for fork", err))?
                }
                (None, None) => source_history_items,
                (Some(_), Some(_)) => unreachable!("fork boundaries are mutually exclusive"),
            };
            Arc::new(history_items)
        };
        if let Some(multi_agent_version) = source_multi_agent_version
            && (last_turn_id.is_some() || before_turn_id.is_some())
        {
            // Update only the fork's in-memory metadata; the source rollout stays unchanged.
            for item in Arc::make_mut(&mut history_items) {
                if let RolloutItem::SessionMeta(meta) = item
                    && meta.meta.id == source_thread_id
                {
                    meta.meta.multi_agent_version = Some(multi_agent_version);
                }
            }
            if let Some(prepared_fork) = prepared_fork.as_mut() {
                prepared_fork.model_context = Arc::clone(&history_items);
            }
        }

        let inherited_preview = if paginated_source
            && last_turn_id.is_none()
            && before_turn_id.is_none()
            && !source_thread.preview.is_empty()
        {
            source_thread.preview.clone()
        } else if let Some(preview) = prepared_fork
            .as_mut()
            .and_then(|fork| fork.preview_before_compaction.take())
        {
            preview
        } else if paginated_source || ephemeral {
            preview_from_rollout_items(&history_items)
        } else {
            String::new()
        };
        let ephemeral_turns = if ephemeral && include_turns {
            build_legacy_api_turns_from_rollout_items(&history_items)
        } else {
            Vec::new()
        };
        let ephemeral_token_usage_turn_id = (ephemeral && include_turns)
            .then(|| restored_token_usage_turn_id(&history_items, ephemeral_turns.as_slice()));
        let token_usage_history_items = paginated_source.then(|| Arc::clone(&history_items));
        let inherited_project_id = source_thread.project_id.clone();
        let reserved_thread_id = if options.config.ephemeral {
            None
        } else {
            stage_pending_thread_metadata(
                self.thread_manager.as_ref(),
                self.thread_store.as_ref(),
                StoreThreadMetadataPatch {
                    preview: (!inherited_preview.is_empty()).then(|| inherited_preview.clone()),
                    project_id: inherited_project_id.clone().map(Some),
                    daybreak_enabled: source_thread.daybreak_enabled,
                    ..Default::default()
                },
                "thread/fork",
            )
            .await?
        };

        let fork_options = StartThreadOptions {
            attached_thread: attach_to_source,
            thread_source,
            parent_trace,
            reserved_thread_id,
            ..options
        };
        let new_thread = if let Some(prepared_fork) = prepared_fork {
            self.thread_manager
                .fork_prepared_thread(
                    fork_options,
                    prepared_fork,
                    codex_thread_store::InheritedHistoryVisibility::Full,
                )
                .await
        } else {
            self.thread_manager
                .fork_thread_from_history(
                    ForkSnapshot::Interrupted,
                    fork_options,
                    InitialHistory::Resumed(ResumedHistory {
                        history_revision: None,
                        conversation_id: source_thread_id,
                        history: history_items,
                        rollout_path: source_thread.rollout_path.clone(),
                    }),
                )
                .await
        };
        let NewThread {
            thread_id,
            thread: forked_thread,
            session_configured,
            ..
        } = match new_thread {
            Ok(new_thread) => new_thread,
            Err(err) => {
                remove_pending_thread_metadata(self.thread_store.as_ref(), reserved_thread_id)
                    .await;
                return Err(match err.details() {
                    CodexErrorDetails::Io(_) | CodexErrorDetails::Json(_) => {
                        invalid_request(format!("failed to load thread {source_thread_id}: {err}"))
                    }
                    CodexErrorDetails::InvalidRequest(message) => invalid_request(message.clone()),
                    _ => internal_error(format!("error forking thread: {err}")),
                });
            }
        };

        if let Some(settings) = inherited_settings {
            // Construct the restore future off the fork handler's stack
            Box::pin(async { Box::pin(forked_thread.restore_thread_settings(*settings)).await })
                .await
                .map_err(|err| invalid_request(err.to_string()))?;
        }

        Self::set_app_server_client_info(
            forked_thread.as_ref(),
            app_server_client_name,
            app_server_client_version,
        )
        .await?;
        if session_configured.rollout_path.is_some()
            && let Some(name) = source_thread_name.clone()
        {
            self.thread_manager
                .update_thread_metadata(
                    thread_id,
                    StoreThreadMetadataPatch {
                        name: Some(Some(name)),
                        ..Default::default()
                    },
                    /*include_archived*/ true,
                )
                .await
                .map_err(|err| core_thread_write_error("inherit source thread name", err))?;
        }
        let inherited_goal = if defer_goal_continuation
            && session_configured.rollout_path.is_some()
            && goals_enabled
        {
            if let Some(state_db) = forked_thread.state_db().or_else(|| self.state_db.clone()) {
                self.thread_goal_processor
                    .flush_goal_progress_for_fork(source_thread_id)
                    .await
                    .map_err(|err| {
                        internal_error(format!("failed to flush source thread goal: {err}"))
                    })?;
                inherit_thread_goal_snapshot(&state_db, source_thread_id, thread_id)
                    .await
                    .map_err(|err| {
                        internal_error(format!("failed to inherit source thread goal: {err}"))
                    })?
            } else {
                false
            }
        } else {
            false
        };
        if inherited_goal {
            self.thread_goal_processor
                .restore_inherited_goal_runtime(thread_id)
                .await;
        }

        let instruction_sources = forked_thread.legacy_instruction_sources().await;

        // Auto-attach a conversation listener when forking a thread.
        log_listener_attach_result(
            self.ensure_conversation_listener(
                thread_id,
                request_id.connection_id,
                /*raw_events_enabled*/ false,
            )
            .await,
            thread_id,
            request_id.connection_id,
            "thread",
        );

        let config_snapshot = forked_thread.config_snapshot().await;
        if let Some(expected) = directory_expected {
            expected.verify(&config_snapshot)?;
        }

        // Persistent forks materialize their own rollout immediately. Ephemeral forks stay
        // pathless, so their visible history is projected before the source history is consumed.
        let (mut thread, mut token_usage_turn_id) = if session_configured.rollout_path.is_some() {
            let stored_thread = self
                .read_stored_thread_for_new_fork(thread_id, include_turns && !paginated_source)
                .await?;
            let (mut thread, history) = thread_from_stored_thread(
                stored_thread,
                fallback_model_provider.as_str(),
                &self.config.cwd,
            )?;
            if include_turns && let Some(history) = history.as_ref() {
                populate_thread_turns_from_history(
                    &mut thread,
                    &history.items,
                    /*active_turn*/ None,
                );
            }
            let token_usage_turn_id = include_turns.then(|| {
                restored_token_usage_turn_id(
                    history
                        .as_ref()
                        .map(|history| history.items.as_slice())
                        .or_else(|| token_usage_history_items.as_deref().map(Vec::as_slice))
                        .unwrap_or(&[]),
                    thread.turns.as_slice(),
                )
            });
            (thread, token_usage_turn_id)
        } else {
            let mut thread = build_thread_from_loaded_snapshot(&forked_thread, &config_snapshot)?;
            thread.preview = inherited_preview;
            thread.forked_from_id = Some(source_thread_id.to_string());
            thread.turns = ephemeral_turns;
            (thread, ephemeral_token_usage_turn_id)
        };
        if paginated_source && include_turns {
            thread.turns = self.paginated_thread_full_turns(thread_id).await?;
            token_usage_turn_id = Some(restored_token_usage_turn_id(
                token_usage_history_items
                    .as_deref()
                    .map_or(&[], Vec::as_slice),
                thread.turns.as_slice(),
            ));
        }
        let token_usage_turn_id =
            token_usage_turn_id.filter(|id| thread.turns.iter().any(|turn| turn.id == *id));
        if let Some(name) = source_thread_name {
            set_thread_name_from_title(&mut thread, name);
        }
        thread.can_accept_direct_input = Some(can_accept_direct_input(
            forked_thread.multi_agent_version(),
            &config_snapshot.session_source,
        ));
        thread.session_id = session_configured.session_id.to_string();
        thread.thread_source = config_snapshot.thread_source.clone().map(Into::into);
        apply_live_thread_settings(&mut thread, &forked_thread, &config_snapshot);
        if thread.path.is_none() {
            thread.project_id = inherited_project_id.clone();
        }

        self.thread_watch_manager
            .upsert_thread_silently(&thread.id)
            .await;

        thread.status = resolve_thread_status(
            self.thread_watch_manager
                .loaded_status_for_thread(&thread.id)
                .await,
            /*has_in_progress_turn*/ false,
        );
        let sandbox = config_snapshot.sandbox_policy().into();
        let active_permission_profile =
            thread_response_active_permission_profile(config_snapshot.active_permission_profile);
        let thread_originator = config_snapshot.originator.clone();
        let turns = std::mem::take(&mut thread.turns);
        let response = ThreadForkResponse {
            thread: Thread {
                turns,
                ..thread.clone()
            },
            disabled_plugin_ids: config_snapshot.disabled_plugin_ids,
            model: config_snapshot.model.clone(),
            model_provider: session_configured.model_provider_id,
            service_tier: config_snapshot.service_tier.clone(),
            cwd: thread_cwd_for_api(&session_configured.cwd)?,
            runtime_workspace_roots: LegacyAppPathString::from_abs_paths(
                &config_snapshot.workspace_roots,
            ),
            instruction_sources,
            approval_policy: session_configured.approval_policy.into(),
            approvals_reviewer: session_configured.approvals_reviewer.into(),
            sandbox,
            active_permission_profile,
            reasoning_effort: config_snapshot.reasoning_effort.clone(),
            multi_agent_mode: MultiAgentMode::ExplicitRequestOnly,
        };

        let notif = thread_started_notification(thread);
        let connection_id = request_id.connection_id;
        let response = if parent_settings {
            ClientResponsePayload::ThreadForkWithParentSettings(response)
        } else {
            ClientResponsePayload::ThreadFork(response)
        };
        self.outgoing
            .send_response_with_thread_originator(request_id, response, thread_originator)
            .await;
        // `excludeTurns` is the cheap fork path, so skip restored usage replay
        // instead of rebuilding history only to attribute a historical update.
        if let Some(token_usage_turn_id) = token_usage_turn_id {
            // Mirror the resume contract for forks: the new thread is usable as soon
            // as the response arrives, so restored usage must follow immediately.
            send_thread_token_usage_update_to_connection(
                &self.outgoing,
                connection_id,
                thread_id,
                forked_thread.as_ref(),
                token_usage_turn_id,
            )
            .await;
        }

        if !attach_to_source {
            self.outgoing
                .send_server_notification(ServerNotification::ThreadStarted(notif))
                .await;
        }
        if inherited_goal {
            self.thread_goal_processor
                .emit_thread_goal_snapshot(thread_id)
                .await;
        }
        Ok(())
    }

    async fn get_thread_summary_response_inner(
        &self,
        params: GetConversationSummaryParams,
    ) -> Result<GetConversationSummaryResponse, JSONRPCErrorError> {
        let fallback_provider = self.config.model_provider_id.as_str();
        let read_result = match params {
            GetConversationSummaryParams::ThreadId { conversation_id } => self
                .thread_store
                .read_thread(StoreReadThreadParams {
                    thread_id: conversation_id,
                    include_archived: true,
                    include_history: false,
                })
                .await
                .map_err(|err| conversation_summary_thread_id_read_error(conversation_id, err)),
            GetConversationSummaryParams::RolloutPath { rollout_path } => {
                let Some(local_thread_store) = self
                    .thread_store
                    .as_any()
                    .downcast_ref::<LocalThreadStore>()
                else {
                    return Err(invalid_request(
                        "rollout path queries are only supported with the local thread store",
                    ));
                };

                local_thread_store
                    .read_thread_by_rollout_path(
                        rollout_path.clone(),
                        /*include_archived*/ true,
                        /*include_history*/ false,
                    )
                    .await
                    .map_err(|err| conversation_summary_rollout_path_read_error(&rollout_path, err))
            }
        };

        let stored_thread = read_result?;
        let summary = summary_from_stored_thread(stored_thread, fallback_provider);
        Ok(GetConversationSummaryResponse { summary })
    }

    /// Local discovery matches each recorded creator ID to the current login. Threads with
    /// no creator IDs or predating enforcement are shared; API-key logins see all local history.
    pub(super) fn local_history_account(
        &self,
        current_account_only: bool,
    ) -> Option<LocalHistoryAccount> {
        if !current_account_only || !self.thread_store.as_any().is::<LocalThreadStore>() {
            return None;
        }
        let auth = self.auth_manager.auth_cached();
        if auth.as_ref().is_some_and(CodexAuth::is_api_key_auth) {
            return None;
        }
        Some(LocalHistoryAccount {
            user_id: auth.as_ref().and_then(CodexAuth::get_chatgpt_user_id),
            account_id: auth.as_ref().and_then(CodexAuth::get_account_id),
        })
    }

    async fn list_threads_common<T>(
        &self,
        requested_page_size: usize,
        cursor: Option<String>,
        sort_key: StoreThreadSortKey,
        sort_direction: SortDirection,
        filters: &ThreadListFilters,
        project: impl Fn(StoredThread) -> Option<T>,
    ) -> Result<(Vec<T>, Option<String>), JSONRPCErrorError> {
        let ThreadListFilters {
            resolve_names,
            git_branch,
            update_window,
            creation_window,
            account,
            model_providers,
            source_kinds,
            archived,
            section_id,
            project_id,
            cwd_filters,
            search_term,
            use_state_db_only,
            relation_filter,
            included_thread_ids,
            excluded_thread_ids,
        } = filters;
        let mut cursor_obj = cursor;
        let mut seen_cursors: HashSet<String> = cursor_obj.iter().cloned().collect();
        let mut remaining = requested_page_size;
        let mut items = Vec::with_capacity(requested_page_size);
        let mut next_cursor: Option<String> = None;

        let parent_scoped = relation_filter
            .as_ref()
            .is_some_and(StoreThreadRelationFilter::is_parent_scoped);
        let requested_providers = model_providers.as_deref().unwrap_or_default();
        let model_provider_filter = match model_providers.as_ref() {
            Some(providers) => {
                if providers.is_empty() {
                    None
                } else {
                    Some(provider_filter_with_legacy_rows(
                        providers.clone(),
                        &self.config.model_provider_id,
                    ))
                }
            }
            None if parent_scoped => None,
            None => Some(vec![self.config.model_provider_id.clone()]),
        };
        let (allowed_sources_vec, source_kind_filter) = if parent_scoped && source_kinds.is_none() {
            (Vec::new(), None)
        } else {
            compute_source_filters(source_kinds.clone())
        };
        let allowed_sources = allowed_sources_vec.as_slice();
        let store_sort_direction = match sort_direction {
            SortDirection::Asc => StoreSortDirection::Asc,
            SortDirection::Desc => StoreSortDirection::Desc,
        };

        let local_store = self
            .thread_store
            .as_any()
            .downcast_ref::<LocalThreadStore>();
        let store_limit = if local_store.is_some() && *use_state_db_only {
            ThreadSavedIdsResponse::MAX_LIST_LIMIT as usize
        } else {
            THREAD_LIST_MAX_LIMIT
        };
        while remaining > 0 {
            let page_size = remaining.min(store_limit);
            let params = StoreListThreadsParams {
                git_branch: git_branch.clone(),
                update_window: *update_window,
                creation_window: *creation_window,
                page_size,
                included_thread_ids: included_thread_ids.clone(),
                cursor: cursor_obj.clone(),
                sort_key,
                sort_direction: store_sort_direction,
                allowed_sources: allowed_sources.to_vec(),
                model_providers: model_provider_filter.clone(),
                cwd_filters: cwd_filters.clone(),
                archived: *archived,
                section: section_id.clone(),
                project_id: project_id.clone(),
                search_term: search_term.clone(),
                use_state_db_only: *use_state_db_only,
                relation_filter: relation_filter.clone(),
            };
            let (page, unavailable) = if let Some(store) = local_store {
                store
                    .list_threads_for_catalog(params, *resolve_names || !use_state_db_only)
                    .await
            } else {
                self.thread_store
                    .list_threads(params)
                    .await
                    .map(|page| (page, None))
            }
            .map_err(thread_store_list_error)?;

            let mut filtered: Vec<_> = page
                .items
                .into_iter()
                .filter(|it| {
                    let provider = if it.model_provider.is_empty() {
                        &self.config.model_provider_id
                    } else {
                        &it.model_provider
                    };
                    !excluded_thread_ids.contains(&it.thread_id)
                        && source_kind_filter
                            .as_ref()
                            .is_none_or(|filter| source_kind_matches(&it.source, filter))
                        && (requested_providers.is_empty()
                            || requested_providers.contains(provider))
                        && git_branch.as_deref().is_none_or(|branch| {
                            it.git_info.as_ref().and_then(|git| git.branch.as_deref())
                                == Some(branch)
                        })
                        && cwd_filters.as_ref().is_none_or(|expected_cwds| {
                            codex_rollout::matches_cwd_filters(&it.cwd, expected_cwds)
                        })
                })
                .collect();
            if let Some(account) = account {
                filtered = account
                    .filter_threads(&self.config.codex_home, filtered)
                    .await;
            }
            // The cursor advances by catalog rows, including children excluded from an ID page.
            let consumed = remaining.min(filtered.len());
            for thread in filtered.into_iter().take(consumed) {
                let id = thread.thread_id;
                if let Some(item) = project(thread) {
                    if let Some((message, ids)) = &unavailable
                        && ids.contains(&id)
                    {
                        return Err(internal_error(message.clone()));
                    }
                    items.push(item);
                }
            }
            remaining -= consumed;

            next_cursor = page.next_cursor;
            let Some(cursor_val) = next_cursor.clone() else {
                break;
            };
            // Check full pages too: returning a repeated cursor would loop on the next request.
            if !seen_cursors.insert(cursor_val.clone()) {
                return Err(internal_error("thread listing returned a repeated cursor"));
            }
            if remaining == 0 {
                break;
            }
            cursor_obj = Some(cursor_val);
        }

        Ok((items, next_cursor))
    }
}

fn provider_filter_with_legacy_rows(mut ids: Vec<String>, default_provider: &str) -> Vec<String> {
    // Empty stored provider IDs are displayed as the configured default.
    if ids.iter().any(|id| id == default_provider) && !ids.iter().any(String::is_empty) {
        ids.push(String::new());
    }
    ids
}

fn saved_root_id(thread: StoredThread) -> Option<ThreadId> {
    thread.is_saved_root().then_some(thread.thread_id)
}

fn saved_ids_page(
    ids: impl IntoIterator<Item = ThreadId>,
    next_cursor: Option<String>,
    model_provider_filter_applied: bool,
    role_filter_applied: bool,
) -> ThreadSavedIdsResponse {
    let ids = ids.into_iter().map(|id| id.to_string()).collect();
    ThreadSavedIdsResponse {
        role_filter_applied,
        ids,
        next_cursor,
        model_provider_filter_applied,
    }
}

fn parse_thread_list_parents(
    filter: ThreadListParentFilter,
    field: &str,
    kind: &str,
) -> Result<Vec<ThreadId>, JSONRPCErrorError> {
    let parents = match filter {
        ThreadListParentFilter::One(id) => vec![id],
        ThreadListParentFilter::Many(ids) => ids,
    };
    if parents.len() > THREAD_LIST_MAX_FILTER_IDS {
        return Err(invalid_params(format!(
            "{field} accepts at most {THREAD_LIST_MAX_FILTER_IDS} entries"
        )));
    }
    parents
        .into_iter()
        .map(ThreadId::try_from)
        .collect::<Result<_, _>>()
        .map_err(|err| invalid_request(format!("invalid {kind} thread id: {err}")))
}

fn parse_thread_list_ids<C: FromIterator<ThreadId>>(
    ids: Vec<String>,
    kind: &str,
) -> Result<C, JSONRPCErrorError> {
    if ids.len() > THREAD_LIST_MAX_FILTER_IDS {
        return Err(invalid_params(format!(
            "{kind}ThreadIds accepts at most {THREAD_LIST_MAX_FILTER_IDS} entries"
        )));
    }
    ids.into_iter()
        .map(ThreadId::try_from)
        .collect::<Result<_, _>>()
        .map_err(|err| invalid_params(format!("invalid {kind} thread id: {err}")))
}

const THREAD_TURNS_DEFAULT_LIMIT: usize = 25;
const THREAD_TURNS_MAX_LIMIT: usize = 100;
const THREAD_ITEMS_DEFAULT_LIMIT: usize = 25;
pub(super) const THREAD_ITEMS_MAX_LIMIT: usize = 100;
const THREAD_SEARCH_OCCURRENCES_DEFAULT_LIMIT: usize = 50;
const THREAD_SEARCH_OCCURRENCES_MAX_LIMIT: usize = 250;

pub(super) fn thread_turns_page_size(limit: Option<u32>) -> usize {
    limit
        .map(|value| value as usize)
        .unwrap_or(THREAD_TURNS_DEFAULT_LIMIT)
        .clamp(1, THREAD_TURNS_MAX_LIMIT)
}

fn thread_backwards_cursor_for_sort_key(
    thread: &StoredThread,
    sort_key: StoreThreadSortKey,
    sort_direction: SortDirection,
) -> Option<String> {
    if sort_key == StoreThreadSortKey::SectionPosition {
        let position = match sort_direction {
            SortDirection::Asc => thread.section_position?.checked_add(1)?,
            SortDirection::Desc => thread.section_position?.checked_sub(1)?,
        };
        return Some(format!("{position}|{}", thread.thread_id));
    }

    let timestamp = match sort_key {
        StoreThreadSortKey::CreatedAt => thread.created_at,
        StoreThreadSortKey::UpdatedAt => thread.updated_at,
        StoreThreadSortKey::RecencyAt => thread.recency_at,
        StoreThreadSortKey::SectionPosition => unreachable!("section positions use rank cursors"),
    };
    // The state DB stores unique millisecond timestamps. Offset the reverse cursor by one
    // millisecond so the opposite-direction query includes the page anchor.
    let timestamp = match sort_direction {
        SortDirection::Asc => timestamp.checked_add_signed(ChronoDuration::milliseconds(1))?,
        SortDirection::Desc => timestamp.checked_sub_signed(ChronoDuration::milliseconds(1))?,
    };
    Some(timestamp.to_rfc3339_opts(SecondsFormat::Millis, true))
}

#[derive(Default)]
struct ThreadTurnsPage {
    pub(super) turns: Vec<Turn>,
    pub(super) next_cursor: Option<String>,
    pub(super) backwards_cursor: Option<String>,
}

#[derive(serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct ThreadTurnsCursor {
    turn_id: String,
    include_anchor: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    occurrence: Option<usize>,
}

fn paginate_thread_turns(
    turns: Vec<Turn>,
    cursor: Option<&str>,
    limit: Option<u32>,
    sort_direction: SortDirection,
    items_view: TurnItemsView,
    started_at_range: ThreadTurnStartRange,
) -> Result<ThreadTurnsPage, JSONRPCErrorError> {
    if turns.is_empty() {
        return Ok(ThreadTurnsPage::default());
    }
    let anchor = cursor.map(parse_thread_turns_cursor).transpose()?;
    let page_size = thread_turns_page_size(limit);
    let position = anchor
        .map(|anchor| {
            turns
                .iter()
                .enumerate()
                .filter(|(_, turn)| turn.id == anchor.turn_id)
                .nth(anchor.occurrence.unwrap_or(0))
                .map(|(index, _)| (index, anchor.include_anchor))
                .ok_or_else(|| invalid_request("invalid cursor: anchor turn is no longer present"))
        })
        .transpose()?;

    let (start, end) = match sort_direction {
        SortDirection::Asc => (
            position.map_or(0, |(index, include)| index + usize::from(!include)),
            turns.len(),
        ),
        SortDirection::Desc => (
            0,
            position.map_or(turns.len(), |(index, include)| index + usize::from(include)),
        ),
    };
    let mut indices = (0..end - start)
        .map(|offset| match sort_direction {
            SortDirection::Asc => start + offset,
            SortDirection::Desc => end - 1 - offset,
        })
        .filter(|&index| started_at_range.matches(turns[index].started_at))
        .peekable();
    let Some(&first) = indices.peek() else {
        return Ok(ThreadTurnsPage::default());
    };
    let mut last = first;
    let mut more = false;
    let mut budget = codex_thread_store::TurnHeaderPageBudget::default();
    for (offset, index) in indices.enumerate() {
        if offset == page_size {
            more = true;
            break;
        }
        let turn = &turns[index];
        if items_view == TurnItemsView::NotLoaded && page_size > 1 {
            let error_bytes = match &turn.error {
                Some(error) => codex_utils_string::serialized_json_bytes(error).map_err(|err| {
                    internal_error(format!("failed to size saved turn error: {err}"))
                })?,
                None => 0,
            };
            if !budget.admit(
                &turn.id,
                turn.client_turn_id.as_deref(),
                turn.root_turn_id.as_deref(),
                error_bytes,
            ) {
                more = true;
                break;
            }
        }
        last = index;
    }
    let backwards_cursor = Some(serialize_thread_turns_cursor(
        &turns, first, /*include_anchor*/ true,
    )?);
    let next_cursor = more
        .then(|| serialize_thread_turns_cursor(&turns, last, /*include_anchor*/ false))
        .transpose()?;
    let span = first.abs_diff(last) + 1;
    let mut page_turns = Vec::with_capacity(page_size.min(span));
    page_turns.extend(
        turns
            .into_iter()
            .skip(first.min(last))
            .take(span)
            .filter(|turn| started_at_range.matches(turn.started_at)),
    );
    if sort_direction == SortDirection::Desc {
        page_turns.reverse();
    }

    Ok(ThreadTurnsPage {
        turns: page_turns,
        next_cursor,
        backwards_cursor,
    })
}

fn occurrence_store_error(error: ThreadStoreError) -> JSONRPCErrorError {
    match error {
        ThreadStoreError::InvalidRequest { message } => invalid_request(message),
        ThreadStoreError::ThreadNotFound { thread_id } => {
            invalid_request(format!("no rollout found for thread id {thread_id}"))
        }
        ThreadStoreError::Unsupported { operation } => {
            unsupported_thread_store_operation(operation)
        }
        error => internal_error(format!("failed to search thread occurrences: {error}")),
    }
}

fn serialize_thread_turns_cursor(
    turns: &[Turn],
    index: usize,
    include_anchor: bool,
) -> Result<String, JSONRPCErrorError> {
    ThreadTurnsCursor::encode(
        &turns[index].id,
        include_anchor,
        legacy_turn_occurrence(turns, index),
    )
}

fn legacy_turn_occurrence(turns: &[Turn], index: usize) -> usize {
    let id = &turns[index].id;
    turns[..index].iter().filter(|turn| &turn.id == id).count()
}

impl ThreadTurnsCursor {
    fn encode(
        turn_id: &str,
        include_anchor: bool,
        occurrence: usize,
    ) -> Result<String, JSONRPCErrorError> {
        serde_json::to_string(&Self {
            turn_id: turn_id.to_owned(),
            include_anchor,
            occurrence: (occurrence > 0).then_some(occurrence),
        })
        .map_err(|err| internal_error(format!("failed to serialize cursor: {err}")))
    }
}

fn legacy_search_turn_cursors(
    turns: &[Turn],
) -> impl FnMut(usize) -> Result<String, ThreadStoreError> + '_ {
    let mut scan_budget = turns.len();
    let ordinals = std::cell::LazyCell::new(move || {
        let mut counts = HashMap::<&str, usize>::new();
        turns
            .iter()
            .map(|turn| {
                let count = counts.entry(&turn.id).or_default();
                let ordinal = *count;
                *count += 1;
                ordinal
            })
            .collect::<Vec<_>>()
    });
    move |index| {
        // Index attempts once repeated prefix scans would exceed one pass over the turns.
        let occurrence = if index <= scan_budget {
            scan_budget -= index;
            legacy_turn_occurrence(turns, index)
        } else {
            scan_budget = 0;
            ordinals[index]
        };
        ThreadTurnsCursor::encode(&turns[index].id, true, occurrence).map_err(|err| {
            ThreadStoreError::Internal {
                message: err.message,
            }
        })
    }
}

fn parse_thread_turns_cursor(cursor: &str) -> Result<ThreadTurnsCursor, JSONRPCErrorError> {
    serde_json::from_str(cursor).map_err(|_| invalid_request(format!("invalid cursor: {cursor}")))
}

#[derive(Default)]
struct TurnPageProjection<'a> {
    started_at_range: ThreadTurnStartRange,
    images: Option<ImageHydration>,
    errors: TurnErrorProjection<'a>,
}

struct ThreadTurnsPageOptions<'a> {
    started_at_range: ThreadTurnStartRange,
    errors: TurnErrorProjection<'a>,
    cursor: Option<&'a str>,
    limit: Option<u32>,
    sort_direction: SortDirection,
    items_view: TurnItemsView,
}

fn legacy_repeated_turn_ids(turns: &[Turn]) -> Option<HashSet<&str>> {
    let mut ids = HashSet::new();
    let mut repeated = HashSet::new();
    for turn in turns {
        if turn.id.is_empty() {
            return None;
        }
        if !ids.insert(turn.id.as_str()) {
            repeated.insert(turn.id.as_str());
        }
    }
    Some(repeated)
}

fn legacy_turn_id_revision(turns: &[Turn]) -> Result<String, JSONRPCErrorError> {
    use sha2::Digest;
    use sha2::Sha256;

    let mut digest = Sha256::new();
    for turn in turns {
        serde_json::to_writer(
            &mut digest,
            &(&turn.id, &turn.status, turn.started_at, turn.duration_ms),
        )
        .map_err(|err| internal_error(format!("failed to fingerprint turn headers: {err}")))?;
    }
    Ok(format!("legacy:{:x}", digest.finalize()))
}

fn legacy_review_history(turns: &[Turn]) -> Option<bool> {
    let repeated = legacy_repeated_turn_ids(turns)?;
    for turn in turns {
        for item in turn.item_payloads() {
            match item {
                ThreadItemPayload::EnteredReviewMode { .. }
                | ThreadItemPayload::ExitedReviewMode { .. } => return Some(true),
                // A recovery input can hide a hook fragment in another attempt with this ID.
                ThreadItemPayload::UserMessage {
                    client_id: Some(id),
                    content,
                    ..
                } if repeated.contains(turn.id.as_str())
                    && codex_app_server_protocol::is_stream_retry_input(Some(id), content) =>
                {
                    return None;
                }
                _ => {}
            }
        }
    }
    Some(false)
}

fn project_turn_error(turn: &mut Turn, projection: TurnErrorProjection<'_>) {
    let keep = match projection {
        TurnErrorProjection::All => true,
        TurnErrorProjection::Omit => false,
        TurnErrorProjection::Matching(filter) => {
            filter.matches(&turn.status, turn.started_at, turn.duration_ms)
        }
    };
    if !keep {
        turn.error = None;
    }
}

fn build_thread_turns_page_response(
    mut turns: Vec<Turn>,
    options: ThreadTurnsPageOptions<'_>,
) -> Result<ThreadTurnsListResponse, JSONRPCErrorError> {
    if options.items_view == TurnItemsView::NotLoaded
        && !matches!(options.errors, TurnErrorProjection::All)
    {
        for turn in &mut turns {
            project_turn_error(turn, options.errors);
        }
    }
    let has_review_history = if options.cursor.is_none()
        && options.limit == Some(1)
        && options.sort_direction == SortDirection::Desc
        && options.items_view == TurnItemsView::NotLoaded
    {
        legacy_review_history(&turns)
    } else {
        None
    };
    let mut page = paginate_thread_turns(
        turns,
        options.cursor,
        options.limit,
        options.sort_direction,
        options.items_view,
        options.started_at_range,
    )?;
    apply_thread_turns_items_view(&mut page.turns, options.items_view);
    Ok(ThreadTurnsListResponse {
        data: page.turns.into_iter().map(Into::into).collect(),
        has_review_history,
        items_revision: None,
        next_cursor: page.next_cursor,
        backwards_cursor: page.backwards_cursor,
    })
}

pub(super) fn build_thread_resume_initial_turns_page(
    items: &[RolloutItem],
    running_turn_id: Option<&str>,
    active_turn: Option<Turn>,
    params: &ThreadResumeInitialTurnsPageParams,
) -> Result<codex_app_server_protocol::TurnsPage, JSONRPCErrorError> {
    let mut turns = build_legacy_api_turns_from_rollout_items(items);
    apply_live_turn_to_history(&mut turns, running_turn_id, active_turn);
    build_thread_turns_page_response(
        turns,
        ThreadTurnsPageOptions {
            errors: TurnErrorProjection::All,
            started_at_range: ThreadTurnStartRange::default(),
            cursor: None,
            limit: params.limit,
            sort_direction: params.sort_direction.unwrap_or(SortDirection::Desc),
            items_view: params.items_view.unwrap_or(TurnItemsView::Summary),
        },
    )
    .map(Into::into)
}

pub(super) fn apply_thread_turns_items_view(turns: &mut [Turn], items_view: TurnItemsView) {
    for turn in turns {
        if !matches!(items_view, TurnItemsView::Full) && turn.items_view != items_view {
            turn.items = items_view.project_items(&turn.items);
        }
        turn.items_view = items_view;
    }
}

fn apply_live_turn_to_history(
    turns: &mut Vec<Turn>,
    running_turn_id: Option<&str>,
    active_turn: Option<Turn>,
) {
    let running = active_turn
        .as_ref()
        .filter(|turn| turn.status == TurnStatus::InProgress)
        .map(|turn| turn.id.as_str())
        .or(running_turn_id);
    interrupt_other_turns(turns.iter_mut(), running);
    if let Some(active_turn) = active_turn {
        merge_turn_history_with_active_turn(turns, active_turn);
    }
}

pub(super) fn interrupt_other_turns<'a>(
    turns: impl DoubleEndedIterator<Item = &'a mut Turn>,
    mut running_turn_id: Option<&str>,
) {
    for turn in turns.rev() {
        if Some(turn.id.as_str()) == running_turn_id {
            running_turn_id = None;
        } else if turn.status == TurnStatus::InProgress {
            turn.status = TurnStatus::Interrupted;
        }
    }
}

pub(super) enum ThreadReadViewError {
    InvalidRequest(String),
    Unsupported(&'static str),
    Internal(String),
    JsonRpc(JSONRPCErrorError),
}

pub(super) fn thread_read_view_error(err: ThreadReadViewError) -> JSONRPCErrorError {
    match err {
        ThreadReadViewError::InvalidRequest(message) => invalid_request(message),
        ThreadReadViewError::Unsupported(operation) => {
            unsupported_thread_store_operation(operation)
        }
        ThreadReadViewError::Internal(message) => internal_error(message),
        ThreadReadViewError::JsonRpc(error) => error,
    }
}

fn paginated_history_list_error(err: ThreadStoreError) -> JSONRPCErrorError {
    match err {
        ThreadStoreError::InvalidRequest { message } => invalid_request(message),
        ThreadStoreError::Unsupported { operation } => {
            unsupported_thread_store_operation(operation)
        }
        ThreadStoreError::ThreadNotFound { thread_id } => {
            invalid_request(format!("no rollout found for thread id {thread_id}"))
        }
        err => internal_error(format!("failed to list thread history: {err}")),
    }
}

fn stored_thread_item_to_api_item(stored: codex_thread_store::StoredThreadItem) -> ThreadItem {
    ThreadItem::new(stored.payload, stored.started_at_ms, stored.completed_at_ms)
}

fn stored_thread_items_to_entries(
    items: Vec<codex_thread_store::StoredThreadItem>,
    defer_output: Option<&ThreadItemOutputDeferral>,
) -> Vec<ThreadItemEntry> {
    let mut entries = Vec::with_capacity(items.len());
    for mut stored_item in items {
        let turn_id = std::mem::take(&mut stored_item.turn_id);
        let message_text_deferred = stored_item.message_text_deferred;
        let mut item = stored_thread_item_to_api_item(stored_item);
        let output_deferred = message_text_deferred
            || defer_output.is_some_and(|options| {
                options.defer_message_text(&mut item.payload)
                    || item.completed_at_ms.is_some() && options.defer_output(&mut item.payload)
            });
        entries.push(ThreadItemEntry {
            turn_id,
            output_deferred,
            started_at_ms: item.started_at_ms,
            completed_at_ms: item.completed_at_ms,
            item,
        });
    }
    entries
}

fn stored_turn_to_api_turn(turn: StoredTurn, items_view: TurnItemsView) -> Turn {
    let status = turn.status.into();
    let error = turn.error.map(|error| TurnError {
        misalignment: None,
        message: error.message,
        codex_error_info: error.codex_error_info,
        additional_details: error.additional_details,
    });
    let items = turn
        .items
        .into_iter()
        .map(stored_thread_item_to_api_item)
        .collect();
    Turn {
        id: turn.turn_id,
        client_turn_id: turn.client_turn_id,
        root_turn_id: turn.root_turn_id,
        items,
        items_view,
        status,
        error,
        started_at: turn.started_at,
        completed_at: turn.completed_at,
        duration_ms: turn.duration_ms,
    }
}

pub(super) fn unsupported_thread_store_operation(operation: &'static str) -> JSONRPCErrorError {
    method_not_found(format!("{operation} is not supported yet"))
}

fn thread_store_list_error(err: ThreadStoreError) -> JSONRPCErrorError {
    match err {
        ThreadStoreError::InvalidRequest { message } => invalid_request(message),
        ThreadStoreError::Unsupported { operation } => {
            unsupported_thread_store_operation(operation)
        }
        err => internal_error(format!("failed to list threads: {err}")),
    }
}

fn thread_store_resume_read_error(err: ThreadStoreError) -> JSONRPCErrorError {
    match err {
        ThreadStoreError::InvalidRequest { message } => invalid_request(message),
        ThreadStoreError::Unsupported { operation } => {
            unsupported_thread_store_operation(operation)
        }
        ThreadStoreError::ThreadNotFound { thread_id } => {
            invalid_request(format!("no rollout found for thread id {thread_id}"))
        }
        err => internal_error(format!("failed to read thread: {err}")),
    }
}

fn unmaterialized_turns_message(thread_id: ThreadId) -> String {
    format!(
        "thread {thread_id} is not materialized yet; thread/turns/list is unavailable before first user message"
    )
}

fn thread_turns_list_history_load_error(
    thread_id: ThreadId,
    err: ThreadStoreError,
) -> ThreadReadViewError {
    match err {
        ThreadStoreError::InvalidRequest { message }
            if message.starts_with("failed to resolve rollout path `") =>
        {
            ThreadReadViewError::InvalidRequest(unmaterialized_turns_message(thread_id))
        }
        ThreadStoreError::InvalidRequest { message } => {
            ThreadReadViewError::InvalidRequest(message)
        }
        ThreadStoreError::Unsupported { operation } => ThreadReadViewError::Unsupported(operation),
        err => ThreadReadViewError::Internal(format!(
            "failed to load thread history for thread {thread_id}: {err}"
        )),
    }
}

fn thread_read_history_load_error(
    thread_id: ThreadId,
    err: ThreadStoreError,
) -> ThreadReadViewError {
    match err {
        ThreadStoreError::InvalidRequest { message }
            if message.starts_with("failed to resolve rollout path `") =>
        {
            ThreadReadViewError::InvalidRequest(format!(
                "thread {thread_id} is not materialized yet; includeTurns is unavailable before first user message"
            ))
        }
        ThreadStoreError::ThreadNotFound {
            thread_id: missing_thread_id,
        } if missing_thread_id == thread_id => ThreadReadViewError::InvalidRequest(format!(
            "thread {thread_id} is not materialized yet; includeTurns is unavailable before first user message"
        )),
        ThreadStoreError::InvalidRequest { message } => {
            ThreadReadViewError::InvalidRequest(message)
        }
        ThreadStoreError::Unsupported { operation } => ThreadReadViewError::Unsupported(operation),
        err => ThreadReadViewError::Internal(format!(
            "failed to load thread history for thread {thread_id}: {err}"
        )),
    }
}

fn conversation_summary_thread_id_read_error(
    conversation_id: ThreadId,
    err: ThreadStoreError,
) -> JSONRPCErrorError {
    let no_rollout_message = format!("no rollout found for thread id {conversation_id}");
    match err {
        ThreadStoreError::InvalidRequest { message } if message == no_rollout_message => {
            conversation_summary_not_found_error(conversation_id)
        }
        ThreadStoreError::Unsupported { operation } => {
            unsupported_thread_store_operation(operation)
        }
        ThreadStoreError::ThreadNotFound { thread_id } if thread_id == conversation_id => {
            conversation_summary_not_found_error(conversation_id)
        }
        ThreadStoreError::InvalidRequest { message } => invalid_request(message),
        err => internal_error(format!(
            "failed to load conversation summary for {conversation_id}: {err}"
        )),
    }
}

fn conversation_summary_not_found_error(conversation_id: ThreadId) -> JSONRPCErrorError {
    invalid_request(format!(
        "no rollout found for conversation id {conversation_id}"
    ))
}

fn conversation_summary_rollout_path_read_error(
    path: &Path,
    err: ThreadStoreError,
) -> JSONRPCErrorError {
    match err {
        ThreadStoreError::InvalidRequest { message } => invalid_request(message),
        ThreadStoreError::Unsupported { operation } => {
            unsupported_thread_store_operation(operation)
        }
        err => internal_error(format!(
            "failed to load conversation summary from {}: {}",
            path.display(),
            err
        )),
    }
}

pub(super) fn core_thread_write_error(operation: &str, err: CodexErr) -> JSONRPCErrorError {
    match err.details() {
        CodexErrorDetails::ThreadNotFound(thread_id) => {
            invalid_request(format!("thread not found: {thread_id}"))
        }
        CodexErrorDetails::InvalidRequest(message) => invalid_request(message.clone()),
        CodexErrorDetails::UnsupportedOperation(message) => method_not_found(message.clone()),
        _ => internal_error(format!("failed to {operation}: {err}")),
    }
}

fn thread_store_mutation_error(operation: &str, err: ThreadStoreError) -> JSONRPCErrorError {
    match err {
        ThreadStoreError::InvalidRequest { message } | ThreadStoreError::Conflict { message } => {
            invalid_request(message)
        }
        ThreadStoreError::Unsupported {
            operation: unsupported_operation,
        } => unsupported_thread_store_operation(unsupported_operation),
        err => internal_error(format!("failed to {operation} session: {err}")),
    }
}

fn omit_named_preview(thread: &mut Thread) {
    if thread
        .name
        .as_ref()
        .is_some_and(|name| !name.trim().is_empty())
    {
        thread.preview.clear();
    }
}

async fn omit_inherited_side_chat_names(
    home: &Path,
    threads: &mut [codex_thread_store::StoredThread],
) -> std::io::Result<()> {
    let ids = threads
        .iter()
        .filter_map(|t| {
            let Some(codex_protocol::protocol::ThreadSource::Feature(source)) = &t.thread_source
            else {
                return None;
            };
            (t.name.is_some() && source == codex_protocol::protocol::ThreadSource::TUI_SIDE_CHAT)
                .then_some(t.thread_id)
        })
        .collect();
    let names = codex_rollout::find_thread_name_entries_by_ids(home, &ids).await?;
    for thread in threads {
        let Some(rename) = names.get(&thread.thread_id) else {
            continue;
        };
        if thread.name.as_deref() != Some(rename.thread_name.as_str()) {
            continue;
        }
        match codex_rollout::side_context_checkpoint(thread.rollout_path.as_deref()).await {
            Ok(Some(boundary))
                if !codex_rollout::name_written_before_side_boundary(
                    &rename.updated_at,
                    &boundary,
                ) =>
            {
                continue;
            }
            Err(error) => {
                tracing::debug!(thread_id=%thread.thread_id, %error, "Could not verify the saved side-chat name")
            }
            _ => (),
        }
        thread.name = None;
    }
    Ok(())
}

fn omit_unneeded_preview(thread: &mut Thread, expected_label: Option<&str>) {
    omit_named_preview(thread);
    if let Some(label) = expected_label
        && matches_session_label(None, &thread.preview, label)
    {
        // Compact clients check trimmed previews. Keep the reference for space-padded filenames.
        if label.trim() == label && thread.preview.trim() != label {
            label.clone_into(&mut thread.preview);
        }
        return;
    }
    thread.preview.clear();
}

/// Legacy threads can use their preview as a fallback title; don't promote it to an explicit name.
fn display_thread_title<'a>(
    mode: ApiThreadHistoryMode,
    preview: &str,
    stored: Option<&'a str>,
) -> Option<&'a str> {
    stored.map(str::trim).filter(|title| {
        !title.is_empty() && (mode == ApiThreadHistoryMode::Paginated || *title != preview.trim())
    })
}

fn set_thread_name_from_title(thread: &mut Thread, title: String) {
    if title.trim().is_empty() || thread.preview.trim() == title.trim() {
        return;
    }
    thread.name = Some(title);
}

fn thread_from_stored_thread(
    thread: StoredThread,
    fallback_provider: &str,
    fallback_cwd: &AbsolutePathBuf,
) -> Result<(Thread, Option<codex_thread_store::StoredThreadHistory>), JSONRPCErrorError> {
    let path = thread.rollout_path;
    let git_info = thread.git_info.map(|info| ApiGitInfo {
        sha: info.commit_hash.map(|sha| sha.0),
        branch: info.branch,
        origin_url: info.repository_url.map(String::from),
    });
    let cwd = AbsolutePathBuf::relative_to_current_dir(path_utils::normalize_for_native_workdir(
        thread.cwd,
    ))
    .unwrap_or_else(|err| {
        warn!("failed to normalize thread cwd while reading stored thread: {err}");
        fallback_cwd.clone()
    });
    let source = with_thread_spawn_agent_metadata(
        thread.source,
        thread.agent_nickname.clone(),
        thread.agent_role.clone(),
    );
    let history = thread.history;
    let thread_id = thread.thread_id.to_string();
    let thread = Thread {
        id: thread_id.clone(),
        environments: None,
        extra: None,
        session_id: thread_id,
        forked_from_id: thread.forked_from_id.map(|id| id.to_string()),
        attached_to_thread_id: thread.attached_to_thread_id.map(|id| id.to_string()),
        parent_thread_id: thread.parent_thread_id.map(|id| id.to_string()),
        preview: thread.preview,
        ephemeral: false,
        section: thread.section.map(|section| ThreadSection {
            id: section.id,
            name: section.name,
            appearance: section
                .appearance
                .map(|appearance| ThreadSectionAppearance {
                    icon: appearance.icon,
                    color: appearance.color,
                }),
        }),
        section_entered_at: thread
            .section_entered_at
            .map(|entered_at| entered_at.timestamp()),
        project_id: thread.project_id,
        history_mode: thread.history_mode.into(),
        model_provider: if thread.model_provider.is_empty() {
            fallback_provider.to_string()
        } else {
            thread.model_provider
        },
        model: thread.model,
        reasoning_effort: thread.reasoning_effort,
        created_at: thread.created_at.timestamp(),
        updated_at: thread.updated_at.timestamp(),
        recency_at: Some(thread.recency_at.timestamp()),
        status: ThreadStatus::NotLoaded,
        path,
        cwd: thread_cwd_for_api(&cwd)?,
        cli_version: thread.cli_version,
        originator: thread.originator,
        agent_nickname: source.get_nickname(),
        agent_role: source.get_agent_role(),
        source: source.into(),
        can_accept_direct_input: None,
        thread_source: thread.thread_source.map(Into::into),
        git_info,
        name: thread.name,
        daybreak_enabled: thread.daybreak_enabled,
        daybreak_program_propagation_enrolled: None,
        turns: Vec::new(),
    };
    Ok((thread, history))
}

fn summary_from_stored_thread(
    thread: StoredThread,
    fallback_provider: &str,
) -> ConversationSummary {
    let path = thread.rollout_path.unwrap_or_default();
    let source = with_thread_spawn_agent_metadata(
        thread.source,
        thread.agent_nickname.clone(),
        thread.agent_role.clone(),
    );
    let git_info = thread.git_info.map(|git| ConversationGitInfo {
        sha: git.commit_hash.map(|sha| sha.0),
        branch: git.branch,
        origin_url: git.repository_url.map(String::from),
    });
    ConversationSummary {
        conversation_id: thread.thread_id,
        path,
        preview: thread.preview,
        // Preserve millisecond precision from the thread store so thread/list cursors
        // round-trip the same ordering key used by pagination queries.
        timestamp: Some(
            thread
                .created_at
                .to_rfc3339_opts(SecondsFormat::Millis, true),
        ),
        updated_at: Some(
            thread
                .updated_at
                .to_rfc3339_opts(SecondsFormat::Millis, true),
        ),
        model_provider: if thread.model_provider.is_empty() {
            fallback_provider.to_string()
        } else {
            thread.model_provider
        },
        cwd: thread.cwd,
        cli_version: thread.cli_version,
        source,
        git_info,
    }
}

fn preview_from_rollout_items(items: &[RolloutItem]) -> String {
    items
        .iter()
        .find_map(|item| match item {
            RolloutItem::ResponseItem(item) => match codex_core::parse_turn_item(&item.item) {
                Some(TurnItem::UserMessage(user)) => {
                    codex_protocol::protocol::user_message_preview(
                        &user.as_legacy_user_message_event(),
                    )
                }
                _ => None,
            },
            RolloutItem::EventMsg {
                event:
                    EventMsg::ItemCompleted(ItemCompletedEvent {
                        item: TurnItem::FunctionCallOutput(output),
                        ..
                    }),
                ..
            } => codex_state::delivered_prompt_preview(output),
            _ => None,
        })
        .unwrap_or_default()
}

fn build_thread_from_loaded_snapshot(
    loaded_thread: &CodexThread,
    config_snapshot: &ThreadConfigSnapshot,
) -> Result<Thread, JSONRPCErrorError> {
    let now = time::OffsetDateTime::now_utc().unix_timestamp();
    let metadata = loaded_thread.startup_metadata();
    Ok(Thread {
        id: metadata.thread_id.to_string(),
        environments: Some(
            config_snapshot
                .environment_selections()
                .iter()
                .map(Into::into)
                .collect(),
        ),
        extra: None,
        session_id: metadata.session_id.to_string(),
        forked_from_id: None,
        attached_to_thread_id: None,
        parent_thread_id: config_snapshot.parent_thread_id.map(|id| id.to_string()),
        preview: String::new(),
        ephemeral: config_snapshot.ephemeral,
        section: None,
        section_entered_at: None,
        project_id: None,
        history_mode: config_snapshot.history_mode.into(),
        model_provider: config_snapshot.model_provider_id.clone(),
        model: Some(config_snapshot.model.clone()),
        reasoning_effort: config_snapshot.reasoning_effort.clone(),
        created_at: now,
        updated_at: now,
        recency_at: Some(now),
        status: ThreadStatus::NotLoaded,
        path: loaded_thread.rollout_path(),
        cwd: thread_cwd_for_api(config_snapshot.cwd())?,
        cli_version: env!("CARGO_PKG_VERSION").to_string(),
        originator: (!config_snapshot.originator.is_empty())
            .then(|| config_snapshot.originator.clone()),
        agent_nickname: config_snapshot.session_source.get_nickname(),
        agent_role: config_snapshot.session_source.get_agent_role(),
        source: config_snapshot.session_source.clone().into(),
        can_accept_direct_input: Some(can_accept_direct_input(
            loaded_thread.multi_agent_version(),
            &config_snapshot.session_source,
        )),
        thread_source: config_snapshot.thread_source.clone().map(Into::into),
        git_info: None,
        name: None,
        daybreak_enabled: None,
        daybreak_program_propagation_enrolled: Some(
            loaded_thread.enabled(Feature::DaybreakProgramPropagation),
        ),
        turns: Vec::new(),
    })
}

fn paginate_background_terminals(
    terminals: &[ThreadBackgroundTerminal],
    cursor: Option<String>,
    limit: Option<u32>,
) -> Result<(Vec<ThreadBackgroundTerminal>, Option<String>), JSONRPCErrorError> {
    let start = match cursor {
        Some(cursor) => {
            let cursor = cursor
                .parse::<i32>()
                .map_err(|err| invalid_request(format!("invalid cursor: {err}")))?;
            terminals
                .iter()
                .position(|terminal| {
                    terminal
                        .process_id
                        .parse::<i32>()
                        .is_ok_and(|process_id| process_id > cursor)
                })
                .unwrap_or(terminals.len())
        }
        None => 0,
    };
    let effective_limit = limit.unwrap_or(terminals.len() as u32).max(1) as usize;
    let end = start.saturating_add(effective_limit).min(terminals.len());
    let next_cursor = (end < terminals.len()).then(|| terminals[end - 1].process_id.clone());
    Ok((terminals[start..end].to_vec(), next_cursor))
}

#[cfg(test)]
#[path = "thread_processor_tests.rs"]
mod thread_processor_tests;
