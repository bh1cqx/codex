use crate::config_manager::ConfigManager;
use std::path::Path;
use std::path::PathBuf;
use std::sync::Arc;

use crate::error_code::internal_error;
use crate::error_code::invalid_request;
use crate::outgoing_message::ConnectionId;
use crate::outgoing_message::ConnectionRequestId;
use crate::outgoing_message::OutgoingMessageSender;
use codex_app_server_protocol::JSONRPCErrorError;
use codex_app_server_protocol::QueuedSubmission;
use codex_app_server_protocol::QueuedSubmissionText;
use codex_app_server_protocol::ThreadQueueAddParams;
use codex_app_server_protocol::ThreadQueueAddResponse;
use codex_app_server_protocol::ThreadQueueDeleteParams;
use codex_app_server_protocol::ThreadQueueDeleteResponse;
use codex_app_server_protocol::ThreadQueueListParams;
use codex_app_server_protocol::ThreadQueueListPreviewResponse;
use codex_app_server_protocol::ThreadQueueListResponse;
use codex_app_server_protocol::ThreadQueueListTextParams;
use codex_app_server_protocol::ThreadQueueListTextResponse;
use codex_app_server_protocol::ThreadQueueReadParams;
use codex_app_server_protocol::ThreadQueueReadResponse;
use codex_app_server_protocol::ThreadQueueReadRevisionResponse;
use codex_app_server_protocol::ThreadQueueReadTextResponse;
use codex_app_server_protocol::ThreadQueueReorderParams;
use codex_app_server_protocol::ThreadQueueReorderResponse;
use codex_app_server_protocol::ThreadQueueStartParams;
use codex_app_server_protocol::ThreadQueueStartResponse;
use codex_app_server_protocol::ThreadQueueUpdateParams;
use codex_app_server_protocol::ThreadQueueUpdateResponse;
use codex_app_server_protocol::ThreadQueueUpdateTextParams;
use codex_app_server_protocol::ThreadQueueUpdateTextResponse;
use codex_app_server_protocol::ThreadQueueUploadFileParams;
use codex_app_server_protocol::ThreadQueueUploadFileResponse;
use codex_app_server_protocol::Turn;
use codex_app_server_protocol::TurnItemsView;
use codex_app_server_protocol::TurnStatus;
use codex_app_server_protocol::UserInput;
use codex_core::CodexThread;
use codex_core::NotSubmittedReason;
use codex_core::StartIfIdleSubmission;
use codex_core::ThreadManager;
use codex_core::TurnInput;
use codex_protocol::ThreadId;
use codex_protocol::protocol::SessionSource;
use codex_protocol::protocol::SubAgentSource;
use codex_queue_extension::EnqueueRequest;
use codex_queue_extension::QueueServiceError;
use codex_queue_extension::QueuedItem;
use codex_queue_extension::QueuedItemService;
use codex_queue_extension::QueuedItemText;
use codex_queue_extension::QueuedText;
use codex_thread_store::QueuedUserSubmissionRecord;
use codex_thread_store::ReadThreadParams;
use codex_thread_store::ThreadStore;
use codex_thread_store::ThreadStoreError;

use super::ThreadRequestProcessor;
use super::TurnRequestProcessor;
use super::config_load_error;
use super::thread_input::DIRECT_INPUT_TO_MULTI_AGENT_V2_SUBAGENT_ERROR;
use super::thread_input::can_accept_direct_input;
use super::thread_processor::THREAD_LIST_DEFAULT_LIMIT;
use super::thread_processor::THREAD_LIST_MAX_LIMIT;
use super::turn_processor::validate_user_input_image_urls;

const DIRECT_INPUT_TO_UNLOADED_SUBAGENT_ERROR: &str =
    "direct app-server input is not allowed for unloaded spawned sub-agents";

pub(crate) struct ThreadQueueRequestProcessor {
    thread_manager: Arc<ThreadManager>,
    thread_store: Arc<dyn ThreadStore>,
    outgoing: Arc<OutgoingMessageSender>,
    config_manager: ConfigManager,
    service: Option<Arc<QueuedItemService>>,
}

