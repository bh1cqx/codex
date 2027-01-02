use super::ActivePermissionProfile;
use super::ApprovalsReviewer;
use super::AskForApproval;
use super::SandboxMode;
use super::SandboxPolicy;
use super::Thread;
use super::ThreadEnvironment;
use super::ThreadHistoryMode;
use super::ThreadItem;
use super::ThreadRealtimeItem;
use super::ThreadSection;
use super::ThreadSectionAppearance;
use super::ThreadSource;
use super::ThreadTurnMetadataPage;
use super::Turn;
use super::TurnEnvironmentParams;
use super::TurnError;
use super::TurnItemsView;
use super::TurnStatus;
use super::UserInput;
use super::shared::v2_enum_from_core;
use crate::JsonSchema;
use crate::RequestId;
use crate::TS;
use codex_experimental_api_macros::ExperimentalApi;
pub use codex_protocol::capabilities::CapabilityRootLocation;
pub use codex_protocol::capabilities::SelectedCapabilityRoot;
use codex_protocol::config_types::CollaborationMode;
use codex_protocol::config_types::MultiAgentMode;
use codex_protocol::config_types::Personality;
use codex_protocol::config_types::ReasoningSummary;
pub use codex_protocol::dynamic_tools::DynamicToolFunctionSpec;
pub use codex_protocol::dynamic_tools::DynamicToolNamespaceSpec;
pub use codex_protocol::dynamic_tools::DynamicToolNamespaceTool;
pub use codex_protocol::dynamic_tools::DynamicToolSpec;
use codex_protocol::models::ResponseItem;
use codex_protocol::openai_models::ReasoningEffort;
use codex_protocol::protocol::ThreadGoalStatus as CoreThreadGoalStatus;
pub use codex_protocol::protocol::ThreadSearchRole;
use codex_protocol::protocol::TokenUsage as CoreTokenUsage;
use codex_protocol::protocol::TokenUsageInfo as CoreTokenUsageInfo;
use codex_utils_path_uri::LegacyAppPathString;
use codex_utils_path_uri::PathUri;
use serde::Deserialize;
use serde::Serialize;
use serde_json::Value as JsonValue;
use std::collections::HashMap;
use std::fmt;
use std::path::PathBuf;
use std::sync::Arc;

#[derive(Serialize, Deserialize, Debug, Clone, Copy, PartialEq, Eq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(rename_all = "camelCase", export_to = "v2/")]
pub enum ThreadStartSource {
    Startup,
    Clear,
}

// === Threads, Turns, and Items ===
// Thread APIs
#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub enum ThreadDirectoryAction {
    Preview,
    Trust,
    Continue,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[ts(export_to = "v2/")]
pub struct ThreadDirectoryParams {
    pub thread_id: String,
    pub directory: String,
    pub action: ThreadDirectoryAction,
    #[ts(optional = nullable)]
    pub expected_revision: Option<String>,
}

pub const THREAD_DIRECTORY_INTEGRATIONS_STARTING: &str =
    "Wait for session integrations to finish loading before continuing.";

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadDirectoryPreview {
    pub thread_id: String,
    pub source_cwd: String,
    pub destination_cwd: String,
    pub trust_root: String,
    pub trust: String,
    pub mode: String,
    pub permissions: ThreadDirectoryPermissions,
    pub revision: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadDirectoryPermissions {
    pub profile: String,
    pub profile_id: Option<String>,
    pub approval_policy: AskForApproval,
    pub approvals_reviewer: ApprovalsReviewer,
    pub workspace_roots: Vec<String>,
    pub network_access: bool,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, JsonSchema, TS)]
#[serde(untagged)]
#[ts(export_to = "v2/")]
pub enum ThreadDirectoryResponse {
    Preview(ThreadDirectoryPreview),
    Started(#[schemars(schema_with = "ThreadStartResponse::json_schema")] ThreadStartResponse),
    Forked(#[schemars(schema_with = "ThreadForkResponse::json_schema")] ThreadForkResponse),
}

#[derive(
    Serialize, Deserialize, Debug, Clone, PartialEq, Default, JsonSchema, TS, ExperimentalApi,
)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadStartParams {
    /// Select MCP with true or native web search with false.
    /// If Apps is unavailable or managed settings require standalone search,
    /// Core uses native routing, including its existing hosted fallback.
    /// Omit to use existing routing.
    #[experimental("thread/start.useSearchMcp")]
    #[ts(optional = nullable)]
    pub use_search_mcp: Option<bool>,
    #[ts(optional = nullable)]
    pub model: Option<String>,
    #[ts(optional = nullable)]
    pub model_provider: Option<String>,
    /// Allow a provider with an authoritative static model catalog to replace an unavailable
    /// requested model with its default.
    #[experimental("thread/start.allowProviderModelFallback")]
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub allow_provider_model_fallback: bool,
    #[serde(
        default,
        deserialize_with = "crate::protocol::serde_helpers::deserialize_double_option",
        serialize_with = "crate::protocol::serde_helpers::serialize_double_option",
        skip_serializing_if = "Option::is_none"
    )]
    #[ts(optional = nullable)]
    pub service_tier: Option<Option<String>>,
    #[ts(optional = nullable)]
    pub cwd: Option<String>,
    /// Reject the start before creating a thread if it would implicitly grant project trust.
    /// Omit or set to false to use the usual trust behavior.
    #[experimental("thread/start.disableImplicitProjectTrust")]
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub disable_implicit_project_trust: bool,
    /// Replace the thread's runtime workspace roots. Paths must be absolute.
    #[experimental("thread/start.runtimeWorkspaceRoots")]
    #[ts(optional = nullable)]
    #[schemars(with = "Option<Vec<codex_utils_absolute_path::AbsolutePathBuf>>")]
    #[ts(as = "Option<Vec<codex_utils_absolute_path::AbsolutePathBuf>>")]
    pub runtime_workspace_roots: Option<Vec<LegacyAppPathString>>,
    #[experimental(nested)]
    #[ts(optional = nullable)]
    pub approval_policy: Option<AskForApproval>,
    /// Override where approval requests are routed for review on this thread
    /// and subsequent turns.
    #[ts(optional = nullable)]
    pub approvals_reviewer: Option<ApprovalsReviewer>,
    #[ts(optional = nullable)]
    pub sandbox: Option<SandboxMode>,
    /// Named profile id for this thread. Cannot be combined with `sandbox`.
    #[experimental("thread/start.permissions")]
    #[ts(optional = nullable)]
    pub permissions: Option<String>,
    #[ts(optional = nullable)]
    pub config: Option<HashMap<String, JsonValue>>,
    #[ts(optional = nullable)]
    pub service_name: Option<String>,
    #[ts(optional = nullable)]
    pub base_instructions: Option<String>,
    #[ts(optional = nullable)]
    pub developer_instructions: Option<String>,
    /// @deprecated `friendly` and `pragmatic` no longer select a style.
    #[ts(optional = nullable)]
    pub personality: Option<Personality>,
    /// @deprecated Ignored. Use Ultra reasoning effort for proactive multi-agent behavior.
    #[experimental("thread/start.multiAgentMode")]
    #[ts(optional = nullable)]
    pub multi_agent_mode: Option<MultiAgentMode>,
    #[ts(optional = nullable)]
    pub ephemeral: Option<bool>,
    /// Persisted thread history contract to use for this new thread.
    #[experimental("thread/start.historyMode")]
    #[ts(optional = nullable)]
    pub history_mode: Option<ThreadHistoryMode>,
    #[ts(optional = nullable)]
    pub session_start_source: Option<ThreadStartSource>,
    /// Optional client-supplied analytics source classification for this thread.
    #[ts(optional = nullable)]
    pub thread_source: Option<ThreadSource>,
    /// Optional project identity for this new thread. Durable threads persist
    /// the assignment; ephemeral threads expose it only in live responses.
    #[experimental("thread/start.projectId")]
    #[ts(optional = nullable)]
    pub project_id: Option<String>,
    /// Initial Daybreak choice for this persistent thread. Omitted or null
    /// leaves it unset. This does not select a turn's `cyberAccessProgram`
    /// or grant access. Not supported for ephemeral threads.
    #[experimental("thread/start.daybreakEnabled")]
    #[ts(optional = nullable)]
    pub daybreak_enabled: Option<bool>,
    /// Ignored for compatibility with older clients. The configured propagation setting applies.
    #[experimental("thread/start.daybreakProgramPropagationEnrolled")]
    #[ts(optional = nullable)]
    pub daybreak_program_propagation_enrolled: Option<bool>,
    /// Optional sticky environments for this thread.
    ///
    /// Omitted selects the default environment when environment access is
    /// enabled. Empty disables environment access for turns that do not
    /// provide a turn override. Only a sole selection is the default.
    #[experimental("thread/start.environments")]
    #[ts(optional = nullable)]
    pub environments: Option<Vec<TurnEnvironmentParams>>,
    /// Start a fresh ephemeral thread without inherited instructions, MCP or built-in tools.
    #[experimental("thread/start.isolatedDynamicTools")]
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub isolated_dynamic_tools: bool,
    #[experimental("thread/start.dynamicTools")]
    #[serde(
        default,
        deserialize_with = "codex_protocol::dynamic_tools::deserialize_dynamic_tool_specs"
    )]
    #[ts(optional = nullable)]
    pub dynamic_tools: Option<Vec<DynamicToolSpec>>,
    /// Capability roots selected for this thread by the hosting platform.
    #[experimental("thread/start.selectedCapabilityRoots")]
    #[ts(optional = nullable)]
    pub selected_capability_roots: Option<Vec<SelectedCapabilityRoot>>,
    /// Test-only experimental field used to validate experimental gating and
    /// schema filtering behavior in a stable way.
    #[experimental("thread/start.mockExperimentalField")]
    #[ts(optional = nullable)]
    pub mock_experimental_field: Option<String>,
    /// If true, opt into emitting raw Responses API items on the event stream.
    /// This is for internal use only (e.g. Codex Cloud).
    #[experimental("thread/start.experimentalRawEvents")]
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub experimental_raw_events: bool,
}

#[derive(Serialize, Deserialize, Debug, Default, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct MockExperimentalMethodParams {
    /// Test-only payload field.
    #[ts(optional = nullable)]
    pub value: Option<String>,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct MockExperimentalMethodResponse {
    /// Echoes the input `value`.
    pub echoed: Option<String>,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS, ExperimentalApi)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadStartResponse {
    /// True only when the host applied the requested dynamic-only startup policy.
    #[experimental("thread/start.isolatedDynamicTools")]
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub isolated_dynamic_tools: bool,
    pub thread: Thread,
    pub model: String,
    pub model_provider: String,
    pub service_tier: Option<String>,
    /// Saved list of disabled plugin IDs. Does not yet filter plugin capabilities.
    #[serde(default)]
    pub disabled_plugin_ids: Vec<String>,
    #[schemars(with = "codex_utils_absolute_path::AbsolutePathBuf")]
    #[ts(as = "codex_utils_absolute_path::AbsolutePathBuf")]
    pub cwd: LegacyAppPathString,
    /// Thread-scoped runtime workspace roots used to materialize
    /// `:workspace_roots`.
    #[experimental("thread/start.runtimeWorkspaceRoots")]
    #[serde(default)]
    #[schemars(with = "Vec<codex_utils_absolute_path::AbsolutePathBuf>")]
    #[ts(as = "Vec<codex_utils_absolute_path::AbsolutePathBuf>")]
    pub runtime_workspace_roots: Vec<LegacyAppPathString>,
    /// Environment-native paths to instruction source files currently loaded for this thread.
    #[serde(default)]
    pub instruction_sources: Vec<LegacyAppPathString>,
    #[experimental(nested)]
    pub approval_policy: AskForApproval,
    /// Reviewer currently used for approval requests on this thread.
    pub approvals_reviewer: ApprovalsReviewer,
    /// Legacy sandbox policy retained for compatibility. Experimental clients
    /// should prefer `activePermissionProfile` for profile provenance.
    pub sandbox: SandboxPolicy,
    /// Named or implicit built-in profile that produced the active
    /// permissions, when known.
    #[experimental("thread/start.activePermissionProfile")]
    #[serde(default)]
    pub active_permission_profile: Option<ActivePermissionProfile>,
    pub reasoning_effort: Option<ReasoningEffort>,
    /// @deprecated Always `explicitRequestOnly`. Use `reasoningEffort` for Ultra behavior.
    #[experimental("thread/start.multiAgentMode")]
    #[serde(default)]
    pub multi_agent_mode: MultiAgentMode,
}

impl ThreadStartResponse {
    /// Parses valid absolute instruction source paths and omits malformed legacy values.
    pub fn instruction_source_path_uris(&self) -> Vec<PathUri> {
        instruction_source_path_uris(&self.instruction_sources)
    }
}

