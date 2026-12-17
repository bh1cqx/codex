use super::DaemonError;
use super::DaemonRpc;
use super::catalog_membership::AccountLookup;
use anyhow::Context;
use anyhow::ensure;
use codex_app_server_protocol::JSONRPCRequest;
use codex_app_server_protocol::RequestId;
use codex_protocol::ThreadId;
use futures::future::BoxFuture;
use futures::future::join_all;
use serde::Serialize;
use serde_json::Value;
use serde_json::json;
use std::collections::BTreeMap;
use std::collections::HashSet;
use std::path::Path;
use std::path::PathBuf;
use std::time::Duration;
use tokio::time::Instant;
use tokio::time::timeout_at;

const PAGE_SIZE: usize = 25;
const READERS: usize = 3;

pub(super) fn valid_id(value: &Value) -> bool {
    value.as_str().is_some_and(|id| {
        !id.trim().is_empty() && id.len() <= 256 && !id.chars().any(char::is_control)
    })
}

pub(super) fn project_ids(params: Option<&Value>) -> Option<Vec<String>> {
    let params = params?.as_object()?;
    let values = params.get("projectIds")?.as_array()?;
    if params.len() != 1 || !(1..=PAGE_SIZE).contains(&values.len()) {
        return None;
    }
    let mut ids = Vec::with_capacity(values.len());
    for value in values {
        let id = value.as_str()?;
        if !valid_id(value) {
            return None;
        }
        if !ids.iter().any(|known| known == id) {
            ids.push(id.to_owned());
        }
    }
    Some(ids)
}

pub(super) struct Start {
    pub(super) request: JSONRPCRequest,
    pub(super) selection: u64,
    pub(super) allowed: BoxFuture<'static, (bool, Option<super::model_launch::Choice>)>,
}

impl Start {
    pub(super) fn new(
        request: JSONRPCRequest,
        socket: PathBuf,
        selection: u64,
        home: Option<PathBuf>,
        slots: std::sync::Arc<tokio::sync::Semaphore>,
    ) -> Self {
        let project = request
            .params
            .as_ref()
            .and_then(|p| p["projectId"].as_str())
            .expect("validated project ID")
            .to_owned();
        let cwd = request
            .params
            .as_ref()
            .and_then(|p| p["cwd"].as_str())
            .unwrap_or_default()
            .to_owned();
        let allowed = Box::pin(async move {
            let deadline = Instant::now() + Duration::from_secs(20);
            let ids = std::slice::from_ref(&project);
            let (names, choice) = tokio::join!(
                read_names(&socket, ids, deadline),
                super::model_launch::for_start(&socket, home.as_deref(), &cwd, &slots)
            );
            (names.names.contains_key(&project), choice)
        });
        Self {
            request,
            selection,
            allowed,
        }
    }
}

