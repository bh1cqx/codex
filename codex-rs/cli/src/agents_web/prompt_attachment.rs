//! Stores opaque prompt files on the daemon host.

use super::BrowserTab;
use super::DaemonRpc;
use super::catalog_membership;
use anyhow::Context;
use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use codex_protocol::ThreadId;
use serde::Deserialize;
use serde_json::Value;
use std::path::Path;
use std::path::PathBuf;

const SELECT: &str = "Open a session that can receive prompts before attaching a file.";
const MAX_FRAME: usize = 16 * 1024 * 1024;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Params {
    thread_id: ThreadId,
    name: String,
    data_base64: String,
}

pub(super) struct Upload {
    pub(super) thread_id: ThreadId,
    name: String,
    data_base64: String,
    home: PathBuf,
    saved_queue: Option<(Option<String>, PathBuf)>,
}

pub(super) fn selected(tab: &BrowserTab, thread_id: ThreadId) -> bool {
    let id = thread_id.to_string();
    let Some(thread) = tab.readable_thread(&id) else {
        return false;
    };
    let can_prompt = match thread.direct_input {
        Some(value) => value,
        None => !thread
            .agent_source
            .as_ref()
            .is_some_and(|s| s["subAgent"].get("thread_spawn").is_some()),
    };
    can_prompt
        && tab.owns_readable_thread(&id)
        && ((tab.interactive_attachment && tab.account_attached)
            || (!thread.ephemeral && tab.drain_queue_selection == Some(thread_id)))
}

