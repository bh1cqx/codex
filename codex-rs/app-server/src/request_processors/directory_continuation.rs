//! Resolve a saved session's directory transition against this daemon's effective configuration.

use super::*;
use codex_app_server_protocol::THREAD_DIRECTORY_INTEGRATIONS_STARTING;
use codex_app_server_protocol::ThreadDirectoryAction;
use codex_app_server_protocol::ThreadDirectoryParams;
use codex_app_server_protocol::ThreadDirectoryPermissions;
use codex_app_server_protocol::ThreadDirectoryPreview;
use codex_app_server_protocol::ThreadDirectoryResponse;
use codex_protocol::config_types::ApprovalsReviewer as CoreReviewer;
use codex_protocol::models::PermissionProfile;
use codex_protocol::protocol::AskForApproval as CoreApproval;
use codex_protocol::protocol::SessionSource;
use sha2::Digest;
use sha2::Sha256;

const CHANGED: &str = "The source or destination settings changed. Review the directory again.";
const BUSY: &str = "Finish the current turn, queued messages, decisions and background commands before continuing.";

pub(super) struct Prepared {
    pub(super) config: Config,
    preview: ThreadDirectoryPreview,
}

pub(super) struct Expected {
    cwd: AbsolutePathBuf,
    roots: Vec<AbsolutePathBuf>,
    policy: PermissionProfile,
    approval: CoreApproval,
    reviewer: CoreReviewer,
    profile: Option<codex_protocol::models::ActivePermissionProfile>,
}
impl Expected {
    pub(super) fn capture(config: &Config) -> Self {
        Self {
            cwd: config.cwd.clone(),
            roots: config.workspace_roots.clone(),
            policy: config.permissions.effective_permission_profile(),
            approval: config.permissions.approval_policy.value(),
            reviewer: config.approvals_reviewer,
            profile: config.permissions.active_permission_profile(),
        }
    }
    pub(super) fn verify(&self, actual: &ThreadConfigSnapshot) -> Result<(), JSONRPCErrorError> {
        if actual.cwd() != &self.cwd
            || actual.workspace_roots != self.roots
            || actual.approval_policy != self.approval
            || actual.approvals_reviewer != self.reviewer
            || actual.active_permission_profile != self.profile
            || !equivalent(&self.policy, &actual.permission_profile, self.cwd.as_path())
        {
            return Err(internal_error(
                "The replacement did not report the reviewed directory and effective permissions.",
            ));
        }
        Ok(())
    }
}

pub(super) fn equivalent(a: &PermissionProfile, b: &PermissionProfile, cwd: &Path) -> bool {
    a.enforcement() == b.enforcement()
        && a.network_sandbox_policy() == b.network_sandbox_policy()
        && a.file_system_sandbox_policy()
            .is_semantically_equivalent_to(&b.file_system_sandbox_policy(), cwd)
}

pub(super) fn identity(manager: &AuthManager) -> String {
    let auth = manager.auth_cached();
    let material = (
        auth.as_ref().map(CodexAuth::api_auth_mode),
        auth.as_ref().and_then(CodexAuth::get_account_id),
        auth.as_ref().and_then(CodexAuth::get_chatgpt_user_id),
        auth.as_ref()
            .and_then(CodexAuth::get_chatgpt_account_user_id),
    );
    format!(
        "{:x}",
        Sha256::digest(serde_json::to_vec(&material).unwrap_or_default())
    )
}

fn approval(
    source: CoreApproval,
    destination: CoreApproval,
) -> Result<CoreApproval, JSONRPCErrorError> {
    if source == destination {
        return Ok(source);
    }
    match (source, destination) {
        (CoreApproval::Never, CoreApproval::UnlessTrusted) => Ok(CoreApproval::UnlessTrusted),
        (CoreApproval::Never, CoreApproval::OnRequest)
        | (CoreApproval::OnRequest, CoreApproval::Never) => Ok(destination),
        (CoreApproval::UnlessTrusted, CoreApproval::OnRequest)
        | (CoreApproval::OnRequest, CoreApproval::UnlessTrusted) => Ok(CoreApproval::UnlessTrusted),
        (CoreApproval::Granular(_), CoreApproval::OnRequest) => Ok(source),
        (CoreApproval::OnRequest, CoreApproval::Granular(_)) => Ok(destination),
        (CoreApproval::Granular(a), CoreApproval::Granular(b)) => Ok(CoreApproval::Granular(
            codex_protocol::protocol::GranularApprovalConfig {
                sandbox_approval: a.sandbox_approval && b.sandbox_approval,
                rules: a.rules && b.rules,
                skill_approval: a.skill_approval && b.skill_approval,
                request_permissions: a.request_permissions && b.request_permissions,
                mcp_elicitations: a.mcp_elicitations && b.mcp_elicitations,
            },
        )),
        _ => Err(invalid_request(
            "The two granular approval policies cannot be combined safely.",
        )),
    }
}