#[derive(
    Serialize, Deserialize, Debug, Default, Clone, PartialEq, JsonSchema, TS, ExperimentalApi,
)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadSettingsUpdateParams {
    pub thread_id: String,
    /// Replace this thread's disabled plugin IDs.
    /// Omitted/null preserves the list; [] clears it.
    #[ts(optional = nullable)]
    pub disabled_plugin_ids: Option<Vec<String>>,
    /// Override the working directory for subsequent turns.
    #[ts(optional = nullable)]
    pub cwd: Option<PathBuf>,
    /// Replace the environments for future turns without changing the running turn.
    /// Omitted/null preserves the selection unless `cwd` is also provided, which selects
    /// the default environments for that directory. [] clears the selection.
    #[experimental("thread/settings/update.environments")]
    #[ts(optional = nullable)]
    pub environments: Option<Vec<TurnEnvironmentParams>>,
    /// Override the approval policy for subsequent turns.
    #[experimental(nested)]
    #[ts(optional = nullable)]
    pub approval_policy: Option<AskForApproval>,
    /// Override where approval requests are routed for subsequent turns.
    #[ts(optional = nullable)]
    pub approvals_reviewer: Option<ApprovalsReviewer>,
    /// Override the sandbox policy for subsequent turns.
    #[ts(optional = nullable)]
    pub sandbox_policy: Option<SandboxPolicy>,
    /// Select a named permissions profile id for subsequent turns. Cannot be
    /// combined with `sandboxPolicy`.
    #[experimental("thread/settings/update.permissions")]
    #[ts(optional = nullable)]
    pub permissions: Option<String>,
    /// Override the model for subsequent turns.
    #[ts(optional = nullable)]
    pub model: Option<String>,
    /// Override the service tier for subsequent turns. `null` clears the
    /// current service tier; omission leaves it unchanged.
    #[serde(
        default,
        deserialize_with = "crate::protocol::serde_helpers::deserialize_double_option",
        serialize_with = "crate::protocol::serde_helpers::serialize_double_option",
        skip_serializing_if = "Option::is_none"
    )]
    #[ts(optional = nullable)]
    pub service_tier: Option<Option<String>>,
    /// Override the reasoning effort for subsequent turns.
    #[ts(optional = nullable)]
    pub effort: Option<ReasoningEffort>,
    /// Override the reasoning summary for subsequent turns.
    #[ts(optional = nullable)]
    pub summary: Option<ReasoningSummary>,
    /// EXPERIMENTAL - Set a pre-set collaboration mode for subsequent turns.
    ///
    /// For `collaboration_mode.settings.developer_instructions`, `null` means
    /// "use the built-in instructions for the selected mode".
    #[experimental("thread/settings/update.collaborationMode")]
    #[ts(optional = nullable)]
    pub collaboration_mode: Option<CollaborationMode>,
    /// @deprecated Ignored. Use `effort: "ultra"` for proactive multi-agent behavior.
    #[experimental("thread/settings/update.multiAgentMode")]
    #[ts(optional = nullable)]
    pub multi_agent_mode: Option<MultiAgentMode>,
    /// @deprecated `friendly` and `pragmatic` no longer select a style.
    /// Changing this does not rewrite the thread's existing instructions.
    #[ts(optional = nullable)]
    pub personality: Option<Personality>,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadSettingsUpdateResponse {}

/// Add a prepared environment to a thread during the specified active turn.
#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[ts(export_to = "v2/")]
pub struct ThreadEnvironmentAttachParams {
    pub thread_id: String,
    pub turn_id: String,
    pub environment_id: String,
    pub cwd: LegacyAppPathString,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadEnvironmentAttachResponse {}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS, ExperimentalApi)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadSettings {
    /// Saved list of disabled plugin IDs. Does not yet filter plugin capabilities.
    #[serde(default)]
    pub disabled_plugin_ids: Vec<String>,
    #[schemars(with = "codex_utils_absolute_path::AbsolutePathBuf")]
    #[ts(as = "codex_utils_absolute_path::AbsolutePathBuf")]
    pub cwd: LegacyAppPathString,
    /// Environments configured for future turns. Only a sole selection is the default.
    /// `null` means the server does not expose the selection; [] means none are selected.
    #[experimental("thread/settings.environments")]
    #[serde(default)]
    pub environments: Option<Vec<ThreadEnvironment>>,
    pub approval_policy: AskForApproval,
    pub approvals_reviewer: ApprovalsReviewer,
    pub sandbox_policy: SandboxPolicy,
    pub active_permission_profile: Option<ActivePermissionProfile>,
    pub model: String,
    pub model_provider: String,
    pub service_tier: Option<String>,
    pub effort: Option<ReasoningEffort>,
    pub summary: Option<ReasoningSummary>,
    pub collaboration_mode: CollaborationMode,
    /// @deprecated Always `explicitRequestOnly`. Use `effort` for Ultra behavior.
    #[experimental("thread/settings.multiAgentMode")]
    #[serde(default)]
    pub multi_agent_mode: MultiAgentMode,
    /// @deprecated Reports the saved setting; `friendly` and `pragmatic` no longer select a style.
    pub personality: Option<Personality>,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadSettingsUpdatedNotification {
    pub thread_id: String,
    pub thread_settings: ThreadSettings,
}

#[derive(
    Serialize, Deserialize, Debug, Default, Clone, PartialEq, JsonSchema, TS, ExperimentalApi,
)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
/// There are three ways to resume a thread:
/// 1. By thread_id: load the thread from disk by thread_id and resume it.
/// 2. By history: instantiate the thread from memory and resume it.
/// 3. By path: load the thread from disk by path and resume it.
///
/// For non-running threads, the precedence is: history > non-empty path > thread_id.
/// If using history or a non-empty path for a non-running thread, the thread_id
/// param will be ignored.
///
/// If thread_id identifies a running thread, app-server rejoins that thread and
/// treats a non-empty path as a consistency check against the active rollout path.
/// Empty string path values are treated as absent.
///
/// Prefer using thread_id whenever possible.
pub struct ThreadResumeParams {
    /// Select MCP with true or native web search with false.
    /// If Apps is unavailable or managed settings require standalone search,
    /// Core uses native routing, including its existing hosted fallback.
    /// Omit to use existing routing.
    #[experimental("thread/resume.useSearchMcp")]
    #[ts(optional = nullable)]
    pub use_search_mcp: Option<bool>,
    pub thread_id: String,

    /// [UNSTABLE] FOR CODEX CLOUD - DO NOT USE.
    /// If specified, the thread will be resumed with the provided history
    /// instead of loaded from disk.
    #[experimental("thread/resume.history")]
    #[ts(optional = nullable)]
    pub history: Option<Vec<ResponseItem>>,

    /// [UNSTABLE] Specify the rollout path to resume from.
    /// If specified for a non-running thread, the thread_id param will be ignored.
    /// If thread_id identifies a running thread, the path must match the active
    /// rollout path.
    #[experimental("thread/resume.path")]
    #[serde(
        default,
        deserialize_with = "crate::protocol::serde_helpers::deserialize_empty_path_as_none"
    )]
    #[ts(optional = nullable)]
    pub path: Option<PathBuf>,

    /// Configuration overrides for the resumed thread, if any.
    #[ts(optional = nullable)]
    pub model: Option<String>,
    #[ts(optional = nullable)]
    pub model_provider: Option<String>,
    #[serde(
        default,
        deserialize_with = "crate::protocol::serde_helpers::deserialize_double_option",
        serialize_with = "crate::protocol::serde_helpers::serialize_double_option",
        skip_serializing_if = "Option::is_none"
    )]
    #[ts(optional = nullable)]
    pub service_tier: Option<Option<String>>,
    #[ts(optional = nullable)]
    pub cwd: Option<String>,
    /// Replace the thread's runtime workspace roots. Paths must be absolute.
    #[experimental("thread/resume.runtimeWorkspaceRoots")]
    #[ts(optional = nullable)]
    #[schemars(with = "Option<Vec<codex_utils_absolute_path::AbsolutePathBuf>>")]
    #[ts(as = "Option<Vec<codex_utils_absolute_path::AbsolutePathBuf>>")]
    pub runtime_workspace_roots: Option<Vec<LegacyAppPathString>>,
    #[experimental(nested)]
    #[ts(optional = nullable)]
    pub approval_policy: Option<AskForApproval>,
    /// Override where approval requests are routed for review on this thread
    /// and subsequent turns.
    #[ts(optional = nullable)]
    pub approvals_reviewer: Option<ApprovalsReviewer>,
    #[ts(optional = nullable)]
    pub sandbox: Option<SandboxMode>,
    /// Named profile id for the resumed thread. Cannot be combined with
    /// `sandbox`.
    #[experimental("thread/resume.permissions")]
    #[ts(optional = nullable)]
    pub permissions: Option<String>,
    #[ts(optional = nullable)]
    pub config: Option<HashMap<String, serde_json::Value>>,
    #[ts(optional = nullable)]
    pub base_instructions: Option<String>,
    #[ts(optional = nullable)]
    pub developer_instructions: Option<String>,
    /// @deprecated `friendly` and `pragmatic` no longer select a style.
    /// Changing this does not rewrite the thread's existing instructions.
    #[ts(optional = nullable)]
    pub personality: Option<Personality>,
    /// When true, return only thread metadata and live-resume state without
    /// populating `thread.turns`. This is useful when the client plans to call
    /// `thread/turns/list` immediately after resuming. Full-history hydration
    /// is deprecated for paginated threads; use this with `thread/turns/list`
    /// and `thread/items/list` instead.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub exclude_turns: bool,
    /// When present, include a `thread/turns/list` page in the resume response
    /// so clients can bootstrap recent turns without a second request.
    #[experimental("thread/resume.initialTurnsPage")]
    #[ts(optional = nullable)]
    pub initial_turns_page: Option<ThreadResumeInitialTurnsPageParams>,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS, ExperimentalApi)]
#[serde(rename_all = "camelCase")]
#[schemars(rename = "ThreadResumeResponse")]
#[ts(export_to = "v2/", concrete(Page = Page))]
pub struct ThreadResumeResponse<Page = TurnsPage> {
    pub thread: Thread,
    pub model: String,
    pub model_provider: String,
    pub service_tier: Option<String>,
    /// Saved list of disabled plugin IDs. Does not yet filter plugin capabilities.
    #[serde(default)]
    pub disabled_plugin_ids: Vec<String>,
    #[schemars(with = "codex_utils_absolute_path::AbsolutePathBuf")]
    #[ts(as = "codex_utils_absolute_path::AbsolutePathBuf")]
    pub cwd: LegacyAppPathString,
    /// Thread-scoped runtime workspace roots used to materialize
    /// `:workspace_roots`.
    #[experimental("thread/resume.runtimeWorkspaceRoots")]
    #[serde(default)]
    #[schemars(with = "Vec<codex_utils_absolute_path::AbsolutePathBuf>")]
    #[ts(as = "Vec<codex_utils_absolute_path::AbsolutePathBuf>")]
    pub runtime_workspace_roots: Vec<LegacyAppPathString>,
    /// Environment-native paths to instruction source files currently loaded for this thread.
    #[serde(default)]
    pub instruction_sources: Vec<LegacyAppPathString>,
    #[experimental(nested)]
    pub approval_policy: AskForApproval,
    /// Reviewer currently used for approval requests on this thread.
    pub approvals_reviewer: ApprovalsReviewer,
    /// Legacy sandbox policy retained for compatibility. Experimental clients
    /// should prefer `activePermissionProfile` for profile provenance.
    pub sandbox: SandboxPolicy,
    /// Named or implicit built-in profile that produced the active
    /// permissions, when known.
    #[experimental("thread/resume.activePermissionProfile")]
    #[serde(default)]
    pub active_permission_profile: Option<ActivePermissionProfile>,
    pub reasoning_effort: Option<ReasoningEffort>,
    /// Effective collaboration mode. Absent when resuming from an older server.
    pub collaboration_mode: Option<CollaborationMode>,
    /// @deprecated Always `explicitRequestOnly`. Use `reasoningEffort` for Ultra behavior.
    #[experimental("thread/resume.multiAgentMode")]
    #[serde(default)]
    pub multi_agent_mode: MultiAgentMode,
    /// `thread/turns/list` page returned when requested by `initialTurnsPage`.
    #[experimental("thread/resume.initialTurnsPage")]
    pub initial_turns_page: Option<Page>,
    /// Opaque cursor for hydrating paginated turns backwards.
    ///
    /// Pass this as `cursor` to `thread/turns/list` with
    /// `sortDirection: "desc"`. The first page includes the turn identified by the cursor.
    #[serde(default)]
    pub turns_backwards_cursor: Option<String>,
    /// Opaque cursor for hydrating paginated items backwards.
    ///
    /// Pass this as `cursor` to `thread/items/list` with
    /// `sortDirection: "desc"`. The first page includes the item identified by the cursor.
    #[serde(default)]
    pub items_backwards_cursor: Option<String>,
    /// Opaque revision of the thread's persisted items.
    ///
    /// See `thread/turns/list` for when you can reuse item pages across resume.
    #[serde(default)]
    #[ts(type = "string | null", optional)]
    pub items_revision: Option<String>,
}