impl ThreadQueueRequestProcessor {
    pub(super) async fn pending_for_directory(
        &self,
        thread: ThreadId,
    ) -> Result<bool, JSONRPCErrorError> {
        let (ids, _) = self
            .service()?
            .list_ids_page(thread, 0, 1)
            .await
            .map_err(queue_error)?;
        Ok(!ids.is_empty())
    }

    pub(crate) fn new(
        thread_manager: Arc<ThreadManager>,
        thread_store: Arc<dyn ThreadStore>,
        outgoing: Arc<OutgoingMessageSender>,
        config_manager: ConfigManager,
        service: Option<Arc<QueuedItemService>>,
    ) -> Self {
        Self {
            thread_manager,
            thread_store,
            outgoing,
            config_manager,
            service,
        }
    }

    pub(crate) async fn upload_file(
        &self,
        params: ThreadQueueUploadFileParams,
        drain: Option<&ThreadRequestProcessor>,
    ) -> Result<ThreadQueueUploadFileResponse, JSONRPCErrorError> {
        self.service()?;
        let (thread_id, loaded, source, _) = self.require_thread(&params.thread_id).await?;
        ensure_direct_input_allowed(loaded.as_deref(), &source)?;
        if let Some(drain) = drain
            && !drain.can_recover_queued_thread(thread_id).await
        {
            return Err(invalid_request(
                "cannot queue to this saved thread during restart",
            ));
        }
        crate::prompt_files::validate_name(&params.name).map_err(invalid_request)?;
        let limit = ThreadQueueUploadFileParams::MAX_FILE_BYTES;
        let too_large = move || invalid_request(format!("The attachment exceeds {limit} bytes."));
        if params.data_base64.len() > limit.div_ceil(3) * 4 {
            return Err(too_large());
        }
        let home = self.config_manager.codex_home().to_owned();
        let path = tokio::task::spawn_blocking(move || {
            let bytes =
                crate::prompt_files::decode_upload(params.data_base64).map_err(invalid_request)?;
            if bytes.len() > limit {
                return Err(too_large());
            }
            crate::prompt_files::store(&home, thread_id, &params.name, &bytes).map_err(|error| {
                internal_error(format!("Could not store the queued attachment: {error:#}"))
            })
        })
        .await
        .map_err(|error| internal_error(error.to_string()))??;
        Ok(ThreadQueueUploadFileResponse {
            path: path
                .to_str()
                .ok_or_else(|| internal_error("The attachment path is not valid UTF-8."))?
                .to_owned(),
        })
    }

    pub(crate) async fn add(
        &self,
        params: ThreadQueueAddParams,
        drain: Option<&ThreadRequestProcessor>,
    ) -> Result<ThreadQueueAddResponse, JSONRPCErrorError> {
        validate_user_input_image_urls(&params.input)?;
        let (thread_id, loaded_thread, source, cwd) =
            self.require_thread(&params.thread_id).await?;
        ensure_direct_input_allowed(loaded_thread.as_deref(), &source)?;
        let mut request = EnqueueRequest::new(
            thread_id,
            submission_into_turn_input(params.input, Some(params.client_user_message_id), &cwd)?,
        )
        .with_responses_metadata(params.responsesapi_client_metadata);
        let mut _writer = None;
        if let Some(drain) = drain {
            if let Some(store) = self
                .thread_store
                .as_any()
                .downcast_ref::<codex_thread_store::LocalThreadStore>()
            {
                // A parked runtime can still be listed after its writer has closed.
                _writer = Some(store.lock_drain_queue(thread_id).await.map_err(
                    |err| match err {
                        ThreadStoreError::Conflict { message } => invalid_request(message),
                        other => {
                            internal_error(format!("failed to prepare queued thread: {other}"))
                        }
                    },
                )?);
            } else if loaded_thread.is_some() {
                self.thread_store
                    .persist_thread(thread_id, codex_thread_store::PersistContext::Standard)
                    .await
                    .map_err(|err| {
                        internal_error(format!("failed to persist queued thread: {err}"))
                    })?;
            } else {
                return Err(invalid_request(
                    "cannot queue to an unloaded thread on this store during restart",
                ));
            }
            if !drain.can_recover_queued_thread(thread_id).await {
                return Err(invalid_request(
                    "cannot queue to this saved thread during restart",
                ));
            }
            request = request.with_drain_recovery();
        }
        let queued_item = self
            .service()?
            .enqueue_item(request)
            .await
            .map_err(queue_error)?;
        Ok(ThreadQueueAddResponse {
            queued_submission: api_queued_submission(queued_item)?,
        })
    }

