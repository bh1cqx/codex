use super::BrowserTab;
use super::DaemonRpc;
use super::ThreadScope;
use super::catalog_membership;
use anyhow::Context;
use anyhow::Result;
use anyhow::ensure;
use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use codex_app_server_protocol::JSONRPCRequest;
use codex_app_server_protocol::RequestId;
use codex_protocol::ThreadId;
use serde::Deserialize;
use serde_json::Value;
use serde_json::json;
use sha2::Digest;
use sha2::Sha256;
use std::collections::HashSet;
use std::path::Path;

pub(super) const PREFIX: &str = "web-queue-preview:";
pub(super) const CHANGED: &str =
    "This queued message changed or has already started. Reopen it to see the current input.";
pub(super) const OWNER: &str = "Open this session to read its queue.";

pub(super) fn scope(tab: &BrowserTab, id: &str) -> Option<ThreadScope> {
    let thread = tab.readable_thread(id)?;
    (tab.requested_queue_preview && tab.owns_readable_thread(id)).then(|| ThreadScope {
        generation: tab.selection_generation,
        thread_id: id.to_owned(),
        cwd: thread.cwd.clone(),
    })
}

pub(super) fn prepare(req: &mut JSONRPCRequest, tab: &mut BrowserTab) -> Result<(), &'static str> {
    let params = req
        .params
        .as_mut()
        .and_then(Value::as_object_mut)
        .ok_or(OWNER)?;
    let id = params
        .get("threadId")
        .and_then(Value::as_str)
        .ok_or(OWNER)?;
    let scope = scope(tab, id).ok_or(OWNER)?;
    if params.remove("deferMedia") != Some(true.into()) || tab.queue_previews.len() >= 16 {
        return Err("Invalid or busy queue preview.");
    }
    if !super::allow_client_request(req) {
        return Err("Invalid queue list parameters.");
    }
    if tab.queue_previews.contains_key(&req.id) {
        return Err("This queue request ID is already in use.");
    }
    tab.queue_previews.insert(req.id.clone(), scope);
    req.id = RequestId::String(format!("{PREFIX}{}", json!(req.id)));
    Ok(())
}

fn inline(part: &Value) -> bool {
    matches!(part["type"].as_str(), Some("image" | "audio"))
        && part["url"].as_str().is_some_and(|url| {
            url.get(..5)
                .is_some_and(|prefix| prefix.eq_ignore_ascii_case("data:"))
        })
}

fn revision(input: &Value) -> Result<String> {
    let mut hash = Sha256::new();
    serde_json::to_writer(&mut hash, input)?;
    Ok(URL_SAFE_NO_PAD.encode(hash.finalize()))
}

fn project(page: &mut Value) -> Result<()> {
    for row in page
        .get_mut("data")
        .and_then(Value::as_array_mut)
        .context("Invalid queue page.")?
    {
        let input = row.get_mut("input").context("Invalid queued input.")?;
        let parts = input.as_array().context("Invalid queued input.")?;
        if parts.iter().any(inline) {
            let rev = revision(input)?;
            for part in input
                .as_array_mut()
                .into_iter()
                .flatten()
                .filter(|part| inline(part))
            {
                part.as_object_mut().expect("media part").remove("url");
            }
            row["webInputRevision"] = rev.into();
        }
    }
    Ok(())
}