impl<Page> ThreadResumeResponse<Page> {
    pub fn map_initial_turns_page<Other>(
        self,
        map: impl FnOnce(Page) -> Other,
    ) -> ThreadResumeResponse<Other> {
        ThreadResumeResponse {
            thread: self.thread,
            model: self.model,
            model_provider: self.model_provider,
            service_tier: self.service_tier,
            disabled_plugin_ids: self.disabled_plugin_ids,
            cwd: self.cwd,
            runtime_workspace_roots: self.runtime_workspace_roots,
            instruction_sources: self.instruction_sources,
            approval_policy: self.approval_policy,
            approvals_reviewer: self.approvals_reviewer,
            sandbox: self.sandbox,
            active_permission_profile: self.active_permission_profile,
            reasoning_effort: self.reasoning_effort,
            collaboration_mode: self.collaboration_mode,
            multi_agent_mode: self.multi_agent_mode,
            initial_turns_page: self.initial_turns_page.map(map),
            turns_backwards_cursor: self.turns_backwards_cursor,
            items_backwards_cursor: self.items_backwards_cursor,
            items_revision: self.items_revision,
        }
    }
}

impl ThreadResumeResponse {
    /// Parses valid absolute instruction source paths and omits malformed legacy values.
    pub fn instruction_source_path_uris(&self) -> Vec<PathUri> {
        instruction_source_path_uris(&self.instruction_sources)
    }
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS, ExperimentalApi)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadResumeInitialTurnsPageParams {
    /// Return a preview of large, successful tool output in settled paginated turns. Fetch full output with `thread/items/read`.
    #[experimental("thread/resume.initialTurnsPage.deferToolOutput")]
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    #[ts(as = "Option<bool>", optional)]
    pub defer_tool_output: bool,
    /// Replace saved user and generated images with references in settled paginated turns.
    #[experimental("thread/resume.initialTurnsPage.deferImages")]
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    #[ts(as = "Option<bool>", optional)]
    pub defer_images: bool,
    /// Optional turn page size.
    #[ts(optional = nullable)]
    pub limit: Option<u32>,
    /// Optional turn pagination direction; defaults to descending.
    #[ts(optional = nullable)]
    pub sort_direction: Option<SortDirection>,
    /// How much item detail to include for each returned turn; defaults to summary.
    #[ts(optional = nullable)]
    pub items_view: Option<TurnItemsView>,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[schemars(rename = "TurnsPage")]
#[ts(export_to = "v2/", concrete(Rows = Rows))]
pub struct TurnsPage<Rows = Vec<Turn>> {
    pub data: Rows,
    pub next_cursor: Option<String>,
    pub backwards_cursor: Option<String>,
}

impl From<ThreadTurnsListResponse> for TurnsPage {
    fn from(response: ThreadTurnsListResponse) -> Self {
        Self {
            data: response.data.into_iter().map(|entry| entry.turn).collect(),
            next_cursor: response.next_cursor,
            backwards_cursor: response.backwards_cursor,
        }
    }
}

#[derive(
    Serialize, Deserialize, Debug, Default, Clone, PartialEq, JsonSchema, TS, ExperimentalApi,
)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
/// There are two ways to fork a thread:
/// 1. By thread_id: load the thread from disk by thread_id and fork it into a new thread.
/// 2. By path: load the thread from disk by path and fork it into a new thread.
///
/// If using a non-empty path, the thread_id param will be ignored.
/// Empty string path values are treated as absent.
///
/// Prefer using thread_id whenever possible.
pub struct ThreadForkParams {
    /// Select MCP with true or native web search with false.
    /// If Apps is unavailable or managed settings require standalone search,
    /// Core uses native routing, including its existing hosted fallback.
    /// Omit to use existing routing.
    #[experimental("thread/fork.useSearchMcp")]
    #[ts(optional = nullable)]
    pub use_search_mcp: Option<bool>,
    pub thread_id: String,

    /// Start from the loaded parent's effective config, tools, environments, and
    /// persisted history to maximize prompt-cache reuse. Requires a loaded,
    /// persisted parent and `ephemeral: true`. Enables `features.reasoning_effort_override`
    /// on the fork. Only `config.thread_unload_delay_secs` may override the inherited
    /// config. Cannot be combined with `path`, `lastTurnId`, or `beforeTurnId`.
    #[experimental("thread/fork.experimentalPredictionMode")]
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub experimental_prediction_mode: bool,

    /// Disable MCP servers in prediction mode when the inherited window uses incremental tools on Responses Lite.
    /// Requires `experimentalPredictionMode: true`.
    #[experimental("thread/fork.experimentalDisablePredictionMcp")]
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub experimental_disable_prediction_mcp: bool,

    /// Optional last turn id to fork through, inclusive.
    ///
    /// When specified, turns after `last_turn_id` are omitted from the fork.
    /// The referenced turn cannot be in progress.
    #[ts(optional = nullable)]
    pub last_turn_id: Option<String>,

    /// Optional turn id to fork before, excluding that turn and all later turns.
    /// Cannot be combined with `last_turn_id`.
    #[experimental("thread/fork.beforeTurnId")]
    #[ts(optional = nullable)]
    pub before_turn_id: Option<String>,

    /// [UNSTABLE] Specify the rollout path to fork from.
    /// If specified, the thread_id param will be ignored.
    #[experimental("thread/fork.path")]
    #[serde(
        default,
        deserialize_with = "crate::protocol::serde_helpers::deserialize_empty_path_as_none"
    )]
    #[ts(optional = nullable)]
    pub path: Option<PathBuf>,

    /// Configuration overrides for the forked thread, if any.
    #[ts(optional = nullable)]
    pub model: Option<String>,
    #[ts(optional = nullable)]
    pub model_provider: Option<String>,
    #[serde(
        default,
        deserialize_with = "crate::protocol::serde_helpers::deserialize_double_option",
        serialize_with = "crate::protocol::serde_helpers::serialize_double_option",
        skip_serializing_if = "Option::is_none"
    )]
    #[ts(optional = nullable)]
    pub service_tier: Option<Option<String>>,
    #[ts(optional = nullable)]
    pub cwd: Option<String>,
    /// Replace the thread's runtime workspace roots. Paths must be absolute.
    #[experimental("thread/fork.runtimeWorkspaceRoots")]
    #[ts(optional = nullable)]
    #[schemars(with = "Option<Vec<codex_utils_absolute_path::AbsolutePathBuf>>")]
    #[ts(as = "Option<Vec<codex_utils_absolute_path::AbsolutePathBuf>>")]
    pub runtime_workspace_roots: Option<Vec<LegacyAppPathString>>,
    #[experimental(nested)]
    #[ts(optional = nullable)]
    pub approval_policy: Option<AskForApproval>,
    /// Override where approval requests are routed for review on this thread
    /// and subsequent turns.
    #[ts(optional = nullable)]
    pub approvals_reviewer: Option<ApprovalsReviewer>,
    #[ts(optional = nullable)]
    pub sandbox: Option<SandboxMode>,
    /// Named profile id for the forked thread. Cannot be combined with
    /// `sandbox`.
    #[experimental("thread/fork.permissions")]
    #[ts(optional = nullable)]
    pub permissions: Option<String>,
    #[ts(optional = nullable)]
    pub config: Option<HashMap<String, serde_json::Value>>,
    #[ts(optional = nullable)]
    pub base_instructions: Option<String>,
    #[ts(optional = nullable)]
    pub developer_instructions: Option<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub ephemeral: bool,
    /// Persist the fork as an attached thread of its resolved source, hidden from ordinary
    /// lists. The source cannot be deleted while attached threads exist. Requires a paginated source and local storage;
    /// incompatible with ephemeral and deferGoalContinuation. Omitted or false creates an ordinary fork.
    #[experimental("thread/fork.attachToSource")]
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub attach_to_source: bool,
    /// Optional client-supplied analytics source classification for this forked thread.
    #[ts(optional = nullable)]
    pub thread_source: Option<ThreadSource>,
    /// When true, return only thread metadata and live fork state without
    /// populating `thread.turns`. This is useful when the client plans to call
    /// `thread/turns/list` immediately after forking. Full-history hydration
    /// is deprecated for paginated threads; use this with `thread/turns/list`
    /// and `thread/items/list` instead.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub exclude_turns: bool,
    /// When true, carry the source thread's current goal into the fork without
    /// starting its initial automatic continuation. The next explicit turn owns
    /// the goal lifecycle, and normal automatic continuation resumes after it.
    #[experimental("thread/fork.deferGoalContinuation")]
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub defer_goal_continuation: bool,
}

/// Fork a saved thread using its settings and wait for an explicit turn.
#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[ts(export_to = "v2/")]
pub struct ThreadForkWithParentSettingsParams {
    pub thread_id: String,
    #[ts(optional = nullable)]
    pub model: Option<String>,
    #[ts(optional = nullable)]
    pub effort: Option<ReasoningEffort>,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS, ExperimentalApi)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadForkResponse {
    pub thread: Thread,
    pub model: String,
    pub model_provider: String,
    pub service_tier: Option<String>,
    /// Saved list of disabled plugin IDs. Does not yet filter plugin capabilities.
    #[serde(default)]
    pub disabled_plugin_ids: Vec<String>,
    #[schemars(with = "codex_utils_absolute_path::AbsolutePathBuf")]
    #[ts(as = "codex_utils_absolute_path::AbsolutePathBuf")]
    pub cwd: LegacyAppPathString,
    /// Thread-scoped runtime workspace roots used to materialize
    /// `:workspace_roots`.
    #[experimental("thread/fork.runtimeWorkspaceRoots")]
    #[serde(default)]
    #[schemars(with = "Vec<codex_utils_absolute_path::AbsolutePathBuf>")]
    #[ts(as = "Vec<codex_utils_absolute_path::AbsolutePathBuf>")]
    pub runtime_workspace_roots: Vec<LegacyAppPathString>,
    /// Environment-native paths to instruction source files currently loaded for this thread.
    #[serde(default)]
    pub instruction_sources: Vec<LegacyAppPathString>,
    #[experimental(nested)]
    pub approval_policy: AskForApproval,
    /// Reviewer currently used for approval requests on this thread.
    pub approvals_reviewer: ApprovalsReviewer,
    /// Legacy sandbox policy retained for compatibility. Experimental clients
    /// should prefer `activePermissionProfile` for profile provenance.
    pub sandbox: SandboxPolicy,
    /// Named or implicit built-in profile that produced the active
    /// permissions, when known.
    #[experimental("thread/fork.activePermissionProfile")]
    #[serde(default)]
    pub active_permission_profile: Option<ActivePermissionProfile>,
    pub reasoning_effort: Option<ReasoningEffort>,
    /// @deprecated Always `explicitRequestOnly`. Use `reasoningEffort` for Ultra behavior.
    #[experimental("thread/fork.multiAgentMode")]
    #[serde(default)]
    pub multi_agent_mode: MultiAgentMode,
}

impl ThreadForkResponse {
    /// Parses valid absolute instruction source paths and omits malformed legacy values.
    pub fn instruction_source_path_uris(&self) -> Vec<PathUri> {
        instruction_source_path_uris(&self.instruction_sources)
    }
}