impl ThreadRequestProcessor {
    async fn prepare_directory(
        &self,
        params: &ThreadDirectoryParams,
        queue: &ThreadQueueRequestProcessor,
        creator: bool,
    ) -> Result<Prepared, JSONRPCErrorError> {
        use codex_protocol::protocol::ThreadSource as Source;
        let (id, parent) = self.load_thread(&params.thread_id).await?;
        let snapshot = parent.config_snapshot().await;
        let manager = self.thread_manager.environment_manager();
        if snapshot.ephemeral
            || snapshot.parent_thread_id.is_some()
            || !matches!(snapshot.thread_source, None | Some(Source::User))
            || !matches!(
                snapshot.session_source,
                SessionSource::Cli
                    | SessionSource::VSCode
                    | SessionSource::Exec
                    | SessionSource::Mcp
                    | SessionSource::Custom(_)
            )
            || snapshot.environment_selections().len() != 1
            || snapshot.environment_selections().iter().any(|e| {
                manager
                    .get_environment(&e.environment_id)
                    .is_none_or(|env| env.is_remote())
            })
        {
            return Err(invalid_request(
                "Continue from a saved primary session using a local execution environment.",
            ));
        }
        if parent.has_active_turn().await
            || !parent.list_background_terminals().await.is_empty()
            || !matches!(
                self.thread_watch_manager
                    .loaded_status_for_thread(&id.to_string())
                    .await,
                ThreadStatus::Idle
            )
        {
            return Err(invalid_request(BUSY));
        }
        let current_config = parent.config().await;
        let (mcp, _) = parent.runtime_mcp_config_and_context(&current_config).await;
        if parent
            .mcp_connection_statuses(&mcp)
            .await
            .values()
            .any(|s| matches!(s, codex_protocol::mcp::McpServerConnectionStatus::Starting))
        {
            return Err(invalid_request(THREAD_DIRECTORY_INTEGRATIONS_STARTING));
        }
        self.directory_idle(id, queue).await?;
        let from = snapshot.cwd().to_path_buf();
        let raw = Path::new(&params.directory);
        if params.directory.is_empty() || params.directory.contains('\0') {
            return Err(invalid_request("Choose a local directory."));
        }
        let dest = tokio::fs::canonicalize(from.join(raw))
            .await
            .map_err(|_| invalid_request("The destination directory is unavailable."))?;
        if !tokio::fs::metadata(&dest).await.is_ok_and(|m| m.is_dir())
            || tokio::fs::canonicalize(&from)
                .await
                .is_ok_and(|p| p == dest)
        {
            return Err(invalid_request(
                "Choose an existing directory different from the current directory.",
            ));
        }
        let mut config = self
            .config_manager
            .load_for_cwd(
                None,
                ConfigOverrides {
                    cwd: Some(dest.clone()),
                    ..Default::default()
                },
                Some(dest.clone()),
            )
            .await
            .map_err(|e| config_load_error(&e))?;
        let stored = self
            .thread_store
            .read_thread(StoreReadThreadParams {
                thread_id: id,
                include_history: false,
                include_archived: false,
            })
            .await;
        let (has_history, tail) = match stored {
            Ok(row) => {
                if !creator
                    && let Some(owner) = self.local_history_account(true)
                    && !owner
                        .includes(
                            self.config_manager.codex_home(),
                            id,
                            row.rollout_path.as_deref(),
                            &[id],
                            &Default::default(),
                        )
                        .await
                {
                    return Err(invalid_request(
                        "The source is not in the current account's saved sessions.",
                    ));
                }
                if row.attached_to_thread_id.is_some() || row.parent_thread_id.is_some() {
                    return Err(invalid_request("Continue from the primary session."));
                }
                if row.history_mode == codex_protocol::protocol::ThreadHistoryMode::Paginated {
                    let page = self
                        .thread_store
                        .list_turns(codex_thread_store::ListTurnsParams {
                            thread_id: id,
                            include_archived: false,
                            cursor: None,
                            page_size: 1,
                            sort_direction: codex_thread_store::SortDirection::Desc,
                            items_view: codex_thread_store::StoredTurnItemsView::NotLoaded,
                        })
                        .await
                        .map_err(|e| internal_error(e.to_string()))?;
                    let newest = page.turns.first().map(|turn| turn.turn_id.clone());
                    (newest.is_some(), newest)
                } else {
                    let saved = self
                        .read_stored_thread_for_resume(&params.thread_id, None, true)
                        .await?;
                    let meaningful = saved.history.as_ref().is_some_and(|history| {
                        !build_legacy_api_turns_from_rollout_items(&history.items).is_empty()
                    });
                    (
                        meaningful,
                        Some(saved.updated_at.timestamp_millis().to_string()),
                    )
                }
            }
            Err(error)
                if creator
                    && (matches!(
                        &error,
                        codex_thread_store::ThreadStoreError::ThreadNotFound { .. }
                    ) || matches!(&error,codex_thread_store::ThreadStoreError::InvalidRequest{message} if message==&format!("no rollout found for thread id {id}"))) =>
            {
                if parent
                    .token_usage_info()
                    .await
                    .is_some_and(|t| !t.total_token_usage.is_zero())
                    || parent
                        .conversation_history_snapshot()
                        .await
                        .items()
                        .any(|item| codex_core::parse_turn_item(item).is_some())
                {
                    return Err(invalid_request("Conversation history is not yet saved."));
                }
                (false, None)
            }
            Err(_) => {
                return Err(invalid_request(
                    "The source history is unavailable. Wait for it to be saved and try again.",
                ));
            }
        };
        let cwd = config.cwd.clone();
        let trust_root = resolve_root_git_project_for_trust(LOCAL_FS.as_ref(), &cwd)
            .await
            .unwrap_or_else(|| cwd.clone());
        let trust = config.active_project.trust_level;
        let roots = config.workspace_roots.clone();
        let inherited_proxy = current_config
            .permissions
            .network
            .as_ref()
            .map(|p| p.environment_policy());
        let destination_proxy = config
            .permissions
            .network
            .as_ref()
            .map(|p| p.environment_policy());
        if inherited_proxy.is_some() && inherited_proxy != destination_proxy {
            return Err(invalid_request(
                "The source network routing restrictions cannot be preserved in this directory.",
            ));
        }
        let mut source_roots = snapshot.workspace_roots.clone();
        for root in &mut source_roots {
            if root == snapshot.cwd() {
                *root = cwd.clone();
            }
        }
        let template = match &snapshot.environment_selections()[0].config {
            codex_protocol::protocol::EnvironmentConfigState::FromThread => parent
                .restorable_thread_settings()
                .await
                .permission_profile
                .ok_or_else(|| invalid_request("The original permissions are unavailable."))?,
            codex_protocol::protocol::EnvironmentConfigState::Ready(env) => {
                env.permission_profile.permission_profile().clone()
            }
            _ => {
                return Err(invalid_request(
                    "Wait for the local execution environment to be ready.",
                ));
            }
        };
        if !equivalent(
            &template
                .clone()
                .materialize_project_roots_with_workspace_roots(&snapshot.workspace_roots),
            &snapshot.permission_profile,
            &from,
        ) {
            return Err(invalid_request(
                "The original execution permissions cannot be preserved across directories.",
            ));
        }
        let source = template.materialize_project_roots_with_workspace_roots(&source_roots);
        let destination = config.permissions.effective_permission_profile();
        if !equivalent(&source, &destination, &dest) {
            let bounded = codex_protocol::intersect_effective_permission_profiles(
                &source,
                &destination,
                &dest,
            )
            .map_err(|e| {
                invalid_request(format!(
                    "These directory permissions cannot be combined safely: {e}"
                ))
            })?;
            if !equivalent(&bounded, &destination, &dest) {
                config
                    .permissions
                    .set_permission_profile(bounded)
                    .map_err(|e| {
                        invalid_request(format!(
                            "The managed permissions do not permit this continuation: {e}"
                        ))
                    })?;
            }
        }
        let selected = approval(
            snapshot.approval_policy,
            config.permissions.approval_policy.value(),
        )?;
        config
            .permissions
            .approval_policy
            .set(selected)
            .map_err(|e| {
                invalid_request(format!(
                    "The managed approval policy does not permit this continuation: {e}"
                ))
            })?;
        if snapshot.approvals_reviewer == CoreReviewer::User
            && config.approvals_reviewer != CoreReviewer::User
        {
            config
                .config_layer_stack
                .requirements()
                .approvals_reviewer
                .can_set(&CoreReviewer::User)
                .map_err(|e| {
                    invalid_request(format!(
                        "The managed reviewer cannot preserve manual review: {e}"
                    ))
                })?;
            config.approvals_reviewer = CoreReviewer::User;
            config.requested_approvals_reviewer = Some(CoreReviewer::User);
        }
        let effective = config.permissions.effective_permission_profile();
        let filesystem = effective.file_system_sandbox_policy();
        let active = config.permissions.active_permission_profile();
        let label = if matches!(effective, PermissionProfile::Disabled) {
            "Full access"
        } else if filesystem.can_write_local_path_with_cwd(&dest, &dest) {
            "Workspace write"
        } else if !filesystem.has_legacy_write_intent(&dest) {
            "Read-only"
        } else {
            "Custom permissions"
        };
        let auth = self.auth_manager.auth_cached();
        let account = auth.as_ref().and_then(CodexAuth::get_account_id);
        let user = auth.as_ref().and_then(CodexAuth::get_chatgpt_user_id);
        let permissions = ThreadDirectoryPermissions {
            profile: label.to_owned(),
            profile_id: active.as_ref().map(|p| p.id.clone()),
            approval_policy: selected.into(),
            approvals_reviewer: config.approvals_reviewer.into(),
            workspace_roots: roots.iter().map(|p| p.display().to_string()).collect(),
            network_access: effective.network_sandbox_policy().is_enabled(),
        };
        let mut view = ThreadDirectoryPreview {
            thread_id: params.thread_id.clone(),
            source_cwd: from.to_string_lossy().into_owned(),
            destination_cwd: dest.to_string_lossy().into_owned(),
            trust_root: trust_root.display().to_string(),
            trust: trust
                .map_or("unrecorded", |t| {
                    if t == TrustLevel::Trusted {
                        "trusted"
                    } else {
                        "untrusted"
                    }
                })
                .into(),
            mode: if has_history { "fork" } else { "start" }.into(),
            permissions,
            revision: String::new(),
        };
        let layers = config
            .config_layer_stack
            .all_layers_low_to_high()
            .map(|l| (format!("{:?}", l.name), &l.version, &l.disabled_reason))
            .collect::<Vec<_>>();
        #[cfg(unix)]
        let identities = {
            use std::os::unix::fs::MetadataExt;
            let key = |p: &Path| {
                std::fs::metadata(p)
                    .map(|m| (m.dev(), m.ino()))
                    .map_err(|_| invalid_request(CHANGED))
            };
            (key(&from)?, key(&dest)?, key(trust_root.as_path())?)
        };
        #[cfg(not(unix))]
        let identities = ();
        let bytes = serde_json::to_vec(&(
            &view, account, user, tail, &source, &effective, layers, identities,
        ))
        .map_err(|e| internal_error(e.to_string()))?;
        view.revision = format!("{:x}", Sha256::digest(bytes));
        Ok(Prepared {
            config,
            preview: view,
        })
    }

