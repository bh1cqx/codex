//! Project saved history into session-list previews without changing conversation reads.
use super::DaemonEnvelope;
use super::JSONRPCRequest;
use super::RequestId;
use super::ThreadId;
use super::prefixed_browser_id;
use super::rpc_error;
use codex_app_server_protocol::ThreadItemOutputDeferral;
use serde::Deserialize;
use serde_json::Value;
use serde_json::json;
use std::collections::HashMap;

pub(super) const METHOD: &str = "web/catalog/latestTurnPreview";
pub(super) const PREFIX: &str = "web-catalog-preview:";

const TURN_PAGE_PREFIX: &str = "web-catalog-preview:turns:";
const ITEM_PAGE_PREFIX: &str = "web-catalog-preview:items:";
const FIRST_ITEMS_PREFIX: &str = "web-catalog-preview:first-items:";

#[derive(Default)]
pub(super) struct FirstItemPages(HashMap<RequestId, FirstItemPage>);

struct FirstItemPage {
    thread: Option<ThreadId>,
    full: Vec<String>,
    turns: Option<Value>,
}

pub(super) enum FirstItemReply {
    Request(Value),
    Response(Value),
}

impl FirstItemPages {
    pub(super) fn contains(&self, id: &RequestId) -> bool {
        self.0.contains_key(id)
    }

    pub(super) fn interrupted(&mut self, wire: &RequestId) -> Option<RequestId> {
        let id = prefixed_browser_id(wire, FIRST_ITEMS_PREFIX)?;
        self.0.remove(&id)?;
        Some(id)
    }

    pub(super) fn account_changed(&mut self) {
        for page in self.0.values_mut() {
            page.thread = None;
        }
    }