pub(super) struct Lookup {
    pub(super) id: RequestId,
    pub(super) result: BoxFuture<'static, Names>,
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Names {
    names: BTreeMap<String, String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    retry_project_ids: Vec<String>,
}

impl Lookup {
    pub(super) fn new(id: RequestId, socket: PathBuf, ids: Vec<String>) -> Self {
        let result = Box::pin(async move {
            let deadline = Instant::now() + Duration::from_secs(20);
            let batches = ids
                .chunks(ids.len().div_ceil(READERS))
                .map(|batch| read_names(&socket, batch, deadline));
            let mut result = Names::default();
            for part in join_all(batches).await {
                result.names.extend(part.names);
                result.retry_project_ids.extend(part.retry_project_ids);
            }
            result
        });
        Self { id, result }
    }
}

async fn read_names(socket: &Path, ids: &[String], deadline: Instant) -> Names {
    let mut names = Names::default();
    let Ok(Ok(mut peer)) = timeout_at(
        deadline,
        DaemonRpc::new_with_human_approval(socket, "codex_agents_web_projects", false),
    )
    .await
    else {
        names.retry_project_ids.extend_from_slice(ids);
        return names;
    };
    if peer.account_lookup == AccountLookup::Unavailable {
        return names;
    }
    for (i, id) in ids.iter().enumerate() {
        match timeout_at(deadline, project_name(&mut peer, id)).await {
            Ok(Ok(Some(name))) => {
                names.names.insert(id.clone(), name);
            }
            Ok(Ok(None)) => (),
            Ok(Err(e)) => {
                if !e
                    .downcast_ref::<DaemonError>()
                    .is_some_and(|err| matches!(err.code, -32601 | -32602))
                {
                    names.retry_project_ids.push(id.clone());
                }
            }
            Err(_) => {
                names.retry_project_ids.extend_from_slice(&ids[i..]);
                break;
            }
        }
    }
    names
}

async fn project_name(peer: &mut DaemonRpc, id: &str) -> anyhow::Result<Option<String>> {
    // The second source filter includes custom interactive sessions.
    for sources in [&["cli", "vscode", "exec", "appServer", "subAgent"][..], &[]] {
        let mut cursor = None;
        let mut cursors = HashSet::new();
        loop {
            let page = peer
                .call(
                    "thread/list",
                    json!({
                        "projectId":id, "currentAccountOnly":true, "archived":false,
                        "useStateDbOnly":true, "sourceKinds":sources, "modelProviders":[],
                        "cursor":cursor, "limit":if cursor.is_some() { PAGE_SIZE } else { 1 },
                    }),
                )
                .await?;
            let rows = page["data"].as_array().context("Invalid session list")?;
            if rows.iter().any(|row| {
                row["projectId"].as_str() == Some(id)
                    && row["ephemeral"] == false
                    && row["archived"] != true
                    && row["attachedToThreadId"].is_null()
                    && row["id"]
                        .as_str()
                        .is_some_and(|id| ThreadId::from_string(id).is_ok())
            }) {
                let reply = peer.call("project/read", json!({"projectId":id})).await?;
                let project = &reply["project"];
                ensure!(project["id"].as_str() == Some(id), "Unexpected project");
                let name = project["name"].as_str().context("Missing project name")?;
                return Ok((!name.trim().is_empty()).then(|| name.to_owned()));
            }
            let next = page.get("nextCursor").context("Invalid session list")?;
            if next.is_null() {
                break;
            }
            let next = next.as_str().context("Invalid session cursor")?.to_owned();
            ensure!(cursors.insert(next.clone()), "Repeated session cursor");
            cursor = Some(next);
        }
    }
    Ok(None)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agents_web::BrowserRequest;
    use crate::agents_web::BrowserTab;
    use crate::agents_web::client_message;

    #[test]
    fn project_names_accept_a_bounded_read_without_raw_project_access() {
        let mut tab = BrowserTab::default();
        let request = |method, params| json!({"id":1,"method":method,"params":params}).to_string();
        assert!(matches!(
            client_message(
                &request("web/catalog/projectNames", json!({"projectIds":["a","a","b"]})),
                &mut tab, "/fixture",
            ),
            Ok(Some(BrowserRequest::ProjectNames(_, ids))) if ids == ["a", "b"]
        ));
        for params in [
            json!({}),
            json!({"projectIds":[]}),
            json!({"projectIds":[null]}),
            json!({"projectIds":[""]}),
            json!({"projectIds":vec!["p"; 26]}),
            json!({"projectIds":["p"],"currentAccountOnly":false}),
        ] {
            assert!(
                client_message(
                    &request("web/catalog/projectNames", params),
                    &mut tab,
                    "/fixture"
                )
                .is_err()
            );
        }
        for method in [
            "project/list",
            "project/read",
            "project/update",
            "project/delete",
        ] {
            assert!(
                client_message(
                    &request(method, json!({"projectId":"a"})),
                    &mut tab,
                    "/fixture"
                )
                .is_err()
            );
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn project_names_follow_eligible_members_and_only_return_names() -> anyhow::Result<()> {
        use futures::SinkExt;
        use futures::StreamExt;
        use tokio_tungstenite::tungstenite::Message;

        let dir = tempfile::tempdir()?;
        let path = dir.path().join("projects.sock");
        let listener = tokio::net::UnixListener::bind(&path)?;
        let fake = tokio::spawn(async move {
            let mut peer = tokio_tungstenite::accept_async(listener.accept().await?.0).await?;
            let member = ThreadId::new();
            let mut reads = Vec::new();
            while let Some(Ok(Message::Text(text))) = peer.next().await {
                let req: Value = serde_json::from_str(&text)?;
                let params = &req["params"];
                let id = params["projectId"].as_str().unwrap_or_default();
                let row = |project| json!({"id":member,"projectId":project,"ephemeral":false});
                let result = match req["method"].as_str() {
                    Some("initialize") => {
                        assert_eq!(params["capabilities"]["requiredHumanApproval"], false);
                        json!({"result":{"userAgent":"codex/0.170.0"}})
                    }
                    Some("initialized") => continue,
                    Some("thread/list") => {
                        assert_eq!(params["currentAccountOnly"], true);
                        assert_eq!(params["useStateDbOnly"], true);
                        assert_eq!(params["archived"], false);
                        assert_eq!(params["modelProviders"], json!([]));
                        assert_eq!(params["includeAttachedThreads"], Value::Null);
                        let interactive = params["sourceKinds"] == json!([]);
                        match id {
                            "missing" => {
                                json!({"error":{"code":-32602,"message":"project not found"}})
                            }
                            "unsupported" => {
                                json!({"error":{"code":-32601,"message":"unsupported"}})
                            }
                            "foreign" => {
                                json!({"result":{"data":[row("other")],"nextCursor":null}})
                            }
                            "hidden" => {
                                json!({"result":{"data":[{"id":member,"projectId":id,"ephemeral":true},{"id":member,"projectId":id,"ephemeral":false,"archived":true},{"id":member,"projectId":id,"ephemeral":false,"attachedToThreadId":"parent"}],"nextCursor":null}})
                            }
                            "busy" => json!({"error":{"code":-32603,"message":"database busy"}}),
                            "custom" if !interactive => {
                                json!({"result":{"data":[],"nextCursor":null}})
                            }
                            "shared" if params["cursor"].is_null() => {
                                json!({"result":{"data":[{"id":member,"projectId":id,"ephemeral":true}],"nextCursor":"more"}})
                            }
                            "shared" => {
                                assert_eq!(params["cursor"], "more");
                                json!({"result":{"data":[row(id)],"nextCursor":null}})
                            }
                            "wrong" | "removed" | "custom" => {
                                json!({"result":{"data":[row(id)],"nextCursor":null}})
                            }
                            _ => anyhow::bail!("Unexpected project {id}"),
                        }
                    }
                    Some("project/read") => {
                        reads.push(id.to_owned());
                        if id == "removed" {
                            json!({"error":{"code":-32602,"message":"project removed"}})
                        } else {
                            json!({"result":{"project":{"id":if id == "wrong" { "other" } else { id },"name":format!("Name {id}"),"roots":[{"path":"/private"}],"metadata":{"private":"omitted"}}}})
                        }
                    }
                    _ => anyhow::bail!("Unexpected method"),
                };
                let mut response = result;
                response["id"] = req["id"].clone();
                peer.send(Message::text(response.to_string())).await?;
            }
            anyhow::Ok(reads)
        });
        let ids = [
            "missing",
            "foreign",
            "hidden",
            "busy",
            "wrong",
            "unsupported",
            "removed",
            "shared",
            "custom",
        ]
        .map(str::to_owned);
        let names = read_names(&path, &ids, Instant::now() + Duration::from_secs(5)).await;
        assert_eq!(
            serde_json::to_value(names)?,
            json!({
                "names":{"shared":"Name shared","custom":"Name custom"}, "retryProjectIds":["busy","wrong"]
            })
        );
        assert_eq!(fake.await??, ["wrong", "removed", "shared", "custom"]);
        Ok(())
    }
}
