//! Keep saved tool output available by item ID when sending ordinary conversation snapshots.
use super::JSONRPCRequest;
use super::RequestId;
use super::rpc_error;
use super::saved_images;
use codex_app_server_protocol::ThreadItemOutputDeferral;
use codex_app_server_protocol::ThreadItemPayload;
use codex_app_server_protocol::ThreadItemsReadResponse;
use codex_app_server_protocol::rpc::JSONRPCError;
use serde::Deserialize;
use serde::Serialize;
use serde_json::Value;
use serde_json::json;

pub(super) enum Projection {
    Snapshot {
        resume: bool,
        output: bool,
        images: bool,
        search_item: Option<String>,
    },
    Image(saved_images::Selection),
    ItemTypes,
    ArchivePage {
        match_item: Option<String>,
        limit: usize,
    },
    UserSearchItem(String),
    Items {
        turn_id: String,
        item_ids: Vec<String>,
    },
}

impl Projection {
    pub(super) fn take(
        req: &mut JSONRPCRequest,
        matching_daemon_build: bool,
    ) -> Result<Option<Self>, &'static str> {
        if req.method == "thread/items/read" {
            let Some(fields) = req.params.as_mut().and_then(Value::as_object_mut) else {
                return Ok(None);
            };
            let types = fields.remove("webItemTypes");
            if let Some(item) = take_user_search_item(fields)? {
                if types.is_some_and(|v| v != false)
                    || !fields
                        .get("itemIds")
                        .and_then(Value::as_array)
                        .is_some_and(|ids| ids.len() == 1 && ids[0].as_str() == Some(item.as_str()))
                {
                    return Err("Choose the saved user message being read.");
                }
                return Ok(Some(Self::UserSearchItem(item)));
            }
            return match types {
                Some(Value::Bool(true)) => Ok(Some(Self::ItemTypes)),
                None | Some(Value::Bool(false)) => Ok(None),
                _ => Err("Invalid saved item type option."),
            };
        }
        let resume = req.method == "thread/resume";
        if !resume && req.method != "thread/turns/list" {
            return Ok(None);
        }
        let page = req.params.as_mut().and_then(|params| {
            if resume {
                params.get_mut("initialTurnsPage")
            } else {
                Some(params)
            }
        });
        let Some(fields) = page.and_then(Value::as_object_mut) else {
            return Ok(None);
        };
        let preview = fields.remove("webArchivePreview");
        let wanted = fields.remove("webArchiveMatchItem");
        if preview.is_some() || wanted.is_some() {
            let invalid = "Choose a bounded page of archived turns.";
            let match_item = match (preview, wanted) {
                (Some(Value::Bool(true)), None) => None,
                (None, Some(Value::String(id))) if !id.is_empty() => Some(id),
                _ => return Err(invalid),
            };
            let limit = fields.get("limit").and_then(Value::as_u64).ok_or(invalid)?;
            let cursor = fields.get("cursor");
            if resume
                || !(1..=3).contains(&limit)
                || (match_item.is_some() && (limit != 1 || cursor.is_none()))
                || cursor.is_some_and(|v| v.as_str().is_none_or(str::is_empty))
                || fields.keys().any(|k| {
                    !matches!(
                        k.as_str(),
                        "threadId" | "limit" | "sortDirection" | "itemsView" | "cursor"
                    )
                })
                || fields.get("sortDirection").and_then(Value::as_str) != Some("desc")
                || fields.get("itemsView").and_then(Value::as_str) != Some("full")
            {
                return Err(invalid);
            }
            if matching_daemon_build {
                req.method = "thread/turns/messages".into();
                fields.remove("itemsView");
            }
            return Ok(Some(Self::ArchivePage {
                match_item,
                limit: limit as usize,
            }));
        }
        let output = fields.remove("webToolOutput");
        let images = fields.remove("webSavedImages");
        let search_item = take_user_search_item(fields)?;
        if search_item.is_some()
            && (resume
                || fields.get("limit").and_then(Value::as_u64) != Some(1)
                || fields.get("itemsView").and_then(Value::as_str) != Some("full")
                || !fields
                    .get("cursor")
                    .and_then(Value::as_str)
                    .is_some_and(|s| !s.is_empty()))
        {
            return Err("Choose a full saved turn at its message search cursor.");
        }
        let images = match images {
            Some(value @ Value::Object(_))
                if !resume && output.is_none() && search_item.is_none() =>
            {
                return saved_images::Selection::parse(value).map(|image| Some(Self::Image(image)));
            }
            None | Some(Value::Bool(false)) => false,
            Some(Value::Bool(true)) => true,
            _ => return Err("Invalid saved image option."),
        };
        if images && matching_daemon_build {
            fields.insert("deferImages".into(), Value::Bool(true));
        }
        if matching_daemon_build && output == Some(Value::Bool(true)) {
            fields.insert("deferToolOutput".into(), true.into());
        }
        match output {
            None | Some(Value::Bool(false)) if !images && search_item.is_none() => Ok(None),
            None | Some(Value::Bool(false)) => Ok(Some(Self::Snapshot {
                resume,
                output: false,
                images,
                search_item,
            })),
            Some(Value::Bool(true)) => Ok(Some(Self::Snapshot {
                resume,
                output: true,
                images,
                search_item,
            })),
            Some(value) if !resume && !images && search_item.is_none() => {
                #[derive(Deserialize)]
                #[serde(rename_all = "camelCase", deny_unknown_fields)]
                struct Items {
                    turn_id: String,
                    item_ids: Vec<String>,
                }
                let invalid = "Expected a turn and its saved item IDs.";
                let items = Items::deserialize(value).map_err(|_| invalid)?;
                if items.turn_id.is_empty()
                    || !(1..=100).contains(&items.item_ids.len())
                    || items.item_ids.iter().any(String::is_empty)
                {
                    return Err(invalid);
                }
                Ok(Some(Self::Items {
                    turn_id: items.turn_id,
                    item_ids: items.item_ids,
                }))
            }
            Some(_) => Err("Invalid saved output option."),
        }
    }

    pub(super) fn response(&self, id: &RequestId, text: &str) -> Option<String> {
        if let Self::ItemTypes = self {
            return Some(item_types(id, text));
        }
        if let Self::Snapshot {
            output,
            images,
            search_item: None,
            ..
        } = self
            && !(*output
                && (text.contains("\"commandExecution\"") || text.contains("\"mcpToolCall\"")))
            && !(*images && (text.contains("\"image\"") || text.contains("\"imageGeneration\"")))
        {
            return None;
        }
        let mut reply: Value = serde_json::from_str(text).ok()?;
        let result = reply.get_mut("result")?;
        if let Self::ArchivePage { match_item, limit } = self {
            return Some(
                match project_archive_page(result, *limit, match_item.as_deref()) {
                    Some(()) => reply.to_string(),
                    None => rpc_error(Some(id), -32603, "Invalid archived turn response."),
                },
            );
        }
        if let Self::UserSearchItem(wanted) = self {
            let rows = result.get_mut("data")?.as_array_mut()?;
            let [row] = rows.as_mut_slice() else {
                return (!rows.is_empty())
                    .then(|| rpc_error(Some(id), -32603, "Invalid saved user message response."));
            };
            let item = row.get_mut("item")?;
            if item["id"].as_str() != Some(wanted.as_str()) || item["type"] != "userMessage" {
                return Some(rpc_error(
                    Some(id),
                    -32603,
                    "The saved user message changed.",
                ));
            }
            let content = item.get_mut("content")?.as_array_mut()?;
            let count = content.len();
            content.retain(|part| part["type"] == "text");
            let removed_media = content.len() != count;
            return (project_user_search(item) || removed_media).then(|| reply.to_string());
        }
        if let Self::Image(selection) = self {
            *result = selection.read_page(result)?;
            return Some(reply.to_string());
        }
        if let Self::Items { turn_id, item_ids } = self {
            let turn = result
                .get_mut("data")?
                .as_array_mut()?
                .iter_mut()
                .find(|turn| turn["id"].as_str() == Some(turn_id));
            let matched = turn.is_some();
            let mut data = Vec::new();
            if let Some(items) = turn
                .and_then(|turn| turn.get_mut("items"))
                .and_then(Value::as_array_mut)
            {
                for item in items {
                    if matches!(
                        item["type"].as_str(),
                        Some("commandExecution" | "mcpToolCall")
                    ) && item["id"]
                        .as_str()
                        .is_some_and(|id| item_ids.iter().any(|wanted| wanted == id))
                    {
                        let mut row = json!({"turnId":turn_id});
                        row["item"] = item.take();
                        data.push(row);
                    }
                }
            }
            *result = json!({"matchedTurn":matched,"nextCursor":result["nextCursor"],
                    "backwardsCursor":result["backwardsCursor"]});
            result["data"] = Value::Array(data);
            return Some(reply.to_string());
        }
        let Self::Snapshot {
            resume,
            output,
            images,
            search_item,
        } = self
        else {
            return None;
        };
        let turns = if *resume {
            if result["thread"]["ephemeral"] == true {
                return None;
            }
            result.get_mut("initialTurnsPage")?.get_mut("data")?
        } else {
            result.get_mut("data")?
        };
        let mut changed = false;
        for turn in turns.as_array_mut()? {
            // A settled legacy turn can contain a completed tool without an item timestamp.
            let settled = matches!(
                turn["status"].as_str(),
                Some("completed" | "failed" | "interrupted")
            );
            if !settled && search_item.is_none() {
                continue;
            }
            let Some(turn_id) = turn["id"].as_str().map(str::to_owned) else {
                continue;
            };
            if let Some(items) = turn.get_mut("items").and_then(Value::as_array_mut) {
                for item in items {
                    if search_item
                        .as_deref()
                        .is_some_and(|id| item["id"].as_str() == Some(id))
                    {
                        changed |= project_user_search(item);
                    }
                    if settled && *output {
                        changed |= defer_output(item);
                    }
                    if settled && *images {
                        changed |= saved_images::project(&turn_id, item);
                    }
                }
            }
        }
        changed.then(|| reply.to_string())
    }
}

