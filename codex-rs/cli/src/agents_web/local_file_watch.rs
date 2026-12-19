//! A preview owns its daemon connection. Closing it releases all of its native watches.

use super::super::DaemonEnvelope;
use super::super::DaemonMessage;
use super::super::DaemonRpc;
use super::super::WithParams;
use super::*;
use codex_app_server_protocol::FsChangedNotification;
use codex_app_server_protocol::FsWatchResponse;
use codex_app_server_protocol::RequestId;
use codex_utils_absolute_path::AbsolutePathBuf;
use futures::StreamExt;
use futures::TryStreamExt;
use futures::stream::BoxStream;
use futures::stream::{self};
use serde_json::Value;

pub(crate) enum Request {
    Watch { watch_id: String, path: PathBuf },
    Unwatch { watch_id: String },
}

impl Request {
    pub(crate) fn parse(method: &str, params: &Value) -> Option<Self> {
        let params = params.as_object()?;
        let id = params.get("watchId")?.as_str()?;
        if !(1..=128).contains(&id.len())
            || !id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
        {
            return None;
        }
        let watch_id = id.to_owned();
        match method {
            "web/filePreview/watch" if params.len() == 2 => Some(Self::Watch {
                watch_id,
                path: params
                    .get("path")?
                    .as_str()
                    .filter(|p| p.len() <= MAX_PATH_BYTES && !p.contains('\0'))?
                    .into(),
            }),
            "web/filePreview/unwatch" if params.len() == 1 => Some(Self::Unwatch { watch_id }),
            _ => None,
        }
    }
}

#[derive(PartialEq)]
struct Selection {
    entry: AbsolutePathBuf,
    target: AbsolutePathBuf,
    directory: bool,
}

impl Selection {
    async fn open(path: PathBuf, workers: Arc<Semaphore>) -> Result<Self, Failure> {
        let permit = workers.acquire_owned().await.map_err(|_| internal())?;
        tokio::task::spawn_blocking(move || {
            let _permit = permit;
            let opened = Target::open(path)?;
            let target = std::fs::canonicalize(&opened.path)?;
            if target != opened.path {
                // The link may have moved between opening it and resolving its watch path.
                Target::open(target.clone())?;
            }
            let entry = match opened.path.parent().zip(opened.path.file_name()) {
                Some((parent, name)) => std::fs::canonicalize(parent)?.join(name),
                None => target.clone(),
            };
            if entry.to_str().is_none() || target.to_str().is_none() {
                return Err(Failure(StatusCode::UNPROCESSABLE_ENTITY, UNAVAILABLE));
            }
            let selection = Self {
                entry: AbsolutePathBuf::from_absolute_path_checked(entry)?,
                target: AbsolutePathBuf::from_absolute_path_checked(target)?,
                directory: opened.metadata.is_dir(),
            };
            for root in selection.roots() {
                if !Target::open(root.to_owned())?.metadata.is_dir() {
                    return Err(unsupported().into());
                }
            }
            Ok(selection)
        })
        .await
        .map_err(|_| internal())?
    }

    fn roots(&self) -> Vec<&Path> {
        let mut roots = Vec::new();
        for path in [
            self.entry.as_path().parent(),
            self.target.as_path().parent(),
            self.directory.then_some(self.target.as_path()),
        ]
        .into_iter()
        .flatten()
        {
            if !roots.contains(&path) {
                roots.push(path);
            }
        }
        roots
    }

    fn affected(&self, changed: &FsChangedNotification) -> bool {
        self.roots().iter().enumerate().any(|(id, root)| {
            changed.watch_id == id.to_string()
                && changed.changed_paths.iter().any(|path| {
                    let path = path.as_path();
                    (path == *root || path.parent() == Some(*root))
                        && (path == self.entry.as_path()
                            || path == self.target.as_path()
                            || self.directory && path.parent() == Some(self.target.as_path()))
                })
        })
    }

    async fn register(
        &self,
        peer: &mut DaemonRpc,
        previous: Option<&Self>,
        replace_directory: bool,
    ) -> anyhow::Result<()> {
        let old = previous.map(Self::roots).unwrap_or_default();
        let new = self.roots();
        let keep = |id: usize, root: &Path| {
            old.get(id) == new.get(id) && !(replace_directory && root == self.target.as_path())
        };
        for (id, root) in old.iter().enumerate() {
            if !keep(id, root) {
                peer.call("fs/unwatch", json!({"watchId":id.to_string()}))
                    .await?;
            }
        }
        for (id, root) in new.iter().enumerate() {
            if keep(id, root) {
                continue;
            }
            let result = peer
                .call("fs/watch", json!({"watchId":id.to_string(),"path":root}))
                .await?;
            let result: FsWatchResponse = serde_json::from_value(result)?;
            anyhow::ensure!(result.path.as_path() == *root, "Unexpected watch path");
        }
        Ok(())
    }
}

