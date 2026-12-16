//! Project saved history into session-list previews without changing conversation reads.
use super::JSONRPCRequest;
use super::RequestId;
use super::ThreadId;
use super::prefixed_browser_id;
use super::rpc_error;
use serde::Deserialize;
use serde_json::Value;
use serde_json::json;

pub(super) const METHOD: &str = "web/catalog/latestTurnPreview";
pub(super) const PREFIX: &str = "web-catalog-preview:";

const TURN_PAGE_PREFIX: &str = "web-catalog-preview:turns:";
const ITEM_PAGE_PREFIX: &str = "web-catalog-preview:items:";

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

pub(super) fn prepare(request: &mut JSONRPCRequest) -> Result<(), &'static str> {
    if request.method != METHOD {
        let prefix = match request.method.as_str() {
            "thread/turns/list" => TURN_PAGE_PREFIX,
            "thread/items/list" => ITEM_PAGE_PREFIX,
            _ => return Ok(()),
        };
        if request
            .params
            .as_mut()
            .and_then(Value::as_object_mut)
            .and_then(|params| params.remove("webCatalogPreview"))
            == Some(Value::Bool(true))
        {
            request.id = RequestId::String(format!("{prefix}{}", json!(request.id)));
        }
        return Ok(());
    }

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    struct Params {
        thread_id: String,
    }
    let invalid = "Expected a saved session ID for the catalog preview.";
    let params =
        Params::deserialize(request.params.as_ref().ok_or(invalid)?).map_err(|_| invalid)?;
    let id = ThreadId::from_string(&params.thread_id).map_err(|_| invalid)?;
    if id.to_string() != params.thread_id {
        return Err(invalid);
    }
    request.id = RequestId::String(format!("{PREFIX}{}", json!(request.id)));
    request.method = "thread/turns/list".to_owned();
    request.params =
        Some(json!({"threadId":id,"limit":1,"sortDirection":"desc","itemsView":"full"}));
    Ok(())
}

pub(super) fn response(id: &RequestId, text: &str, projection: Projection) -> String {
    project(id, text, projection).map_or_else(
        || rpc_error(Some(id), -32603, "Invalid catalog turn preview."),
        |reply| reply.to_string(),
    )
}

fn project(id: &RequestId, text: &str, projection: Projection) -> Option<Value> {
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
            project_item(row.get_mut("item")?, projection)?;
        } else {
            let turn = row.as_object_mut()?;
            turn.remove("itemsView");
            for item in turn.get_mut("items")?.as_array_mut()? {
                project_item(item, projection)?;
            }
        }
    }
    result.insert("catalogPreview".to_owned(), true.into());
    Some(reply)
}

fn project_item(item: &mut Value, projection: Projection) -> Option<()> {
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
    if item["type"] == "userMessage" {
        if let Some(content) = item.get_mut("content").and_then(Value::as_array_mut) {
            for part in content {
                if part["type"] == "image"
                    && part["url"]
                        .as_str()
                        .and_then(|url| url.split_once(':'))
                        .is_some_and(|(scheme, _)| scheme.eq_ignore_ascii_case("data"))
                    && let Some(image) = part.as_object_mut()
                {
                    // Keep the image entry when classifying mixed-content prompts.
                    image.remove("url");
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
        let first = json!({"type":"userMessage","id":"u1","content":[{"type":"text","text":"Original request"},{"type":"image","url":"DATA:image/png;base64,Y2hhcnQ="}]});
        let preview_first = json!({"type":"userMessage","id":"u1","content":[{"type":"text","text":"Original request"},{"type":"image"}]});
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
    fn catalog_turn_and_item_pages_omit_image_bytes_and_preserve_other_fields() {
        let mut tab = BrowserTab::default();
        let id = ThreadId::new();
        let text = json!({"type":"text","text":"The chart is ready."});
        let image =
            json!({"type":"image","url":"data:image/png;base64,Y2hhcnQ=","detail":"original"});
        let linked = json!({"type":"image","url":"https://example.invalid/chart.png"});
        let reference = json!({"type":"image","imageRef":{"turnId":"t","itemId":"user","index":3}});
        let user = json!({"type":"userMessage","id":"user","content":[text,image,linked,reference],"clientId":"client"});
        let generated = json!({"type":"imageGeneration","id":"output","status":"completed","result":"cGF5bG9hZA=="});
        let running = json!({"type":"commandExecution","id":"command","command":"build","status":"inProgress"});
        let projected_user = json!({"type":"userMessage","id":"user","content":[text,{"type":"image","detail":"original"},linked,reference],"clientId":"client"});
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
            let reply = project(&RequestId::Integer(7), &native.to_string(), projection).unwrap();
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
            ))
            .unwrap();
            assert_eq!(error["id"], 12);
            assert_eq!(error["error"]["code"], -32603);
        }
    }
}