impl Upload {
    pub(super) fn parse(
        params: Option<Value>,
        size: usize,
        tab: &BrowserTab,
    ) -> Result<Self, &'static str> {
        if size > MAX_FRAME {
            return Err("The encoded upload exceeds the 16 MiB message limit.");
        }
        let invalid = "Expected a session, filename and base64 file data.";
        let Params {
            thread_id,
            name,
            data_base64,
        } = serde_json::from_value(params.ok_or(invalid)?).map_err(|_| invalid)?;
        if !selected(tab, thread_id) {
            return Err(SELECT);
        }
        codex_app_server::prompt_files::validate_name(&name)?;
        let home = tab
            .home
            .clone()
            .ok_or("The daemon did not provide its attachment directory.")?;
        let saved_queue = tab
            .thread
            .as_ref()
            .filter(|_| !tab.interactive_attachment)
            .map(|t| (t.attached_to.clone(), t.cwd.clone()));
        Ok(Self {
            thread_id,
            name,
            data_base64,
            home,
            saved_queue,
        })
    }

    pub(super) async fn save(self, socket: &Path) -> anyhow::Result<PathBuf> {
        if let Some((parent, cwd)) = &self.saved_queue {
            let mut peer =
                DaemonRpc::new_with_human_approval(socket, "codex_agents_web_upload", false)
                    .await?;
            catalog_membership::check_saved_membership(
                &mut peer,
                self.thread_id,
                parent.as_deref(),
                Some(cwd),
            )
            .await?;
        }
        tokio::task::spawn_blocking(move || {
            let bytes = STANDARD
                .decode(self.data_base64)
                .context("The file data is not valid base64.")?;
            codex_app_server::prompt_files::store(&self.home, self.thread_id, &self.name, &bytes)
        })
        .await?
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agents_web::BrowserRequest;
    use crate::agents_web::client_message;
    use crate::agents_web::forward_daemon;
    use serde_json::json;

    fn rpc(
        tab: &mut BrowserTab,
        method: &str,
        params: Value,
    ) -> Result<Option<BrowserRequest>, String> {
        client_message(
            &json!({"id":1,"method":method,"params":params}).to_string(),
            tab,
            "/fixture",
        )
    }

    fn request(tab: &mut BrowserTab, thread: ThreadId, name: &str, data: &str) -> Option<Upload> {
        match rpc(
            tab,
            "web/promptAttachment/upload",
            json!({"threadId":thread,"name":name,"dataBase64":data}),
        ) {
            Ok(Some(BrowserRequest::PromptAttachment(_, upload))) => Some(upload),
            _ => None,
        }
    }

    fn metadata(thread: ThreadId) -> Value {
        json!({"id":thread,"cwd":std::env::current_dir().unwrap(),"canAcceptDirectInput":true})
    }

    fn open(tab: &mut BrowserTab, meta: Value) {
        rpc(tab, "thread/resume", json!({"threadId":meta["id"]})).unwrap();
        assert!(forward_daemon(
            &json!({"id":1,"result":{"thread":meta}}).to_string(),
            tab
        ));
    }

    #[test]
    fn upload_requires_a_selected_session_that_accepts_input() {
        let mut tab = BrowserTab {
            home: Some(std::env::current_dir().unwrap()),
            ..Default::default()
        };
        let thread = ThreadId::new();
        let allowed = |tab: &mut BrowserTab| request(tab, thread, "notes.docx", "").is_some();
        assert!(!allowed(&mut tab));
        rpc(&mut tab, "thread/start", json!({})).unwrap();
        assert!(!allowed(&mut tab));
        assert!(forward_daemon(
            &json!({"id":1,"result":{"thread":metadata(thread)}}).to_string(),
            &mut tab
        ));
        assert!(allowed(&mut tab));
        assert!(request(&mut tab, ThreadId::new(), "archive", "").is_none());
        let side = ThreadId::new();
        let mut meta = metadata(side);
        meta["threadSource"] = json!(super::super::side::SOURCE);
        meta["attachedToThreadId"] = json!(thread);
        open(&mut tab, meta.clone());
        assert!(request(&mut tab, side, ".dotfile", "").is_some());
        meta["ephemeral"] = true.into();
        open(&mut tab, meta.clone());
        assert!(request(&mut tab, side, "archive", "").is_none());
        tab.temporary_owner = Some((side.to_string(), thread.to_string()));
        assert!(request(&mut tab, side, "archive", "").is_some());
        meta["canAcceptDirectInput"] = false.into();
        open(&mut tab, meta);
        assert!(request(&mut tab, side, "archive", "").is_none());
        open(&mut tab, metadata(thread));
        assert!(forward_daemon(
            r#"{"method":"account/updated","params":{}}"#,
            &mut tab
        ));
        assert!(!allowed(&mut tab));
    }

    #[test]
    fn only_the_daemon_can_authorize_a_saved_drain_queue_upload() {
        let thread = ThreadId::new();
        for (data, expected) in [
            (Value::Null, false),
            (
                json!({"reason":"serverShuttingDown","queueDuringDrain":false}),
                false,
            ),
            (
                json!({"reason":"serverShuttingDown","queueDuringDrain":true}),
                true,
            ),
        ] {
            let mut tab = BrowserTab {
                home: Some(std::env::current_dir().unwrap()),
                ..Default::default()
            };
            rpc(&mut tab, "thread/resume", json!({"threadId":thread})).unwrap();
            assert!(forward_daemon(
                &json!({"id":1,"error":{"code":-32600,"message":"Cannot resume","data":data}})
                    .to_string(),
                &mut tab
            ));
            rpc(&mut tab, "thread/read", json!({"threadId":thread})).unwrap();
            assert!(forward_daemon(
                &json!({"id":1,"result":{"thread":metadata(thread)}}).to_string(),
                &mut tab
            ));
            let upload = request(&mut tab, thread, "report.doc", "");
            assert_eq!(upload.is_some_and(|u| u.saved_queue.is_some()), expected);
            assert!(forward_daemon(
                r#"{"method":"account/updated","params":{}}"#,
                &mut tab
            ));
            assert!(request(&mut tab, thread, "report.doc", "").is_none());
        }
    }

    #[tokio::test]
    async fn opaque_files_round_trip_privately_and_retries_share_one_complete_file()
    -> anyhow::Result<()> {
        let temp = tempfile::tempdir()?;
        let home = temp.path().canonicalize()?;
        let mut tab = BrowserTab {
            home: Some(home.clone()),
            ..Default::default()
        };
        let thread = ThreadId::new();
        open(&mut tab, metadata(thread));
        let bytes = b"PK\x03\x04\0\xff\r\n";
        let encoded = STANDARD.encode(bytes);
        let mut saves = tokio::task::JoinSet::new();
        for _ in 0..4 {
            let upload = request(&mut tab, thread, "éditorial draft.docx", &encoded).unwrap();
            saves.spawn(async move { upload.save(Path::new("unused")).await });
        }
        let path = saves.join_next().await.unwrap()??;
        while let Some(result) = saves.join_next().await {
            assert_eq!(result??, path);
        }
        assert_eq!(path.file_name().unwrap(), "éditorial draft.docx");
        assert!(path.starts_with(home.join("attachments")));
        assert_eq!(std::fs::read(&path)?, bytes);
        assert_eq!(std::fs::read_dir(home.join("attachments"))?.count(), 1);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                std::fs::metadata(&path)?.permissions().mode() & 0o777,
                0o600
            );
            assert_eq!(
                std::fs::metadata(path.parent().unwrap())?
                    .permissions()
                    .mode()
                    & 0o777,
                0o700
            );
        }
        let empty = request(&mut tab, thread, "arbitrary.unknown", "")
            .unwrap()
            .save(Path::new("unused"))
            .await?;
        assert!(std::fs::read(empty)?.is_empty());
        std::fs::write(&path, b"changed!")?;
        assert!(
            request(&mut tab, thread, "éditorial draft.docx", &encoded)
                .unwrap()
                .save(Path::new("unused"))
                .await
                .is_err()
        );
        assert_eq!(std::fs::read(&path)?, b"changed!");
        assert!(
            request(&mut tab, thread, "opaque.bin", "bad#")
                .unwrap()
                .save(Path::new("unused"))
                .await
                .is_err()
        );
        for name in [
            "",
            ".",
            "..",
            "/folder/file",
            "a\\b.doc",
            "bad\nname",
            &"x".repeat(256),
        ] {
            assert!(request(&mut tab, thread, name, "").is_none());
        }
        let params = json!({"threadId":thread,"name":"ok","dataBase64":""});
        assert!(Upload::parse(Some(params.clone()), MAX_FRAME, &tab).is_ok());
        assert!(Upload::parse(Some(params), MAX_FRAME + 1, &tab).is_err());
        assert!(
            rpc(
                &mut tab,
                "web/promptAttachment/upload",
                json!({"threadId":thread,"name":"ok","dataBase64":"","path":"/elsewhere"})
            )
            .is_err()
        );
        Ok(())
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn upload_refuses_redirected_storage() -> anyhow::Result<()> {
        use std::os::unix::fs::symlink;
        let dir = tempfile::tempdir()?;
        let home = dir.path().canonicalize()?;
        let elsewhere = tempfile::tempdir()?;
        symlink(elsewhere.path(), home.join("attachments"))?;
        let thread = ThreadId::new();
        let mut tab = BrowserTab {
            home: Some(home),
            ..Default::default()
        };
        open(&mut tab, metadata(thread));
        assert!(
            request(&mut tab, thread, "sample.bin", "")
                .unwrap()
                .save(Path::new("unused"))
                .await
                .is_err()
        );
        assert_eq!(std::fs::read_dir(elsewhere.path())?.count(), 0);
        Ok(())
    }
}