    pub(super) fn prepare(
        &mut self,
        req: &mut JSONRPCRequest,
        temporary: Option<&str>,
    ) -> Result<(), &'static str> {
        if req.method != "thread/turns/list" {
            return Ok(());
        }
        let Some(params) = req.params.as_mut().and_then(Value::as_object_mut) else {
            return Ok(());
        };
        let Some(full) = params.remove("webCatalogItemPage") else {
            return Ok(());
        };
        let invalid = "Expected the newest turn of a saved catalog session.";
        let owner = params
            .get("threadId")
            .and_then(Value::as_str)
            .ok_or(invalid)?;
        let thread = ThreadId::from_string(owner).map_err(|_| invalid)?;
        if self.0.len() >= 16 {
            return Ok(());
        }
        if thread.to_string() != owner
            || Some(owner) == temporary
            || params.get("limit").and_then(Value::as_u64) != Some(1)
            || params.get("itemsView").and_then(Value::as_str) != Some("notLoaded")
            || params.get("sortDirection").and_then(Value::as_str) != Some("desc")
            || params.get("cursor").is_some_and(|v| !v.is_null())
            || params.keys().any(|key| {
                !matches!(
                    key.as_str(),
                    "threadId" | "limit" | "itemsView" | "sortDirection" | "cursor"
                )
            })
        {
            return Err(invalid);
        }
        let full = serde_json::from_value(full).map_err(|_| invalid)?;
        self.0.insert(
            req.id.clone(),
            FirstItemPage {
                thread: Some(thread),
                full,
                turns: None,
            },
        );
        req.id = RequestId::String(format!("{FIRST_ITEMS_PREFIX}{}", json!(req.id)));
        Ok(())
    }

    pub(super) fn advance(
        &mut self,
        text: &str,
        defer_images: bool,
        matching_daemon: bool,
    ) -> Option<FirstItemReply> {
        if self.0.is_empty() {
            return None;
        }
        let envelope: DaemonEnvelope = serde_json::from_str(text).ok()?;
        if envelope.method.is_some() {
            return None;
        }
        let wire = envelope.id?;
        let id = prefixed_browser_id(&wire, FIRST_ITEMS_PREFIX)?;
        let mut page = self.0.remove(&id)?;
        let Some(thread) = page.thread else {
            return Some(FirstItemReply::Response(
                json!({"id":id,"error":{"code":-32000,"message":"The session catalog changed."}}),
            ));
        };
        if let Some(mut turns) = page.turns.take() {
            let Some(mut reply) = project(&id, text, Projection::ItemPage, Some(&page.full)) else {
                return Some(FirstItemReply::Response(turns));
            };
            if let Some(error) = reply.get_mut("error") {
                turns["result"]["catalogItemError"] = error.take();
            } else if let Some(items) = reply.get_mut("result")
                && items.get("nextCursor").is_some_and(|cursor| {
                    cursor.is_null() || cursor.as_str().is_some_and(|s| !s.is_empty())
                })
                && items["data"].as_array().is_some_and(|rows| {
                    rows.len() <= 16
                        && (!rows.is_empty() || items["nextCursor"].is_null())
                        && rows.iter().all(|r| {
                            r["turnId"] == turns["result"]["data"][0]["id"]
                                && r["item"]["id"].as_str().is_some_and(|s| !s.is_empty())
                                && r["item"]["type"].is_string()
                        })
                })
            {
                turns["result"]["catalogItemPage"] = items.take();
            }
            return Some(FirstItemReply::Response(turns));
        }

        let mut turns: Value = serde_json::from_str(text).ok()?;
        turns["id"] = json!(id);
        let Some(turn) = turns["result"]["data"]
            .as_array()
            .filter(|rows| rows.len() == 1)
            .and_then(|rows| rows[0]["id"].as_str())
            .filter(|id| !id.is_empty())
        else {
            return Some(FirstItemReply::Response(turns));
        };
        let mut params = json!({"threadId":thread,"turnId":turn,"limit":16,"sortDirection":"desc",
            "deferOutput":{"commandExecution":true,"mcpToolCall":true}});
        if defer_images {
            params["deferImages"] = true.into();
        }
        if matching_daemon {
            params["omitAudioData"] = true.into();
            if page.full.is_empty() {
                params["deferOutput"]["messageText"] = true.into();
            }
        }
        page.turns = Some(turns);
        self.0.insert(id, page);
        Some(FirstItemReply::Request(
            json!({"id":wire,"method":"thread/items/list","params":params}),
        ))
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Projection {
    LatestTurn,
    TurnPage,
    ItemPage,
}

pub(super) fn browser_id(wire_id: &RequestId) -> Option<(RequestId, Projection)> {
    for (prefix, projection) in [
        (TURN_PAGE_PREFIX, Projection::TurnPage),
        (ITEM_PAGE_PREFIX, Projection::ItemPage),
        (PREFIX, Projection::LatestTurn),
    ] {
        if let Some(id) = prefixed_browser_id(wire_id, prefix) {
            return Some((id, projection));
        }
    }
    None
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct MessageExcerpts {
    full_message_ids: Vec<String>,
}

pub(super) fn prepare(
    request: &mut JSONRPCRequest,
    excerpts: &mut HashMap<RequestId, Vec<String>>,
    matching_daemon: bool,
) -> Result<bool, &'static str> {
    if request.method != METHOD {
        let prefix = match request.method.as_str() {
            "thread/turns/list" => TURN_PAGE_PREFIX,
            "thread/items/list" => ITEM_PAGE_PREFIX,
            _ => return Ok(false),
        };
        let Some(params) = request.params.as_mut().and_then(Value::as_object_mut) else {
            return Ok(false);
        };
        let full = match params.remove("webCatalogPreview") {
            Some(Value::Bool(true)) => None,
            Some(value @ Value::Object(_)) => Some(
                MessageExcerpts::deserialize(value)
                    .map_err(|_| "Expected catalog message IDs.")?
                    .full_message_ids,
            ),
            _ => return Ok(false),
        };
        if request.method == "thread/items/list"
            && let Some(output) = params.get_mut("deferOutput").and_then(Value::as_object_mut)
        {
            // Expanded messages and legacy previews need the complete native text.
            if matching_daemon && full.as_ref().is_some_and(Vec::is_empty) {
                output.insert("messageText".into(), true.into());
            } else {
                output.remove("messageText");
            }
        }
        request.id = RequestId::String(format!("{prefix}{}", json!(request.id)));
        if let Some(full) = full {
            excerpts.insert(request.id.clone(), full);
        }
        return Ok(true);
    }

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    struct Params {
        thread_id: String,
        full_message_ids: Option<Vec<String>>,
    }
    let invalid = "Expected a saved session ID for the catalog preview.";
    let params =
        Params::deserialize(request.params.as_ref().ok_or(invalid)?).map_err(|_| invalid)?;
    let id = ThreadId::from_string(&params.thread_id).map_err(|_| invalid)?;
    if id.to_string() != params.thread_id {
        return Err(invalid);
    }
    request.id = RequestId::String(format!("{PREFIX}{}", json!(request.id)));
    if let Some(full) = params.full_message_ids {
        excerpts.insert(request.id.clone(), full);
    }
    request.method = "thread/turns/list".to_owned();
    request.params =
        Some(json!({"threadId":id,"limit":1,"sortDirection":"desc","itemsView":"full"}));
    Ok(true)
}

pub(super) fn response(
    id: &RequestId,
    text: &str,
    projection: Projection,
    full: Option<&[String]>,
) -> String {
    project(id, text, projection, full).map_or_else(
        || rpc_error(Some(id), -32603, "Invalid catalog turn preview."),
        |reply| reply.to_string(),
    )
}

fn project(
    id: &RequestId,
    text: &str,
    projection: Projection,
    full: Option<&[String]>,
) -> Option<Value> {
    let mut reply: Value = serde_json::from_str(text).ok()?;
    let envelope = reply.as_object_mut()?;
    envelope.insert("id".to_owned(), json!(id));
    if let Some(error) = envelope.get("error") {
        return (error.is_object() && !envelope.contains_key("result")).then_some(reply);
    }
    let result = envelope.get_mut("result")?.as_object_mut()?;
    let rows = result.get_mut("data")?.as_array_mut()?;
    if projection == Projection::LatestTurn && rows.len() > 1 {
        return None;
    }
    for row in rows {
        if projection == Projection::ItemPage {
            project_item(row.get_mut("item")?, projection, full)?;
            if row["outputDeferred"] == true
                && row["item"]["webCatalogTextDeferred"] == true
                && matches!(
                    row["item"]["type"].as_str(),
                    Some("userMessage" | "agentMessage")
                )
            {
                row.as_object_mut()?.remove("outputDeferred");
            }
        } else {
            let turn = row.as_object_mut()?;
            turn.remove("itemsView");
            for item in turn.get_mut("items")?.as_array_mut()? {
                project_item(item, projection, full)?;
            }
        }
    }
    result.insert("catalogPreview".to_owned(), true.into());
    Some(reply)
}

fn project_item(item: &mut Value, projection: Projection, full: Option<&[String]>) -> Option<()> {
    if projection == Projection::LatestTurn {
        let fields = item.as_object_mut()?;
        let kind = fields.get("type")?.as_str()?;
        fields.get("id")?.as_str()?;
        if !matches!(kind, "userMessage" | "agentMessage") {
            // The catalog uses the last item's identity to invalidate cached snippets.
            fields.retain(|key, _| key == "id" || key == "type");
            return Some(());
        }
    }
    if let Some(full) = full
        && let Some(id) = item["id"].as_str()
        && !full.iter().any(|saved| saved == id)
    {
        excerpt_message(item);
    }
    if item["type"] == "userMessage" {
        if let Some(content) = item.get_mut("content").and_then(Value::as_array_mut) {
            for part in content {
                if matches!(part["type"].as_str(), Some("image" | "audio"))
                    && part["url"]
                        .as_str()
                        .and_then(|url| url.split_once(':'))
                        .is_some_and(|(scheme, _)| scheme.eq_ignore_ascii_case("data"))
                    && let Some(fields) = part.as_object_mut()
                {
                    fields.remove("url");
                }
            }
        }
    } else if item["type"] == "imageGeneration"
        && item["result"]
            .as_str()
            .is_some_and(|result| !result.is_empty())
        && let Some(fields) = item.as_object_mut()
    {
        fields.remove("result");
    } else if let Some(fields) = item.as_object_mut() {
        omit_tool_bodies(fields);
    }
    Some(())
}

// The client caches 240 UTF-16 units and checks the following grapheme and word boundary.
const MESSAGE_PREFIX_CHARS: usize = ThreadItemOutputDeferral::MESSAGE_PREFIX_CHARS;

fn excerpt_message(item: &mut Value) {
    match item["type"].as_str() {
        Some("agentMessage") => {
            let Some(Value::String(text)) = item.get_mut("text") else {
                return;
            };
            let Some((end, _)) = text.char_indices().nth(MESSAGE_PREFIX_CHARS) else {
                return;
            };
            // A follow-up label near the start can depend on markup beyond the visible prefix.
            if text[..end].contains(":codex-followup[") {
                return;
            }
            text.truncate(end);
        }
        Some("userMessage") => {
            let Some(content) = item.get_mut("content").and_then(Value::as_array_mut) else {
                return;
            };
            // The browser parses structured answers from the complete question reply envelope.
            if content
                .iter()
                .filter_map(|part| part["text"].as_str())
                .any(ThreadItemOutputDeferral::ends_question_reply)
            {
                return;
            }
            let files = content
                .iter()
                .map(|part| {
                    if part["type"] != "text"
                        || part["text_elements"]
                            .as_array()
                            .is_some_and(|spans| !spans.is_empty())
                    {
                        return None;
                    }
                    codex_protocol::queue_display::file_preview_alias(part["text"].as_str()?)
                })
                .collect::<Option<Vec<_>>>();
            let mut remaining = MESSAGE_PREFIX_CHARS;
            let mut first = true;
            let mut has_text = false;
            let mut shortened = false;
            for part in content {
                if part["type"] != "text" {
                    continue;
                }
                let Some(Value::String(text)) = part.get_mut("text") else {
                    continue;
                };
                // Match the browser’s String.trim when classifying whitespace beside an image.
                has_text |= text.chars().any(ThreadItemOutputDeferral::has_catalog_text);
                if !first {
                    remaining = remaining.saturating_sub(1);
                }
                first = false;
                if let Some((end, _)) = text.char_indices().nth(remaining) {
                    text.truncate(end);
                    remaining = 0;
                    shortened = true;
                    if let Some(fields) = part.as_object_mut() {
                        fields.remove("text_elements");
                    }
                } else {
                    remaining -= text.chars().count();
                }
            }
            if !shortened {
                return;
            }
            item["webCatalogHasText"] = has_text.into();
            if let Some(names) = files {
                let label = names.join(", ");
                item["webCatalogPromptFiles"] = if label.encode_utf16().take(241).count() > 240 {
                    if names.len() == 1 {
                        "1 file attached".into()
                    } else {
                        format!("{} files attached", names.len())
                    }
                } else {
                    label
                }
                .into();
            }
        }
        _ => return,
    }
    item["webCatalogTextDeferred"] = true.into();
}

fn omit_tool_bodies(fields: &mut serde_json::Map<String, Value>) {
    match fields.get("type").and_then(Value::as_str) {
        Some("commandExecution") => {
            fields.remove("aggregatedOutput");
            fields.remove("webOutputTail");
        }
        Some("mcpToolCall") => {
            fields.remove("arguments");
            if let Some(result) = fields.get_mut("result")
                && !result.is_null()
            {
                // The activity label uses the failure flag. Opening the conversation reads the full result.
                let is_error = result.get("isError").and_then(Value::as_bool);
                *result = json!({"content":[]});
                if let Some(is_error) = is_error {
                    result["isError"] = is_error.into();
                }
            }
            if let Some(error) = fields.get_mut("error").and_then(Value::as_object_mut) {
                error.remove("message");
                error.remove("data");
            }
        }
        Some("dynamicToolCall") => {
            fields.remove("arguments");
            fields.remove("contentItems");
        }
        Some("functionCallOutput") => {
            fields.remove("output");
        }
        Some("fileChange") => {
            if let Some(changes) = fields.get_mut("changes").and_then(Value::as_array_mut) {
                for change in changes.iter_mut().filter_map(Value::as_object_mut) {
                    change.remove("diff");
                }
            }
        }
        Some("collabAgentToolCall") => {
            fields.remove("prompt");
            if let Some(agents) = fields
                .get_mut("agentsStates")
                .and_then(Value::as_object_mut)
            {
                for agent in agents.values_mut().filter_map(Value::as_object_mut) {
                    agent.remove("message");
                }
            }
        }
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use super::super::BrowserRequest;
    use super::super::BrowserTab;
    use super::super::browser_daemon_message;
    use super::super::client_message;
    use super::*;

    #[test]
    fn bounded_item_pages_restore_the_browser_id_and_existing_projection() {
        let owner = ThreadId::new().to_string();
        let mut tab = BrowserTab::default();
        let req = json!({"id":17,"method":"thread/turns/list","params":{"threadId":owner,"limit":1,
                         "sortDirection":"desc","itemsView":"notLoaded","webCatalogItemPage":["expanded"]}});
        let original = json!({"id":17,"result":{"data":[{"id":"turn","items":[],"status":"inProgress"}],"nextCursor":"older-turn"}});
        let long = "t".repeat(700);
        for (matching, images) in [(true, false), (false, true)] {
            let Some(BrowserRequest::Forward(wire)) =
                client_message(&req.to_string(), &mut tab, "/").unwrap()
            else {
                panic!("expected header read")
            };
            assert!(client_message(&req.to_string(), &mut tab, "/").is_err());
            let wire: Value = serde_json::from_str(&wire).unwrap();
            assert!(wire["params"].get("webCatalogItemPage").is_none());
            let mut header = original.clone();
            header["id"] = wire["id"].clone();
            let Some(FirstItemReply::Request(items)) =
                tab.catalog_item_pages
                    .advance(&header.to_string(), images, matching)
            else {
                panic!("expected bounded items")
            };
            assert_eq!(items["method"], "thread/items/list");
            assert_eq!(items["id"], wire["id"]);
            let params = &items["params"];
            assert_eq!(params["threadId"], owner);
            assert_eq!(params["turnId"], "turn");
            assert_eq!(params["limit"], 16);
            assert_eq!(params["sortDirection"], "desc");
            assert_eq!(params["deferImages"].as_bool(), images.then_some(true));
            assert_eq!(params["omitAudioData"].as_bool(), matching.then_some(true));
            assert_eq!(
                params["deferOutput"],
                json!({"commandExecution":true,"mcpToolCall":true})
            );
            let response = json!({"id":wire["id"],"result":{"data":[
                {"turnId":"turn","item":{"id":"expanded","type":"agentMessage","text":long}},
                {"turnId":"turn","completedAtMs":7,"item":{"id":"short","type":"agentMessage","text":long}}],"nextCursor":"older-items"}});
            let Some(FirstItemReply::Response(mut out)) =
                tab.catalog_item_pages
                    .advance(&response.to_string(), images, matching)
            else {
                panic!("expected browser response")
            };
            let page = out["result"]
                .as_object_mut()
                .unwrap()
                .remove("catalogItemPage")
                .unwrap();
            assert_eq!(out, original);
            assert_eq!(page["nextCursor"], "older-items");
            assert_eq!(page["data"][0]["item"]["text"], long);
            assert_eq!(page["data"][1]["completedAtMs"], 7);
            assert_eq!(page["data"][1]["item"]["webCatalogTextDeferred"], true);
            assert!(!tab.catalog_item_pages.contains(&RequestId::Integer(17)));
        }
    }

    #[test]
    fn first_item_pages_retain_read_failures_and_drop_account_changes() {
        let owner = ThreadId::new().to_string();
        for (items, change) in [(false, false), (false, true), (true, false), (true, true)] {
            let mut pages = FirstItemPages::default();
            let mut req:JSONRPCRequest=serde_json::from_value(json!({"id":"read","method":"thread/turns/list",
                 "params":{"threadId":owner,"limit":1,"sortDirection":"desc","itemsView":"notLoaded","webCatalogItemPage":[]}})).unwrap();
            assert!(pages.prepare(&mut req.clone(), Some(&owner)).is_err());
            pages.prepare(&mut req, None).unwrap();
            let header = json!({"data":[{"id":"turn","status":"failed","error":{"message":"Saved failure"}}],"nextCursor":null});
            if items {
                assert!(matches!(
                    pages.advance(
                        &json!({"id":req.id,"result":header}).to_string(),
                        false,
                        false
                    ),
                    Some(FirstItemReply::Request(_))
                ));
            }
            if change {
                pages.account_changed();
            }
            let error = json!({"code":-32601,"message":"unavailable"});
            let Some(FirstItemReply::Response(reply)) = pages.advance(
                &json!({"id":req.id,"error":error}).to_string(),
                false,
                false,
            ) else {
                panic!("expected response")
            };
            assert_eq!(reply["id"], "read");
            if change {
                assert_eq!(reply["error"]["code"], -32000);
                assert!(reply.get("result").is_none());
            } else if items {
                assert_eq!(reply["result"]["data"], header["data"]);
                assert_eq!(reply["result"]["catalogItemError"], error);
            } else {
                assert_eq!(reply["error"], error);
            }
        }
    }

    #[test]
    fn file_captions_survive_native_and_web_excerpt_limits() {
        let filename = r#"Plan "春".docx"#;
        let dir = format!(
            "/{}/attachments/prompt-{}",
            "work/".repeat(60),
            "ab".repeat(32)
        );
        let reference = |name: &str| format!("Attached file {}", json!(format!("{dir}/{name}")));
        let raw = reference(filename);
        let text = |text: &str| json!({"type":"text","text":text});
        let prompt = |content| json!({"type":"userMessage","id":"doc","content":content});
        let mut typed = serde_json::from_value(prompt(vec![text(&raw)])).unwrap();
        let opts: ThreadItemOutputDeferral =
            serde_json::from_value(json!({"messageText":true})).unwrap();
        assert!(!opts.defer_message_text(&mut typed));
        for (parts, label) in [
            (vec![text(&raw)], Some(filename.to_string())),
            (
                vec![text(&raw), text(&reference("data.csv"))],
                Some(format!("{filename}, data.csv")),
            ),
            (vec![text(&raw), text("Please compare")], None),
            (vec![text(&raw); 24], Some("24 files attached".into())),
        ] {
            let mut item = prompt(parts);
            excerpt_message(&mut item);
            assert_eq!(item["webCatalogPromptFiles"].as_str(), label.as_deref());
            assert_eq!(item["webCatalogTextDeferred"], true);
            assert_eq!(
                item["content"][0]["text"].as_str().unwrap().chars().count(),
                MESSAGE_PREFIX_CHARS
            );
        }
    }

    #[test]
    fn native_message_deferral_matches_web_projection() {
        let options: ThreadItemOutputDeferral = serde_json::from_value(json!({
            "commandExecution":true,"mcpToolCall":true,"messageText":true
        }))
        .unwrap();
        let long = "🧵".repeat(258);
        let closing = "</send_user_message_question_reply>";
        let question = format!("<send_user_message_question_reply>{long}{closing}\u{feff}");
        let boundary = format!("{}{closing}{long}", "x".repeat(257 - closing.len()));
        let prompt = |text: String| json!({"type":"userMessage","id":"u","content":[{"type":"text","text":text}]});
        let reply = |text: String| json!({"type":"agentMessage","id":"a","text":text});
        for (message, expected) in [
            (reply("🧵".repeat(255)), false),
            (reply("🧵".repeat(256)), false),
            (reply("🧵".repeat(257)), false),
            (
                json!({"type":"agentMessage","id":"a","text":long,"questions":[{"title":"Continue?"}]}),
                true,
            ),
            (
                reply(format!(":codex-followup[Read]{{prompt=\"{long}\"}}")),
                false,
            ),
            (prompt(long.clone()), true),
            (prompt(question), false),
            (prompt(boundary), false),
            (prompt(format!("{}{long}", " ".repeat(257))), false),
            (
                json!({"type":"userMessage","id":"u","content":[{"type":"text","text":long},{"type":"mention","name":"file","path":"p"}]}),
                false,
            ),
        ] {
            let mut payload: codex_app_server_protocol::ThreadItemPayload =
                serde_json::from_value(message).unwrap();
            let original = serde_json::to_value(&payload).unwrap();
            let deferred = options.defer_message_text(&mut payload);
            assert_eq!(deferred, expected, "{original}");
            if deferred {
                let value = serde_json::to_value(&payload).unwrap();
                assert_eq!(
                    value["text"]
                        .as_str()
                        .or(value["content"][0]["text"].as_str())
                        .unwrap()
                        .chars()
                        .count(),
                    257
                );
            } else {
                assert_eq!(original, serde_json::to_value(&payload).unwrap());
            }
            let page = |item: Value, deferred| {
                let mut row = json!({"turnId":"turn", "item":item,"completedAtMs":null});
                if deferred {
                    row["outputDeferred"] = true.into();
                }
                let reply = json!({"id":4,"result":{"data":[row],"nextCursor":"next"}});
                project(
                    &RequestId::Integer(4),
                    &reply.to_string(),
                    Projection::ItemPage,
                    Some(&[]),
                )
                .unwrap()
            };
            assert_eq!(
                page(serde_json::to_value(payload).unwrap(), deferred),
                page(original, false)
            );
        }
    }

    #[test]
    fn only_a_web_excerpt_replaces_a_native_message_deferral() {
        let native = json!({"id":1, "result":{"data":[{"outputDeferred":true,
            "item":{"type":"agentMessage","id":"msg","text":"x".repeat(MESSAGE_PREFIX_CHARS + 1)}}]}});
        let expanded = [String::from("msg")];
        for (full, shortened) in [
            (None, false),
            (Some(expanded.as_slice()), false),
            (Some([].as_slice()), true),
        ] {
            let reply = project(
                &RequestId::Integer(1),
                &native.to_string(),
                Projection::ItemPage,
                full,
            )
            .unwrap();
            let row = &reply["result"]["data"][0];
            assert_eq!(
                row["outputDeferred"].as_bool(),
                (!shortened).then_some(true)
            );
            assert_eq!(
                row["item"]["webCatalogTextDeferred"].as_bool(),
                shortened.then_some(true)
            );
        }
    }

    #[test]
    fn only_unexpanded_item_pages_on_matching_peers_defer_native_text() {
        let thread = ThreadId::new();
        for matching in [false, true] {
            for full in [
                json!(true),
                json!({"fullMessageIds":[]}),
                json!({"fullMessageIds":["expanded"]}),
            ] {
                let mut tab = BrowserTab {
                    matching_daemon_build: matching,
                    ..Default::default()
                };
                let params = json!({"threadId":thread, "turnId":"turn", "deferOutput":{"commandExecution":true,"messageText":true}, "webCatalogPreview":full});
                let mut req = serde_json::from_value(
                    json!({"id":7, "method":"thread/items/list", "params":params}),
                )
                .unwrap();
                tab.prepare_request(&mut req).unwrap();
                let expected = matching && full["fullMessageIds"] == json!([]);
                assert_eq!(
                    req.params.unwrap()["deferOutput"]["messageText"].as_bool(),
                    expected.then_some(true)
                );
            }
            let mut pages = FirstItemPages::default();
            let mut req = serde_json::from_value(json!({"id":7,"method":"thread/turns/list", "params":{
                "threadId":thread, "sortDirection":"desc", "limit":1, "itemsView":"notLoaded", "webCatalogItemPage":[]}})).unwrap();
            pages.prepare(&mut req, None).unwrap();
            let header = json!({"id":req.id,"result":{"data":[{"id":"turn"}]}});
            let Some(FirstItemReply::Request(items)) =
                pages.advance(&header.to_string(), false, matching)
            else {
                panic!("expected item read");
            };
            assert_eq!(
                items["params"]["deferOutput"]["messageText"].as_bool(),
                matching.then_some(true)
            );
        }
    }

    #[test]
    fn only_catalog_reads_on_a_matching_daemon_request_audio_stubs() {
        let id = ThreadId::new();
        for matching_daemon_build in [true, false] {
            for (method, preview) in [
                (METHOD, true),
                ("thread/items/list", true),
                ("thread/turns/list", true),
                ("thread/items/list", false),
                ("thread/turns/list", false),
                ("thread/resume", false),
            ] {
                let mut params = json!({"threadId": id});
                if method != METHOD && preview {
                    params["webCatalogPreview"] = json!({"fullMessageIds":["prompt"]});
                }
                let mut req: JSONRPCRequest =
                    serde_json::from_value(json!({"id":1, "method":method, "params":params}))
                        .unwrap();
                let mut tab = BrowserTab {
                    matching_daemon_build,
                    ..Default::default()
                };
                tab.prepare_request(&mut req).unwrap();
                assert_eq!(
                    req.params.as_ref().unwrap().get("omitAudioData"),
                    (matching_daemon_build && preview)
                        .then_some(json!(true))
                        .as_ref(),
                    "{method} with catalog={preview} and matched daemon={matching_daemon_build}",
                );
            }
        }
    }

    #[test]
    fn browser_initialization_reports_both_builds_and_negotiates_catalog_excerpts() {
        for requested in [false, true] {
            let mut tab = BrowserTab::default();
            let mut params = json!({});
            if requested {
                params["webCatalogMessageExcerpts"] = true.into();
                params["webArchiveOccurrences"] = true.into();
                params["webCatalogOccurrenceSearch"] = true.into();
                params["webArchivePreview"] = true.into();
            }
            let request = json!({"id":7,"method":"initialize","params":params});
            let Ok(Some(BrowserRequest::Forward(wire))) =
                client_message(&request.to_string(), &mut tab, "/project")
            else {
                panic!("expected a daemon handshake");
            };
            let wire: Value = serde_json::from_str(&wire).unwrap();
            assert!(wire["params"].get("webCatalogMessageExcerpts").is_none());
            assert!(wire["params"].get("webArchiveOccurrences").is_none());
            assert!(wire["params"].get("webCatalogOccurrenceSearch").is_none());
            assert!(wire["params"].get("webArchivePreview").is_none());
            let native = json!({"id": 7, "result": {
                "userAgent": "sdk/4.2.1 editor/0.178.0 (test)",
                "serverVersion": "0.178.0",
                "buildCommit": "0123456789abcdef0123456789abcdef01234567",
                "webServerVersion": "stale",
                "webServerBuildCommit": "stale",
                "webArchiveOccurrences": true,
                "webCatalogOccurrenceSearch": true,
                "webArchivePreview": true,
            }});
            let frame = native.to_string();
            let result: Value =
                serde_json::from_str(&browser_daemon_message(&frame, &mut tab, true).unwrap())
                    .unwrap();
            let result = &result["result"];
            assert_eq!(result["userAgent"], native["result"]["userAgent"]);
            assert_eq!(result["serverVersion"], native["result"]["serverVersion"]);
            assert_eq!(result["buildCommit"], native["result"]["buildCommit"]);
            assert_eq!(result["webServerVersion"], env!("CARGO_PKG_VERSION"));
            assert_eq!(
                result.get("webServerBuildCommit"),
                codex_build_info::BuildInfo::get()
                    .git_commit()
                    .map(Value::from)
                    .as_ref(),
            );
            assert_eq!(
                result.get("webArchivePreview"),
                requested.then_some(json!(true)).as_ref()
            );
            assert_eq!(
                result.get("webCatalogOccurrenceSearch"),
                requested.then_some(json!(true)).as_ref()
            );
            assert_eq!(
                result.get("webArchiveOccurrences"),
                requested.then_some(json!(true)).as_ref()
            );
            assert_eq!(
                result.get("webCatalogMessageExcerpts"),
                requested.then_some(json!(true)).as_ref()
            );
        }
    }

    #[test]
    fn catalog_message_excerpts_keep_complete_text_only_for_requested_items() {
        let id = ThreadId::new();
        let prompt = "A long prompt. ".repeat(400);
        let reply = "A long reply. ".repeat(400);
        for (method, page) in [
            ("thread/items/list", Projection::ItemPage),
            ("thread/turns/list", Projection::TurnPage),
            (METHOD, Projection::LatestTurn),
        ] {
            for full in [Vec::<&str>::new(), vec!["prompt"], vec!["reply"]] {
                let mut tab = BrowserTab::default();
                let mut params = json!({"threadId":id});
                if method == METHOD {
                    params["fullMessageIds"] = json!(full);
                } else {
                    params["webCatalogPreview"] = json!({"fullMessageIds":full});
                    if page == Projection::ItemPage {
                        params["turnId"] = json!("turn");
                    } else {
                        params["itemsView"] = json!("full");
                    }
                }
                let request = json!({"id":7,"method":method,"params":params});
                let Ok(Some(BrowserRequest::Forward(wire))) =
                    client_message(&request.to_string(), &mut tab, "/project")
                else {
                    panic!("expected a catalog read");
                };
                let wire: Value = serde_json::from_str(&wire).unwrap();
                assert!(wire["params"].get("fullMessageIds").is_none());
                assert!(wire["params"].get("webCatalogPreview").is_none());
                let messages = [
                    json!({"id":"prompt","type":"userMessage","content":[{"type":"text","text":prompt}]}),
                    json!({"id":"reply","type":"agentMessage","text":reply}),
                ];
                let data = if page == Projection::ItemPage {
                    json!(messages.map(|item| json!({"turnId":"turn","item":item})))
                } else {
                    json!([{"id":"turn","status":"completed","items":messages}])
                };
                let response =
                    json!({"id":wire["id"],"result":{"data":data,"nextCursor":null}}).to_string();
                let frame = browser_daemon_message(&response, &mut tab, true).unwrap();
                let output: Value = serde_json::from_str(&frame).unwrap();
                assert_eq!(output["id"], 7);
                let data = &output["result"]["data"];
                for (i, original) in [&prompt, &reply].into_iter().enumerate() {
                    let item = if page == Projection::ItemPage {
                        &data[i]["item"]
                    } else {
                        &data[0]["items"][i]
                    };
                    let value = if i == 0 {
                        &item["content"][0]["text"]
                    } else {
                        &item["text"]
                    };
                    let text = value.as_str().unwrap();
                    if full.contains(&item["id"].as_str().unwrap()) {
                        assert_eq!(text, original);
                        assert!(item.get("webCatalogTextDeferred").is_none());
                    } else {
                        assert!(text.len() > 240 && text.len() < 512 && original.starts_with(text));
                        assert_eq!(item["webCatalogTextDeferred"], true);
                    }
                }
            }
        }
    }

    #[test]
    fn message_excerpts_preserve_question_replies_followup_labels_and_image_only_prompts() {
        let answer = format!(
            "<send_user_message_question_reply>{}</send_user_message_question_reply>",
            "x".repeat(900)
        );
        let followup = format!(
            "Try :codex-followup[Read details]{{prompt=\"{}\"}}",
            "abc".repeat(900)
        );
        for original in [
            json!({"type":"userMessage","content":[{"type":"text","text":answer}]}),
            json!({"type":"agentMessage","text":followup}),
        ] {
            let mut item = original.clone();
            excerpt_message(&mut item);
            assert_eq!(item, original);
        }
        let prefix = "🧵".repeat(140);
        let mut prompt = json!({"type":"userMessage","content":[
            {"type":"text","text":prefix},{"type":"image"},{"type":"text","text":"語".repeat(300)}]});
        excerpt_message(&mut prompt);
        assert_eq!(prompt["content"][0]["text"], prefix);
        assert_eq!(
            prompt["content"][2]["text"]
                .as_str()
                .unwrap()
                .chars()
                .count(),
            115
        );
        assert_eq!(prompt["webCatalogHasText"], true);
        for (suffix, has_text) in [("", false), ("end", true), ("\u{0085}", true)] {
            let mut item = json!({"type":"userMessage","content":[
                {"type":"text","text":format!("{}{suffix}", "\u{feff}".repeat(320))},{"type":"image"}]});
            excerpt_message(&mut item);
            assert_eq!(item["webCatalogHasText"], has_text);
            assert_eq!(item["webCatalogTextDeferred"], true);
        }
    }

    #[test]
    fn catalog_preview_preserves_messages_and_turn_status_without_tool_payloads() {
        let id = ThreadId::new();
        let mut tab = BrowserTab::default();
        let original = "catalog #1";
        let request = json!({"id":original,"method":METHOD,"params":{"threadId":id}});
        let Ok(Some(BrowserRequest::Forward(message))) =
            client_message(&request.to_string(), &mut tab, "/tmp")
        else {
            panic!("expected a normal daemon read");
        };
        let wire: Value = serde_json::from_str(&message).unwrap();
        assert_eq!(wire["method"], "thread/turns/list");
        assert_eq!(
            wire["params"],
            json!({"threadId":id,"limit":1,"sortDirection":"desc","itemsView":"full"})
        );
        let first = json!({"type":"userMessage","id":"u1","content":[{"type":"text","text":"Original request"},{"type":"image","url":"DATA:image/png;base64,Y2hhcnQ="},{"type":"audio","url":"data:audio/wav;base64,c291bmQ="}]});
        let preview_first = json!({"type":"userMessage","id":"u1","content":[{"type":"text","text":"Original request"},{"type":"image"},{"type":"audio"}]});
        let steer = json!({"type":"userMessage","id":"u2","content":[{"type":"text","text":"Revised request"}]});
        let answer =
            json!({"type":"agentMessage","id":"a","text":"Latest reply","phase":"final_answer"});
        let outcome = json!({"message":"The example failed."});
        let turn = json!({"id":"turn","status":"failed","error":outcome,"completedAt":12,"itemsView":"full","items":[
            first,{"type":"commandExecution","id":"c","aggregatedOutput":"render only in the conversation"},
            steer,{"type":"mcpToolCall","id":"m","arguments":{"x":1},"result":{"content":["large result"]}},
            answer,{"type":"reasoning","id":"r","summary":["auxiliary text"]}
        ]});
        let native =
            json!({"id":wire["id"],"result":{"data":[turn],"nextCursor":"older"}}).to_string();
        let rendered = browser_daemon_message(&native, &mut tab, true).unwrap();
        let projected: Value = serde_json::from_str(&rendered).unwrap();
        assert_eq!(
            projected,
            json!({"id":original,"result":{"catalogPreview":true,"nextCursor":"older",
            "data":[{"id":"turn","status":"failed","error":outcome,"completedAt":12,"items":[preview_first,
                {"type":"commandExecution","id":"c"},steer,{"type":"mcpToolCall","id":"m"},answer,{"type":"reasoning","id":"r"}]}]}})
        );
        let normal = json!({"id":9,"result":{"data":[turn],"nextCursor":"older"}}).to_string();
        assert_eq!(
            browser_daemon_message(&normal, &mut tab, true).unwrap(),
            normal
        );
    }

    #[test]
    fn catalog_turn_and_item_pages_omit_inline_media_and_preserve_other_fields() {
        let mut tab = BrowserTab::default();
        let id = ThreadId::new();
        let text = json!({"type":"text","text":"The chart is ready."});
        let image =
            json!({"type":"image","url":"data:image/png;base64,Y2hhcnQ=","detail":"original"});
        let linked = json!({"type":"image","url":"https://example.invalid/chart.png"});
        let reference = json!({"type":"image","imageRef":{"turnId":"t","itemId":"user","index":3}});
        let audio = json!({"type":"audio","url":"DATA:audio/wav;base64,c291bmQ="});
        let uploaded = json!({"type":"audio","fileId":"saved"});
        let remote = json!({"type":"audio","url":"https://example.invalid/field.wav"});
        let local = json!({"type":"localAudio","path":"/notes/field.wav"});
        let user = json!({"type":"userMessage","id":"user","content":[text,image,linked,reference,audio,uploaded,remote,local],"clientId":"client"});
        let generated = json!({"type":"imageGeneration","id":"output","status":"completed","result":"cGF5bG9hZA=="});
        let running = json!({"type":"commandExecution","id":"command","command":"build","status":"inProgress"});
        let projected_user = json!({"type":"userMessage","id":"user","content":[text,{"type":"image","detail":"original"},linked,reference,{"type":"audio"},uploaded,remote,local],"clientId":"client"});
        let projected_output = json!({"type":"imageGeneration","id":"output","status":"completed"});
        for method in ["thread/turns/list", "thread/items/list"] {
            let params = json!({"threadId":id,"cursor":"next","limit":8,"sortDirection":"desc"});
            let mut selected = params.clone();
            selected["webCatalogPreview"] = true.into();
            let request = json!({"id":7,"method":method,"params":selected});
            let Ok(Some(BrowserRequest::Forward(forwarded))) =
                client_message(&request.to_string(), &mut tab, "/tmp")
            else {
                panic!("expected the original history method");
            };
            let wire: Value = serde_json::from_str(&forwarded).unwrap();
            assert_eq!(wire["method"], method);
            assert_eq!(wire["params"], params);
            let wire_id: RequestId = serde_json::from_value(wire["id"].clone()).unwrap();
            assert_eq!(
                tab.interrupted_read_id(&wire_id),
                Some(RequestId::Integer(7))
            );
            let page = |user: &Value, output: &Value, projected: bool| {
                let rows = if method == "thread/items/list" {
                    json!([{"turnId":"t","item":user,"completedAtMs":5},{"turnId":"t","item":output},{"turnId":"t","item":running}])
                } else {
                    let mut turn =
                        json!({"id":"t","status":"inProgress","items":[user,output,running]});
                    if !projected {
                        turn["itemsView"] = "full".into();
                    }
                    json!([turn,{"id":"earlier","items":[]}])
                };
                let mut result =
                    json!({"data":rows,"nextCursor":"next page","backwardsCursor":"previous"});
                if projected {
                    result["catalogPreview"] = true.into();
                }
                result
            };
            let original = page(&user, &generated, false);
            let reply = json!({"id":wire["id"],"result":original}).to_string();
            let text = browser_daemon_message(&reply, &mut tab, true).unwrap();
            let preview: Value = serde_json::from_str(&text).unwrap();
            assert_eq!(
                preview,
                json!({"id":7,"result":page(&projected_user,&projected_output,true)})
            );
            let failed = json!({"id":wire["id"],"error":{"code":-32000,"message":"Read failed"}})
                .to_string();
            let error: Value =
                serde_json::from_str(&browser_daemon_message(&failed, &mut tab, true).unwrap())
                    .unwrap();
            assert_eq!(
                error,
                json!({"id":7,"error":{"code":-32000,"message":"Read failed"}})
            );
            let full = json!({"id":8,"result":original}).to_string();
            assert_eq!(browser_daemon_message(&full, &mut tab, true).unwrap(), full);
        }
    }

    #[test]
    fn catalog_pages_omit_tool_payloads_and_keep_activity_metadata() {
        let expected = json!([
            {"type":"commandExecution","id":"c","command":"cargo test","commandActions":[],"status":"inProgress","startedAtMs":20,"exitCode":null},
            {"type":"mcpToolCall","id":"m","server":"reports","tool":"read","status":"failed","result":{"isError":true,"content":[]},"error":{}},
            {"type":"dynamicToolCall","id":"d","namespace":"local","tool":"check","status":"completed","success":false},
            {"type":"functionCallOutput","id":"o","name":"request_user_input","namespace":null},
            {"type":"fileChange","id":"f","changes":[{"path":"notes.md","kind":{"type":"update"}}],"status":"inProgress"},
            {"type":"collabAgentToolCall","id":"a","tool":"spawnAgent","status":"completed","receiverThreadIds":["child"],"agentsStates":{"child":{"status":"completed"}}}
        ]);
        let mut items = expected.clone();
        items[0]["aggregatedOutput"] = json!("saved command output");
        items[0]["webOutputTail"] = json!("saved command tail");
        items[1]["arguments"] = json!({"input":"saved input"});
        items[1]["result"] = json!({"content":[{"type":"text","text":"saved tool output"},{"type":"image","data":"encoded"}],"structuredContent":{"report":"saved report"},"_meta":{"body":"saved metadata"},"isError":true});
        items[1]["error"] = json!({"message":"saved tool error"});
        items[2]["arguments"] = json!(["saved argument"]);
        items[2]["contentItems"] = json!([{"type":"inputText","text":"saved result"}]);
        items[3]["output"] = json!([{"type":"inputText","text":"saved answer"}]);
        items[4]["changes"][0]["diff"] = json!("saved diff");
        items[5]["prompt"] = json!("saved agent prompt");
        items[5]["agentsStates"]["child"]["message"] = json!("saved agent result");

        for projection in [Projection::TurnPage, Projection::ItemPage] {
            let page = |items: &Value| {
                if projection == Projection::TurnPage {
                    json!([{"id":"turn","status":"failed","error":{"message":"turn failure"},"items":items}])
                } else {
                    Value::Array(
                        items
                            .as_array()
                            .unwrap()
                            .iter()
                            .map(|item| json!({"turnId":"turn","item":item,"startedAtMs":20}))
                            .collect(),
                    )
                }
            };
            let native = json!({"id":"wire","result":{"data":page(&items),"nextCursor":"next"}});
            let reply = project(
                &RequestId::Integer(7),
                &native.to_string(),
                projection,
                None,
            )
            .unwrap();
            assert_eq!(
                reply,
                json!({"id":7,"result":{"data":page(&expected),"nextCursor":"next","catalogPreview":true}})
            );
            let mut tab = BrowserTab::default();
            let ordinary = json!({"id":8,"result":native["result"]}).to_string();
            assert_eq!(
                browser_daemon_message(&ordinary, &mut tab, true).unwrap(),
                ordinary
            );
        }
    }

    #[test]
    fn catalog_preview_restores_error_ids_and_rejects_invalid_requests_and_pages() {
        let mut tab = BrowserTab::default();
        for params in [
            json!({"threadId":"bad"}),
            json!({"threadId":ThreadId::new(),"limit":100}),
        ] {
            assert!(
                client_message(
                    &json!({"id":12,"method":METHOD,"params":params}).to_string(),
                    &mut tab,
                    "/tmp"
                )
                .is_err()
            );
        }
        let wire = format!("{PREFIX}12");
        let forbidden = json!({"id":wire,"method":"thread/list","params":{}});
        assert!(client_message(&forbidden.to_string(), &mut tab, "/tmp").is_err());
        let failed = json!({"id":wire,"error":{"code":-32000,"message":"Read failed"}});
        let error: Value = serde_json::from_str(&response(
            &RequestId::Integer(12),
            &failed.to_string(),
            Projection::LatestTurn,
            None,
        ))
        .unwrap();
        assert_eq!(error, json!({"id":12,"error":failed["error"]}));
        for invalid in [
            json!({"id":wire,"result":{"data":[{"items":[{"unrelated":"payload"}]}]}}),
            json!({"id":wire,"error":failed["error"],"result":{"data":[]}}),
        ] {
            let error: Value = serde_json::from_str(&response(
                &RequestId::Integer(12),
                &invalid.to_string(),
                Projection::LatestTurn,
                None,
            ))
            .unwrap();
            assert_eq!(error["id"], 12);
            assert_eq!(error["error"]["code"], -32603);
        }
    }
}
