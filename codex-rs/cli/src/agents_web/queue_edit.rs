use super::BrowserTab;
use super::DaemonError;
use super::DaemonRpc;
use anyhow::Context;
use anyhow::ensure;
use codex_app_server_protocol::RequestId;
use codex_app_server_protocol::UserInput;
use codex_app_server_protocol::rpc::JSONRPCRequest;
use codex_protocol::ThreadId;
use serde::Deserialize;
use serde_json::Value;
use serde_json::json;
use std::collections::HashSet;
use std::path::Path;
use std::time::Duration;

pub(super) const CHANGED: &str =
    "This queued message changed or has already started. Reopen it to edit the current text.";
const OWNER: &str = "Open this queued message in its writable session before editing it.";
const UNCONFIRMED: &str =
    "Codex could not confirm the edit. Check this session’s queue before trying again.";

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(super) struct Edit {
    #[serde(rename = "threadId")]
    pub thread: ThreadId,
    pub(super) queued_submission_id: String,
    expected_input: Vec<Value>,
    texts: Vec<String>,
    #[serde(skip)]
    parent: Option<String>,
}

impl Edit {
    pub fn parse(req: &JSONRPCRequest, tab: &BrowserTab) -> Result<Self, &'static str> {
        let invalid = "Invalid queued message edit.";
        let params = req.params.as_ref().ok_or(invalid)?;
        let mut edit: Self = serde_json::from_value(params.clone()).map_err(|_| invalid)?;
        if params["threadId"] != edit.thread.to_string()
            || edit.queued_submission_id.is_empty()
            || edit.texts.is_empty()
        {
            return Err(invalid);
        }
        edit.parent = tab
            .thread
            .as_ref()
            .and_then(|thread| thread.attached_to.clone());
        if !edit.selected(tab) {
            return Err(OWNER);
        }
        Ok(edit)
    }

    pub fn selected(&self, tab: &BrowserTab) -> bool {
        tab.account_attached
            && tab
                .permission_thread(&self.thread.to_string())
                .is_some_and(|t| {
                    if tab
                        .temporary_owner
                        .as_ref()
                        .is_some_and(|(child, _)| child == &t.id)
                    {
                        return t.ephemeral && t.attached_to.is_none();
                    }
                    !t.ephemeral
                        && t.attached_to == self.parent
                        && t.attached_to.as_ref().is_none_or(|p| {
                            ThreadId::from_string(p).is_ok()
                                && t.source.as_deref() == Some(super::side::SOURCE)
                        })
                })
    }

    pub(super) fn replacement(&self, entry: &Value) -> anyhow::Result<Value> {
        ensure!(
            entry["id"] == self.queued_submission_id
                && entry["input"].as_array() == Some(&self.expected_input),
            CHANGED
        );
        self.replacement_params()
    }

    fn replacement_params(&self) -> anyhow::Result<Value> {
        // Only plain text can change. Attachments and formatted text remain in the expected input.
        let mut parts = self.expected_input.clone();
        let mut texts = self.texts.iter();
        let mut retained_content = false;
        for part in &mut parts {
            if part["type"] == "text"
                && part["text"].is_string()
                && part.as_object().is_some_and(|obj| {
                    obj.keys()
                        .all(|k| matches!(k.as_str(), "type" | "text" | "text_elements"))
                })
                && part
                    .get("text_elements")
                    .is_none_or(|spans| spans.as_array().is_some_and(Vec::is_empty))
            {
                let value = texts
                    .next()
                    .context("The number of editable text parts changed.")?;
                part["text"] = json!(value);
            } else if part["type"] != "text" || part["text"].as_str().is_some_and(|t| !t.is_empty())
            {
                retained_content = true;
            }
        }
        ensure!(
            retained_content || self.texts.iter().any(|t| !t.trim().is_empty()),
            "Enter a message or keep an attachment."
        );
        ensure!(
            texts.next().is_none() && parts != self.expected_input,
            "No editable queued text changed."
        );
        // A newer daemon can return input fields that this bridge cannot round-trip through the typed native protocol.
        let encoded = json!(parts);
        let typed = serde_json::from_value::<Vec<UserInput>>(encoded.clone())
            .context("This queued input format cannot be edited without changing its attachments or formatting.")?;
        ensure!(
            serde_json::to_value(typed)? == encoded,
            "This queued input format cannot be edited without changing its attachments or formatting."
        );
        Ok(
            json!({"threadId":self.thread,"queuedSubmissionId":self.queued_submission_id,"input":encoded}),
        )
    }

    pub async fn prepare(&self, socket: &Path) -> anyhow::Result<(DaemonRpc, Value, bool)> {
        tokio::time::timeout(Duration::from_secs(15), async {
            let (mut peer, initialized) =
                DaemonRpc::initialized(socket, "codex_agents_web_queue_edit", false).await?;
            // Older supported daemons lack indexed account lookup. The relay still requires its current interactive attachment.
            if peer.account_lookup == super::catalog_membership::AccountLookup::Indexed {
                if let Some(parent) = &self.parent {
                    ensure!(
                        super::catalog_membership::has_main(
                            &mut peer,
                            ThreadId::from_string(parent)?
                        )
                        .await?,
                        OWNER
                    );
                }
                super::auto_answer_control::check_membership(
                    &mut peer,
                    self.thread,
                    self.parent.as_deref(),
                )
                .await?;
            }
            // Only a matching daemon is known to enforce expectedInput without a capability read.
            if super::BuildInfo::get()
                .git_commit()
                .is_some_and(|commit| initialized["buildCommit"].as_str() == Some(commit.as_str()))
            {
                let mut params = self.replacement_params()?;
                params["expectedInput"] = json!(self.expected_input);
                return Ok((peer, params, true));
            }
            let mut cursor = None;
            let mut seen = HashSet::new();
            loop {
                let page = peer
                    .call(
                        "thread/queue/list",
                        json!({"threadId":self.thread,"limit":50,"cursor":cursor}),
                    )
                    .await?;
                let rows = page["data"].as_array().context("Invalid queue page.")?;
                ensure!(rows.len() <= 50, "Invalid queue page.");
                if let Some(entry) = rows
                    .iter()
                    .find(|item| item["id"] == self.queued_submission_id)
                {
                    ensure!(page["webStartingId"] != self.queued_submission_id, CHANGED);
                    let mut params = self.replacement(entry)?;
                    // Older daemons can ignore unknown request fields.
                    let guarded = page["supportsExpectedInput"].as_bool() == Some(true);
                    if guarded {
                        params["expectedInput"] = entry["input"].clone();
                    }
                    return Ok((peer, params, guarded));
                }
                let next = page["nextCursor"]
                    .as_str()
                    .filter(|s| !s.is_empty())
                    .context(CHANGED)?;
                ensure!(seen.insert(next.to_owned()), "Invalid queue cursor.");
                cursor = Some(next.to_owned());
            }
        })
        .await
        .context("Queue verification timed out. Reopen the message to check it.")?
        .map_err(|error| match error.downcast_ref::<DaemonError>() {
            Some(native) => anyhow::anyhow!("Could not verify this queued message. {native}"),
            None => error,
        })
    }
}

