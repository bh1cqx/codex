//! Discovers local side chats from their own rollouts and reads titles and prompts from child history.

use super::*;
use crate::chatwidget::ChatWidget;
use codex_app_server_protocol::SortDirection;
use codex_app_server_protocol::ThreadItemPayload;
use codex_app_server_protocol::ThreadListAttachedParentFilter;
use codex_context_fragments::ContextualUserFragment;
use codex_context_fragments::SIDE_BOUNDARY_TITLE;
use codex_context_fragments::SideConversationPolicy;
use codex_protocol::models::ContentItem;
use codex_rollout::ResponseItemEnvelope;
use codex_rollout::RolloutItem;
use futures::StreamExt;
use itertools::Itertools;
use std::borrow::Cow;
use std::io;
use std::path::Path;

pub(super) async fn side_context_checkpoint(path: Option<&Path>) -> io::Result<Option<String>> {
    let Some(path) = path else {
        return Ok(None);
    };
    let mut reader = codex_rollout::open_rollout_line_reader(path).await?;
    // The two bootstrap items are written before the first child turn. Inspect
    // only the child's own records, even when its parent has side context.
    let mut has_policy = false;
    while let Some(line) = reader.next_line().await? {
        let record = codex_rollout::parse_rollout_line(&line)?;
        match record.item {
            RolloutItem::SessionMeta(meta) if !meta.meta.attached_thread => return Ok(None),
            RolloutItem::ResponseItem(ResponseItemEnvelope {
                item: ResponseItem::Message { role, content, .. },
                ..
            }) => {
                let [ContentItem::InputText { text }] = content.as_slice() else {
                    continue;
                };
                match role.as_str() {
                    "developer" => has_policy |= SideConversationPolicy::matches_text(text),
                    "user" if has_policy && text.lines().next() == Some(SIDE_BOUNDARY_TITLE) => {
                        return Ok(Some(record.timestamp));
                    }
                    _ => {}
                }
            }
            RolloutItem::EventMsg {
                event: codex_protocol::protocol::EventMsg::TurnStarted(_),
                ..
            } => break,
            _ => {}
        }
    }
    Ok(None)
}

fn name_written_before_boundary(written: &str, checkpoint: &str) -> bool {
    chrono::DateTime::parse_from_rfc3339(written)
        .ok()
        .zip(chrono::DateTime::parse_from_rfc3339(checkpoint).ok())
        .is_some_and(|(written, opened)| written <= opened)
}

/// Remove the name copied during fork while preserving any later explicit rename.
async fn take_inherited_side_chat_name(
    codex_home: &Path,
    id: ThreadId,
    thread: &mut Thread,
) -> Option<String> {
    let name = thread.name.as_ref()?;
    let checkpoint = side_context_checkpoint(thread.path.as_deref())
        .await
        .ok()??;
    let entries = codex_rollout::find_thread_name_entries_by_ids(codex_home, &HashSet::from([id]))
        .await
        .ok()?;
    let entry = entries.get(&id)?;
    if &entry.thread_name == name && name_written_before_boundary(&entry.updated_at, &checkpoint) {
        thread.name.take()
    } else {
        None
    }
}

#[derive(Debug)]
pub(crate) struct SideChat {
    pub(crate) id: ThreadId,
    pub(crate) name: Option<String>,
    pub(crate) preview: String,
}

impl From<ThreadId> for SideChat {
    fn from(id: ThreadId) -> Self {
        Self {
            id,
            name: None,
            preview: String::new(),
        }
    }
}

pub(crate) fn side_chat_prompt_preview(content: &[UserInput]) -> Option<Cow<'_, str>> {
    if crate::chatwidget::realtime_delegation_input(content).is_some() {
        return None;
    }
    let mut text = content.iter().filter_map(|input| {
        let UserInput::Text {
            text,
            text_elements,
        } = input
        else {
            return None;
        };
        fn first_line(text: &str) -> Option<&str> {
            codex_protocol::protocol::strip_user_message_prefix(text)
                .lines()
                .next()
                .map(str::trim)
        }
        if text_elements.is_empty()
            && let Some(name) = codex_protocol::queue_display::file_preview_alias(text)
        {
            return Some(Cow::Owned(name));
        }
        let line = first_line(text)?;
        if line.contains("plugin://") {
            let (decoded, _) = crate::task_mentions::decode_mention_links(
                text,
                text_elements.iter().cloned().map(Into::into).collect(),
            );
            return Some(Cow::Owned(first_line(&decoded)?.to_owned()));
        }
        Some(Cow::Borrowed(line))
    });
    text.next().or_else(|| {
        let media = content.iter().find_map(|input| match input {
            UserInput::Image { .. } | UserInput::LocalImage { .. } => Some("[Image]"),
            UserInput::Audio { .. } | UserInput::LocalAudio { .. } => Some("[Audio]"),
            _ => None,
        })?;
        Some(Cow::Borrowed(media))
    })
}

