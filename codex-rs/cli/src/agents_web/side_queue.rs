use super::*;
use codex_app_server_protocol::ThreadQueueAddParams;
use codex_app_server_protocol::ThreadQueueReorderParams;
use std::collections::HashMap;
use std::collections::VecDeque;

pub(super) const START: &str = "web-side-queue-start";
const LIMIT: usize = 50;

#[derive(Default)]
pub(super) struct Queue {
    entries: VecDeque<(Value, usize)>,
    bytes: usize,
    recent: VecDeque<String>,
    starting: bool,
}

impl Queue {
    fn add(&mut self, params: &Value, size: usize) -> anyhow::Result<Value> {
        let input: ThreadQueueAddParams = serde_json::from_value(params.clone())?;
        let key = &input.client_user_message_id;
        ensure!(
            ThreadId::from_string(key).is_ok() && !input.input.is_empty(),
            "Invalid queued message."
        );
        if let Some((entry, _)) = self.entries.iter().find(|(entry, _)| entry["id"] == *key) {
            ensure!(
                entry["input"] == params["input"],
                "Queued message ID already used."
            );
            return Ok(json!({"queuedSubmission":entry}));
        }
        ensure!(
            !self.recent.contains(key),
            "This queued message has already been processed."
        );
        ensure!(
            self.entries.len() < LIMIT && self.bytes + size <= 16 * 1024 * 1024,
            "The temporary side queue is full."
        );
        let entry = json!({"id":key,"clientUserMessageId":key,"input":input.input});
        self.entries.push_back((entry.clone(), size));
        self.bytes += size;
        Ok(json!({"queuedSubmission":entry}))
    }

    fn reorder(&mut self, ids: &[String]) -> anyhow::Result<()> {
        let positions: HashMap<&str, usize> = ids
            .iter()
            .enumerate()
            .map(|(i, id)| (id.as_str(), i))
            .collect();
        ensure!(
            ids.len() == self.entries.len()
                && positions.len() == ids.len()
                && self.entries.iter().all(|(entry, _)| entry["id"]
                    .as_str()
                    .is_some_and(|id| positions.contains_key(id))),
            "The queue changed. Check the order and try again."
        );
        ensure!(
            !self.starting || ids.first().is_some_and(|id| self.entries[0].0["id"] == *id),
            "The first queued message is already starting."
        );
        self.entries.make_contiguous().sort_by_key(|(entry, _)| {
            positions[entry["id"].as_str().expect("validated queued ID")]
        });
        Ok(())
    }

    fn page(&self) -> Value {
        let entries = self
            .entries
            .iter()
            .map(|(entry, _)| entry)
            .collect::<Vec<_>>();
        let mut page = json!({"data": entries, "nextCursor": null});
        if self.starting
            && let Some((entry, _)) = self.entries.front()
        {
            page["webStartingId"] = entry["id"].clone();
        }
        page
    }

    fn remove(&mut self, id: &Value) -> anyhow::Result<bool> {
        let Some(index) = self
            .entries
            .iter()
            .position(|(entry, _)| entry["id"] == *id)
        else {
            return Ok(false);
        };
        ensure!(
            index != 0 || !self.starting,
            "This queued message is already starting."
        );
        self.bytes -= self.entries.remove(index).expect("queued index").1;
        Ok(true)
    }
}

impl Temporary {
    pub(in crate::agents_web) async fn forget_queue(
        &self,
        browser: &mut WebSocket,
    ) -> anyhow::Result<()> {
        for (entry, _) in &self.queue.entries {
            self.queue_result(&entry["id"], false, browser).await?;
        }
        Ok(())
    }

    async fn queue_result(
        &self,
        id: &Value,
        accepted: bool,
        browser: &mut WebSocket,
    ) -> anyhow::Result<()> {
        browser
            .send(BrowserMessage::text(
                json!({
                    "method":"web/sideConversation/queuedResult","params":{"threadId":self.id,
                    "id":id,"accepted":accepted}
                })
                .to_string(),
            ))
            .await?;
        Ok(())
    }

    pub(super) async fn queue_request(
        &mut self,
        method: &str,
        params: &Value,
        id: &RequestId,
        size: usize,
        browser: &mut WebSocket,
    ) -> anyhow::Result<()> {
        let result = if !self.visible {
            Err(anyhow::anyhow!("Open the side conversation first."))
        } else {
            match method {
                "thread/queue/add" => self.queue.add(params, size),
                "thread/queue/reorder" => {
                    serde_json::from_value::<ThreadQueueReorderParams>(params.clone())
                        .map_err(anyhow::Error::from)
                        .and_then(|params| self.queue.reorder(&params.queued_submission_ids))
                        .map(|()| json!({}))
                }
                "thread/queue/delete" => self
                    .queue
                    .remove(&params["queuedSubmissionId"])
                    .map(|deleted| json!({"deleted":deleted})),
                _ => Ok(self.queue.page()),
            }
        };
        let changed = method != "thread/queue/list" && result.is_ok();
        let reply = match result {
            Ok(result) => json!({"id":id,"result":result}),
            Err(error) => json!({"id":id,"error":{"code":-32602,"message":error.to_string()}}),
        };
        browser
            .send(BrowserMessage::text(reply.to_string()))
            .await?;
        if changed {
            self.queue_changed(browser).await?;
            if method != "thread/queue/reorder" {
                self.start_next_queued().await?;
            }
        }
        Ok(())
    }