    pub(crate) async fn session_directory(
        &self,
        request_id: ConnectionRequestId,
        params: ThreadDirectoryParams,
        client_name: Option<String>,
        client_version: Option<String>,
        extensions: ClientMcpExtensions,
        context: RequestContext,
        queue: &ThreadQueueRequestProcessor,
    ) -> Result<Option<ClientResponsePayload>, JSONRPCErrorError> {
        let source = ThreadId::from_string(&params.thread_id)
            .map_err(|_| invalid_request("Invalid source session."))?;
        let owner = identity(&self.auth_manager);
        let state = self.thread_state_manager.thread_state(source).await;
        let (creator, review) = {
            let guard = state.lock().await;
            let creator =
                guard
                    .directory_creator
                    .as_ref()
                    .is_some_and(|(connection, principal)| {
                        *connection == request_id.connection_id && principal == &owner
                    });
            let review = params
                .expected_revision
                .as_ref()
                .and_then(|ticket| guard.directory_reviews.get(ticket))
                .filter(|(principal, _, _, _)| principal == &owner)
                .map(|(_, fingerprint, original_creator, _)| {
                    (fingerprint.clone(), *original_creator)
                });
            (creator, review)
        };
        if matches!(params.action, ThreadDirectoryAction::Preview) {
            if !self
                .thread_state_manager
                .subscribed_connection_ids(source)
                .await
                .contains(&request_id.connection_id)
            {
                return Err(invalid_request(
                    "Attach to the source session before reviewing its directory.",
                ));
            }
        } else if review.is_none() {
            return Err(invalid_request(CHANGED));
        }
        let creator_authority = creator
            || review
                .as_ref()
                .is_some_and(|(_, original_creator)| *original_creator);
        let mut plan = self
            .prepare_directory(&params, queue, creator_authority)
            .await?;
        if !matches!(params.action, ThreadDirectoryAction::Preview)
            && review
                .as_ref()
                .is_none_or(|(fingerprint, _)| fingerprint != &plan.preview.revision)
        {
            return Err(invalid_request(CHANGED));
        }
        match params.action {
            ThreadDirectoryAction::Preview => {}
            ThreadDirectoryAction::Trust => {
                if plan.preview.trust != "unrecorded" {
                    return Err(invalid_request(CHANGED));
                }
                codex_core::config::set_project_trust_level(
                    self.config_manager.codex_home(),
                    Path::new(&plan.preview.trust_root),
                    TrustLevel::Trusted,
                )
                .map_err(|e| {
                    invalid_request(format!("Could not save trust for this directory: {e}"))
                })?;
                plan = self
                    .prepare_directory(&params, queue, creator_authority)
                    .await?;
            }
            ThreadDirectoryAction::Continue => {
                if plan.preview.trust == "unrecorded" {
                    return Err(invalid_request(CHANGED));
                }
                self.directory_idle(source, queue).await?;
                // A submitted ticket cannot create a second replacement, even through a second transport.
                if let Some(ticket) = params.expected_revision.as_ref() {
                    state.lock().await.directory_reviews.remove(ticket);
                }
                if plan.preview.mode == "fork" {
                    let fork = ThreadForkParams {
                        thread_id: params.thread_id,
                        exclude_turns: true,
                        defer_goal_continuation: true,
                        ..Default::default()
                    };
                    Box::pin(self.thread_fork_inner(
                        request_id,
                        fork,
                        client_name,
                        client_version,
                        extensions,
                        ForkConfig::Directory(Box::new(plan.config)),
                    ))
                    .await?;
                } else {
                    let start = ThreadStartParams {
                        history_mode: Some(ApiThreadHistoryMode::Paginated),
                        thread_source: Some(codex_app_server_protocol::ThreadSource::User),
                        ..Default::default()
                    };
                    self.thread_start_inner(
                        request_id,
                        start,
                        client_name,
                        client_version,
                        extensions,
                        context,
                        Some(plan.config),
                    )
                    .await?;
                }
                return Ok(None);
            }
        }
        let fingerprint = plan.preview.revision;
        let ticket = ThreadId::new().to_string();
        let mut guard = state.lock().await;
        if let Some(old) = params.expected_revision {
            guard.directory_reviews.remove(&old);
        }
        if guard.directory_reviews.len() >= 32
            && let Some(oldest) = guard
                .directory_reviews
                .iter()
                .min_by_key(|(_, r)| r.3)
                .map(|(id, _)| id.clone())
        {
            guard.directory_reviews.remove(&oldest);
        }
        guard.directory_reviews.insert(
            ticket.clone(),
            (
                owner,
                fingerprint,
                creator_authority,
                std::time::Instant::now(),
            ),
        );
        plan.preview.revision = ticket;
        Ok(Some(ThreadDirectoryResponse::Preview(plan.preview).into()))
    }

