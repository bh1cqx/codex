//! Use the daemon's saved-image reference format in full browser turn snapshots.
use super::JSONRPCRequest;
use codex_app_server::thread_image_references;
use codex_app_server_protocol::DeferredImageInput;
use codex_app_server_protocol::DeferredImagePayload;
use codex_app_server_protocol::ThreadImageReadParams;
use codex_app_server_protocol::ThreadImageReadResponse;
use codex_app_server_protocol::ThreadItem;
use codex_app_server_protocol::ThreadItemPayload;
use codex_app_server_protocol::ThreadListInput;
use codex_app_server_protocol::ThreadListItem;
use codex_context_fragments::UNAVAILABLE_IMAGE_TEXT;
use serde::Deserialize;
use serde_json::Value;
use serde_json::json;

pub(super) fn is_image_read(req: &JSONRPCRequest) -> bool {
    req.method == "thread/images/read"
        || (req.method == "thread/turns/list"
            && req
                .params
                .as_ref()
                .is_some_and(|p| p["webSavedImages"].is_object()))
}

pub(super) fn valid_image_request(req: &JSONRPCRequest) -> bool {
    req.params
        .as_ref()
        .and_then(|p| ThreadImageReadParams::deserialize(p).ok())
        .is_some_and(|p| !p.thread_id.is_empty() && !p.turn_id.is_empty() && !p.item_id.is_empty())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Selection {
    turn_id: String,
    item_id: String,
    index: u32,
    source_key: Option<String>,
}

impl Selection {
    pub(super) fn parse(value: Value) -> Result<Self, &'static str> {
        let invalid = "Expected the saved image's turn, item and content position.";
        let image = Self::deserialize(value).map_err(|_| invalid)?;
        if image.turn_id.is_empty() || image.item_id.is_empty() {
            return Err(invalid);
        }
        Ok(image)
    }

    pub(super) fn read_page(&self, result: &Value) -> Option<Value> {
        let turn = result
            .get("data")?
            .as_array()?
            .iter()
            .find(|t| t["id"].as_str() == Some(&self.turn_id));
        let image: Option<ThreadImageReadResponse> = turn
            .and_then(|t| t["items"].as_array())
            .and_then(|items| {
                items
                    .iter()
                    .find(|i| i["id"].as_str() == Some(&self.item_id))
            })
            .and_then(|i| ThreadItemPayload::deserialize(i).ok())
            .and_then(|item| {
                thread_image_references::read_image(
                    item,
                    self.index as usize,
                    self.source_key.as_deref(),
                )
            });
        Some(
            json!({"matchedTurn":turn.is_some(),"image":image,"nextCursor":result["nextCursor"],
            "backwardsCursor":result["backwardsCursor"]}),
        )
    }
}

fn inline_raster(url: &str) -> bool {
    url.split_once(',').is_some_and(|(header, _)| {
        [
            "data:image/png;base64",
            "data:image/jpeg;base64",
            "data:image/jpg;base64",
            "data:image/gif;base64",
            "data:image/webp;base64",
            "data:image/avif;base64",
        ]
        .iter()
        .any(|mime| header.eq_ignore_ascii_case(mime))
    })
}