    pub(crate) async fn read(
        &self,
        params: ThreadQueueReadParams,
    ) -> Result<ThreadQueueReadResponse, JSONRPCErrorError> {
        Ok(ThreadQueueReadResponse {
            queued_submission: api_queued_submission(self.read_item(params).await?)?,
        })
    }

    pub(crate) async fn read_text(
        &self,
        params: ThreadQueueReadParams,
    ) -> Result<ThreadQueueReadTextResponse, JSONRPCErrorError> {
        let row: QueuedItemText = self.read_item(params).await?;
        Ok(ThreadQueueReadTextResponse {
            queued_submission: QueuedSubmissionText {
                id: row.id,
                parts: row.parts,
            },
        })
    }

    async fn read_item<T: TryFrom<QueuedUserSubmissionRecord, Error = QueueServiceError>>(
        &self,
        params: ThreadQueueReadParams,
    ) -> Result<T, JSONRPCErrorError> {
        let (thread_id, ..) = self.require_thread(&params.thread_id).await?;
        self.service()?
            .get_as(thread_id, &params.queued_submission_id)
            .await
            .map_err(queue_error)?
            .ok_or_else(|| {
                invalid_request(format!(
                    "queued submission not found: {}",
                    params.queued_submission_id
                ))
            })
    }

    pub(crate) async fn list(
        &self,
        params: ThreadQueueListParams,
        drain_reader: Option<(&ThreadRequestProcessor, ConnectionId)>,
    ) -> Result<ThreadQueueListResponse, JSONRPCErrorError> {
        let (items, next_cursor) = self
            .list_page(params, drain_reader, QueuedItemService::list_page_with_more)
            .await?;
        Ok(ThreadQueueListResponse {
            supports_expected_input: self.service()?.supports_expected_input(),
            data: items
                .into_iter()
                .map(api_queued_submission)
                .collect::<Result<_, _>>()?,
            next_cursor,
        })
    }

    pub(crate) async fn list_text(
        &self,
        params: ThreadQueueListTextParams,
        drain_reader: Option<(&ThreadRequestProcessor, ConnectionId)>,
    ) -> Result<ThreadQueueListTextResponse, JSONRPCErrorError> {
        if params.ids_only {
            let (ids, next_cursor) = self
                .list_page(params.page, drain_reader, QueuedItemService::list_ids_page)
                .await?;
            return Ok(ThreadQueueListTextResponse {
                data: ids
                    .into_iter()
                    .map(|id| QueuedSubmissionText {
                        id,
                        parts: Vec::new(),
                    })
                    .collect(),
                next_cursor,
            });
        }
        if params.attachment_names {
            self.list_text_page::<true>(params.page, drain_reader).await
        } else {
            self.list_text_page::<false>(params.page, drain_reader)
                .await
        }
    }

    async fn list_text_page<const ATTACHMENT_NAMES: bool>(
        &self,
        params: ThreadQueueListParams,
        drain_reader: Option<(&ThreadRequestProcessor, ConnectionId)>,
    ) -> Result<ThreadQueueListTextResponse, JSONRPCErrorError> {
        let (items, next_cursor) = self
            .list_page(
                params,
                drain_reader,
                QueuedItemService::list_page_with_more::<QueuedText<ATTACHMENT_NAMES>>,
            )
            .await?;
        Ok(ThreadQueueListTextResponse {
            data: items
                .into_iter()
                .map(|row| QueuedSubmissionText {
                    id: row.id,
                    parts: row.parts,
                })
                .collect(),
            next_cursor,
        })
    }