    async fn queue_changed(&self, browser: &mut WebSocket) -> anyhow::Result<()> {
        if self.visible {
            browser
                .send(BrowserMessage::text(
                    json!({"method":"thread/queue/changed","params":{"threadId":self.id}})
                        .to_string(),
                ))
                .await?;
        }
        Ok(())
    }

    pub(super) async fn start_next_queued(&mut self) -> anyhow::Result<()> {
        if self.active_turn.is_some() || self.queue.starting {
            return Ok(());
        }
        let Some((entry, _)) = self.queue.entries.front() else {
            return Ok(());
        };
        self.queue.starting = true;
        self.socket.send(DaemonMessage::text(json!({"id":START, "method":"turn/start","params":{
            "threadId": self.id,"input":entry["input"],"clientUserMessageId":entry["clientUserMessageId"]
        }}).to_string())).await?;
        Ok(())
    }

    pub(super) async fn queue_reply(
        &mut self,
        reply: &Value,
        browser: &mut WebSocket,
    ) -> anyhow::Result<bool> {
        if reply["id"] != START || !self.queue.starting {
            return Ok(false);
        }
        self.queue.starting = false;
        let (entry, size) = self.queue.entries.pop_front().expect("pending queued turn");
        self.queue.bytes -= size;
        if self.queue.recent.len() == 256 {
            self.queue.recent.pop_front();
        }
        self.queue
            .recent
            .push_back(entry["id"].as_str().expect("queued ID").into());
        let turn = &reply["result"]["turn"];
        if self.active_turn.is_none() && turn["status"] == "inProgress" {
            self.active_turn = Some(json!({"id":turn["id"],"status":"inProgress","items":[]}));
        }
        self.queue_result(&entry["id"], turn["id"].is_string(), browser)
            .await?;
        self.queue_changed(browser).await?;
        self.start_next_queued().await?;
        Ok(true)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reordering_side_queue_keeps_inputs_and_a_starting_head() -> anyhow::Result<()> {
        let mut q = Queue::default();
        let ids: Vec<String> = (0..3).map(|_| ThreadId::new().to_string()).collect();
        for id in &ids {
            q.add(&json!({"threadId":ThreadId::new(), "clientUserMessageId":id, "input":[{"type":"image","url":"data:image/png;base64,AA=="}]}), 100)?;
        }
        q.starting = true;
        let reordered = vec![ids[0].clone(), ids[2].clone(), ids[1].clone()];
        let reversed: Vec<_> = ids.iter().rev().cloned().collect();
        let previous = q.entries.clone();
        for invalid in [ids[..2].to_vec(), vec![ids[0].clone(); 3], reversed.clone()] {
            assert!(q.reorder(&invalid).is_err());
            assert_eq!(q.entries, previous);
        }
        q.reorder(&reordered)?;
        assert_eq!(q.page()["webStartingId"], ids[0]);
        assert_eq!(q.entries[0], previous[0]);
        assert_eq!(q.entries[1], previous[2]);
        assert_eq!(q.entries[2], previous[1]);
        assert_eq!(q.bytes, 300);
        q.starting = false;
        q.reorder(&reversed)?;
        assert_eq!(q.entries[0], previous[2]);
        assert!(q.page().get("webStartingId").is_none());
        Ok(())
    }

    #[test]
    fn queued_drafts_deduplicate_without_reordering_and_cannot_be_removed_while_starting()
    -> anyhow::Result<()> {
        let mut queue = Queue::default();
        let a = ThreadId::new().to_string();
        let b = ThreadId::new().to_string();
        let params = |id: &str| json!({"threadId": ThreadId::new(), "clientUserMessageId": id, "input":[{"type":"text","text":"question","text_elements":[]}]});
        queue.add(&params(&a), 100)?;
        queue.add(&params(&a), 100)?;
        queue.add(&params(&b), 100)?;
        let mut conflict = params(&a);
        conflict["input"][0]["text"] = json!("changed");
        assert!(queue.add(&conflict, 100).is_err());
        assert_eq!(queue.bytes, 200);
        assert_eq!(queue.entries.len(), 2);
        queue.starting = true;
        assert!(queue.remove(&json!(a)).is_err());
        assert!(queue.remove(&json!(b))?);
        assert_eq!(queue.bytes, 100);
        assert!(!queue.remove(&json!(b))?);
        assert!(queue.add(&params(&b), 16 * 1024 * 1024).is_err());
        queue.starting = false;
        assert!(queue.remove(&json!(a))?);
        queue.recent.push_back(a.clone());
        assert!(queue.add(&params(&a), 100).is_err());
        Ok(())
    }
}