pub(super) fn is_attached_thread_store_unsupported(err: &color_eyre::Report) -> bool {
    matches!(
        err.downcast_ref::<TypedRequestError>(),
        Some(TypedRequestError::Server { source, .. })
            if source.code == JSONRPC_METHOD_NOT_FOUND
                && source.message == "attached threads is not supported yet"
    )
}

impl AppServerSession {
    pub(crate) async fn restore_saved_chat_title(
        &mut self,
        codex_home: &Path,
        id: ThreadId,
        thread: &mut Thread,
    ) {
        if self.uses_remote_workspace()
            || thread.ephemeral
            || !matches!(&thread.thread_source, Some(ThreadSource::Feature(source)) if source == SIDE_CHAT_SOURCE)
        {
            return;
        }
        let inherited = take_inherited_side_chat_name(codex_home, id, thread).await;
        if thread.name.is_none() && thread.turns.is_empty() {
            self.side_chat_fork_names.insert(id, inherited);
        }
    }

    pub(crate) fn can_list_saved_side_chats(&self, parent: ThreadId) -> bool {
        !self.uses_remote_workspace()
            && self.history_support == ThreadHistorySupport::Paginated
            && self
                .history_pagination
                .get(&parent)
                .is_none_or(|state| state.history_mode == ThreadHistoryMode::Paginated)
    }

    pub(super) async fn attached_side_chat_query(
        &mut self,
        parent: ThreadId,
    ) -> Result<Option<ThreadListParams>> {
        if self.uses_remote_workspace() {
            return Ok(None);
        }
        self.active_side_chat_query(parent).await
    }

    pub(crate) async fn active_side_chat_query(
        &mut self,
        parent: ThreadId,
    ) -> Result<Option<ThreadListParams>> {
        let query = ThreadListParams {
            updated_since: None,
            updated_before: None,
            created_since: None,
            created_before: None,
            git_branch: None,
            attached_to_thread_id: Some(ThreadListAttachedParentFilter::One(parent.to_string())),
            include_attached_threads: false,
            current_account_only: true,
            archived: Some(false),
            model_providers: Some(Vec::new()),
            sort_direction: Some(SortDirection::Asc),
            use_state_db_only: true,
            cursor: None,
            limit: None,
            sort_key: None,
            source_kinds: None,
            section_id: None,
            project_id: None,
            cwd: None,
            parent_thread_id: None,
            ancestor_thread_id: None,
            search_term: None,
            originators: None,
            included_thread_ids: None,
            excluded_thread_ids: None,
        };
        if matches!(self.request_handle, AppServerRequestHandle::InProcess(_)) {
            return Ok(Some(query));
        }
        // Older local daemons can silently ignore unknown fields. Require the
        // validation error for these incompatible filters before using them.
        let probe = ThreadListParams {
            parent_thread_id: Some(parent.to_string()),
            limit: Some(1),
            ..query.clone()
        };
        let Err(err) = self.thread_list(probe).await else {
            return Ok(None);
        };
        let Some(TypedRequestError::Server { source, .. }) = err.downcast_ref() else {
            return Err(err);
        };
        Ok((source.code == JSONRPC_INVALID_REQUEST
            && source.message
                == "attachedToThreadId cannot be combined with parentThreadId or ancestorThreadId")
            .then_some(query))
    }

