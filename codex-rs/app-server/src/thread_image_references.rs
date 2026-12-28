//! Project saved media for history responses and resolve item-scoped image references.

use codex_app_server_protocol::AudioReference;
use codex_app_server_protocol::ClientResponsePayload;
use codex_app_server_protocol::DeferredImageInput;
use codex_app_server_protocol::DeferredImagePayload;
use codex_app_server_protocol::GeneratedImageRef;
use codex_app_server_protocol::ImageGenerationItem;
use codex_app_server_protocol::ImageReference;
use codex_app_server_protocol::OmittedAudioInput;
use codex_app_server_protocol::ThreadImageReadResponse;
use codex_app_server_protocol::ThreadImageRef;
use codex_app_server_protocol::ThreadItem;
use codex_app_server_protocol::ThreadItemEntry;
use codex_app_server_protocol::ThreadItemOutputDeferral;
use codex_app_server_protocol::ThreadItemPayload;
use codex_app_server_protocol::ThreadItemRows;
use codex_app_server_protocol::ThreadListEntry;
use codex_app_server_protocol::ThreadListInput;
use codex_app_server_protocol::ThreadListItem;
use codex_app_server_protocol::ThreadListRows;
use codex_app_server_protocol::ThreadListTurn;
use codex_app_server_protocol::ThreadResumeResponse;
use codex_app_server_protocol::ThreadResumeTurn;
use codex_app_server_protocol::ThreadResumeTurnsPage;
use codex_app_server_protocol::ThreadTurnRows;
use codex_app_server_protocol::ThreadTurnsListPage;
use codex_app_server_protocol::ThreadTurnsListResponse;
use codex_app_server_protocol::Turn;
use codex_app_server_protocol::TurnStatus;
use codex_app_server_protocol::UserInput;
use codex_rollout::is_rollout_image_reference;
use codex_rollout::rollout_image_dimensions;
use codex_utils_image::encoded_dimensions;
use codex_utils_image::parse_base64_image_data_url;

fn image_body(url: &str) -> Option<&str> {
    parse_base64_image_data_url(url).filter(|encoded| !encoded.is_empty())
}

fn is_deferrable_image(input: &UserInput) -> bool {
    matches!(
        input,
        UserInput::Image {
            image: ImageReference::Inline { url },
            ..
        } if is_rollout_image_reference(url.as_bytes()) || image_body(url).is_some()
    )
}

#[derive(Clone, Copy)]
pub(crate) struct ListProjection {
    pub(crate) defer_tool_output: bool,
    pub(crate) defer_images: bool,
    pub(crate) omit_audio_data: bool,
}

impl ListProjection {
    fn omits_audio(self, input: &UserInput) -> bool {
        self.omit_audio_data
            && matches!(input,
                UserInput::Audio { audio: AudioReference::Inline { url } }
                if url.get(..5).is_some_and(|prefix| prefix.eq_ignore_ascii_case("data:"))
            )
    }

    fn projects_input(self, input: &UserInput) -> bool {
        self.omits_audio(input) || (self.defer_images && is_deferrable_image(input))
    }

    pub(crate) fn may_project(self, item: &ThreadItem) -> bool {
        match &item.payload {
            ThreadItemPayload::UserMessage { content, .. } => {
                content.iter().any(|input| self.projects_input(input))
            }
            ThreadItemPayload::CommandExecution {
                aggregated_output, ..
            } => {
                self.defer_tool_output
                    && aggregated_output
                        .as_ref()
                        .is_some_and(|text| text.len() > ThreadItemOutputDeferral::PREVIEW_LENGTH)
            }
            ThreadItemPayload::McpToolCall {
                result: Some(_), ..
            } => self.defer_tool_output,
            // Checking for bare base64 can scan the entire result. Leave that to the worker.
            ThreadItemPayload::ImageGeneration(ImageGenerationItem {
                image: GeneratedImageRef::Inline { result },
                ..
            }) => self.defer_images && !result.is_empty(),
            _ => false,
        }
    }
}