pub(super) async fn save(mut peer: DaemonRpc, params: Value, id: &RequestId) -> String {
    let answer = peer.call("thread/queue/update", params.clone()).await;
    match answer {
        Ok(value)
            if value["queuedSubmission"]["id"] == params["queuedSubmissionId"]
                && value["queuedSubmission"]["input"] == params["input"] =>
        {
            json!({"id":id,"result":{"updated":true}}).to_string()
        }
        Ok(_) => super::auto_answer_control::error(id, UNCONFIRMED),
        Err(error) => {
            let message = match error.downcast_ref::<DaemonError>() {
                Some(native)
                    if native.message.starts_with("queued submission not found: ")
                        || native.message == "queued input changed or has already started" =>
                {
                    CHANGED.to_owned()
                }
                Some(native) if matches!(native.code, -32602..=-32600) => native.message.clone(),
                Some(native) => format!("{native} {UNCONFIRMED}"),
                None => UNCONFIRMED.to_owned(),
            };
            super::auto_answer_control::error(id, &message)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agents_web::BrowserRequest;
    use crate::agents_web::client_message;

    #[test]
    fn changes_only_plain_text_parts_from_the_same_queue_snapshot() -> anyhow::Result<()> {
        let thread = ThreadId::new();
        let input = json!([
            {"type":"text", "text":"first", "text_elements":[]},
            {"type":"mention", "name":"picker", "path":"app://sample"},
            {"type":"text", "text":"protected", "text_elements":[{"byteRange":{"start":0,"end":3},"placeholder":"example"}]},
            {"type":"image", "url":"data:image/png;base64,AAAA", "detail":"original"},
            {"type":"skill", "name":"test", "path":"/fixtures/skill"},
            {"type":"audio", "fileId":"fixture-audio"},
            {"type":"text", "text":"last", "text_elements":[]}
        ]);
        let row = json!({"id":"todo", "clientUserMessageId":"client", "input":input, "responsesapiClientMetadata":{"sample":"source"}});
        let mut edit: Edit = serde_json::from_value(
            json!({"threadId":thread,"queuedSubmissionId":"todo","expectedInput":input,"texts":["第一","última"]}),
        )?;
        let mut expected = input.clone();
        expected[0]["text"] = json!("第一");
        expected[6]["text"] = json!("última");
        assert_eq!(
            edit.replacement(&row)?,
            json!({"threadId":thread,"queuedSubmissionId":"todo","input":expected})
        );
        edit.texts = vec![String::new(), String::new()];
        let cleared = edit.replacement(&row)?;
        assert_eq!(cleared["input"][0]["text"], "");
        assert_eq!(cleared["input"][6]["text"], "");
        assert_eq!(cleared["input"][2], row["input"][2]);
        let mut future = row.clone();
        future["input"][1]["futureField"] = json!(true);
        let mut unknown: Edit = serde_json::from_value(
            json!({"threadId":thread,"queuedSubmissionId":"todo","expectedInput":future["input"],"texts":["one","two"]}),
        )?;
        assert!(unknown.replacement(&future).is_err());
        future["input"][1] = json!({"type":"futureAttachment","value":"intact"});
        unknown.expected_input = future["input"].as_array().expect("array").clone();
        assert!(unknown.replacement(&future).is_err());
        let mut changed = row.clone();
        changed["input"][1]["path"] = json!("app://different");
        assert!(edit.replacement(&changed).is_err());
        changed = row.clone();
        changed["id"] = json!("another");
        assert!(edit.replacement(&changed).is_err());
        edit.texts.pop();
        assert!(edit.replacement(&row).is_err());
        edit.texts.extend(["last".into(), "surplus".into()]);
        assert!(edit.replacement(&row).is_err());
        Ok(())
    }

    #[test]
    fn pending_edit_remains_bound_to_its_writable_side_and_parent() -> anyhow::Result<()> {
        let child = ThreadId::new().to_string();
        let parent = ThreadId::new().to_string();
        let input = json!([{"type":"text","text":"saved"}]);
        let mut tab = BrowserTab {
            interactive_attachment: true,
            account_attached: true,
            thread: Some(serde_json::from_value(json!({
                "id":child,"cwd":"/example","threadSource": super::super::side::SOURCE,
                "attachedToThreadId":parent,"canAcceptDirectInput":true
            }))?),
            ..Default::default()
        };
        let request = serde_json::from_value(json!({
            "id":7,"method":"web/queue/edit",
            "params":{"threadId":child,"queuedSubmissionId":"q","expectedInput":input,"texts":["after"]}
        }))?;
        let edit = Edit::parse(&request, &tab).expect("writable saved side");
        assert!(edit.selected(&tab));
        tab.thread.as_mut().expect("selected side").attached_to = Some(ThreadId::new().to_string());
        assert!(!edit.selected(&tab));
        tab.thread.as_mut().expect("selected side").attached_to = Some(parent);
        tab.account_attached = false;
        assert!(!edit.selected(&tab));
        tab.account_attached = true;
        tab.thread.as_mut().expect("selected side").direct_input = Some(false);
        assert!(!edit.selected(&tab));
        Ok(())
    }

    #[test]
    fn edit_requires_the_current_writable_attachment_and_accepts_no_native_input_override()
    -> anyhow::Result<()> {
        let thread = ThreadId::new().to_string();
        let params = json!({"threadId":thread,"queuedSubmissionId":"q","expectedInput":[{"type":"text","text":"before"}],"texts":["after"]});
        let send = |tab: &mut BrowserTab, method, params: Value| {
            client_message(
                &json!({"id":8,"method":method,"params":params}).to_string(),
                tab,
                "/example",
            )
        };
        let mut tab = BrowserTab::default();
        assert!(send(&mut tab, "web/queue/edit", params.clone()).is_err());
        tab.thread = Some(serde_json::from_value(
            json!({"id":thread,"cwd":"/example","canAcceptDirectInput":true}),
        )?);
        tab.interactive_attachment = true;
        tab.account_attached = true;
        assert!(matches!(
            send(&mut tab, "web/queue/edit", params.clone()),
            Ok(Some(BrowserRequest::QueueEdit(_, _)))
        ));
        let mut other = params.clone();
        other["threadId"] = json!(ThreadId::new());
        assert!(send(&mut tab, "web/queue/edit", other).is_err());
        for field in [
            "input",
            "responsesapiClientMetadata",
            "clientUserMessageId",
            "revision",
        ] {
            let mut extra = params.clone();
            extra[field] = json!("caller supplied");
            assert!(send(&mut tab, "web/queue/edit", extra).is_err());
        }
        assert!(send(&mut tab, "thread/queue/update", params.clone()).is_err());
        tab.account_attached = false;
        assert!(send(&mut tab, "web/queue/edit", params.clone()).is_err());
        tab.account_attached = true;
        tab.thread.as_mut().expect("selected").direct_input = Some(false);
        assert!(send(&mut tab, "web/queue/edit", params).is_err());
        Ok(())
    }
}