    async fn directory_idle(
        &self,
        source: ThreadId,
        queue: &ThreadQueueRequestProcessor,
    ) -> Result<(), JSONRPCErrorError> {
        let mut descendants = self
            .thread_manager
            .list_agent_subtree_thread_ids(source)
            .await
            .map_err(|e| internal_error(e.to_string()))?;
        let mut cursor = None;
        loop {
            let attached = self
                .thread_store
                .list_threads(StoreListThreadsParams {
                    git_branch: None,
                    update_window: Default::default(),
                    creation_window: Default::default(),
                    included_thread_ids: None,
                    page_size: 100,
                    cursor,
                    sort_key: codex_thread_store::ThreadSortKey::RecencyAt,
                    sort_direction: codex_thread_store::SortDirection::Desc,
                    allowed_sources: Vec::new(),
                    model_providers: None,
                    cwd_filters: None,
                    section: None,
                    project_id: None,
                    archived: false,
                    search_term: None,
                    relation_filter: Some(
                        codex_thread_store::ThreadRelationFilter::AttachedThreadsOf(vec![source]),
                    ),
                    use_state_db_only: true,
                })
                .await
                .map_err(thread_store_list_error)?;
            descendants.extend(attached.items.into_iter().map(|t| t.thread_id));
            let Some(next) = attached.next_cursor else {
                break;
            };
            cursor = Some(next);
        }
        let mut seen = HashSet::new();
        descendants.retain(|id| seen.insert(*id));
        for id in descendants {
            if queue.pending_for_directory(id).await? {
                return Err(invalid_request(BUSY));
            }
            let Ok(thread) = self.thread_manager.get_thread(id).await else {
                continue;
            };
            if thread.has_active_turn().await
                || !thread.list_background_terminals().await.is_empty()
                || matches!(
                    self.thread_watch_manager
                        .loaded_status_for_thread(&id.to_string())
                        .await,
                    ThreadStatus::Active { .. }
                )
            {
                return Err(invalid_request(BUSY));
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn destination_review_is_never_disabled_by_source_full_access() {
        assert_eq!(
            approval(CoreApproval::Never, CoreApproval::UnlessTrusted).unwrap(),
            CoreApproval::UnlessTrusted
        );
        assert_eq!(
            approval(CoreApproval::Never, CoreApproval::OnRequest).unwrap(),
            CoreApproval::OnRequest
        );
        assert_eq!(
            approval(CoreApproval::UnlessTrusted, CoreApproval::OnRequest).unwrap(),
            CoreApproval::UnlessTrusted
        );
        assert!(approval(CoreApproval::UnlessTrusted, CoreApproval::Never).is_err());
    }

    #[test]
    fn granular_review_can_only_narrow_against_another_granular_policy() {
        use codex_protocol::protocol::GranularApprovalConfig;
        let a = GranularApprovalConfig {
            sandbox_approval: true,
            rules: false,
            request_permissions: true,
            skill_approval: false,
            mcp_elicitations: true,
        };
        let b = GranularApprovalConfig {
            sandbox_approval: false,
            rules: true,
            request_permissions: true,
            skill_approval: false,
            mcp_elicitations: false,
        };
        let both = CoreApproval::Granular(GranularApprovalConfig {
            sandbox_approval: false,
            rules: false,
            request_permissions: true,
            skill_approval: false,
            mcp_elicitations: false,
        });
        assert_eq!(
            approval(CoreApproval::Granular(a), CoreApproval::Granular(b)).unwrap(),
            both
        );
        assert_eq!(
            approval(CoreApproval::OnRequest, CoreApproval::Granular(a)).unwrap(),
            CoreApproval::Granular(a)
        );
        assert!(approval(CoreApproval::Never, CoreApproval::Granular(a)).is_err());
        assert!(approval(CoreApproval::Granular(a), CoreApproval::UnlessTrusted).is_err());
    }
}