    async fn list_page<T>(
        &self,
        params: ThreadQueueListParams,
        drain_reader: Option<(&ThreadRequestProcessor, ConnectionId)>,
        read: impl AsyncFnOnce(
            &QueuedItemService,
            ThreadId,
            usize,
            usize,
        ) -> Result<(Vec<T>, bool), QueueServiceError>,
    ) -> Result<(Vec<T>, Option<String>), JSONRPCErrorError> {
        let (thread_id, ..) = self.require_thread(&params.thread_id).await?;
        let offset = params
            .cursor
            .as_deref()
            .map(str::parse::<usize>)
            .transpose()
            .map_err(|error| invalid_request(format!("invalid queue pagination cursor: {error}")))?
            .unwrap_or_default();
        let limit = params
            .limit
            .map(|value| value as usize)
            .unwrap_or(THREAD_LIST_DEFAULT_LIMIT)
            .clamp(1, THREAD_LIST_MAX_LIMIT);
        let queue = self.service()?;
        if params.watch_during_drain
            && params.cursor.is_none()
            && let Some((processor, connection)) = drain_reader
        {
            processor
                .thread_state_manager
                .watch_drain_queue(thread_id, connection)
                .await;
        }
        let (items, has_more) = read(queue, thread_id, offset, limit)
            .await
            .map_err(queue_error)?;
        let next_cursor = has_more.then(|| offset.saturating_add(limit).to_string());
        Ok((items, next_cursor))
    }

    pub(crate) async fn read_revision(
        &self,
        params: ThreadQueueReadParams,
    ) -> Result<ThreadQueueReadRevisionResponse, JSONRPCErrorError> {
        let (thread, ..) = self.require_thread(&params.thread_id).await?;
        let revision = self
            .service()?
            .edit_revision(thread, &params.queued_submission_id)
            .await
            .map_err(queue_error)?;
        Ok(ThreadQueueReadRevisionResponse { revision })
    }

    pub(crate) async fn update_text(
        &self,
        params: ThreadQueueUpdateTextParams,
    ) -> Result<ThreadQueueUpdateTextResponse, JSONRPCErrorError> {
        let (thread, loaded, source, _) = self.require_thread(&params.thread_id).await?;
        ensure_direct_input_allowed(loaded.as_deref(), &source)?;
        let changed = self
            .service()?
            .update_text(
                thread,
                params.queued_submission_id,
                &params.expected_revision,
                params.part,
                params.text,
            )
            .await
            .map_err(queue_error)?;
        Ok(ThreadQueueUpdateTextResponse { changed })
    }

    pub(crate) async fn update(
        &self,
        params: ThreadQueueUpdateParams,
    ) -> Result<ThreadQueueUpdateResponse, JSONRPCErrorError> {
        validate_user_input_image_urls(&params.input)?;
        let (thread_id, loaded_thread, source, cwd) =
            self.require_thread(&params.thread_id).await?;
        ensure_direct_input_allowed(loaded_thread.as_deref(), &source)?;
        let queued_item = self
            .service()?
            .update_if_input_matches(
                thread_id,
                params.queued_submission_id.clone(),
                submission_into_turn_input(
                    params.input,
                    /*client_user_message_id*/ None,
                    &cwd,
                )?,
                params.responsesapi_client_metadata,
                params
                    .expected_input
                    .map(|parts| parts.into_iter().map(UserInput::into_core).collect()),
            )
            .await
            .map_err(queue_error)?
            .ok_or_else(|| {
                invalid_request(format!(
                    "queued submission not found: {}",
                    params.queued_submission_id
                ))
            })?;
        Ok(ThreadQueueUpdateResponse {
            queued_submission: api_queued_submission(queued_item)?,
        })
    }

    pub(crate) async fn delete(
        &self,
        params: ThreadQueueDeleteParams,
    ) -> Result<ThreadQueueDeleteResponse, JSONRPCErrorError> {
        let (thread_id, ..) = self.require_thread(&params.thread_id).await?;
        let deleted = self
            .service()?
            .delete(thread_id, params.queued_submission_id)
            .await
            .map_err(queue_error)?;
        Ok(ThreadQueueDeleteResponse { deleted })
    }