/// A user input paired with the number of image attachments that precede it.
///
/// Listing and reading must agree on eligible images and their attachment positions.
/// For example, in `[text, file-backed image, inline image]`, the inline image
/// has content index `2` and uses attachment index `1` in its source key.
struct InputWithAttachmentIndex<T> {
    attachment_index: usize,
    input: T,
}

impl<T: std::borrow::Borrow<UserInput>> InputWithAttachmentIndex<T> {
    fn from_content(content: impl IntoIterator<Item = T>) -> impl Iterator<Item = Self> {
        let mut attachment_index = 0;
        content.into_iter().map(move |input| {
            let entry = Self {
                attachment_index,
                input,
            };
            // File IDs, paths and remote URLs keep their original attachment slots.
            if matches!(
                entry.input.borrow(),
                UserInput::Image { .. } | UserInput::LocalImage { .. }
            ) {
                attachment_index += 1;
            }
            entry
        })
    }

    fn reference(
        &self,
        turn_id: &str,
        id: &str,
        index: usize,
        client_id: Option<&str>,
    ) -> Option<ThreadImageRef> {
        let UserInput::Image {
            image: ImageReference::Inline { url },
            ..
        } = self.input.borrow()
        else {
            return None;
        };
        image_ref(
            turn_id,
            id,
            index.try_into().ok()?,
            url,
            image_body,
            self.source_key(client_id),
        )
    }

    fn source_key(&self, client_id: Option<&str>) -> Option<String> {
        client_id
            .filter(|id| !id.is_empty())
            .map(|id| format!("{id}:{}", self.attachment_index))
    }
}

fn generated_body(result: &str) -> Option<&str> {
    // Generated images can also be bare base64.
    if result.contains(':') {
        image_body(result)
    } else {
        (!result.is_empty()).then_some(result)
    }
}

fn image_ref(
    turn_id: &str,
    item_id: &str,
    index: u32,
    value: &str,
    inline_body: fn(&str) -> Option<&str>,
    source_key: Option<String>,
) -> Option<ThreadImageRef> {
    // Only public coordinates and dimensions may leave the server.
    let dimensions = if is_rollout_image_reference(value) {
        rollout_image_dimensions(value)
    } else {
        encoded_dimensions(inline_body(value)?)
    };
    Some(ThreadImageRef {
        turn_id: turn_id.to_owned(),
        item_id: item_id.to_owned(),
        index,
        width: dimensions.map(|[w, _]| w),
        height: dimensions.map(|[_, h]| h),
        source_key,
    })
}

fn generated_ref(turn_id: &str, id: &str, result: &str) -> Option<ThreadImageRef> {
    image_ref(
        turn_id,
        id,
        /*index*/ 0,
        result,
        generated_body,
        /*source_key*/ None,
    )
}

/// The opening prompt already travels in the summary. Other images need the
/// same public coordinates as an item read, without retaining their pixels.
pub(crate) fn metadata_refs(turn_id: &str, item: &ThreadItemPayload) -> Vec<ThreadImageRef> {
    match item {
        ThreadItemPayload::UserMessage {
            id,
            client_id,
            content,
        } => InputWithAttachmentIndex::from_content(content)
            .enumerate()
            .filter_map(|(index, entry)| entry.reference(turn_id, id, index, client_id.as_deref()))
            .collect(),
        ThreadItemPayload::ImageGeneration(ImageGenerationItem {
            id,
            image: GeneratedImageRef::Inline { result },
            ..
        }) => generated_ref(turn_id, id, result).into_iter().collect(),
        _ => Vec::new(),
    }
}

/// Project eligible inline images into the saved references used by the history API.
pub fn project_item(turn_id: &str, item: ThreadItem) -> ThreadListItem {
    project_list_item(
        turn_id,
        item,
        ListProjection {
            defer_tool_output: false,
            defer_images: true,
            omit_audio_data: false,
        },
    )
}

