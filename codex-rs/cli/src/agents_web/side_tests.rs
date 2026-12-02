use super::*;
use codex_protocol::protocol::SessionMeta;
use codex_protocol::protocol::SessionMetaLine;

#[test]
fn side_operations_require_the_confirmed_main_or_its_verified_child() -> anyhow::Result<()> {
    let parent = ThreadId::new();
    let child = ThreadId::new();
    let req = |tab: &mut BrowserTab, m: &str, p: Value| {
        client_message(
            &json!({"id":1,"method":m,"params":p}).to_string(),
            tab,
            "/work",
        )
    };
    let mut tab = BrowserTab {
        home: Some(PathBuf::from("/work/home")),
        ..Default::default()
    };
    let open = "web/sideConversation/open";
    let side = |id| json!({"threadId":id,"mode":"new"});
    assert!(req(&mut tab, open, side(parent)).is_err());
    req(&mut tab, "thread/resume", json!({"threadId":parent})).map_err(anyhow::Error::msg)?;
    forward_daemon(&json!({"id":1,"result":{"thread":{"id":parent,"cwd":"/work","canAcceptDirectInput":true}}}).to_string(),&mut tab);
    assert!(matches!(
        req(&mut tab, open, side(parent)),
        Ok(Some(BrowserRequest::Side(..)))
    ));
    for field in [
        "items",
        "cwd",
        "path",
        "developerInstructions",
        "permissions",
        "ephemeral",
        "attachToSource",
    ] {
        let mut malformed = side(parent);
        malformed[field] = json!("untrusted");
        assert!(req(&mut tab, open, malformed).is_err(), "{field}");
    }
    assert!(
        req(
            &mut tab,
            open,
            json!({"threadId":parent,"mode":"new","sideThreadId":child})
        )
        .is_err()
    );
    assert!(
        req(
            &mut tab,
            "thread/inject_items",
            json!({"threadId":parent,"items":[]})
        )
        .is_err()
    );
    req(&mut tab, "thread/resume", json!({"threadId":child})).map_err(anyhow::Error::msg)?;
    assert!(req(&mut tab, open, side(parent)).is_err());
    forward_daemon(&json!({"id":1,"result":{"thread":{"id":child,"cwd":"/work","attachedToThreadId":parent,"threadSource":SOURCE}}}).to_string(),&mut tab);
    assert!(req(&mut tab, open, side(parent)).is_ok());
    assert!(req(&mut tab, open, side(child)).is_err());
    assert!(req(&mut tab, open, side(ThreadId::new())).is_err());
    Ok(())
}

#[tokio::test]
async fn discovery_requires_the_childs_own_persisted_developer_policy_and_user_boundary()
-> anyhow::Result<()> {
    let home = tempfile::tempdir()?;
    let parent = ThreadId::new();
    let child = ThreadId::new();
    let sessions = home.path().join(codex_rollout::SESSIONS_SUBDIR);
    std::fs::create_dir(&sessions)?;
    let name = format!("rollout-2026-01-01T00-00-00-{child}.jsonl");
    let path = sessions.join(&name);
    let write = |parent_id, attached, states: Vec<ResponseItem>| -> anyhow::Result<()> {
        let meta = SessionMeta {
            id: child,
            forked_from_id: Some(parent_id),
            attached_thread: attached,
            thread_source: Some(codex_protocol::protocol::ThreadSource::Feature(
                SOURCE.into(),
            )),
            ..Default::default()
        };
        let items = std::iter::once(RolloutItem::SessionMeta(Box::new(SessionMetaLine {
            meta,
            git: None,
        })))
        .chain(
            states
                .into_iter()
                .map(|item| RolloutItem::ResponseItem(item.into())),
        );
        let mut file = std::fs::File::create(&path)?;
        for item in items {
            serde_json::to_writer(
                &mut file,
                &codex_rollout::RolloutLine {
                    timestamp: "2026-01-01T00:00:01Z".into(),
                    ordinal: None,
                    item,
                },
            )?;
            writeln!(file)?;
        }
        Ok(())
    };
    let items = || SideConversationPolicy::Attached.fork_items();
    write(parent, true, items())?;
    assert!(
        checkpoint(home.path(), &path, parent, child)
            .await?
            .is_some()
    );
    let outside = home.path().join(&name);
    std::fs::copy(&path, &outside)?;
    assert!(
        checkpoint(home.path(), &outside, parent, child)
            .await?
            .is_none()
    );
    write(parent, false, items())?;
    assert!(
        checkpoint(home.path(), &path, parent, child)
            .await?
            .is_none()
    );
    write(ThreadId::new(), true, items())?;
    assert!(
        checkpoint(home.path(), &path, parent, child)
            .await?
            .is_none()
    );
    let mut reversed = items();
    reversed.reverse();
    write(parent, true, reversed)?;
    assert!(
        checkpoint(home.path(), &path, parent, child)
            .await?
            .is_none()
    );
    Ok(())
}

