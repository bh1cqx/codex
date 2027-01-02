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
    let archive = "web/sideConversation/archive";
    let target = |main, id| json!({"threadId": main, "sideThreadId": id});
    assert!(req(&mut tab, archive, target(parent, child)).is_err());
    assert!(req(&mut tab, open, side(parent)).is_err());
    req(&mut tab, "thread/resume", json!({"threadId":parent})).map_err(anyhow::Error::msg)?;
    forward_daemon(&json!({"id":1,"result":{"thread":{"id":parent,"cwd":"/work","canAcceptDirectInput":true}}}).to_string(),&mut tab);
    let resume = "web/sideConversation/resume";
    assert!(req(&mut tab, resume, target(parent, child)).is_err());
    tab.requested_side_resume = true;
    let Some(BrowserRequest::Side(_, Request::Open(_), _, Some(saved))) = req(
        &mut tab,
        resume,
        json!({"threadId":parent,"sideThreadId":child,"projectItems":true}),
    )
    .expect("authorized saved side") else {
        panic!("missing side resume");
    };
    let request = saved.request(RequestId::Integer(1));
    assert_eq!(request.method, "thread/resume");
    assert_eq!(
        request.params,
        Some(json!({"threadId":child,"excludeTurns":true,
        "initialTurnsPage":{"limit":1,"itemsView":"full","sortDirection":"desc","webToolOutput":true,"webSavedImages":true}}))
    );
    assert!(req(&mut tab, resume, target(child, parent)).is_err());
    assert!(req(&mut tab, resume, target(parent, parent)).is_err());
    assert!(
        req(
            &mut tab,
            resume,
            json!({"threadId":parent,"sideThreadId":child,"cwd":"/elsewhere"})
        )
        .is_err()
    );
    assert!(matches!(
        req(&mut tab, open, side(parent)),
        Ok(Some(BrowserRequest::Side(..)))
    ));
    assert!(matches!(
        req(&mut tab, archive, target(parent, child)),
        Ok(Some(BrowserRequest::Side(..)))
    ));
    for malformed in [
        target(parent, parent),
        target(child, parent),
        json!({"threadId":parent}),
        json!({"threadId":parent,"sideThreadId":child,"archived":true}),
        json!({"threadId":parent,"sideThreadId":"bad"}),
    ] {
        assert!(req(&mut tab, archive, malformed).is_err());
    }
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
    assert!(req(&mut tab, archive, target(parent, ThreadId::new())).is_ok());
    assert!(req(&mut tab, archive, target(child, ThreadId::new())).is_err());
    req(&mut tab, "thread/resume", json!({"threadId":parent})).map_err(anyhow::Error::msg)?;
    assert!(req(&mut tab, archive, target(parent, child)).is_err());
    assert!(req(&mut tab, open, side(ThreadId::new())).is_err());
    Ok(())
}