fn project_list_item(
    turn_id: &str,
    mut item: ThreadItem,
    options: ListProjection,
) -> ThreadListItem {
    if options.defer_tool_output {
        let deferral = ThreadItemOutputDeferral {
            command_execution: true,
            mcp_tool_call: true,
            message_text: false,
        };
        if let Some(output_tail) = deferral.defer_large_output(&mut item.payload) {
            return ThreadListItem::DeferredOutput {
                item,
                output_deferred: true,
                output_tail,
            };
        }
    }
    let payload = match item.payload {
        ThreadItemPayload::UserMessage {
            id,
            client_id,
            content,
        } if content.iter().any(|input| options.projects_input(input)) => {
            let content = InputWithAttachmentIndex::from_content(content)
                .enumerate()
                .map(|(index, entry)| {
                    if options.omits_audio(&entry.input) {
                        return ThreadListInput::Omitted(OmittedAudioInput::Audio {});
                    }
                    if options.defer_images
                        && let UserInput::Image { detail, .. } = &entry.input
                        && let Some(image_ref) =
                            entry.reference(turn_id, &id, index, client_id.as_deref())
                    {
                        return ThreadListInput::Deferred(DeferredImageInput::Image {
                            image_ref,
                            detail: *detail,
                        });
                    }
                    ThreadListInput::Input(entry.input)
                })
                .collect();
            DeferredImagePayload::UserMessage {
                id,
                client_id,
                content,
            }
        }
        // Match every field so new generation metadata can't be silently dropped.
        ThreadItemPayload::ImageGeneration(ImageGenerationItem {
            id,
            status,
            revised_prompt,
            image: GeneratedImageRef::Inline { ref result },
            transparent_background,
            failure,
            saved_path,
            saved_path_uri,
            saved_path_display,
            input_images,
            imagegen_request_id: _,
            generation_id,
            image_metadata,
        }) if options.defer_images
            && let Some(image_ref) = generated_ref(turn_id, &id, result) =>
        {
            DeferredImagePayload::ImageGeneration {
                image_ref: Box::new(image_ref),
                id,
                status,
                revised_prompt,
                transparent_background,
                failure: failure.map(Box::new),
                saved_path,
                saved_path_uri,
                saved_path_display,
                input_images,
                generation_id,
                image_metadata,
            }
        }
        _ => return ThreadListItem::Item(item),
    };
    ThreadListItem::Deferred {
        item: ThreadItem {
            payload,
            started_at_ms: item.started_at_ms,
            completed_at_ms: item.completed_at_ms,
        },
    }
}

pub(crate) fn project_items(
    items: Vec<ThreadItemEntry>,
    options: ListProjection,
) -> ThreadItemRows {
    let entries = items
        .into_iter()
        .map(|entry| ThreadListEntry {
            entry: ThreadItemEntry {
                item: project_list_item(&entry.turn_id, entry.item, options),
                turn_id: entry.turn_id,
                output_deferred: entry.output_deferred,
                started_at_ms: entry.started_at_ms,
                completed_at_ms: entry.completed_at_ms,
            },
        })
        .collect();
    ThreadListRows::Projected(entries)
}

fn project_turn(turn: Turn, options: ListProjection) -> Turn<ThreadListItem> {
    Turn {
        items: turn
            .items
            .into_iter()
            .map(|item| {
                if options.defer_images || options.omit_audio_data || options.defer_tool_output {
                    project_list_item(&turn.id, item, options)
                } else {
                    ThreadListItem::Item(item)
                }
            })
            .collect(),
        id: turn.id,
        client_turn_id: turn.client_turn_id,
        root_turn_id: turn.root_turn_id,
        items_view: turn.items_view,
        status: turn.status,
        error: turn.error,
        started_at: turn.started_at,
        completed_at: turn.completed_at,
        duration_ms: turn.duration_ms,
    }
}

