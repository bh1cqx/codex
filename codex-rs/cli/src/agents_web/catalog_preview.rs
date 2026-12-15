//! Keep legacy catalog message previews independent of tool output sizes.
use super::JSONRPCRequest;
use super::RequestId;
use super::ThreadId;
use super::rpc_error;
use serde::Deserialize;
use serde_json::Value;
use serde_json::json;

pub(super) const METHOD: &str = "web/catalog/latestTurnPreview";
pub(super) const PREFIX: &str = "web-catalog-preview:";

pub(super) fn prepare(request: &mut JSONRPCRequest) -> Result<(), &'static str> {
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

pub(super) fn response(id: &RequestId, text: &str) -> String {
    project(id, text).map_or_else(
        || rpc_error(Some(id), -32603, "Invalid catalog turn preview."),
        |reply| reply.to_string(),
    )
}

fn project(id: &RequestId, text: &str) -> Option<Value> {
    let mut reply: Value = serde_json::from_str(text).ok()?;
    let envelope = reply.as_object_mut()?;
    envelope.insert("id".to_owned(), json!(id));
    if let Some(error) = envelope.get("error") {
        return (error.is_object() && !envelope.contains_key("result")).then_some(reply);
    }
    let result = envelope.get_mut("result")?.as_object_mut()?;
    let turns = result.get_mut("data")?.as_array_mut()?;
    if turns.len() > 1 {
        return None;
    }
    for turn in turns {
        let turn = turn.as_object_mut()?;
        turn.remove("itemsView");
        for item in turn.get_mut("items")?.as_array_mut()? {
            let item = item.as_object_mut()?;
            let kind = item.get("type")?.as_str()?;
            item.get("id")?.as_str()?;
            if !matches!(kind, "userMessage" | "agentMessage") {
                // The catalog also uses the last item's identity to invalidate cached snippets.
                item.retain(|key, _| key == "id" || key == "type");
            }
        }
    }
    result.insert("catalogPreview".to_owned(), true.into());
    Some(reply)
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
        let first = json!({"type":"userMessage","id":"u1","content":[{"type":"text","text":"Original request"}]});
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
            "data":[{"id":"turn","status":"failed","error":outcome,"completedAt":12,"items":[first,
                {"type":"commandExecution","id":"c"},steer,{"type":"mcpToolCall","id":"m"},answer,{"type":"reasoning","id":"r"}]}]}})
        );
        let normal = json!({"id":9,"result":{"data":[turn],"nextCursor":"older"}}).to_string();
        assert_eq!(
            browser_daemon_message(&normal, &mut tab, true).unwrap(),
            normal
        );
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
        let error: Value =
            serde_json::from_str(&response(&RequestId::Integer(12), &failed.to_string())).unwrap();
        assert_eq!(error, json!({"id":12,"error":failed["error"]}));
        for invalid in [
            json!({"id":wire,"result":{"data":[{"items":[{"unrelated":"payload"}]}]}}),
            json!({"id":wire,"error":failed["error"],"result":{"data":[]}}),
        ] {
            let error: Value =
                serde_json::from_str(&response(&RequestId::Integer(12), &invalid.to_string()))
                    .unwrap();
            assert_eq!(error["id"], 12);
            assert_eq!(error["error"]["code"], -32603);
        }
    }
}
