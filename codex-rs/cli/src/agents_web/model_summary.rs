//! Return the selected model's header and status line fields from a normal catalog page.
use super::JSONRPCRequest;
use super::RequestId;
use super::allow_client_request;
use super::rpc_error;
use codex_app_server_protocol::rpc::JSONRPCError;
use serde::Deserialize;
use serde::Serialize;
use serde_json::Value;
use serde_json::json;

pub(super) const METHOD: &str = "web/model/summary";
pub(super) const PREFIX: &str = "web-model-summary:";

pub(super) fn prepare(req: &mut JSONRPCRequest) -> Result<(), &'static str> {
    let args = req
        .params
        .as_mut()
        .and_then(Value::as_object_mut)
        .ok_or("Expected model summary parameters.")?;
    let Some(Value::String(model)) = args.remove("model") else {
        return Err("Expected a model name.");
    };
    if model.is_empty() || model.chars().any(char::is_control) {
        return Err("Expected a model name.");
    }
    req.method = "model/list".into();
    if !allow_client_request(req) {
        return Err("Invalid model catalog parameters.");
    }
    req.id = RequestId::String(format!("{PREFIX}{}", json!([req.id, model])));
    Ok(())
}

pub(super) fn key(id: &RequestId) -> Option<(RequestId, String)> {
    let RequestId::String(id) = id else {
        return None;
    };
    serde_json::from_str(id.strip_prefix(PREFIX)?).ok()
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Summary {
    id: String,
    model: String,
    display_name: String,
    default_reasoning_effort: String,
    #[serde(default, skip_serializing)]
    hidden: bool,
}

pub(super) fn response(id: RequestId, model: &str, text: &str) -> String {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Page {
        data: Vec<Summary>,
        #[serde(deserialize_with = "Option::deserialize")]
        next_cursor: Option<String>,
    }
    #[derive(Deserialize)]
    struct Reply {
        result: Page,
    }
    match serde_json::from_str::<Reply>(text) {
        Ok(reply) => {
            let mut data = Vec::new();
            let mut next_cursor = reply.result.next_cursor;
            // An ID alias can precede a canonical name on a later page.
            for row in reply.result.data {
                if row.hidden {
                    continue;
                }
                if row.model == model {
                    data.push(row);
                    next_cursor = None;
                    break;
                }
                if data.is_empty() && row.id == model {
                    data.push(row);
                }
            }
            json!({"id": id, "result": {"data": data, "nextCursor": next_cursor}}).to_string()
        }
        Err(_) => {
            if let Ok(error) = serde_json::from_str::<JSONRPCError>(text) {
                return json!({"id": id, "error": error.error}).to_string();
            }
            rpc_error(Some(&id), -32603, "Invalid model catalog page.")
        }
    }
}