struct Connection {
    peer: DaemonRpc,
    selection: Selection,
    path: PathBuf,
    workers: Arc<Semaphore>,
    readable: bool,
}

impl Connection {
    async fn open(
        socket: PathBuf,
        path: PathBuf,
        workers: Arc<Semaphore>,
    ) -> Result<Self, &'static str> {
        let selection = Selection::open(path.clone(), Arc::clone(&workers))
            .await
            .map_err(|e| e.1)?;
        let mut peer =
            DaemonRpc::new_with_human_approval(&socket, "codex_agents_web_file_preview", false)
                .await
                .map_err(|_| UNAVAILABLE)?;
        selection
            .register(&mut peer, None, false)
            .await
            .map_err(|_| UNAVAILABLE)?;
        let mut connection = Self {
            peer,
            selection,
            path,
            workers,
            readable: true,
        };
        // Changes may have arrived while the daemon acknowledged registration.
        connection.refresh(None).await.map_err(|_| UNAVAILABLE)?;
        Ok(connection)
    }

    async fn refresh(&mut self, mut event: Option<&FsChangedNotification>) -> anyhow::Result<bool> {
        loop {
            // Keep the parents registered while a file or link target is temporarily missing.
            let Ok(next) = Selection::open(self.path.clone(), Arc::clone(&self.workers)).await
            else {
                return Ok(std::mem::replace(&mut self.readable, false));
            };
            let entry_changed = event.take().is_some_and(|note| {
                note.changed_paths
                    .iter()
                    .any(|p| p == &next.entry || p == &next.target)
            });
            let directory_replaced = next.directory && (entry_changed || !self.readable);
            self.readable = true;
            if self.selection == next && !directory_replaced {
                return Ok(true);
            }
            next.register(&mut self.peer, Some(&self.selection), directory_replaced)
                .await?;
            self.selection = next;
        }
    }

    // The stream keeps the registration and all in-flight RPCs alive across relay select iterations.
    async fn next_change(mut self) -> Option<((), Option<Self>)> {
        while let Some(Ok(frame)) = self.peer.socket.next().await {
            let DaemonMessage::Text(text) = frame else {
                continue;
            };
            let Ok(envelope) = serde_json::from_str::<DaemonEnvelope>(&text) else {
                continue;
            };
            if envelope.method != Some("fs/changed") || envelope.id.is_some() {
                continue;
            }
            let Ok(note) = serde_json::from_str::<WithParams<FsChangedNotification>>(&text) else {
                continue;
            };
            if !self.selection.affected(&note.params) {
                continue;
            }
            match self.refresh(Some(&note.params)).await {
                Ok(true) => return Some(((), Some(self))),
                Ok(false) => continue,
                // Deliver the change that triggered the rebind even if the new watch fails.
                Err(_) => return Some(((), None)),
            }
        }
        None
    }
}

pub(crate) struct Subscription {
    pub(crate) watch_id: String,
    pending: Option<RequestId>,
    registered: bool,
    updates: BoxStream<'static, Result<(), &'static str>>,
}

impl Subscription {
    pub(crate) fn new(
        request_id: RequestId,
        watch_id: String,
        path: PathBuf,
        state: &WebState,
    ) -> Self {
        let setup = Connection::open(
            state.socket.clone(),
            path,
            Arc::clone(&state.downloads.workers),
        );
        let updates = stream::once(setup)
            .map_ok(|connection| {
                let changes = stream::unfold(Some(connection), |connection| async move {
                    connection?.next_change().await
                });
                stream::once(std::future::ready(Ok(()))).chain(changes.map(Ok))
            })
            .try_flatten()
            .boxed();
        Self {
            watch_id,
            pending: Some(request_id),
            registered: false,
            updates,
        }
    }

    pub(crate) fn cancel(self) -> Option<String> {
        self.pending
            .map(|id| error(id, "The file preview changed."))
    }

    pub(crate) async fn next(&mut self) -> Option<String> {
        if self.pending.is_none() && !self.registered {
            return None;
        }
        let update = self.updates.next().await;
        let method = match (self.pending.take(), update) {
            (Some(id), Some(Ok(()))) => {
                self.registered = true;
                return Some(json!({"id":id,"result":{}}).to_string());
            }
            (Some(id), Some(Err(reason))) => return Some(error(id, reason)),
            (Some(id), None) => return Some(error(id, UNAVAILABLE)),
            (None, Some(Ok(()))) => "web/filePreview/changed",
            (None, _) if std::mem::take(&mut self.registered) => "web/filePreview/watchEnded",
            (None, _) => return None,
        };
        Some(json!({"method":method,"params":{"watchId":self.watch_id}}).to_string())
    }
}