pub(super) fn response(id: &RequestId, mut reply: Value, tab: &mut BrowserTab) -> Value {
    let current = tab.queue_previews.remove(id).is_some_and(|scope| {
        scope.matches_readable(tab) && tab.owns_readable_thread(&scope.thread_id)
    });
    if !current {
        return json!({"id":id,"error":{"code":-32602,"message":OWNER}});
    }
    reply["id"] = json!(id);
    if let Some(result) = reply.get_mut("result")
        && let Err(err) = project(result)
    {
        return json!({"id":id,"error":{"code":-32000,"message":err.to_string()}});
    }
    reply
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Read {
    pub thread_id: ThreadId,
    queued_submission_id: String,
    expected_revision: String,
}

impl Read {
    pub fn parse(params: Option<Value>, tab: &BrowserTab) -> Option<(Self, ThreadScope)> {
        let read: Self = serde_json::from_value(params?).ok()?;
        if read.queued_submission_id.is_empty() || read.expected_revision.len() != 43 {
            return None;
        }
        let scope = scope(tab, &read.thread_id.to_string())?;
        Some((read, scope))
    }

    pub fn row(&self, row: &Value) -> Result<Value> {
        let input = &row["input"];
        ensure!(
            row["id"] == self.queued_submission_id
                && input.is_array()
                && revision(input)? == self.expected_revision,
            CHANGED
        );
        Ok(json!({"input":input}))
    }

    pub fn id(&self) -> &str {
        &self.queued_submission_id
    }

    pub fn reply(id: &RequestId, result: Result<Value>) -> String {
        match result {
            Ok(result) => json!({"id":id,"result":result}).to_string(),
            Err(err) => super::rpc_error(Some(id), -32000, &err.to_string()),
        }
    }

    pub async fn execute(
        &self,
        socket: &Path,
        parent: Option<&str>,
        cwd: &Path,
        attached: bool,
    ) -> Result<Value> {
        let mut peer =
            DaemonRpc::new_with_human_approval(socket, "codex_agents_web_queue_read", false)
                .await?;
        if !attached || peer.account_lookup != catalog_membership::AccountLookup::Unavailable {
            catalog_membership::check_saved_membership(
                &mut peer,
                self.thread_id,
                parent,
                Some(cwd),
            )
            .await?;
        }
        let method = "thread/queue/read";
        match peer
            .call(
                method,
                json!({"threadId":self.thread_id,"queuedSubmissionId":self.queued_submission_id}),
            )
            .await
        {
            Ok(result) => return self.row(&result["queuedSubmission"]),
            Err(error) if super::method_unavailable(&error, method) => {}
            Err(error)
                if error
                    .downcast_ref::<super::DaemonError>()
                    .is_some_and(|rpc| {
                        rpc.code == -32600
                            && rpc.message
                                == format!(
                                    "queued submission not found: {}",
                                    self.queued_submission_id
                                )
                    }) =>
            {
                anyhow::bail!(CHANGED)
            }
            Err(error) => return Err(error),
        }
        let mut cursor = None;
        let mut seen = HashSet::new();
        loop {
            let page = peer
                .call(
                    "thread/queue/list",
                    json!({"threadId": self.thread_id, "limit":50, "cursor":cursor}),
                )
                .await?;
            let rows = page["data"].as_array().context("Invalid queue page.")?;
            if let Some(row) = rows
                .iter()
                .find(|row| row["id"] == self.queued_submission_id)
            {
                return self.row(row);
            }
            let Some(next) = page["nextCursor"].as_str() else {
                anyhow::bail!(CHANGED);
            };
            ensure!(
                !next.is_empty() && seen.insert(next.to_owned()),
                "Invalid queue cursor."
            );
            cursor = Some(next.to_owned());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn deferred_media_preserves_labels_and_checks_the_entire_original_input() -> Result<()> {
        let id = ThreadId::new();
        let parts = json!([
            {"type":"text","text":"hello","text_elements":[{"start":0}]},
            {"type":"image","url":"data:image/png;base64,AAA","detail":"high"},
            {"type":"audio","url":"DATA:audio/wav;base64,BBB"},
            {"type":"image","fileId":"file-1"},
            {"type":"localImage","path":"/file"},
            {"type":"mention","name":"Use","path":"app://example"}
        ]);
        let row = json!({"id":"q","clientUserMessageId":"client","input":parts});
        let plain = json!({"id":"p","input":[{"type":"text","text":"small"}]});
        let mut page = json!({"data":[row,plain],"nextCursor":"2","webStartingId":"q","supportsExpectedInput":true});
        project(&mut page)?;
        let compact = &page["data"][0];
        assert_eq!(compact["clientUserMessageId"], "client");
        assert_eq!(compact["input"][0], parts[0]);
        assert!(compact["input"][1].get("url").is_none());
        assert_eq!(compact["input"][1]["detail"], "high");
        assert!(compact["input"][2].get("url").is_none());
        assert_eq!(
            compact["input"].as_array().unwrap()[3..],
            parts.as_array().unwrap()[3..]
        );
        assert_eq!(page["data"][1], plain);
        assert_eq!(page["nextCursor"], "2");
        assert_eq!(page["webStartingId"], "q");
        let read: Read = serde_json::from_value(
            json!({"threadId":id,"queuedSubmissionId":"q","expectedRevision":compact["webInputRevision"]}),
        )?;
        assert_eq!(read.row(&row)?, json!({"input":parts}));
        for index in [0, 1, 2] {
            let mut edited = row.clone();
            edited["input"][index]["newField"] = true.into();
            assert!(read.row(&edited).is_err());
        }
        Ok(())
    }
}