    pub(crate) async fn reorder(
        &self,
        params: ThreadQueueReorderParams,
    ) -> Result<ThreadQueueReorderResponse, JSONRPCErrorError> {
        let (thread_id, ..) = self.require_thread(&params.thread_id).await?;
        self.service()?
            .reorder(thread_id, params.queued_submission_ids)
            .await
            .map_err(queue_error)?;
        Ok(ThreadQueueReorderResponse {})
    }

    pub(crate) async fn list_preview(
        &self,
        params: ThreadQueueListParams,
        drain_reader: Option<(&ThreadRequestProcessor, ConnectionId)>,
    ) -> Result<ThreadQueueListPreviewResponse, JSONRPCErrorError> {
        let page = self.list(params, drain_reader).await?;
        let data = page
            .data
            .into_iter()
            .map(|row| {
                let mut row = serde_json::to_value(row)?;
                codex_app_server_protocol::queue_preview::project_row(&mut row)?;
                anyhow::Ok(row)
            })
            .collect::<anyhow::Result<Vec<_>>>()
            .map_err(|error| internal_error(error.to_string()))?;
        Ok(ThreadQueueListPreviewResponse {
            data,
            supports_expected_input: page.supports_expected_input,
            next_cursor: page.next_cursor,
        })
    }

    pub(crate) async fn start(
        &self,
        request_id: &ConnectionRequestId,
        params: ThreadQueueStartParams,
    ) -> Result<ThreadQueueStartResponse, JSONRPCErrorError> {
        let (_, loaded_thread, source, _) = self.require_thread(&params.thread_id).await?;
        ensure_direct_input_allowed(loaded_thread.as_deref(), &source)?;
        let thread = loaded_thread
            .ok_or_else(|| invalid_request("resume the thread before starting a queued message"))?;
        self.config_manager
            .check_thread_model_provider(thread.config().await.as_ref())
            .await
            .map_err(|error| config_load_error(&error))?;
        let submission = self
            .service()?
            .start(
                thread.as_ref(),
                params.queued_submission_id,
                self.outgoing.request_trace_context(request_id).await,
            )
            .await
            .map_err(queue_error)?;
        let (turn_id, root_turn_id) = match submission {
            StartIfIdleSubmission::Started {
                turn_id,
                root_turn_id,
                ..
            } => (turn_id, root_turn_id),
            StartIfIdleSubmission::NotSubmitted {
                reason: NotSubmittedReason::ServerDraining,
            } => return Err(crate::error_code::server_draining_error()),
            StartIfIdleSubmission::NotSubmitted {
                reason: NotSubmittedReason::NotIdle | NotSubmittedReason::PendingTriggerTurn,
            } => {
                return Err(invalid_request(
                    "thread already has an active or pending turn",
                ));
            }
            StartIfIdleSubmission::NotSubmitted { reason } => {
                return Err(internal_error(format!(
                    "Core declined to start queued user message: {reason:?}"
                )));
            }
        };
        self.outgoing
            .record_request_turn_id(request_id, &turn_id)
            .await;
        Ok(ThreadQueueStartResponse {
            turn: Turn {
                id: turn_id,
                client_turn_id: None,
                root_turn_id: Some(root_turn_id),
                items: vec![],
                items_view: TurnItemsView::NotLoaded,
                error: None,
                status: TurnStatus::InProgress,
                started_at: None,
                completed_at: None,
                duration_ms: None,
            },
        })
    }

    fn service(&self) -> Result<&QueuedItemService, JSONRPCErrorError> {
        self.service
            .as_deref()
            .ok_or_else(|| invalid_request("user message queue is unavailable"))
    }