const UNAVAILABLE: &str = "Live updates are unavailable for this preview.";

fn error(id: RequestId, reason: &str) -> String {
    json!({"id":id,"error":{"code":-32000,"message":reason}}).to_string()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agents_web::BrowserRequest;
    use crate::agents_web::BrowserTab;
    use crate::agents_web::client_message;
    use crate::agents_web::forward_daemon;

    #[test]
    fn preview_watches_validate_requests_and_keep_native_fs_private() {
        let mut tab = BrowserTab::default();
        let mut parse = |method, params| {
            let msg = json!({"id":42,"method":method,"params":params}).to_string();
            client_message(&msg, &mut tab, "/")
        };
        let params = json!({"watchId":"tab_01-a","path":"/example/file"});
        assert!(matches!(
            parse("web/filePreview/watch", params.clone()),
            Ok(Some(BrowserRequest::FilePreview(_, Request::Watch { .. })))
        ));
        assert!(matches!(
            parse("web/filePreview/unwatch", json!({"watchId":"tab_01-a"})),
            Ok(Some(BrowserRequest::FilePreview(
                _,
                Request::Unwatch { .. }
            )))
        ));
        for (method, params) in [
            ("fs/watch", params.clone()),
            ("fs/unwatch", json!({"watchId":"0"})),
            ("fs/readFile", json!({"path":"/example/file"})),
            ("web/filePreview/unwatch", params),
            (
                "web/filePreview/watch",
                json!({"watchId":"bad/id","path":"/example"}),
            ),
            (
                "web/filePreview/watch",
                json!({"watchId":"x".repeat(129),"path":"/example"}),
            ),
            (
                "web/filePreview/watch",
                json!({"watchId":"ok","path":"/example","recursive":true}),
            ),
        ] {
            assert!(parse(method, params).is_err(), "{method}");
        }
        for method in [
            "fs/changed",
            "web/filePreview/changed",
            "web/filePreview/watchEnded",
        ] {
            assert!(!forward_daemon(
                &json!({"method":method,"params":{"watchId":"0","changedPaths":["/other"]}})
                    .to_string(),
                &mut tab
            ));
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn watches_the_link_entry_target_and_immediate_directory_children() -> anyhow::Result<()>
    {
        use std::os::unix::fs::symlink;
        let temp = tempfile::tempdir()?;
        let root = temp.path().canonicalize()?;
        let nested = root.join("nested");
        std::fs::create_dir(&nested)?;
        let entry = root.join("shown");
        let target = nested.join("file");
        std::fs::write(&target, "first")?;
        symlink(&target, &entry)?;
        let workers = Arc::new(Semaphore::new(1));
        let open = || Selection::open(entry.clone(), Arc::clone(&workers));
        let changed = |id: &str, path: &Path| FsChangedNotification {
            watch_id: id.to_owned(),
            changed_paths: vec![AbsolutePathBuf::from_absolute_path_checked(path).unwrap()],
        };
        let selection = open().await.unwrap();
        assert_eq!(selection.roots(), vec![root.as_path(), nested.as_path()]);
        assert!(selection.affected(&changed("1", &target)));
        assert!(selection.affected(&changed("0", &entry)));
        assert!(!selection.affected(&changed("0", &target)));
        assert!(!selection.affected(&changed("1", &nested.join("other"))));
        std::fs::remove_file(&entry)?;
        assert!(open().await.is_err());
        symlink(&nested, &entry)?;
        let directory = open().await.unwrap();
        assert!(directory.affected(&changed("1", &target)));
        assert!(!directory.affected(&changed("1", &nested.join("other/deeper"))));
        assert!(!directory.affected(&changed("unknown", &target)));
        Ok(())
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn rechecks_special_targets_and_handles_non_utf8_link_targets() -> anyhow::Result<()> {
        use std::ffi::OsStr;
        use std::os::unix::ffi::OsStrExt;
        use std::os::unix::fs::symlink;
        let home = tempfile::tempdir()?;
        let path = home.path().join("preview");
        let workers = Arc::new(Semaphore::new(1));
        let open = || Selection::open(path.clone(), Arc::clone(&workers));
        std::fs::write(&path, "first")?;
        assert!(open().await.is_ok());
        std::fs::remove_file(&path)?;
        symlink("/dev/null", &path)?;
        assert!(open().await.is_err());
        std::fs::remove_file(&path)?;
        let other = home.path().join(OsStr::from_bytes(b"bytes-\xff"));
        std::fs::write(&other, "other")?;
        symlink(&other, &path)?;
        assert!(Target::open(path.clone()).is_ok());
        assert!(open().await.is_err());
        Ok(())
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn private_daemon_watch_scrubs_events_and_closes_on_cancel_or_unsupported_rpc()
    -> anyhow::Result<()> {
        use anyhow::Context;
        use futures::SinkExt;
        use tokio::net::UnixListener;
        use tokio::net::UnixStream;
        use tokio_tungstenite::WebSocketStream;

        async fn request(
            socket: &mut WebSocketStream<UnixStream>,
            method: &str,
        ) -> anyhow::Result<Value> {
            let frame = socket.next().await.context("missing request")??;
            let body: Value = serde_json::from_str(&frame.into_text()?)?;
            assert_eq!(body["method"], method);
            Ok(body)
        }

        let home = tempfile::tempdir()?;
        let root = home.path().canonicalize()?;
        let file = root.join("selected");
        let nested = root.join("nested");
        let actual = nested.join("actual");
        std::fs::create_dir(&nested)?;
        std::fs::write(&actual, "new target")?;
        std::fs::write(&file, "initial")?;
        let uds = home.path().join("fixture.sock");
        let incoming = UnixListener::bind(&uds)?;
        let state = WebState::new(&uds, 12345, "local-test", &root, &root)?;
        let host = async {
            for case in ["cancel", "disconnect", "unsupported"] {
                let (socket, _) = incoming.accept().await?;
                let mut peer = tokio_tungstenite::accept_async(socket).await?;
                let init = request(&mut peer, "initialize").await?;
                assert_eq!(
                    init["params"]["capabilities"]["requiredHumanApproval"],
                    false
                );
                peer.send(DaemonMessage::text(
                    json!({"id":init["id"],"result":{}}).to_string(),
                ))
                .await?;
                request(&mut peer, "initialized").await?;
                let watch = request(&mut peer, "fs/watch").await?;
                assert_eq!(watch["params"]["path"], json!(root));
                let response = if case != "unsupported" {
                    if case == "cancel" {
                        std::fs::remove_file(&file)?;
                        std::os::unix::fs::symlink(&actual, &file)?;
                    }
                    json!({"id":watch["id"],"result":{"path":root}})
                } else {
                    json!({"id":watch["id"],"error":{"code":-32601,"message":"unsupported /private/sibling"}})
                };
                peer.send(DaemonMessage::text(response.to_string())).await?;
                if case != "unsupported" {
                    let link_target = request(&mut peer, "fs/watch").await?;
                    assert_eq!(link_target["params"]["path"], json!(nested));
                    peer.send(DaemonMessage::text(
                        json!({"id":link_target["id"],"result":{"path":nested}}).to_string(),
                    ))
                    .await?;
                    if case == "disconnect" {
                        peer.close(None).await?;
                        continue;
                    }
                    for changed in [nested.join("sibling"), actual.clone()] {
                        let event = json!({"method":"fs/changed","params":{"watchId":link_target["params"]["watchId"],"changedPaths":[changed]}});
                        peer.send(DaemonMessage::text(event.to_string())).await?;
                    }
                }
                assert!(matches!(
                    peer.next().await,
                    None | Some(Err(_)) | Some(Ok(DaemonMessage::Close(_)))
                ));
            }
            anyhow::Ok(())
        };
        let browser = async {
            for case in ["cancel", "disconnect", "unsupported"] {
                let mut watch =
                    Subscription::new(RequestId::Integer(41), "view".into(), file.clone(), &state);
                let response: Value =
                    serde_json::from_str(&watch.next().await.context("start reply")?)?;
                if case != "unsupported" {
                    assert_eq!(response, json!({"id":41,"result":{}}));
                    if case == "disconnect" {
                        let ended: Value = serde_json::from_str(
                            &watch.next().await.context("missing watchEnded")?,
                        )?;
                        assert_eq!(
                            ended,
                            json!({"method":"web/filePreview/watchEnded","params":{"watchId":"view"}})
                        );
                        assert!(watch.next().await.is_none());
                        continue;
                    }
                    let note: Value = serde_json::from_str(&watch.next().await.context("change")?)?;
                    assert_eq!(
                        note,
                        json!({"method":"web/filePreview/changed","params":{"watchId":"view"}})
                    );
                    assert!(watch.cancel().is_none());
                } else {
                    assert_eq!(
                        response,
                        json!({"id":41,"error":{"code":-32000,"message":UNAVAILABLE}})
                    );
                    assert!(watch.next().await.is_none());
                    assert!(
                        Target::open(file.clone())
                            .unwrap()
                            .preview(None, false, &http::HeaderMap::new())
                            .is_ok()
                    );
                }
            }
            anyhow::Ok(())
        };
        tokio::time::timeout(Duration::from_secs(10), async {
            tokio::try_join!(host, browser)
        })
        .await??;
        Ok(())
    }
}