pub(crate) async fn project_resume(
    response: ThreadResumeResponse,
    defer_images: bool,
    defer_tool_output: bool,
) -> Result<ClientResponsePayload, tokio::task::JoinError> {
    let defer_tool_output = defer_tool_output && !response.thread.ephemeral;
    let options = ListProjection {
        defer_tool_output,
        defer_images,
        omit_audio_data: false,
    };
    if !(defer_images || defer_tool_output)
        || !response.initial_turns_page.as_ref().is_some_and(|page| {
            page.data.iter().any(|turn| {
                turn.status != TurnStatus::InProgress
                    && turn.items.iter().any(|item| options.may_project(item))
            })
        })
    {
        return Ok(response.into());
    }
    tokio::task::spawn_blocking(move || {
        ClientResponsePayload::ThreadResume(response.map_initial_turns_page(|page| {
            ThreadResumeTurnsPage {
                data: ThreadListRows::Projected(
                    page.data
                        .into_iter()
                        .map(|turn| {
                            let settled = turn.status != TurnStatus::InProgress;
                            ThreadResumeTurn {
                                turn: project_turn(
                                    turn,
                                    ListProjection {
                                        defer_images: defer_images && settled,
                                        defer_tool_output: defer_tool_output && settled,
                                        ..options
                                    },
                                ),
                            }
                        })
                        .collect(),
                ),
                next_cursor: page.next_cursor,
                backwards_cursor: page.backwards_cursor,
            }
        }))
    })
    .await
}

pub(crate) async fn project_turns(
    page: ThreadTurnsListResponse,
    options: ListProjection,
) -> Result<ClientResponsePayload, tokio::task::JoinError> {
    if !(options.defer_images || options.omit_audio_data || options.defer_tool_output)
        || !page
            .data
            .iter()
            .flat_map(|entry| &entry.turn.items)
            .any(|item| options.may_project(item))
    {
        return Ok(page.into());
    }
    tokio::task::spawn_blocking(move || project_turn_rows(page, options).into()).await
}

fn project_turn_rows(
    page: ThreadTurnsListResponse,
    options: ListProjection,
) -> ThreadTurnsListPage<ThreadTurnRows> {
    let turns = page
        .data
        .into_iter()
        .map(|entry| ThreadListTurn {
            turn: {
                let eligible = entry.turn.items_view
                    == codex_app_server_protocol::TurnItemsView::Summary
                    || entry.turn.status != TurnStatus::InProgress;
                let settled = entry.turn.status != TurnStatus::InProgress;
                project_turn(
                    entry.turn,
                    ListProjection {
                        defer_images: options.defer_images && eligible,
                        defer_tool_output: options.defer_tool_output && settled,
                        ..options
                    },
                )
            },
            metadata: entry.metadata,
        })
        .collect();
    ThreadTurnsListPage {
        data: ThreadListRows::Projected(turns),
        has_review_history: page.has_review_history,
        items_revision: page.items_revision,
        next_cursor: page.next_cursor,
        backwards_cursor: page.backwards_cursor,
    }
}

/// Read one upload or generated result at its saved content position.
pub fn read_image(
    item: ThreadItemPayload,
    index: usize,
    key: Option<&str>,
) -> Option<ThreadImageReadResponse> {
    match item {
        ThreadItemPayload::UserMessage {
            client_id, content, ..
        } => {
            let entry = InputWithAttachmentIndex::from_content(content).nth(index)?;
            if key.is_some() && key != entry.source_key(client_id.as_deref()).as_deref() {
                return None;
            }
            let UserInput::Image {
                image: ImageReference::Inline { url },
                ..
            } = entry.input
            else {
                return None;
            };
            image_body(&url)?;
            Some(ThreadImageReadResponse::Input { url })
        }
        ThreadItemPayload::ImageGeneration(ImageGenerationItem {
            image: GeneratedImageRef::Inline { result },
            ..
        }) if index == 0 && key.is_none() => {
            generated_body(&result)?;
            Some(ThreadImageReadResponse::Generated { result })
        }
        _ => None,
    }
}