fn instruction_source_path_uris(sources: &[LegacyAppPathString]) -> Vec<PathUri> {
    // Instruction sources are advisory diagnostics. Warn and fail open so a malformed legacy
    // path cannot fail thread start, resume, or fork.
    sources
        .iter()
        .filter_map(|source| {
            source.to_inferred_path_uri().or_else(|| {
                tracing::warn!(
                    path = source.as_str(),
                    "ignoring invalid instruction source path from app-server"
                );
                None
            })
        })
        .collect()
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadArchiveParams {
    pub thread_id: String,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadArchiveResponse {}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS, ExperimentalApi)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadDeleteParams {
    pub thread_id: String,
    /// Verified saved TUI side chats to include in the same deletion.
    #[experimental("thread/delete.savedSideChatIds")]
    #[ts(optional = nullable)]
    pub saved_side_chat_ids: Option<Vec<String>>,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadDeleteResponse {}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadUnsubscribeParams {
    pub thread_id: String,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadUnsubscribeResponse {
    pub status: ThreadUnsubscribeStatus,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, Eq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub enum ThreadUnsubscribeStatus {
    NotLoaded,
    NotSubscribed,
    Unsubscribed,
}

/// Parameters for `thread/increment_elicitation`.
#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadIncrementElicitationParams {
    /// Thread whose out-of-band elicitation counter should be incremented.
    pub thread_id: String,
}

/// Response for `thread/increment_elicitation`.
#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadIncrementElicitationResponse {
    /// Current out-of-band elicitation count after the increment.
    pub count: i64,
    /// Whether timeout accounting is paused after applying the increment.
    pub paused: bool,
}

/// Parameters for `thread/decrement_elicitation`.
#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadDecrementElicitationParams {
    /// Thread whose out-of-band elicitation counter should be decremented.
    pub thread_id: String,
}

/// Response for `thread/decrement_elicitation`.
#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadDecrementElicitationResponse {
    /// Current out-of-band elicitation count after the decrement.
    pub count: i64,
    /// Whether timeout accounting remains paused after applying the decrement.
    pub paused: bool,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadSetNameParams {
    pub thread_id: String,
    pub name: String,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadUnarchiveParams {
    pub thread_id: String,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadSetNameResponse {}

v2_enum_from_core! {
    pub enum ThreadGoalStatus from CoreThreadGoalStatus {
        Active,
        Paused,
        Blocked,
        UsageLimited,
        BudgetLimited,
        Complete,
    }
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadGoal {
    pub thread_id: String,
    pub objective: String,
    pub status: ThreadGoalStatus,
    #[ts(type = "number | null")]
    pub token_budget: Option<i64>,
    #[ts(type = "number")]
    pub tokens_used: i64,
    #[ts(type = "number")]
    pub time_used_seconds: i64,
    #[ts(type = "number")]
    pub created_at: i64,
    #[ts(type = "number")]
    pub updated_at: i64,
}

impl From<codex_protocol::protocol::ThreadGoal> for ThreadGoal {
    fn from(value: codex_protocol::protocol::ThreadGoal) -> Self {
        Self {
            thread_id: value.thread_id.to_string(),
            objective: value.objective,
            status: value.status.into(),
            token_budget: value.token_budget,
            tokens_used: value.tokens_used,
            time_used_seconds: value.time_used_seconds,
            created_at: value.created_at,
            updated_at: value.updated_at,
        }
    }
}

/// Distinguishes explicit user actions from automatic goal lifecycle mutations.
#[derive(Serialize, Deserialize, Debug, Clone, Copy, PartialEq, Eq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub enum ThreadGoalMutationOrigin {
    User,
    Automatic,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, Default, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadGoalSetParams {
    pub thread_id: String,
    /// Missing provenance does not supply user authorization.
    #[ts(optional = nullable)]
    pub origin: Option<ThreadGoalMutationOrigin>,
    #[ts(optional = nullable)]
    pub objective: Option<String>,
    #[ts(optional = nullable)]
    pub status: Option<ThreadGoalStatus>,
    #[serde(
        default,
        deserialize_with = "crate::protocol::serde_helpers::deserialize_double_option",
        serialize_with = "crate::protocol::serde_helpers::serialize_double_option",
        skip_serializing_if = "Option::is_none"
    )]
    #[ts(optional = nullable, type = "number | null")]
    pub token_budget: Option<Option<i64>>,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadGoalSetResponse {
    pub goal: ThreadGoal,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadGoalGetParams {
    pub thread_id: String,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadGoalGetResponse {
    pub goal: Option<ThreadGoal>,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadGoalClearParams {
    pub thread_id: String,
    /// Missing provenance does not supply user authorization.
    #[ts(optional = nullable)]
    pub origin: Option<ThreadGoalMutationOrigin>,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadGoalClearResponse {
    pub cleared: bool,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS, ExperimentalApi)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct QueuedSubmission {
    pub id: String,
    pub input: Vec<UserInput>,
    pub client_user_message_id: String,
    /// Metadata retained with this input, including across reconnect and restoration.
    pub responsesapi_client_metadata: Option<HashMap<String, String>>,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadQueueAddParams {
    pub thread_id: String,
    pub input: Vec<UserInput>,
    pub client_user_message_id: String,
    /// ResponsesAPI metadata captured from the client submitting this input.
    #[ts(optional = nullable)]
    pub responsesapi_client_metadata: Option<HashMap<String, String>>,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadQueueAddResponse {
    pub queued_submission: QueuedSubmission,
}

/// Store one file on the selected thread's host before queuing its path.
#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadQueueUploadFileParams {
    pub thread_id: String,
    pub name: String,
    pub data_base64: String,
}

impl ThreadQueueUploadFileParams {
    /// Leaves room for base64 and the request envelope in a plain 16 MiB frame.
    pub const MAX_FILE_BYTES: usize = 12_000_000;
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadQueueUploadFileResponse {
    /// Absolute path on the app-server host, using that host's path syntax.
    pub path: String,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadQueueListParams {
    pub thread_id: String,
    /// Observe changes to this queue on this connection during a managed restart.
    /// Listing a different queue with this flag replaces the prior observation.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub watch_during_drain: bool,
    /// Opaque pagination cursor returned by a previous call.
    #[ts(optional = nullable)]
    pub cursor: Option<String>,
    /// Optional page size; defaults to the standard thread-list page size.
    #[ts(optional = nullable)]
    pub limit: Option<u32>,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadQueueListResponse {
    pub data: Vec<QueuedSubmission>,
    /// Whether updates can atomically require the original queued input.
    #[serde(default)]
    pub supports_expected_input: bool,
    /// Opaque cursor for the next page, or `null` when no submissions remain.
    pub next_cursor: Option<String>,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadQueueReadParams {
    pub thread_id: String,
    pub queued_submission_id: String,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadQueueReadResponse {
    pub queued_submission: QueuedSubmission,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadQueueReadTextResponse {
    pub queued_submission: QueuedSubmissionText,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct QueuedSubmissionText {
    pub id: String,
    /// One display string per input part, without attachment contents or paths.
    pub parts: Vec<String>,
}

impl From<QueuedSubmission> for QueuedSubmissionText {
    fn from(row: QueuedSubmission) -> Self {
        Self {
            id: row.id,
            parts: row
                .input
                .into_iter()
                .map(|input| match input {
                    UserInput::Text { text, .. } => text,
                    UserInput::Image { .. } | UserInput::LocalImage { .. } => "[Image]".to_owned(),
                    UserInput::Audio { .. } | UserInput::LocalAudio { .. } => "[Audio]".to_owned(),
                    UserInput::Skill { name, .. } | UserInput::Mention { name, .. } => name,
                })
                .collect(),
        }
    }
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadQueueListTextParams {
    #[serde(flatten)]
    pub page: ThreadQueueListParams,
    /// Display uploaded filenames instead of paths for plain text file references.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub attachment_names: bool,
    /// Return submission IDs with empty parts instead of rendering queued input.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub ids_only: bool,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadQueueListTextResponse {
    pub data: Vec<QueuedSubmissionText>,
    pub next_cursor: Option<String>,
}

impl From<ThreadQueueListResponse> for ThreadQueueListTextResponse {
    fn from(page: ThreadQueueListResponse) -> Self {
        Self {
            data: page.data.into_iter().map(Into::into).collect(),
            next_cursor: page.next_cursor,
        }
    }
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadQueueUpdateParams {
    pub thread_id: String,
    pub queued_submission_id: String,
    pub input: Vec<UserInput>,
    /// If supplied, update only while the stored input still matches these parts.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub expected_input: Option<Vec<UserInput>>,
    /// Non-empty metadata replaces the input's metadata; omission or an empty map preserves it.
    #[ts(optional = nullable)]
    pub responsesapi_client_metadata: Option<HashMap<String, String>>,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadQueueUpdateResponse {
    pub queued_submission: QueuedSubmission,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadQueueReadRevisionResponse {
    /// Opaque revision of this pending submission.
    pub revision: String,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadQueueUpdateTextParams {
    pub thread_id: String,
    pub queued_submission_id: String,
    pub expected_revision: String,
    /// One-based editable text part. Omit when the submission contains exactly one.
    #[ts(optional = nullable)]
    pub part: Option<u32>,
    pub text: String,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadQueueUpdateTextResponse {
    /// False when the selected text already matched.
    pub changed: bool,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadQueueDeleteParams {
    pub thread_id: String,
    pub queued_submission_id: String,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadQueueDeleteResponse {
    pub deleted: bool,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadQueueReorderParams {
    pub thread_id: String,
    pub queued_submission_ids: Vec<String>,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadQueueReorderResponse {}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadQueueListPreviewResponse {
    /// Queue rows with inline image/audio URLs omitted and a full-input revision on those rows.
    pub data: Vec<JsonValue>,
    pub supports_expected_input: bool,
    pub next_cursor: Option<String>,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadQueueStartParams {
    pub thread_id: String,
    #[ts(optional = nullable)]
    pub queued_submission_id: Option<String>,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadQueueStartResponse {
    pub turn: Turn,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS, ExperimentalApi)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadMetadataUpdateParams {
    pub thread_id: String,
    /// Omit to leave the project unchanged, use an empty string to clear it,
    /// or provide an existing project ID to assign it.
    #[experimental("thread/metadata/update.projectId")]
    #[ts(optional = nullable)]
    pub project_id: Option<String>,
    /// Patch the stored Git metadata for this thread.
    /// Omit a field to leave it unchanged, set it to `null` to clear it, or
    /// provide a string to replace the stored value.
    #[ts(optional = nullable)]
    pub git_info: Option<ThreadMetadataGitInfoUpdateParams>,
    /// Save the client's Daybreak choice for this persistent thread.
    /// Omitted or null leaves it unchanged. This does not select a turn's
    /// `cyberAccessProgram` or grant access.
    #[experimental("thread/metadata/update.daybreakEnabled")]
    #[ts(optional = nullable)]
    pub daybreak_enabled: Option<bool>,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadMetadataGitInfoUpdateParams {
    /// Omit to leave the stored commit unchanged, set to `null` to clear it,
    /// or provide a non-empty string to replace it.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        serialize_with = "crate::protocol::serde_helpers::serialize_double_option",
        deserialize_with = "crate::protocol::serde_helpers::deserialize_double_option"
    )]
    #[ts(optional = nullable, type = "string | null")]
    pub sha: Option<Option<String>>,
    /// Omit to leave the stored branch unchanged, set to `null` to clear it,
    /// or provide a non-empty string to replace it.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        serialize_with = "crate::protocol::serde_helpers::serialize_double_option",
        deserialize_with = "crate::protocol::serde_helpers::deserialize_double_option"
    )]
    #[ts(optional = nullable, type = "string | null")]
    pub branch: Option<Option<String>>,
    /// Omit to leave the stored origin URL unchanged, set to `null` to clear it,
    /// or provide a non-empty string to replace it.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        serialize_with = "crate::protocol::serde_helpers::serialize_double_option",
        deserialize_with = "crate::protocol::serde_helpers::deserialize_double_option"
    )]
    #[ts(optional = nullable, type = "string | null")]
    pub origin_url: Option<Option<String>>,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadMetadataUpdateResponse {
    pub thread: Thread,
}

/// Parameters for moving a thread within a server-owned section ordering.
#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadSectionMoveParams {
    /// Thread to move into, within, or out of a section.
    pub thread_id: String,
    /// Destination section, or `null` to remove the thread from its section.
    #[serde(deserialize_with = "Option::deserialize")]
    #[schemars(
        required,
        schema_with = "crate::protocol::serde_helpers::nullable_string_schema"
    )]
    #[ts(type = "string | null")]
    pub section_id: Option<String>,
    /// Existing thread to insert before; omission or null appends to the section.
    #[ts(optional = nullable)]
    pub before_thread_id: Option<String>,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadSectionMoveResponse {}

/// Broadcast after a successful move into, within, or out of a section.
#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, Eq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadSectionChangedNotification {
    pub thread_id: String,
    /// Destination section, or `null` when the thread was removed from its section.
    #[schemars(
        required,
        schema_with = "crate::protocol::serde_helpers::nullable_string_schema"
    )]
    pub section_id: Option<String>,
}

#[derive(Serialize, Deserialize, Debug, Clone, Copy, PartialEq, Eq, JsonSchema, TS)]
#[serde(rename_all = "lowercase")]
#[ts(rename_all = "lowercase")]
pub enum ThreadMemoryMode {
    Enabled,
    Disabled,
}

impl ThreadMemoryMode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Enabled => "enabled",
            Self::Disabled => "disabled",
        }
    }

    pub fn to_core(self) -> codex_protocol::protocol::ThreadMemoryMode {
        match self {
            Self::Enabled => codex_protocol::protocol::ThreadMemoryMode::Enabled,
            Self::Disabled => codex_protocol::protocol::ThreadMemoryMode::Disabled,
        }
    }
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadMemoryModeSetParams {
    pub thread_id: String,
    pub mode: ThreadMemoryMode,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadMemoryModeSetResponse {}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct MemoryResetResponse {}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadUnarchiveResponse {
    pub thread: Thread,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadCompactStartParams {
    pub thread_id: String,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadCompactStartResponse {}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadShellCommandParams {
    pub thread_id: String,
    /// Shell command string evaluated by the thread's configured shell.
    /// Unlike `command/exec`, this intentionally preserves shell syntax
    /// such as pipes, redirects, and quoting. This runs unsandboxed with full
    /// access rather than inheriting the thread sandbox policy.
    pub command: String,
    /// Maximum execution time in milliseconds. Defaults to one hour when omitted
    /// or null. Must be non-negative; zero requests an immediate timeout, not
    /// unlimited execution. Does not affect the immediate RPC acknowledgement.
    #[ts(type = "number | null")]
    #[ts(optional = nullable)]
    pub timeout_ms: Option<i64>,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadShellCommandResponse {}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadApproveGuardianDeniedActionParams {
    pub thread_id: String,
    /// Serialized `codex_protocol::protocol::GuardianAssessmentEvent`.
    pub event: JsonValue,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadApproveGuardianDeniedActionResponse {}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadBackgroundTerminalsCleanParams {
    pub thread_id: String,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadBackgroundTerminalsCleanResponse {}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadBackgroundTerminalsListParams {
    pub thread_id: String,
    /// Opaque pagination cursor returned by a previous call.
    #[ts(optional = nullable)]
    pub cursor: Option<String>,
    /// Optional page size.
    #[ts(optional = nullable)]
    pub limit: Option<u32>,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadBackgroundTerminal {
    pub item_id: String,
    pub process_id: String,
    pub command: String,
    pub cwd: LegacyAppPathString,
    pub os_pid: Option<u32>,
    pub cpu_percent: Option<f64>,
    pub rss_kb: Option<u64>,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadBackgroundTerminalsListResponse {
    pub data: Vec<ThreadBackgroundTerminal>,
    /// Opaque cursor to pass to the next call to continue after the last item.
    /// If None, there are no more items to return.
    pub next_cursor: Option<String>,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadBackgroundTerminalsTerminateParams {
    pub thread_id: String,
    pub process_id: String,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadBackgroundTerminalsTerminateResponse {
    pub terminated: bool,
}

/// Replace a paginated thread's durable history with the prefix before one turn.
///
/// This only changes persisted conversation history. It does not revert local file changes.
#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadRevertParams {
    pub thread_id: String,
    /// Turn excluded from the replacement history, together with every later turn.
    pub before_turn_id: String,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadRevertResponse {
    /// Updated loaded thread metadata. `turns` is always empty; hydrate retained history through
    /// `thread/turns/list`.
    pub thread: Thread,
    /// Opaque cursor for hydrating paginated turns backwards.
    ///
    /// Pass this as `cursor` to `thread/turns/list` with
    /// `sortDirection: "desc"`. The first page includes the turn identified by the cursor.
    pub turns_backwards_cursor: Option<String>,
    /// Opaque cursor for hydrating paginated items backwards.
    ///
    /// Pass this as `cursor` to `thread/items/list` with
    /// `sortDirection: "desc"`. The first page includes the item identified by the cursor.
    pub items_backwards_cursor: Option<String>,
}

/// Parameters for listing independently persisted thread sections.
#[derive(Serialize, Deserialize, Debug, Clone, Default, PartialEq, Eq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadSectionListParams {
    /// Opaque pagination cursor returned by a previous call.
    #[ts(optional = nullable)]
    pub cursor: Option<String>,
    /// Maximum number of sections to return.
    #[ts(optional = nullable)]
    pub limit: Option<u32>,
}

/// One page of independently persisted thread sections.
#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, Eq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadSectionListResponse {
    pub data: Vec<ThreadSection>,
    /// Opaque cursor for the next page, or `null` when no sections remain.
    pub next_cursor: Option<String>,
}

/// Parameters for creating an independently persisted thread section.
#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, Eq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadSectionCreateParams {
    /// The user-visible name of the section.
    pub name: String,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub appearance: Option<ThreadSectionAppearance>,
}

/// The independently persisted section created by the server.
#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, Eq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadSectionCreateResponse {
    pub section: ThreadSection,
}

/// Parameters for updating an independently persisted thread section.
#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, Eq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadSectionUpdateParams {
    /// The stable, server-generated identity of the section to update.
    pub section_id: String,
    /// The updated user-visible name of the section.
    pub name: String,
    /// Omit to preserve appearance, use `null` to clear it, or provide a replacement.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        serialize_with = "crate::protocol::serde_helpers::serialize_double_option",
        deserialize_with = "crate::protocol::serde_helpers::deserialize_double_option"
    )]
    #[schemars(with = "Option<ThreadSectionAppearance>")]
    #[ts(optional = nullable, as = "Option<ThreadSectionAppearance>")]
    pub appearance: Option<Option<ThreadSectionAppearance>>,
}

/// The independently persisted section after its name is updated.
#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, Eq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadSectionUpdateResponse {
    pub section: ThreadSection,
}

/// Parameters for deleting an independently persisted thread section.
#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, Eq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadSectionDeleteParams {
    /// The stable, server-generated identity of the section to delete.
    pub section_id: String,
}

/// Successful deletion does not return additional section data.
#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, Eq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadSectionDeleteResponse {}

#[derive(
    Serialize, Deserialize, Debug, Default, Clone, PartialEq, JsonSchema, TS, ExperimentalApi,
)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadListParams {
    /// Include persistent attached threads when searching by title or listing specific IDs.
    #[experimental("thread/list.includeAttachedThreads")]
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub include_attached_threads: bool,
    /// Show local history visible to the current ChatGPT account. Defaults to false.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub current_account_only: bool,
    /// Opaque pagination cursor returned by a previous call.
    #[ts(optional = nullable)]
    pub cursor: Option<String>,
    /// Optional page size; defaults to a reasonable server-side value.
    #[ts(optional = nullable)]
    pub limit: Option<u32>,
    /// Restrict results to up to 100 thread IDs before pagination. Omit or send null
    /// for unrestricted results. An empty list matches nothing. Exclusions still apply.
    /// Repeat the same IDs on each page. The local store uses indexed metadata for this filter.
    #[ts(optional = nullable)]
    pub included_thread_ids: Option<Vec<String>>,
    /// Thread IDs to exclude before applying the result limit. Up to 100
    /// entries; invalid IDs or a larger list are rejected, never truncated.
    /// Send the same exclusions on each page. Omitted, null, or empty means no exclusions.
    #[ts(optional = nullable)]
    pub excluded_thread_ids: Option<Vec<String>>,
    /// Include threads updated at or after this Unix timestamp in whole seconds.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable, type = "number | null")]
    pub updated_since: Option<i64>,
    /// Include threads updated before this Unix timestamp in whole seconds.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable, type = "number | null")]
    pub updated_before: Option<i64>,
    /// Include threads created at or after this Unix timestamp in whole seconds.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable, type = "number | null")]
    pub created_since: Option<i64>,
    /// Include threads created before this Unix timestamp in whole seconds.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable, type = "number | null")]
    pub created_before: Option<i64>,
    /// Return only sessions whose recorded Git branch exactly matches this name.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub git_branch: Option<String>,
    /// Optional sort key; defaults to created_at.
    #[ts(optional = nullable)]
    pub sort_key: Option<ThreadSortKey>,
    /// Optional sort direction; defaults to descending (newest first).
    #[ts(optional = nullable)]
    pub sort_direction: Option<SortDirection>,
    /// Optional provider filter; when set, only sessions recorded under these
    /// providers are returned. When present but empty, includes all providers.
    #[ts(optional = nullable)]
    pub model_providers: Option<Vec<String>>,
    /// Optional source filter; when set, only sessions from these source kinds
    /// are returned. When omitted or empty, defaults to interactive sources.
    #[ts(optional = nullable)]
    pub source_kinds: Option<Vec<ThreadSourceKind>>,
    /// Optional originator allowlist, matching any supplied value exactly.
    /// Supported by hosted backends only; the local app-server rejects a nonempty list.
    /// Omitted or empty lists leave originators unrestricted.
    #[ts(optional = nullable)]
    pub originators: Option<Vec<String>>,
    /// Optional archived filter; when set to true, only archived threads are returned.
    /// If false or null, only non-archived threads are returned.
    #[ts(optional = nullable)]
    pub archived: Option<bool>,
    /// Omit to include every section, set to `null` for unsectioned threads,
    /// or provide a section ID to return only threads in that section.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        serialize_with = "crate::protocol::serde_helpers::serialize_double_option",
        deserialize_with = "crate::protocol::serde_helpers::deserialize_double_option"
    )]
    #[ts(optional = nullable, type = "string | null")]
    pub section_id: Option<Option<String>>,
    /// Omit to include every project, set to null for unassigned threads,
    /// or provide a project ID to return only threads in that project.
    #[experimental("thread/list.projectId")]
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        serialize_with = "crate::protocol::serde_helpers::serialize_double_option",
        deserialize_with = "crate::protocol::serde_helpers::deserialize_double_option"
    )]
    #[ts(optional = nullable, type = "string | null")]
    pub project_id: Option<Option<String>>,
    /// Optional cwd filter or filters; when set, only threads whose session cwd
    /// exactly matches one of these paths are returned.
    #[ts(optional = nullable, type = "string | Array<string> | null")]
    pub cwd: Option<ThreadListCwdFilter>,
    /// If true, the local store returns indexed metadata without scanning JSONL rollouts
    /// for repairs. Requests with `includedThreadIds` always use indexed metadata.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub use_state_db_only: bool,
    /// Optional substring filter for the extracted thread title.
    #[ts(optional = nullable)]
    pub search_term: Option<String>,
    /// Optional direct parent thread filter. Mutually exclusive with `ancestorThreadId`.
    #[experimental("thread/list.parentThreadId")]
    #[ts(optional = nullable)]
    pub parent_thread_id: Option<String>,
    /// Return spawned descendants of any requested ancestor, excluding the ancestors themselves.
    /// Accepts one ID or up to 100 IDs. An empty list matches no threads.
    /// Mutually exclusive with `parentThreadId` and `attachedToThreadId`.
    #[experimental("thread/list.ancestorThreadId")]
    #[schemars(default, schema_with = "ThreadListParentFilter::nullable_schema")]
    #[ts(optional = nullable, type = "string | Array<string> | null")]
    pub ancestor_thread_id: Option<ThreadListParentFilter>,
    /// Return persistent threads attached to any of the given parents, including empty threads.
    /// Accepts one parent ID or up to 100 parent IDs. An empty list matches no threads.
    /// Mutually exclusive with parentThreadId and ancestorThreadId.
    /// Omitting this filter keeps attached threads hidden from ordinary listings.
    #[experimental("thread/list.attachedToThreadId")]
    #[schemars(default, schema_with = "ThreadListParentFilter::nullable_schema")]
    #[ts(optional = nullable, type = "string | Array<string> | null")]
    pub attached_to_thread_id: Option<ThreadListAttachedParentFilter>,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadSearchParams {
    /// Limit content search to these thread IDs before paging, up to 100. An empty list matches nothing.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub included_thread_ids: Option<Vec<String>>,
    /// Include persistent threads attached to a parent in search results.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub include_attached_threads: bool,
    /// Show local history visible to the current ChatGPT account. Defaults to false.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub current_account_only: bool,
    /// Opaque pagination cursor returned by a previous call.
    #[ts(optional = nullable)]
    pub cursor: Option<String>,
    /// Optional page size; defaults to a reasonable server-side value.
    #[ts(optional = nullable)]
    pub limit: Option<u32>,
    /// Include threads updated at or after this Unix timestamp in whole seconds.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable, type = "number | null")]
    pub updated_since: Option<i64>,
    /// Include threads updated before this Unix timestamp in whole seconds.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable, type = "number | null")]
    pub updated_before: Option<i64>,
    /// Include threads created at or after this Unix timestamp in whole seconds.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable, type = "number | null")]
    pub created_since: Option<i64>,
    /// Include threads created before this Unix timestamp in whole seconds.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable, type = "number | null")]
    pub created_before: Option<i64>,
    /// Return only sessions whose recorded Git branch exactly matches this name.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub git_branch: Option<String>,
    /// Optional sort key; defaults to created_at.
    #[ts(optional = nullable)]
    pub sort_key: Option<ThreadSearchSortKey>,
    /// Optional sort direction; defaults to descending (newest first).
    #[ts(optional = nullable)]
    pub sort_direction: Option<SortDirection>,
    /// Match these exact model provider IDs. Omitted or empty includes every provider.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub model_providers: Option<Vec<String>>,
    /// Optional source filter; when set, only sessions from these source kinds
    /// are returned. When omitted or empty, defaults to interactive sources.
    #[ts(optional = nullable)]
    pub source_kinds: Option<Vec<ThreadSourceKind>>,
    /// Optional archived filter; when set to true, only archived threads are returned.
    /// If false or null, only non-archived threads are returned.
    #[ts(optional = nullable)]
    pub archived: Option<bool>,
    /// Optional cwd filter or filters; when set, only threads whose session cwd
    /// exactly matches one of these paths are returned.
    #[ts(optional = nullable, type = "string | Array<string> | null")]
    pub cwd: Option<ThreadListCwdFilter>,
    /// Match only visible messages from this author.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub role: Option<ThreadSearchRole>,
    /// Required substring/full-text query. `thread/search/stream` limits this to 65,536
    /// UTF-8 bytes after trimming surrounding whitespace.
    pub search_term: String,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, Eq, JsonSchema)]
#[serde(untagged)]
pub enum ThreadListCwdFilter {
    One(String),
    Many(Vec<String>),
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, Eq, JsonSchema)]
#[serde(untagged)]
pub enum ThreadListParentFilter {
    One(String),
    Many(Vec<String>),
}

pub type ThreadListAttachedParentFilter = ThreadListParentFilter;

impl From<String> for ThreadListParentFilter {
    fn from(id: String) -> Self {
        Self::One(id)
    }
}

#[cfg(test)]
impl ThreadListParentFilter {
    fn nullable_schema(
        generator: &mut schemars::r#gen::SchemaGenerator,
    ) -> schemars::schema::Schema {
        let mut schema = Self::json_schema(generator).into_object();
        schema
            .subschemas()
            .any_of
            .get_or_insert_with(Vec::new)
            .push(<()>::json_schema(generator));
        schema.into()
    }
}

#[derive(Serialize, Deserialize, Debug, Clone, Copy, PartialEq, Eq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(rename_all = "camelCase", export_to = "v2/")]
pub enum ThreadSourceKind {
    // The default interactive scope can also be combined with explicit sources.
    Interactive,
    Cli,
    #[serde(rename = "vscode")]
    #[ts(rename = "vscode")]
    VsCode,
    Exec,
    AppServer,
    SubAgent,
    SubAgentReview,
    SubAgentCompact,
    SubAgentThreadSpawn,
    SubAgentOther,
    Unknown,
}

#[derive(Serialize, Deserialize, Debug, Clone, Copy, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export_to = "v2/")]
pub enum ThreadSortKey {
    CreatedAt,
    UpdatedAt,
    RecencyAt,
    SectionPosition,
}

#[derive(Serialize, Deserialize, Debug, Clone, Copy, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export_to = "v2/")]
pub enum ThreadSearchSortKey {
    CreatedAt,
    UpdatedAt,
    RecencyAt,
}

#[derive(Serialize, Deserialize, Debug, Clone, Copy, PartialEq, Eq, JsonSchema, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export_to = "v2/")]
pub enum SortDirection {
    Asc,
    Desc,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS, ExperimentalApi)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadListResponse {
    /// True when this page applied the requested nonempty provider filter.
    #[experimental("thread/list.modelProviderFilterApplied")]
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub model_provider_filter_applied: bool,
    pub data: Vec<Thread>,
    /// Millisecond creation times keyed by thread ID, for merging creation-ordered pages.
    #[experimental("thread/list.creationTimesMs")]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub creation_times_ms: Option<HashMap<String, i64>>,
    /// Local receipts for eligible threads on this page, keyed by thread ID.
    /// Null means durable read state is unavailable; an absent key means that row is ineligible.
    #[experimental("thread/list.readStates")]
    pub read_states: Option<HashMap<String, ThreadReadState>>,
    /// Opaque cursor to pass to the next call to continue after the last item.
    /// if None, there are no more items to return.
    pub next_cursor: Option<String>,
    /// Opaque cursor to pass as `cursor` when reversing `sortDirection`.
    /// This is only populated when the page contains at least one thread.
    /// Use it with the opposite `sortDirection`; for timestamp sorts it anchors
    /// at the start of the page timestamp so same-second updates are not skipped.
    pub backwards_cursor: Option<String>,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadListCompressedParams {
    #[serde(flatten)]
    pub list: ThreadListParams,
    /// Maximum decoded JSON bytes for the complete page, including its metadata and cursors.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub max_page_bytes: Option<u32>,
    /// Return the full page when its first row does not fit the byte limit. Defaults to false.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub allow_oversized_first_page: Option<bool>,
    /// Set to false to receive ordinary JSON. Defaults to true.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub allow_gzip: Option<bool>,
}

/// A catalog page, optionally encoded as gzip-compressed UTF-8 JSON.
#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(untagged, rename_all_fields = "camelCase")]
#[ts(export_to = "v2/")]
pub enum ThreadListCompressedResponse {
    /// The first row exceeds the budget. Retry the same query without a byte limit.
    Deferred {
        #[serde(rename = "webCatalogDeferred")]
        #[ts(rename = "webCatalogDeferred")]
        web_catalog_deferred: bool,
    },
    Page(#[schemars(schema_with = "ThreadListResponse::json_schema")] ThreadListResponse),
    Gzip {
        #[serde(rename = "decodedBytes")]
        #[ts(rename = "decodedBytes")]
        decoded_bytes: u32,
        #[serde(rename = "webCatalogGzip")]
        #[ts(rename = "webCatalogGzip")]
        web_catalog_gzip: String,
    },
}

/// Live turn state for counting saved side chats.
#[derive(Serialize, Deserialize, Debug, Clone, Copy, PartialEq, Eq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub enum SideChatCountStatus {
    Working,
    Idle,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadSideChatCountParams {
    #[serde(flatten)]
    #[ts(flatten)]
    pub list: ThreadListParams,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub status: Option<SideChatCountStatus>,
}

impl ThreadSideChatCountParams {
    /// Verify one saved side chat in its active-account parent's catalog.
    pub fn for_link(main: String, side: String) -> Self {
        Self {
            list: ThreadListParams {
                current_account_only: true,
                archived: Some(false),
                use_state_db_only: true,
                model_providers: Some(Vec::new()),
                included_thread_ids: Some(vec![side]),
                limit: Some(1),
                attached_to_thread_id: Some(ThreadListAttachedParentFilter::One(main)),
                ..Default::default()
            },
            status: None,
        }
    }
}

/// Number of distinct saved sessions matching the supplied filters and limit.
#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadSavedCountResponse {
    /// True when the requested message author filter was applied.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    #[ts(optional, as = "Option<bool>")]
    pub role_filter_applied: bool,
    #[ts(type = "number")]
    pub count: u64,
}

/// A forward catalog page of saved session IDs in the requested scope.
#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, Eq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadSavedIdsResponse {
    /// True when the requested message author filter was applied.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    #[ts(optional, as = "Option<bool>")]
    pub role_filter_applied: bool,
    /// True when this page applied the requested nonempty provider filter.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub model_provider_filter_applied: bool,
    /// IDs in catalog order. A page of excluded children or sources can have no IDs.
    pub ids: Vec<String>,
    /// Continue after the underlying catalog page, even if `ids` is empty.
    pub next_cursor: Option<String>,
}

impl ThreadSavedIdsResponse {
    /// Maximum underlying catalog page when listing IDs without full session records.
    pub const MAX_LIST_LIMIT: u32 = 1024;
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadSearchResult {
    pub thread: Thread,
    pub snippet: String,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadSearchResponse {
    /// True when the requested message author filter was applied.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    #[ts(optional, as = "Option<bool>")]
    pub role_filter_applied: bool,
    /// True when this page applied the requested nonempty provider filter.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub model_provider_filter_applied: bool,
    /// True when the server applied the requested working-directory filter.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub cwd_filter_applied: bool,
    pub data: Vec<ThreadSearchResult>,
    /// Opaque cursor to pass to the next call to continue after the last item.
    /// if None, there are no more items to return.
    pub next_cursor: Option<String>,
    /// Opaque cursor to pass as `cursor` when reversing `sortDirection`.
    /// This is only populated when the page contains at least one thread.
    /// Use it with the opposite `sortDirection`; for timestamp sorts it anchors
    /// at the start of the page timestamp so same-second updates are not skipped.
    pub backwards_cursor: Option<String>,
}

/// A best-effort incremental batch for `thread/search/stream`. Match `requestId` to the request
/// on this connection. Only a small subset of verified matches may be emitted; rows are unique
/// and arrive in discovery order, but may be dropped under load or fall outside the final sorted
/// page. Thread fields use stored metadata
/// and the current watched status; live thread settings are enriched in the final response.
/// Replace provisional rows with the authoritative final response. No partials follow it or an error.
#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadSearchPartialNotification {
    /// True when the requested message author filter was applied.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    #[ts(optional, as = "Option<bool>")]
    pub role_filter_applied: bool,
    pub request_id: RequestId,
    pub data: Vec<ThreadSearchResult>,
}

/// Request cancellation on the same connection. `thread/search/cancel` targets only
/// `thread/search`, `thread/search/savedIds` and `thread/search/savedCount`. The streaming cancel method targets only
/// `thread/search/stream`.
/// Cancellation is idempotent: the cancel response acknowledges the request, and an interrupted
/// search completes with an error after its subprocess is stopped and reaped. If completion races
/// cancellation, the original search may still succeed. An already-completed search is unaffected.
#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, Eq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadSearchCancelParams {
    pub request_id: RequestId,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, Eq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadSearchCancelResponse {}

/// Parameters for searching visible message occurrences within one saved thread.
#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, Eq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadSearchOccurrencesParams {
    pub thread_id: String,
    /// Restrict matches to visible turns with this exact ID. Repeated attempts may share a turn ID.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub turn_id: Option<String>,
    /// Literal substring to find in visible user messages and both partial and
    /// final assistant answers.
    pub search_term: String,
    /// Match the original visible text with exact case. Omit or set to false for Unicode case folding.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub case_sensitive: Option<bool>,
    /// Require both ends of a match to be adjacent to a boundary or a character outside Unicode ID_Continue.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub whole_word: Option<bool>,
    /// Restrict matches to this author. Omit to search both authors.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub role: Option<ThreadSearchRole>,
    /// Opaque cursor for the same thread, turn scope, search term, role, match options and direction.
    #[ts(optional = nullable)]
    pub cursor: Option<String>,
    /// Optional occurrence page size.
    #[ts(optional = nullable)]
    pub limit: Option<u32>,
}

impl ThreadSearchOccurrencesParams {
    /// A count page returns only its total and continuation cursor.
    pub const MAX_COUNT_LIMIT: u32 = 4096;
}

/// UTF-16 code-unit range within `snippet`.
#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, Eq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadSearchTextRange {
    /// Inclusive UTF-16 code-unit offset.
    pub start: u32,
    /// Exclusive UTF-16 code-unit offset.
    pub end: u32,
}

/// One visible message occurrence returned by [`ThreadSearchOccurrencesResponse`].
#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, Eq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadSearchOccurrence {
    pub turn_id: String,
    pub item_id: String,
    /// Author of the matching message, when reported by the store.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub role: Option<ThreadSearchRole>,
    pub snippet: String,
    /// Match range within `snippet`, in UTF-16 code units.
    pub snippet_match_range: ThreadSearchTextRange,
    /// Opaque inclusive cursor accepted by `thread/turns/list` for this turn.
    pub turn_cursor: String,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, Eq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadSearchOccurrencesResponse {
    /// True when the server applied case-sensitive matching.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub applied_case_sensitive: Option<bool>,
    /// True when the server applied whole-word matching.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub applied_whole_word: Option<bool>,
    /// Exact turn ID the server filtered on, including when no occurrence matched.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub applied_turn_id: Option<String>,
    /// Occurrences in chronological message order.
    pub data: Vec<ThreadSearchOccurrence>,
    /// Opaque cursor to continue after the last returned occurrence.
    pub next_cursor: Option<String>,
}

/// A bounded page of matches for the same query and cursors as `thread/searchOccurrences`.
#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, Eq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadSearchOccurrencesCountResponse {
    /// True when the server applied case-sensitive matching.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub applied_case_sensitive: Option<bool>,
    /// True when the server applied whole-word matching.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub applied_whole_word: Option<bool>,
    /// Exact turn ID the server filtered on, including when no occurrence matched.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub applied_turn_id: Option<String>,
    /// Number of occurrences in this page.
    pub count: u32,
    /// Opaque cursor to continue after the last counted occurrence.
    pub next_cursor: Option<String>,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, Default, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadLoadedListParams {
    /// Opaque pagination cursor returned by a previous call.
    #[ts(optional = nullable)]
    pub cursor: Option<String>,
    /// Optional page size; defaults to no limit.
    #[ts(optional = nullable)]
    pub limit: Option<u32>,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadLoadedListResponse {
    /// Thread ids for sessions currently loaded in memory.
    pub data: Vec<String>,
    /// Opaque cursor to pass to the next call to continue after the last item.
    /// if None, there are no more items to return.
    pub next_cursor: Option<String>,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(tag = "type", rename_all = "camelCase")]
#[ts(tag = "type")]
#[ts(export_to = "v2/")]
pub enum ThreadStatus {
    NotLoaded,
    Idle,
    SystemError,
    #[serde(rename_all = "camelCase")]
    #[ts(rename_all = "camelCase")]
    Active {
        active_flags: Vec<ThreadActiveFlag>,
    },
}

#[derive(Serialize, Deserialize, Debug, Clone, Copy, PartialEq, Eq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub enum ThreadActiveFlag {
    WaitingOnApproval,
    WaitingOnUserInput,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadReadParams {
    pub thread_id: String,
    /// When true, include turns and their items from rollout history.
    /// Full-history hydration is deprecated for paginated threads; prefer a
    /// metadata-only read and page with `thread/turns/list` and
    /// `thread/items/list`.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub include_turns: bool,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS, ExperimentalApi)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadReadResponse {
    pub thread: Thread,
    /// Local receipt. Null means this thread's durable read state is unavailable.
    #[experimental("thread/read.readState")]
    pub read_state: Option<ThreadReadState>,
}

/// Calling `thread/guardianReview` subscribes the connection to the thread.
/// The subscription remains after the review completes, keeping the thread loaded
/// until the client calls `thread/unsubscribe` or disconnects.
/// Sequential calls on the same loaded thread can reuse Guardian history across
/// direct reviews and live approvals. The reviewer keeps a separate conversation
/// from the actor and follows the parent thread's normal persistence settings.
/// A retry evaluates the supplied call again under the current policy.
#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadGuardianReviewParams {
    pub thread_id: String,
    /// A plaintext Responses API function_call or custom_tool_call to assess against
    /// the idle thread's history. The call is neither appended nor executed.
    pub tool_call: Box<ResponseItem>,
    /// Supply parent evidence for the injected worker history on an ephemeral thread.
    #[ts(optional = nullable)]
    pub root_evidence: Option<GuardianRootEvidence>,
}

/// Parent evidence is scoped to this review. Inject the worker history with thread/inject_items.
#[derive(Serialize, Deserialize, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[ts(export_to = "v2/")]
pub struct GuardianRootEvidence {
    /// Bounded parent messages in recorded order.
    pub messages: Vec<GuardianRootEvidenceMessage>,
    pub missing_user_instructions: bool,
    pub missing_assistant_context: bool,
}

impl std::fmt::Debug for GuardianRootEvidence {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("GuardianRootEvidence")
            .finish_non_exhaustive()
    }
}

#[derive(Serialize, Deserialize, Clone, PartialEq, JsonSchema, TS)]
#[serde(
    tag = "role",
    content = "text",
    rename_all = "camelCase",
    deny_unknown_fields
)]
#[ts(export_to = "v2/")]
pub enum GuardianRootEvidenceMessage {
    User(String),
    Assistant(String),
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadGuardianReviewResponse {
    /// True if Codex used the supplied root evidence.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub used_root_evidence: bool,
    pub call_id: String,
    pub assessment: ThreadGuardianAssessment,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadGuardianAssessment {
    pub outcome: codex_protocol::protocol::GuardianAssessmentOutcome,
    pub risk_level: super::GuardianRiskLevel,
    pub user_authorization: super::GuardianUserAuthorization,
    pub rationale: String,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadInjectItemsParams {
    pub thread_id: String,
    /// Raw Responses API items to append to the thread's model-visible history.
    pub items: Vec<JsonValue>,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadInjectItemsResponse {}

/// Prepare an approved plan for the first turn of a fresh thread.
#[derive(Serialize, Deserialize, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadPrepareApprovedPlanParams {
    pub thread_id: String,
    pub markdown: String,
    /// Absolute path to the optional app-server copy of the plan.
    #[ts(optional = nullable)]
    pub attachment_path: Option<String>,
}

impl fmt::Debug for ThreadPrepareApprovedPlanParams {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ThreadPrepareApprovedPlanParams")
            .field("thread_id", &self.thread_id)
            .finish_non_exhaustive()
    }
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadPrepareApprovedPlanResponse {
    /// Initial user prompt. If no attachment is readable, the plan is already in the thread's context.
    pub prompt: String,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS, ExperimentalApi)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadTurnsListParams {
    /// Return a preview of large, successful tool output in settled paginated turns. Fetch full output with `thread/items/read`.
    #[experimental("thread/turns/list.deferToolOutput")]
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    #[ts(as = "Option<bool>", optional)]
    pub defer_tool_output: bool,
    pub thread_id: String,
    /// Replace saved user and generated images in paginated turns with references. Defaults to false.
    #[experimental("thread/turns/list.deferImages")]
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub defer_images: bool,
    /// Omit inline audio data URLs from user messages on this page. Defaults to false.
    #[experimental("thread/turns/list.omitAudioData")]
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub omit_audio_data: bool,
    /// Return `error: null` for each turn when `itemsView` is `notLoaded`. Defaults to false.
    #[experimental("thread/turns/list.omitErrors")]
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub omit_errors: bool,
    /// When `itemsView` is `notLoaded`, include errors only on matching turns.
    /// All turns remain on the page. `omitErrors: true` omits even matching errors.
    #[experimental("thread/turns/list.errorFilter")]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub error_filter: Option<ThreadTurnErrorFilter>,
    /// On `notLoaded` pages, allow the server to skip turns outside this recorded start-time range.
    /// Stores may return unfiltered pages. Check each turn's start time when applying the range.
    /// Cursors still refer to positions in the original history.
    #[experimental("thread/turns/list.startedAtRange")]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub started_at_range: Option<ThreadTurnStartRange>,
    /// Opaque cursor to pass to the next call to continue after the last turn.
    #[ts(optional = nullable)]
    pub cursor: Option<String>,
    /// Optional turn page size.
    #[ts(optional = nullable)]
    pub limit: Option<u32>,
    /// Optional turn pagination direction; defaults to descending.
    #[ts(optional = nullable)]
    pub sort_direction: Option<SortDirection>,
    /// How much item detail to include for each returned turn; defaults to summary.
    /// With experimental API enabled, summary turns can also carry saved metadata.
    #[ts(optional = nullable)]
    pub items_view: Option<TurnItemsView>,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadTurnsLocateParams {
    pub thread_id: String,
    pub turn_id: String,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadTurnsLocateResponse {
    /// Inclusive cursor for `thread/turns/list` in either direction, or null if the turn is absent.
    pub turn_cursor: Option<String>,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadTurnsListIdsParams {
    pub thread_id: String,
    /// Continue after the previous page in the same sort direction.
    #[ts(optional = nullable)]
    pub cursor: Option<String>,
    /// Maximum number of saved turn headers to examine in this page.
    #[ts(optional = nullable)]
    pub limit: Option<u32>,
    #[ts(optional = nullable)]
    pub sort_direction: Option<SortDirection>,
    /// Match the recorded status, start time and duration of each turn.
    #[ts(optional = nullable)]
    pub filter: Option<ThreadTurnErrorFilter>,
    /// Report which returned IDs occur more than once in the full history.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    #[ts(as = "Option<bool>", optional)]
    pub include_repeated_ids: bool,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadTurnsListIdsResponse {
    /// Matching IDs in history order. Separate attempts can have the same ID.
    pub data: Vec<String>,
    /// Continue even when this page contains no matching IDs.
    pub next_cursor: Option<String>,
    /// Revision of the persisted items, or the replayed turn headers when checking legacy IDs.
    pub items_revision: Option<String>,
    /// Returned IDs with multiple attempts, including attempts outside the filter or page.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub repeated_ids: Option<Vec<String>>,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadTurnsCountByStatusParams {
    pub thread_id: String,
    /// Count at most this many matching attempts in the requested order.
    #[ts(optional = nullable, type = "number | null")]
    pub limit: Option<u64>,
    #[ts(optional = nullable)]
    pub sort_direction: Option<SortDirection>,
    #[ts(optional = nullable)]
    pub filter: Option<ThreadTurnErrorFilter>,
}

#[derive(Serialize, Deserialize, Debug, Clone, Copy, Default, PartialEq, Eq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadTurnsCountByStatusResponse {
    #[ts(type = "number")]
    pub completed: u64,
    #[ts(type = "number")]
    pub failed: u64,
    #[ts(type = "number")]
    pub interrupted: u64,
    #[ts(type = "number")]
    pub in_progress: u64,
}

impl ThreadTurnsCountByStatusResponse {
    pub fn add_turn(&mut self, status: &TurnStatus) {
        match status {
            TurnStatus::Completed => self.completed += 1,
            TurnStatus::Failed => self.failed += 1,
            TurnStatus::Interrupted => self.interrupted += 1,
            TurnStatus::InProgress => self.in_progress += 1,
        }
    }
}

#[derive(Serialize, Deserialize, Debug, Clone, Copy, Default, PartialEq, Eq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadTurnStartRange {
    /// Include turns started at or after this Unix timestamp in seconds.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable, type = "number | null")]
    pub since: Option<i64>,
    /// Include turns started before this Unix timestamp in seconds.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable, type = "number | null")]
    pub before: Option<i64>,
}

impl ThreadTurnStartRange {
    pub fn is_unbounded(&self) -> bool {
        self.since.is_none() && self.before.is_none()
    }

    pub fn matches(&self, started_at: Option<i64>) -> bool {
        self.since
            .is_none_or(|since| started_at.is_some_and(|at| at >= since))
            && self
                .before
                .is_none_or(|before| started_at.is_some_and(|at| at < before))
    }
}

#[derive(Serialize, Deserialize, Debug, Clone, Default, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadTurnErrorFilter {
    /// Turn statuses eligible for an error. An empty list accepts any status.
    #[serde(default)]
    #[schemars(schema_with = "inline_turn_statuses")]
    pub statuses: Vec<TurnStatus>,
    /// Include errors on turns started at or after this Unix timestamp in seconds.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable, type = "number | null")]
    pub started_since: Option<i64>,
    /// Include errors on turns started before this Unix timestamp in seconds.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable, type = "number | null")]
    pub started_before: Option<i64>,
    /// Include errors only when the turn's recorded duration in milliseconds is at least this value.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable, type = "number | null")]
    pub min_duration_ms: Option<i64>,
    /// Include errors only when the turn's recorded duration in milliseconds is at most this value.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable, type = "number | null")]
    pub max_duration_ms: Option<i64>,
}

// Keep the status enum inside this experimental request field's schema.
#[cfg(test)]
fn inline_turn_statuses(
    generator: &mut schemars::r#gen::SchemaGenerator,
) -> schemars::schema::Schema {
    use schemars::schema::ArrayValidation;
    use schemars::schema::InstanceType;
    use schemars::schema::SchemaObject;

    SchemaObject {
        instance_type: Some(InstanceType::Array.into()),
        array: Some(Box::new(ArrayValidation {
            items: Some(TurnStatus::json_schema(generator).into()),
            ..Default::default()
        })),
        ..Default::default()
    }
    .into()
}

impl ThreadTurnErrorFilter {
    /// Each bound requires the corresponding value to have been recorded.
    pub fn matches(
        &self,
        status: &TurnStatus,
        started_at: Option<i64>,
        duration_ms: Option<i64>,
    ) -> bool {
        let started = ThreadTurnStartRange {
            since: self.started_since,
            before: self.started_before,
        };
        (self.statuses.is_empty() || self.statuses.contains(status))
            && started.matches(started_at)
            && self
                .min_duration_ms
                .is_none_or(|minimum| duration_ms.is_some_and(|duration| duration >= minimum))
            && self
                .max_duration_ms
                .is_none_or(|maximum| duration_ms.is_some_and(|duration| duration <= maximum))
    }
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS, ExperimentalApi)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadTurnsListTurn {
    #[serde(flatten)]
    pub turn: Turn,
    /// First page of metadata for this turn. Null means metadata is unavailable.
    /// An empty page with no continuation means extraction found no records.
    /// Continue via `thread/metadata/list` with this turn ID and the page's cursor.
    #[experimental("thread/turns/list.metadata")]
    pub metadata: Option<ThreadTurnMetadataPage>,
}

impl From<Turn> for ThreadTurnsListTurn {
    fn from(turn: Turn) -> Self {
        Self {
            turn,
            metadata: None,
        }
    }
}

pub type ThreadTurnsListResponse = ThreadTurnsListPage<Vec<ThreadTurnsListTurn>>;

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[schemars(rename = "ThreadTurnsListResponse")]
#[ts(rename = "ThreadTurnsListResponse", export_to = "v2/", concrete(Rows = Rows))]
pub struct ThreadTurnsListPage<Rows> {
    pub data: Rows,
    /// Whether saved review-mode items occur in this history. A newest-first,
    /// one-turn `notLoaded` page may omit this when older context is unknown.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub has_review_history: Option<bool>,
    /// Opaque revision of the thread's persisted items. Available on
    /// `notLoaded` pages and eligible local experimental `summary` pages.
    ///
    /// To reuse item pages across `thread/resume`, read this revision before
    /// fetching the items and again after both the item reads and resume finish.
    /// All three revisions, including the one returned by `thread/resume`,
    /// must be non-null and equal.
    ///
    /// The same check permits reusing completed turns' summary items and
    /// saved records. Finish metadata continuations before the last read.
    /// Use fresh turn headers and cursors, and reuse records only for turns
    /// that remain completed. Require the same ordered turn IDs and output options.
    #[serde(default)]
    #[ts(type = "string | null", optional)]
    pub items_revision: Option<String>,
    /// Opaque cursor to pass to the next call to continue after the last turn.
    /// if None, there are no more turns to return.
    pub next_cursor: Option<String>,
    /// Opaque cursor to pass as `cursor` when reversing `sortDirection`.
    /// This is only populated when the page contains at least one turn.
    /// Use it with the opposite `sortDirection` to include the anchor turn again
    /// and catch updates to that turn.
    pub backwards_cursor: Option<String>,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS, ExperimentalApi)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadItemsListParams {
    pub thread_id: String,
    /// Replace eligible inline images on this page with references. Defaults to false.
    #[experimental("thread/items/list.deferImages")]
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub defer_images: bool,
    /// Omit inline audio data URLs from user messages on this page. Defaults to false.
    #[experimental("thread/items/list.omitAudioData")]
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub omit_audio_data: bool,
    /// Optional turn id to filter by. When omitted, returns items across the thread.
    #[ts(optional = nullable)]
    pub turn_id: Option<String>,
    /// Opaque continuation cursor or an exclusive item anchor in the requested visible turn.
    /// An item anchor requires a non-empty `turnId`; ascending (the default) returns items
    /// after it, and descending returns items before it. Continue with the returned string cursor.
    #[ts(optional = nullable)]
    pub cursor: Option<ThreadItemsListCursor>,
    /// Optional item page size.
    #[ts(optional = nullable)]
    pub limit: Option<u32>,
    /// Optional item pagination direction; defaults to ascending.
    #[ts(optional = nullable)]
    pub sort_direction: Option<SortDirection>,
    /// For a single turn, choose which saved outputs to fetch separately by item ID.
    #[experimental(nested)]
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub defer_output: Option<ThreadItemOutputDeferral>,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS, ExperimentalApi)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadItemOutputDeferral {
    /// Defer nonempty output from successful commands.
    #[experimental("thread/items/list.deferOutput.commandExecution")]
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub command_execution: bool,
    /// Defer nonempty plain-text results from successful MCP tool calls.
    #[experimental("thread/items/list.deferOutput.mcpToolCall")]
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub mcp_tool_call: bool,
    /// Return a prefix of eligible plain-text messages, up to 257 Unicode scalar values.
    /// Read the full item without this option when `outputDeferred` is true.
    #[experimental("thread/items/list.deferOutput.messageText")]
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub message_text: bool,
}

impl ThreadItemOutputDeferral {
    pub const PREVIEW_LENGTH: usize = 2048;

    /// Keep the command tail in a bounded preview. A deferred MCP result has no text preview.
    pub fn defer_large_output(
        &self,
        item: &mut super::ThreadItemPayload,
    ) -> Option<Option<String>> {
        let tail = match &*item {
            super::ThreadItemPayload::CommandExecution {
                aggregated_output: Some(output),
                ..
            } => {
                let (offset, _) = output.char_indices().rev().nth(Self::PREVIEW_LENGTH - 1)?;
                if offset == 0 {
                    return None;
                }
                Some(output[offset..].to_owned())
            }
            super::ThreadItemPayload::McpToolCall {
                result: Some(result),
                ..
            } if result
                .content
                .iter()
                .filter_map(|block| block["text"].as_str())
                .map(str::len)
                .sum::<usize>()
                > Self::PREVIEW_LENGTH =>
            {
                None
            }
            _ => return None,
        };
        self.defer_output(item).then_some(tail)
    }

    /// Omit eligible saved output and report whether the original item must be read on demand.
    pub fn defer_output(&self, item: &mut super::ThreadItemPayload) -> bool {
        match item {
            super::ThreadItemPayload::CommandExecution {
                status: super::CommandExecutionStatus::Completed,
                exit_code: Some(0),
                aggregated_output,
                ..
            } if self.command_execution
                && aggregated_output
                    .as_ref()
                    .is_some_and(|output| !output.is_empty()) =>
            {
                *aggregated_output = None;
            }
            super::ThreadItemPayload::McpToolCall {
                server,
                status: super::McpToolCallStatus::Completed,
                result: Some(result),
                error: None,
                app_context,
                mcp_app_resource_uri: None,
                mcp_app_ui: None,
                ..
            } if self.mcp_tool_call
                && server != "codex_app"
                && app_context
                    .as_ref()
                    .is_none_or(|ctx| ctx.resource_uri.is_none())
                && is_deferrable_mcp_result(result) =>
            {
                result.content.clear();
            }
            _ => return false,
        }
        true
    }
}

fn is_deferrable_mcp_result(result: &super::McpToolCallResult) -> bool {
    if result.structured_content.is_some() || result.meta.is_some() {
        return false;
    }
    let mut has_text = false;
    for block in &result.content {
        let Some(text) = codex_protocol::mcp::plain_output_text(block) else {
            return false;
        };
        has_text |= !text.is_empty();
    }
    has_text
}

/// Starting position for an item-history page.
#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(untagged)]
#[ts(export_to = "v2/")]
pub enum ThreadItemsListCursor {
    Opaque(String),
    Anchor(ThreadItemsListAnchor),
}

/// An exclusive item position within the requested visible turn.
#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(tag = "type", rename_all = "camelCase")]
#[ts(tag = "type", rename_all = "camelCase", export_to = "v2/")]
pub enum ThreadItemsListAnchor {
    Item {
        #[serde(rename = "itemId")]
        #[ts(rename = "itemId")]
        item_id: String,
    },
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS, ExperimentalApi)]
#[serde(rename_all = "camelCase")]
#[schemars(rename = "ThreadItemEntry")]
#[ts(export_to = "v2/", concrete(Item = ThreadItem))]
pub struct ThreadItemEntry<Item = ThreadItem> {
    /// Turn containing this item.
    pub turn_id: String,
    pub item: Item,
    /// The saved output was omitted. Fetch the complete item with `thread/items/read`.
    #[experimental("thread/items/list.outputDeferred")]
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub output_deferred: bool,
    /// Unix timestamp (milliseconds) when the item started, if recorded by the producer.
    #[ts(type = "number | null")]
    pub started_at_ms: Option<i64>,
    /// Unix timestamp (milliseconds) when the item completed, if recorded by the producer.
    #[ts(type = "number | null")]
    pub completed_at_ms: Option<i64>,
}

/// Identifies the item to fetch with `thread/items/read` to obtain its full output.
#[derive(Debug, thiserror::Error)]
#[error("output for item {item_id} in turn {turn_id} is deferred")]
pub struct DeferredItemOutput {
    pub turn_id: String,
    pub item_id: String,
}

impl TryFrom<ThreadItemEntry> for ThreadItem {
    type Error = DeferredItemOutput;

    fn try_from(entry: ThreadItemEntry) -> Result<Self, Self::Error> {
        if entry.output_deferred {
            return Err(DeferredItemOutput {
                item_id: entry.item.id().to_owned(),
                turn_id: entry.turn_id,
            });
        }

        Ok(Self {
            started_at_ms: entry.item.started_at_ms.or(entry.started_at_ms),
            completed_at_ms: entry.item.completed_at_ms.or(entry.completed_at_ms),
            ..entry.item
        })
    }
}

pub type ThreadItemsListResponse = ThreadItemsListPage<Vec<ThreadItemEntry>>;

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[schemars(rename = "ThreadItemsListResponse")]
#[ts(rename = "ThreadItemsListResponse", export_to = "v2/", concrete(Rows = Rows))]
pub struct ThreadItemsListPage<Rows> {
    pub data: Rows,
    /// Opaque cursor to pass to the next call to continue after the last item.
    /// if None, there are no more items to return.
    pub next_cursor: Option<String>,
    /// Opaque cursor to pass as `cursor` when reversing `sortDirection`.
    /// This is only populated when the page contains at least one item.
    pub backwards_cursor: Option<String>,
}

/// EXPERIMENTAL - retrieve a bounded set of persisted items from one turn.
#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadItemsReadParams {
    pub thread_id: String,
    pub turn_id: String,
    /// Item IDs to retrieve. Supply 1 to 100 IDs.
    pub item_ids: Vec<String>,
    /// Replace eligible inline images with references. Defaults to false.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub defer_images: bool,
    /// Choose which saved outputs to omit. Leave unset to retrieve the full saved output.
    #[ts(optional = nullable)]
    pub defer_output: Option<ThreadItemOutputDeferral>,
}

/// EXPERIMENTAL - persisted items returned in canonical stored order.
#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[schemars(rename = "ThreadItemsReadResponse")]
#[ts(export_to = "v2/", concrete(Rows = Rows))]
pub struct ThreadItemsReadResponse<Rows = Vec<ThreadItemEntry>> {
    pub data: Rows,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadImageReadParams {
    pub thread_id: String,
    pub turn_id: String,
    pub item_id: String,
    /// Image position within user content. Generated images use zero.
    pub index: u32,
    /// Identifies the expected image in this saved item.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub source_key: Option<String>,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(untagged)]
#[ts(untagged)]
#[ts(export_to = "v2/")]
pub enum ThreadImageReadResponse {
    /// The inline data URL from a user image.
    Input { url: Arc<str> },
    /// The inline result from an image generation.
    Generated { result: Arc<str> },
}

/// EXPERIMENTAL - list ordinary and realtime thread history in rollout order.
#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadTimelineListParams {
    pub thread_id: String,
    #[ts(optional = nullable)]
    pub cursor: Option<String>,
    #[ts(optional = nullable)]
    pub limit: Option<u32>,
}

/// EXPERIMENTAL - one item or turn boundary in canonical rollout order.
#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
#[ts(tag = "type", rename_all = "camelCase", export_to = "v2/")]
pub enum ThreadTimelineEntry {
    Item {
        #[ts(type = "number")]
        position: u64,
        #[schemars(rename = "turnId")]
        #[serde(rename = "turnId")]
        #[ts(rename = "turnId")]
        turn_id: String,
        item: Box<ThreadItem>,
    },
    Realtime {
        #[ts(type = "number")]
        position: u64,
        item: ThreadRealtimeItem,
    },
    TurnStarted {
        #[ts(type = "number")]
        position: u64,
        #[ts(rename = "turnId")]
        turn_id: String,
        #[ts(rename = "startedAt", type = "number | null")]
        started_at: Option<i64>,
    },
    TurnCompleted {
        #[ts(type = "number")]
        position: u64,
        #[ts(rename = "turnId")]
        turn_id: String,
        status: TurnStatus,
        error: Option<TurnError>,
        #[ts(rename = "startedAt", type = "number | null")]
        started_at: Option<i64>,
        #[ts(rename = "completedAt", type = "number | null")]
        completed_at: Option<i64>,
        #[ts(rename = "durationMs", type = "number | null")]
        duration_ms: Option<i64>,
    },
}

/// EXPERIMENTAL - a bounded timeline page with its resolved opening voice state.
#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadTimelineListResponse {
    pub data: Vec<ThreadTimelineEntry>,
    pub next_cursor: Option<String>,
    pub active_realtime_session_at_page_start: Option<String>,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadTokenUsageUpdatedNotification {
    pub thread_id: String,
    pub turn_id: String,
    pub token_usage: ThreadTokenUsage,
}

/// Internal-only notification containing the exact usage from one upstream
/// Responses API completion.
#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct RawResponseCompletedNotification {
    pub thread_id: String,
    pub turn_id: String,
    pub response_id: String,
    pub usage: Option<TokenUsageBreakdown>,
    pub usage_metadata: Option<ResponseUsageMetadata>,
}

/// Usage metadata reported for one upstream response.
#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ResponseUsageMetadata {
    pub amount: Option<String>,
    pub metadata: Option<JsonValue>,
}

impl From<codex_protocol::ResponseUsageMetadata> for ResponseUsageMetadata {
    fn from(value: codex_protocol::ResponseUsageMetadata) -> Self {
        Self {
            amount: value.amount,
            metadata: value.metadata,
        }
    }
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadTokenUsage {
    pub total: TokenUsageBreakdown,
    pub last: TokenUsageBreakdown,
    // TODO(aibrahim): make this not optional
    #[ts(type = "number | null")]
    pub model_context_window: Option<i64>,
}

impl From<CoreTokenUsageInfo> for ThreadTokenUsage {
    fn from(value: CoreTokenUsageInfo) -> Self {
        Self {
            total: value.total_token_usage.into(),
            last: value.last_token_usage.into(),
            model_context_window: value.model_context_window,
        }
    }
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct TokenUsageBreakdown {
    #[ts(type = "number")]
    pub total_tokens: i64,
    #[ts(type = "number")]
    pub input_tokens: i64,
    #[ts(type = "number")]
    pub cached_input_tokens: i64,
    #[serde(default)]
    #[ts(type = "number")]
    pub cache_write_input_tokens: i64,
    #[ts(type = "number")]
    pub output_tokens: i64,
    #[ts(type = "number")]
    pub reasoning_output_tokens: i64,
}

impl From<CoreTokenUsage> for TokenUsageBreakdown {
    fn from(value: CoreTokenUsage) -> Self {
        Self {
            total_tokens: value.total_tokens,
            input_tokens: value.input_tokens,
            cached_input_tokens: value.cached_input_tokens,
            cache_write_input_tokens: value.cache_write_input_tokens,
            output_tokens: value.output_tokens,
            reasoning_output_tokens: value.reasoning_output_tokens,
        }
    }
}

// Thread/Turn lifecycle notifications and item progress events
#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadStartedNotification {
    pub thread: Thread,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadStatusChangedNotification {
    pub thread_id: String,
    pub status: ThreadStatus,
}

/// The first unread position in a durable local thread. A null position means read.
/// The opaque revision guards edits against activity or marks the caller has not seen.
#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, Eq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadReadState {
    pub first_unread: Option<ThreadUnreadPosition>,
    pub revision: String,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, Eq, JsonSchema, TS)]
#[serde(tag = "type", rename_all = "camelCase")]
#[ts(tag = "type", rename_all = "camelCase", export_to = "v2/")]
pub enum ThreadUnreadPosition {
    /// Explicitly marked unread, including when the thread has no turns.
    ThreadStart,
    /// The earliest completed result needing attention.
    Turn {
        #[serde(rename = "turnId")]
        #[ts(rename = "turnId")]
        turn_id: String,
    },
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, Eq, JsonSchema, TS)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
#[ts(tag = "type", rename_all = "camelCase", export_to = "v2/")]
pub enum ThreadReadStateOperation {
    Read,
    Unread,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, Eq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadReadStateUpdateParams {
    pub thread_id: String,
    pub operation: ThreadReadStateOperation,
    /// Revision of the row or transcript actually seen. Conflicts require a fresh user action.
    pub expected_revision: String,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, Eq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadReadStateUpdateResponse {
    pub read_state: ThreadReadState,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, Eq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadReadStateChangedNotification {
    pub thread_id: String,
    pub read_state: ThreadReadState,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadArchivedNotification {
    pub thread_id: String,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadDeletedNotification {
    pub thread_id: String,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadUnarchivedNotification {
    pub thread_id: String,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadClosedNotification {
    pub thread_id: String,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadRevertedNotification {
    pub thread_id: String,
}
#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadNameUpdatedNotification {
    pub thread_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub thread_name: Option<String>,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadGoalUpdatedNotification {
    pub thread_id: String,
    pub turn_id: Option<String>,
    pub goal: ThreadGoal,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadGoalClearedNotification {
    pub thread_id: String,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ThreadQueueChangedNotification {
    pub thread_id: String,
}

/// Deprecated: Use `ContextCompaction` item type instead.
#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, JsonSchema, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "v2/")]
pub struct ContextCompactedNotification {
    pub thread_id: String,
    pub turn_id: String,
}