pub(super) fn project(turn_id: &str, raw: &mut Value) -> bool {
    match raw["type"].as_str() {
        Some("userMessage")
            if raw["content"].as_array().is_some_and(|parts| {
                parts
                    .iter()
                    .any(|p| p["type"] == "image" && p["url"].as_str().is_some_and(inline_raster))
            }) => {}
        Some("imageGeneration")
            if raw["result"]
                .as_str()
                .is_some_and(|s| !s.is_empty() && (!s.contains(':') || inline_raster(s))) => {}
        _ => return false,
    }
    let Ok(original) = ThreadItem::deserialize(&*raw) else {
        return false;
    };
    let ThreadListItem::Deferred { item } =
        thread_image_references::project_item(turn_id, original)
    else {
        return false;
    };
    // Preserve any extra metadata returned by a newer daemon on the item or on its inputs.
    match item.payload {
        DeferredImagePayload::UserMessage { content, .. } => {
            let Some(parts) = raw["content"].as_array_mut() else {
                return false;
            };
            let mut missing = false;
            let mut changed = false;
            for (part, projected) in parts.iter_mut().zip(content) {
                // A missing image becomes text, so later attachment ordinals are ambiguous.
                missing |= part["type"] == "text" && part["text"] == UNAVAILABLE_IMAGE_TEXT;
                if let ThreadListInput::Deferred(DeferredImageInput::Image { image_ref, .. }) =
                    projected
                    && !(missing && image_ref.source_key.is_some())
                    && part["url"].as_str().is_some_and(inline_raster)
                    && let Some(fields) = part.as_object_mut()
                {
                    fields.remove("url");
                    fields.insert("imageRef".into(), json!(image_ref));
                    changed = true;
                }
            }
            changed
        }
        DeferredImagePayload::ImageGeneration { image_ref, .. } => {
            let Some(fields) = raw.as_object_mut() else {
                return false;
            };
            fields.remove("result");
            fields.insert("imageRef".into(), json!(image_ref));
            true
        }
    }
}

#[cfg(test)]
mod tests {
    use super::super::BrowserTab;
    use super::super::allow_client_request;
    use super::super::browser_daemon_message;
    use super::super::client_message;
    use super::*;

    const PNG: &str = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jPVsAAAAASUVORK5CYII=";

    #[test]
    fn keeps_keyed_images_inline_after_an_unavailable_image() {
        let picture = json!({"type":"image","url":PNG});
        let missing = json!({"type":"text","text":UNAVAILABLE_IMAGE_TEXT});
        let mut prompt = json!({"type":"userMessage","id":"u","clientId":"upload","content":[picture, missing, picture]});
        assert!(project("t", &mut prompt));
        assert_eq!(prompt["content"][0]["imageRef"]["sourceKey"], "upload:0");
        assert_eq!(prompt["content"][2], picture);

        let mut prompt =
            json!({"type":"userMessage","id":"u","clientId":"upload","content":[missing, picture]});
        assert!(!project("t", &mut prompt));
        assert_eq!(prompt["content"][1], picture);
        prompt.as_object_mut().unwrap().remove("clientId");
        assert!(project("t", &mut prompt));
        assert_eq!(prompt["content"][1]["imageRef"]["index"], 1);
    }

    #[test]
    fn conversation_images_preserve_attachment_positions_and_unrecognized_fields() {
        let text = json!({"type":"text","text":"A caption"});
        let local = json!({"type":"localImage","path":"/project/photo.png"});
        let linked = json!({"type":"image","url":"https://example.invalid/image.png"});
        let unsupported = json!({"type":"image","url":"data:image/svg+xml;base64,eA=="});
        let raw = json!({"type":"userMessage","id":"u","clientId":"message","extra":"kept","content":[text,local,linked,unsupported,{"type":"image","url":PNG,"extra":"original"}]});
        let mut projected = raw.clone();
        assert!(project("t", &mut projected));
        assert_eq!(projected["extra"], "kept");
        assert_eq!(
            &projected["content"].as_array().unwrap()[..4],
            &[text, local, linked, unsupported]
        );
        assert_eq!(projected["content"][4]["extra"], "original");
        assert!(projected["content"][4].get("url").is_none());
        let reference = &projected["content"][4]["imageRef"];
        assert_eq!(
            reference,
            &json!({"turnId":"t","itemId":"u","index":4,"width":1,"height":1,"sourceKey":"message:3"})
        );
        let page = json!({"data":[{"id":"t","items":[raw]}],"nextCursor":"older","backwardsCursor":"attempt"});
        let read = |key| {
            Selection::parse(json!({"turnId":"t","itemId":"u","index":4,"sourceKey":key}))
                .unwrap()
                .read_page(&page)
                .unwrap()
        };
        assert_eq!(
            read("message:3"),
            json!({"matchedTurn":true,"image":{"url":PNG},"nextCursor":"older","backwardsCursor":"attempt"})
        );
        assert_eq!(read("message:0")["image"], Value::Null);
    }

