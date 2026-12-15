//! A selected session created in this tab can open a terminal before it has saved history.
use super::BrowserTab;
use codex_protocol::ThreadId;
use serde_json::Value;
use std::collections::HashMap;
use std::path::Path;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::Mutex;
use std::sync::Weak;
use uuid::Uuid;

pub(super) struct Directory {
    thread: ThreadId,
    cwd: PathBuf,
    rollout: Option<PathBuf>,
    ticket: Uuid,
}

#[derive(Default)]
struct Registry {
    generation: u64,
    tickets: HashMap<Uuid, Weak<Directory>>,
}

#[derive(Clone, Default)]
pub(super) struct Directories(Arc<Mutex<Registry>>);

impl Directories {
    pub(super) fn generation(&self) -> u64 {
        self.0.lock().expect("terminal directories").generation
    }

    pub(super) fn prepare(&self, tab: &mut BrowserTab, id: ThreadId) -> Option<Uuid> {
        let key = id.to_string();
        if !tab.started_here
            || !tab.account_attached
            || !tab.interactive_attachment
            || !tab.owns_readable_thread(&key)
        {
            return None;
        }
        let row = tab.readable_thread(&key)?;
        if row.ephemeral
            || row.attached_to.is_some()
            || row.claimed_parent.as_ref().is_some_and(|v| !v.is_null())
            || !row.cwd.is_absolute()
        {
            return None;
        }
        let mut registry = self.0.lock().expect("terminal directories");
        if tab.terminal_start_generation != registry.generation {
            return None;
        }
        if let Some(grant) = &tab.fresh_terminal
            && grant.thread == id
            && grant.cwd == row.cwd
        {
            return registry
                .tickets
                .contains_key(&grant.ticket)
                .then_some(grant.ticket);
        }
        let grant = Arc::new(Directory {
            thread: id,
            cwd: row.cwd.clone(),
            rollout: row.path.clone(),
            ticket: Uuid::new_v4(),
        });
        registry.tickets.retain(|_, entry| entry.strong_count() > 0);
        registry
            .tickets
            .insert(grant.ticket, Arc::downgrade(&grant));
        let ticket = grant.ticket;
        tab.fresh_terminal = Some(grant);
        Some(ticket)
    }

    fn live(&self, ticket: Option<Uuid>, id: ThreadId) -> Option<Arc<Directory>> {
        self.0
            .lock()
            .expect("terminal directories")
            .tickets
            .get(&ticket?)?
            .upgrade()
            .filter(|entry| entry.thread == id)
    }

    pub(super) fn available(&self, ticket: Option<Uuid>, id: ThreadId) -> bool {
        self.live(ticket, id).is_some()
    }

    pub(super) fn confirmed_cwd(
        &self,
        ticket: Option<Uuid>,
        id: ThreadId,
        reply: &Value,
    ) -> Option<String> {
        self.live(ticket, id)?.confirmed_cwd(reply)
    }

    pub(super) fn clear(&self) {
        let mut registry = self.0.lock().expect("terminal directories");
        registry.generation = registry.generation.wrapping_add(1);
        registry.tickets.clear();
    }
}

impl Directory {
    fn confirmed_cwd(&self, reply: &Value) -> Option<String> {
        let row = reply.get("result")?.get("thread")?;
        let cwd = row["cwd"].as_str()?;
        if let (Some(started), Some(live)) = (&self.rollout, row["path"].as_str())
            && started != Path::new(live)
        {
            return None;
        }
        (reply["error"].is_null()
            && row["id"].as_str()? == self.thread.to_string()
            && row["ephemeral"] == false
            && row["archived"] != true
            && row["attachedToThreadId"].is_null()
            && row["parentThreadId"].is_null()
            && row["forkedFromId"].is_null()
            && matches!(row["status"]["type"].as_str(), Some("idle" | "active"))
            && Path::new(cwd) == self.cwd
            && !cwd.contains('\0'))
        .then(|| cwd.to_owned())
    }
}

#[cfg(test)]
mod tests {
    use super::super::client_message;
    use super::super::forward_daemon;
    use super::*;
    use serde_json::json;

    fn visit(method: &str, id: ThreadId, registry: &Directories) -> BrowserTab {
        let mut tab = BrowserTab {
            terminal_registry: registry.clone(),
            ..BrowserTab::default()
        };
        let params = if method == "thread/start" {
            json!({"cwd":"/workspace/new"})
        } else {
            json!({"threadId":id})
        };
        client_message(
            &json!({"id":1,"method":method,"params":params}).to_string(),
            &mut tab,
            "/workspace",
        )
        .unwrap();
        forward_daemon(&json!({"id":1,"result":{"thread":{"id":id,"cwd":"/workspace/new","path":"/sessions/new","ephemeral":false}}}).to_string(), &mut tab);
        tab
    }

    #[test]
    fn new_session_directory_belongs_to_the_creating_selection() {
        let tickets = Directories::default();
        let id = ThreadId::new();
        let mut tab = visit("thread/start", id, &tickets);
        let ticket = tickets.prepare(&mut tab, id).unwrap();
        assert_eq!(tickets.prepare(&mut tab, id), Some(ticket));
        assert!(!tickets.available(Some(ticket), ThreadId::new()));
        assert!(
            tickets
                .prepare(&mut visit("thread/resume", id, &tickets), id)
                .is_none()
        );
        forward_daemon(&json!({"method":"thread/settings/updated","params":{"threadId":id,"threadSettings":{"cwd":"/workspace/changed"}}}).to_string(),&mut tab);
        assert!(!tickets.available(Some(ticket), id));
        let next = tickets.prepare(&mut tab, id).unwrap();
        forward_daemon(
            &json!({"method":"account/updated","params":{}}).to_string(),
            &mut tab,
        );
        assert!(!tickets.available(Some(next), id));
        assert!(tickets.prepare(&mut tab, id).is_none());
    }

    #[test]
    fn live_session_directory_must_match_the_native_creation_and_read() {
        let tickets = Directories::default();
        let id = ThreadId::new();
        let mut tab = visit("thread/start", id, &tickets);
        let ticket = tickets.prepare(&mut tab, id);
        let row = json!({"id":id,"cwd":"/workspace/new","path":"/sessions/new","ephemeral":false,"status":{"type":"idle"}});
        let read = |row: Value| json!({"result":{"thread":row}});
        assert_eq!(
            tickets
                .confirmed_cwd(ticket, id, &read(row.clone()))
                .as_deref(),
            Some("/workspace/new")
        );
        for (key, value) in [
            ("id", json!(ThreadId::new())),
            ("cwd", json!("/elsewhere")),
            ("status", json!({"type":"notLoaded"})),
            ("attachedToThreadId", json!(ThreadId::new())),
            ("ephemeral", json!(true)),
            ("archived", json!(true)),
            ("path", json!("/archived/new")),
            ("parentThreadId", json!(ThreadId::new())),
        ] {
            let mut different = row.clone();
            different[key] = value;
            assert!(
                tickets
                    .confirmed_cwd(ticket, id, &read(different))
                    .is_none()
            );
        }
        let mut in_flight = visit("thread/start", id, &tickets);
        tickets.clear();
        assert!(!tickets.available(ticket, id));
        assert!(tickets.prepare(&mut tab, id).is_none());
        assert!(tickets.prepare(&mut in_flight, id).is_none());
        assert!(
            tickets
                .prepare(&mut visit("thread/start", id, &tickets), id)
                .is_some()
        );
    }
}