fn project_archive_page(page: &mut Value, limit: usize, wanted: Option<&str>) -> Option<()> {
    let rows = page.get_mut("data")?.as_array_mut()?;
    if rows.len() > limit {
        return None;
    }
    for turn in rows {
        turn.as_object_mut()?.retain(|key, _| {
            matches!(
                key.as_str(),
                "id" | "startedAt" | "status" | "itemsView" | "items"
            )
        });
        let items = turn.get_mut("items")?.as_array_mut()?;
        items.retain(|item| matches!(item["type"].as_str(), Some("userMessage" | "agentMessage")));
        for item in items {
            let user = item["type"] == "userMessage";
            let matched = wanted.is_some_and(|id| item["id"].as_str() == Some(id));
            item.as_object_mut()?.retain(|key, _| {
                matches!(key.as_str(), "type" | "id")
                    || if user {
                        matches!(key.as_str(), "clientId" | "content")
                    } else {
                        key == "text"
                    }
            });
            if user {
                for part in item.get_mut("content")?.as_array_mut()? {
                    part.as_object_mut()?.retain(|key, _| {
                        matches!(
                            key.as_str(),
                            "type" | "text" | "text_elements" | "textElements" | "name"
                        )
                    });
                }
            }
            if matched {
                // Deferred attachments have no URL and do not contribute to the indexed text.
                let mut message = item.clone();
                let original_parts = message["content"].as_array().map(Vec::len);
                if user {
                    message["content"]
                        .as_array_mut()?
                        .retain(|part| part["type"] == "text");
                }
                let typed = ThreadItemPayload::deserialize(message).ok()?;
                if let ThreadItemPayload::UserMessage {
                    client_id, content, ..
                } = &typed
                    && original_parts == Some(content.len())
                    && codex_app_server_protocol::is_stream_retry_input(
                        client_id.as_deref(),
                        content,
                    )
                {
                    continue;
                }
                if let Some((_, text)) = codex_thread_store::message_search_text(&typed) {
                    item["searchText"] = text.into_owned().into();
                    if user {
                        item["content"]
                            .as_array_mut()?
                            .retain(|part| part["type"] != "text");
                    } else {
                        item.as_object_mut()?.remove("text");
                    }
                }
            }
        }
    }
    Some(())
}