    #[test]
    fn generated_image_reads_restore_the_original_result_and_only_the_selected_slot() {
        let encoded = PNG.split_once(',').unwrap().1;
        let raw = json!({"type":"imageGeneration","id":"g","status":"completed","revisedPrompt":"A drawing","result":encoded,"additionalMetadata":42});
        let mut projected = raw.clone();
        assert!(project("t", &mut projected));
        assert!(projected.get("result").is_none());
        assert_eq!(projected["additionalMetadata"], 42);
        assert_eq!(projected["revisedPrompt"], "A drawing");
        assert_eq!(projected["imageRef"]["index"], 0);
        assert_eq!(projected["imageRef"]["sourceKey"], Value::Null);
        let page = json!({"data":[{"id":"t","items":[raw]}],"nextCursor":null});
        let fetch = |turn: &str, index| {
            Selection::parse(json!({"turnId":turn,"itemId":"g","index":index}))
                .unwrap()
                .read_page(&page)
                .unwrap()
        };
        assert_eq!(fetch("t", 0)["image"], json!({"result":encoded}));
        assert!(fetch("t", 1)["image"].is_null());
        assert_eq!(fetch("elsewhere", 0)["matchedTurn"], false);
    }

    #[test]
    fn ordinary_snapshots_only_defer_images_for_requesting_tabs_and_settled_turns() {
        let mut tab = BrowserTab::default();
        let body = json!({"type":"userMessage","id":"u","content":[{"type":"image","url":PNG}]});
        let reply=json!({"id":4,"result":{"data":[{"id":"saved","status":"completed","items":[body]},{"id":"live","status":"inProgress","items":[body]}],"nextCursor":"more"}}).to_string();
        for images in [false, true] {
            let mut req:JSONRPCRequest=serde_json::from_value(json!({"id":4,"method":"thread/turns/list","params":{"threadId":"one","webToolOutput":true,"webSavedImages":images}})).unwrap();
            tab.prepare_request(&mut req).unwrap();
            assert_eq!(req.params.unwrap(), json!({"threadId":"one"}));
            let wire = browser_daemon_message(&reply, &mut tab, true).unwrap();
            let received: Value = serde_json::from_str(&wire).unwrap();
            assert_eq!(received["result"]["nextCursor"], "more");
            assert_eq!(
                received["result"]["data"][0]["items"][0]["content"][0]
                    .get("imageRef")
                    .is_some(),
                images
            );
            assert_eq!(received["result"]["data"][1]["items"][0], body);
            if !images {
                assert_eq!(wire, reply);
            }
        }
    }

    #[test]
    fn native_and_legacy_image_reads_require_the_displayed_session() {
        let params =
            json!({"threadId":"one","turnId":"t","itemId":"u","index":1,"sourceKey":"c:0"});
        let req = |params| {
            serde_json::from_value::<JSONRPCRequest>(
                json!({"id":1,"method":"thread/images/read","params":params}),
            )
            .unwrap()
        };
        assert!(allow_client_request(&req(params.clone())));
        let mut extra = params.clone();
        extra["other"] = true.into();
        assert!(!allow_client_request(&req(extra)));
        let mut invalid = params.clone();
        invalid["index"] = (-1).into();
        assert!(!allow_client_request(&req(invalid)));
        let mut tab = BrowserTab::default();
        for frame in [
            json!({"id":2,"method":"thread/images/read","params":params}),
            json!({"id":2,"method":"thread/turns/list","params":{
            "threadId":"one","itemsView":"full","webSavedImages":{"turnId":"t","itemId":"u","index":1}}}),
        ] {
            let err = client_message(&frame.to_string(), &mut tab, "/fixture")
                .err()
                .unwrap();
            assert!(err.contains("Open this session to read its saved images."));
        }
    }
}