    async fn require_thread(
        &self,
        raw_thread_id: &str,
    ) -> Result<(ThreadId, Option<Arc<CodexThread>>, SessionSource, PathBuf), JSONRPCErrorError>
    {
        let thread_id = ThreadId::from_string(raw_thread_id)
            .map_err(|error| invalid_request(format!("invalid thread id: {error}")))?;
        let (loaded_thread, source, cwd) = if let Ok(thread) =
            self.thread_manager.get_thread(thread_id).await
        {
            let snapshot = thread.configured_snapshot().await;
            if snapshot.ephemeral {
                return Err(invalid_request(format!(
                    "ephemeral thread does not support queued submissions: {thread_id}"
                )));
            }
            let cwd = snapshot.cwd().to_path_buf();
            (Some(thread), snapshot.session_source, cwd)
        } else {
            let stored = self
                .thread_store
                .read_thread(ReadThreadParams {
                    thread_id,
                    include_archived: true,
                    include_history: false,
                })
                .await
                .map_err(|error| match error {
                    ThreadStoreError::ThreadNotFound { .. } => {
                        invalid_request(format!("thread not found: {thread_id}"))
                    }
                    error => internal_error(format!("failed to read thread: {error}")),
                })?;
            if stored.archived_at.is_some() {
                return Err(invalid_request(format!(
                    "session {thread_id} is archived. Run `codex unarchive {thread_id}` to unarchive it first."
                )));
            }
            (None, stored.source, stored.cwd)
        };

        Ok((thread_id, loaded_thread, source, cwd))
    }
}

fn ensure_direct_input_allowed(
    loaded_thread: Option<&CodexThread>,
    source: &SessionSource,
) -> Result<(), JSONRPCErrorError> {
    match loaded_thread {
        Some(thread) if !can_accept_direct_input(thread.multi_agent_version(), source) => Err(
            invalid_request(DIRECT_INPUT_TO_MULTI_AGENT_V2_SUBAGENT_ERROR),
        ),
        None if matches!(
            source,
            SessionSource::SubAgent(SubAgentSource::ThreadSpawn { .. })
        ) =>
        {
            Err(invalid_request(DIRECT_INPUT_TO_UNLOADED_SUBAGENT_ERROR))
        }
        _ => Ok(()),
    }
}

fn submission_into_turn_input(
    mut input: Vec<UserInput>,
    client_user_message_id: Option<String>,
    cwd: &Path,
) -> Result<TurnInput, JSONRPCErrorError> {
    for item in &mut input {
        if let UserInput::LocalImage { path, .. } | UserInput::LocalAudio { path } = item
            && path.is_relative()
        {
            let resolved = cwd.join(&*path);
            if !resolved.is_absolute() {
                return Err(invalid_request(
                    "local queued attachment path cannot be resolved against the thread working directory",
                ));
            }
            *path = resolved;
        }
    }
    Ok(TurnInput::UserInput {
        content: input.into_iter().map(UserInput::into_core).collect(),
        client_id: client_user_message_id,
    })
}

pub(super) fn queue_error(error: QueueServiceError) -> JSONRPCErrorError {
    match error {
        QueueServiceError::InputTooLarge { actual_chars } => {
            TurnRequestProcessor::input_too_large_error(actual_chars)
        }
        error @ (QueueServiceError::InvalidInput
        | QueueServiceError::InputChanged
        | QueueServiceError::TextEdit(_)
        | QueueServiceError::InvalidAttachment(_)) => invalid_request(error.to_string()),
        QueueServiceError::Storage(ThreadStoreError::InvalidRequest { message }) => {
            invalid_request(message)
        }
        error => internal_error(format!("queued submission operation failed: {error}")),
    }
}

fn api_queued_submission(value: QueuedItem) -> Result<QueuedSubmission, JSONRPCErrorError> {
    let TurnInput::UserInput { content, client_id } = value.input else {
        return Err(internal_error(
            "queued submission does not contain user input",
        ));
    };
    Ok(QueuedSubmission {
        id: value.id,
        responsesapi_client_metadata: value.responsesapi_client_metadata,
        input: content.into_iter().map(Into::into).collect(),
        client_user_message_id: client_id
            .ok_or_else(|| internal_error("queued submission is missing its client message id"))?,
    })
}