    pub(crate) async fn list_saved_side_chats(
        &mut self,
        parent: ThreadId,
        codex_home: &Path,
        include_labels: bool,
    ) -> Result<Vec<SideChat>> {
        let Some(query) = self.attached_side_chat_query(parent).await? else {
            return Ok(Vec::new());
        };
        let mut chats = Vec::new();
        let threads = self.list_attached_threads(query).await?;
        let named_ids = threads
            .iter()
            .filter(|thread| include_labels && thread.name.is_some())
            .filter_map(|thread| ThreadId::from_string(&thread.id).ok())
            .collect();
        let indexed_names = codex_rollout::find_thread_name_entries_by_ids(codex_home, &named_ids)
            .await
            .unwrap_or_else(|err| {
                tracing::debug!(%err, "could not read side-chat name timestamps");
                Default::default()
            });
        for thread in threads {
            let Ok(id) = ThreadId::from_string(&thread.id) else {
                continue;
            };
            let checkpoint = match side_context_checkpoint(thread.path.as_deref()).await {
                Ok(Some(timestamp)) => timestamp,
                Ok(None) => continue,
                Err(error) => {
                    tracing::warn!(%id, %error, "failed to read side chat context");
                    continue;
                }
            };
            if !include_labels {
                chats.push(id.into());
                continue;
            }
            // Older servers write the inherited name during fork, before the TUI installs the
            // side-chat boundary. A later name write is an explicit rename, even to the same text.
            let name = thread.name.filter(|name| {
                !indexed_names.get(&id).is_some_and(|entry| {
                    entry.thread_name == *name
                        && name_written_before_boundary(&entry.updated_at, &checkpoint)
                })
            });
            let preview = if name.is_none() {
                self.side_chat_prompt(id, SortDirection::Asc)
                    .await
                    .unwrap_or_else(|error| {
                        tracing::debug!(%id, %error, "failed to load side-chat prompt");
                        String::new()
                    })
            } else {
                String::new()
            };
            chats.push(SideChat { id, name, preview });
        }
        Ok(chats)
    }

    /// Delete the parent and its verified saved TUI side chats in one server request.
    pub(crate) async fn delete_thread_with_saved_side_chats(
        &mut self,
        parent: ThreadId,
    ) -> Result<()> {
        let mut children = Vec::new();
        if self.can_list_saved_side_chats(parent)
            && let Some(mut query) = self.attached_side_chat_query(parent).await?
        {
            // Resolve the complete list before deleting anything. Archived and partially
            // initialized side chats also block the app-server's parent delete.
            let mut attached = self.list_attached_threads(query.clone()).await?;
            query.archived = Some(true);
            attached.extend(self.list_attached_threads(query).await?);
            children.extend(attached.into_iter().map(|thread| thread.id));
            children.sort_unstable();
            children.dedup();
        }
        self.delete_thread(parent, children).await
    }

    pub(crate) async fn list_attached_threads(
        &mut self,
        mut query: ThreadListParams,
    ) -> Result<Vec<Thread>> {
        let mut threads = Vec::new();
        let mut seen = HashSet::new();
        let mut cursors = HashSet::new();
        loop {
            let page = match self.thread_list_metadata(query.clone()).await {
                Err(err) if is_attached_thread_store_unsupported(&err) => return Ok(Vec::new()),
                result => result?,
            };
            threads.extend(
                page.data
                    .into_iter()
                    .filter(|thread| seen.insert(thread.id.clone())),
            );
            let Some(cursor) = page.next_cursor else {
                return Ok(threads);
            };
            color_eyre::eyre::ensure!(
                cursors.insert(cursor.clone()),
                "Repeated side chat list cursor"
            );
            query.cursor = Some(cursor);
        }
    }

    pub(crate) async fn latest_side_chat_prompts(
        &self,
        ids: Vec<ThreadId>,
    ) -> HashMap<ThreadId, String> {
        // Bound the number of paginated reads in flight when a tall chooser shows many chats.
        futures::stream::iter(ids)
            .map(|id| async move {
                let mut view = self.request_view();
                let prompt = view
                    .side_chat_prompt(id, SortDirection::Desc)
                    .await
                    .unwrap_or_else(|error| {
                        tracing::debug!(%id, %error, "failed to load side-chat prompt");
                        String::new()
                    });
                (id, prompt)
            })
            .buffer_unordered(4)
            .collect()
            .await
    }