fn take_user_search_item(
    fields: &mut serde_json::Map<String, Value>,
) -> Result<Option<String>, &'static str> {
    match fields.remove("webUserSearchItem") {
        None => Ok(None),
        Some(Value::String(id)) if !id.is_empty() => Ok(Some(id)),
        _ => Err("Expected a saved user message ID."),
    }
}

fn project_user_search(item: &mut Value) -> bool {
    if item["type"] != "userMessage" {
        return false;
    }
    let Some(content) = item["content"].as_array() else {
        return false;
    };
    let mut parts = content
        .iter()
        .filter(|p| p["type"] == "text")
        .filter_map(|p| p["text"].as_str())
        .map(codex_protocol::protocol::strip_user_message_prefix)
        .filter(|s| !s.is_empty());
    let Some(first) = parts.next() else {
        return false;
    };
    let mut literal = std::borrow::Cow::Borrowed(first);
    for part in parts {
        literal.to_mut().push_str(part);
    }
    if !literal.contains("](") {
        return false;
    }
    let annotated = content.iter().filter(|p| p["type"] == "text").any(|p| {
        ["text_elements", "textElements"]
            .iter()
            .any(|key| p[*key].as_array().is_some_and(|items| !items.is_empty()))
    });
    let edits = if annotated {
        Vec::new()
    } else {
        codex_thread_store::user_search_edits(&literal)
    };
    item["webUserSearchEdits"] = json!(edits);
    true
}