#[test]
fn saved_history_can_request_a_scoped_side_roster_without_a_writer() -> anyhow::Result<()> {
    let parent = ThreadId::new();
    let mut tab = BrowserTab {
        home: Some("/test".into()),
        ..Default::default()
    };
    let send = |tab: &mut BrowserTab, method: &str, params: Value| {
        client_message(
            &json!({"id":3,"method":method,"params":params}).to_string(),
            tab,
            "/test",
        )
    };
    send(&mut tab, "thread/resume", json!({"threadId":parent})).map_err(anyhow::Error::msg)?;
    forward_daemon(
        r#"{"id":3,"error":{"code":-32600,"message":"Server is draining; retry after reconnecting"}}"#,
        &mut tab,
    );
    send(
        &mut tab,
        "thread/read",
        json!({"threadId":parent,"includeTurns":false}),
    )
    .map_err(anyhow::Error::msg)?;
    forward_daemon(
        &json!({"id":3,"result":{"thread":{"id":parent,"cwd":"/test","ephemeral":false}}})
            .to_string(),
        &mut tab,
    );
    assert!(
        matches!(send(&mut tab, "web/sideConversation/list", json!({"threadId":parent})),
        Ok(Some(BrowserRequest::Side(_, Request::Read(Read::List, seen), _, None))) if seen == parent)
    );
    assert!(
        send(
            &mut tab,
            "web/sideConversation/open",
            json!({"threadId":parent,"mode":"new"})
        )
        .is_err()
    );
    forward_daemon(r#"{"method":"account/updated","params":{}}"#, &mut tab);
    assert!(
        send(
            &mut tab,
            "web/sideConversation/list",
            json!({"threadId":parent})
        )
        .is_err()
    );
    Ok(())
}

#[test]
fn side_reads_require_a_current_account_attachment_but_allow_read_only_parents()
-> anyhow::Result<()> {
    let parent = ThreadId::new();
    let child = ThreadId::new();
    let mut tab = BrowserTab {
        home: Some("/test".into()),
        ..Default::default()
    };
    let request = |tab: &mut BrowserTab, method: &str, params: Value| {
        client_message(
            &json!({"id":2,"method":method,"params":params}).to_string(),
            tab,
            "/test",
        )
    };
    let list = "web/sideConversation/list";
    let availability = "web/sideConversation/availability";
    let root = json!({"threadId":parent});
    let attach = json!({"id":2,"result":{"thread":{"id":parent,"cwd":"/test","canAcceptDirectInput":false}}}).to_string();
    request(&mut tab, "thread/resume", root.clone()).map_err(anyhow::Error::msg)?;
    assert!(request(&mut tab, availability, root.clone()).is_err());
    forward_daemon(&attach, &mut tab);
    assert!(request(&mut tab, list, root.clone()).is_ok());
    assert!(
        matches!(request(&mut tab, availability, root.clone()), Ok(Some(BrowserRequest::Side(_, Request::Read(Read::Availability, owner), _, None))) if owner == parent)
    );
    for params in [
        json!({"threadId":child}),
        json!({"threadId":parent,"sideThreadId":child}),
        json!({"threadId":"bad"}),
    ] {
        assert!(request(&mut tab, availability, params).is_err());
    }
    forward_daemon(
        r#"{"method":"account/updated","params":{"reason":"workspaceRoutingReady"}}"#,
        &mut tab,
    );
    assert!(request(&mut tab, availability, root.clone()).is_ok());
    request(&mut tab, "thread/resume", root.clone()).map_err(anyhow::Error::msg)?;
    forward_daemon(r#"{"method":"account/updated","params":{}}"#, &mut tab);
    forward_daemon(&attach, &mut tab);
    for method in [list, availability] {
        assert!(request(&mut tab, method, root.clone()).is_err());
    }
    request(&mut tab, "thread/resume", json!({"threadId":child})).map_err(anyhow::Error::msg)?;
    forward_daemon(&json!({"id":2,"result":{"thread":{"id":child,"cwd":"/test","attachedToThreadId":parent,"threadSource":SOURCE}}}).to_string(), &mut tab);
    assert!(request(&mut tab, availability, root).is_ok());
    assert!(request(&mut tab, availability, json!({"threadId":child})).is_err());
    Ok(())
}

#[test]
fn catalog_side_links_accept_only_canonical_distinct_ids_on_indexed_daemons() {
    let parent = ThreadId::new();
    let child = ThreadId::new();
    let mut tab = BrowserTab {
        home: Some(PathBuf::from("/studio")),
        ..Default::default()
    };
    let req = |tab: &mut BrowserTab, params: Value| {
        client_message(
            &json!({"id":5,"method":"web/catalog/linkedSide","params":params}).to_string(),
            tab,
            "/studio",
        )
    };
    let good = json!({"threadId":parent,"sideThreadId":child});
    assert!(req(&mut tab, good.clone()).is_err());
    tab.account_lookup = catalog_membership::AccountLookup::Indexed;
    assert!(
        matches!(req(&mut tab,good),Ok(Some(BrowserRequest::LinkedSide(_,main,side,_,false,false))) if main==parent && side==child)
    );
    let open = json!({"threadId":parent,"sideThreadId":child,"forOpen":true});
    assert!(req(&mut tab, open.clone()).is_err());
    tab.requested_side_link_open = true;
    assert!(
        matches!(req(&mut tab, open), Ok(Some(BrowserRequest::LinkedSide(_, main, side, _, true, false))) if main == parent && side == child)
    );
    let preview = json!({"threadId":parent,"sideThreadId":child,"forOpen":true,"preview":true});
    assert!(req(&mut tab, preview.clone()).is_err());
    tab.requested_side_opening_reply = true;
    assert!(req(&mut tab, preview.clone()).is_err());
    tab.matching_daemon_build = true;
    assert!(
        matches!(req(&mut tab, preview), Ok(Some(BrowserRequest::LinkedSide(_, main, side, _, true, true))) if main == parent && side == child)
    );
    for bad in [
        json!({"threadId":parent,"sideThreadId":child,"preview":true}),
        json!({"threadId":parent,"sideThreadId":child,"forOpen":true,"preview":"true"}),
        json!({"threadId":parent,"sideThreadId":child,"forOpen":"true"}),
        json!({"threadId":parent,"sideThreadId":parent}),
        json!({"threadId":parent,"sideThreadId":"bad"}),
        json!({"threadId":parent,"sideThreadId":child,"path":"/studio/notes"}),
        json!({"threadId":"ABCDEF00-0000-4000-8000-000000000001","sideThreadId":child}),
    ] {
        assert!(req(&mut tab, bad).is_err());
    }
}

#[cfg(unix)]
#[tokio::test]
async fn linked_side_reads_a_saved_boundary_only_after_confirming_the_parent() -> anyhow::Result<()>
{
    let root = tempfile::tempdir()?;
    let sessions = root.path().join(codex_rollout::SESSIONS_SUBDIR);
    std::fs::create_dir(&sessions)?;
    let parent = ThreadId::new();
    let child = ThreadId::new();
    let path = sessions.join(format!("rollout-2026-01-01T00-00-00-{child}.jsonl"));
    write_side_rollout(
        &path,
        child,
        parent,
        true,
        SideConversationPolicy::Attached.fork_items(),
    )?;
    let socket = root.path().join("lookup.sock");
    let listener = tokio::net::UnixListener::bind(&socket)?;
    let daemon = tokio::spawn(async move {
        let ours = BuildInfo::get().git_commit();
        for (index, (visible, for_open, enabled, loaded, stamp)) in [
            (false, false, true, true, None),
            (true, false, true, true, None),
            (true, true, true, true, None),
            (true, true, false, true, None),
            (true, true, true, false, None),
            (true, true, false, false, None),
            (false, true, true, false, None),
            (true, true, true, false, ours.as_deref()),
            (true, true, false, false, ours.as_deref()),
            (true, true, true, true, ours.as_deref()),
            (true, true, false, true, ours.as_deref()),
            (true, true, true, false, ours.as_deref()),
            (true, true, true, false, ours.as_deref()),
            (true, true, true, false, ours.as_deref()),
            (true, true, true, false, ours.as_deref()),
        ]
        .into_iter()
        .enumerate()
        {
            let saved_parent = stamp.is_some() && !loaded;
            let (stream, _) = listener.accept().await?;
            let mut peer = tokio_tungstenite::accept_async(stream).await?;
            let mut child_reads = 0;
            let mut metadata_reads = 0;
            let mut full_reads = 0;
            let mut checked_preview = false;
            while let Some(frame) = peer.next().await {
                let Ok(frame) = frame else { break };
                if frame.is_close() {
                    break;
                }
                let q: Value = serde_json::from_str(&frame.into_text()?)?;
                let params = &q["params"];
                let response = match q["method"].as_str() {
                    Some("initialize") => json!({"userAgent":"codex/0.174.0","buildCommit":stamp}),
                    Some("initialized") => continue,
                    Some("thread/latestReply") => {
                        assert!(stamp.is_some() && index >= 11 && index != 14);
                        assert_eq!(params, &json!({"threadId":child}));
                        json!({"message": if index == 13 { None } else { Some("Saved child reply") }})
                    }
                    Some("thread/list/sideChatIds") => {
                        assert!(stamp.is_some() && matches!(index, 11 | 12));
                        assert_eq!(params["attachedToThreadId"], json!(parent));
                        assert_eq!(params["includedThreadIds"], json!([child]));
                        assert_eq!(params["currentAccountOnly"], true);
                        checked_preview = true;
                        json!({"ids":if index==11 { vec![child] } else { vec![] }})
                    }
                    Some("thread/read") if for_open && !saved_parent => {
                        full_reads += 1;
                        assert_eq!(params, &json!({"threadId":parent,"includeTurns":false}));
                        json!({"thread":{"id":parent,"ephemeral":false,"historyMode":"paginated"}})
                    }
                    Some("thread/readMetadata") if for_open && loaded && stamp.is_some() => {
                        metadata_reads += 1;
                        assert_eq!(params, &json!({"threadId":parent}));
                        json!({"thread":{"id":parent,"ephemeral":false,"historyMode":"paginated","name":enabled.then_some("Notebook")}})
                    }
                    Some("experimentalFeature/list") if for_open && !loaded && !saved_parent => {
                        peer.send(DaemonMessage::text(
                            json!({"id":q["id"],"error":{
                                "code":-32600,"message":format!("thread not found: {parent}")
                            }})
                            .to_string(),
                        ))
                        .await?;
                        continue;
                    }
                    Some("experimentalFeature/list") if for_open && loaded => {
                        json!({"data":[{"name":"tui_workspace","enabled":enabled}]})
                    }
                    Some("thread/savedMembership") if for_open && !loaded => {
                        assert_eq!(
                            params,
                            &json!({"threadId":parent,"includeSideWorkspace":true})
                        );
                        json!({"visible":visible,"sideWorkspaceEnabled":enabled})
                    }
                    Some("thread/list") if params.get("parentThreadId").is_some() => {
                        assert!(enabled && for_open && !saved_parent);
                        peer.send(DaemonMessage::text(json!({"id":q["id"],"error":{"code":-32600,"message":INVALID_RELATION}}).to_string())).await?;
                        continue;
                    }
                    Some(
                        method @ ("thread/list" | "thread/list/metadata" | "thread/list/table"),
                    ) => {
                        assert_eq!(params["currentAccountOnly"], true);
                        assert_eq!(params["archived"], false);
                        assert_eq!(params["useStateDbOnly"], true);
                        assert_eq!(params["limit"], 1);
                        let rows = if params["attachedToThreadId"].is_null() {
                            assert_eq!(method == "thread/list/table", for_open && stamp.is_some());
                            assert_eq!(params["includedThreadIds"], json!([parent]));
                            if visible {
                                json!([{ "id":parent,"ephemeral":false,"name":"Notebook","attachedToThreadId":null,"status":{"type":if loaded {"idle"} else {"notLoaded"}},"historyMode":"paginated" }])
                            } else {
                                json!([])
                            }
                        } else {
                            assert!(visible);
                            assert_eq!(method == "thread/list/metadata", stamp.is_some());
                            assert_eq!(params["attachedToThreadId"], parent.to_string());
                            assert_eq!(params["includedThreadIds"], json!([child]));
                            child_reads += 1;
                            json!([{ "id":child,"ephemeral":false,"attachedToThreadId":parent,"name":"Paint","path":path,
                                "historyMode": if index == 14 {"legacy"} else {"paginated"} }])
                        };
                        json!({"data":rows,"nextCursor":null})
                    }
                    method => anyhow::bail!("unexpected lookup request: {method:?}"),
                };
                peer.send(DaemonMessage::text(
                    json!({"id":q["id"],"result":response}).to_string(),
                ))
                .await?;
            }
            assert_eq!(checked_preview, stamp.is_some() && matches!(index, 11 | 12));
            assert_eq!(child_reads, usize::from(visible && (!for_open || enabled)));
            assert_eq!(
                metadata_reads,
                usize::from(visible && for_open && loaded && stamp.is_some())
            );
            assert_eq!(
                full_reads,
                usize::from(visible && for_open && !saved_parent && (stamp.is_none() || !enabled))
            );
        }
        anyhow::Ok(())
    });
    assert_eq!(
        linked_side(&socket, root.path(), parent, child, false, false).await?,
        Value::Null
    );
    assert_eq!(
        linked_side(&socket, root.path(), parent, child, false, false).await?,
        json!({"id":child,"attachedToThreadId":parent,"name":"Paint"})
    );
    assert_eq!(
        linked_side(&socket, root.path(), parent, child, true, false).await?,
        json!({"id":child,"attachedToThreadId":parent,"name":null,"parentThread":{"id":parent,"ephemeral":false,"historyMode":"paginated"}})
    );
    assert_eq!(
        linked_side(&socket, root.path(), parent, child, true, false).await?,
        Value::Null
    );
    for allowed in [true, false, false, true, false, true, false] {
        let result = linked_side(&socket, root.path(), parent, child, true, false).await?;
        assert_eq!(result["id"] == child.to_string(), allowed);
    }
    for index in 11..=14 {
        let result = linked_side(&socket, root.path(), parent, child, true, true).await?;
        let matching = BuildInfo::get().git_commit().is_some();
        assert_eq!(result.is_null(), matching && index == 12);
        assert_eq!(
            result["message"].as_str(),
            (matching && index == 11).then_some("Saved child reply")
        );
    }
    daemon.await??;
    Ok(())
}

#[cfg(unix)]
#[tokio::test]
async fn side_recent_link_from_read_only_parent_opens_only_its_verified_child() -> anyhow::Result<()>
{
    BuildInfo::initialize("0123456789abcdef0123456789abcdef01234567");
    let home = tempfile::tempdir()?;
    let sessions = home.path().join(codex_rollout::SESSIONS_SUBDIR);
    std::fs::create_dir(&sessions)?;
    let [parent, other, child, foreign, sibling, local] = std::array::from_fn(|_| ThreadId::new());
    let mut rows = Vec::new();
    for (owner, id) in [(parent, sibling), (parent, child), (other, foreign)] {
        let path = sessions.join(format!("rollout-2026-01-01T00-00-00-{id}.jsonl"));
        write_side_rollout(
            &path,
            id,
            owner,
            true,
            SideConversationPolicy::Attached.fork_items(),
        )?;
        rows.push(json!({"id":id,"attachedToThreadId":owner,"ephemeral":false,"path":path}));
    }
    let socket = home.path().join("read-only.sock");
    let listener = tokio::net::UnixListener::bind(&socket)?;
    let state = Arc::new(WebState::new(
        &socket,
        8765,
        "fixture",
        home.path(),
        home.path(),
    )?);
    let fake = tokio::spawn(async move {
        let ours = BuildInfo::get().git_commit();
        for (indexed, commit) in [
            (false, None),
            (true, None),
            (true, Some("1111111111111111111111111111111111111111")),
            (true, ours.as_deref()),
        ] {
            for target in [Some(child), Some(foreign), Some(local), None] {
                let mut peer = tokio_tungstenite::accept_async(listener.accept().await?.0).await?;
                let mut pages = 0;
                let mut probes = 0;
                let same_build = commit.is_some() && commit == ours.as_deref();
                while let Some(Ok(DaemonMessage::Text(frame))) = peer.next().await {
                    let req: Value = serde_json::from_str(&frame)?;
                    let params = &req["params"];
                    let result = match req["method"].as_str() {
                        Some("initialize") => {
                            json!({"userAgent":if indexed {"codex/0.180.0"} else {"codex/0.170.0"}, "buildCommit": commit})
                        }
                        Some("initialized") => continue,
                        Some(method @ ("thread/read" | "thread/readMetadata")) => {
                            assert_eq!(method == "thread/readMetadata", same_build);
                            assert_eq!(params["threadId"], parent.to_string());
                            assert_eq!(
                                params.get("includeTurns").and_then(Value::as_bool),
                                (!same_build).then_some(false)
                            );
                            json!({"thread":{"id":parent,"ephemeral":false,"historyMode":"paginated","canAcceptDirectInput":false}})
                        }
                        Some("experimentalFeature/list") => {
                            assert_ne!(target, Some(local));
                            json!({"data":[{"name":"tui_workspace","enabled":true}]})
                        }
                        Some("thread/list") if params.get("parentThreadId").is_some() => {
                            probes += 1;
                            peer.send(DaemonMessage::text(json!({"id":req["id"],"error":{"code":-32600,"message":INVALID_RELATION}}).to_string())).await?;
                            continue;
                        }
                        Some(method @ ("thread/list" | "thread/list/metadata")) => {
                            assert_eq!(method == "thread/list/metadata", same_build);
                            assert_eq!(params["currentAccountOnly"], true);
                            assert_eq!(params["attachedToThreadId"], parent.to_string());
                            assert_eq!(params["includedThreadIds"].is_array(), indexed);
                            pages += 1;
                            if indexed {
                                assert_eq!(params["includedThreadIds"], json!([target]));
                                let found = rows
                                    .iter()
                                    .filter(|r| r["id"] == json!(target))
                                    .collect::<Vec<_>>();
                                json!({"data":found,"nextCursor":null})
                            } else {
                                match params["cursor"].as_str() {
                                    None => json!({"data":[rows[0]],"nextCursor":"second"}),
                                    Some("second") => json!({"data":[rows[1]],"nextCursor":"last"}),
                                    Some("last") => json!({"data":[rows[2]],"nextCursor":null}),
                                    unexpected => anyhow::bail!("unexpected cursor {unexpected:?}"),
                                }
                            }
                        }
                        method => anyhow::bail!("unexpected RPC for a read-only parent {method:?}"),
                    };
                    peer.send(DaemonMessage::text(
                        json!({"id":req["id"],"result":result}).to_string(),
                    ))
                    .await?;
                }
                let expected = match target {
                    None => 0,
                    Some(id) if id == local => 0,
                    Some(_) if indexed => 1,
                    Some(id) if id == child => 2,
                    Some(_) => 3,
                };
                assert_eq!(pages, expected);
                assert_eq!(probes, usize::from(!same_build && target != Some(local)));
            }
        }
        anyhow::Ok(())
    });
    for _ in 0..4 {
        for (mode, target) in [
            (Mode::Reuse, Some(child)),
            (Mode::Reuse, Some(foreign)),
            (Mode::Reuse, Some(local)),
            (Mode::New, None),
        ] {
            let request = Request::Open(Open {
                thread_id: parent,
                mode,
                side_thread_id: target,
            });
            let result = run(
                Arc::clone(&state),
                home.path().to_owned(),
                request,
                (target == Some(local)).then(|| Chat {
                    id: local,
                    name: None,
                    preview: String::new(),
                }),
                None,
            )
            .await;
            if target == Some(child) {
                assert!(matches!(result?, ResultView::Reply(data) if data == opened(child, false)));
            } else if target == Some(local) {
                assert!(matches!(result?, ResultView::Reply(data) if data == opened(local, true)));
            } else {
                let error = result.err().context("expected the open to be rejected")?;
                let expected = if target.is_some() {
                    "This side conversation is no longer available."
                } else {
                    "This session cannot start a side conversation."
                };
                assert_eq!(error.to_string(), expected);
            }
        }
    }
    fake.await??;
    Ok(())
}

#[cfg(unix)]
#[tokio::test]
async fn side_reads_skip_mutation_locks_and_availability_stops_at_the_first_committed_side()
-> anyhow::Result<()> {
    let root = tempfile::tempdir()?;
    let parent = ThreadId::new();
    let child = ThreadId::new();
    let incomplete = ThreadId::new();
    let sessions = root.path().join(codex_rollout::SESSIONS_SUBDIR);
    std::fs::create_dir(&sessions)?;
    let path = |id| sessions.join(format!("rollout-2026-01-01T00-00-00-{id}.jsonl"));
    let valid = path(child);
    let pending = path(incomplete);
    write_side_rollout(
        &valid,
        child,
        parent,
        true,
        SideConversationPolicy::Attached.fork_items(),
    )?;
    write_side_rollout(&pending, incomplete, parent, true, vec![])?;
    let index = root.path().join("session_index.jsonl");
    let socket = root.path().join("availability.sock");
    let listener = tokio::net::UnixListener::bind(&socket)?;
    let daemon = tokio::spawn(async move {
        for (has_saved, has_temporary, roster, reuse) in [
            (false, false, false, false),
            (true, false, false, false),
            (true, true, false, false),
            (false, false, true, false),
            (true, false, true, false),
            (true, false, false, true),
        ] {
            let (stream, _) = listener.accept().await?;
            let mut ws = tokio_tungstenite::accept_async(stream).await?;
            let mut pages = 0;
            while let Some(frame) = ws.next().await {
                let Ok(frame) = frame else { break };
                if frame.is_close() {
                    break;
                }
                let q: Value = serde_json::from_str(&frame.into_text()?)?;
                let params = &q["params"];
                let result = match q["method"].as_str() {
                    Some("initialize") => {
                        assert_eq!(params["capabilities"]["requiredHumanApproval"], reuse);
                        json!({})
                    }
                    Some("initialized") => continue,
                    Some("thread/read") => {
                        assert_eq!(params, &json!({"threadId":parent,"includeTurns":false}));
                        json!({"thread":{"id":parent,"historyMode":"paginated","ephemeral":false,"canAcceptDirectInput":reuse}})
                    }
                    Some("experimentalFeature/list") if !has_temporary => {
                        json!({"data":[{"name":"tui_workspace","enabled":true}]})
                    }
                    Some("thread/list")
                        if !has_temporary && params.get("parentThreadId").is_some() =>
                    {
                        ws.send(DaemonMessage::text(json!({"id":q["id"],"error":{"code":-32600,"message":INVALID_RELATION}}).to_string())).await?;
                        continue;
                    }
                    Some("thread/list") if !has_temporary => {
                        assert_eq!(params["attachedToThreadId"], parent.to_string());
                        assert_eq!(params["currentAccountOnly"], true);
                        assert_eq!(params["archived"], false);
                        assert_eq!(params["useStateDbOnly"], true);
                        assert_eq!(params["sortDirection"], if reuse { "desc" } else { "asc" });
                        assert_eq!(params["limit"], if roster || pages > 0 { 100 } else { 1 });
                        pages += 1;
                        if roster && has_saved {
                            if pages == 1 {
                                assert!(params["cursor"].is_null());
                                json!({"data":[{"id":child,"attachedToThreadId":parent,"path":valid,"name":"Earlier title"}],"nextCursor":"next"})
                            } else {
                                assert_eq!(params["cursor"], "next");
                                let inherited = json!({"id":child,"thread_name":"Earlier title","updated_at":"2025-12-31T00:00:00Z"});
                                std::fs::write(&index, inherited.to_string())?;
                                json!({"data":[],"nextCursor":null})
                            }
                        } else if pages == 1 {
                            assert!(params["cursor"].is_null());
                            json!({"data":[
                                {"id":child,"attachedToThreadId":parent,"path":valid,"archived":true},
                                {"id":child,"attachedToThreadId":parent,"path":valid,"ephemeral":true},
                                {"id":incomplete,"attachedToThreadId":parent,"path":pending}
                            ],"nextCursor":has_saved.then_some("next")})
                        } else {
                            assert_eq!(params["cursor"], "next");
                            json!({"data":[{"id":child,"attachedToThreadId":ThreadId::new(),"path":valid},{"id":child,"attachedToThreadId":parent,"path":valid}],"nextCursor":"past-first-match"})
                        }
                    }
                    Some("thread/items/list") if roster && has_saved => {
                        assert_eq!(params["threadId"], child.to_string());
                        json!({"data":[],"nextCursor":null})
                    }
                    method => anyhow::bail!("unexpected availability RPC {method:?}"),
                };
                ws.send(DaemonMessage::text(
                    json!({"id":q["id"],"result":result}).to_string(),
                ))
                .await?;
            }
            assert_eq!(
                pages,
                if has_temporary {
                    0
                } else if has_saved {
                    2
                } else {
                    1
                }
            );
        }
        anyhow::Ok(())
    });
    let state = Arc::new(WebState::new(
        &socket,
        8765,
        "fixture",
        root.path(),
        root.path(),
    )?);
    let mut notices = state.side_changes.subscribe();
    let ongoing_mutation = state.side_locks.for_thread(parent).lock_owned().await;
    let local_id = ThreadId::new();
    let local_chat = Chat {
        id: local_id,
        name: None,
        preview: "unsaved".into(),
    };
    for (local, expected) in [
        (None, None),
        (None, Some(child)),
        (Some(local_chat), Some(local_id)),
    ] {
        let result = tokio::time::timeout(
            Duration::from_secs(5),
            run(
                Arc::clone(&state),
                root.path().to_owned(),
                Request::Read(Read::Availability, parent),
                local,
                None,
            ),
        )
        .await??;
        assert!(
            matches!(result, ResultView::Reply(data) if data == json!({"sideThreadId":expected}))
        );
    }
    let roster = tokio::time::timeout(
        Duration::from_secs(5),
        run(
            Arc::clone(&state),
            root.path().to_owned(),
            Request::Read(Read::List, parent),
            None,
            None,
        ),
    )
    .await??;
    assert!(
        matches!(roster, ResultView::Reply(data) if data == json!({"storage":"attached", "chats":[]}))
    );
    let roster = run(
        Arc::clone(&state),
        root.path().to_owned(),
        Request::Read(Read::List, parent),
        None,
        None,
    )
    .await?;
    assert!(
        matches!(roster, ResultView::Reply(data) if data["chats"] == json!([{"id":child,"name":null,"preview":""}]))
    );
    drop(ongoing_mutation);
    let reopened = run(
        Arc::clone(&state),
        root.path().to_owned(),
        Request::Open(Open {
            thread_id: parent,
            mode: Mode::Reuse,
            side_thread_id: None,
        }),
        None,
        None,
    )
    .await?;
    assert!(matches!(reopened, ResultView::Reply(value) if value == opened(child, false)));
    daemon.await??;
    assert_eq!(
        notices.try_recv(),
        Err(tokio::sync::broadcast::error::TryRecvError::Empty)
    );
    Ok(())
}

fn write_side_rollout(
    path: &Path,
    child: ThreadId,
    parent_id: ThreadId,
    attached: bool,
    states: Vec<ResponseItem>,
) -> anyhow::Result<()> {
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
    let mut file = std::fs::File::create(path)?;
    for (ordinal, item) in items.enumerate() {
        serde_json::to_writer(
            &mut file,
            &codex_rollout::RolloutLine {
                timestamp: "2026-01-01T00:00:01Z".into(),
                ordinal: Some(ordinal as u64),
                item,
            },
        )?;
        writeln!(file)?;
    }
    Ok(())
}

#[test]
fn side_recent_requests_accept_one_catalog_page_of_distinct_canonical_ids() {
    let ids: Vec<_> = (0..100).map(|_| ThreadId::new()).collect();
    let mut tab = BrowserTab {
        home: Some(PathBuf::from("/studio")),
        ..Default::default()
    };
    let request = |tab: &mut BrowserTab, params: Value| {
        client_message(
            &json!({"id":4,"method":"web/sideConversation/recent","params":params}).to_string(),
            tab,
            "/studio",
        )
    };
    let good = json!({"threadIds":ids});
    assert!(request(&mut tab, good.clone()).is_err());
    tab.account_lookup = catalog_membership::AccountLookup::Indexed;
    assert!(
        matches!(request(&mut tab, good), Ok(Some(BrowserRequest::RecentSides(_, side_recent::Scope::Parents(parents), _))) if parents == ids)
    );
    assert!(
        matches!(request(&mut tab, json!({"activeThreadId": ids[0]})), Ok(Some(BrowserRequest::RecentSides(_, side_recent::Scope::Active(id), _))) if id == ids[0])
    );
    let mut overflow = ids.clone();
    overflow.push(ThreadId::new());
    for bad in [
        json!({"threadIds":[]}),
        json!({"threadIds":overflow}),
        json!({"threadIds":[ids[0], ids[0]]}),
        json!({"threadIds":["ABCDEF00-0000-4000-8000-000000000001"]}),
        json!({"threadIds":[ids[0]],"path":"/studio"}),
    ] {
        assert!(request(&mut tab, bad).is_err());
    }
}

#[cfg(unix)]
#[tokio::test]
async fn pipelined_side_previews_match_their_replies_and_continuations() -> anyhow::Result<()> {
    let (client, server) = UnixStream::pair()?;
    let (client, mut server) = tokio::join!(
        WebSocketStream::from_raw_socket(
            client,
            tokio_tungstenite::tungstenite::protocol::Role::Client,
            None
        ),
        WebSocketStream::from_raw_socket(
            server,
            tokio_tungstenite::tungstenite::protocol::Role::Server,
            None
        )
    );
    let children: [ThreadId; 4] = std::array::from_fn(|_| ThreadId::new());
    let daemon = tokio::spawn(async move {
        let mut ids = Vec::new();
        for child in children {
            let request: Value = serde_json::from_str(
                &server
                    .next()
                    .await
                    .context("missing preview")??
                    .into_text()?,
            )?;
            assert_eq!(request["params"]["threadId"], child.to_string());
            assert_eq!(request["params"]["limit"], 1);
            ids.push(request["id"].clone());
        }
        let marker = json!({"item":{"type":"userMessage","content":[{"type":"image"}]}});
        for (index, response) in [
            (3, json!({"result":{"data":[],"nextCursor":"fourth"}})),
            (0, json!({"result":{"data":[marker]}})),
            (2, json!({"error":{"code":-32000,"message":"Unavailable"}})),
            (1, json!({"result":{"data":[]}})),
        ] {
            let mut reply = response;
            reply["id"] = ids[index].clone();
            server.send(DaemonMessage::text(reply.to_string())).await?;
        }
        let next: Value = serde_json::from_str(
            &server
                .next()
                .await
                .context("missing continuation")??
                .into_text()?,
        )?;
        assert_eq!(next["params"]["threadId"], children[3].to_string());
        assert_eq!(next["params"]["cursor"], "fourth");
        assert_eq!(next["params"]["limit"], 15);
        let reply = json!({"id":next["id"],"result":{"data":[{"item":{"type":"userMessage","content":[{"type":"text","text":"Fourth line\nrest"}]}}]}});
        server.send(DaemonMessage::text(reply.to_string())).await?;
        anyhow::Ok(())
    });
    let mut peer = DaemonRpc {
        socket: client,
        id: 0,
        account_lookup: Default::default(),
        matching_build: false,
    };
    let mut previews: [String; 4] = Default::default();
    fill_prompt_previews(&mut peer, children.into_iter().zip(&mut previews), false).await;
    daemon.await??;
    assert_eq!(previews, ["[Image]", "", "", "Fourth line"]);
    Ok(())
}

#[tokio::test]
async fn preview_deadlines_cover_blocked_writes_and_preserve_received_labels() -> anyhow::Result<()>
{
    use tokio_tungstenite::tungstenite::protocol::Role;
    let blocked_send = async {
        let (client, _server) = UnixStream::pair()?;
        client.writable().await?;
        loop {
            match client.try_write(&[0; 8192]) {
                Ok(_) => (),
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => break,
                Err(e) => return Err(e.into()),
            }
        }
        let socket = WebSocketStream::from_raw_socket(client, Role::Client, None).await;
        let mut peer = DaemonRpc {
            socket,
            id: 0,
            account_lookup: Default::default(),
            matching_build: false,
        };
        let mut label = String::new();
        fill_prompt_previews(
            &mut peer,
            std::iter::once((ThreadId::new(), &mut label)),
            false,
        )
        .await;
        assert!(label.is_empty());
        anyhow::Ok(())
    };
    let missing_reply = async {
        let (client, server) = UnixStream::pair()?;
        let (socket, mut server) = tokio::join!(
            WebSocketStream::from_raw_socket(client, Role::Client, None),
            WebSocketStream::from_raw_socket(server, Role::Server, None)
        );
        let mut peer = DaemonRpc {
            socket,
            id: 0,
            account_lookup: Default::default(),
            matching_build: false,
        };
        let mut labels: [String; 2] = Default::default();
        let read = fill_prompt_previews(
            &mut peer,
            labels.iter_mut().map(|s| (ThreadId::new(), s)),
            false,
        );
        let respond = async {
            let first: Value = serde_json::from_str(
                &server
                    .next()
                    .await
                    .context("missing preview")??
                    .into_text()?,
            )?;
            let _second = server.next().await.context("missing preview")??;
            let reply = json!({"id":first["id"],"result":{"data":[{"item":{"type":"userMessage","content":[{"type":"text","text":"Received"}]}}]}});
            server.send(DaemonMessage::text(reply.to_string())).await?;
            anyhow::Ok(())
        };
        let (_, sent) = tokio::join!(read, respond);
        sent?;
        assert_eq!(labels, ["Received", ""]);
        anyhow::Ok(())
    };
    tokio::time::timeout(Duration::from_secs(40), async {
        tokio::try_join!(blocked_send, missing_reply)
    })
    .await??;
    Ok(())
}

#[tokio::test]
async fn side_recent_ranks_verified_children_and_skips_empty_legacy_parents() -> anyhow::Result<()>
{
    let dir = tempfile::tempdir()?;
    let home = dir.path().to_owned();
    let sessions = home.join(codex_rollout::SESSIONS_SUBDIR);
    std::fs::create_dir(&sessions)?;
    let path = |id| sessions.join(format!("rollout-2026-01-01T00-00-00-{id}.jsonl"));
    let parents: Vec<_> = (0..100).map(|_| ThreadId::new()).collect();
    let parent = parents[0];
    let hidden = parents[99];
    let [running, newest, next, tied, incomplete, temp, old_idle] =
        std::array::from_fn(|_| ThreadId::new());
    let (next, later_tie) = if next.to_string() < tied.to_string() {
        (next, tied)
    } else {
        (tied, next)
    };
    let busy = [ThreadId::new(), ThreadId::new(), ThreadId::new()];
    for id in [running, newest, next, later_tie, incomplete, old_idle]
        .into_iter()
        .chain(busy)
    {
        let items = if id == incomplete {
            vec![]
        } else {
            SideConversationPolicy::Attached.fork_items()
        };
        write_side_rollout(&path(id), id, parent, true, items)?;
    }
    let sqlite = codex_state::SqliteConfig::new_for_testing(
        codex_utils_absolute_path::AbsolutePathBuf::from_absolute_path(&home)?,
    );
    let pool = sqlite.open_read_write_pool(&sqlite.state_db_path()).await?;
    sqlx::query("CREATE TABLE threads(id TEXT PRIMARY KEY, rollout_path TEXT, attached_thread_parent_id TEXT, archived INTEGER)")
        .execute(&pool).await?;
    let mut owners = HashMap::new();
    for owner in &parents[..99] {
        let rollout = path(*owner);
        sqlx::query("INSERT INTO threads VALUES (?, ?, NULL, 0)")
            .bind(owner.to_string())
            .bind(rollout.to_string_lossy().as_ref())
            .execute(&pool)
            .await?;
        owners.insert(
            owner.to_string(),
            json!({"id":owner,"historyMode":"paginated","ephemeral":false,"path":rollout}),
        );
    }
    sqlx::query("INSERT INTO threads VALUES (?, ?, ?, 0)")
        .bind(running.to_string())
        .bind(path(running).to_string_lossy().as_ref())
        .bind(parent.to_string())
        .execute(&pool)
        .await?;
    let now = chrono::Utc::now().timestamp();
    let row = |id, updated, active, name: Option<&str>| {
        json!({"id":id,"attachedToThreadId":parent,"ephemeral":false,"path":path(id),"name":name,
            "updatedAt":updated,"status":{"type":if active {"active"} else {"idle"}}})
    };
    let mut tied_row = row(later_tie, now - 2, false, Some("Newer identifier"));
    tied_row["status"]["type"] = json!("notLoaded");
    let running_row = row(running, now - 4 * 86_400, true, Some("Running"));
    let old_idle_row = row(
        old_idle,
        now - 5 * 86_400,
        false,
        Some("Older idle sibling"),
    );
    let busy_rows = busy.map(|id| row(id, now, true, Some("Active sibling")));
    let recent = [
        row(newest, now, false, None),
        row(incomplete, now - 1, false, Some("Uncommitted side")),
        row(next, now - 2, false, Some("Second note")),
    ];

    let socket = home.join("recent.sock");
    let listener = tokio::net::UnixListener::bind(&socket)?;
    let daemon_home = home.clone();
    let fake = tokio::spawn(async move {
        for (scalar_only, stale_index, hint) in [
            (false, false, None),
            (true, false, None),
            (true, true, None),
            (false, false, Some(running)),
            (false, false, Some(hidden)),
        ] {
            if stale_index {
                sqlx::query("DELETE FROM threads WHERE attached_thread_parent_id IS NOT NULL")
                    .execute(&pool)
                    .await?;
                pool.close().await;
            }
            let mut peer = tokio_tungstenite::accept_async(listener.accept().await?.0).await?;
            let mut loaded_lists = 0;
            let mut scalar_owners = HashSet::new();
            let mut preview_reads = 0;
            while let Some(Ok(DaemonMessage::Text(frame))) = peer.next().await {
                let req: Value = serde_json::from_str(&frame)?;
                let p = &req["params"];
                let result = match req["method"].as_str() {
                    Some("initialize") => {
                        json!({"userAgent":"codex/0.180.0","codexHome":daemon_home})
                    }
                    Some("initialized") => continue,
                    Some("thread/read") => {
                        let child = hint.context("unexpected read")?;
                        assert_eq!(*p, json!({"threadId":child,"includeTurns":false}));
                        json!({"thread":{"id":child,"threadSource":SOURCE,"attachedToThreadId":parent,"ephemeral":false}})
                    }
                    Some("thread/loaded/list") => {
                        loaded_lists += 1;
                        let mut loaded = vec![running, newest, parent, old_idle];
                        if hint == Some(running) {
                            loaded.extend(busy);
                        }
                        json!({"data":loaded,"nextCursor":null})
                    }
                    Some("thread/list") => {
                        assert_eq!(p["currentAccountOnly"], true);
                        assert_eq!(p["archived"], false);
                        assert_eq!(p["useStateDbOnly"], true);
                        let relation = &p["attachedToThreadId"];
                        if relation.is_null() {
                            let requested = p["includedThreadIds"].as_array().context("owners")?;
                            let listed: Vec<_> = requested
                                .iter()
                                .filter_map(|id| owners.get(id.as_str()?))
                                .collect();
                            json!({"data":listed,"nextCursor":null})
                        } else if scalar_only && relation.is_array() {
                            let err = json!({"id":req["id"],"error":{"code":-32600,"message":"Invalid request: invalid type: sequence, expected a string"}});
                            peer.send(DaemonMessage::text(err.to_string())).await?;
                            continue;
                        } else {
                            let includes_parent = if let Some(ids) = relation.as_array() {
                                assert!(!ids.contains(&json!(hidden)));
                                ids.contains(&json!(parent))
                            } else {
                                let owner = relation.as_str().context("scalar parent")?;
                                assert!(owners.contains_key(owner));
                                scalar_owners.insert(owner.to_owned());
                                relation == &json!(parent)
                            };
                            if !includes_parent {
                                json!({"data":[],"nextCursor":null})
                            } else if p["includedThreadIds"].is_array() {
                                let mut expected = vec![running, old_idle];
                                let mut matches = vec![&running_row, &old_idle_row];
                                if hint == Some(running) {
                                    expected.extend(busy);
                                    matches.extend(&busy_rows);
                                }
                                assert_eq!(p["includedThreadIds"], json!(expected));
                                assert!(
                                    p["updatedBefore"].is_null(),
                                    "a truncated page can miss recent active children"
                                );
                                json!({"data":matches,"nextCursor":null})
                            } else if p["cursor"] == "older-siblings" {
                                assert_ne!(
                                    hint,
                                    Some(running),
                                    "loaded lookups covered all four active siblings"
                                );
                                assert_eq!(p["limit"], if relation.is_string() { 8 } else { 100 });
                                assert!(
                                    p["updatedSince"]
                                        .as_i64()
                                        .is_some_and(|t| t > now - 4 * 86_400 && t < now)
                                );
                                json!({"data":[tied_row],"nextCursor":null})
                            } else {
                                assert!(p["cursor"].is_null());
                                assert!(p["updatedSince"].is_null());
                                assert_eq!(p["limit"], if relation.is_string() { 4 } else { 100 });
                                json!({"data":recent,"nextCursor":"older-siblings"})
                            }
                        }
                    }
                    Some("thread/items/list") => {
                        assert_eq!(p["threadId"], newest.to_string());
                        assert_eq!(p["deferImages"], true);
                        assert_eq!(p["omitAudioData"], true);
                        preview_reads += 1;
                        if p["cursor"].is_null() {
                            assert_eq!(p["limit"], 1);
                            if scalar_only {
                                json!({"data":[{"item":{"type":"agentMessage","text":"Earlier reply"}}],"nextCursor":"next-item"})
                            } else {
                                json!({"data":[{"item":{"type":"userMessage","content":[{"type":"text","text":"Newest note"}]}}],"nextCursor":"unused"})
                            }
                        } else {
                            assert_eq!(p["cursor"], "next-item");
                            assert_eq!(p["limit"], 15);
                            json!({"data":[{"item":{"type":"userMessage","content":[{"type":"text","text":"Newest note"}]}}]})
                        }
                    }
                    other => anyhow::bail!("unexpected recent side chat request {other:?}"),
                };
                peer.send(DaemonMessage::text(
                    json!({"id":req["id"],"result":result}).to_string(),
                ))
                .await?;
            }
            assert_eq!(loaded_lists, 1);
            assert_eq!(
                scalar_owners.len(),
                if hint.is_some() {
                    1
                } else if !scalar_only {
                    0
                } else if cfg!(target_os = "linux") && !stale_index {
                    1
                } else {
                    owners.len()
                }
            );
            assert_eq!(
                preview_reads,
                if hint == Some(hidden) {
                    0
                } else if scalar_only {
                    2
                } else {
                    1
                }
            );
        }
        anyhow::Ok(())
    });
    for (temporary, hint) in [
        (false, None),
        (true, None),
        (false, None),
        (false, Some(running)),
        (false, Some(hidden)),
    ] {
        let local = temporary.then(|| side_recent::Chat {
            parent_id: parent,
            id: temp,
            name: None,
            preview: "Local note".into(),
            updated_at: now,
            active: true,
            idle: false,
            storage: "temporary",
        });
        let page = side_recent::list(&socket, &home, parents.clone(), hint, local).await?;
        if hint == Some(hidden) {
            // The routing hint alone cannot expose a parent for an unverified child.
            assert!(page.owners.is_empty() && page.chats.is_empty() && page.idle_chats.is_empty());
            continue;
        }
        let extra: Vec<_> = page.idle_chats.iter().map(|chat| chat.id).collect();
        let expected: HashSet<_> = if hint == Some(running) {
            [old_idle, newest, next].into_iter().collect()
        } else {
            [old_idle, next].into_iter().collect()
        };
        assert_eq!(extra.iter().copied().collect::<HashSet<_>>(), expected);
        assert_eq!(extra.len(), expected.len());
        assert!(page.idle_chats.iter().all(|chat| chat.idle && !chat.active));
        if hint == Some(running) {
            assert!(
                page.idle_chats
                    .iter()
                    .any(|chat| chat.id == newest && chat.preview == "Newest note")
            );
        }
        let chats = page.chats;
        let ids: Vec<_> = chats.iter().map(|chat| chat.id).collect();
        if hint == Some(running) {
            let mut expected = busy.to_vec();
            expected.sort_by_key(|id| std::cmp::Reverse(id.to_string()));
            expected.push(running);
            assert_eq!(ids, expected);
            assert!(
                chats
                    .iter()
                    .all(|chat| chat.active && !chat.idle && chat.parent_id == parent)
            );
            continue;
        }
        assert_eq!(
            ids,
            if temporary {
                vec![temp, running, newest]
            } else {
                vec![running, newest, later_tie]
            }
        );
        assert!(chats.iter().all(|chat| chat.parent_id == parent));
        assert!(chats[0].active);
        for chat in &chats {
            assert_eq!(chat.idle, chat.id == newest);
        }
        assert_eq!(
            chats[0].storage,
            if temporary { "temporary" } else { "attached" }
        );
        assert!(
            chats
                .iter()
                .any(|chat| chat.id == newest && chat.preview == "Newest note")
        );
    }
    fake.await??;
    Ok(())
}

#[tokio::test]
async fn reverted_side_requires_its_boundary_inside_the_retained_child_prefix() -> anyhow::Result<()>
{
    let home = tempfile::tempdir()?;
    let sessions = home.path().join(codex_rollout::SESSIONS_SUBDIR);
    std::fs::create_dir(&sessions)?;
    let parent = ThreadId::new();
    let child = ThreadId::new();
    let new_rollout = ThreadId::new();
    let original = sessions.join(format!("rollout-2026-01-01T00-00-00-{child}.jsonl"));
    let current = sessions.join(format!(
        "rollout-2026-01-01T00-01-00-{child}_{new_rollout}.jsonl"
    ));
    write_side_rollout(
        &original,
        child,
        parent,
        true,
        SideConversationPolicy::Attached.fork_items(),
    )?;
    let original_text = std::fs::read_to_string(&original)?;
    let bytes = original_text.len() as u64;
    write_side_rollout(&current, child, parent, true, Vec::new())?;
    let header = std::fs::read_to_string(&current)?;
    let point_at = |rollout, ordinal, offset| -> anyhow::Result<()> {
        let mut line: Value = serde_json::from_str(&header)?;
        line["payload"]["history_base"] = json!({
            "thread_id":rollout,"end_ordinal_exclusive":ordinal,"end_byte_offset":offset
        });
        std::fs::write(&current, format!("{line}\n"))?;
        Ok(())
    };
    point_at(child, 3, bytes)?;
    assert!(
        checkpoint(home.path(), &current, parent, child)
            .await?
            .is_some()
    );
    for (rollout, ordinal, offset) in [
        (child, 2, bytes),
        (child, 3, bytes - 1),
        (new_rollout, 3, bytes),
    ] {
        point_at(rollout, ordinal, offset)?;
        assert!(
            checkpoint(home.path(), &current, parent, child)
                .await?
                .is_none()
        );
    }
    let crlf = original_text.replace('\n', "\r\n");
    std::fs::write(&original, &crlf)?;
    point_at(child, 3, crlf.len() as u64 - 1)?;
    assert!(
        checkpoint(home.path(), &current, parent, child)
            .await?
            .is_none()
    );
    point_at(child, 3, crlf.len() as u64)?;
    assert!(
        checkpoint(home.path(), &current, parent, child)
            .await?
            .is_some()
    );

    let unterminated = original_text.trim_end_matches('\n');
    std::fs::write(&original, unterminated)?;
    point_at(child, 3, unterminated.len() as u64)?;
    assert!(
        checkpoint(home.path(), &current, parent, child)
            .await?
            .is_some()
    );

    let unrelated = ThreadId::new();
    let other_path = sessions.join(format!("rollout-2026-01-01T00-00-00-{unrelated}.jsonl"));
    write_side_rollout(
        &other_path,
        unrelated,
        parent,
        true,
        SideConversationPolicy::Attached.fork_items(),
    )?;
    point_at(unrelated, 3, other_path.metadata()?.len())?;
    assert!(
        checkpoint(home.path(), &current, parent, child)
            .await?
            .is_none()
    );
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
    let write =
        |parent_id, attached, states| write_side_rollout(&path, child, parent_id, attached, states);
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
    check_creation(false).await
}

#[cfg(unix)]
#[tokio::test]
async fn creating_a_committed_attached_side_notifies_only_its_parent() -> anyhow::Result<()> {
    check_creation(true).await
}

#[cfg(unix)]
async fn check_creation(commit_boundary: bool) -> anyhow::Result<()> {
    let dir = tempfile::tempdir()?;
    let socket = dir.path().join("daemon.sock");
    let listener = tokio::net::UnixListener::bind(&socket)?;
    let parent = ThreadId::new();
    let child = ThreadId::new();
    let sessions = dir.path().join(codex_rollout::SESSIONS_SUBDIR);
    std::fs::create_dir(&sessions)?;
    let path = sessions.join(format!("rollout-2026-01-01T00-00-00-{child}.jsonl"));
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
                    json!({"thread":{"id":child,"path":path,"attachedToThreadId":parent,"forkedFromId":parent,"threadSource":SOURCE,"ephemeral":false}})
                }
                "thread/inject_items" => {
                    assert_eq!(params["threadId"], child.to_string());
                    assert_eq!(
                        params["items"],
                        serde_json::to_value(SideConversationPolicy::Attached.fork_items())?
                    );
                    if !commit_boundary {
                        ws.send(DaemonMessage::text(json!({"id":q["id"],"error":{"code":-32603,"message":"synthetic injection failure"}}).to_string())).await?;
                        continue;
                    }
                    write_side_rollout(
                        &path,
                        child,
                        parent,
                        true,
                        SideConversationPolicy::Attached.fork_items(),
                    )?;
                    json!({})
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
            if method == "thread/delete" || (commit_boundary && method == "thread/inject_items") {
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
    let mut notices = state.side_changes.subscribe();
    let result = run(
        Arc::clone(&state),
        dir.path().to_path_buf(),
        op,
        None,
        Some(ParentSettings {
            runtime_workspace_roots: Some(vec!["/fixture/root".into()]),
            service_tier: Some("priority".into()),
        }),
    )
    .await;
    let calls = daemon.await??;
    if commit_boundary {
        assert!(matches!(result?, ResultView::Reply(data) if data == opened(child,false)));
        assert_eq!(notices.try_recv()?, parent);
        assert_eq!(
            &calls[calls.len() - 2..],
            ["thread/fork", "thread/inject_items"]
        );
    } else {
        let Err(error) = result else {
            anyhow::bail!("uninitialized child returned")
        };
        assert!(format!("{error:#}").contains("synthetic injection failure"));
        assert_eq!(
            &calls[calls.len() - 3..],
            ["thread/fork", "thread/inject_items", "thread/delete"]
        );
    }
    assert_eq!(
        notices.try_recv(),
        Err(tokio::sync::broadcast::error::TryRecvError::Empty)
    );
    Ok(())
}

#[cfg(unix)]
#[tokio::test]
async fn archive_validates_saved_membership_and_confirms_external_or_repeated_archive()
-> anyhow::Result<()> {
    let temp = tempfile::tempdir()?;
    let parent = ThreadId::new();
    let child = ThreadId::new();
    let other = ThreadId::new();
    let in_progress = ThreadId::new();
    let sessions = temp.path().join(codex_rollout::SESSIONS_SUBDIR);
    let archived = temp.path().join(codex_rollout::ARCHIVED_SESSIONS_SUBDIR);
    std::fs::create_dir(&sessions)?;
    std::fs::create_dir(&archived)?;
    let name = |id| format!("rollout-2026-01-01T00-00-00-{id}.jsonl");
    let path = sessions.join(name(child));
    let saved = archived.join(name(child));
    write_side_rollout(
        &path,
        child,
        parent,
        true,
        SideConversationPolicy::Attached.fork_items(),
    )?;
    let bad = sessions.join(name(other));
    write_side_rollout(
        &bad,
        other,
        ThreadId::new(),
        true,
        SideConversationPolicy::Attached.fork_items(),
    )?;
    let incomplete = sessions.join(name(in_progress));
    write_side_rollout(&incomplete, in_progress, parent, true, Vec::new())?;
    let socket = temp.path().join("side.sock");
    let server = tokio::net::UnixListener::bind(&socket)?;
    let fake = tokio::spawn(async move {
        let (stream, _) = server.accept().await?;
        let mut peer = tokio_tungstenite::accept_async(stream).await?;
        let mut moves = 0;
        let mut workspaces = 0;
        let mut resumes = 0;
        while let Some(frame) = peer.next().await {
            let frame = frame?;
            if frame.is_close() {
                break;
            }
            let q: Value = serde_json::from_str(&frame.into_text()?)?;
            let params = &q["params"];
            let result = match q["method"].as_str() {
                Some("initialize") => json!({}),
                Some("initialized") => continue,
                Some("thread/savedMembership") => {
                    assert_eq!(
                        params,
                        &json!({"threadId":parent,"includeSideWorkspace":true})
                    );
                    workspaces += 1;
                    json!({"visible":workspaces > 1,"sideWorkspaceEnabled":true})
                }
                Some("thread/resume") => {
                    assert_eq!(params, &json!({"threadId":parent,"excludeTurns":true}));
                    resumes += 1;
                    if resumes == 1 {
                        peer.send(DaemonMessage::text(json!({"id":q["id"],"error":{
                            "code":-32600,"message":format!("thread {parent} already has an active writer")
                        }}).to_string())).await?;
                        continue;
                    }
                    json!({"thread":{"id":parent,"ephemeral":false,"canAcceptDirectInput":resumes > 2}})
                }
                Some("thread/list") => {
                    assert_eq!(params["attachedToThreadId"], parent.to_string());
                    assert_eq!(params["currentAccountOnly"], true);
                    assert_eq!(params["useStateDbOnly"], true);
                    assert_eq!(params["limit"], 1);
                    assert_eq!(
                        params["includedThreadIds"].as_array().map(Vec::len),
                        Some(1)
                    );
                    let selected = &params["includedThreadIds"][0];
                    let archived = params["archived"].as_bool().unwrap();
                    let row = if selected == &child.to_string() && archived == (moves != 0) {
                        Some(
                            json!({"id":child,"attachedToThreadId":parent,"ephemeral":false,"path":if archived{&saved}else{&path}}),
                        )
                    } else if selected == &other.to_string() && !archived {
                        Some(
                            json!({"id":other,"attachedToThreadId":parent,"ephemeral":false,"path":bad}),
                        )
                    } else if selected == &in_progress.to_string() && !archived {
                        Some(
                            json!({"id":in_progress,"attachedToThreadId":parent,"ephemeral":false,"path":incomplete}),
                        )
                    } else {
                        None
                    };
                    json!({"data":row.into_iter().collect::<Vec<_>>()})
                }
                Some("thread/archive") => {
                    assert_eq!(params, &json!({"threadId":child}));
                    moves += 1;
                    std::fs::rename(&path, &saved)?;
                    // A second native client completed archival between the membership check and write.
                    peer.send(DaemonMessage::text(
                        json!({"id":q["id"],"error":{"code":-32600,"message":"Thread not found"}})
                            .to_string(),
                    ))
                    .await?;
                    continue;
                }
                m => anyhow::bail!("unexpected RPC {m:?}"),
            };
            peer.send(DaemonMessage::text(
                json!({"id":q["id"],"result":result}).to_string(),
            ))
            .await?;
        }
        anyhow::Ok((workspaces, resumes, moves))
    });
    let mut peer = DaemonRpc::new(&socket, "codex_agents_web_side").await?;
    for rejected in [other, in_progress, ThreadId::new(), parent] {
        assert!(
            archive_saved_side(&mut peer, temp.path(), parent, rejected, true)
                .await
                .is_err()
        );
    }
    for reason in [
        "saved parent workspace",
        "already has an active writer",
        "cannot archive",
    ] {
        let error = archive_saved_side(&mut peer, temp.path(), parent, child, true)
            .await
            .err()
            .context("Archive should reject this parent")?;
        assert!(format!("{error:#}").contains(reason), "{error:#}");
    }
    for resume in [true, false] {
        assert!(
            matches!(archive_saved_side(&mut peer,temp.path(),parent,child,resume).await?,ResultView::Reply(v) if v==json!({}))
        );
    }
    peer.socket.close(None).await?;
    assert_eq!(fake.await??, (4, 3, 1));
    Ok(())
}