#[cfg(unix)]
#[tokio::test]
async fn failed_durable_boundary_rolls_back_only_the_fork_created_by_this_request()
-> anyhow::Result<()> {
    let dir = tempfile::tempdir()?;
    let socket = dir.path().join("daemon.sock");
    let listener = tokio::net::UnixListener::bind(&socket)?;
    let parent = ThreadId::new();
    let child = ThreadId::new();
    let daemon = tokio::spawn(async move {
        let (client, _) = listener.accept().await?;
        let mut ws = tokio_tungstenite::accept_async(client).await?;
        let mut calls = Vec::new();
        while let Some(frame) = ws.next().await {
            let q: Value = serde_json::from_str(&frame?.into_text()?)?;
            let method = q["method"].as_str().context("missing method")?;
            if method == "initialized" {
                continue;
            }
            calls.push(method.to_owned());
            let params = &q["params"];
            let result = match method {
                "initialize" => json!({}),
                "thread/read" => {
                    json!({"thread":{"id":parent,"historyMode":"paginated","ephemeral":false,"canAcceptDirectInput":true,"cwd":"/test","model":"test-model","modelProvider":"test-provider"}})
                }
                "experimentalFeature/list" => {
                    json!({"data":[{"name":"tui_workspace","enabled":true}]})
                }
                "thread/list" if params.get("parentThreadId").is_some() => {
                    ws.send(DaemonMessage::text(
                        json!({"id":q["id"],"error":{"code":-32600,"message":INVALID_RELATION}})
                            .to_string(),
                    ))
                    .await?;
                    continue;
                }
                "thread/list" => json!({"data":[]}),
                "config/read" => {
                    json!({"config":{"developer_instructions":"Existing fixture policy"}})
                }
                "thread/fork" => {
                    assert_eq!(params["threadId"], parent.to_string());
                    assert_eq!(params["runtimeWorkspaceRoots"], json!(["/fixture/root"]));
                    assert_eq!(params["serviceTier"], "priority");
                    assert_eq!(params["attachToSource"], true);
                    assert_eq!(params["threadSource"], SOURCE);
                    assert_eq!(params["ephemeral"], false);
                    assert_eq!(
                        params["developerInstructions"],
                        SideConversationPolicy::Attached
                            .instructions(Some("Existing fixture policy"))
                    );
                    for key in [
                        "approvalPolicy",
                        "approvalsReviewer",
                        "permissions",
                        "sandbox",
                        "baseInstructions",
                        "path",
                    ] {
                        assert!(params.get(key).is_none());
                    }
                    json!({"thread":{"id":child,"attachedToThreadId":parent,"forkedFromId":parent,"threadSource":SOURCE,"ephemeral":false}})
                }
                "thread/inject_items" => {
                    assert_eq!(params["threadId"], child.to_string());
                    assert_eq!(
                        params["items"],
                        serde_json::to_value(SideConversationPolicy::Attached.fork_items())?
                    );
                    ws.send(DaemonMessage::text(json!({"id":q["id"],"error":{"code":-32603,"message":"synthetic injection failure"}}).to_string())).await?;
                    continue;
                }
                "thread/delete" => {
                    assert_eq!(params["threadId"], child.to_string());
                    json!({})
                }
                unexpected => anyhow::bail!("unnecessary RPC {unexpected}"),
            };
            ws.send(DaemonMessage::text(
                json!({"id":q["id"],"result":result}).to_string(),
            ))
            .await?;
            if method == "thread/delete" {
                break;
            }
        }
        anyhow::Ok(calls)
    });
    let state = Arc::new(WebState::new(
        &socket,
        8765,
        "fixture",
        dir.path(),
        dir.path(),
    )?);
    let op = Request::Open(Open {
        thread_id: parent,
        mode: Mode::New,
        side_thread_id: None,
    });
    let Err(error) = run(
        state,
        dir.path().to_path_buf(),
        op,
        None,
        Some(ParentSettings {
            runtime_workspace_roots: Some(vec!["/fixture/root".into()]),
            service_tier: Some("priority".into()),
        }),
    )
    .await
    else {
        anyhow::bail!("uninitialized child returned")
    };
    assert!(format!("{error:#}").contains("synthetic injection failure"));
    let calls = daemon.await??;
    assert_eq!(
        &calls[calls.len() - 3..],
        ["thread/fork", "thread/inject_items", "thread/delete"]
    );
    Ok(())
}