    async fn side_chat_prompt(&mut self, id: ThreadId, order: SortDirection) -> Result<String> {
        // The summary preview can come from inherited model context. Item pages only contain
        // the child's visible history, including for chats saved by older clients.
        let mut cursor = None;
        let mut cursors = HashSet::new();
        loop {
            // An unnamed chat usually gets its label from its first item.
            let limit = if order == SortDirection::Asc && cursor.is_none() {
                1
            } else {
                16
            };
            let mut params = thread_items_page_params(id, /*turn_id*/ None, cursor, limit);
            params.sort_direction = Some(order);
            let page = self.preview_items_page(params).await?;
            if let Some(prompt) = page.data.iter().find_map(|item| match &item.payload {
                ThreadItemPayload::UserMessage { content, .. } => match order {
                    SortDirection::Asc => side_chat_prompt_preview(content).map(String::from),
                    SortDirection::Desc => {
                        if crate::chatwidget::realtime_delegation_input(content).is_some() {
                            return None;
                        }
                        let mut prompt =
                            ChatWidget::user_message_display_from_inputs(content).message;
                        if prompt.trim().is_empty() {
                            prompt = content
                                .iter()
                                .find_map(|input| match input {
                                    UserInput::Image { .. } | UserInput::LocalImage { .. } => {
                                        Some("[Image]")
                                    }
                                    UserInput::Audio { .. } | UserInput::LocalAudio { .. } => {
                                        Some("[Audio]")
                                    }
                                    _ => None,
                                })?
                                .to_owned();
                        }
                        Some(
                            crate::history_cell::sanitize_user_text(prompt.into())
                                .split_whitespace()
                                .join(" "),
                        )
                    }
                },
                _ => None,
            }) {
                return Ok(prompt);
            }
            let Some(next) = page.next_cursor else {
                return Ok(String::new());
            };
            color_eyre::eyre::ensure!(
                cursors.insert(next.clone()),
                "Repeated side chat item cursor"
            );
            cursor = Some(next);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use codex_app_server_client::CloudClient;
    use codex_app_server_client::CloudOperation;
    use codex_app_server_protocol::ThreadItemsListCursor;
    use pretty_assertions::assert_eq;
    use serde_json::json;

    #[test]
    fn side_chat_prompt_shows_the_first_uploaded_filename() {
        let name = r#"Field notes, "東京".docx"#;
        let path = format!("/workspace/attachments/prompt-{}/{name}", "01".repeat(32));
        let parts = [UserInput::Text {
            text: format!("Attached file {}", json!(path)),
            text_elements: vec![],
        }];
        assert_eq!(side_chat_prompt_preview(&parts).as_deref(), Some(name));
    }

    #[tokio::test]
    async fn side_chat_prompt_continues_past_non_user_items_in_both_directions() -> Result<()> {
        for order in [SortDirection::Asc, SortDirection::Desc] {
            let (client, mut requests, _events) = CloudClient::channel(1);
            let mut session = AppServerSession::new(
                crate::backend_id::BackendId::new(),
                AppServerClient::Cloud(client),
                ThreadParamsMode::Remote,
            );
            let peer = tokio::spawn(async move {
                for cursor in [None, Some("more")] {
                    let request = requests.recv().await.expect("item page");
                    let CloudOperation::Request(call) = request.operation else {
                        panic!("expected a request")
                    };
                    let ClientRequest::ThreadItemsList { params, .. } = *call else {
                        panic!("expected an item page")
                    };
                    let first = cursor.is_none();
                    let limit = if first && order == SortDirection::Asc {
                        1
                    } else {
                        16
                    };
                    assert_eq!(params.limit, Some(limit));
                    assert!(!params.defer_images && !params.omit_audio_data);
                    assert_eq!(params.sort_direction, Some(order));
                    assert_eq!(
                        params.cursor,
                        cursor.map(|c: &str| ThreadItemsListCursor::Opaque(c.into()))
                    );
                    let item = if first {
                        json!({"type":"agentMessage","id":"reply","text":"Earlier output"})
                    } else {
                        json!({"type":"userMessage","id":"prompt","content":[{"type":"text","text":"Child question","text_elements":[]}]})
                    };
                    request
                        .response
                        .send(Ok(Ok(json!({
                            "data":[{"turnId":"turn","item":item}],
                            "nextCursor":first.then_some("more"),"backwardsCursor":null
                        }))))
                        .unwrap();
                }
            });
            assert_eq!(
                session.side_chat_prompt(ThreadId::new(), order).await?,
                "Child question"
            );
            peer.await?;
        }
        Ok(())
    }
}
