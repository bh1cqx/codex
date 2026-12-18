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
    },
    Image(saved_images::Selection),
    ItemTypes,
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
            return match req
                .params
                .as_mut()
                .and_then(Value::as_object_mut)
                .and_then(|params| params.remove("webItemTypes"))
            {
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
        let output = fields.remove("webToolOutput");
        let images = fields.remove("webSavedImages");
        let images = match images {
            Some(value @ Value::Object(_)) if !resume && output.is_none() => {
                return saved_images::Selection::parse(value).map(|image| Some(Self::Image(image)));
            }
            None | Some(Value::Bool(false)) => false,
            Some(Value::Bool(true)) => true,
            _ => return Err("Invalid saved image option."),
        };
        if images && matching_daemon_build {
            fields.insert("deferImages".into(), Value::Bool(true));
        }
        match output {
            None | Some(Value::Bool(false)) if !images => Ok(None),
            None | Some(Value::Bool(false)) => Ok(Some(Self::Snapshot {
                resume,
                output: false,
                images,
            })),
            Some(Value::Bool(true)) => Ok(Some(Self::Snapshot {
                resume,
                output: true,
                images,
            })),
            Some(value) if !resume && !images => {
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
        if let Self::Snapshot { output, images, .. } = self
            && !(*output
                && (text.contains("\"commandExecution\"") || text.contains("\"mcpToolCall\"")))
            && !(*images && (text.contains("\"image\"") || text.contains("\"imageGeneration\"")))
        {
            return None;
        }
        let mut reply: Value = serde_json::from_str(text).ok()?;
        let result = reply.get_mut("result")?;
        if let Self::Image(selection) = self {
            *result = selection.read_page(result)?;
            return Some(reply.to_string());
        }
        if let Self::Items { turn_id, item_ids } = self {
            let turn = result
                .get("data")?
                .as_array()?
                .iter()
                .find(|turn| turn["id"].as_str() == Some(turn_id));
            let mut data = Vec::new();
            if let Some(items) = turn
                .and_then(|turn| turn.get("items"))
                .and_then(Value::as_array)
            {
                for item in items {
                    if matches!(
                        item["type"].as_str(),
                        Some("commandExecution" | "mcpToolCall")
                    ) && item["id"]
                        .as_str()
                        .is_some_and(|id| item_ids.iter().any(|wanted| wanted == id))
                    {
                        data.push(json!({"turnId":turn_id,"item":item}));
                    }
                }
            }
            *result =
                json!({"data":data,"matchedTurn":turn.is_some(),"nextCursor":result["nextCursor"]});
            return Some(reply.to_string());
        }
        let Self::Snapshot {
            resume,
            output,
            images,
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
            if !matches!(
                turn["status"].as_str(),
                Some("completed" | "failed" | "interrupted")
            ) {
                continue;
            }
            let Some(turn_id) = turn["id"].as_str().map(str::to_owned) else {
                continue;
            };
            if let Some(items) = turn.get_mut("items").and_then(Value::as_array_mut) {
                for item in items {
                    if *output {
                        changed |= defer_output(item);
                    }
                    if *images {
                        changed |= saved_images::project(&turn_id, item);
                    }
                }
            }
        }
        changed.then(|| reply.to_string())
    }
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
    // The activity summary already reads the last 2,048 characters of a command.
    const PREVIEW_LENGTH: usize = 2048;
    let command_tail = if value["type"] == "commandExecution" {
        let Some(output) = value["aggregatedOutput"].as_str() else {
            return false;
        };
        let Some((offset, _)) = output.char_indices().rev().nth(PREVIEW_LENGTH - 1) else {
            return false;
        };
        if offset == 0 {
            return false;
        }
        Some(output[offset..].to_owned())
    } else {
        let Some(blocks) = value["result"]["content"].as_array() else {
            return false;
        };
        if blocks
            .iter()
            .filter_map(|block| block["text"].as_str())
            .map(str::len)
            .sum::<usize>()
            <= PREVIEW_LENGTH
        {
            return false;
        }
        None
    };
    let Ok(mut item) = ThreadItemPayload::deserialize(&*value) else {
        return false;
    };
    let options = ThreadItemOutputDeferral {
        command_execution: true,
        mcp_tool_call: true,
    };
    if !options.defer_output(&mut item) {
        return false;
    }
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
    fn requests_native_image_deferral_only_from_matching_daemons() {
        for matching in [false, true] {
            for method in ["thread/resume", "thread/turns/list"] {
                let page = json!({"itemsView":"full","webSavedImages":true});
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
    fn saved_output_reads_only_the_requested_legacy_items_in_their_turn() {
        let mut req: JSONRPCRequest =
            serde_json::from_value(json!({"id":"read","method":"thread/turns/list","params":{
          "cursor":"older","webToolOutput":{"turnId":"t","itemIds":["a"]}}}))
            .unwrap();
        let plan = Projection::take(&mut req, false).unwrap().unwrap();
        assert_eq!(req.params.unwrap(), json!({"cursor":"older"}));
        let item = command("a", "completed", "original");
        let raw = json!({"id":"read","result":{"data":[{"id":"other","items":[command("a","completed","other")]},{"id":"t","items":[item,command("b","completed","unrequested")]}],"nextCursor":"more"}});
        let projected: Value =
            serde_json::from_str(&plan.response(&req.id, &raw.to_string()).unwrap()).unwrap();
        assert_eq!(
            projected,
            json!({"id":"read","result":{"matchedTurn":true,"data":[{"turnId":"t","item":item}],"nextCursor":"more"}})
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