fn item_types(id: &RequestId, text: &str) -> String {
    #[derive(Deserialize)]
    struct Reply {
        result: ThreadItemsReadResponse<Vec<Entry>>,
    }
    #[derive(Deserialize, Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Entry {
        turn_id: String,
        item: Item,
    }
    #[derive(Deserialize, Serialize)]
    struct Item {
        id: String,
        r#type: String,
    }
    match serde_json::from_str::<Reply>(text) {
        Ok(reply) => json!({"id":id,"result":reply.result}).to_string(),
        Err(_) => match serde_json::from_str::<JSONRPCError>(text) {
            Ok(error) => json!({"id":id,"error":error.error}).to_string(),
            Err(_) => rpc_error(Some(id), -32603, "Invalid saved item types."),
        },
    }
}

fn defer_output(value: &mut Value) -> bool {
    if !matches!(
        value["type"].as_str(),
        Some("commandExecution" | "mcpToolCall")
    ) {
        return false;
    }
    if value["outputDeferred"] == true {
        let fields = value.as_object_mut().expect("tool item is an object");
        fields.remove("outputDeferred");
        if let Some(tail) = fields.remove("outputTail") {
            fields.insert("webOutputTail".into(), tail);
        }
        fields.insert("webOutputDeferred".into(), true.into());
        return true;
    }
    let bytes = if value["type"] == "commandExecution" {
        value["aggregatedOutput"].as_str().map_or(0, str::len)
    } else {
        value["result"]["content"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|block| block["text"].as_str())
            .map(str::len)
            .sum()
    };
    if bytes <= ThreadItemOutputDeferral::PREVIEW_LENGTH {
        return false;
    }
    let Ok(mut item) = ThreadItemPayload::deserialize(&*value) else {
        return false;
    };
    let options = ThreadItemOutputDeferral {
        command_execution: true,
        mcp_tool_call: true,
        message_text: false,
    };
    let Some(command_tail) = options.defer_large_output(&mut item) else {
        return false;
    };
    // Only replace the output field. A newer daemon can return additional item metadata.
    if let Some(tail) = command_tail {
        value["aggregatedOutput"] = Value::Null;
        value["webOutputTail"] = tail.into();
    } else {
        value["result"]["content"] = json!([]);
    }
    value["webOutputDeferred"] = true.into();
    true
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agents_web::BrowserTab;
    use crate::agents_web::browser_daemon_message;

    fn command(id: &str, status: &str, output: &str) -> Value {
        json!({"type":"commandExecution","id":id,"command":"echo report","cwd":"/project",
            "commandActions":[],"status":status,"exitCode":if status=="completed" {0}else{1},
            "aggregatedOutput":output,"completedAtMs":45,"additionalMetadata":"kept"})
    }

    #[test]
    fn archive_match_turn_projects_only_the_selected_messages_index_text() {
        let user = json!({"type":"userMessage","id":"u","content":[
            {"type":"text","text":"Hello ["},{"type":"text","text":"shore](https://example.org/)"},
            {"type":"image","imageRef":{"sourceKey":"file-key"}},{"type":"mention","name":"task","path":"/private"}
        ]});
        let assistant = json!({"type":"agentMessage","id":"a","text":"**Harbor** [view](path)"});
        let page = json!({"data":[{"id":"t","items":[user, command("tool","completed","tool output"), assistant]}],
            "backwardsCursor":"attempt","nextCursor":"older"});
        for (wanted, index, expected) in [("a", 1, "Harbor view"), ("u", 0, "Hello shore")] {
            let mut request: JSONRPCRequest = serde_json::from_value(json!({"id":7,"method":"thread/turns/list","params":{
                "threadId":"t","limit":1,"sortDirection":"desc","itemsView":"full","cursor":"attempt","webArchiveMatchItem":wanted
            }})).unwrap();
            let projection = Projection::take(&mut request, true).unwrap().unwrap();
            let params = request.params.as_ref().unwrap();
            assert_eq!(request.method, "thread/turns/messages");
            assert_eq!(
                params,
                &json!({"threadId":"t","cursor":"attempt","limit":1,"sortDirection":"desc"})
            );
            let wire = projection
                .response(&request.id, &json!({"id":7,"result":page}).to_string())
                .unwrap();
            let reply: Value = serde_json::from_str(&wire).unwrap();
            let items = reply["result"]["data"][0]["items"].as_array().unwrap();
            assert_eq!(items.len(), 2);
            assert_eq!(items[index]["searchText"], expected);
            assert!(items[1 - index].get("searchText").is_none());
            let media = &items[0]["content"].as_array().unwrap()[if index == 0 { 0 } else { 2 }..];
            assert_eq!(
                media,
                &[
                    json!({"type":"image"}),
                    json!({"type":"mention","name":"task"})
                ]
            );
            if index == 1 {
                assert!(items[index].get("text").is_none());
            }
            assert_eq!(reply["result"]["backwardsCursor"], "attempt");
            assert!(!wire.contains("tool output") && !wire.contains("file-key"));
        }
    }

    #[test]
    fn archive_preview_omits_tool_and_media_bytes_and_preserves_retry_identity() {
        let payload = "X".repeat(1024 * 1024);
        let retry_id = "12345678-1234-4abc-8abc-1234567890ab";
        let retry = format!(
            "[Codex stream retry {retry_id}]\nStop unless the local recovery hook admits this retry."
        );
        let genuine = json!({"type":"userMessage","id":"u","clientId":retry_id,
            "content":[{"type":"text","text":retry},{"type":"image","url":payload},
                {"type":"audio","url":payload},{"type":"localImage","path":"/private"}]});
        let carrier = json!({"type":"userMessage","id":"retry","clientId":retry_id,"content":[{"type":"text","text":retry}]});
        let page = json!({"data":[{"id":"reused","startedAt":900,"itemsView":"full","items":[
            genuine,command("large","completed",&payload),{"id":"a","type":"agentMessage","text":"Full reply."}]},
            {"id":"reused","status":"completed","items":[carrier]}],"backwardsCursor":"newer","nextCursor":"older"});
        let full = json!({"id":1,"result":page}).to_string();
        let mut request: JSONRPCRequest = serde_json::from_value(json!({"id":1, "method":"thread/turns/list","params":{
            "threadId":"saved","limit":3,"itemsView":"full","sortDirection":"desc","webArchivePreview":true
        }})).unwrap();
        let projection = Projection::take(&mut request, false).unwrap().unwrap();
        assert_eq!(request.method, "thread/turns/list");
        assert_eq!(
            request.params,
            Some(json!({"threadId":"saved","limit":3,"itemsView":"full","sortDirection":"desc"}))
        );
        let wire = projection.response(&request.id, &full).unwrap();
        let reply: Value = serde_json::from_str(&wire).unwrap();
        assert_eq!(reply["result"]["nextCursor"], "older");
        assert_eq!(reply["result"]["backwardsCursor"], "newer");
        let rows = reply["result"]["data"].as_array().unwrap();
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0]["id"], rows[1]["id"]);
        assert_eq!(rows[1]["items"][0], carrier);
        assert_eq!(rows[0]["items"].as_array().unwrap().len(), 2);
        assert_eq!(rows[0]["items"][1]["text"], "Full reply.");
        let content = rows[0]["items"][0]["content"].as_array().unwrap();
        assert_eq!(content[0]["text"], retry);
        assert_eq!(
            content[1..],
            [
                json!({"type":"image"}),
                json!({"type":"audio"}),
                json!({"type":"localImage"})
            ]
        );
        assert!(!wire.contains(&payload[..128]));
        assert!(full.len() > 3 * 1024 * 1024 && wire.len() < 1024);

        let mut targeted = json!({"data":[rows[0].clone()]});
        project_archive_page(&mut targeted, 1, Some("u")).unwrap();
        let projected = &targeted["data"][0]["items"][0];
        assert_eq!(projected["searchText"], retry);
        assert_eq!(projected["content"].as_array().unwrap().len(), 3);
        let mut retry_only = json!({"data":[rows[1].clone()]});
        project_archive_page(&mut retry_only, 1, Some("retry")).unwrap();
        assert_eq!(retry_only["data"][0]["items"][0], carrier);
    }

    #[test]
    fn saved_user_link_edits_apply_to_the_selected_item_in_both_read_methods() {
        let mut user = json!({"type":"userMessage","id":"u","content":[
            {"type":"text","text":"context ## My request for Codex: 🎣 ["},
            {"type":"text","text":"**calm bay**](link \"Title\")"},
            {"type":"audio","url":"data:audio/wav;base64,YQ=="}
        ]});
        for (method, params) in [
            (
                "thread/turns/list",
                json!({"threadId":"s","cursor":"c","limit":1,"itemsView":"full","webToolOutput":true}),
            ),
            (
                "thread/items/read",
                json!({"threadId":"s","turnId":"t","itemIds":["u"],"deferImages":true}),
            ),
        ] {
            let other = json!({"type":"userMessage","id":"other","content":[{"type":"text","text":"[another](url)"}]});
            for annotated in [false, true] {
                user["content"][1]["text_elements"] = if annotated {
                    json!([{"placeholder":"input"}])
                } else {
                    json!([])
                };
                let rows = if method == "thread/turns/list" {
                    json!([{"id":"t","status":"inProgress","items":[user,other]}])
                } else {
                    json!([{"turnId":"t","item":user}])
                };
                let mut request: JSONRPCRequest =
                    serde_json::from_value(json!({"id":3,"method":method,"params":params}))
                        .unwrap();
                request.params.as_mut().unwrap()["webUserSearchItem"] = "u".into();
                let projection = Projection::take(&mut request, false).unwrap().unwrap();
                assert!(
                    request
                        .params
                        .as_ref()
                        .unwrap()
                        .get("webUserSearchItem")
                        .is_none()
                );
                let result = projection
                    .response(
                        &request.id,
                        &json!({"id":3,"result":{"data":rows}}).to_string(),
                    )
                    .unwrap();
                let wire: Value = serde_json::from_str(&result).unwrap();
                let row = &wire["result"]["data"][0];
                let item = if method == "thread/turns/list" {
                    assert_eq!(row["items"][1], other);
                    &row["items"][0]
                } else {
                    &row["item"]
                };
                let edits = item["webUserSearchEdits"].as_array().unwrap();
                if method == "thread/items/read" {
                    assert_eq!(
                        item["content"],
                        json!(&user["content"].as_array().unwrap()[..2])
                    );
                } else {
                    assert_eq!(item["content"], user["content"]);
                }
                if annotated {
                    assert!(edits.is_empty());
                } else {
                    assert_eq!(edits.len(), 2);
                    assert_eq!(edits[0], json!({"start":3,"end":6,"text":""}));
                    assert_eq!(edits[1]["start"], 14);
                    assert_eq!(edits[1]["text"], "");
                }
            }
        }
    }

    #[test]
    fn requests_native_snapshot_deferral_only_from_matching_daemons() {
        for matching in [false, true] {
            for method in ["thread/resume", "thread/turns/list"] {
                let page = json!({"itemsView":"full","webSavedImages":true,"webToolOutput":true});
                let params = if method == "thread/resume" {
                    json!({"threadId":"t","initialTurnsPage":page})
                } else {
                    page
                };
                let mut request: JSONRPCRequest =
                    serde_json::from_value(json!({"id":1,"method":method,"params":params}))
                        .unwrap();
                let mut tab = BrowserTab {
                    matching_daemon_build: matching,
                    ..Default::default()
                };
                tab.prepare_request(&mut request).unwrap();
                let params = request.params.unwrap();
                let page = params.get("initialTurnsPage").unwrap_or(&params);
                assert_eq!(
                    page.get("deferImages"),
                    matching.then(|| Value::Bool(true)).as_ref()
                );
                assert_eq!(
                    page.get("deferToolOutput"),
                    matching.then(|| Value::Bool(true)).as_ref()
                );
                assert!(page.get("webToolOutput").is_none());
                assert!(page.get("webSavedImages").is_none());
            }
        }
    }

    #[test]
    fn saved_output_resumes_atomically_and_only_defers_eligible_results() {
        let mut tab = BrowserTab::default();
        let mut request: JSONRPCRequest = serde_json::from_value(json!({"id":4,"method":"thread/resume","params":{
            "threadId":"session","excludeTurns":true,"initialTurnsPage":{"itemsView":"full","webToolOutput":true}}})).unwrap();
        tab.prepare_request(&mut request).unwrap();
        assert_eq!(
            request.params.unwrap()["initialTurnsPage"],
            json!({"itemsView":"full"})
        );
        let output = "line of saved output\n".repeat(300);
        let tool = json!({"type":"mcpToolCall","id":"m","server":"fixture","tool":"read","status":"completed",
            "arguments":{},"result":{"content":[{"type":"text","text":output}]},"completedAtMs":null});
        let mut rich = tool.clone();
        rich["result"]["structuredContent"] = json!({"result":"rich"});
        let ok = command("ok", "completed", &output);
        let failed = command("error", "failed", &output);
        let short = command("short", "completed", "done");
        let turns = json!([{"id":"saved","status":"completed","items":[ok,failed,short,tool,rich]},
            {"id":"live","status":"inProgress","items":[ok]}]);
        let reply=json!({"id":4,"result":{"thread":{"id":"session","cwd":"/project","ephemeral":false},"initialTurnsPage":{"data":turns,"nextCursor":"older"}}}).to_string();
        let wire = browser_daemon_message(&reply, &mut tab, true).unwrap();
        let received: Value = serde_json::from_str(&wire).unwrap();
        let page = &received["result"]["initialTurnsPage"];
        let items = &page["data"][0]["items"];
        assert_eq!(page["nextCursor"], "older");
        assert_eq!(items[0]["webOutputDeferred"], true);
        assert_eq!(items[0]["additionalMetadata"], "kept");
        assert_eq!(items[0]["aggregatedOutput"], Value::Null);
        assert!(output.ends_with(items[0]["webOutputTail"].as_str().unwrap()));
        assert_eq!(items[1], failed);
        assert_eq!(items[2], short);
        assert_eq!(items[3]["webOutputDeferred"], true);
        assert_eq!(items[3]["result"]["content"], json!([]));
        assert_eq!(items[4], rich);
        assert_eq!(page["data"][1], turns[1]);
        assert!(tab.output_reads.is_empty());
        assert_eq!(
            browser_daemon_message(&reply, &mut tab, true).unwrap(),
            reply
        );
    }

    #[test]
    fn native_output_previews_keep_the_browser_item_contract() {
        let unicode = "🔎".repeat(2048);
        let mut command_item = command("c", "completed", &unicode);
        assert!(!defer_output(&mut command_item));
        command_item["aggregatedOutput"] = format!("prefix{unicode}").into();
        assert!(defer_output(&mut command_item));
        let mut projected = command("c", "completed", "");
        projected["aggregatedOutput"] = Value::Null;
        projected["outputTail"] = unicode.into();
        projected["outputDeferred"] = true.into();
        assert!(defer_output(&mut projected));
        assert_eq!(projected, command_item);
    }

    #[test]
    fn saved_output_reads_only_the_requested_legacy_items_in_their_turn() {
        let mut req: JSONRPCRequest =
            serde_json::from_value(json!({"id":"read","method":"thread/turns/list","params":{
          "cursor":"older","webToolOutput":{"turnId":"t","itemIds":["a"]}}}))
            .unwrap();
        let plan = Projection::take(&mut req, false).unwrap().unwrap();
        assert_eq!(req.params.unwrap(), json!({"cursor":"older"}));
        let item = command("a", "completed", &"original 🦀\n".repeat(8192));
        let raw = json!({"id":"read","result":{"data":[{"id":"other","items":[command("a","completed","other")]},{"id":"t","items":[item,command("b","completed","unrequested")]}],"nextCursor":"more","backwardsCursor":"start"}});
        let projected: Value =
            serde_json::from_str(&plan.response(&req.id, &raw.to_string()).unwrap()).unwrap();
        assert_eq!(
            projected,
            json!({"id":"read","result":{"matchedTurn":true,"data":[{"turnId":"t","item":item}],"nextCursor":"more","backwardsCursor":"start"}})
        );
        let unmatched = r#"{"id":"read","result":{"data":[{"id":"other","items":[]}],"nextCursor":"more"}}"#;
        let empty: Value =
            serde_json::from_str(&plan.response(&req.id, unmatched).unwrap()).unwrap();
        assert_eq!(
            empty["result"],
            json!({"matchedTurn":false,"data":[],"nextCursor":"more","backwardsCursor":null})
        );
        assert!(
            plan.response(
                &req.id,
                r#"{"id":"read","error":{"code":-1,"message":"Unavailable"}}"#
            )
            .is_none()
        );
    }

    #[test]
    fn saved_item_types_only_send_identifiers_and_types() {
        let mut tab = BrowserTab::default();
        let mut req: JSONRPCRequest = serde_json::from_value(json!({
            "id":"lookup","method":"thread/items/read",
            "params":{"threadId":"s","turnId":"t","itemIds":["u","a"],"deferImages":true,"webItemTypes":true}
        })).unwrap();
        let native = json!({"threadId":"s","turnId":"t","itemIds":["u","a"],"deferImages":true});
        let ids = json!([{"turnId":"t","item":{"id":"u","type":"userMessage"}},
            {"turnId":"t","item":{"id":"a","type":"agentMessage"}}]);
        let mut rows = ids.clone();
        rows[0]["item"]["content"] = json!([{"type":"text","text":"full prompt"}]);
        rows[1]["item"]["text"] = json!("full reply");
        rows[1]["additionalMetadata"] = json!("unneeded");
        let error = json!({"id":"lookup","error":{"code":-32602,"message":"No such turn"}});
        for (reply, expected) in [
            (
                json!({"id":"lookup","result":{"data":rows}}),
                json!({"id":"lookup","result":{"data":ids}}),
            ),
            (error.clone(), error),
            (
                json!({"id":"lookup","result":{"data":[{"item":{"text":"full reply"}}]}}),
                json!({"id":"lookup","error":{"code":-32603,"message":"Invalid saved item types."}}),
            ),
        ] {
            req.params.as_mut().unwrap()["webItemTypes"] = true.into();
            tab.prepare_request(&mut req).unwrap();
            assert_eq!(req.params.as_ref().unwrap(), &native);
            let reply = reply.to_string();
            let wire = browser_daemon_message(&reply, &mut tab, true).unwrap();
            assert_eq!(serde_json::from_str::<Value>(&wire).unwrap(), expected);
            assert!(tab.output_reads.is_empty());
        }
    }
}
