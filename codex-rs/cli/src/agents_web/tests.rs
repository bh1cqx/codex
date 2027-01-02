use super::*;
use anyhow::bail;
use serde_json::Value;
use std::net::SocketAddr;
use tokio_tungstenite::connect_async;
use tokio_tungstenite::tungstenite::Error;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;

const TEST_TOKEN: &str = "browser-capability-in-tests";

#[test]
fn reads_one_complete_private_launch_token() {
    let token = URL_SAFE_NO_PAD.encode([0xff; 32]);
    for ending in ["", "\n", "\r\n"] {
        assert_eq!(
            read_launch_token(format!("{token}{ending}").as_bytes()).unwrap(),
            token
        );
    }
    for invalid in [
        String::new(),
        token[..42].to_owned(),
        format!("{token}="),
        format!("{token}\nmore"),
        "/".repeat(43),
    ] {
        assert!(read_launch_token(invalid.as_bytes()).is_err());
    }
}

#[tokio::test]
async fn idle_restart_waits_for_work_that_outlives_a_browser_connection() -> anyhow::Result<()> {
    let home = tempfile::tempdir()?;
    let state = WebState::new(
        &home.path().join("daemon.sock"),
        1,
        TEST_TOKEN,
        home.path(),
        home.path(),
    )?;
    let connection = state.admit_request().context("open request")?;
    let (finish, pending) = tokio::sync::oneshot::channel::<()>();
    let worker = connection.task_tracker().spawn(pending);
    assert!(!state.close_if_idle());
    drop(connection);
    assert!(!state.close_if_idle());
    finish.send(()).expect("live worker");
    worker.await??;
    let id = ThreadId::new();
    let run = state
        .auto_answers
        .enable(id, answer_choices::Run::armed("owner".into(), None))?;
    assert!(!state.close_if_idle());
    assert!(state.auto_answers.disable(id, &run)?);
    assert!(state.close_if_idle());
    assert!(state.admit_request().is_none());
    Ok(())
}

#[tokio::test]
async fn a_managed_restart_requires_every_tab_to_agree_and_disconnect() -> anyhow::Result<()> {
    let home = tempfile::tempdir()?;
    let state = Arc::new(WebState::new(
        &home.path().join("daemon.sock"),
        1,
        TEST_TOKEN,
        home.path(),
        home.path(),
    )?);
    let start = || {
        let service = Arc::clone(&state);
        tokio::spawn(async move {
            service
                .restart_if_idle(true, |_| {}, std::future::pending())
                .await
        })
    };
    let first = state.admit_request().context("first tab")?;
    let second = state.admit_request().context("second tab")?;
    let mut a = state.restarts.subscribe();
    let mut b = state.restarts.subscribe();
    assert_eq!(
        state
            .restart_if_idle(false, |_| {}, std::future::pending())
            .await,
        Err("the open tabs need a reusable launch token to reconnect")
    );
    let terminal = state.admit_request().context("terminal")?;
    assert_eq!(
        state
            .restart_if_idle(true, |_| {}, std::future::pending())
            .await,
        Err("the web server has other work in progress")
    );
    drop(terminal);
    let attempt = start();
    let Restart::Check(_, vote) = a.recv().await? else {
        bail!("expected check")
    };
    vote.send(Ok(()))?;
    let Restart::Check(_, vote) = b.recv().await? else {
        bail!("expected check")
    };
    vote.send(Err(TAB_WAITING))?;
    assert_eq!(attempt.await?, Err(TAB_WAITING));

    let (retry, requested) = tokio::sync::oneshot::channel();
    let service = Arc::clone(&state);
    let attempt = tokio::spawn(async move {
        service
            .restart_if_idle(true, |_| {}, async { requested.await.unwrap() })
            .await
    });
    let Restart::Check(_, stale) = a.recv().await? else {
        bail!("expected check")
    };
    let Restart::Check(_, _) = b.recv().await? else {
        bail!("expected check")
    };
    retry.send(()).unwrap();
    assert_eq!(attempt.await?, Err("a new restart check was requested"));
    state.restart_retry.notified().await;
    assert!(stale.send(Ok(())).is_err());

    let (delayed, missed) = tokio::sync::oneshot::channel();
    let service = Arc::clone(&state);
    let attempt = tokio::spawn(async move {
        service
            .restart_if_idle(
                true,
                |reason| delayed.send(reason).unwrap(),
                std::future::pending(),
            )
            .await
    });
    let Restart::Check(round, vote) = a.recv().await? else {
        bail!("expected check")
    };
    vote.send(Ok(()))?;
    let Restart::Check(b_round, vote) = b.recv().await? else {
        bail!("expected check")
    };
    assert_eq!(
        missed.await?,
        "a browser tab did not answer the restart check in time"
    );
    assert!(!attempt.is_finished());
    assert!(state.admit_request().is_some());
    assert_eq!(b_round, round);
    vote.send(Ok(()))?;
    assert!(matches!(a.recv().await?, Restart::Close(id) if id == round));
    assert!(matches!(b.recv().await?, Restart::Close(id) if id == round));
    assert!(state.admit_request().is_none());
    // A request already accepted by this browser can outlive its connection.
    let worker = first.task_tracker().token();
    drop((first, second));
    tokio::task::yield_now().await;
    assert!(!attempt.is_finished());
    drop(worker);
    assert_eq!(attempt.await?, Ok(()));
    assert!(state.admit_request().is_none());
    Ok(())
}

#[cfg(unix)]
#[tokio::test]
async fn a_tab_that_stays_after_a_close_request_can_retry_its_round() -> anyhow::Result<()> {
    let temp = tempfile::tempdir()?;
    let socket = temp.path().join("restart.sock");
    let daemon = tokio::net::UnixListener::bind(&socket)?;
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await?;
    let addr = listener.local_addr()?;
    let state = Arc::new(WebState::new(
        &socket,
        addr.port(),
        TEST_TOKEN,
        temp.path(),
        temp.path(),
    )?);
    tokio::spawn(axum::serve(listener, routes(Arc::clone(&state))).into_future());
    let connect_tab = connect_async(request(
        addr,
        &addr.to_string(),
        &format!("http://{addr}"),
        &format!("{PROTOCOL}, {TOKEN_PREFIX}{TEST_TOKEN}"),
    )?);
    let accept_peer = async {
        let (stream, _) = daemon.accept().await?;
        Ok::<_, Error>(tokio_tungstenite::accept_async(stream).await?)
    };
    let ((mut tab, _), mut peer) = tokio::try_join!(connect_tab, accept_peer)?;
    tab.send(DaemonMessage::text(
        json!({"id":1,"method":"initialize","params":{"webIdleRestart":true}}).to_string(),
    ))
    .await?;
    let _initialize = peer.next().await.context("missing initialize request")??;
    peer.send(DaemonMessage::text(
        json!({"id":1,"result":{"codexHome":temp.path()}}).to_string(),
    ))
    .await?;
    let _initialized = tab.next().await.context("tab failed to initialize")??;

    for (reason, expected) in [
        (Some("dialog"), "a browser tab has an open dialog"),
        (Some("unrecognized"), TAB_WAITING),
        (None, TAB_WAITING),
    ] {
        let service = Arc::clone(&state);
        let attempt = tokio::spawn(async move {
            service
                .restart_if_idle(true, |_| {}, std::future::pending())
                .await
        });
        let check: Value = serde_json::from_str(
            &tab.next()
                .await
                .context("missing restart check")??
                .into_text()?,
        )?;
        let mut params = json!({"round":check["params"]["round"],"ready":false});
        if let Some(reason) = reason {
            params["reason"] = json!(reason);
        }
        tab.send(DaemonMessage::text(
            json!({"method":"web/restart/vote","params":params}).to_string(),
        ))
        .await?;
        assert_eq!(attempt.await?, Err(expected));
    }

    // An interactive reply during a ballot invalidates the vote, but its tab can still request a new check.
    for initially_ready in [false, true] {
        let service = Arc::clone(&state);
        let interrupted = tokio::spawn(async move {
            service
                .restart_if_idle(true, |_| {}, std::future::pending())
                .await
        });
        let check: Value = serde_json::from_str(
            &tab.next()
                .await
                .context("missing first restart check")??
                .into_text()?,
        )?;
        let old_round = check["params"]["round"]
            .as_u64()
            .context("first restart round")?;
        tab.send(DaemonMessage::text(
            json!({"id":2,"method":"model/list","params":{"limit":1}}).to_string(),
        ))
        .await?;
        let request: Value = serde_json::from_str(
            &peer
                .next()
                .await
                .context("missing model request")??
                .into_text()?,
        )?;
        assert_eq!(request["id"], 2);
        peer.send(DaemonMessage::text(
            json!({"id":2,"result":{"data":[],"nextCursor":null}}).to_string(),
        ))
        .await?;
        let reply: Value = serde_json::from_str(
            &tab.next()
                .await
                .context("missing model response")??
                .into_text()?,
        )?;
        assert_eq!(reply["id"], 2);
        assert_eq!(interrupted.await?, Err("the restart check was interrupted"));
        tab.send(DaemonMessage::text(
        json!({"method":"web/restart/vote","params":{"round":old_round,"ready":initially_ready}}).to_string(),
    ))
    .await?;
        if !initially_ready {
            tab.send(DaemonMessage::text(
                json!({"method":"web/restart/retry","params":{"round":old_round}}).to_string(),
            ))
            .await?;
        }
        tokio::time::timeout(Duration::from_secs(1), state.restart_retry.notified()).await?;
    }

    let service = Arc::clone(&state);
    let attempt = tokio::spawn(async move {
        service
            .restart_if_idle(true, |_| {}, std::future::pending())
            .await
    });
    let check: Value = serde_json::from_str(
        &tab.next()
            .await
            .context("missing restart check")??
            .into_text()?,
    )?;
    let round = check["params"]["round"].as_u64().context("restart round")?;
    tab.send(DaemonMessage::text(
        json!({"method":"web/restart/vote","params":{"round":round,"ready":true}}).to_string(),
    ))
    .await?;
    let close: Value = serde_json::from_str(
        &tab.next()
            .await
            .context("missing close request")??
            .into_text()?,
    )?;
    assert_eq!(close["method"], "web/restart/close");
    assert_eq!(
        attempt.await?,
        Err("the web server is waiting for connections or accepted work to finish")
    );

    let retry = json!({"method":"web/restart/retry","params":{"round":round}}).to_string();
    tab.send(DaemonMessage::text(retry.clone())).await?;
    tokio::time::timeout(Duration::from_secs(1), state.restart_retry.notified()).await?;
    tab.send(DaemonMessage::text(retry)).await?;
    tab.send(DaemonMessage::text(
        json!({"id":2,"method":"thread/list","params":{"limit":1}}).to_string(),
    ))
    .await?;
    let list: Value = serde_json::from_str(
        &peer
            .next()
            .await
            .context("missing list request")??
            .into_text()?,
    )?;
    assert_eq!(list["method"], "thread/list");
    assert!(
        tokio::time::timeout(Duration::ZERO, state.restart_retry.notified())
            .await
            .is_err()
    );
    Ok(())
}

#[cfg(unix)]
#[tokio::test]
async fn hidden_notifications_preserve_pending_and_approved_restart_rounds() -> anyhow::Result<()> {
    let home = tempfile::tempdir()?;
    let socket = home.path().join("restart.sock");
    let daemon = tokio::net::UnixListener::bind(&socket)?;
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await?;
    let addr = listener.local_addr()?;
    let state = Arc::new(WebState::new(
        &socket,
        addr.port(),
        TEST_TOKEN,
        home.path(),
        home.path(),
    )?);
    tokio::spawn(axum::serve(listener, routes(Arc::clone(&state))).into_future());
    let (mut client, mut peer) = tokio::try_join!(tab(addr), async {
        let (stream, _) = daemon.accept().await?;
        anyhow::Ok(tokio_tungstenite::accept_async(stream).await?)
    })?;
    let wire = |message: Value| DaemonMessage::text(message.to_string());
    client
        .send(wire(
            json!({"id":1,"method":"initialize","params":{"webIdleRestart":true}}),
        ))
        .await?;
    assert_eq!(next(&mut peer).await?["method"], "initialize");
    peer.send(wire(json!({"id":1,"result":{"codexHome":home.path()}})))
        .await?;
    assert_eq!(next(&mut client).await?["id"], 1);

    let round = 17;
    let (voter, mut votes) = tokio::sync::mpsc::unbounded_channel();
    state
        .restarts
        .send(Restart::Check(round, voter))
        .ok()
        .context("connected tab")?;
    assert_eq!(next(&mut client).await?["params"]["round"], round);
    for approved in [false, true] {
        peer.send(wire(
            json!({"method":"thread/goal/cleared","params":{"threadId":"another"}}),
        ))
        .await?;
        peer.send(wire(json!({"method":"thread/goal/updated","params":{"threadId":"another","goal":{"threadId":"another","objective":"Check the build","status":"active","tokensUsed":0,"timeUsedSeconds":0,"createdAt":1,"updatedAt":1}}}))).await?;
        peer.send(wire(json!({"method":"fs/changed","params":{"watchId":"other-watch","changedPaths":[home.path().join("notes.txt")]}}))).await?;
        // The pong confirms the relay consumed all earlier frames on this daemon connection.
        peer.send(DaemonMessage::Ping(b"seen".to_vec().into()))
            .await?;
        let pong = tokio::time::timeout(Duration::from_secs(2), peer.next())
            .await?
            .context("relay pong")??;
        assert_eq!(pong, DaemonMessage::Pong(b"seen".to_vec().into()));
        if !approved {
            client
                .send(wire(
                    json!({"method":"web/restart/vote","params":{"round":round,"ready":true}}),
                ))
                .await?;
            assert_eq!(
                tokio::time::timeout(Duration::from_secs(2), votes.recv()).await?,
                Some(Ok(()))
            );
        }
    }
    state
        .restarts
        .send(Restart::Close(round))
        .ok()
        .context("connected tab")?;
    let close = tokio::time::timeout(Duration::from_secs(2), next(&mut client)).await??;
    assert_eq!(
        close,
        json!({"method":"web/restart/close","params":{"round":round}})
    );
    Ok(())
}

#[test]
fn an_attached_side_prepares_only_its_current_writer_for_reconnect() {
    let parent = ThreadId::new().to_string();
    let child = ThreadId::new().to_string();
    let mut tab = attached_fork_tab(
        &child,
        "codex/0.181.0",
        json!({"attachedToThreadId":parent,"threadSource":"tui_side_chat","path":"/fixture/side.jsonl"}),
        None,
    );
    tab.requested_idle_restart = true;
    tab.requested_side_link_open = true;
    tab.home = Some(PathBuf::from("/fixture"));
    assert!(tab.restart_blocker(false).is_none());
    let prepare = |tab: &mut BrowserTab, id: &str| {
        client_message(
            &json!({"id":3,"method":"web/restart/prepare","params":{"threadId":id,"round":4}})
                .to_string(),
            tab,
            "/fixture",
        )
    };
    assert!(
        matches!(prepare(&mut tab, &child), Ok(Some(BrowserRequest::PrepareReconnect(_, id, 4))) if id == child)
    );
    assert!(prepare(&mut tab, &parent).is_err());
    assert_eq!(tab.restart_blocker(true).unwrap().1, "side");
    tab.account_attached = false;
    assert!(prepare(&mut tab, &child).is_err());
    tab.account_attached = true;
    tab.interactive_attachment = false;
    assert_eq!(tab.restart_blocker(false).unwrap().1, "side");
    tab.interactive_attachment = true;
    tab.thread.as_mut().unwrap().direct_input = Some(false);
    assert_eq!(tab.restart_blocker(false).unwrap().1, "side");
    tab.thread.as_mut().unwrap().direct_input = Some(true);
    tab.requested_side_link_open = false;
    assert_eq!(tab.restart_blocker(false).unwrap().1, "side");
    tab.requested_side_link_open = true;
    tab.thread.as_mut().unwrap().source = None;
    assert!(tab.restart_blocker(false).is_some());
}

#[test]
fn a_new_session_becomes_reopenable_after_its_own_saved_turn() {
    let mut tab = BrowserTab {
        requested_idle_restart: true,
        home: Some(PathBuf::from("/work")),
        ..Default::default()
    };
    let thread = json!({"id":"created","cwd":"/work","ephemeral":false,"path":"/work/chat.jsonl","canAcceptDirectInput":true});
    client_message(
        r#"{"id":1,"method":"thread/start","params":{}}"#,
        &mut tab,
        "/work",
    )
    .unwrap();
    assert_eq!(tab.restart_blocker(false).unwrap().1, "opening");
    forward_daemon(
        &json!({"id":1,"result":{"thread":thread}}).to_string(),
        &mut tab,
    );
    assert_eq!(tab.restart_blocker(false).unwrap().1, "unsaved");
    for id in ["other", "created"] {
        forward_daemon(
            &json!({"method":"turn/completed","params":{"threadId":id}}).to_string(),
            &mut tab,
        );
        assert_eq!(tab.restart_blocker(false).is_none(), id == "created");
    }
    assert_eq!(tab.restart_blocker(true).unwrap().1, "side");
    client_message(
        r#"{"id":2,"method":"thread/start","params":{}}"#,
        &mut tab,
        "/work",
    )
    .unwrap();
    assert_eq!(tab.restart_blocker(false).unwrap().1, "opening");
    forward_daemon(
        &json!({"id":2,"result":{"thread":thread}}).to_string(),
        &mut tab,
    );
    assert_eq!(tab.restart_blocker(false).unwrap().1, "unsaved");
}

#[cfg(unix)]
#[tokio::test]
async fn initializing_tab_rechecks_once_and_catalog_refresh_keeps_its_vote() -> anyhow::Result<()> {
    let home = tempfile::tempdir()?;
    let socket = home.path().join("restart.sock");
    let daemon = tokio::net::UnixListener::bind(&socket)?;
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await?;
    let addr = listener.local_addr()?;
    let state = Arc::new(WebState::new(
        &socket,
        addr.port(),
        TEST_TOKEN,
        home.path(),
        home.path(),
    )?);
    tokio::spawn(axum::serve(listener, routes(Arc::clone(&state))).into_future());
    let (mut client, mut peer) = tokio::try_join!(tab(addr), async {
        let (stream, _) = daemon.accept().await?;
        anyhow::Ok(tokio_tungstenite::accept_async(stream).await?)
    })?;
    client
        .send(DaemonMessage::text(
            json!({"id":1,"method":"initialize","params":{"webIdleRestart":true}}).to_string(),
        ))
        .await?;
    assert_eq!(next(&mut peer).await?["method"], "initialize");
    assert_eq!(
        state
            .restart_if_idle(true, |_| {}, std::future::pending())
            .await,
        Err("a browser connection is initializing")
    );
    peer.send(DaemonMessage::text(
        json!({"id":1,"result":{"codexHome":home.path()}}).to_string(),
    ))
    .await?;
    assert_eq!(next(&mut client).await?["id"], 1);
    tokio::time::timeout(Duration::from_secs(2), state.restart_retry.notified()).await?;
    let round = 123;
    let (voter, mut votes) = tokio::sync::mpsc::unbounded_channel();
    state
        .restarts
        .send(Restart::Check(round, voter))
        .ok()
        .context("connected tab")?;
    assert_eq!(next(&mut client).await?["method"], "web/restart/check");
    let refreshes = [
        (2, "thread/list"),
        (3, "thread/list"),
        (4, "thread/loaded/list"),
    ];
    for (id, method) in refreshes {
        client
            .send(DaemonMessage::text(
                json!({"id":id,"method":method,"params":{}}).to_string(),
            ))
            .await?;
        assert_eq!(next(&mut peer).await?["method"], method);
    }
    client
        .send(DaemonMessage::text(
            json!({"id":2,"method":"thread/list","params":{}}).to_string(),
        ))
        .await?;
    assert_eq!(next(&mut client).await?["error"]["code"], -32600);
    for (id, _) in refreshes {
        peer.send(DaemonMessage::text(
            json!({"id":id,"result":{"data":[],"nextCursor":null}}).to_string(),
        ))
        .await?;
        assert_eq!(next(&mut client).await?["id"], id);
    }
    client
        .send(DaemonMessage::text(
            json!({"method":"web/restart/vote","params":{"round":round,"ready":true}}).to_string(),
        ))
        .await?;
    assert_eq!(
        tokio::time::timeout(Duration::from_secs(2), votes.recv()).await?,
        Some(Ok(()))
    );
    client
        .send(DaemonMessage::text(
            json!({"id":2,"method":"thread/list","params":{}}).to_string(),
        ))
        .await?;
    assert_eq!(next(&mut peer).await?["id"], 2);
    peer.send(DaemonMessage::text(
        json!({"id":2,"error":{"code":-32603,"message":"Fixture unavailable"}}).to_string(),
    ))
    .await?;
    assert_eq!(next(&mut client).await?["error"]["code"], -32603);
    state
        .restarts
        .send(Restart::Close(round))
        .ok()
        .context("connected tab")?;
    assert_eq!(next(&mut client).await?["method"], "web/restart/close");
    Ok(())
}

#[cfg(target_os = "linux")]
#[tokio::test]
async fn writer_close_rechecks_the_lease_when_the_lock_file_remains() -> anyhow::Result<()> {
    let dir = tempfile::tempdir()?;
    let locks = Arc::new(codex_rollout::WriterLockCoordinator::new(dir.path()));
    let id = ThreadId::new();
    let path = locks.lock_path(id);
    let owner = locks.acquire(id)?;
    let wait = wait_for_writer_close(dir.path(), id);
    tokio::pin!(wait);
    assert!(
        tokio::time::timeout(Duration::from_millis(50), &mut wait)
            .await
            .is_err()
    );
    assert_eq!(
        locks.acquire(id).err().unwrap().kind(),
        std::io::ErrorKind::WouldBlock
    );
    assert!(
        tokio::time::timeout(Duration::from_millis(50), &mut wait)
            .await
            .is_err()
    );
    let coordination = std::fs::File::open(path.parent().unwrap().join(".coordination.lock"))?;
    coordination.lock_shared()?;
    drop(owner);
    assert!(path.exists());
    drop(coordination);
    tokio::time::timeout(Duration::from_secs(2), &mut wait).await??;
    tokio::time::timeout(
        Duration::from_secs(2),
        wait_for_writer_close(dir.path(), id),
    )
    .await??;
    Ok(())
}

#[tokio::test]
async fn fallback_writer_watch_detects_release_without_a_directory_change() -> anyhow::Result<()> {
    let dir = tempfile::tempdir()?;
    let locks = Arc::new(codex_rollout::WriterLockCoordinator::new(dir.path()));
    let id = ThreadId::new();
    let path = locks.lock_path(id);
    let owner = locks.acquire(id)?;
    let wait = poll_writer_release(dir.path(), id);
    tokio::pin!(wait);
    assert!(
        tokio::time::timeout(Duration::from_millis(50), &mut wait)
            .await
            .is_err()
    );

    let coordination = std::fs::File::open(path.parent().unwrap().join(".coordination.lock"))?;
    coordination.lock_shared()?;
    drop(owner);
    drop(coordination);
    assert!(path.exists());
    tokio::time::timeout(Duration::from_secs(3), wait).await??;
    assert!(path.exists());
    Ok(())
}

#[cfg(target_os = "linux")]
#[tokio::test]
async fn contended_tabs_share_only_a_pending_watch_for_the_same_home_and_thread()
-> anyhow::Result<()> {
    let dir = tempfile::tempdir()?;
    let home = dir.path();
    let state = WebState::new(&home.join("daemon.sock"), 8080, TEST_TOKEN, home, home)?;
    let locks = Arc::new(codex_rollout::WriterLockCoordinator::new(home));
    let id = ThreadId::new();
    let guard = locks.acquire(id)?;
    let first = state.watch_writer(home.into(), id);
    let second = state.watch_writer(home.into(), id);
    assert!(first.ptr_eq(&second));
    assert!(!first.ptr_eq(&state.watch_writer(home.join("other"), id)));
    assert!(!first.ptr_eq(&state.watch_writer(home.into(), ThreadId::new())));

    let slot = first.downgrade().unwrap();
    drop(first);
    assert!(slot.upgrade().is_some());
    drop(second);
    assert!(slot.upgrade().is_none());

    let unpolled = state.watch_writer(home.into(), id);
    drop(guard);
    assert_eq!(unpolled.clone().await, Some(id));
    let _next_owner = locks.acquire(id)?;
    let next = state.watch_writer(home.into(), id);
    assert!(!next.ptr_eq(&unpolled));
    assert!(
        tokio::time::timeout(Duration::from_millis(50), next)
            .await
            .is_err()
    );
    Ok(())
}

#[test]
fn writer_watches_require_the_current_native_conflict() -> anyhow::Result<()> {
    let dir = tempfile::tempdir()?;
    let mut tab = BrowserTab {
        home: Some(dir.path().into()),
        received_message: true,
        ..Default::default()
    };
    let thread = ThreadId::new();
    let watch = |tab: &mut BrowserTab, id: ThreadId| {
        client_message(
            &json!({"method":"web/session/watchWriter","params":{"threadId":id}}).to_string(),
            tab,
            "/test",
        )
        .expect("valid notification")
    };
    assert!(watch(&mut tab, thread).is_none());
    for method in ["web/session/writerReleased", "web/session/writerWatch"] {
        assert!(!forward_daemon(
            &json!({"method":method,"params":{"threadId":thread}}).to_string(),
            &mut tab
        ));
    }
    for (n, message) in [
        "Other error".to_string(),
        format!("thread {thread} already has an active writer"),
    ]
    .into_iter()
    .enumerate()
    {
        client_message(
            &json!({"id":n,"method":"thread/resume","params":{"threadId":thread}}).to_string(),
            &mut tab,
            "/test",
        )
        .unwrap();
        assert!(forward_daemon(
            &json!({"id":n,"error":{"code":-32600,"message":message}}).to_string(),
            &mut tab
        ));
        let result = watch(&mut tab, thread);
        if n == 0 {
            assert!(result.is_none());
        } else {
            let Some(BrowserRequest::WatchWriter(id, home)) = result else {
                panic!("expected writer watch")
            };
            assert_eq!(id, thread);
            assert_eq!(home, dir.path());
        }
    }
    assert!(watch(&mut tab, ThreadId::new()).is_none());
    tab.invalidate_selection();
    assert!(watch(&mut tab, thread).is_none());
    Ok(())
}

#[test]
fn writer_retries_keep_only_the_verified_saved_selection() -> anyhow::Result<()> {
    let id = ThreadId::new().to_string();
    let conflict =
        json!({"code":-32600,"message":format!("thread {id} already has an active writer")});
    let metadata = |revision: &str| {
        json!({"id":3,"result":{
            "thread":{"id":id,"cwd":"/fixture","path":"/fixture/saved"},
            "readState":{"revision":revision,"firstUnread":{"type":"threadStart"}}
        }})
    };
    let send = |tab: &mut BrowserTab, method: &str, params: Value| {
        client_message(
            &json!({"id":3,"method":method,"params":params}).to_string(),
            tab,
            "/fixture",
        )
        .map_err(anyhow::Error::msg)
    };
    for outcome in [
        "conflict",
        "overload",
        "account",
        "different",
        "unavailable",
        "draining",
    ] {
        let mut tab = BrowserTab::default();
        let selected = json!({"threadId":id});
        send(&mut tab, "thread/resume", selected.clone())?;
        forward_daemon(&json!({"id":3,"error":conflict}).to_string(), &mut tab);
        assert!(!tab.owns_readable_thread(&id));
        send(&mut tab, "thread/read", selected.clone())?;
        forward_daemon(&metadata("saved").to_string(), &mut tab);
        assert!(tab.owns_readable_thread(&id));
        current_worktree::observe_read_page(
            &mut tab,
            r#"{"result":{"data":[{"id":"turn","status":"completed","items":[{"id":"command","type":"commandExecution","cwd":"/tree"}]}],"nextCursor":null}}"#,
        );

        let next = if outcome == "different" {
            ThreadId::new().to_string()
        } else {
            id.clone()
        };
        send(&mut tab, "thread/resume", json!({"threadId":next}))?;
        assert!(!tab.owns_readable_thread(&id));
        if outcome == "account" {
            forward_daemon(r#"{"method":"account/updated","params":{}}"#, &mut tab);
        }
        let error = match outcome {
            "overload" => json!({"code":-32001,"message":"Server overloaded"}),
            "unavailable" => json!({"code":-32600,"message":"Session unavailable"}),
            "draining" => {
                json!({"code":-32600,"message":"Server is draining","data":{"reason":"serverShuttingDown","queueDuringDrain":true}})
            }
            _ => {
                json!({"code":-32600,"message":format!("thread {next} already has an active writer")})
            }
        };
        forward_daemon(&json!({"id":3,"error":error}).to_string(), &mut tab);
        assert!(tab.permission_thread(&id).is_none());
        if matches!(outcome, "conflict" | "overload") {
            assert!(matches!(
                send(&mut tab, "web/worktree/list", selected.clone())?,
                Some(BrowserRequest::Worktree(_, _, _))
            ));
            assert!(tab.owns_readable_thread(&id));
            assert!(!tab.account_attached);
            assert!(!tab.worktree_commands.is_empty());
            assert_eq!(tab.read_state.as_ref().unwrap().revision, "saved");
            send(&mut tab, "thread/read", selected)?;
            forward_daemon(&metadata("refreshed").to_string(), &mut tab);
            assert_eq!(tab.read_state.unwrap().revision, "refreshed");
        } else {
            assert!(!tab.owns_readable_thread(&id));
            assert!(!tab.owns_readable_thread(&next));
            assert_eq!(tab.drain_queue_selection.is_some(), outcome == "draining");
            assert!(tab.read_state.is_none());
        }
    }
    Ok(())
}

#[tokio::test]
async fn browser_assets_report_the_same_revision_in_each_window() -> anyhow::Result<()> {
    let css = static_asset("/style.css".parse()?, HeaderMap::new()).await;
    let revision = css.headers()[UI_REVISION_HEADER].to_str()?;
    assert_eq!(revision.len(), 64);
    assert!(revision.bytes().all(|byte| byte.is_ascii_hexdigit()));
    let meta = format!(r#"name="codex-web-revision" content="{revision}""#);
    let urls = &ASSET_MANIFEST.urls;
    let hints = format!("<{}>; rel=preload; as=style", urls["/style.css"]);
    assert!(!css.headers().contains_key(header::LINK));
    for (location, entry_attr) in [
        ("/", "data-after-css"),
        ("/?open=browser", "data-after-css"),
        ("/?open=one&open=two", "data-after-css"),
        ("/?thread=example", "src"),
        ("/?open=browser&thread=example&side=chat", "src"),
        ("/?view=other", "src"),
        ("/?view=session", "src"),
        ("/?view=diff", "src"),
        ("/?view=file", "src"),
    ] {
        let response = static_asset(location.parse()?, HeaderMap::new()).await;
        let expected = match location {
            _ if entry_attr == "data-after-css" => {
                format!("<{}>; rel=preload; as=style", urls["/catalog.css"])
            }
            "/?view=file" => format!(
                "{hints}, <{}>; rel=preload; as=style, </file-preview.js>; rel=preload; as=script; crossorigin=anonymous",
                urls["/file-window.css"]
            ),
            "/?view=diff" => format!(
                "{hints}, </style.css?panel=viewer>; rel=preload; as=style, <{}>; rel=preload; as=script; crossorigin=anonymous, </patch-view.js>; rel=preload; as=script; crossorigin=anonymous",
                urls["/diff-panel.js"]
            ),
            _ => hints.clone(),
        };
        assert_eq!(response.headers()[header::LINK], expected.as_str());
        let mut conditional = HeaderMap::new();
        conditional.insert(
            header::IF_NONE_MATCH,
            response.headers()[header::ETAG].clone(),
        );
        let cached = static_asset(location.parse()?, conditional).await;
        assert_eq!(cached.status(), StatusCode::NOT_MODIFIED);
        assert_eq!(cached.headers()[header::LINK], expected.as_str());
        let bytes = axum::body::to_bytes(response.into_body(), 1 << 20).await?;
        let html = std::str::from_utf8(&bytes)?;
        assert!(html.contains(&meta));
        assert!(html.contains(&format!(
            r#"<script id="browser-app" type="module" {entry_attr}="{}"></script>"#,
            urls["/app.js"]
        )));
        assert!(html.contains(&format!(
            r#"<meta name="codex-pinned-section" content="{PINNED_THREAD_SECTION_ID}" />"#
        )));
        assert_eq!(
            html.contains(r#"<link rel="preload" as="style" href="/style.css?panel=viewer">"#),
            location == "/?view=diff"
        );
        assert_eq!(
            html.contains(&format!(
                r#"<link id="file-window-style" rel="stylesheet" href="{}">"#,
                urls["/file-window.css"]
            )),
            location == "/?view=file"
        );
        for url in [
            ASSET_MANIFEST.urls["/diff-panel.js"].as_str(),
            "/patch-view.js",
        ] {
            assert_eq!(
                html.contains(&format!(r#"<link rel="modulepreload" href="{url}">"#)),
                location == "/?view=diff"
            );
        }
        assert_eq!(
            html.contains(r#"<link rel="modulepreload" href="/file-preview.js">"#),
            location == "/?view=file"
        );
    }
    Ok(())
}

#[test]
fn only_a_requested_supported_direct_opening_is_advertised() -> anyhow::Result<()> {
    let thread = "00000000-0000-4000-8000-000000000001";
    for (hint, version, expected) in [
        (
            json!({"threadId": thread, "preview": true}),
            "codex/0.181.0",
            true,
        ),
        (
            json!({"threadId": thread, "preview": false}),
            "codex/0.177.0",
            false,
        ),
        (
            json!({"threadId": "bad", "preview": true}),
            "codex/0.181.0",
            false,
        ),
        (Value::Null, "codex/0.181.0", false),
    ] {
        let mut tab = BrowserTab::default();
        let request = json!({"id":"init","method":"initialize","params":{
            "webSavedOpening":true,"webInitialOpening":hint}});
        let Ok(Some(BrowserRequest::Forward(forward))) =
            client_message(&request.to_string(), &mut tab, "/test")
        else {
            panic!("expected an initialize request");
        };
        assert!(!forward.contains("webInitialOpening"));
        let reply =
            json!({"id":"init","result":{"userAgent":version,"webInitialOpening":"ignored"}});
        let result: Value = serde_json::from_str(
            &browser_daemon_message(&reply.to_string(), &mut tab, true)
                .context("initialize reply")?,
        )?;
        assert_eq!(
            result["result"]["webInitialOpening"].as_str(),
            expected.then_some(thread)
        );
    }
    Ok(())
}

#[test]
fn initial_catalog_reads_require_a_request_and_supported_daemon() -> anyhow::Result<()> {
    for (requested, version, expect) in [
        (true, "codex/0.181.0", true),
        (false, "codex/0.181.0", false),
        (true, "codex/0.179.0", false),
    ] {
        let mut tab = BrowserTab::default();
        let request = json!({"id":1,"method":"initialize","params":{"webCatalogPages":requested}});
        let Ok(Some(BrowserRequest::Forward(message))) =
            client_message(&request.to_string(), &mut tab, "/test")
        else {
            panic!("expected an initialize request");
        };
        assert!(!message.contains("webCatalogPages"));
        let reply = json!({"id":1,"result":{"userAgent":version,"webCatalogPages":[{"method":"unexpected"}],"webBoundedCatalogPages":true}}).to_string();
        let result: Value = serde_json::from_str(
            &browser_daemon_message(&reply, &mut tab, true).context("initialize reply")?,
        )?;
        assert!(result["result"].get("webBoundedCatalogPages").is_none());
        assert_eq!(
            tab.requested_catalog_pages && tab.supports_catalog_boot(),
            expect
        );
        if expect {
            assert_eq!(result["result"]["webCatalogPages"], true);
            let pages = initial_catalog_pages();
            for page in &pages {
                assert_eq!(page.method, "thread/list");
                assert_eq!(page.params.as_ref().unwrap()["currentAccountOnly"], true);
            }
            assert_eq!(pages[0].params.as_ref().unwrap()["limit"], 26);
            assert_eq!(
                pages[1].params.as_ref().unwrap()["sectionId"],
                PINNED_THREAD_SECTION_ID
            );
        } else {
            assert!(result["result"].get("webCatalogPages").is_none());
        }
    }
    Ok(())
}

#[test]
fn bounded_catalog_pages_are_scoped_to_the_negotiated_startup_read() -> anyhow::Result<()> {
    for (buffered, prefix, matching, gzip) in [
        (true, false, true, false),
        (true, false, true, true),
        (false, true, true, false),
        (true, true, true, true),
        (false, false, true, false),
        (true, false, false, true),
        (false, true, false, true),
    ] {
        let mut tab = BrowserTab::default();
        let init = json!({"id":1,"method":"initialize","params":{
            "webCatalogPages":true, "webBoundedCatalogPages":buffered,
            "webCatalogPagePrefix":prefix, "webCatalogGzip":gzip
        }});
        let Ok(Some(BrowserRequest::Forward(to_daemon))) =
            client_message(&init.to_string(), &mut tab, "/test")
        else {
            panic!("expected initialize");
        };
        assert!(!to_daemon.contains("webBoundedCatalogPages"));
        assert!(!to_daemon.contains("webCatalogPagePrefix"));
        tab.matching_daemon_build = matching;
        for mut first in initial_catalog_pages() {
            let mut ordinary = first.clone();
            tab.prepare_boot_catalog_page(&mut first)
                .map_err(anyhow::Error::msg)?;
            tab.prepare_request(&mut ordinary)
                .map_err(anyhow::Error::msg)?;
            let bounded = (buffered || prefix) && matching;
            assert_eq!(
                first.method == "thread/list/compressed",
                bounded || (matching && gzip)
            );
            let params = first.params.unwrap();
            assert_eq!(params.get("maxPageBytes").is_some(), bounded);
            assert_eq!(params["allowGzip"].as_bool(), bounded.then_some(gzip));
            assert_eq!(
                params["allowOversizedFirstPage"].as_bool(),
                (matching && prefix && !buffered).then_some(true)
            );
            assert!(ordinary.params.unwrap().get("maxPageBytes").is_none());
        }
    }
    Ok(())
}

#[tokio::test]
async fn document_pins_its_stylesheet_and_module_graph() -> anyhow::Result<()> {
    let dir = tempfile::tempdir()?;
    let addr = start_web(&dir.path().join("unused.sock")).await?;
    let client = reqwest::Client::builder().no_proxy().no_gzip().build()?;
    let get = |path: &str| client.get(format!("http://{addr}{path}"));
    let document = get("/").send().await?;
    let csp = document.headers()[header::CONTENT_SECURITY_POLICY]
        .to_str()?
        .to_owned();
    let html = document.text().await?;
    let (boot, after_boot) = html
        .split_once("<script>")
        .context("boot script")?
        .1
        .split_once("</script>")
        .context("boot script end")?;
    let style = format!(
        r#"<link rel="stylesheet" href="{}" data-deferred-css="{}" data-full-css="{}" />"#,
        ASSET_MANIFEST.urls["/catalog.css"],
        ASSET_MANIFEST.urls["/catalog-styles.json"],
        ASSET_MANIFEST.urls["/style.css"]
    );
    let (_, after_style) = after_boot
        .split_once(&style)
        .context("stylesheet after boot")?;
    let (map, entry) = after_style
        .split_once(r#"<script type="importmap">"#)
        .context("import map after stylesheet")?
        .1
        .split_once("</script>")
        .context("import map end")?;
    let app = format!(
        r#"<script id="browser-app" type="module" data-after-css="{}"></script>"#,
        ASSET_MANIFEST.urls["/app.js"]
    );
    let preloads = entry
        .split_once(&app)
        .context("deferred entry after import map")?
        .1
        .trim_start()
        .strip_prefix(r#"<template id="startup-modules">"#)
        .and_then(|tail| tail.split_once("</template>"))
        .context("inert startup module hints")?
        .0;
    let hash = STANDARD.encode(Sha256::digest(map));
    let boot_hash = STANDARD.encode(Sha256::digest(boot));
    assert!(csp.contains(&format!(
        "script-src 'self' 'sha256-{hash}' 'sha256-{boot_hash}';"
    )));
    let map: Value = serde_json::from_str(map)?;
    let imports = map["imports"].as_object().context("module imports")?;
    assert_eq!(imports.len(), 2 * JS_MODULES.len());
    // Follow the ES module graph from the entry point, including multiline named imports.
    let mut pending = vec!["/app.js"];
    let mut startup = HashSet::new();
    while let Some(path) = pending.pop() {
        if !startup.insert(path) {
            continue;
        }
        let (_, body) = JS_MODULES
            .iter()
            .find(|(name, _)| *name == path)
            .context(path)?;
        for name in body.lines().filter_map(|line| {
            let (_, specifier) = line.rsplit_once(r#" from "./"#)?;
            specifier.strip_suffix(r#"";"#)
        }) {
            let (path, _) = JS_MODULES
                .iter()
                .find(|(path, _)| path.strip_prefix('/') == Some(name))
                .context("bundled dependency")?;
            pending.push(path);
        }
    }
    startup.remove("/app.js");
    assert_eq!(
        html.matches(r#"<link rel="modulepreload" "#).count(),
        startup.len()
    );
    for path in startup {
        let url = &ASSET_MANIFEST.urls[path];
        assert!(
            preloads.contains(&format!(
                r#"<link rel="modulepreload" fetchpriority="low" href="{url}">"#
            )),
            "{path}"
        );
    }
    let panel = get("/navigation.js?panel=resources").send().await?;
    assert_eq!(panel.status(), StatusCode::OK);
    assert_eq!(panel.headers()[header::CACHE_CONTROL], "private, no-cache");
    assert_eq!(panel.text().await?, include_str!("resource-details.js"));
    for (path, body) in JS_MODULES.iter().copied().chain([
        ("/style.css", STYLESHEET),
        ("/catalog.css", CATALOG_STYLESHEET),
        ("/catalog-styles.json", DEFERRED_CATALOG_STYLES),
        ("/terminal.css", TERMINAL_STYLESHEET),
        ("/viewer.css", VIEWER_STYLESHEET),
        ("/file-window.css", FILE_WINDOW_STYLESHEET),
    ]) {
        let digest = format!("{:x}", Sha256::digest(body.as_bytes()));
        let name = path.trim_start_matches('/');
        let url = format!("/assets/{digest}-{name}");
        if path.ends_with(".js") {
            let expected = match path {
                "/decision-inbox.js"
                | "/directory-picker.js"
                | "/file-preview.js"
                | "/patch-view.js"
                | "/session-finder.js"
                | "/statusline.js"
                | "/terminal-output.js" => path,
                "/resource-details.js" => "/navigation.js?panel=resources",
                "/workspace-terminal.js" => "/assets/workspace-terminal.js",
                "/xterm.js" | "/xterm-fit.js" | "/xterm-search.js" => path,
                _ => &url,
            };
            assert_eq!(imports[&format!("/assets{path}")], expected);
            assert_eq!(imports[path], expected);
        } else {
            assert_eq!(
                html.contains(&format!(r#"href="{url}""#)),
                path == "/catalog.css"
            );
        }
        let response = get(&url).send().await?;
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(
            response.headers()[header::CACHE_CONTROL],
            "private, max-age=31536000, immutable"
        );
        assert_eq!(response.bytes().await?.as_ref(), body.as_bytes());
    }
    for selector in [
        ".appearance fieldset",
        ".composer-picker-heading",
        "#recorded-image[open]",
        ".mcp-servers",
        ".pin-destination {",
        "#model-trial-name",
    ] {
        assert!(!CATALOG_STYLESHEET.contains(selector), "{selector}");
        assert!(DEFERRED_CATALOG_STYLES.contains(selector), "{selector}");
    }
    for selector in [
        ".catalog-preview-body",
        ".directory-field-row",
        "#dialog-body {",
    ] {
        assert!(CATALOG_STYLESHEET.contains(selector), "{selector}");
    }
    let mut catalog = CATALOG_STYLESHEET.split("@media all {}\n");
    let mut full = String::from(catalog.next().context("first catalog section")?);
    for section in serde_json::from_str::<Vec<String>>(DEFERRED_CATALOG_STYLES)? {
        full.push_str(&section);
        full.push_str(catalog.next().context("deferred catalog section")?);
    }
    assert_eq!(catalog.next(), None);
    assert_eq!(full, STYLESHEET);
    assert!(FILE_WINDOW_STYLESHEET.contains("#file-preview[open]"));
    assert!(FILE_WINDOW_STYLESHEET.contains(".viewer-wrap"));
    assert!(!FILE_WINDOW_STYLESHEET.contains(".diff-patch"));
    let viewer = get("/style.css?panel=viewer").send().await?;
    assert_eq!(viewer.text().await?, VIEWER_STYLESHEET);
    for selector in ["#file-preview[open]", ".diff-panel-header"] {
        assert!(VIEWER_STYLESHEET.contains(selector));
        assert!(!STYLESHEET.contains(selector));
    }
    for selector in [
        "#recorded-image[open]",
        ".attachment-opener",
        ".tool-token-deletion",
    ] {
        assert!(STYLESHEET.contains(selector));
    }
    assert!(!STYLESHEET.contains(".xterm .xterm-helpers"));
    let terminal = get("/style.css?panel=terminal").send().await?;
    assert_eq!(terminal.text().await?, TERMINAL_STYLESHEET);
    assert!(TERMINAL_STYLESHEET.contains(".xterm .xterm-helpers"));
    let app = &ASSET_MANIFEST.urls["/app.js"];
    let query = get(&format!("{app}?thread=example"))
        .header(header::IF_NONE_MATCH, "*")
        .send()
        .await?;
    assert_eq!(query.status(), StatusCode::OK);
    assert_eq!(query.headers()[header::CACHE_CONTROL], "no-store");
    assert!(!query.headers().contains_key(header::ETAG));
    let expired = get(&format!("/assets/{}-app.js", "0".repeat(64)))
        .send()
        .await?;
    assert_eq!(expired.status(), StatusCode::GONE);
    assert_eq!(expired.headers()[header::CACHE_CONTROL], "no-store");
    assert!(expired.bytes().await?.is_empty());
    Ok(())
}

#[tokio::test]
async fn serves_javascript_modules_at_their_exact_paths() -> anyhow::Result<()> {
    for (path, contents) in [
        (
            "/device-pins.js",
            include_bytes!("device-pins.js").as_slice(),
        ),
        (
            "/copy-markdown.js",
            include_bytes!("copy-markdown.js").as_slice(),
        ),
        (
            "/file-citations.js",
            include_bytes!("file-citations.js").as_slice(),
        ),
        (
            "/file-preview.js",
            include_bytes!("file-preview.js").as_slice(),
        ),
        ("/diff-patch.js", include_bytes!("patch-view.js").as_slice()),
        ("/patch-view.js", include_bytes!("patch-view.js").as_slice()),
        ("/questions.js", include_bytes!("questions.js").as_slice()),
        (
            "/terminal-panel.js",
            include_bytes!("terminal-panel.js").as_slice(),
        ),
        (
            "/assets/workspace-terminal.js",
            include_bytes!("workspace-terminal.js").as_slice(),
        ),
        ("/xterm.js", include_bytes!("xterm.js").as_slice()),
        ("/xterm-fit.js", include_bytes!("xterm-fit.js").as_slice()),
        (
            "/xterm-search.js",
            include_bytes!("xterm-search.js").as_slice(),
        ),
        (
            "/tool-syntax.js",
            include_bytes!("tool-syntax.js").as_slice(),
        ),
    ] {
        let response = static_asset(path.parse()?, HeaderMap::new()).await;
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(
            response.headers()[header::CONTENT_TYPE],
            "text/javascript; charset=utf-8"
        );
        let bytes = axum::body::to_bytes(response.into_body(), 1 << 20).await?;
        assert_eq!(bytes.as_ref(), contents);
        assert_eq!(
            static_asset(format!("{path}.map").parse()?, HeaderMap::new())
                .await
                .status(),
            StatusCode::NOT_FOUND
        );
    }
    Ok(())
}

#[tokio::test]
async fn detached_windows_are_marked_before_scripts_load() -> anyhow::Result<()> {
    for (url, session, diff) in [
        ("/?thread=one", false, false),
        ("/?view=other", false, false),
        ("/?thread=one&diff=", false, false),
        ("/?view=session", true, false),
        (
            "/?open=1&thread=one&diff=src%2Fa.rs&view=session",
            true,
            false,
        ),
        ("/?view=diff&thread=one&diff=", true, true),
        (
            "/?open=1&thread=one&diff=src%2Fa.rs&turn=t1&view=diff",
            true,
            true,
        ),
        ("/?view=diff", true, true),
    ] {
        let response = static_asset(url.parse()?, HeaderMap::new()).await;
        let bytes = axum::body::to_bytes(response.into_body(), 1 << 20).await?;
        let html = std::str::from_utf8(&bytes)?;
        let root = html
            .split_once("<html ")
            .context("HTML root")?
            .1
            .split_once('>')
            .context("HTML attributes")?
            .0;
        assert_eq!(
            root.split_whitespace().any(|a| a == "data-session-window"),
            session,
            "{url}"
        );
        assert_eq!(
            root.split_whitespace().any(|a| a == "data-diff-window"),
            diff,
            "{url}"
        );
    }
    Ok(())
}

#[test]
fn negotiates_encodings_for_embedded_assets() {
    use AssetEncoding::Brotli;
    use AssetEncoding::Gzip;
    use AssetEncoding::Identity;

    let cases: &[(&[&str], Option<AssetEncoding>)] = &[
        (&[], Some(Identity)),
        (&[""], Some(Identity)),
        (&["br, deflate"], Some(Brotli)),
        (&["identity"], Some(Identity)),
        (&["br, GZip"], Some(Brotli)),
        (&["x-gzip"], Some(Gzip)),
        (&["gzip;q=0.001"], Some(Gzip)),
        (&["gzip;q=0.5, identity;q=0.8"], Some(Identity)),
        (&["gzip;q=0.500", "identity;Q=0.5"], Some(Gzip)),
        (&["gzip;q=1.000", "IDENTITY;q=0"], Some(Gzip)),
        (&["gzip;q=0", "br, *;q=1"], Some(Brotli)),
        (&[" gzip ; Q=0.000, gzip "], Some(Identity)),
        (&["gzip", "GZIP;q=0"], Some(Identity)),
        (&["*;q=0", "gzip;q=0.3"], Some(Gzip)),
        (&["*;q=0", "identity;q=1"], Some(Identity)),
        (&["*", "gzip;q=0"], Some(Brotli)),
        (&["*, identity;q=0"], Some(Brotli)),
        (&["*;q=0"], None),
        (&["identity;q=0, gzip;q=0, br"], Some(Brotli)),
        (&["identity;q=0"], None),
        (&["gzip;q=1.1", "identity"], Some(Identity)),
        (&["gzip;q=0.1000, *;q=1"], Some(Brotli)),
    ];
    for &(fields, expected) in cases {
        let mut headers = HeaderMap::new();
        for &field in fields {
            headers.append(header::ACCEPT_ENCODING, HeaderValue::from_static(field));
        }
        assert_eq!(asset_encoding(&headers), expected, "{fields:?}");
    }

    use AssetEncoding::Zstd;
    for (field, expected) in [
        ("gzip, deflate, br, zstd", Some(Brotli)),
        ("BR;q=0.8, zstd", Some(Zstd)),
        ("br;q=0.8, gzip", Some(Gzip)),
        ("br;q=0.8, identity", Some(Identity)),
        ("br;q=0, *;q=1", Some(Zstd)),
        ("*;q=0, br;q=0.9", Some(Brotli)),
        ("*;q=0, br, BR;q=0", None),
        ("gzip, zsTD;q=0.9", Some(Gzip)),
        ("zstd;q=0.3, identity;q=0.8", Some(Identity)),
        ("zstd;q=0, *;q=0.5", Some(Brotli)),
        ("gzip;q=0, *;q=0.5", Some(Brotli)),
        ("*;q=0, zstd;q=0.9", Some(Zstd)),
        ("*;q=0, zstd, ZSTD;q=0", None),
        ("zstd;q=0.0001, gzip", Some(Gzip)),
        ("zstd;q=0, gzip;q=0, identity;q=0", None),
    ] {
        let mut headers = HeaderMap::new();
        headers.insert(header::ACCEPT_ENCODING, HeaderValue::from_static(field));
        assert_eq!(asset_encoding(&headers), expected, "{field}");
    }
}

#[tokio::test]
async fn gzip_decodes_to_each_original_asset_and_window() -> anyhow::Result<()> {
    use std::io::Read as _;

    let mut gzip = HeaderMap::new();
    gzip.insert(header::ACCEPT_ENCODING, HeaderValue::from_static("gzip"));
    let mut locations = vec![
        "/",
        "/?instant=one&view=session",
        "/?view=diff",
        "/?view=file",
        "/?view=unrecognized",
        "/?another=tab&view=session",
        "/style.css",
        "/style.css?panel=terminal",
        "/style.css?panel=viewer",
    ];
    locations.extend(JS_MODULES.iter().map(|&(path, _)| path));
    for location in locations {
        let identity = static_asset(location.parse()?, HeaderMap::new()).await;
        let compressed = static_asset(location.parse()?, gzip.clone()).await;
        assert_eq!(identity.status(), StatusCode::OK);
        assert_eq!(compressed.status(), StatusCode::OK);
        assert_eq!(identity.headers()[header::VARY], "Accept-Encoding");
        assert_eq!(compressed.headers()[header::VARY], "Accept-Encoding");
        assert!(identity.headers().get(header::CONTENT_ENCODING).is_none());
        assert_eq!(compressed.headers()[header::CONTENT_ENCODING], "gzip");
        assert_eq!(
            identity.headers()[header::CONTENT_TYPE],
            compressed.headers()[header::CONTENT_TYPE]
        );
        let plain = axum::body::to_bytes(identity.into_body(), 1 << 20).await?;
        let bytes = axum::body::to_bytes(compressed.into_body(), 1 << 20).await?;
        assert!(bytes.len() < plain.len(), "{location}");
        let mut decoded = Vec::new();
        flate2::read::GzDecoder::new(bytes.as_ref()).read_to_end(&mut decoded)?;
        assert_eq!(decoded.as_slice(), plain.as_ref(), "{location}");
    }
    Ok(())
}

#[tokio::test]
async fn bundled_encodings_use_the_original_asset_and_distinct_validators() -> anyhow::Result<()> {
    let documents = [
        "/",
        "/?view=session",
        "/?view=diff",
        "/?view=file",
        "/?thread=example",
    ];
    let mut assets = JS_MODULES
        .iter()
        .copied()
        .chain([
            ("/style.css", STYLESHEET),
            ("/terminal.css", TERMINAL_STYLESHEET),
            ("/viewer.css", VIEWER_STYLESHEET),
            ("/file-window.css", FILE_WINDOW_STYLESHEET),
        ])
        .map(|(path, plain)| (ASSET_MANIFEST.urls[path].as_str(), plain.as_bytes()))
        .collect::<Vec<_>>();
    assets.extend(
        documents
            .into_iter()
            .zip(HTML_ASSETS.iter().map(|view| view.body.0)),
    );
    for (path, plain) in assets {
        let uri = path.parse::<http::Uri>()?;
        let mut headers = HeaderMap::new();
        headers.insert(
            header::ACCEPT_ENCODING,
            HeaderValue::from_static("gzip, zstd"),
        );
        let compressed = static_asset(uri.clone(), headers.clone()).await;
        assert_eq!(compressed.status(), StatusCode::OK);
        assert_eq!(compressed.headers()[header::CONTENT_ENCODING], "zstd");
        let etag = compressed.headers()[header::ETAG].clone();
        let bytes = axum::body::to_bytes(compressed.into_body(), 1 << 20).await?;
        assert_eq!(etag.to_str()?, format!(r#""{:x}""#, Sha256::digest(&bytes)));
        assert_eq!(zstd::stream::decode_all(bytes.as_ref())?, plain);
        headers.insert(header::IF_NONE_MATCH, etag.clone());
        assert_eq!(
            static_asset(uri.clone(), headers.clone()).await.status(),
            StatusCode::NOT_MODIFIED
        );
        headers.insert(header::ACCEPT_ENCODING, HeaderValue::from_static("br"));
        headers.insert(header::IF_NONE_MATCH, etag.clone());
        let br = static_asset(uri.clone(), headers.clone()).await;
        assert_eq!(br.status(), StatusCode::OK);
        assert_eq!(br.headers()[header::CONTENT_ENCODING], "br");
        let br_etag = br.headers()[header::ETAG].clone();
        assert_ne!(br_etag, etag);
        let bytes = axum::body::to_bytes(br.into_body(), 1 << 20).await?;
        assert_eq!(
            br_etag.to_str()?,
            format!(r#""{:x}""#, Sha256::digest(&bytes))
        );
        let mut restored = Vec::new();
        brotli::BrotliDecompress(&mut bytes.as_ref(), &mut restored)?;
        assert_eq!(restored, plain, "{path}");
        headers.insert(header::IF_NONE_MATCH, br_etag.clone());
        let unchanged = static_asset(uri.clone(), headers.clone()).await;
        assert_eq!(unchanged.status(), StatusCode::NOT_MODIFIED);
        assert_eq!(unchanged.headers()[header::CONTENT_ENCODING], "br");
        headers.insert(header::IF_NONE_MATCH, etag.clone());
        headers.insert(header::ACCEPT_ENCODING, HeaderValue::from_static("gzip"));
        let gz = static_asset(uri.clone(), headers.clone()).await;
        assert_eq!(gz.status(), StatusCode::OK);
        assert_ne!(gz.headers()[header::ETAG], etag);
        headers.remove(header::IF_NONE_MATCH);
        headers.insert(header::IF_MATCH, etag);
        assert_eq!(
            static_asset(uri, headers).await.status(),
            StatusCode::PRECONDITION_FAILED
        );
    }
    Ok(())
}

#[test]
fn matches_strong_and_weak_validators_across_fields_and_quoted_lists() {
    let cases: &[(&[&str], bool, bool)] = &[
        (&[], false, false),
        (&["\"stale,tag\", W/\"asset\""], false, true),
        (&["\"stale\"", " \"asset\" , \"other\""], true, true),
        (&["*"], true, true),
        (&["*, \"stale\""], false, false),
        (&["*", "\"stale\""], false, false),
        (&["\"*,asset,more\"", "w/\"asset\"", "asset"], false, false),
    ];
    for &(fields, strong, weak) in cases {
        for (name, expected) in [(header::IF_MATCH, strong), (header::IF_NONE_MATCH, weak)] {
            let mut headers = HeaderMap::new();
            for &field in fields {
                headers.append(&name, HeaderValue::from_static(field));
            }
            assert_eq!(
                matches_etag(&headers, name, "\"asset\""),
                expected,
                "{fields:?}"
            );
        }
    }
}

#[tokio::test]
async fn revalidates_documents_and_query_free_bundled_assets() -> anyhow::Result<()> {
    let dir = tempfile::tempdir()?;
    let addr = start_web(&dir.path().join("unused.sock")).await?;
    let client = reqwest::Client::builder().no_proxy().no_gzip().build()?;
    for path in [
        "/",
        "/?thread=sample",
        "/?view=session&thread=sample",
        "/?view=diff&thread=sample",
        "/?view=file&file=notes.txt",
        "/app.js",
        "/style.css",
        "/style.css?panel=terminal",
        "/style.css?panel=viewer",
        ASSET_MANIFEST.urls["/app.js"].as_str(),
        ASSET_MANIFEST.urls["/style.css"].as_str(),
    ] {
        let cache = if path.starts_with("/assets/") {
            "private, max-age=31536000, immutable"
        } else {
            "private, no-cache"
        };
        let url = format!("http://{addr}{path}");
        let identity = client
            .get(&url)
            .header(header::ACCEPT_ENCODING, "identity")
            .send()
            .await?;
        let plain_tag = identity.headers()[header::ETAG].clone();
        assert_eq!(identity.headers()[header::CACHE_CONTROL], cache);
        assert_eq!(
            plain_tag.to_str()?,
            format!(r#""{:x}""#, Sha256::digest(identity.bytes().await?))
        );
        let gzip = client
            .get(&url)
            .header(header::ACCEPT_ENCODING, "gzip")
            .header(header::IF_NONE_MATCH, &plain_tag)
            .send()
            .await?;
        assert_eq!(gzip.status(), StatusCode::OK);
        let headers = gzip.headers().clone();
        let tag = headers[header::ETAG].to_str()?;
        let bytes = gzip.bytes().await?;
        assert_eq!(tag, format!(r#""{:x}""#, Sha256::digest(&bytes)));

        for method in [http::Method::GET, http::Method::HEAD] {
            let request = || {
                client
                    .request(method.clone(), &url)
                    .header(header::ACCEPT_ENCODING, "gzip")
            };
            let failed = request()
                .header(header::IF_MATCH, &plain_tag)
                .header(header::IF_NONE_MATCH, "*")
                .send()
                .await?;
            assert_eq!(failed.status(), StatusCode::PRECONDITION_FAILED);
            assert_eq!(failed.headers()[header::CACHE_CONTROL], "no-store");
            assert!(!failed.headers().contains_key(header::ETAG));
            assert!(failed.bytes().await?.is_empty());
            let same = request()
                .header(header::IF_MATCH, tag)
                .header(header::IF_NONE_MATCH, format!("W/{tag}"))
                .send()
                .await?;
            assert_eq!(same.status(), StatusCode::NOT_MODIFIED);
            assert_eq!(same.headers()[header::CACHE_CONTROL], cache);
            assert_eq!(same.headers()[header::VARY], "Accept-Encoding");
            assert_eq!(same.headers()[header::ETAG], tag);
            assert_eq!(same.headers()[header::CONTENT_ENCODING], "gzip");
            assert_eq!(
                same.headers().get(UI_REVISION_HEADER),
                headers.get(UI_REVISION_HEADER)
            );
            assert_eq!(
                same.headers()[header::CONTENT_SECURITY_POLICY],
                headers[header::CONTENT_SECURITY_POLICY]
            );
            if let Some(length) = same.headers().get(header::CONTENT_LENGTH) {
                assert_eq!(length.to_str()?.parse::<usize>()?, bytes.len());
            }
            assert!(same.bytes().await?.is_empty());
        }
    }
    for (path, encoding, status) in [
        ("/?view=file", "*;q=0", StatusCode::NOT_ACCEPTABLE),
        ("/app.js?thread=sample", "gzip", StatusCode::OK),
        ("/style.css?", "identity", StatusCode::OK),
        ("/missing.js", "identity", StatusCode::NOT_FOUND),
        ("/style.css", "*;q=0", StatusCode::NOT_ACCEPTABLE),
    ] {
        let response = client
            .get(format!("http://{addr}{path}"))
            .header(header::ACCEPT_ENCODING, encoding)
            .header(header::IF_NONE_MATCH, "*")
            .send()
            .await?;
        assert_eq!(response.status(), status, "{path}");
        assert_eq!(
            response.headers()[header::CACHE_CONTROL],
            "no-store",
            "{path}"
        );
        assert!(!response.headers().contains_key(header::ETAG), "{path}");
    }
    Ok(())
}

async fn start_web(socket: &Path) -> anyhow::Result<SocketAddr> {
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await?;
    let addr = listener.local_addr()?;
    let app = routes(Arc::new(WebState::new(
        socket,
        addr.port(),
        TEST_TOKEN,
        Path::new("/workspace"),
        socket.parent().context("test socket directory")?,
    )?));
    tokio::spawn(axum::serve(listener, app).into_future());
    Ok(addr)
}

#[cfg(unix)]
#[tokio::test]
async fn a_disconnected_browser_finishes_rolling_back_its_incomplete_side_fork()
-> anyhow::Result<()> {
    let dir = tempfile::tempdir()?;
    let socket = dir.path().join("side.sock");
    let source = tokio::net::UnixListener::bind(&socket)?;
    let parent = ThreadId::new();
    let child = ThreadId::new();
    let (reached, ready) = tokio::sync::oneshot::channel();
    let (abandon, abandoned) = tokio::sync::oneshot::channel();
    let home = dir.path().to_path_buf();
    let fake = tokio::spawn(async move {
        let (connection, _) = source.accept().await?;
        let mut primary = tokio_tungstenite::accept_async(connection).await?;
        let _primary = tokio::spawn(async move {
            while let Some(Ok(DaemonMessage::Text(message))) = primary.next().await {
                let q: Value = serde_json::from_str(&message)?;
                let result = match q["method"].as_str() {
                    Some("initialize") => json!({"codexHome":home}),
                    Some("thread/resume") => {
                        json!({"thread":{"id":parent,"cwd":"/fixture","canAcceptDirectInput":true}})
                    }
                    _ => continue,
                };
                primary
                    .send(DaemonMessage::text(
                        json!({"id":q["id"],"result":result}).to_string(),
                    ))
                    .await?;
            }
            anyhow::Ok(())
        });
        let (connection, _) = source.accept().await?;
        let mut side = tokio_tungstenite::accept_async(connection).await?;
        let mut gate = Some((reached, abandoned));
        while let Some(frame) = side.next().await {
            let msg: Value = serde_json::from_str(&frame?.into_text()?)?;
            let method = msg["method"].as_str().context("missing method")?;
            let reply = match method {
                "initialize" => json!({"result":{}}),
                "initialized" => continue,
                "thread/read" => {
                    json!({"result":{"thread":{"id":parent,"cwd":"/fixture","canAcceptDirectInput":true,"historyMode":"paginated"}}})
                }
                "experimentalFeature/list" => {
                    json!({"result":{"data":[{"name":"tui_workspace","enabled":true}]}})
                }
                "thread/list" => {
                    json!({"error":{"code":-32600,"message":"attachedToThreadId cannot be combined with parentThreadId or ancestorThreadId"}})
                }
                "config/read" => json!({"result":{"config":{}}}),
                "thread/fork" => {
                    json!({"result":{"thread":{"id":child,"forkedFromId":parent,"attachedToThreadId":parent,"threadSource":"tui_side_chat","ephemeral":false}}})
                }
                "thread/inject_items" => {
                    let (notify, released) = gate.take().context("repeated injection")?;
                    notify.send(()).ok();
                    released.await?;
                    json!({"error":{"code":-32603,"message":"fixture injection failure"}})
                }
                "thread/delete" => {
                    assert_eq!(msg["params"]["threadId"], child.to_string());
                    return anyhow::Ok(());
                }
                method => bail!("unexpected side RPC {method}"),
            };
            let mut reply = reply;
            reply["id"] = msg["id"].clone();
            side.send(DaemonMessage::text(reply.to_string())).await?;
        }
        bail!("side socket closed before rollback");
    });
    let addr = start_web(&socket).await?;
    let (mut tab, _) = connect_async(request(
        addr,
        &addr.to_string(),
        &format!("http://{addr}"),
        &format!("{PROTOCOL}, {TOKEN_PREFIX}{TEST_TOKEN}"),
    )?)
    .await?;
    for (id, method, params) in [
        (1, "initialize", json!({})),
        (2, "thread/resume", json!({"threadId":parent})),
    ] {
        tab.send(DaemonMessage::text(
            json!({"id":id,"method":method,"params":params}).to_string(),
        ))
        .await?;
        let reply: Value =
            serde_json::from_str(&tab.next().await.context("closed test tab")??.into_text()?)?;
        assert_eq!(reply["id"], id);
    }
    tab.send(DaemonMessage::text(json!({"id":3,"method":"web/sideConversation/open","params":{"threadId":parent,"mode":"new"}}).to_string())).await?;
    tokio::time::timeout(Duration::from_secs(3), ready).await??;
    tab.close(None).await?;
    // A completed close handshake proves the relay is gone before injection fails.
    let _ = tokio::time::timeout(Duration::from_secs(3), tab.next()).await?;
    abandon.send(()).ok();
    tokio::time::timeout(Duration::from_secs(3), fake).await???;
    Ok(())
}

fn request(
    addr: SocketAddr,
    host: &str,
    origin: &str,
    protocol: &str,
) -> anyhow::Result<http::Request<()>> {
    let mut req = format!("ws://{addr}/rpc").into_client_request()?;
    req.headers_mut().insert(header::HOST, host.parse()?);
    req.headers_mut().insert(header::ORIGIN, origin.parse()?);
    req.headers_mut()
        .insert(header::SEC_WEBSOCKET_PROTOCOL, protocol.parse()?);
    Ok(req)
}

#[test]
fn startup_subprotocol_negotiates_one_route() -> anyhow::Result<()> {
    let thread = "00000000-0000-4000-8000-000000000001";
    let parse = |protocol: &str| -> anyhow::Result<Option<Value>> {
        let mut headers = HeaderMap::new();
        headers.insert(header::SEC_WEBSOCKET_PROTOCOL, protocol.parse()?);
        Ok(startup_initialize(&headers)
            .map(|message| serde_json::from_str(&message))
            .transpose()?)
    };
    let startup = format!("{PROTOCOL}, {STARTUP_PROTOCOL}");
    let catalog = parse(&format!("{startup}, codex-route.catalog"))?.context("catalog")?;
    assert_eq!(catalog["id"], "web-boot-init");
    assert_eq!(catalog["method"], "initialize");
    assert_eq!(catalog["params"]["webCatalogPages"], true);
    assert_eq!(catalog["params"]["webRingingTerminalViews"], true);
    assert_eq!(catalog["params"]["webModelSummary"], true);
    assert!(catalog["params"].get("webBoundedCatalogPages").is_none());
    assert!(catalog["params"].get("webBinaryPromptFiles").is_none());
    let files = parse(&format!(
        "{startup}, codex-route.catalog, codex-binary-prompt-files"
    ))?
    .context("binary uploads")?;
    assert_eq!(files["params"]["webBinaryPromptFiles"], true);

    let bounded =
        parse(&format!("{startup}, codex-route.catalog-budget"))?.context("bounded catalog")?;
    assert_eq!(bounded["params"]["webCatalogPages"], true);
    assert_eq!(bounded["params"]["webBoundedCatalogPages"], true);
    let prefix =
        parse(&format!("{startup}, codex-route.catalog-prefix"))?.context("catalog prefix")?;
    assert_eq!(prefix["params"]["webCatalogPages"], true);
    assert_eq!(prefix["params"]["webCatalogPagePrefix"], true);
    assert!(prefix["params"].get("webBoundedCatalogPages").is_none());
    for (kind, preview) in [("session", true), ("turn", false)] {
        let params =
            parse(&format!("{startup}, codex-route.{kind}.{thread}"))?.context("direct")?;
        assert_eq!(
            params["params"]["webInitialOpening"],
            json!({"threadId":thread, "preview":preview})
        );
        assert_eq!(params["params"]["webSavedOpening"], true);
    }
    for value in [
        format!("{PROTOCOL}, codex-route.catalog"),
        format!("{startup}, codex-route.session.invalid"),
        format!("{startup}, codex-route.catalog, codex-route.session.{thread}"),
    ] {
        assert!(parse(&value)?.is_none());
    }
    Ok(())
}

#[tokio::test]
async fn upgrade_checks_host_origin_and_capability_before_contacting_the_daemon()
-> anyhow::Result<()> {
    let temp = tempfile::tempdir()?;
    let addr = start_web(&temp.path().join("absent.sock")).await?;
    let authority = addr.to_string();
    let origin = format!("http://{authority}");
    let good = format!("{PROTOCOL}, {TOKEN_PREFIX}{TEST_TOKEN}");
    for (host, site, proof, expected) in [
        (
            "example.invalid",
            origin.as_str(),
            good.as_str(),
            StatusCode::FORBIDDEN,
        ),
        (
            authority.as_str(),
            "http://example.invalid",
            good.as_str(),
            StatusCode::FORBIDDEN,
        ),
        (&authority, "null", &good, StatusCode::FORBIDDEN),
        (&authority, &origin, PROTOCOL, StatusCode::UNAUTHORIZED),
        (
            &authority,
            &origin,
            "codex-web, codex-token.incorrect",
            StatusCode::UNAUTHORIZED,
        ),
        (&authority, &origin, &good, StatusCode::SERVICE_UNAVAILABLE),
    ] {
        let Err(Error::Http(response)) = connect_async(request(addr, host, site, proof)?).await
        else {
            bail!("expected WebSocket handshake rejection")
        };
        assert_eq!(response.status(), expected);
    }
    Ok(())
}

#[cfg(unix)]
#[tokio::test]
async fn forwards_messages_on_the_existing_daemon_socket() -> anyhow::Result<()> {
    let reply =
        r#"{"id":3,"result":{"data":[{"preview":"account/updated in web-session-directory:"}]}}"#;
    let temp = tempfile::tempdir()?;
    let path = temp.path().join("test.sock");
    let source = tokio::net::UnixListener::bind(&path)?;
    let addr = start_web(&path).await?;
    let authority = addr.to_string();
    let fake = tokio::spawn(async move {
        let (client, _) = source.accept().await?;
        let mut daemon = tokio_tungstenite::accept_async(client).await?;
        let text = daemon
            .next()
            .await
            .context("browser closed")??
            .into_text()?;
        let request: Value = serde_json::from_str(&text)?;
        assert_eq!(request["method"], "thread/list");
        daemon
            .send(DaemonMessage::text(
                r#"{"id":"web-session-directory:closed","result":{}}"#,
            ))
            .await?;
        daemon.send(DaemonMessage::text(reply)).await?;
        anyhow::Ok(())
    });
    let (mut tab, upgrade) = connect_async(request(
        addr,
        &authority,
        &format!("http://{authority}"),
        &format!("{PROTOCOL}, {TOKEN_PREFIX}{TEST_TOKEN}"),
    )?)
    .await?;
    assert_eq!(upgrade.headers()[header::SEC_WEBSOCKET_PROTOCOL], PROTOCOL);
    tab.send(DaemonMessage::text(
        r#"{"id":3,"method":"thread/list","params":{}}"#,
    ))
    .await?;
    let response = tokio::time::timeout(Duration::from_secs(5), tab.next())
        .await?
        .context("bridge closed")??
        .into_text()?;
    assert_eq!(response.as_str(), reply);
    fake.await??;
    Ok(())
}

#[test]
fn host_resource_reads_are_local_and_accept_only_the_sample_cursor() {
    let mut tab = BrowserTab::default();
    let read = |params| json!({"id":1,"method":"web/resources/read","params":params}).to_string();
    assert!(matches!(
        client_message(&read(json!({})), &mut tab, "/fixture"),
        Ok(Some(BrowserRequest::HostResources(_, None)))
    ));
    assert!(matches!(
        client_message(&read(json!({"afterMs":42})), &mut tab, "/fixture"),
        Ok(Some(BrowserRequest::HostResources(_, Some(42))))
    ));
    for params in [
        json!({"path":"/other"}),
        json!({"afterMs":-1}),
        json!({"afterMs":"42"}),
    ] {
        assert!(client_message(&read(params), &mut tab, "/fixture").is_err());
    }
}

#[test]
fn process_rankings_accept_only_bounded_sort_and_filter_inputs() {
    let mut tab = BrowserTab::default();
    let message =
        |params| json!({"id":1,"method":"web/resources/processes","params":params}).to_string();
    assert!(matches!(
        client_message(&message(json!({})), &mut tab, "/fixture"),
        Ok(Some(BrowserRequest::Processes(_, processes::Sort::Cpu, q))) if q.is_empty()
    ));
    assert!(matches!(
        client_message(&message(json!({"sort":"disk","query":"loader"})), &mut tab, "/fixture"),
        Ok(Some(BrowserRequest::Processes(_, processes::Sort::Disk, q))) if q == "loader"
    ));
    for value in [
        json!({"sort":"other"}),
        json!({"query":123}),
        json!({"query":"a".repeat(129)}),
        json!({"pid":5}),
    ] {
        assert!(client_message(&message(value), &mut tab, "/fixture").is_err());
    }
}

#[test]
fn thread_quotas_require_a_supporting_daemon_and_the_current_loaded_owner() -> anyhow::Result<()> {
    let id = ThreadId::new().to_string();
    let other = ThreadId::new().to_string();
    let method = "account/rateLimits/read";
    let call = |tab: &mut BrowserTab, n: i64, method: &str, params: Value| {
        client_message(
            &json!({"id":n,"method":method,"params":params}).to_string(),
            tab,
            "/fixture",
        )
    };
    let attach = |tab: &mut BrowserTab, n: i64, thread: Value| -> anyhow::Result<()> {
        call(tab, n, "thread/resume", json!({"threadId":thread["id"]}))
            .map_err(anyhow::Error::msg)?;
        forward_daemon(&json!({"id":n,"result":{"thread":thread}}).to_string(), tab);
        Ok(())
    };
    let mut tab = BrowserTab::default();
    let scoped = json!({"threadId":id});
    assert!(call(&mut tab, 1, method, json!({})).is_ok());
    assert!(call(&mut tab, 1, method, scoped.clone()).is_err());
    attach(
        &mut tab,
        2,
        json!({"id":id,"cwd":"/fixture","canAcceptDirectInput":false}),
    )?;
    for old in [None, Some((0, 174, 0, true)), Some((0, 175, 0, false))] {
        tab.daemon_release = old;
        assert!(call(&mut tab, 3, method, scoped.clone()).is_err());
    }
    tab.daemon_release = Some((0, 175, 0, true));
    let Some(BrowserRequest::Forward(wire)) =
        call(&mut tab, 3, method, scoped.clone()).map_err(anyhow::Error::msg)?
    else {
        bail!("expected a scoped usage read")
    };
    assert_eq!(serde_json::from_str::<Value>(&wire)?["params"], scoped);
    for value in [
        json!({"threadId":other}),
        json!({"threadId":1}),
        json!({"threadId":null}),
        json!({"threadId":"anything"}),
        json!({"threadId":id,"supportsLunaReserve":true}),
        json!({"excludeResetCreditDetails":true}),
    ] {
        assert!(call(&mut tab, 4, method, value).is_err());
    }
    forward_daemon(
        r#"{"method":"account/updated","params":{"reason":"workspaceRoutingReady"}}"#,
        &mut tab,
    );
    assert!(call(&mut tab, 5, method, scoped.clone()).is_ok());
    forward_daemon(r#"{"method":"account/updated","params":{}}"#, &mut tab);
    assert!(call(&mut tab, 6, method, scoped.clone()).is_err());
    call(&mut tab, 7, "thread/resume", scoped.clone()).map_err(anyhow::Error::msg)?;
    forward_daemon(
        r#"{"id":7,"error":{"code":-32600,"message":"Another writer"}}"#,
        &mut tab,
    );
    call(&mut tab, 8, "thread/read", scoped.clone()).map_err(anyhow::Error::msg)?;
    forward_daemon(
        &json!({"id":8,"result":{"thread":{"id":id,"cwd":"/fixture"}}}).to_string(),
        &mut tab,
    );
    assert!(call(&mut tab, 9, method, scoped.clone()).is_err());
    attach(
        &mut tab,
        10,
        json!({"id":id,"cwd":"/fixture","attachedToThreadId":other,"threadSource":"tui_side_chat"}),
    )?;
    assert!(call(&mut tab, 11, method, scoped.clone()).is_ok());
    attach(
        &mut tab,
        12,
        json!({"id":id,"cwd":"/fixture","ephemeral":true}),
    )?;
    assert!(call(&mut tab, 13, method, scoped.clone()).is_err());
    tab.temporary_owner = Some((id, other));
    assert!(call(&mut tab, 14, method, scoped).is_ok());
    Ok(())
}

#[test]
fn account_header_can_read_quotas_without_enabling_billing_actions() -> anyhow::Result<()> {
    for params in [
        Value::Null,
        json!({}),
        json!({"supportsLunaReserve":true}),
        json!(1),
    ] {
        let request = json!({"id":1,"method":"account/rateLimits/read","params":params});
        let expected = params.is_null() || params == json!({});
        assert_eq!(
            allow_client_request(&serde_json::from_value(request)?),
            expected
        );
    }
    for method in [
        "account/read",
        "account/login/start",
        "account/rateLimitResetCredits/consume",
    ] {
        let request = json!({"id":1,"method":method,"params":{}});
        assert!(!allow_client_request(&serde_json::from_value(request)?));
    }
    Ok(())
}

fn attached_fork_tab(
    parent: &str,
    agent: &str,
    metadata: Value,
    flat_roots: Option<Value>,
) -> BrowserTab {
    let mut tab = BrowserTab::default();
    client_message(
        r#"{"id":1,"method":"initialize","params":{}}"#,
        &mut tab,
        "/fixture",
    )
    .unwrap();
    forward_daemon(
        &json!({"id":1,"result":{"userAgent":agent}}).to_string(),
        &mut tab,
    );
    client_message(
        &json!({"id":2,"method":"thread/resume","params":{"threadId":parent}}).to_string(),
        &mut tab,
        "/fixture",
    )
    .unwrap();
    let mut thread =
        json!({"id":parent,"cwd":"/fixture","ephemeral":false,"canAcceptDirectInput":true});
    thread
        .as_object_mut()
        .unwrap()
        .extend(metadata.as_object().unwrap().clone());
    let mut result = json!({"thread":thread});
    if let Some(roots) = flat_roots {
        result["runtimeWorkspaceRoots"] = roots;
    }
    forward_daemon(&json!({"id":2,"result":result}).to_string(), &mut tab);
    tab
}

#[test]
fn unsupported_worktree_history_does_not_block_session_attachment() -> anyhow::Result<()> {
    let id = ThreadId::new().to_string();
    for page in [json!({"data": "unrecognized"}), json!("older format")] {
        let mut tab = BrowserTab::default();
        client_message(
            &json!({"id": 1, "method": "thread/resume", "params": {"threadId": id}}).to_string(),
            &mut tab,
            "/fixture",
        )
        .map_err(anyhow::Error::msg)?;
        let reply = json!({"id": 1, "result": {
            "thread": {"id": id, "cwd": "/fixture", "canAcceptDirectInput": true},
            "initialTurnsPage": page,
        }});
        assert!(forward_daemon(&reply.to_string(), &mut tab));
        assert!(tab.owns_readable_thread(&id));
        assert!(tab.worktree_commands.is_empty());
    }
    Ok(())
}

#[test]
fn attached_session_reads_launch_settings_without_decoding_the_initial_page() -> anyhow::Result<()>
{
    let parent = ThreadId::new().to_string();
    let mut tab = BrowserTab::default();
    client_message(
        &json!({"id":1,"method":"thread/resume","params":{"threadId":parent}}).to_string(),
        &mut tab,
        "/fixture",
    )
    .map_err(anyhow::Error::msg)?;
    let mut wire = json!({"id":1,"result":{
        "thread":{"id":parent,"cwd":"/fixture","canAcceptDirectInput":true},
        "serviceTier":"priority","runtimeWorkspaceRoots":["/project/Inputs"],
        "initialTurnsPage":{"data":[{"items":[{"futureItemField":"value"}]}]}
    }})
    .to_string();
    // Unknown transcript fields can exceed the nesting limit for a materialized JSON value.
    wire = wire.replace(
        r#""value""#,
        &format!("{}0{}", "[".repeat(160), "]".repeat(160)),
    );
    assert!(forward_daemon(&wire, &mut tab));
    assert!(tab.worktree_commands.is_empty());
    let thread = tab.thread.expect("the verified session was attached");
    assert_eq!(thread.id, parent);
    assert_eq!(
        thread.side_settings.service_tier.as_deref(),
        Some("priority")
    );
    assert_eq!(
        thread.side_settings.runtime_workspace_roots,
        Some(vec!["/project/Inputs".to_owned()])
    );
    Ok(())
}

#[test]
fn forks_inherit_the_attached_daemons_local_workspace_folders() -> anyhow::Result<()> {
    let parent = ThreadId::new().to_string();
    let local = json!({"environmentId":"local","runtimeWorkspaceRoots":["/project/Inputs","/project/Reports"]});
    let remote = json!({"environmentId":"other","runtimeWorkspaceRoots":["/other/folder"]});
    let roots = json!(["/project/Inputs", "/project/Reports"]);
    let forward = |tab: &mut BrowserTab, params: Value| -> anyhow::Result<Value> {
        let message = json!({"id":3,"method":"thread/fork","params":params}).to_string();
        let Some(BrowserRequest::Forward(text)) =
            client_message(&message, tab, "/fixture").map_err(anyhow::Error::msg)?
        else {
            anyhow::bail!("Expected a forwarded fork");
        };
        Ok(serde_json::from_str::<Value>(&text)?["params"].clone())
    };
    let base = json!({"threadId":parent,"excludeTurns":true});
    for boundary in [None, Some("lastTurnId"), Some("beforeTurnId")] {
        let mut tab = attached_fork_tab(
            &parent,
            "codex/0.178.0",
            json!({"historyMode":"paginated","environments":[remote,local]}),
            Some(json!(["/other/folder"])),
        );
        let mut request = base.clone();
        if let Some(field) = boundary {
            request[field] = json!("saved-turn");
        }
        let mut expected = request.clone();
        expected["runtimeWorkspaceRoots"] = roots.clone();
        assert_eq!(forward(&mut tab, request)?, expected);
    }

    for (metadata, flat, expected) in [
        (json!({}), Some(roots.clone()), Some(roots.clone())),
        (
            json!({"environments":null}),
            Some(roots.clone()),
            Some(roots.clone()),
        ),
        (
            json!({"environments":[]}),
            Some(roots.clone()),
            Some(json!([])),
        ),
        (
            json!({"environments":[{"environmentId":"local","runtimeWorkspaceRoots":[]}]}),
            None,
            Some(json!([])),
        ),
        (
            json!({"environments":[remote]}),
            Some(json!(["/other/folder"])),
            None,
        ),
        (json!({}), None, None),
    ] {
        let mut tab = attached_fork_tab(&parent, "codex/0.178.0", metadata, flat);
        assert_eq!(
            forward(&mut tab, base.clone())?.get("runtimeWorkspaceRoots"),
            expected.as_ref()
        );
    }
    let note = |tab: &mut BrowserTab, owner: &str, settings: Value| {
        forward_daemon(&json!({"method":"thread/settings/updated","params":{"threadId":owner,"threadSettings":settings}}).to_string(),tab)
    };
    let mut tab = attached_fork_tab(
        &parent,
        "codex/0.178.0",
        json!({}),
        Some(json!(["/project/old"])),
    );
    note(&mut tab, &parent, json!({"environments":[local]}));
    note(&mut tab, "another-session", json!({"environments":[]}));
    assert_eq!(
        forward(&mut tab, base.clone())?["runtimeWorkspaceRoots"],
        roots
    );

    let mut tab = attached_fork_tab(&parent, "codex/0.178.0", json!({}), Some(roots.clone()));
    note(&mut tab, &parent, json!({"cwd":"/new/project"}));
    assert_eq!(forward(&mut tab, base.clone())?, base);

    let mut tab = attached_fork_tab(
        &parent,
        "codex/0.178.0",
        json!({"environments":[local]}),
        None,
    );
    let mut supplied = base.clone();
    supplied["runtimeWorkspaceRoots"] = json!(["/project/Inputs"]);
    assert!(forward(&mut tab, supplied).is_err());
    let other = json!({"threadId":ThreadId::new().to_string(),"excludeTurns":true});
    assert_eq!(forward(&mut tab, other.clone())?, other);

    let mut tab = attached_fork_tab(
        &parent,
        "codex/0.178.0",
        json!({"environments":[local,local]}),
        None,
    );
    assert!(forward(&mut tab, base.clone()).is_err());
    assert!(tab.permission_thread(&parent).is_some());
    let mut tab = attached_fork_tab(&parent, "codex/0.178.0", json!({}), Some(roots.clone()));
    note(&mut tab, &parent, json!({"runtimeWorkspaceRoots":[]}));
    assert_eq!(
        forward(&mut tab, base.clone())?["runtimeWorkspaceRoots"],
        json!([])
    );

    let mut tab = attached_fork_tab(
        &parent,
        "codex/0.178.0",
        json!({"environments":[local]}),
        Some(roots),
    );
    note(&mut tab, &parent, json!({"environments":null}));
    assert_eq!(forward(&mut tab, base.clone())?, base);

    let mut tab = attached_fork_tab(
        &parent,
        "codex/0.178.0",
        json!({"environments":[{"environmentId":"local"}]}),
        None,
    );
    assert!(forward(&mut tab, base).is_err());
    Ok(())
}

#[test]
fn bounded_forks_require_a_supported_daemon_and_the_current_writable_main_attachment() {
    let parent = ThreadId::new().to_string();
    let turn = "imported-turn-2";
    let fork = |tab: &mut BrowserTab, params| {
        client_message(
            &json!({"id":3,"method":"thread/fork","params":params}).to_string(),
            tab,
            "/fixture",
        )
    };
    let attached = |agent: &str, metadata: Value| attached_fork_tab(&parent, agent, metadata, None);
    let params = json!({"threadId":parent,"lastTurnId":turn,"excludeTurns":true});
    let before = json!({"threadId":parent,"beforeTurnId":turn,"excludeTurns":true});
    for (agent, mode, allowed) in [
        ("codex/0.144.6", "legacy", false),
        ("codex/0.145.0", "legacy", true),
        ("codex/0.145.0", "paginated", false),
        ("codex/0.146.0", "paginated", true),
    ] {
        assert_eq!(
            fork(
                &mut attached(agent, json!({"historyMode":mode})),
                before.clone()
            )
            .is_ok(),
            allowed,
        );
    }
    for bad in [Value::Null, json!(""), json!("turn\n")] {
        let mut invalid = before.clone();
        invalid["beforeTurnId"] = bad;
        assert!(fork(&mut attached("codex/0.177.4", json!({})), invalid).is_err());
    }
    for (agent, allowed) in [
        ("", false),
        ("codex/development", false),
        ("unversioned codex/0.174.0", false),
        ("/0.174.0", false),
        ("codex/0.142.5", false),
        ("codex/0.143.0-alpha.1", false),
        ("codex/0.143.0 (Linux)", true),
        ("codex/0.170.0", true),
    ] {
        let mut tab = attached(agent, json!({}));
        let result = fork(&mut tab, params.clone());
        if allowed {
            let Ok(Some(BrowserRequest::Forward(text))) = result else {
                panic!("{agent}")
            };
            assert_eq!(
                serde_json::from_str::<Value>(&text).unwrap()["params"],
                params
            );
            assert_eq!(tab.opening, Some(RequestId::Integer(3)));
        } else {
            assert!(result.is_err(), "{agent}");
            assert!(tab.permission_thread(&parent).is_some(), "{agent}");
        }
    }
    for metadata in [
        json!({"canAcceptDirectInput":null}),
        json!({"canAcceptDirectInput":false}),
        json!({"ephemeral":true}),
        json!({"attachedToThreadId":ThreadId::new()}),
        json!({"threadSource":side::SOURCE}),
        json!({"historyMode":"unknown"}),
    ] {
        assert!(fork(&mut attached("codex/0.174.0", metadata), params.clone()).is_err());
    }
    for (agent, mode, allowed) in [
        ("codex/0.145.0", "legacy", true),
        ("codex/0.145.0", "paginated", false),
        ("codex/0.146.0-alpha.1", "paginated", false),
        ("codex/0.146.0", "paginated", true),
    ] {
        assert_eq!(
            fork(
                &mut attached(agent, json!({"historyMode":mode})),
                params.clone()
            )
            .is_ok(),
            allowed,
            "{agent} {mode}"
        );
    }
    let mut tab = attached("codex/0.174.0", json!({}));
    for (key, bad) in [
        ("threadId", json!(ThreadId::new())),
        ("threadId", json!("not-an-id")),
        ("lastTurnId", Value::Null),
        ("lastTurnId", json!(" ")),
        ("lastTurnId", json!("t\n")),
        ("lastTurnId", json!("é".repeat(257))),
        ("excludeTurns", json!(1)),
        ("beforeTurnId", json!(turn)),
        ("deferGoalContinuation", json!(true)),
    ] {
        let mut altered = params.clone();
        altered[key] = bad;
        assert!(fork(&mut tab, altered).is_err(), "{key}");
    }
    forward_daemon(r#"{"method":"account/updated","params":{}}"#, &mut tab);
    assert!(fork(&mut tab, params.clone()).is_err());
    client_message(
        &json!({"id":7,"method":"thread/resume","params":{"threadId":parent}}).to_string(),
        &mut tab,
        "/fixture",
    )
    .unwrap();
    assert!(fork(&mut tab, params.clone()).is_err());
    forward_daemon(r#"{"method":"account/updated","params":{}}"#, &mut tab);
    forward_daemon(&json!({"id":7,"result":{"thread":{"id":parent,"cwd":"/fixture","canAcceptDirectInput":true}}}).to_string(),&mut tab);
    assert!(fork(&mut tab, params.clone()).is_err());
    let mut tab = attached("codex/0.174.0", json!({}));
    client_message(
        &json!({"id":8,"method":"thread/unsubscribe","params":{"threadId":parent}}).to_string(),
        &mut tab,
        "/fixture",
    )
    .unwrap();
    assert!(fork(&mut tab, params).is_err());
    assert!(matches!(
        fork(&mut tab, json!({"threadId":parent,"excludeTurns":true})),
        Ok(Some(BrowserRequest::Forward(_)))
    ));
}

#[test]
fn opening_a_new_thread_tracks_only_the_requesting_account() -> anyhow::Result<()> {
    for method in ["thread/start", "thread/fork"] {
        for same_owner in [false, true] {
            let mut tab = BrowserTab::default();
            let params = if method == "thread/fork" {
                json!({"threadId":"source", "excludeTurns":true})
            } else {
                json!({})
            };
            let request = json!({"id":9, "method":method, "params":params}).to_string();
            assert!(matches!(
                client_message(&request, &mut tab, "/fixture"),
                Ok(Some(BrowserRequest::Forward(_)))
            ));
            let reason = if same_owner {
                json!({"reason":"workspaceRoutingReady"})
            } else {
                json!({})
            };
            assert!(forward_daemon(
                &json!({"method":"account/updated", "params":reason}).to_string(),
                &mut tab
            ));
            assert!(forward_daemon(
                r#"{"id":9,"result":{"thread":{"id":"created","cwd":"/fixture","canAcceptDirectInput":true}}}"#,
                &mut tab
            ));
            assert_eq!(tab.permission_thread("created").is_some(), same_owner);
        }
    }
    Ok(())
}

#[test]
fn transcript_search_and_item_reads_require_the_selected_thread() -> anyhow::Result<()> {
    let mut tab = BrowserTab::default();
    tab.thread = Some(serde_json::from_value(
        json!({"id":"selected","cwd":"/fixture"}),
    )?);
    for (method, params) in [
        ("thread/turns/countByStatus", json!({"threadId":"selected"})),
        (
            "thread/turns/locate",
            json!({"threadId":"selected", "turnId":"turn"}),
        ),
        (
            "thread/searchOccurrences",
            json!({"threadId":"selected", "searchTerm":"result", "limit":20}),
        ),
        (
            "thread/searchOccurrences",
            json!({"threadId":"selected", "searchTerm":"result", "turnId":" Turn/α ", "role":"user", "caseSensitive":true, "wholeWord":true}),
        ),
        (
            "thread/searchOccurrences/reverse",
            json!({"threadId":"selected", "searchTerm":"result", "role":"user", "cursor":"older", "limit":25}),
        ),
        (
            "thread/items/read",
            json!({"threadId":"selected", "turnId":"turn", "itemIds":["item"]}),
        ),
        (
            "thread/items/read",
            json!({"threadId":"selected", "turnId":"turn", "itemIds":["item"], "deferImages":true}),
        ),
        (
            "thread/items/read",
            json!({"threadId":"selected", "turnId":"turn", "itemIds":["item"], "webItemTypes":true}),
        ),
    ] {
        let request = |params: Value| json!({"id":1,"method":method,"params":params}).to_string();
        assert!(matches!(
            client_message(&request(params.clone()), &mut tab, "/fixture"),
            Ok(Some(BrowserRequest::Forward(_)))
        ));
        let mut other = params.clone();
        other["threadId"] = json!("other");
        assert!(client_message(&request(other), &mut tab, "/fixture").is_err());
        let mut extra = params;
        extra["includeHidden"] = json!(true);
        assert!(client_message(&request(extra), &mut tab, "/fixture").is_err());
    }
    let bad_turn = json!({
        "id": 2, "method": "thread/searchOccurrences",
        "params": {"threadId":"selected", "searchTerm":"result", "turnId":42}
    });
    assert!(client_message(&bad_turn.to_string(), &mut tab, "/fixture").is_err());
    for option in ["caseSensitive", "wholeWord"] {
        let request = json!({"id":2,"method":"thread/searchOccurrences",
            "params":{"threadId":"selected","searchTerm":"result",option:"yes"}});
        assert!(client_message(&request.to_string(), &mut tab, "/fixture").is_err());
    }
    let bad_image_option = json!({
        "id": 2, "method": "thread/items/read",
        "params": {"threadId":"selected", "turnId":"turn", "itemIds":["item"], "deferImages":"yes"}
    });
    assert!(client_message(&bad_image_option.to_string(), &mut tab, "/fixture").is_err());
    let bad_type_option = json!({
        "id":2, "method":"thread/items/read",
        "params":{"threadId":"selected","turnId":"turn","itemIds":["item"],"webItemTypes":"yes"}
    });
    assert!(client_message(&bad_type_option.to_string(), &mut tab, "/fixture").is_err());
    Ok(())
}

#[test]
fn mcp_inventory_pages_preserve_registrations_and_project_tool_details() -> anyhow::Result<()> {
    let owner = ThreadId::new().to_string();
    let mut tab = attached_fork_tab(&owner, "codex/0.179.0", json!({}), None);
    let request = |cursor| json!({"id":"inventory","method":"web/mcp/list","params":{"threadId":owner,"cursor":cursor}});
    let Some(BrowserRequest::Forward(forward)) =
        client_message(&request(json!(null)).to_string(), &mut tab, "/fixture")
            .map_err(anyhow::Error::msg)?
    else {
        bail!("expected native inventory request");
    };
    let native: Value = serde_json::from_str(&forward)?;
    assert_eq!(native["method"], "mcpServerStatus/list");
    assert_eq!(
        native["params"],
        json!({"threadId":owner,"detail":"toolsAndAuthOnly","limit":25,"cursor":null})
    );
    let reply = json!({"id":native["id"],"result":{"data":[
        {"name":"calendar","environmentId":"desk","runtimeStatus":"connected","authStatus":"oAuth",
         "httpUrl":"https://example.invalid/mcp?token=private","toolListMeta":{"private":true},
         "tools":{"write":{"name":"write","inputSchema":{"private":true}},"read":{"name":"read","description":"Read events","_meta":{"private":true}}},
         "resources":[{"uri":"file:///private"}],"toolsError":null},
        {"name":"calendar","environmentId":"remote","runtimeStatus":"failed","authStatus":"unknown",
         "tools":{},"toolsError":"Private error details"},
        {"name":"notes","authStatus":"unsupported","tools":{}}
    ],"nextCursor":"next+/="}}).to_string();
    let projected = browser_daemon_message(&reply, &mut tab, true).context("missing inventory")?;
    assert_eq!(
        serde_json::from_str::<Value>(&projected)?,
        json!({"id":"inventory","result":{"data":[
        {"name":"calendar","environmentId":"desk","runtimeStatus":"connected","authStatus":"oAuth","tools":[
            {"name":"read","description":"Read events"},{"name":"write","description":null}],"discoveryFailed":false},
        {"name":"calendar","environmentId":"remote","runtimeStatus":"failed","authStatus":"unknown","tools":[],"discoveryFailed":true},
        {"name":"notes","environmentId":null,"runtimeStatus":null,"authStatus":"unsupported","tools":[],"discoveryFailed":false}
    ],"nextCursor":"next+/="}})
    );
    assert!(browser_daemon_message(&reply, &mut tab, true).is_none());
    let Some(BrowserRequest::Forward(next)) =
        client_message(&request(json!("next+/=")).to_string(), &mut tab, "/fixture")
            .map_err(anyhow::Error::msg)?
    else {
        bail!("expected next inventory page");
    };
    assert_eq!(
        serde_json::from_str::<Value>(&next)?["params"]["cursor"],
        "next+/="
    );
    let failed = json!({"id":native["id"],"error":{"code":-32000,"message":"Private error details","data":{"private":true}}}).to_string();
    let error =
        browser_daemon_message(&failed, &mut tab, true).context("missing inventory error")?;
    assert_eq!(
        serde_json::from_str::<Value>(&error)?,
        json!({"id":"inventory","error":{"code":-32000,"message":"MCP inventory unavailable."}})
    );
    Ok(())
}

#[test]
fn mcp_inventory_requires_the_same_open_session_and_a_thread_aware_daemon() -> anyhow::Result<()> {
    let owner = ThreadId::new().to_string();
    let call = |tab: &mut BrowserTab, id: Value, method: &str, params: Value| {
        client_message(
            &json!({"id":id,"method":method,"params":params}).to_string(),
            tab,
            "/fixture",
        )
    };
    let mut tab = attached_fork_tab(&owner, "codex/0.134.0", json!({}), None);
    let method = "web/mcp/list";
    let params = json!({"threadId":owner});
    assert!(call(&mut tab, json!(3), method, params.clone()).is_err());
    tab = attached_fork_tab(&owner, "codex/0.135.0", json!({}), None);
    for invalid in [
        json!({}),
        json!({"threadId":"another"}),
        json!({"threadId":owner,"cursor":""}),
        json!({"threadId":owner,"cursor":2}),
        json!({"threadId":owner,"detail":"full"}),
    ] {
        assert!(call(&mut tab, json!(3), method, invalid).is_err());
    }
    for method in ["mcpServerStatus/list", "mcpServer/tool/call"] {
        assert!(call(&mut tab, json!(3), method, params.clone()).is_err());
    }
    let Some(BrowserRequest::Forward(forward)) =
        call(&mut tab, json!(3), method, params.clone()).map_err(anyhow::Error::msg)?
    else {
        bail!("expected native inventory request");
    };
    let wire_id = serde_json::from_str::<Value>(&forward)?["id"].clone();
    for id in [json!(3), wire_id.clone()] {
        assert!(call(&mut tab, id, "thread/list", json!({})).is_err());
    }
    call(&mut tab, json!(4), "thread/unsubscribe", params.clone()).map_err(anyhow::Error::msg)?;
    call(&mut tab, json!(5), "thread/resume", params.clone()).map_err(anyhow::Error::msg)?;
    forward_daemon(
        &json!({"id":5,"result":{"thread":{"id":owner,"cwd":"/fixture"}}}).to_string(),
        &mut tab,
    );
    let obsolete = json!({"id":wire_id,"result":{"data":[],"nextCursor":null}}).to_string();
    let reply =
        browser_daemon_message(&obsolete, &mut tab, false).context("missing stale reply")?;
    assert_eq!(
        serde_json::from_str::<Value>(&reply)?,
        json!({"id":3,"error":{"code":-32602,"message":"The selected session changed."}})
    );
    call(&mut tab, json!(3), method, params.clone()).map_err(anyhow::Error::msg)?;
    let account = json!({"method":"account/updated","params":{}}).to_string();
    forward_daemon(&account, &mut tab);
    assert!(call(&mut tab, json!(6), method, params).is_err());
    assert!(
        browser_daemon_message(&obsolete, &mut tab, true)
            .context("missing stale reply")?
            .contains("selected session changed")
    );
    Ok(())
}

#[test]
fn background_commands_use_only_the_confirmed_owner_and_native_cursor() -> anyhow::Result<()> {
    let owner = ThreadId::new().to_string();
    let other = ThreadId::new().to_string();
    let list = "thread/backgroundTerminals/list";
    let call = |tab: &mut BrowserTab, id: i64, method: &str, params: Value| {
        client_message(
            &json!({"id":id,"method":method,"params":params}).to_string(),
            tab,
            "/fixture",
        )
    };
    let mut tab = BrowserTab::default();
    let params = json!({"threadId":owner,"cursor":"opaque-31","limit":1});
    assert!(call(&mut tab, 1, list, params.clone()).is_err());
    call(&mut tab, 2, "thread/resume", json!({"threadId":owner})).map_err(anyhow::Error::msg)?;
    assert!(call(&mut tab, 1, list, params.clone()).is_err());
    // A writer-lease fallback confirms the selected session through metadata only.
    forward_daemon(
        r#"{"id":2,"error":{"code":-1,"message":"Writer leased"}}"#,
        &mut tab,
    );
    call(
        &mut tab,
        3,
        "thread/read",
        json!({"threadId":owner,"includeTurns":false}),
    )
    .map_err(anyhow::Error::msg)?;
    forward_daemon(&json!({"id":3,"result":{"thread":{"id":owner,"cwd":"/fixture","canAcceptDirectInput":false}}}).to_string(), &mut tab);
    assert!(call(&mut tab, 1, list, json!({"threadId":other})).is_err());
    for invalid in [
        json!({"threadId":owner,"cwd":"/other"}),
        json!({"threadId":owner,"cursor":3}),
        json!({"threadId":owner,"cursor":""}),
        json!({"threadId":owner,"limit":0}),
        json!({"threadId":owner,"limit":101}),
        json!({"threadId":owner,"processId":"12"}),
    ] {
        assert!(call(&mut tab, 4, list, invalid).is_err());
    }
    for method in [
        "thread/backgroundTerminals/terminate",
        "thread/backgroundTerminals/clean",
    ] {
        assert!(call(&mut tab, 5, method, json!({"threadId":owner})).is_err());
    }
    let Some(BrowserRequest::Forward(forward)) =
        call(&mut tab, 6, list, params.clone()).map_err(anyhow::Error::msg)?
    else {
        bail!("expected native list")
    };
    let native: Value = serde_json::from_str(&forward)?;
    assert_eq!(native["params"], params);
    assert!(call(&mut tab, 6, list, params).is_err());
    assert!(tab.terminal_response(r#"{"id":6,"result":{}}"#).is_none());
    assert!(
        client_message(
            &json!({"id":native["id"],"method":"thread/queue/list","params":{"threadId":owner}})
                .to_string(),
            &mut tab,
            "/fixture"
        )
        .is_err()
    );
    let entry = json!({"itemId":"call","processId":"12","command":"printf example","cwd":"/sample #1","osPid":null,"cpuPercent":null,"rssKb":null});
    let mut extended = entry.clone();
    extended["unrecognized"] = json!("private");
    let response=tab.terminal_response(&json!({"id":native["id"],"result":{"data":[extended],"nextCursor":"opaque-32","other":"private"}}).to_string()).unwrap();
    assert_eq!(
        serde_json::from_str::<Value>(&response)?,
        json!({"id":6,"result":{"data":[entry],"nextCursor":"opaque-32"}})
    );
    for (code, message, expected) in [
        (-32601, "method not found", -32601),
        (
            -32600,
            "Invalid request: unknown variant `thread/backgroundTerminals/list`",
            -32601,
        ),
        (
            -32600,
            "Invalid request: unknown variant `thread/backgroundTerminals/list`, expected another method",
            -32601,
        ),
        (
            -32600,
            "Invalid request: unknown variant `other/method`",
            -32600,
        ),
        (-32600, "Access denied", -32600),
        (
            -32602,
            "Invalid request: unknown variant `thread/backgroundTerminals/list`",
            -32602,
        ),
    ] {
        let Some(BrowserRequest::Forward(forward)) =
            call(&mut tab, 7, list, json!({"threadId":owner})).map_err(anyhow::Error::msg)?
        else {
            bail!("expected native list")
        };
        let native: Value = serde_json::from_str(&forward)?;
        assert_eq!(native["params"]["limit"], 100);
        let safe = tab
            .terminal_response(
                &json!({"id":native["id"],"error":{"code":code,"message":message}}).to_string(),
            )
            .unwrap();
        assert_eq!(
            serde_json::from_str::<Value>(&safe)?,
            json!({"id":7,"error":{"code":expected,"message":"Background commands unavailable."}})
        );
    }
    call(&mut tab, 8, "thread/resume", json!({"threadId":other})).map_err(anyhow::Error::msg)?;
    forward_daemon(r#"{"method":"account/updated","params":{}}"#, &mut tab);
    forward_daemon(
        &json!({"id":8,"result":{"thread":{"id":other,"cwd":"/fixture"}}}).to_string(),
        &mut tab,
    );
    assert!(call(&mut tab, 9, list, json!({"threadId":other})).is_err());
    Ok(())
}

#[test]
fn background_commands_drop_stale_side_replies_even_after_reselection() -> anyhow::Result<()> {
    let owner = ThreadId::new().to_string();
    let side = ThreadId::new().to_string();
    let req = |tab: &mut BrowserTab, id: i64, method: &str, tid: &str| {
        client_message(
            &json!({"id":id,"method":method,"params":{"threadId":tid}}).to_string(),
            tab,
            "/fixture",
        )
    };
    let list = "thread/backgroundTerminals/list";
    for temporary in [false, true] {
        let mut tab = BrowserTab::default();
        let select = |tab: &mut BrowserTab, seq| -> anyhow::Result<()> {
            req(tab, seq, "thread/resume", &side).map_err(anyhow::Error::msg)?;
            let child = if temporary {
                tab.temporary_owner = Some((side.clone(), owner.clone()));
                json!({"id":side,"cwd":"/fixture","ephemeral":true,"forkedFromId":owner})
            } else {
                json!({"id":side,"cwd":"/fixture","threadSource":side::SOURCE,"attachedToThreadId":owner})
            };
            forward_daemon(
                &json!({"id":seq,"result":{"thread":child}}).to_string(),
                tab,
            );
            Ok(())
        };
        select(&mut tab, 1)?;
        assert!(req(&mut tab, 9, list, &owner).is_err());
        req(&mut tab, 2, list, &side).map_err(anyhow::Error::msg)?;
        req(&mut tab, 3, "thread/unsubscribe", &side).map_err(anyhow::Error::msg)?;
        select(&mut tab, 4)?;
        let old=tab.terminal_response(r#"{"id":"web-background-list:2","result":{"data":["stale command"],"nextCursor":null}}"#).unwrap();
        assert_eq!(
            serde_json::from_str::<Value>(&old)?["error"]["code"],
            -32602
        );
        assert!(!old.contains("stale command"));
        req(&mut tab, 5, list, &side).map_err(anyhow::Error::msg)?;
        forward_daemon(r#"{"method":"account/updated","params":{}}"#, &mut tab);
        assert!(req(&mut tab, 6, list, &side).is_err());
        assert!(
            tab.terminal_response(
                r#"{"id":"web-background-list:5","result":{"data":[],"nextCursor":null}}"#
            )
            .unwrap()
            .contains("selected session changed")
        );
        select(&mut tab, 7)?;
        forward_daemon(
            &json!({"method":"thread/archived","params":{"threadId":side}}).to_string(),
            &mut tab,
        );
        assert!(req(&mut tab, 8, list, &side).is_err());
        select(&mut tab, 9)?;
        forward_daemon(
            &json!({"method":"thread/deleted","params":{"threadId":owner}}).to_string(),
            &mut tab,
        );
        assert!(req(&mut tab, 10, list, &side).is_err());
    }
    Ok(())
}

#[cfg(unix)]
#[tokio::test]
async fn temporary_side_routes_commands_without_replaying_buffering_or_mcp_progress()
-> anyhow::Result<()> {
    fn progress(owner: ThreadId, message: &str) -> Value {
        json!({"method":"item/mcpToolCall/progress",
            "params":{"threadId":owner,"turnId":"live","itemId":"read","message":message}})
    }

    let dir = tempfile::tempdir()?;
    let socket = dir.path().join("side.sock");
    let daemon = tokio::net::UnixListener::bind(&socket)?;
    let parent = ThreadId::new();
    let child = ThreadId::new();
    let list = "thread/backgroundTerminals/list";
    let home = dir.path().to_owned();
    let (release, released) = tokio::sync::oneshot::channel::<()>();
    let (finish, finished) = tokio::sync::oneshot::channel::<()>();
    let server = tokio::spawn(async move {
        let (connection, _) = daemon.accept().await?;
        let mut main = tokio_tungstenite::accept_async(connection).await?;
        for (method, result) in [
            ("initialize", json!({"codexHome":home})),
            (
                "thread/resume",
                json!({"thread":{"id":parent,"cwd":"/fixture","canAcceptDirectInput":true}}),
            ),
        ] {
            let q: Value = serde_json::from_str(
                &main
                    .next()
                    .await
                    .context("main disconnected")??
                    .into_text()?,
            )?;
            assert_eq!(q["method"], method);
            main.send(DaemonMessage::text(
                json!({"id":q["id"],"result":result}).to_string(),
            ))
            .await?;
        }
        let (connection, _) = daemon.accept().await?;
        let mut side = tokio_tungstenite::accept_async(connection).await?;
        let mut gate = Some(released);
        while let Some(frame) = side.next().await {
            let q: Value = serde_json::from_str(&frame?.into_text()?)?;
            let method = q["method"].as_str().context("missing side method")?;
            let result = match method {
                "initialize" => json!({}),
                "initialized" => continue,
                "thread/read" => {
                    json!({"thread":{"id":parent,"cwd":"/fixture","canAcceptDirectInput":true}})
                }
                "config/read" => json!({"config":{}}),
                "thread/fork" => {
                    assert_eq!(q["params"]["ephemeral"], true);
                    json!({"thread":{"id":child,"cwd":"/fixture","forkedFromId":parent,"ephemeral":true}})
                }
                "thread/inject_items" => json!({}),
                method if method == list => {
                    assert_eq!(q["params"]["threadId"], child.to_string());
                    assert_eq!(q["params"]["limit"], 1);
                    match q["params"]["cursor"].as_str() {
                        Some("11") => {
                            for owner in [parent, child] {
                                let show = json!({"method":"model/safetyBuffering/updated",
                                    "params":{"threadId":owner,"turnId":"live","showBufferingUi":true}});
                                side.send(DaemonMessage::text(show.to_string())).await?;
                                side.send(DaemonMessage::text(
                                    progress(owner, "Reading report").to_string(),
                                ))
                                .await?;
                            }
                        }
                        Some("12") => {
                            gate.take().context("repeat read")?.await?;
                            let hide = json!({"method":"model/safetyBuffering/updated",
                                "params":{"threadId":child,"turnId":"live","showBufferingUi":false}});
                            side.send(DaemonMessage::text(hide.to_string())).await?;
                            // The hidden updates exceed the 16 MiB replay budget.
                            let detail = "x".repeat(1024 * 1024 - 2);
                            for step in 0..16 {
                                let frame = progress(child, &format!("{step:02}{detail}"));
                                side.send(DaemonMessage::text(frame.to_string())).await?;
                            }
                            let status = json!({"method":"thread/status/changed",
                                "params":{"threadId":child,"status":{"type":"idle"}}});
                            side.send(DaemonMessage::text(status.to_string())).await?;
                        }
                        _ => bail!("unexpected native cursor"),
                    }
                    json!({"data":[{"itemId":"command","processId":"12","command":"fixture command","cwd":"/fixture"}],"nextCursor":"12"})
                }
                method => bail!("unexpected side RPC {method}"),
            };
            side.send(DaemonMessage::text(
                json!({"id":q["id"],"result":result}).to_string(),
            ))
            .await?;
            if gate.is_none() {
                finished.await?;
                return anyhow::Ok(());
            }
        }
        bail!("side disconnected before listing commands")
    });
    let mut browser = tab(start_web(&socket).await?).await?;
    for (id, method, params) in [
        (1, "initialize", json!({})),
        (2, "thread/resume", json!({"threadId":parent})),
        (
            3,
            "web/sideConversation/open",
            json!({"threadId":parent,"mode":"new"}),
        ),
        (4, "thread/resume", json!({"threadId":child})),
        (5, list, json!({"threadId":child,"cursor":"11","limit":1})),
        (6, list, json!({"threadId":child,"cursor":"12","limit":1})),
        (7, "thread/unsubscribe", json!({"threadId":child})),
    ] {
        browser
            .send(DaemonMessage::text(
                json!({"id":id,"method":method,"params":params}).to_string(),
            ))
            .await?;
        if id == 6 {
            continue;
        }
        if id == 5 {
            let live = next(&mut browser).await?;
            assert_eq!(live["method"], "model/safetyBuffering/updated");
            assert_eq!(live["params"]["threadId"], child.to_string());
            assert_eq!(live["params"]["showBufferingUi"], true);
            assert_eq!(next(&mut browser).await?, progress(child, "Reading report"));
        }
        let reply = next(&mut browser).await?;
        assert_eq!(reply["id"], id);
        assert!(reply.get("error").is_none(), "{reply}");
        if id == 3 {
            assert_eq!(reply["result"]["storage"], "temporary");
            for _ in 0..2 {
                browser
                    .send(DaemonMessage::text(
                        json!({"id":"preview","method":"thread/turns/list",
                    "params":{"threadId":child,"sortDirection":"desc","itemsView":"notLoaded",
                              "limit":1,"webCatalogItemPage":[]}})
                        .to_string(),
                    ))
                    .await?;
                let error = next(&mut browser).await?;
                assert_eq!(error["id"], "preview");
                assert_eq!(
                    error["error"]["message"],
                    "Temporary side conversations have no stored history pages."
                );
            }
        }
        if id == 5 {
            assert_eq!(reply["result"]["data"][0]["command"], "fixture command");
            assert_eq!(reply["result"]["nextCursor"], "12");
        }
    }
    release.send(()).expect("pending native list");
    let stale = next(&mut browser).await?;
    assert_eq!(stale["id"], 6);
    assert_eq!(stale["error"]["code"], -32602);
    assert!(stale.get("result").is_none());
    for (id, method) in [(8, "thread/resume"), (9, "thread/queue/list")] {
        browser
            .send(DaemonMessage::text(
                json!({"id":id,"method":method,"params":{"threadId":child}}).to_string(),
            ))
            .await?;
        let reply = next(&mut browser).await?;
        assert_eq!(reply["id"], id);
        assert!(reply.get("error").is_none(), "{reply}");
        if id == 8 {
            let replay = next(&mut browser).await?;
            assert_eq!(replay["method"], "thread/status/changed");
            assert_eq!(replay["params"]["threadId"], child.to_string());
        }
    }
    finish.send(()).expect("open native connections");
    server.await??;
    Ok(())
}

#[cfg(unix)]
#[test]
fn worktree_reads_use_the_daemon_selected_directory_even_in_a_read_only_session()
-> anyhow::Result<()> {
    let mut tab = BrowserTab::default();
    let req = |tab: &mut BrowserTab, method: &str, params: Value| {
        client_message(
            &json!({"id":7,"method":method,"params":params}).to_string(),
            tab,
            "/service",
        )
    };
    let list = "web/worktree/list";
    let diff = "web/worktree/diff";
    let params = json!({"threadId":"selected"});
    assert!(req(&mut tab, list, params.clone()).is_err());
    req(&mut tab, "thread/resume", params.clone()).map_err(anyhow::Error::msg)?;
    assert!(req(&mut tab, list, params.clone()).is_err());
    forward_daemon(
        r#"{"id":7,"result":{"thread":{"id":"selected","cwd":"/fixture","canAcceptDirectInput":false}}}"#,
        &mut tab,
    );
    let Some(BrowserRequest::Worktree(_, scope, WorktreeRead::List)) =
        req(&mut tab, list, params.clone()).map_err(anyhow::Error::msg)?
    else {
        bail!("expected a worktree list")
    };
    assert_eq!(scope.cwd, Path::new("/fixture"));
    assert!(scope.matches_readable(&tab));
    for (method, invalid) in [
        (list, json!({"threadId":"other"})),
        (list, json!({"threadId":"selected","cwd":"/other"})),
        (
            diff,
            json!({"threadId":"selected","path":"relative","mode":"branch"}),
        ),
        (
            diff,
            json!({"threadId":"selected","path":"/fixture","mode":"arbitrary"}),
        ),
        (
            diff,
            json!({"threadId":"selected","path":"/fixture","mode":"branch","cwd":"/other"}),
        ),
    ] {
        assert!(req(&mut tab, method, invalid).is_err());
    }
    for (name, expected) in [
        ("working", worktree_diff::Mode::Working),
        ("staged", worktree_diff::Mode::Staged),
        ("unstaged", worktree_diff::Mode::Unstaged),
    ] {
        let selected = json!({"threadId":"selected","path":"/linked checkout","mode":name});
        assert!(matches!(
            req(&mut tab, diff, selected),
            Ok(Some(BrowserRequest::Worktree(_, _, WorktreeRead::Diff(_, mode)))) if mode == expected
        ));
    }
    forward_daemon(
        r#"{"method":"thread/settings/updated","params":{"threadId":"selected","threadSettings":{"cwd":"/second"}}}"#,
        &mut tab,
    );
    assert!(!scope.matches_readable(&tab));
    req(&mut tab, "thread/resume", json!({"threadId":"new"})).map_err(anyhow::Error::msg)?;
    assert!(req(&mut tab, list, params).is_err());
    Ok(())
}

#[test]
fn current_worktree_requires_a_selected_session_and_native_command_identity() -> anyhow::Result<()>
{
    let mut tab = BrowserTab::default();
    let req = |tab: &mut BrowserTab, params: Value| {
        client_message(
            &json!({"id":8,"method":"web/worktree/current","params":params}).to_string(),
            tab,
            "/service",
        )
    };
    let owner = json!({"threadId":"selected"});
    let hint = json!({"threadId":"selected","turnId":"turn","itemId":"run"});
    assert!(req(&mut tab, owner.clone()).is_err());
    client_message(
        r#"{"id":7,"method":"thread/resume","params":{"threadId":"selected"}}"#,
        &mut tab,
        "/service",
    )
    .map_err(anyhow::Error::msg)?;
    forward_daemon(
        r#"{"id":7,"result":{"thread":{"id":"selected","cwd":"/project","canAcceptDirectInput":false}}}"#,
        &mut tab,
    );
    for invalid in [
        json!({"threadId":"other"}),
        json!({"threadId":"selected","cwd":"/other"}),
        json!({"threadId":"selected","turnId":"turn"}),
        json!({"threadId":"selected","itemId":"run"}),
    ] {
        assert!(req(&mut tab, invalid).is_err());
    }
    let Some(BrowserRequest::Worktree(
        _,
        scope,
        WorktreeRead::Current(current_worktree::Lookup::Session, _),
    )) = req(&mut tab, owner.clone()).map_err(anyhow::Error::msg)?
    else {
        bail!("missing session checkout")
    };
    assert!(scope.matches_readable(&tab));
    for item in [
        r#"{"method":"item/started","params":{"threadId":"other","turnId":"turn","item":{"id":"run","type":"commandExecution","cwd":"/foreign"}}}"#,
        r#"{"method":"item/started","params":{"threadId":"selected","turnId":"turn","item":{"id":"run","type":"mcpToolCall","name":"commandExecution","cwd":"/unrelated"}}}"#,
    ] {
        forward_daemon(item, &mut tab);
    }
    assert!(matches!(
        req(&mut tab, hint.clone()),
        Ok(Some(BrowserRequest::Worktree(
            _,
            _,
            WorktreeRead::Current(current_worktree::Lookup::Saved { .. }, _)
        )))
    ));
    forward_daemon(
        r#"{"method":"item/started","params":{"threadId":"selected","turnId":"turn","item":{"id":"run","type":"command\u0045xecution","cwd":"/linked"}}}"#,
        &mut tab,
    );
    assert!(
        matches!(req(&mut tab,hint.clone()),Ok(Some(BrowserRequest::Worktree(_,_, WorktreeRead::Current(current_worktree::Lookup::Command(path), _)))) if path==Path::new("/linked"))
    );
    forward_daemon(
        r#"{"method":"thread/reverted","params":{"threadId":"selected"}}"#,
        &mut tab,
    );
    assert!(matches!(
        req(&mut tab, hint.clone()),
        Ok(Some(BrowserRequest::Worktree(
            _,
            _,
            WorktreeRead::Current(current_worktree::Lookup::Saved { .. }, _)
        )))
    ));
    forward_daemon(
        r#"{"method":"thread/settings/updated","params":{"threadId":"selected","threadSettings":{"environments":[{"environmentId":"remote","cwd":"/project"}]}}}"#,
        &mut tab,
    );
    assert!(!scope.matches_readable(&tab));
    assert!(matches!(
        req(&mut tab, hint.clone()),
        Ok(Some(BrowserRequest::Worktree(
            _,
            _,
            WorktreeRead::Current(current_worktree::Lookup::Unavailable, _)
        )))
    ));
    forward_daemon(
        r#"{"method":"thread/deleted","params":{"threadId":"selected"}}"#,
        &mut tab,
    );
    assert!(req(&mut tab, hint).is_err());
    Ok(())
}

#[test]
fn current_worktree_checks_saved_commands_when_the_opening_page_has_older_turns()
-> anyhow::Result<()> {
    use current_worktree::Lookup;
    let send = |tab: &mut BrowserTab, method: &str| {
        client_message(
            &json!({"id":5,"method":method,"params":{"threadId":"owner"}}).to_string(),
            tab,
            "/service",
        )
        .map_err(anyhow::Error::msg)
    };
    for (cursor, ephemeral) in [
        (Some("earlier"), false),
        (None, false),
        (Some("earlier"), true),
    ] {
        let mut tab = BrowserTab::default();
        send(&mut tab, "thread/resume")?;
        forward_daemon(&json!({"id":5,"result":{
            "thread":{"id":"owner","cwd":"/project","canAcceptDirectInput":true,"ephemeral":ephemeral,"historyMode":"paginated"},
            "initialTurnsPage":{"data":[{"id":"recent","items":[]}],"nextCursor":cursor}
        }}).to_string(), &mut tab);
        if ephemeral {
            assert!(send(&mut tab, "web/worktree/current").is_err());
            continue;
        }
        let Some(BrowserRequest::Worktree(_, _, WorktreeRead::Current(lookup, _))) =
            send(&mut tab, "web/worktree/current")?
        else {
            bail!("missing worktree lookup")
        };
        if cursor.is_some() {
            assert!(matches!(lookup, Lookup::Recent));
        } else {
            assert!(matches!(lookup, Lookup::Session));
        }
    }
    Ok(())
}

#[test]
fn current_worktree_reuses_native_attachment_pages_and_invalidates_an_environment_move()
-> anyhow::Result<()> {
    use current_worktree::Lookup;
    let mut tab = BrowserTab::default();
    let send = |tab: &mut BrowserTab, method: &str, params: Value| {
        client_message(
            &json!({"id":5,"method":method,"params":params}).to_string(),
            tab,
            "/service",
        )
        .map_err(anyhow::Error::msg)
    };
    let rows = json!([{"id":"new","items":[
        {"type":"commandExecution","id":"first","cwd":"/old"},
        {"type":"commandExecution","id":"last","cwd":"/feature"},
        {"type":"mcpToolCall","id":"tool"}]}, {"id":"old","items":[{"type":"commandExecution","id":"older","cwd":"/older"}]}]);
    let encoded = |value: Value| {
        value
            .to_string()
            .replace("commandExecution", r"command\u0045xecution")
    };
    send(&mut tab, "thread/resume", json!({"threadId":"selected"}))?;
    let meta = json!({"id":"selected","cwd":"/project","historyMode":"legacy","environments":[{"environmentId":"local","cwd":"/exec","runtimeWorkspaceRoots":[]}]});
    forward_daemon(
        &encoded(json!({"id":5,"result":{"thread":meta,"initialTurnsPage":{"data":rows}}})),
        &mut tab,
    );
    let hint = json!({"threadId":"selected","turnId":"new","itemId":"last"});
    let Some(BrowserRequest::Worktree(_, scope, WorktreeRead::Current(Lookup::Command(path), cwd))) =
        send(&mut tab, "web/worktree/current", hint.clone())?
    else {
        bail!("missing current command and execution directory")
    };
    assert_eq!(path, Path::new("/feature"));
    assert_eq!(cwd, Path::new("/exec"));
    forward_daemon(
        r#"{"method":"thread/settings/updated","params":{"threadId":"selected","threadSettings":{"environments":[{"environmentId":"local","cwd":"/elsewhere","runtimeWorkspaceRoots":[]}]}}}"#,
        &mut tab,
    );
    assert!(!scope.matches_readable(&tab));
    assert!(
        matches!(send(&mut tab,"web/worktree/current",hint.clone())?,Some(BrowserRequest::Worktree(_,_,WorktreeRead::Current(Lookup::Session,cwd))) if cwd==Path::new("/elsewhere"))
    );
    let page = json!({"threadId":"selected","sortDirection":"desc","itemsView":"full","limit":1});
    send(&mut tab, "thread/turns/list", page.clone())?;
    browser_daemon_message(
        &encoded(json!({"id":5,"result":{"data":rows}})),
        &mut tab,
        true,
    );
    assert!(
        matches!(send(&mut tab,"web/worktree/current",hint.clone())?, Some(BrowserRequest::Worktree(_,_,WorktreeRead::Current(Lookup::Command(path),_))) if path==Path::new("/feature"))
    );
    forward_daemon(
        r#"{"method":"thread/reverted","params":{"threadId":"selected"}}"#,
        &mut tab,
    );
    let mut earlier = page;
    earlier["cursor"] = "older".into();
    send(&mut tab, "thread/turns/list", earlier)?;
    browser_daemon_message(
        &json!({"id":5,"result":{"data":rows}}).to_string(),
        &mut tab,
        true,
    );
    assert!(matches!(
        send(&mut tab, "web/worktree/current", hint)?,
        Some(BrowserRequest::Worktree(
            _,
            _,
            WorktreeRead::Current(Lookup::Session, _)
        ))
    ));
    Ok(())
}

#[test]
fn worktree_focus_can_cross_a_new_command_after_a_settled_paginated_page() {
    use current_worktree::Lookup;
    for (mode, status, reusable) in [
        ("paginated", "completed", true),
        ("paginated", "inProgress", false),
        ("legacy", "completed", false),
        ("", "completed", false),
    ] {
        let mut tab = BrowserTab::default();
        let params = json!({"threadId":"owner"});
        client_message(
            &json!({"id":1,"method":"thread/resume","params":params}).to_string(),
            &mut tab,
            "/fixture",
        )
        .unwrap();
        forward_daemon(
            &json!({"id":1,"result":{"thread":{"id":"owner","cwd":"/root","historyMode":mode},
            "initialTurnsPage":{"data":[{"id":"saved","status":status,"items":[
                {"type":"commandExecution","id":"cmd","cwd":"/old"}]}]}}})
            .to_string(),
            &mut tab,
        );
        forward_daemon(
            r#"{"method":"item/started","params":{"threadId":"owner","turnId":"live","item":{"type":"commandExecution","id":"cmd","cwd":"/new"}}}"#,
            &mut tab,
        );
        let hint = |turn| json!({"threadId":"owner","turnId":turn,"itemId":"cmd"});
        let command = |tab: &BrowserTab, turn| {
            let (_, lookup, _) = Lookup::parse(hint(turn), tab).unwrap();
            if let Lookup::Command(path) = lookup {
                Some(path)
            } else {
                None
            }
        };
        assert_eq!(command(&tab, "live").as_deref(), Some(Path::new("/new")));
        assert_eq!(
            command(&tab, "saved").as_deref(),
            reusable.then_some(Path::new("/old"))
        );
        assert_eq!(command(&tab, "another"), None);
        forward_daemon(
            r#"{"method":"thread/reverted","params":{"threadId":"owner"}}"#,
            &mut tab,
        );
        assert_eq!(command(&tab, "saved"), None);
    }
}

#[test]
fn cancellation_targets_only_pending_saved_searches_from_this_connection() -> anyhow::Result<()> {
    let mut owner = BrowserTab {
        daemon_release: Some((0, 171, 0, true)),
        ..Default::default()
    };
    let mut other = BrowserTab {
        daemon_release: owner.daemon_release,
        ..Default::default()
    };
    let search = |id: Value| {
        json!({"id":id,"method":"thread/search","params":{"searchTerm":"sample","currentAccountOnly":true}}).to_string()
    };
    let cancel =
        |method: &str, params: Value| json!({"id":9,"method":method,"params":params}).to_string();
    let target = |id: Value| cancel("thread/search/cancel", json!({"requestId":id}));
    let send = |tab: &mut BrowserTab, message: String| client_message(&message, tab, "/sample");
    for id in [json!(3), json!("3")] {
        assert!(matches!(
            send(&mut owner, search(id)),
            Ok(Some(BrowserRequest::Forward(_)))
        ));
    }
    assert!(send(&mut other, target(json!(3))).is_err());
    assert!(send(&mut owner, target(json!(9))).is_err());
    assert!(send(&mut owner, search(json!(3))).is_err());
    assert!(
        send(
            &mut owner,
            r#"{"id":3,"method":"thread/list","params":{}}"#.to_string()
        )
        .is_err()
    );
    for params in [
        json!({}),
        json!({"requestId":null}),
        json!({"requestId":3,"searchTerm":"other"}),
    ] {
        assert!(send(&mut owner, cancel("thread/search/cancel", params)).is_err());
    }
    assert!(
        send(
            &mut owner,
            cancel("thread/search/stream/cancel", json!({"requestId":3}))
        )
        .is_err()
    );
    let Some(BrowserRequest::Forward(message)) =
        send(&mut owner, target(json!(3))).map_err(anyhow::Error::msg)?
    else {
        bail!("expected native cancellation")
    };
    assert_eq!(
        serde_json::from_str::<Value>(&message)?,
        json!({"id":9,"method":"thread/search/cancel","params":{"requestId":3}})
    );
    assert!(browser_daemon_message(r#"{"id":9,"result":{}}"#, &mut owner, true).is_some());
    assert!(forward_daemon(r#"{"id":3,"result":{}}"#, &mut owner));
    assert!(send(&mut owner, target(json!(3))).is_ok());
    assert!(
        browser_daemon_message(
            r#"{"id":3,"error":{"code":-32600,"message":"thread search cancelled"}}"#,
            &mut owner,
            true
        )
        .is_some()
    );
    assert!(send(&mut owner, target(json!(3))).is_err());
    assert!(send(&mut owner, target(json!("3"))).is_ok());
    assert!(
        browser_daemon_message(
            r#"{"id":"3","result":{"data":[],"nextCursor":null}}"#,
            &mut owner,
            true
        )
        .is_some()
    );
    assert!(send(&mut owner, target(json!("3"))).is_err());
    for release in [None, Some((0, 170, 0, true)), Some((0, 171, 0, false))] {
        let mut tab = BrowserTab {
            daemon_release: release,
            ..Default::default()
        };
        assert!(send(&mut tab, search(json!(3))).is_ok());
        assert!(send(&mut tab, target(json!(3))).is_err());
    }
    Ok(())
}

#[test]
fn session_search_forwards_the_opaque_cursor_with_the_current_account_filter() -> anyhow::Result<()>
{
    let mut tab = BrowserTab::default();
    let request = |p: Value| json!({"id":5,"method":"thread/search","params":p}).to_string();
    let p = json!({"searchTerm":"garden","currentAccountOnly":true,"sourceKinds":["cli"],"limit":25,"sortKey":"recency_at","cursor":"next+/=25"});
    let Some(BrowserRequest::Forward(message)) =
        client_message(&request(p.clone()), &mut tab, "/workspace").map_err(anyhow::Error::msg)?
    else {
        bail!("expected a forwarded search")
    };
    assert_eq!(serde_json::from_str::<Value>(&message)?["params"], p);
    for directory in [
        "/field notes/土",
        "/field notes/line\nbreak",
        r"C:\Field notes",
    ] {
        let mut scoped = p.clone();
        scoped["cwd"] = json!(directory);
        scoped["gitBranch"] = json!("feature/日本%_v1");
        scoped["role"] = json!("assistant");
        scoped["updatedSince"] = json!(-1);
        scoped["updatedBefore"] = json!(0);
        scoped["createdSince"] = json!(-5);
        scoped["createdBefore"] = json!(4);
        let Some(BrowserRequest::Forward(wire)) =
            client_message(&request(scoped.clone()), &mut tab, "/workspace")
                .map_err(anyhow::Error::msg)?
        else {
            bail!("expected a directory-scoped search")
        };
        assert_eq!(serde_json::from_str::<Value>(&wire)?["params"], scoped);
    }
    for (name, value) in [
        ("currentAccountOnly", json!(false)),
        ("cursor", json!({"offset":25})),
        ("role", json!("tool")),
        ("role", Value::Null),
        ("cwd", json!("")),
        ("cwd", json!("/some\0path")),
        ("cwd", json!(["one", "two"])),
        ("gitBranch", json!(["feature"])),
        ("gitBranch", json!(" ")),
        ("updatedSince", json!("2025-01-01")),
        ("updatedBefore", json!(0.75)),
        ("createdSince", json!("yesterday")),
        ("createdBefore", json!(0.25)),
    ] {
        let mut invalid = p.clone();
        invalid[name] = value;
        assert!(client_message(&request(invalid), &mut tab, "/workspace").is_err());
    }
    Ok(())
}

#[test]
fn archived_session_search_requires_current_account_and_named_sources() -> anyhow::Result<()> {
    let mut tab = BrowserTab::default();
    let request = |p: &Value| json!({"id":5,"method":"thread/search","params":p}).to_string();
    let params = json!({
        "archived": true,
        "currentAccountOnly": true,
        "sourceKinds": ["cli", "vscode", "exec", "appServer", "subAgent"],
        "searchTerm": "garden",
        "sortKey": "recency_at",
        "limit": 25,
        "cursor": "opaque+/=next"
    });
    let Some(BrowserRequest::Forward(wire)) =
        client_message(&request(&params), &mut tab, "/workspace").map_err(anyhow::Error::msg)?
    else {
        bail!("expected a forwarded archived search")
    };
    assert_eq!(serde_json::from_str::<Value>(&wire)?["params"], params);
    for (name, value) in [
        ("currentAccountOnly", Value::Null),
        ("currentAccountOnly", json!(false)),
        ("sourceKinds", Value::Null),
        ("sourceKinds", json!([])),
        ("sourceKinds", json!(["cli", "unknown"])),
        ("sourceKinds", json!("cli")),
        ("archived", json!("true")),
        ("includeAttachedThreads", json!(true)),
    ] {
        let mut invalid = params.clone();
        invalid[name] = value;
        assert!(client_message(&request(&invalid), &mut tab, "/workspace").is_err());
    }
    Ok(())
}

#[test]
fn browser_actions_preserve_the_threads_permissions() {
    let mut tab = BrowserTab::default();
    for (method, params) in [
        ("thread/delete", json!({"threadId":"sample"})),
        (
            "turn/start",
            json!({"threadId":"sample","input":[],"approvalPolicy":"never"}),
        ),
        ("thread/resume", json!({"threadId":"sample","config":{}})),
    ] {
        let req = json!({"id":1,"method":method,"params":params}).to_string();
        assert!(client_message(&req, &mut tab, "/workspace").is_err());
    }
    let prompt = r#"{"id":3,"method":"turn/steer","params":{"threadId":"t","expectedTurnId":"a","input":[{"type":"text","text":"hi"}]}}"#;
    let preview = r#"{"id":4,"method":"thread/items/list","params":{"threadId":"t","turnId":"a","limit":16,"sortDirection":"desc","deferOutput":{"commandExecution":true,"mcpToolCall":true}}}"#;
    for request in [prompt, preview] {
        assert!(matches!(
            client_message(request, &mut tab, "/workspace"),
            Ok(Some(_))
        ));
    }
}

#[test]
fn queue_reorder_requires_the_current_writable_session() -> anyhow::Result<()> {
    let request = |thread: &str| {
        json!({"id":12,"method":"thread/queue/reorder","params":{"threadId":thread,"queuedSubmissionIds":["c","b","a"]}}).to_string()
    };
    let mut tab = BrowserTab::default();
    tab.thread = Some(serde_json::from_value(
        json!({"id":"t","cwd":"/fixture", "canAcceptDirectInput":true}),
    )?);
    assert!(client_message(&request("t"), &mut tab, "/fixture").is_err());
    tab.interactive_attachment = true;
    assert!(client_message(&request("other"), &mut tab, "/fixture").is_err());
    assert!(matches!(
        client_message(&request("t"), &mut tab, "/fixture"),
        Ok(Some(BrowserRequest::Forward(_)))
    ));
    tab.thread.as_mut().unwrap().direct_input = Some(false);
    assert!(client_message(&request("t"), &mut tab, "/fixture").is_err());
    Ok(())
}

#[test]
fn force_restart_requires_a_negotiated_drain_and_its_identifier() {
    let id = uuid::Uuid::now_v7();
    let request =
        json!({"id":1,"method":"web/daemon/forceRestart","params":{"drainId":id}}).to_string();
    let mut tab = BrowserTab::default();
    assert!(client_message(&request, &mut tab, "/workspace").is_err());
    tab.home = Some(PathBuf::from("/workspace"));
    tab.requested_drain = true;
    assert!(client_message(&request, &mut tab, "/workspace").is_err());
    tab.supports_drain = true;
    assert!(!forward_daemon(
        r#"{"method":"web/daemon/drainState","params":{"draining":false}}"#,
        &mut tab
    ));
    assert!(matches!(client_message(&request, &mut tab, "/workspace"),
        Ok(Some(BrowserRequest::ForceRestart(_, params))) if params.drain_id == id));
    assert!(
        client_message(
            &request.replace(&id.to_string(), ""),
            &mut tab,
            "/workspace"
        )
        .is_err()
    );
}

#[test]
fn only_outstanding_browser_approval_requests_can_be_answered() {
    let mut tab = BrowserTab::default();
    let approval =
        r#"{"id":77,"method":"item/commandExecution/requestApproval","params":{"threadId":"t"}}"#;
    let answer = r#"{"id":77,"result":{"decision":"accept"}}"#;
    assert!(matches!(
        client_message(answer, &mut tab, "/workspace"),
        Ok(None)
    ));
    assert!(!forward_daemon(
        r#"{"id":77,"method":"account/chatgptAuthTokens/refresh"}"#,
        &mut tab
    ));
    assert!(matches!(
        client_message(answer, &mut tab, "/workspace"),
        Ok(None)
    ));
    assert!(forward_daemon(approval, &mut tab));
    assert!(matches!(
        client_message(answer, &mut tab, "/workspace"),
        Ok(Some(_))
    ));
    assert!(matches!(
        client_message(answer, &mut tab, "/workspace"),
        Ok(None)
    ));
    assert!(forward_daemon(approval, &mut tab));
    assert!(forward_daemon(
        r#"{"method":"serverRequest/resolved","params":{"threadId":"t","requestId":77}}"#,
        &mut tab
    ));
    assert!(matches!(
        client_message(answer, &mut tab, "/workspace"),
        Ok(None)
    ));
}

#[test]
fn new_threads_start_in_the_cli_working_directory() -> anyhow::Result<()> {
    for (params, expected) in [
        (json!({}), "/workspace"),
        (json!({"cwd":null}), "/workspace"),
        (json!({"cwd":"/selected"}), "/selected"),
    ] {
        let payload = json!({"id":11,"method":"thread/start","params":params}).to_string();
        let mut tab = BrowserTab::default();
        let BrowserRequest::Forward(text) = client_message(&payload, &mut tab, "/workspace")
            .map_err(anyhow::Error::msg)?
            .context("request dropped")?
        else {
            bail!("thread/start was not forwarded");
        };
        assert_eq!(
            serde_json::from_str::<Value>(&text)?["params"]["cwd"],
            expected
        );
    }
    Ok(())
}

#[test]
fn new_session_reasoning_summary_is_the_only_permitted_config_override() -> anyhow::Result<()> {
    for value in ["auto", "concise", "detailed", "none"] {
        let config = json!({"model_reasoning_summary": value});
        let payload = json!({"id": 3, "method": "thread/start", "params": {"config": config}});
        let mut tab = BrowserTab::default();
        let Some(BrowserRequest::Forward(text)) =
            client_message(&payload.to_string(), &mut tab, "/sample")
                .map_err(anyhow::Error::msg)?
        else {
            bail!("expected session creation to reach the daemon");
        };
        assert_eq!(
            serde_json::from_str::<Value>(&text)?["params"],
            json!({"cwd": "/sample", "config": config})
        );
    }
    for config in [
        json!(null),
        json!([]),
        json!({}),
        json!({"model_reasoning_summary": null}),
        json!({"model_reasoning_summary": "unknown"}),
        json!({"model_reasoning_summary": ["auto"]}),
        json!({"model_reasoning_summary": "auto", "model": "other"}),
        json!({"model": "other"}),
    ] {
        let payload = json!({"id": 3, "method": "thread/start", "params": {"config": config}});
        let mut tab = BrowserTab::default();
        assert!(client_message(&payload.to_string(), &mut tab, "/sample").is_err());
    }
    Ok(())
}

#[tokio::test]
async fn serves_the_same_pinned_section_as_the_tui_and_limits_section_edits() -> anyhow::Result<()>
{
    let html = static_asset(http::Uri::from_static("/"), HeaderMap::new()).await;
    let body = axum::body::to_bytes(html.into_body(), 1 << 20).await?;
    assert!(
        std::str::from_utf8(&body)?.contains(&format!("content=\"{PINNED_THREAD_SECTION_ID}\""))
    );
    for (params, allowed) in [
        (
            json!({"threadId":"a","sectionId":PINNED_THREAD_SECTION_ID}),
            true,
        ),
        (json!({"threadId":"a","sectionId":null}), true),
        (
            json!({"threadId":"a","sectionId":PINNED_THREAD_SECTION_ID,"beforeThreadId":"b"}),
            true,
        ),
        (
            json!({"threadId":"a","sectionId":PINNED_THREAD_SECTION_ID,"beforeThreadId":"a"}),
            false,
        ),
        (
            json!({"threadId":"a","sectionId":PINNED_THREAD_SECTION_ID,"beforeThreadId":10}),
            false,
        ),
        (
            json!({"threadId":"a","sectionId":PINNED_THREAD_SECTION_ID,"beforeThreadId":""}),
            false,
        ),
        (
            json!({"threadId":"a","sectionId":"custom","beforeThreadId":"b"}),
            false,
        ),
        (json!({"threadId":"a","sectionId":"custom"}), false),
        (json!({"threadId":"a"}), false),
        (
            json!({"threadId":"a","sectionId":null,"beforeThreadId":"b"}),
            false,
        ),
    ] {
        let req = json!({"method":"thread/section/move", "id":1, "params":params});
        assert_eq!(allow_client_request(&serde_json::from_value(req)?), allowed);
    }
    Ok(())
}

#[test]
fn human_command_requires_one_listed_one_time_decision() {
    let mut tab = BrowserTab::default();
    let request = |command: &str, choices: Value| {
        json!({"id":91,"method":"item/commandExecution/requestApproval","params":{"kind":"humanCommand","command":command,"availableDecisions":choices}}).to_string()
    };
    let answer = |decision: Value| json!({"id":91,"result":{"decision":decision}}).to_string();
    let choices = json!(["accept", "decline", "cancel"]);
    for decision in ["accept", "decline", "cancel"] {
        assert!(forward_daemon(&request("pwd", choices.clone()), &mut tab));
        for invalid in [
            json!("acceptForSession"),
            json!({"acceptWithExecpolicyAmendment":{"execpolicyAmendment":["pwd"]}}),
            json!({"applyNetworkPolicyAmendment":{}}),
        ] {
            assert!(matches!(
                client_message(&answer(invalid), &mut tab, "/workspace"),
                Ok(None)
            ));
        }
        assert!(matches!(
            client_message(
                r#"{"id":91,"result":{"decision":"accept","grant":true}}"#,
                &mut tab,
                "/workspace"
            ),
            Ok(None)
        ));
        assert!(matches!(
            client_message(&answer(json!(decision)), &mut tab, "/workspace"),
            Ok(Some(_))
        ));
        assert!(matches!(
            client_message(&answer(json!(decision)), &mut tab, "/workspace"),
            Ok(None)
        ));
    }
    for (command, offers) in [("", choices), ("pwd", json!(["decline"]))] {
        assert!(forward_daemon(&request(command, offers), &mut tab));
        assert!(matches!(
            client_message(&answer(json!("accept")), &mut tab, "/workspace"),
            Ok(None)
        ));
        assert!(matches!(
            client_message(&answer(json!("decline")), &mut tab, "/workspace"),
            Ok(Some(_))
        ));
    }
}

#[test]
fn model_summary_support_is_advertised_only_to_requesting_tabs() -> anyhow::Result<()> {
    for (params, expected) in [
        (json!({}), None),
        (json!({"webModelSummary":false}), None),
        (json!({"webModelSummary":true}), Some(true)),
    ] {
        let mut tab = BrowserTab::default();
        let req = json!({"id":1,"method":"initialize","params":params});
        assert!(matches!(
            client_message(&req.to_string(), &mut tab, "/"),
            Ok(Some(BrowserRequest::Forward(_)))
        ));
        let reply = json!({"id":1,"result":{"userAgent":"codex/0.178.0","webModelSummary":true}});
        let message = browser_daemon_message(&reply.to_string(), &mut tab, true)
            .context("initialize reply")?
            .into_owned();
        let selected: Value = serde_json::from_str(&message)?;
        assert_eq!(selected["result"]["webModelSummary"].as_bool(), expected);
    }
    Ok(())
}

#[test]
fn model_summary_pages_keep_the_selected_visible_model_and_provider() -> anyhow::Result<()> {
    let mut tab = BrowserTab::default();
    let params = json!({"model":"alias","modelProvider":"river","limit":50,"cursor":null});
    let request = json!({"id":3,"method":model_summary::METHOD,"params":params});
    let Ok(Some(BrowserRequest::Forward(message))) =
        client_message(&request.to_string(), &mut tab, "/")
    else {
        panic!("expected model catalog read");
    };
    let forwarded: Value = serde_json::from_str(&message)?;
    assert_eq!(forwarded["method"], "model/list");
    assert_eq!(
        forwarded["params"],
        json!({"limit":50,"cursor":null,"modelProvider":"river"})
    );
    let wire: RequestId = serde_json::from_value(forwarded["id"].clone())?;
    assert_eq!(tab.interrupted_read_id(&wire), Some(RequestId::Integer(3)));
    let row = json!({"id":"alias","model":"stream","displayName":"River \"preview\"","defaultReasoningEffort":"medium",
        "description":"Only the picker needs this.","supportedReasoningEfforts":[{"reasoningEffort":"high"}]});
    let mut hidden = row.clone();
    hidden["hidden"] = true.into();
    let respond = |result: Value, tab: &mut BrowserTab| -> anyhow::Result<Value> {
        let message = json!({"id":wire,"result":result}).to_string();
        Ok(serde_json::from_str(
            &browser_daemon_message(&message, tab, true).context("summary")?,
        )?)
    };
    assert_eq!(
        respond(json!({"data":[hidden],"nextCursor":"next"}), &mut tab)?,
        json!({"id":3,"result":{"data":[],"nextCursor":"next"}})
    );
    assert_eq!(
        respond(json!({"data":[row],"nextCursor":"later"}), &mut tab)?,
        json!({"id":3,"result":{"data":[{"id":"alias","model":"stream","displayName":"River \"preview\"","defaultReasoningEffort":"medium"}],"nextCursor":"later"}})
    );
    let exact = json!({"id":"other","model":"alias","displayName":"Canonical","defaultReasoningEffort":"low"});
    let page = respond(json!({"data":[exact],"nextCursor":"unused"}), &mut tab)?;
    assert_eq!(page["result"]["data"][0]["displayName"], "Canonical");
    assert!(page["result"]["nextCursor"].is_null());
    assert_eq!(
        respond(json!({"data":"invalid","nextCursor":null}), &mut tab)?["error"]["code"],
        -32603
    );
    let error = json!({"code":-32603,"message":"Model catalog unavailable","data":{"retry":true}});
    let message = json!({"id":wire,"error":error}).to_string();
    let reply: Value = serde_json::from_str(
        &browser_daemon_message(&message, &mut tab, true).context("catalog error")?,
    )?;
    assert_eq!(reply, json!({"id":3,"error":error}));
    let denied = json!({"id":wire,"method":"model/list","params":{}});
    assert!(client_message(&denied.to_string(), &mut tab, "/").is_err());
    let mut invalid = request;
    invalid["params"]["includeHidden"] = true.into();
    assert!(client_message(&invalid.to_string(), &mut tab, "/").is_err());
    Ok(())
}

#[test]
fn composer_commands_only_allow_catalog_reads_compaction_and_model_settings() -> anyhow::Result<()>
{
    for (method, params, allowed) in [
        ("skills/list", json!({"cwds":["/work"]}), true),
        ("skills/list", json!({"forceReload":true}), false),
        ("skills/config/write", json!({"path":"/tmp/skill"}), false),
        ("model/list", json!({"limit":50,"cursor":null}), true),
        (
            "model/list",
            json!({"limit":50,"cursor":"next","modelProvider":"sample"}),
            true,
        ),
        ("model/list", json!({"modelProvider":null}), true),
        ("model/list", json!({"modelProvider":{}}), false),
        ("model/list", json!({"modelProvider":"  "}), false),
        ("model/list", json!({"modelProvider":"a\nb"}), false),
        (
            "model/list",
            json!({"modelProvider":"sample","baseUrl":"https://example.org"}),
            false,
        ),
        (
            "thread/settings/update",
            json!({"threadId":"t","model":"m","effort":"high"}),
            true,
        ),
        (
            "thread/settings/update",
            json!({"threadId":"t","serviceTier":null}),
            true,
        ),
        (
            "thread/settings/update",
            json!({"threadId":"t","model":"m","serviceTier":"priority"}),
            true,
        ),
        (
            "thread/settings/update",
            json!({"threadId":"t","serviceTier":{}}),
            false,
        ),
        (
            "thread/settings/update",
            json!({"threadId":"t","serviceTier":""}),
            false,
        ),
        (
            "thread/settings/update",
            json!({"threadId":"t","approvalPolicy":"never"}),
            false,
        ),
        (
            "thread/settings/update",
            json!({"threadId":"t","sandboxPolicy":{"type":"dangerFullAccess"}}),
            false,
        ),
        ("thread/compact/start", json!({"threadId":"t"}), true),
        (
            "thread/shellCommand",
            json!({"threadId":"t","command":"pwd"}),
            false,
        ),
    ] {
        let req = json!({"method":method,"id":1,"params":params});
        assert_eq!(allow_client_request(&serde_json::from_value(req)?), allowed);
    }
    Ok(())
}

#[test]
fn service_tier_discovery_uses_thread_feature_flags_and_legacy_shared_switch() -> anyhow::Result<()>
{
    let fast = json!({"name":"fast_mode","enabled":true});
    let fast_off = json!({"name":"fast_mode","enabled":false});
    let ultra = json!({"name":"ultrafast_mode","enabled":true});
    let ultra_off = json!({"name":"ultrafast_mode","enabled":false});
    for (features, expected) in [
        (vec![fast.clone()], json!({"fast":true,"ultrafast":true})),
        (
            vec![fast_off.clone()],
            json!({"fast":false,"ultrafast":false}),
        ),
        (
            vec![fast, ultra_off],
            json!({"fast":true,"ultrafast":false}),
        ),
        (
            vec![fast_off, ultra],
            json!({"fast":false,"ultrafast":true}),
        ),
        (
            vec![json!({"name":"other","enabled":true})],
            json!({"fast":false,"ultrafast":false}),
        ),
    ] {
        assert_eq!(service_tier_flags(&features)?, expected);
    }
    assert!(service_tier_flags(&[json!({"name":"fast_mode","enabled":"false"})]).is_err());
    Ok(())
}

#[test]
fn service_tier_reads_and_writes_require_the_selected_writable_thread() {
    let mut tab = BrowserTab {
        daemon_release: Some((0, 133, 0, true)),
        ..Default::default()
    };
    let request = |tab: &mut BrowserTab, method, params| {
        client_message(
            &json!({"id":1,"method":method,"params":params}).to_string(),
            tab,
            "/project",
        )
    };
    for writable in [false, true] {
        assert!(request(&mut tab, "thread/resume", json!({"threadId":"one"})).is_ok());
        forward_daemon(&json!({"id":1,"result":{"thread":{"id":"one","cwd":"/project","canAcceptDirectInput":writable}}}).to_string(), &mut tab);
        for (id, allowed) in [("one", writable), ("two", false)] {
            assert_eq!(
                request(&mut tab, "web/serviceTiers/read", json!({"threadId":id})).is_ok(),
                allowed
            );
            assert_eq!(
                request(
                    &mut tab,
                    "thread/settings/update",
                    json!({"threadId":id,"serviceTier":null})
                )
                .is_ok(),
                allowed
            );
        }
        assert!(
            request(
                &mut tab,
                "web/serviceTiers/read",
                json!({"threadId":"one","cwd":"/other"})
            )
            .is_err()
        );
    }
    tab.daemon_release = Some((0, 132, 0, true));
    assert!(request(&mut tab, "web/serviceTiers/read", json!({"threadId":"one"})).is_err());
}

#[test]
fn restore_decisions_require_a_confirmed_writable_resume_and_daemon_home() {
    let mut tab = BrowserTab {
        daemon_release: Some((0, 178, 0, true)),
        home: Some(PathBuf::from("/home/test")),
        ..Default::default()
    };
    let check = |tab: &mut BrowserTab, owner: &str, resumed: bool| {
        client_message(
        &json!({"id":10,"method":"web/modelRestore/read","params":{"threadId":owner,"view":{"mode":"default","resumed":resumed}}}).to_string(),tab,"/project")
    };
    for (method, writable, allowed) in [
        ("thread/start", true, false),
        ("thread/fork", true, false),
        ("thread/resume", false, false),
        ("thread/resume", true, true),
    ] {
        let params = if method == "thread/start" {
            json!({})
        } else {
            json!({"threadId":"one"})
        };
        assert!(
            client_message(
                &json!({"id":1,"method":method,"params":params}).to_string(),
                &mut tab,
                "/project"
            )
            .is_ok()
        );
        forward_daemon(&json!({"id":1,"result":{"thread":{"id":"one","cwd":"/project","canAcceptDirectInput":writable}}}).to_string(),&mut tab);
        assert_eq!(check(&mut tab, "one", true).is_ok(), allowed);
        assert!(check(&mut tab, "one", false).is_err());
        assert!(check(&mut tab, "two", true).is_err());
    }
    tab.home = None;
    assert!(check(&mut tab, "one", true).is_err());
}

#[test]
fn a_model_trial_read_belongs_to_the_open_writable_session() {
    let mut tab = BrowserTab {
        daemon_release: Some((0, 178, 0, true)),
        ..Default::default()
    };
    let request = |tab: &mut BrowserTab, owner, view| {
        client_message(
            &json!({"id":2,"method":"web/modelTrial/read","params":{"threadId":owner,"view":view}})
                .to_string(),
            tab,
            "/project",
        )
    };
    let view = json!({"resumed":true,"mode":"default"});
    assert!(request(&mut tab, "one", view.clone()).is_err());
    for writable in [false, true] {
        assert!(
            client_message(
                r#"{"id":1,"method":"thread/resume","params":{"threadId":"one"}}"#,
                &mut tab,
                "/project"
            )
            .is_ok()
        );
        forward_daemon(&json!({"id":1,"result":{"thread":{"id":"one","cwd":"/project","canAcceptDirectInput":writable}}}).to_string(), &mut tab);
        assert_eq!(request(&mut tab, "one", view.clone()).is_ok(), writable);
        assert!(request(&mut tab, "two", view.clone()).is_err());
    }
    assert!(
        request(
            &mut tab,
            "one",
            json!({"resumed":true,"mode":"default","cwd":"/other"})
        )
        .is_err()
    );
    tab.daemon_release = Some((0, 177, 3, true));
    assert!(request(&mut tab, "one", view).is_err());
}

#[test]
fn web_plan_mode_preserves_native_developer_instructions() -> anyhow::Result<()> {
    let mut req = json!({"method":"thread/settings/update","id":1,"params":{"threadId":"t","collaborationMode":{"mode":"plan","settings":{"model":"current","reasoning_effort":"high","developer_instructions":null}}}});
    assert!(allow_client_request(&serde_json::from_value(req.clone())?));
    req["params"]["collaborationMode"]["settings"]["developer_instructions"] = json!("custom");
    assert!(!allow_client_request(&serde_json::from_value(req)?));
    Ok(())
}

#[test]
fn file_mentions_search_only_the_daemon_confirmed_directory() -> anyhow::Result<()> {
    let mut tab = BrowserTab::default();
    let temp = tempfile::tempdir()?;
    let repo = temp.path().join("repo");
    let sub = repo.join("sub");
    let send =
        |tab: &mut BrowserTab, id: i64, method: &str, params: Value| -> anyhow::Result<Value> {
            let text = json!({"id":id,"method":method,"params":params}).to_string();
            let Some(BrowserRequest::Forward(message)) =
                client_message(&text, tab, "/work").map_err(anyhow::Error::msg)?
            else {
                bail!("request was not forwarded");
            };
            Ok(serde_json::from_str(&message)?)
        };
    let mention = json!({"threadId":"one","query":"notes"});
    send(&mut tab, 1, "thread/resume", json!({"threadId":"one"}))?;
    assert!(forward_daemon(
        r#"{"id":9,"result":{"thread":{"id":"one","cwd":"/other"}}}"#,
        &mut tab
    ));
    assert!(send(&mut tab, 2, "web/threadFileSearch", mention.clone()).is_err());
    assert!(forward_daemon(
        &json!({"id":1,"result":{"thread":{"id":"one","cwd":repo}}}).to_string(),
        &mut tab
    ));
    let result = send(&mut tab, 2, "web/threadFileSearch", mention.clone())?;
    assert_eq!(result["method"], "fuzzyFileSearch");
    assert_eq!(result["params"]["roots"], json!([repo]));
    assert_eq!(result["params"]["query"], "notes");
    let again = send(&mut tab, 3, "web/threadFileSearch", mention.clone())?;
    assert!(result["params"]["cancellationToken"].is_string());
    assert_eq!(
        result["params"]["cancellationToken"],
        again["params"]["cancellationToken"]
    );
    for (method, params) in [
        ("fuzzyFileSearch", json!({"roots":["/"],"query":"notes"})),
        (
            "web/threadFileSearch",
            json!({"threadId":"one","query":"notes","roots":["/"]}),
        ),
        (
            "web/threadFileSearch",
            json!({"threadId":"one","query":"a".repeat(257)}),
        ),
        (
            "web/threadFileSearch",
            json!({"threadId":"two","query":"notes"}),
        ),
    ] {
        assert!(send(&mut tab, 4, method, params).is_err());
    }
    assert!(forward_daemon(
        &json!({"method":"thread/settings/updated","params":{"threadId":"one","threadSettings":{"cwd":sub}}}).to_string(),
        &mut tab
    ));
    let current = send(&mut tab, 4, "web/threadFileSearch", mention.clone())?;
    assert_eq!(current["params"]["roots"], json!([sub]));
    send(&mut tab, 5, "thread/unsubscribe", json!({"threadId":"one"}))?;
    assert!(send(&mut tab, 6, "web/threadFileSearch", mention).is_err());
    Ok(())
}

#[test]
fn restores_only_the_attached_threads_latest_recorded_usage() -> anyhow::Result<()> {
    let home = tempfile::tempdir()?;
    let id = ThreadId::new();
    let other = ThreadId::new();
    let filename = format!("rollout-2026-12-02T00-00-00-{id}.jsonl");
    let parent = home
        .path()
        .join(codex_rollout::SESSIONS_SUBDIR)
        .join("2026/12/02");
    std::fs::create_dir_all(&parent)?;
    let path = parent.join(&filename);
    let record = |last: i64, total: i64, window: i64| {
        let usage = |n: i64| json!({"input_tokens":n,"cached_input_tokens":0,"output_tokens":0,"reasoning_output_tokens":0,"total_tokens":n});
        json!({"timestamp":"2026-12-02T00:00:00Z","type":"event_msg","payload":{"type":"token_count","info":{"last_token_usage":usage(last),"total_token_usage":usage(total),"model_context_window":window},"rate_limits":null}}).to_string()
    };
    let marker = json!({"timestamp":"t","type":"turn_context","payload":{"model":"current","cwd":parent,"approval_policy":"on-request","sandbox_policy":{"type":"read-only"}}});
    let large_tool_output = "z".repeat(9 * 1024 * 1024);
    let content = format!(
        "{marker}\n{}\n{}\n{}\n{{\"toolOutput\":\"{large_tool_output}\"}}\n{{",
        record(521, 6100, 4000),
        record(409, 9000, 4096),
        r#"{"timestamp":"t","type":"event_msg","payload":{"type":"token_count","info":null,"rate_limits":null}}"#
    );
    std::fs::write(&path, &content)?;
    let outside = home.path().join(&filename);
    std::fs::write(&outside, &content)?;
    assert!(context::saved_usage(home.path(), &outside, id, None, || false).is_none());
    assert!(context::saved_usage(home.path(), &path, other, None, || false).is_none());
    let mut tab = BrowserTab::default();
    let read =
        |tab: &mut BrowserTab, request: Value| client_message(&request.to_string(), tab, "/work");
    let context_request = |thread: ThreadId| json!({"method":"web/threadContext","id":4,"params":{"threadId":thread}});
    assert!(read(&mut tab, context_request(id)).is_err());
    read(&mut tab, json!({"id":1,"method":"initialize","params":{}}))
        .map_err(anyhow::Error::msg)?;
    forward_daemon(
        &json!({"id":1,"result":{"codexHome":home.path()}}).to_string(),
        &mut tab,
    );
    read(
        &mut tab,
        json!({"id":2,"method":"thread/resume","params":{"threadId":id}}),
    )
    .map_err(anyhow::Error::msg)?;
    // A read-only session can return metadata through thread/read after resume fails.
    forward_daemon(
        &json!({"id":2,"error":{"code":-1,"message":"Session is read-only"}}).to_string(),
        &mut tab,
    );
    read(
        &mut tab,
        json!({"id":3,"method":"thread/read","params":{"threadId":id}}),
    )
    .map_err(anyhow::Error::msg)?;
    forward_daemon(
        &json!({"id":3,"result":{"thread":{"id":id,"cwd":"/work","path":path,"model":"current"}}})
            .to_string(),
        &mut tab,
    );
    assert!(read(&mut tab, context_request(other)).is_err());
    assert!(
        read(
            &mut tab,
            json!({"id":4,"method":"web/threadContext","params":{"threadId":id,"path":outside}})
        )
        .is_err()
    );
    let Some(BrowserRequest::ThreadContext(superseded)) =
        read(&mut tab, context_request(id)).map_err(anyhow::Error::msg)?
    else {
        bail!("expected pending snapshot");
    };
    let Some(BrowserRequest::ThreadContext(latest)) =
        read(&mut tab, context_request(id)).map_err(anyhow::Error::msg)?
    else {
        bail!("expected replacement snapshot");
    };
    assert!(superseded.cancel.is_closed());
    assert!(!latest.cancel.is_closed());
    for compressed in [false, true] {
        if compressed {
            std::fs::write(
                path.with_extension("jsonl.zst"),
                zstd::encode_all(content.as_bytes(), 1)?,
            )?;
            std::fs::remove_file(&path)?;
        }
        let Some(BrowserRequest::ThreadContext(request)) =
            read(&mut tab, context_request(id)).map_err(anyhow::Error::msg)?
        else {
            bail!("expected usage read");
        };
        assert!(
            context::saved_usage(home.path(), &path, id, Some("different"), || false).is_none()
        );
        assert!(context::saved_usage(home.path(), &path, id, None, || true).is_none());
        let snapshot: Value = serde_json::from_str(&request.response())?;
        let usage = &snapshot["result"]["tokenUsage"];
        assert_eq!(usage["total"]["totalTokens"], 9000);
        assert_eq!(usage["last"]["totalTokens"], 409);
        assert_eq!(usage["modelContextWindow"], 4096);
    }
    Ok(())
}

#[cfg(unix)]
async fn tab(
    addr: SocketAddr,
) -> anyhow::Result<WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>> {
    let host = addr.to_string();
    Ok(connect_async(request(
        addr,
        &host,
        &format!("http://{host}"),
        &format!("{PROTOCOL}, {TOKEN_PREFIX}{TEST_TOKEN}"),
    )?)
    .await?
    .0)
}

#[cfg(unix)]
async fn next<S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin>(
    peer: &mut WebSocketStream<S>,
) -> anyhow::Result<Value> {
    let response = tokio::time::timeout(Duration::from_secs(3), peer.next())
        .await?
        .context("closed tab")??;
    Ok(serde_json::from_str(&response.into_text()?)?)
}

#[cfg(unix)]
#[tokio::test]
async fn large_browser_replies_preserve_json_and_negotiation() -> anyhow::Result<()> {
    let dir = tempfile::tempdir()?;
    let socket = dir.path().join("large.sock");
    let listener = tokio::net::UnixListener::bind(&socket)?;
    let addr = start_web(&socket).await?;
    let value = "🌊a".repeat(2_600_000);
    let large = json!({"id":91,"result":{"sample":value}}).to_string();
    let small = r#"{"id":92,"result":{}}"#;
    for (chunks, startup) in [(true, false), (true, true), (false, false)] {
        let mut protocols = format!("{PROTOCOL}, {TOKEN_PREFIX}{TEST_TOKEN}");
        if chunks {
            protocols.push_str(", codex-rpc-chunks-v1");
        }
        if startup {
            protocols.push_str(", codex-web-startup-v1, codex-route.catalog");
        }
        let upgrade = connect_async(request(
            addr,
            &addr.to_string(),
            &format!("http://{addr}"),
            &protocols,
        )?);
        let accept = async {
            anyhow::Ok(tokio_tungstenite::accept_async(listener.accept().await?.0).await?)
        };
        let ((mut browser, response), mut daemon) =
            tokio::try_join!(async { anyhow::Ok(upgrade.await?) }, accept)?;
        assert_eq!(
            response.headers()[header::SEC_WEBSOCKET_PROTOCOL],
            if startup { STARTUP_PROTOCOL } else { PROTOCOL }
        );
        if startup {
            assert_eq!(next(&mut daemon).await?["method"], "initialize");
        }
        let (first, second) = (
            DaemonMessage::text(large.clone()),
            DaemonMessage::text(small),
        );
        let write = async {
            daemon.send(first).await?;
            daemon.send(second).await?;
            anyhow::Ok(())
        };
        let receive = async {
            let first = browser.next().await.context("large response")??;
            if chunks {
                let DaemonMessage::Binary(header) = first else {
                    bail!("expected a binary length")
                };
                let size = u32::from_be_bytes(header[..].try_into()?) as usize;
                assert_eq!(size, large.len());
                let mut received = Vec::with_capacity(size);
                while received.len() < size {
                    let DaemonMessage::Binary(part) = browser.next().await.context("chunk")??
                    else {
                        bail!("expected a binary chunk")
                    };
                    assert_eq!(part.len(), (size - received.len()).min(64 * 1024));
                    received.extend_from_slice(&part);
                }
                assert_eq!(received, large.as_bytes());
            } else {
                assert_eq!(first.into_text()?.as_str(), large);
            }
            assert_eq!(
                browser
                    .next()
                    .await
                    .context("small response")??
                    .into_text()?
                    .as_str(),
                small
            );
            anyhow::Ok(())
        };
        tokio::time::timeout(Duration::from_secs(15), async {
            tokio::try_join!(write, receive)
        })
        .await??;
    }
    Ok(())
}

#[cfg(unix)]
#[tokio::test]
async fn side_recent_discards_pending_results_after_an_account_change() -> anyhow::Result<()> {
    let dir = tempfile::tempdir()?;
    let socket = dir.path().join("recent.sock");
    let listener = tokio::net::UnixListener::bind(&socket)?;
    let addr = start_web(&socket).await?;
    let accept =
        || async { anyhow::Ok(tokio_tungstenite::accept_async(listener.accept().await?.0).await?) };
    let (mut browser, mut daemon) = tokio::try_join!(tab(addr), accept())?;
    let info = json!({"userAgent":"codex/0.180.0","codexHome":dir.path()});
    let reply = |req: &Value, result: &Value| {
        DaemonMessage::text(json!({"id":req["id"],"result":result}).to_string())
    };
    browser
        .send(DaemonMessage::text(
            r#"{"id":1,"method":"initialize","params":{}}"#,
        ))
        .await?;
    let init = next(&mut daemon).await?;
    daemon.send(reply(&init, &info)).await?;
    assert_eq!(
        next(&mut browser).await?["result"]["codexHome"],
        info["codexHome"]
    );

    let parent = ThreadId::new();
    let request =
        json!({"id":2,"method":"web/sideConversation/recent","params":{"threadIds":[parent]}});
    browser
        .send(DaemonMessage::text(request.to_string()))
        .await?;
    let mut lookup = accept().await?;
    let init = next(&mut lookup).await?;
    lookup.send(reply(&init, &info)).await?;
    assert_eq!(next(&mut lookup).await?["method"], "initialized");
    let pending = next(&mut lookup).await?;
    assert_eq!(pending["params"]["includedThreadIds"], json!([parent]));
    let notice = json!({"method":"account/updated","params":{"reason":"login"}});
    daemon.send(DaemonMessage::text(notice.to_string())).await?;
    let replies = [next(&mut browser).await?, next(&mut browser).await?];
    assert!(replies.contains(&notice));
    let stale = replies
        .iter()
        .find(|m| m["id"] == 2)
        .context("cancelled lookup")?;
    assert_eq!(stale["error"]["code"], -32000);
    assert!(stale.get("result").is_none());
    assert!(!matches!(
        tokio::time::timeout(Duration::from_secs(3), lookup.next()).await?,
        Some(Ok(DaemonMessage::Text(_)))
    ));
    Ok(())
}

#[cfg(unix)]
#[tokio::test]
async fn side_recent_watches_only_verified_parents_in_the_current_account() -> anyhow::Result<()> {
    let home = tempfile::tempdir()?;
    let socket = home.path().join("catalog.sock");
    let daemon = tokio::net::UnixListener::bind(&socket)?;
    let web = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await?;
    let addr = web.local_addr()?;
    let service = Arc::new(WebState::new(
        &socket,
        addr.port(),
        TEST_TOKEN,
        home.path(),
        home.path(),
    )?);
    let changes = service.side_changes.clone();
    tokio::spawn(axum::serve(web, routes(service)).into_future());
    let accept =
        || async { anyhow::Ok(tokio_tungstenite::accept_async(daemon.accept().await?.0).await?) };
    let (mut browser, mut primary) = tokio::try_join!(tab(addr), accept())?;
    let wire = |v: Value| DaemonMessage::text(v.to_string());
    let reply = |req: &Value, result: Value| wire(json!({"id":req["id"],"result":result}));
    let info = json!({"userAgent":"codex/0.180.0","codexHome":home.path()});
    browser
        .send(wire(json!({"id":1,"method":"initialize","params":{}})))
        .await?;
    let init = next(&mut primary).await?;
    primary.send(reply(&init, info.clone())).await?;
    assert_eq!(
        next(&mut browser).await?["result"]["codexHome"],
        info["codexHome"]
    );

    let [owner, hidden, selected] = std::array::from_fn(|_| ThreadId::new());
    let notice = |id| json!({"method":"web/sideConversation/changed","params":{"threadId":id}});
    let select = |id| {
        wire(
            json!({"id":id,"method":"thread/resume","params":{"threadId":selected,"excludeTurns":true}}),
        )
    };
    let current = json!({"thread":{"id":selected,"cwd":home.path(),"ephemeral":false,"canAcceptDirectInput":true}});
    browser.send(select(2)).await?;
    let resume = next(&mut primary).await?;
    primary.send(reply(&resume, current.clone())).await?;
    assert_eq!(
        next(&mut browser).await?["result"]["thread"]["id"],
        selected.to_string()
    );
    browser.send(wire(json!({"id":3,"method":"web/sideConversation/recent","params":{"threadIds":[owner,hidden]}}))).await?;
    let mut lookup = accept().await?;
    let init = next(&mut lookup).await?;
    lookup.send(reply(&init, info)).await?;
    assert_eq!(next(&mut lookup).await?["method"], "initialized");
    let owners = next(&mut lookup).await?;
    assert_eq!(
        owners["params"]["includedThreadIds"],
        json!([owner, hidden])
    );
    assert_eq!(owners["params"]["currentAccountOnly"], true);

    // The selected parent's notice follows both unverified changes on the same broadcast channel.
    changes.send(hidden)?;
    changes.send(owner)?;
    changes.send(selected)?;
    assert_eq!(next(&mut browser).await?, notice(selected));
    let row = json!({"id":owner,"historyMode":"paginated","ephemeral":false,"path":home.path().join("owner.jsonl")});
    let empty = json!({"data":[],"nextCursor":null});
    lookup
        .send(reply(&owners, json!({"data":[row],"nextCursor":null})))
        .await?;
    let remaining = next(&mut lookup).await?;
    assert_eq!(remaining["params"]["includedThreadIds"], json!([hidden]));
    lookup.send(reply(&remaining, empty.clone())).await?;
    let recent = next(&mut lookup).await?;
    assert_eq!(recent["params"]["attachedToThreadId"], owner.to_string());
    assert!(recent["params"]["updatedSince"].is_null());
    lookup.send(reply(&recent, empty)).await?;
    assert_eq!(
        next(&mut browser).await?,
        json!({"id":3,"result":{"chats":[]}})
    );
    assert_eq!(next(&mut browser).await?, notice(owner));

    changes.send(hidden)?;
    changes.send(owner)?;
    changes.send(selected)?;
    assert_eq!(next(&mut browser).await?, notice(owner));
    assert_eq!(next(&mut browser).await?, notice(selected));
    let switched = json!({"method":"account/updated","params":{"reason":"login"}});
    primary.send(wire(switched.clone())).await?;
    assert_eq!(next(&mut browser).await?, switched);
    browser.send(select(4)).await?;
    let resume = next(&mut primary).await?;
    primary.send(reply(&resume, current)).await?;
    assert_eq!(next(&mut browser).await?["id"], 4);
    changes.send(owner)?;
    changes.send(hidden)?;
    changes.send(selected)?;
    assert_eq!(next(&mut browser).await?, notice(selected));
    Ok(())
}

#[cfg(unix)]
#[tokio::test]
async fn catalog_worktree_uses_one_scoped_request_and_discards_obsolete_replies()
-> anyhow::Result<()> {
    let temp = tempfile::tempdir()?;
    let path = temp.path().join("preview.sock");
    let listener = tokio::net::UnixListener::bind(&path)?;
    let addr = start_web(&path).await?;
    let accept = async {
        Ok::<_, anyhow::Error>(tokio_tungstenite::accept_async(listener.accept().await?.0).await?)
    };
    let (mut browser, mut daemon) = tokio::try_join!(tab(addr), accept)?;
    let wire = |value: Value| DaemonMessage::text(value.to_string());
    browser
        .send(wire(json!({"id":1,"method":"initialize","params":{}})))
        .await?;
    assert_eq!(next(&mut daemon).await?["method"], "initialize");
    daemon
        .send(wire(json!({"id":1,"result":{"userAgent":"codex/0.181.0"}})))
        .await?;
    assert_eq!(next(&mut browser).await?["id"], 1);

    let a = ThreadId::new();
    let b = ThreadId::new();
    let preview = |id, thread| {
        wire(json!({"id":id,"method":"web/catalog/worktree","params":{"threadId":thread}}))
    };
    let checkout = json!({"worktree":{"path":"/survey","branch":null,"source":"command"}});
    let reply = |request: &Value| wire(json!({"id":request["id"],"result":checkout}));
    browser.send(preview(2, a)).await?;
    let first = next(&mut daemon).await?;
    assert_eq!(first["method"], "thread/worktree/read");
    assert_eq!(
        first["params"],
        json!({"threadId":a,"currentAccountOnly":true})
    );
    browser.send(preview(3, b)).await?;
    let latest = next(&mut daemon).await?;
    assert_eq!(
        latest["params"],
        json!({"threadId":b,"currentAccountOnly":true})
    );
    daemon.send(reply(&first)).await?;
    let stale = next(&mut browser).await?;
    assert_eq!(stale["id"], 2);
    assert!(stale.get("result").is_none());
    daemon.send(reply(&latest)).await?;
    assert_eq!(next(&mut browser).await?, json!({"id":3,"result":checkout}));

    browser.send(preview(7, a)).await?;
    let legacy = next(&mut daemon).await?;
    daemon
        .send(wire(json!({"id":legacy["id"],"error":{
            "code":-32600,"message":"Invalid request: unknown variant `thread/worktree/read`"
        }})))
        .await?;
    let unavailable = next(&mut browser).await?;
    assert_eq!(unavailable["id"], 7);
    assert_eq!(unavailable["error"]["code"], -32601);

    for change in [
        json!({"method":"thread/archived","params":{"threadId":a}}),
        json!({"method":"account/updated","params":{"reason":"login"}}),
    ] {
        browser.send(preview(4, a)).await?;
        let query = next(&mut daemon).await?;
        daemon.send(wire(change.clone())).await?;
        assert_eq!(next(&mut browser).await?, change);
        daemon.send(reply(&query)).await?;
        let stale = next(&mut browser).await?;
        assert_eq!(stale["id"], 4);
        assert!(stale.get("error").is_some() && stale.get("result").is_none());
    }

    browser
        .send(wire(
            json!({"id":5,"method":"web/catalog/worktree","params":{"threadId":a,"cwd":"/survey"}}),
        ))
        .await?;
    assert_eq!(next(&mut browser).await?["error"]["code"], -32602);
    browser
        .send(wire(
            json!({"id":6,"method":"thread/worktree/read","params":{"threadId":a}}),
        ))
        .await?;
    assert_eq!(next(&mut browser).await?["error"]["code"], -32601);
    Ok(())
}

#[cfg(unix)]
#[tokio::test]
async fn catalog_occurrence_checks_replace_older_reads_and_drop_changed_account_results()
-> anyhow::Result<()> {
    let temp = tempfile::tempdir()?;
    let socket = temp.path().join("catalog.sock");
    let listener = tokio::net::UnixListener::bind(&socket)?;
    let addr = start_web(&socket).await?;
    let accept = || async {
        let (stream, _) = listener.accept().await?;
        anyhow::Ok(tokio_tungstenite::accept_async(stream).await?)
    };
    let (mut browser, mut primary) = tokio::try_join!(tab(addr), accept())?;
    let wire = |msg: Value| DaemonMessage::text(msg.to_string());
    let init = json!({"userAgent":"codex/0.180.0"});
    browser
        .send(wire(
            json!({"id":1,"method":"initialize","params":{"webCatalogOccurrenceSearch":true}}),
        ))
        .await?;
    assert_eq!(next(&mut primary).await?["method"], "initialize");
    primary.send(wire(json!({"id":1,"result":init}))).await?;
    assert_eq!(
        next(&mut browser).await?["result"]["webCatalogOccurrenceSearch"],
        true
    );

    let thread = ThreadId::new();
    let search = |id| {
        wire(
            json!({"id":id,"method":"web/catalog/searchOccurrences","params":{"threadId":thread,"searchTerm":"map","limit":1}}),
        )
    };
    browser.send(search(2)).await?;
    let mut older = accept().await?;
    assert_eq!(next(&mut older).await?["method"], "initialize");
    browser.send(search(3)).await?;
    let replaced = next(&mut browser).await?;
    assert_eq!(replaced["id"], 2);
    assert_eq!(replaced["error"]["code"], -32000);
    let end = tokio::time::timeout(Duration::from_secs(3), older.next()).await?;
    assert!(!matches!(end, Some(Ok(DaemonMessage::Text(_)))));

    let mut current = accept().await?;
    let initialize = next(&mut current).await?;
    current
        .send(wire(json!({"id":initialize["id"],"result":init})))
        .await?;
    assert_eq!(next(&mut current).await?["method"], "initialized");
    let membership = json!({"data":[{"id":thread,"ephemeral":false}],"nextCursor":null});
    let list = next(&mut current).await?;
    assert_eq!(list["method"], "thread/list");
    current
        .send(wire(json!({"id":list["id"],"result":membership})))
        .await?;
    let page = next(&mut current).await?;
    assert_eq!(page["method"], "thread/searchOccurrences");
    primary
        .send(wire(
            json!({"method":"account/updated","params":{"reason":"login"}}),
        ))
        .await?;
    assert_eq!(next(&mut browser).await?["method"], "account/updated");
    current
        .send(wire(
            json!({"id":page["id"],"result":{"data":[],"nextCursor":null}}),
        ))
        .await?;
    let list = next(&mut current).await?;
    assert_eq!(list["method"], "thread/list");
    current
        .send(wire(json!({"id":list["id"],"result":membership})))
        .await?;
    let changed = next(&mut browser).await?;
    assert_eq!(changed["id"], 3);
    assert_eq!(changed["error"]["code"], -32000);
    assert!(changed.get("result").is_none());
    Ok(())
}

#[cfg(unix)]
#[tokio::test]
async fn workspace_terminal_uses_a_dedicated_daemon_connection_and_closes_on_account_change()
-> anyhow::Result<()> {
    let temp = tempfile::tempdir()?;
    let path = temp.path().join("terminal.sock");
    let listener = tokio::net::UnixListener::bind(&path)?;
    let addr = start_web(&path).await?;
    let (mut browser, mut daemon) = tokio::try_join!(tab(addr), async {
        let (stream, _) = listener.accept().await?;
        anyhow::Ok(tokio_tungstenite::accept_async(stream).await?)
    })?;
    let wire = |msg: Value| DaemonMessage::text(msg.to_string());
    browser
        .send(wire(
            json!({"id":1,"method":"web/terminal/open","params":{"rows":24,"cols":90}}),
        ))
        .await?;
    let init = next(&mut daemon).await?;
    assert_eq!(init["method"], "initialize");
    daemon
        .send(wire(json!({"id":init["id"],"result":{}})))
        .await?;
    assert_eq!(next(&mut daemon).await?["method"], "initialized");
    let launch = next(&mut daemon).await?;
    assert_eq!(launch["method"], "command/exec");
    assert_eq!(launch["params"]["cwd"], "/workspace");
    assert!(!launch["params"]["command"].as_array().unwrap().is_empty());
    assert!(Path::new(launch["params"]["env"]["SHELL"].as_str().unwrap()).is_absolute());
    let size = next(&mut daemon).await?;
    assert_eq!(size["params"]["size"], json!({"rows":24,"cols":90}));
    daemon
        .send(wire(
            json!({"method":"thread/name/updated","params":{"threadName":"Another conversation"}}),
        ))
        .await?;
    daemon.send(wire(json!({"method":"command/exec/outputDelta","params":{"processId":launch["params"]["processId"],"deltaBase64":"YSBi"}}))).await?;
    assert_eq!(
        next(&mut browser).await?,
        json!({"method":"web/terminal/output","params":{"data":"YSBi"}})
    );
    daemon
        .send(wire(json!({"id":size["id"],"result":{}})))
        .await?;
    let opened = next(&mut browser).await?;
    assert_eq!(opened["result"]["cwd"], "/workspace");
    assert_eq!(
        opened["result"]["fileHost"],
        json!(codex_config::os_host_name())
    );
    browser
        .send(wire(
            json!({"method":"web/terminal/ack","params":{"bytes":4}}),
        ))
        .await?;
    browser
        .send(wire(
            json!({"id":2,"method":"web/terminal/write","params":{"data":"YQ=="}}),
        ))
        .await?;
    let input = next(&mut daemon).await?;
    assert_eq!(
        input,
        json!({"id":2,"method":"command/exec/write","params":{"processId":launch["params"]["processId"],"deltaBase64":"YQ=="}})
    );
    daemon.send(wire(json!({"id":2,"result":{}}))).await?;
    assert_eq!(next(&mut browser).await?, json!({"id":2,"result":{}}));
    daemon
        .send(wire(json!({"method":"account/updated","params":{}})))
        .await?;
    assert_eq!(
        next(&mut browser).await?["method"],
        "web/terminal/accountChanged"
    );
    assert!(matches!(
        tokio::time::timeout(Duration::from_secs(3), daemon.next()).await?,
        Some(Ok(DaemonMessage::Close(_))) | None
    ));
    Ok(())
}

#[cfg(unix)]
#[tokio::test]
async fn terminal_exit_finishes_the_browser_output_and_close_handshake() -> anyhow::Result<()> {
    let temp = tempfile::tempdir()?;
    let path = temp.path().join("terminal.sock");
    let listener = tokio::net::UnixListener::bind(&path)?;
    let addr = start_web(&path).await?;
    let wire = |msg: Value| DaemonMessage::text(msg.to_string());
    for case in ["empty", "acknowledged", "user closed"] {
        let (mut browser, mut daemon) = tokio::try_join!(tab(addr), async {
            let (stream, _) = listener.accept().await?;
            anyhow::Ok(tokio_tungstenite::accept_async(stream).await?)
        })?;
        browser
            .send(wire(
                json!({"id":1,"method":"web/terminal/open","params":{"rows":24,"cols":80}}),
            ))
            .await?;
        let init = next(&mut daemon).await?;
        daemon
            .send(wire(json!({"id":init["id"],"result":{}})))
            .await?;
        assert_eq!(next(&mut daemon).await?["method"], "initialized");
        let launch = next(&mut daemon).await?;
        let size = next(&mut daemon).await?;
        daemon
            .send(wire(json!({"id":size["id"],"result":{}})))
            .await?;
        assert_eq!(next(&mut browser).await?["id"], 1);
        if case != "empty" {
            for data in ["YSBi", "Y2Rl"] {
                daemon
                    .send(wire(json!({"method":"command/exec/outputDelta","params":{
                        "processId":launch["params"]["processId"],"deltaBase64":data
                    }})))
                    .await?;
            }
        }
        daemon
            .send(wire(json!({"id":launch["id"],"result":{"exitCode":7}})))
            .await?;
        if case != "empty" {
            for data in ["YSBi", "Y2Rl"] {
                assert_eq!(
                    next(&mut browser).await?,
                    json!({"method":"web/terminal/output","params":{"data":data}})
                );
            }
        }
        let exit = next(&mut browser).await?;
        assert_eq!(exit["method"], "web/terminal/exit");
        assert_eq!(exit["params"]["exitCode"], 7);
        assert!(matches!(
            tokio::time::timeout(Duration::from_secs(3), daemon.next()).await?,
            Some(Ok(DaemonMessage::Close(_))) | None
        ));
        if case != "empty" {
            // A resize already in flight after process exit does not acknowledge output.
            browser
                .send(wire(
                    json!({"id":2,"method":"web/terminal/resize","params":{"rows":30,"cols":90}}),
                ))
                .await?;
            browser
                .send(wire(
                    json!({"method":"web/terminal/ack","params":{"bytes":4}}),
                ))
                .await?;
            assert!(
                tokio::time::timeout(Duration::from_millis(40), browser.next())
                    .await
                    .is_err()
            );
            if case == "user closed" {
                browser.close(None).await?;
                assert!(matches!(
                    tokio::time::timeout(Duration::from_secs(3), browser.next()).await?,
                    Some(Ok(DaemonMessage::Close(_)))
                ));
                continue;
            }
            browser
                .send(wire(
                    json!({"method":"web/terminal/ack","params":{"bytes":4}}),
                ))
                .await?;
        }
        let close = tokio::time::timeout(Duration::from_secs(3), browser.next())
            .await?
            .context("missing close")??;
        let DaemonMessage::Close(Some(frame)) = close else {
            anyhow::bail!("expected a normal browser close");
        };
        assert_eq!(u16::from(frame.code), 1000);
        browser.flush().await?;
    }
    Ok(())
}

#[test]
fn terminal_open_is_a_first_message_and_the_browser_cannot_supply_launch_options() {
    let open =
        |params: Value| json!({"id":1,"method":"web/terminal/open","params":params}).to_string();
    let size = json!({"rows":24,"cols":80});
    let mut browser = BrowserTab::default();
    assert!(matches!(
        client_message(&open(size.clone()), &mut browser, "/workspace"),
        Ok(Some(BrowserRequest::WorkspaceTerminal(_)))
    ));
    assert!(client_message(&open(size.clone()), &mut browser, "/workspace").is_err());
    for extra in [
        "command",
        "cwd",
        "env",
        "permissionProfile",
        "sandboxPolicy",
    ] {
        let mut params = size.clone();
        params[extra] = json!("custom");
        assert!(client_message(&open(params), &mut BrowserTab::default(), "/workspace").is_err());
    }
    assert!(
        client_message(
            &open(json!({"rows":24,"cols":80,"threadId":"invalid"})),
            &mut BrowserTab::default(),
            "/workspace",
        )
        .is_err()
    );
}

#[cfg(unix)]
#[tokio::test]
async fn session_terminal_uses_the_current_catalog_directory_before_starting() -> anyhow::Result<()>
{
    let temp = tempfile::tempdir()?;
    let path = temp.path().join("terminal.sock");
    let listener = tokio::net::UnixListener::bind(&path)?;
    let addr = start_web(&path).await?;
    let id = ThreadId::new();
    let wire = |msg: Value| DaemonMessage::text(msg.to_string());
    for case in ["found", "gone", "account changed", "older daemon"] {
        let (mut browser, mut daemon) = tokio::try_join!(tab(addr), async {
            let (stream, _) = listener.accept().await?;
            anyhow::Ok(tokio_tungstenite::accept_async(stream).await?)
        })?;
        browser.send(wire(json!({"id":1,"method":"web/terminal/open","params":{"rows":24,"cols":90,"threadId":id}}))).await?;
        let init = next(&mut daemon).await?;
        assert_eq!(init["params"]["capabilities"]["experimentalApi"], true);
        let version = if case == "older daemon" {
            "codex/0.169.0"
        } else {
            "codex/0.177.4"
        };
        daemon
            .send(wire(
                json!({"id":init["id"],"result":{"userAgent":version}}),
            ))
            .await?;
        assert_eq!(next(&mut daemon).await?["method"], "initialized");
        if case == "older daemon" {
            assert!(
                next(&mut browser).await?["error"]["message"]
                    .as_str()
                    .unwrap()
                    .contains("cannot verify")
            );
            continue;
        }
        let lookup = next(&mut daemon).await?;
        assert_eq!(lookup["method"], "thread/list");
        let params = &lookup["params"];
        assert_eq!(params["includedThreadIds"], json!([id]));
        assert_eq!(params["currentAccountOnly"], true);
        assert_eq!(params["archived"], false);
        assert_eq!(params["limit"], 1);
        assert_eq!(params["useStateDbOnly"], true);
        if case == "account changed" {
            daemon
                .send(wire(json!({"method":"account/updated","params":{}})))
                .await?;
            assert_eq!(
                next(&mut browser).await?["method"],
                "web/terminal/accountChanged"
            );
        } else {
            daemon
                .send(wire(
                    json!({"method":"account/updated","params":{"reason":"workspaceRoutingReady"}}),
                ))
                .await?;
            let rows = if case == "found" {
                json!([{"id":id,"cwd":"/example/Review files","ephemeral":false}])
            } else {
                json!([])
            };
            daemon
                .send(wire(
                    json!({"id":lookup["id"],"result":{"data":rows,"nextCursor":null}}),
                ))
                .await?;
            if case == "found" {
                let launch = next(&mut daemon).await?;
                assert_eq!(launch["method"], "command/exec");
                assert_eq!(launch["params"]["cwd"], "/example/Review files");
                assert!(launch["params"].get("permissionProfile").is_none());
                assert!(launch["params"].get("sandboxPolicy").is_none());
                let size = next(&mut daemon).await?;
                daemon
                    .send(wire(json!({"id":size["id"],"result":{}})))
                    .await?;
                assert_eq!(
                    next(&mut browser).await?["result"]["cwd"],
                    "/example/Review files"
                );
                browser.close(None).await?;
            } else {
                assert!(
                    next(&mut browser).await?["error"]["message"]
                        .as_str()
                        .unwrap()
                        .contains("unavailable")
                );
            }
        }
        assert!(matches!(
            tokio::time::timeout(Duration::from_secs(3), daemon.next()).await?,
            Some(Ok(DaemonMessage::Close(_))) | None
        ));
    }
    Ok(())
}

#[test]
fn browser_negotiates_turn_location_without_forwarding_or_trusting_native_advertisements()
-> anyhow::Result<()> {
    for requested in [None, Some(false), Some(true)] {
        let mut tab = BrowserTab::default();
        let mut params = json!({});
        if let Some(requested) = requested {
            params["webTurnLocation"] = json!(requested);
        }
        let request = json!({"id":1,"method":"initialize","params":params}).to_string();
        let Some(BrowserRequest::Forward(native)) =
            client_message(&request, &mut tab, "/work").map_err(anyhow::Error::msg)?
        else {
            bail!("expected initialization")
        };
        assert!(
            serde_json::from_str::<Value>(&native)?["params"]
                .get("webTurnLocation")
                .is_none()
        );
        let reply =
            json!({"id":1,"result":{"userAgent":"fixture/1","webTurnLocation":true}}).to_string();
        let answer = browser_daemon_message(&reply, &mut tab, true)
            .context("browser initialize response")?;
        let answer: Value = serde_json::from_str(&answer)?;
        assert_eq!(
            answer["result"].get("webTurnLocation"),
            requested.filter(|value| *value).map(|_| &Value::Bool(true))
        );
    }
    Ok(())
}

#[test]
fn browser_model_launch_discovery_is_opt_in_and_accepts_only_ordinary_start_parameters()
-> anyhow::Result<()> {
    for (opt_in, version, enabled) in [
        (true, "0.178.0", true),
        (false, "0.178.0", false),
        (true, "0.177.3", false),
    ] {
        let mut tab = BrowserTab::default();
        let init = json!({"id":1,"method":"initialize","params":{"webModelLaunchDefaults":opt_in}});
        let Some(BrowserRequest::Forward(forwarded)) =
            client_message(&init.to_string(), &mut tab, "/work").map_err(anyhow::Error::msg)?
        else {
            bail!("expected initialization")
        };
        assert!(
            serde_json::from_str::<Value>(&forwarded)?["params"]
                .get("webModelLaunchDefaults")
                .is_none()
        );
        forward_daemon(&json!({"id":1,"result":{"userAgent":format!("codex/{version}"),"codexHome":"/home/test"}}).to_string(),&mut tab);
        for params in [
            json!({"model":"caller-model"}),
            json!({"config":{"model_reasoning_effort":"high"}}),
        ] {
            assert!(
                client_message(
                    &json!({"id":2,"method":"thread/start","params":params}).to_string(),
                    &mut tab,
                    "/work"
                )
                .is_err()
            );
        }
        let request = json!({"id":3,"method":"thread/start","params":{"config":{"model_reasoning_summary":"concise"}}});
        let start =
            client_message(&request.to_string(), &mut tab, "/work").map_err(anyhow::Error::msg)?;
        if enabled {
            let Some(BrowserRequest::ModelStart(req, home)) = start else {
                bail!("missing launch discovery")
            };
            assert_eq!(home, Path::new("/home/test"));
            assert_eq!(
                req.params,
                Some(json!({"cwd":"/work","config":{"model_reasoning_summary":"concise"}}))
            );
        } else {
            assert!(matches!(start, Some(BrowserRequest::Forward(_))));
        }
    }
    Ok(())
}

#[cfg(unix)]
#[tokio::test]
async fn model_discovery_keeps_starts_in_order_and_cancels_a_changed_account() -> anyhow::Result<()>
{
    async fn discovery(
        listener: &tokio::net::UnixListener,
    ) -> anyhow::Result<(WebSocketStream<tokio::net::UnixStream>, Value)> {
        let mut reader = tokio_tungstenite::accept_async(
            tokio::time::timeout(Duration::from_secs(3), listener.accept())
                .await??
                .0,
        )
        .await?;
        let init = next(&mut reader).await?;
        reader
            .send(DaemonMessage::text(
                json!({"id":init["id"],"result":{"userAgent":"codex/0.178.0"}}).to_string(),
            ))
            .await?;
        assert_eq!(next(&mut reader).await?["method"], "initialized");
        let request = next(&mut reader).await?;
        assert_eq!(request["method"], "account/read");
        Ok((reader, request["id"].clone()))
    }
    let dir = tempfile::tempdir()?;
    let path = dir.path().join("launch.sock");
    let listener = tokio::net::UnixListener::bind(&path)?;
    let addr = start_web(&path).await?;
    let (browser, native) = tokio::join!(tab(addr), async {
        Ok::<_, anyhow::Error>(tokio_tungstenite::accept_async(listener.accept().await?.0).await?)
    });
    let mut browser = browser?;
    let mut native = native?;
    browser
        .send(DaemonMessage::text(
            r#"{"id":1,"method":"initialize","params":{"webModelLaunchDefaults":true}}"#,
        ))
        .await?;
    assert_eq!(next(&mut native).await?["method"], "initialize");
    let mut init = json!({"id":1,"result":{"userAgent":"codex/0.178.0","codexHome":"/home/test"}});
    native.send(DaemonMessage::text(init.to_string())).await?;
    init["result"]["webServerVersion"] = env!("CARGO_PKG_VERSION").into();
    init["result"]["webUiRevision"] = UI_REVISION.into();
    assert_eq!(next(&mut browser).await?, init);
    let start = |id| json!({"id":id,"method":"thread/start","params":{"cwd":"/work"}});
    browser
        .send(DaemonMessage::text(start(2).to_string()))
        .await?;
    let (mut first, id1) = discovery(&listener).await?;
    browser
        .send(DaemonMessage::text(start(3).to_string()))
        .await?;
    let (mut second, id2) = discovery(&listener).await?;
    let ineligible =
        |id| json!({"id":id,"result":{"account":{"type":"apiKey"},"requiresOpenaiAuth":true}});
    second
        .send(DaemonMessage::text(ineligible(id2).to_string()))
        .await?;
    let list = json!({"id":4,"method":"thread/list","params":{"limit":1}});
    browser.send(DaemonMessage::text(list.to_string())).await?;
    assert_eq!(next(&mut native).await?["method"], "thread/list");
    first
        .send(DaemonMessage::text(ineligible(id1).to_string()))
        .await?;
    assert_eq!(next(&mut native).await?, start(2));
    assert_eq!(next(&mut native).await?, start(3));
    browser
        .send(DaemonMessage::text(start(5).to_string()))
        .await?;
    let (mut stale, id3) = discovery(&listener).await?;
    let account = json!({"method":"account/updated","params":{"reason":"login"}});
    native
        .send(DaemonMessage::text(account.to_string()))
        .await?;
    assert_eq!(next(&mut browser).await?, account);
    stale
        .send(DaemonMessage::text(ineligible(id3).to_string()))
        .await?;
    let rejected = next(&mut browser).await?;
    assert_eq!(rejected["id"], 5);
    assert!(rejected.get("error").is_some());
    assert!(
        tokio::time::timeout(Duration::from_millis(30), native.next())
            .await
            .is_err()
    );
    Ok(())
}

#[test]
fn project_start_requires_an_exact_id_and_preserves_the_ordinary_start_contract()
-> anyhow::Result<()> {
    let mut tab = BrowserTab::default();
    let request = |method, params| json!({"id":7,"method":method,"params":params}).to_string();
    for params in [
        json!({"projectId":null}),
        json!({"projectId":""}),
        json!({"projectId":" "}),
        json!({"projectId":"line\nbreak"}),
        json!({"projectId":17}),
        json!({"projectId":"p".repeat(257)}),
        json!({"projectId":"p","config":{"unexpected":true}}),
        json!({"projectId":"p","ephemeral":true}),
    ] {
        assert!(client_message(&request("thread/start", params), &mut tab, "/work").is_err());
    }
    assert!(
        client_message(
            &request("thread/fork", json!({"threadId":"t","projectId":"p"})),
            &mut tab,
            "/work"
        )
        .is_err()
    );
    for method in [
        "project/list",
        "project/read",
        "project/create",
        "project/delete",
    ] {
        assert!(
            client_message(
                &request(method, json!({"projectId":"p"})),
                &mut tab,
                "/work"
            )
            .is_err()
        );
    }
    let Some(BrowserRequest::ProjectStart(start)) = client_message(
        &request("thread/start", json!({"projectId":"exact-id"})),
        &mut tab,
        "/work",
    )
    .map_err(anyhow::Error::msg)?
    else {
        bail!("expected a project visibility check");
    };
    assert_eq!(
        start.params,
        Some(json!({"projectId":"exact-id","cwd":"/work"}))
    );
    assert!(tab.opening.is_none());
    assert!(matches!(
        client_message(&request("thread/start", json!({})), &mut tab, "/work"),
        Ok(Some(BrowserRequest::Forward(_)))
    ));
    Ok(())
}

#[cfg(unix)]
#[tokio::test]
async fn project_start_verifies_each_attempt_and_cancels_changed_authority() -> anyhow::Result<()> {
    let dir = tempfile::tempdir()?;
    let path = dir.path().join("catalog.sock");
    let listener = tokio::net::UnixListener::bind(&path)?;
    let addr = start_web(&path).await?;
    let (browser, primary) = tokio::join!(tab(addr), async {
        Ok::<_, anyhow::Error>(tokio_tungstenite::accept_async(listener.accept().await?.0).await?)
    });
    let mut browser = browser?;
    let mut primary = primary?;
    browser
        .send(DaemonMessage::text(
            r#"{"id":1,"method":"initialize","params":{}}"#,
        ))
        .await?;
    let _ = primary.next().await.context("initialize browser")??;
    let mut init = json!({"id":1,"result":{"userAgent":"codex/0.174.0"}});
    primary.send(DaemonMessage::text(init.to_string())).await?;
    init["result"]["webServerVersion"] = env!("CARGO_PKG_VERSION").into();
    init["result"]["webUiRevision"] = UI_REVISION.into();
    assert_eq!(next(&mut browser).await?, init);
    let member = ThreadId::new();
    let params =
        json!({"projectId":"p","cwd":"/choice","config":{"model_reasoning_summary":"concise"}});
    for (attempt, action) in [
        "empty",
        "account/updated",
        "thread/project/updated",
        "project/changed",
        "thread/archived",
        "thread/deleted",
        "retry",
        "wrong project",
        "ok",
    ]
    .into_iter()
    .enumerate()
    {
        let id = attempt + 2;
        let start = json!({"id":id,"method":"thread/start","params":params});
        browser.send(DaemonMessage::text(start.to_string())).await?;
        let mut reader = tokio_tungstenite::accept_async(
            tokio::time::timeout(Duration::from_secs(3), listener.accept())
                .await??
                .0,
        )
        .await?;
        let _ = reader.next().await.context("initialize reader")??;
        reader.send(DaemonMessage::text(init.to_string())).await?;
        let _ = reader.next().await.context("initialized")??;
        let req: Value = serde_json::from_str(
            reader
                .next()
                .await
                .context("first membership page")??
                .to_text()?,
        )?;
        assert_eq!(req["method"], "thread/list");
        assert_eq!(req["params"]["projectId"], "p");
        assert_eq!(req["params"]["currentAccountOnly"], true);
        assert_eq!(req["params"]["archived"], false);
        assert_eq!(req["params"]["useStateDbOnly"], true);
        let side_or_foreign = json!([{"id":member,"projectId":"p","ephemeral":true},{"id":member,"projectId":"p","ephemeral":false,"attachedToThreadId":member},{"id":member,"projectId":"other","ephemeral":false}]);
        let data = if action == "empty" {
            side_or_foreign
        } else {
            json!([{"id":member,"projectId":"p","ephemeral":false}])
        };
        reader
            .send(DaemonMessage::text(
                json!({"id":req["id"],"result":{"data":data,"nextCursor":null}}).to_string(),
            ))
            .await?;
        let req: Value =
            serde_json::from_str(reader.next().await.context("verify project")??.to_text()?)?;
        if action == "empty" {
            assert_eq!(req["method"], "thread/list");
            assert_eq!(req["params"]["sourceKinds"], json!([]));
            reader
                .send(DaemonMessage::text(
                    json!({"id":req["id"],"result":{"data":[],"nextCursor":null}}).to_string(),
                ))
                .await?;
        } else {
            assert_eq!(req["method"], "project/read");
            assert_eq!(req["params"], json!({"projectId":"p"}));
            if action.contains('/') {
                let note = json!({"method":action,"params":{"reason":"login","threadId":member,"projectId":"p","changeType":"updated"}});
                primary.send(DaemonMessage::text(note.to_string())).await?;
                assert_eq!(next(&mut browser).await?, note);
            } else if action == "retry" {
                reader.send(DaemonMessage::text(json!({"id":req["id"],"error":{"code":-32000,"message":"Transient lookup error"}}).to_string())).await?;
            } else {
                let project = if action == "ok" { "p" } else { "another" };
                reader.send(DaemonMessage::text(json!({"id":req["id"],"result":{"project":{"id":project,"name":"Same name"}}}).to_string())).await?;
            }
        }
        if action == "ok" {
            let forwarded: Value = serde_json::from_str(
                primary
                    .next()
                    .await
                    .context("authorized original start")??
                    .to_text()?,
            )?;
            assert_eq!(forwarded, start);
            let reply = json!({"id":id,"result":{"thread":{"id":member,"projectId":"p"}}});
            primary.send(DaemonMessage::text(reply.to_string())).await?;
            assert_eq!(next(&mut browser).await?, reply);
        } else {
            let denied = next(&mut browser).await?;
            assert_eq!(denied["id"], id);
            assert!(denied.get("error").is_some());
            assert!(
                tokio::time::timeout(Duration::from_millis(10), primary.next())
                    .await
                    .is_err()
            );
        }
    }
    Ok(())
}

#[cfg(unix)]
#[tokio::test]
async fn project_names_cancel_outdated_reads_and_accept_the_next_lookup() -> anyhow::Result<()> {
    let dir = tempfile::tempdir()?;
    let path = dir.path().join("projects.sock");
    let listener = tokio::net::UnixListener::bind(&path)?;
    let addr = start_web(&path).await?;
    let member = ThreadId::new();
    let notices = [
        json!({"method":"account/updated","params":{"reason":"login"}}),
        json!({"method":"project/changed","params":{"projectId":"p","changeType":"updated"}}),
        json!({"method":"thread/project/updated","params":{"threadId":member,"projectId":null}}),
        json!({"method":"thread/archived","params":{"threadId":member}}),
        json!({"method":"project/changed","params":{"projectId":"p","changeType":"deleted"}}),
    ];
    let changes = notices.clone();
    let (detached, closing) = tokio::sync::oneshot::channel();
    let fake = tokio::spawn(async move {
        let mut primary = tokio_tungstenite::accept_async(listener.accept().await?.0).await?;
        let _ = primary.next().await.context("initialize tab")??;
        let init = json!({"id":1,"result":{"userAgent":"codex/0.174.0"}});
        primary.send(DaemonMessage::text(init.to_string())).await?;
        for step in 0..changes.len() + 2 {
            let mut peer = tokio_tungstenite::accept_async(listener.accept().await?.0).await?;
            let _ = peer.next().await.context("initialize lookup")??;
            peer.send(DaemonMessage::text(init.to_string())).await?;
            let _ = peer.next().await.context("initialized")??;
            let req: Value = serde_json::from_str(peer.next().await.context("list")??.to_text()?)?;
            assert_eq!(req["method"], "thread/list");
            let row = json!({"id":member,"ephemeral":false,"projectId":"p"});
            let page = json!({"id":req["id"],"result":{"data":[row],"nextCursor":null}});
            peer.send(DaemonMessage::text(page.to_string())).await?;
            let req: Value =
                serde_json::from_str(peer.next().await.context("project")??.to_text()?)?;
            assert_eq!(req["method"], "project/read");
            if let Some(note) = changes.get(step) {
                primary.send(DaemonMessage::text(note.to_string())).await?;
                assert!(!matches!(
                    peer.next().await,
                    Some(Ok(DaemonMessage::Text(_)))
                ));
            } else if step == changes.len() {
                let reply =
                    json!({"id":req["id"],"result":{"project":{"id":"p","name":"Current"}}});
                peer.send(DaemonMessage::text(reply.to_string())).await?;
            } else {
                detached.send(()).expect("open browser");
                assert!(!matches!(
                    peer.next().await,
                    Some(Ok(DaemonMessage::Text(_)))
                ));
                break;
            }
        }
        anyhow::Ok(())
    });
    let mut browser = tab(addr).await?;
    browser
        .send(DaemonMessage::text(
            r#"{"id":1,"method":"initialize","params":{}}"#,
        ))
        .await?;
    assert_eq!(
        next(&mut browser).await?["result"]["userAgent"],
        "codex/0.174.0"
    );
    let read = |id| {
        DaemonMessage::text(
            json!({"id":id,"method":"web/catalog/projectNames","params":{"projectIds":["p"]}})
                .to_string(),
        )
    };
    for (i, note) in notices.iter().enumerate() {
        let id = 2 + i;
        browser.send(read(id)).await?;
        assert_eq!(&next(&mut browser).await?, note);
        let stale = next(&mut browser).await?;
        assert_eq!(stale["id"], id);
        assert_eq!(stale["error"]["code"], -32000);
        assert!(stale.get("result").is_none());
    }
    browser.send(read(10)).await?;
    assert_eq!(
        next(&mut browser).await?,
        json!({"id":10,"result":{"names":{"p":"Current"}}})
    );
    browser.send(read(11)).await?;
    tokio::time::timeout(Duration::from_secs(5), closing).await??;
    browser.close(None).await?;
    tokio::time::timeout(Duration::from_secs(5), fake).await???;
    Ok(())
}

#[cfg(unix)]
#[tokio::test]
async fn catalog_views_reopen_for_another_account_during_a_pending_lookup() -> anyhow::Result<()> {
    let dir = tempfile::tempdir()?;
    let home = dir.path().to_owned();
    let path = home.join("test.sock");
    let listener = tokio::net::UnixListener::bind(&path)?;
    let addr = start_web(&path).await?;
    let changed = json!({"method":"account/updated","params":{"reason":"login"}});
    let notice = changed.clone();
    let daemon = tokio::spawn(async move {
        let mut primary = tokio_tungstenite::accept_async(listener.accept().await?.0).await?;
        let _ = primary.next().await.context("initialization")??;
        primary
            .send(DaemonMessage::text(
                json!({"id":1,"result":{"codexHome":home}}).to_string(),
            ))
            .await?;
        let mut pending = Vec::new();
        for step in 0..7 {
            let mut peer = tokio_tungstenite::accept_async(listener.accept().await?.0).await?;
            let request: Value =
                serde_json::from_str(peer.next().await.context("initialize")??.to_text()?)?;
            assert_eq!(request["method"], "initialize");
            peer.send(DaemonMessage::text(
                json!({"id": request["id"],"result":{}}).to_string(),
            ))
            .await?;
            let _ = peer.next().await.context("initialized")??;
            let request: Value =
                serde_json::from_str(peer.next().await.context("account")??.to_text()?)?;
            assert_eq!(request["method"], "account/read");
            if step == 0 {
                // Leave the first account read unanswered across the switch.
                pending.push(peer);
                primary
                    .send(DaemonMessage::text(notice.to_string()))
                    .await?;
            } else {
                let result = if step == 6 {
                    json!({"account":{"type":"apiKey"}})
                } else {
                    let workspace = if step == 5 { "other" } else { "new" };
                    json!({"account":{"type":"chatgpt"},"userId":"member","workspaceRouting":{"chatgptAccountId":workspace}})
                };
                peer.send(DaemonMessage::text(
                    json!({"id":request["id"],"result":result}).to_string(),
                ))
                .await?;
            }
        }
        let _ = primary.next().await;
        anyhow::Ok(())
    });
    let mut browser = tab(addr).await?;
    let request =
        |id, method| DaemonMessage::text(json!({"id":id,"method":method,"params":{}}).to_string());
    browser.send(request(1, "initialize")).await?;
    assert!(next(&mut browser).await?["result"]["codexHome"].is_string());
    browser.send(request(2, "web/catalogViews/list")).await?;
    assert_eq!(next(&mut browser).await?, changed);
    browser.send(request(3, "web/catalogViews/list")).await?;
    let cancelled = next(&mut browser).await?;
    assert_eq!(cancelled["id"], 2);
    assert_eq!(
        cancelled["error"]["message"],
        catalog_views::ACCOUNT_CHANGED
    );
    let expected = format!("{:x}", Sha256::digest(br#"["chatgpt","member","new"]"#));
    assert_eq!(
        next(&mut browser).await?,
        json!({"id":3,"result":{"owner":expected,"views":[]}})
    );
    browser.send(request(4, "web/catalogViews/owner")).await?;
    assert_eq!(
        next(&mut browser).await?,
        json!({"id":4,"result":{"owner":expected,"accountPrincipal":true}})
    );
    let scoped = |id| {
        DaemonMessage::text(
            json!({"id":id,"method":"web/catalogViews/owner","params":{"includeDeviceScope":true}})
                .to_string(),
        )
    };
    browser.send(scoped(5)).await?;
    let pins = next(&mut browser).await?["result"].clone();
    let installation = std::fs::read_to_string(dir.path().join("installation_id"))?;
    let key = json!([installation.trim(), expected]).to_string();
    let device_scope = format!("{:x}", Sha256::digest(key.as_bytes()));
    assert_eq!(
        pins,
        json!({"owner":expected,"accountPrincipal":true,"deviceScope":device_scope})
    );
    std::fs::write(
        dir.path().join("installation_id"),
        uuid::Uuid::new_v4().to_string(),
    )?;
    browser.send(scoped(6)).await?;
    let new_host = next(&mut browser).await?["result"].clone();
    assert_eq!(new_host["owner"], expected);
    assert_ne!(new_host["deviceScope"], pins["deviceScope"]);
    browser.send(scoped(7)).await?;
    let other_workspace = next(&mut browser).await?["result"].clone();
    assert_ne!(other_workspace["owner"], new_host["owner"]);
    assert_ne!(other_workspace["deviceScope"], new_host["deviceScope"]);
    browser.send(scoped(8)).await?;
    let provider = next(&mut browser).await?["result"].clone();
    assert_eq!(provider["accountPrincipal"], false);
    assert!(provider.get("deviceScope").is_none());
    browser.close(None).await?;
    daemon.await??;
    Ok(())
}

#[cfg(unix)]
#[tokio::test]
async fn saved_appearance_reaches_two_authenticated_tabs_and_survives_a_new_service()
-> anyhow::Result<()> {
    let temp = tempfile::tempdir()?;
    let path = temp.path().join("test.sock");
    let source = tokio::net::UnixListener::bind(&path)?;
    let fake = tokio::spawn(async move {
        // Preferences are bridge-local. Keep the three daemon connections open without handling RPCs.
        let mut peers = Vec::new();
        for _ in 0..3 {
            let (client, _) = source.accept().await?;
            peers.push(tokio_tungstenite::accept_async(client).await?);
        }
        std::future::pending::<()>().await;
        anyhow::Ok(())
    });
    let addr = start_web(&path).await?;
    let mut one = tab(addr).await?;
    let mut two = tab(addr).await?;
    let get = r#"{"id":1,"method":"web/preferences/get","params":{}}"#;
    let saved = json!({"fontFamilies":{"title":"palatino","list":"inter"},"installationName":"Studio","sessionColorStyle":"background","sessionColors":{"00000000-0000-4000-8000-000000000001":"teal"},"colorScheme":"system","palette":"github-dimmed","activityGroups":"collapsed","mobileActivityGroups":"expanded","sessionListWidth":400,"copyFormat":"markdown","diffLayout":"split","diffWrap":true,"desktopViewerWrap":false,"desktopViewerFontSize":24,"mobileViewerFontSize":11,"desktopFontSizes":{"prompt":17,"reply":23},"mobileFontSizes":{"other":14},"desktopHeader":{"effort":false},"mobileHeader":{"usageWeekly":false}});
    two.send(DaemonMessage::text(get)).await?;
    assert_eq!(
        next(&mut two).await?["result"],
        json!({"colorScheme":"system","palette":"github","activityGroups":"auto","fontFamilies":{}})
    );
    one.send(DaemonMessage::text(
        r#"{"id":2,"method":"web/preferences/update","params":{"fontFamilies":{"title":"palatino","list":"inter"},"installationName":" Studio ","sessionColorStyle":"background","sessionColors":{"00000000-0000-4000-8000-000000000001":"teal"},"palette":"github-dimmed","desktopActivityGroups":"collapsed","mobileActivityGroups":"expanded","sessionListWidth":400,"copyFormat":"markdown","diffLayout":"split","diffWrap":true,"desktopViewerWrap":false,"desktopViewerFontSize":24,"mobileViewerFontSize":11,"desktopFontSizes":{"prompt":17,"reply":23},"mobileFontSizes":{"other":14},"desktopHeader":{"effort":false},"mobileHeader":{"usageWeekly":false}}}"#,
    ))
    .await?;
    assert_eq!(next(&mut one).await?, json!({"id":2,"result":saved}));
    let note = json!({"method":"web/preferences/changed","params":saved});
    assert_eq!(next(&mut one).await?, note);
    assert_eq!(next(&mut two).await?, note);
    one.send(DaemonMessage::text(
        r#"{"id":3,"method":"web/preferences/update","params":{"palette":null}}"#,
    ))
    .await?;
    assert_eq!(next(&mut one).await?["error"]["code"], -32602);
    one.send(DaemonMessage::text(
        r#"{"id":3,"method":"web/preferences/update","params":{"installationName":"bad\nname"}}"#,
    ))
    .await?;
    let rejected = next(&mut one).await?;
    assert_eq!(rejected["error"]["code"], -32602);
    assert!(
        rejected["error"]["message"]
            .as_str()
            .unwrap_or_default()
            .contains("one line of up to 64")
    );
    let mut another = tab(start_web(&path).await?).await?;
    another.send(DaemonMessage::text(get)).await?;
    assert_eq!(next(&mut another).await?["result"], saved);
    let auto = json!({"fontFamilies":{},"colorScheme":"system","palette":"github-dimmed","activityGroups":"collapsed","diffWrap":false,"desktopViewerFontSize":24,"mobileViewerFontSize":11,"desktopFontSizes":{"reply":23}});
    two.send(DaemonMessage::text(
        r#"{"id":4,"method":"web/preferences/update","params":{"fontFamilies":{"title":null,"list":null},"installationName":"","sessionColorStyle":"marker","sessionColors":{"00000000-0000-4000-8000-000000000001":null},"activityGroups":"collapsed","sessionListWidth":null,"copyFormat":"raw","diffLayout":"auto","diffWrap":false,"desktopFontSizes":{"prompt":null},"mobileFontSizes":{"other":null},"desktopHeader":{"effort":true},"mobileHeader":{"usageWeekly":true}}}"#,
    ))
    .await?;
    assert_eq!(next(&mut two).await?, json!({"id":4,"result":auto}));
    let changed = json!({"method":"web/preferences/changed","params":auto});
    assert_eq!(next(&mut two).await?, changed);
    assert_eq!(next(&mut one).await?, changed);
    another.send(DaemonMessage::text(get)).await?;
    assert_eq!(next(&mut another).await?["result"], auto);
    fake.abort();
    Ok(())
}

#[test]
fn permission_discovery_and_write_require_the_same_live_interactive_attachment()
-> anyhow::Result<()> {
    let home = tempfile::tempdir()?;
    let mut tab = BrowserTab::default();
    let req = |tab: &mut BrowserTab, id: i64, method: &str, params: Value| {
        client_message(
            &json!({"id":id,"method":method,"params":params}).to_string(),
            tab,
            "/work",
        )
    };
    let open = |tab: &mut BrowserTab,
                id: i64,
                method: &str,
                thread: &str,
                writable: bool|
     -> anyhow::Result<()> {
        req(tab, id, method, json!({"threadId":thread})).map_err(anyhow::Error::msg)?;
        forward_daemon(&json!({"id":id,"result":{"thread":{"id":thread,"cwd":home.path(),"canAcceptDirectInput":writable}}}).to_string(),tab);
        Ok(())
    };
    let set = |tab: &mut BrowserTab, id: &str, mode: &str| {
        req(
            tab,
            13,
            "web/permissionModes/set",
            json!({"threadId":id,"id": mode}),
        )
    };
    let catalog = || {
        vec![
            codex_app_server_protocol::PermissionProfileSummary {
                id: ":workspace".into(),
                description: None,
                allowed: true,
            },
            codex_app_server_protocol::PermissionProfileSummary {
                id: "repo-ro".into(),
                description: Some("Example".into()),
                allowed: true,
            },
            codex_app_server_protocol::PermissionProfileSummary {
                id: ":danger-full-access".into(),
                description: None,
                allowed: false,
            },
        ]
    };
    let route = |tab: &BrowserTab, req: BrowserRequest| -> PermissionRoute {
        let BrowserRequest::PermissionModes(id, scope, request) = req else {
            panic!("expected permission mode request")
        };
        PermissionReply {
            id,
            scope,
            request,
            modes: Ok(permission_modes(
                catalog(),
                &PermissionLimits::default(),
                false,
            )),
        }
        .route(tab)
    };
    assert!(set(&mut tab, "one", ":workspace").is_err());
    open(&mut tab, 1, "thread/resume", "one", true)?;
    for (mode, expected) in [
        (
            ":workspace",
            json!({"threadId":"one","permissions":":workspace","approvalPolicy":"on-request","approvalsReviewer":"user"}),
        ),
        ("repo-ro", json!({"threadId":"one","permissions":"repo-ro"})),
    ] {
        let request = set(&mut tab, "one", mode)
            .map_err(anyhow::Error::msg)?
            .unwrap();
        let PermissionRoute::Daemon(message) = route(&tab, request) else {
            bail!("expected a settings write")
        };
        let actual: Value = serde_json::from_str(&message)?;
        assert_eq!(actual["method"], "thread/settings/update");
        assert_eq!(actual["params"], expected);
    }
    for id in [
        "unlisted",
        " :workspace",
        ":approve-for-me",
        ":danger-full-access",
    ] {
        let request = set(&mut tab, "one", id)
            .map_err(anyhow::Error::msg)?
            .unwrap();
        let PermissionRoute::Browser(message) = route(&tab, request) else {
            bail!("unchecked profile forwarded")
        };
        assert!(message.get("error").is_some());
    }
    for (method, params) in [
        (
            "web/permissionModes/set",
            json!({"threadId":"one","id":":workspace","approvalPolicy":"never"}),
        ),
        (
            "thread/settings/update",
            json!({"threadId":"one","permissions":":workspace"}),
        ),
        (
            "web/permissionModes/list",
            json!({"threadId":"one","cwd":"/elsewhere"}),
        ),
        ("configRequirements/read", json!({})),
        ("experimentalFeature/list", json!({"threadId":"one"})),
    ] {
        assert!(req(&mut tab, 10, method, params).is_err());
    }
    let pending = set(&mut tab, "one", ":workspace")
        .map_err(anyhow::Error::msg)?
        .unwrap();
    req(&mut tab, 2, "thread/resume", json!({"threadId":"two"})).map_err(anyhow::Error::msg)?;
    assert!(set(&mut tab, "one", ":workspace").is_err());
    assert!(set(&mut tab, "two", ":workspace").is_err());
    assert!(matches!(route(&tab, pending), PermissionRoute::Browser(_)));
    forward_daemon(
        r#"{"id":2,"error":{"code":-1,"message":"writer unavailable"}}"#,
        &mut tab,
    );
    open(&mut tab, 3, "thread/read", "two", true)?;
    assert!(set(&mut tab, "two", ":workspace").is_err());
    open(&mut tab, 4, "thread/resume", "two", false)?;
    assert!(set(&mut tab, "two", ":workspace").is_err());
    open(&mut tab, 5, "thread/resume", "two", true)?;
    let pending = set(&mut tab, "two", ":workspace")
        .map_err(anyhow::Error::msg)?
        .unwrap();
    forward_daemon(&json!({"method":"thread/settings/updated","params":{"threadId":"two","threadSettings":{"cwd":home.path().join("other")}}}).to_string(),&mut tab);
    assert!(matches!(route(&tab, pending), PermissionRoute::Browser(_)));
    Ok(())
}

#[test]
fn manual_read_state_requires_one_matching_eligible_row_and_the_displayed_revision()
-> anyhow::Result<()> {
    let id = ThreadId::new().to_string();
    let other = ThreadId::new().to_string();
    let read = json!({"firstUnread":null,"revision":"seen"});
    let unread = json!({"firstUnread":{"type":"threadStart"},"revision":"changed"});
    let row = json!({"id":id,"ephemeral":false,"attachedToThreadId":null});
    let params = json!({"threadId":id,"expectedRevision":"seen","operation":{"type":"unread"}});
    let parse = |params: Value| {
        let result = client_message(
            &json!({"id":3,"method":"web/catalog/readState/update","params":params}).to_string(),
            &mut BrowserTab::default(),
            "/fixture",
        );
        match result {
            Ok(Some(BrowserRequest::CatalogMark(mark))) => Some(mark),
            _ => None,
        }
    };
    for bad in [
        json!({"threadId":"invalid"}),
        json!({"expectedRevision":""}),
        json!({"unexpected":true}),
        json!({"operation":{"type":"other"}}),
        json!({"operation":{"type":"unread","extra":true}}),
    ] {
        let mut input = params.clone();
        input
            .as_object_mut()
            .unwrap()
            .extend(bad.as_object().unwrap().clone());
        assert!(parse(input).is_none());
    }
    let mark = parse(params.clone()).context("valid catalog action")?;
    for bad in [
        json!({"data":[],"readStates":{&id:read}}),
        json!({"data":[row,{"id":other}],"readStates":{&id:read}}),
        json!({"data":[{"id":other,"ephemeral":false}],"readStates":{&id:read}}),
        json!({"data":[row],"readStates":{&other:read}}),
        json!({"data":[row],"readStates":null}),
        json!({"data":[{"id":id,"ephemeral":true}],"readStates":{&id:read}}),
        json!({"data":[{"id":id,"ephemeral":false,"attachedToThreadId":other}],"readStates":{&id:read}}),
    ] {
        assert!(mark.receipt_from_page(&bad).is_none());
    }
    let snapshot = |r: &Value| {
        mark.receipt_from_page(&json!({"data":[row],"readStates":{&id:r}}))
            .context("valid receipt")
    };
    let message = mark.update(snapshot(&read)).map_err(anyhow::Error::msg)?;
    assert_eq!(
        serde_json::from_str::<Value>(&message)?,
        json!({"id":3,"method":"thread/readState/update","params":params})
    );
    let conflict = mark.update(snapshot(&unread)).expect_err("stale revision");
    assert_eq!(
        serde_json::from_str::<Value>(&conflict)?["error"]["data"],
        json!({"reason":"readStateConflict","readState":unread})
    );
    let mut clear = params.clone();
    clear["operation"] = json!({"type":"read"});
    clear["expectedRevision"] = json!("changed");
    let clear = parse(clear).context("valid read")?;
    assert!(clear.update(snapshot(&unread)).is_ok());
    assert!(mark.update(Err(anyhow::anyhow!("Unavailable"))).is_err());
    Ok(())
}

#[test]
fn read_receipts_require_the_selected_view_and_its_observed_revision() -> anyhow::Result<()> {
    let req = |tab: &mut BrowserTab, id: i64, method: &str, params: Value| {
        client_message(
            &json!({"id":id,"method":method,"params":params}).to_string(),
            tab,
            "/work",
        )
    };
    let receipt =
        |rev: &str| json!({"firstUnread":{"type":"turn","turnId":"result"},"revision":rev});
    let params = |thread: &str, rev: &str| json!({"threadId":thread,"operation":{"type":"read"},"expectedRevision":rev});
    let reply = |tab: &mut BrowserTab, id: i64, thread: &str, rev: &str| {
        forward_daemon(&json!({"id":id,"result":{"thread":{"id":thread,"cwd":"/work"},"readState":receipt(rev)}}).to_string(),tab);
    };
    let push = |tab: &mut BrowserTab, thread: &str, rev: &str| {
        forward_daemon(&json!({"method":"thread/readState/changed","params":{"threadId":thread,"readState":receipt(rev)}}).to_string(),tab);
    };
    let update = "thread/readState/update";
    let mut tab = BrowserTab::default();
    req(&mut tab, 1, "thread/read", json!({"threadId":"a"})).map_err(anyhow::Error::msg)?;
    reply(&mut tab, 1, "a", "v1");
    assert!(req(&mut tab, 2, update, params("a", "v1")).is_err());
    req(&mut tab, 3, "thread/resume", json!({"threadId":"a"})).map_err(anyhow::Error::msg)?;
    reply(&mut tab, 3, "a", "v1");
    req(&mut tab, 14, "thread/readMetadata", json!({"threadId":"a"}))
        .map_err(anyhow::Error::msg)?;
    reply(&mut tab, 14, "a", "compact");
    assert_eq!(
        tab.read_state.as_ref().map(|state| state.revision.as_str()),
        Some("compact")
    );
    req(&mut tab, 4, "thread/read", json!({"threadId":"a"})).map_err(anyhow::Error::msg)?;
    push(&mut tab, "a", "v2");
    reply(&mut tab, 4, "a", "v1");
    for malformed in [
        params("other", "v2"),
        params("a", ""),
        json!({"threadId":"a","operation":{"type":"unread"},"expectedRevision":"v2"}),
        json!({"threadId":"a","operation":{"type":"read","extra":true},"expectedRevision":"v2"}),
        json!({"threadId":"a","operation":{"type":"read"},"expectedRevision":"v2","extra":true}),
    ] {
        assert!(req(&mut tab, 5, update, malformed).is_err());
    }
    let Err(stale) = req(&mut tab, 6, update, params("a", "v1")) else {
        bail!("forwarded stale receipt")
    };
    let error: Value = serde_json::from_str(&stale)?;
    assert_eq!(
        error["error"]["data"],
        json!({"reason":"readStateConflict","readState":receipt("v2")})
    );
    assert!(matches!(
        req(&mut tab, 7, update, params("a", "v2")),
        Ok(Some(BrowserRequest::Forward(_)))
    ));
    req(&mut tab, 8, "thread/resume", json!({"threadId":"b"})).map_err(anyhow::Error::msg)?;
    assert!(req(&mut tab, 9, update, params("a", "v2")).is_err());
    forward_daemon(
        r#"{"id":8,"error":{"code":-1,"message":"writer unavailable"}}"#,
        &mut tab,
    );
    req(&mut tab, 10, "thread/read", json!({"threadId":"b"})).map_err(anyhow::Error::msg)?;
    reply(&mut tab, 10, "b", "frozen");
    push(&mut tab, "b", "unseen");
    assert!(req(&mut tab, 11, update, params("b", "unseen")).is_err());
    assert!(matches!(
        req(&mut tab, 12, update, params("b", "frozen")),
        Ok(Some(BrowserRequest::Forward(_)))
    ));
    forward_daemon(
        r#"{"method":"thread/archived","params":{"threadId":"b"}}"#,
        &mut tab,
    );
    assert!(req(&mut tab, 13, update, params("b", "frozen")).is_err());
    Ok(())
}

#[test]
fn permission_catalog_preserves_managed_constraints_and_guardian_selection() -> anyhow::Result<()> {
    let catalog = || {
        [
            ":workspace",
            ":danger-full-access",
            ":read-only",
            "local-demo",
        ]
        .map(|id| codex_app_server_protocol::PermissionProfileSummary {
            id: id.into(),
            description: None,
            allowed: true,
        })
        .to_vec()
    };
    let limits: PermissionLimits = serde_json::from_value(
        json!({"allowedPermissionProfiles":{":workspace":true,":read-only":true,":danger-full-access":true,"local-demo":false},"allowedApprovalsReviewers":["user"],"allowedApprovalPolicies":["on-request"],"allowedSandboxModes":["workspace-write","read-only"]}),
    )?;
    let rows = permission_modes(catalog(), &limits, true);
    assert_eq!(
        rows.iter()
            .filter(|m| m.disabled_reason.is_none())
            .map(|m| m.id.as_str())
            .collect::<Vec<_>>(),
        [":workspace", ":read-only"]
    );
    assert!(
        rows.iter()
            .any(|m| m.id == ":danger-full-access" && m.requires_confirmation)
    );
    assert!(
        rows.iter()
            .any(|m| m.id == "local-demo" && m.disabled_reason.is_some())
    );
    assert!(
        permission_modes(catalog(), &PermissionLimits::default(), false)
            .iter()
            .all(|m| m.id != ":approve-for-me")
    );
    assert_eq!(
        mode_settings(":approve-for-me"),
        (":workspace", Some("on-request"), Some("auto_review"))
    );
    Ok(())
}

#[test]
fn url_elicitations_accept_only_the_owning_attachment_and_plain_actions() -> anyhow::Result<()> {
    let mut tab = BrowserTab::default();
    let attach = |tab: &mut BrowserTab, thread: &str, writable: bool| -> anyhow::Result<()> {
        client_message(
            &json!({"id":1,"method":"thread/resume","params":{"threadId":thread}}).to_string(),
            tab,
            "/work",
        )
        .map_err(anyhow::Error::msg)?;
        assert!(forward_daemon(&json!({"id":1,"result":{"thread":{"id":thread,"cwd":"/work","canAcceptDirectInput":writable}}}).to_string(),tab));
        Ok(())
    };
    let mut params = json!({"threadId":"one","turnId":null,"serverName":"sample","environmentId":null,"mode":"url","message":"Finish the setup.","url":"https://example.org/join?code=sample","elicitationId":"setup"});
    let offer = |tab: &mut BrowserTab, p: &Value| {
        forward_daemon(
            &json!({"id":82,"method":"mcpServer/elicitation/request","params":p}).to_string(),
            tab,
        )
    };
    let reply = |tab: &mut BrowserTab, r: Value| {
        matches!(
            client_message(&json!({"id":82,"result":r}).to_string(), tab, "/work"),
            Ok(Some(_))
        )
    };
    let answer = |action: &str| json!({"action":action,"content":null,"_meta":null});
    assert!(!offer(&mut tab, &params));
    attach(&mut tab, "other", true)?;
    assert!(!offer(&mut tab, &params));
    attach(&mut tab, "one", false)?;
    assert!(!offer(&mut tab, &params));
    attach(&mut tab, "one", true)?;
    for mode in [
        "form",
        "openai/form",
        "openaiForm",
        "openai/userVerification",
    ] {
        let mut foreign = params.clone();
        foreign["mode"] = json!(mode);
        foreign["title"] = json!("Synthetic validation");
        foreign["description"] = json!("Proof required");
        foreign["challenge"] = json!("sample");
        foreign["requestedSchema"] = json!({"type":"object","properties":{}});
        assert!(!offer(&mut tab, &foreign));
        assert!(!reply(&mut tab, answer("accept")));
    }
    for action in ["accept", "decline", "cancel"] {
        assert!(offer(&mut tab, &params));
        for invalid in [
            json!({"action":"accept","content":{"code":"1234"}}),
            json!({"action":"accept","_meta":{"proof":"x"}}),
            json!({"action":"accept","extra":null}),
            json!({"decision":"accept"}),
            answer("approve"),
        ] {
            assert!(!reply(&mut tab, invalid));
        }
        assert!(reply(&mut tab, answer(action)));
        assert!(!reply(&mut tab, answer(action)));
    }
    assert!(offer(&mut tab, &params));
    assert!(forward_daemon(
        &json!({"method":"serverRequest/resolved","params":{"threadId":"other","requestId":82}})
            .to_string(),
        &mut tab
    ));
    assert!(reply(&mut tab, answer("decline")));
    assert!(offer(&mut tab, &params));
    assert!(forward_daemon(
        &json!({"method":"serverRequest/resolved","params":{"threadId":"one","requestId":82}})
            .to_string(),
        &mut tab
    ));
    assert!(!reply(&mut tab, answer("accept")));
    assert!(offer(&mut tab, &params));
    attach(&mut tab, "other", true)?;
    assert!(!reply(&mut tab, answer("accept")));
    attach(&mut tab, "one", true)?;
    assert!(!reply(&mut tab, answer("accept")));
    assert!(offer(&mut tab, &params));
    assert!(forward_daemon(
        r#"{"method":"account/updated","params":{"reason":"workspaceRoutingReady"}}"#,
        &mut tab
    ));
    assert!(reply(&mut tab, answer("cancel")));
    assert!(offer(&mut tab, &params));
    assert!(forward_daemon(
        r#"{"method":"account/updated","params":{}}"#,
        &mut tab
    ));
    assert!(!reply(&mut tab, answer("accept")));
    params["serverName"] = json!("codex_apps");
    assert!(!offer(&mut tab, &params));
    params["serverName"] = json!("sample");
    params["turnId"] = json!("correlated-turn");
    for link in [
        "http://example.org",
        "javascript:alert(1)",
        "https://name:pass@example.org",
        "https://exam\nple.org",
        "relative",
    ] {
        params["url"] = json!(link);
        assert!(offer(&mut tab, &params));
        assert!(!reply(&mut tab, answer("accept")));
        assert!(reply(&mut tab, answer("cancel")));
    }
    Ok(())
}

#[test]
fn mcp_forms_validate_the_offered_fields_and_preserve_integer_digits() -> anyhow::Result<()> {
    let mut tab = BrowserTab::default();
    client_message(
        r#"{"id":1,"method":"thread/resume","params":{"threadId":"one"}}"#,
        &mut tab,
        "/project",
    )
    .map_err(anyhow::Error::msg)?;
    assert!(forward_daemon(
        r#"{"id":1,"result":{"thread":{"id":"one","cwd":"/project","canAcceptDirectInput":true}}}"#,
        &mut tab
    ));
    let mut params = json!({"threadId":"one","serverName":"sample","mode":"form","message":"Choose report settings.","requestedSchema":{
        "type":"object","required":["revision","format"],"properties":{
            "revision":{"type":"integer","minimum":9007199254740992.0},
            "format":{"type":"string","oneOf":[{"const":"full","title":"Full report"}]},
            "percent":{"type":"number","minimum":0.125,"maximum":99.5},
            "enabled":{"type":"boolean"},"note":{"type":"string","maxLength":1},
            "labels":{"type":"array","items":{"type":"string","enum":["one","two"]},"maxItems":1}
        }
    }});
    let offer = |tab: &mut BrowserTab, p: &Value| {
        forward_daemon(
            &json!({"id":82,"method":"mcpServer/elicitation/request","params":p}).to_string(),
            tab,
        )
    };
    let send = |tab: &mut BrowserTab, result: Value| {
        client_message(
            &json!({"id":82,"result":result}).to_string(),
            tab,
            "/project",
        )
        .unwrap()
    };
    assert!(offer(&mut tab, &params));
    let required = json!({"revision":"9007199254740993","format":"full"});
    for (key, value) in [
        ("revision", json!("9007199254740991")),
        ("revision", json!("18446744073709551616")),
        ("revision", json!("9.5")),
        ("format", json!("Full report")),
        ("percent", json!("101")),
        ("percent", json!("NaN")),
        ("enabled", json!("false")),
        ("labels", json!(["one", "two"])),
        ("labels", json!(["three"])),
        ("note", json!("ab")),
        ("other", json!(1)),
    ] {
        let mut content = required.clone();
        content[key] = value;
        assert!(send(&mut tab, json!({"action":"accept","content":content})).is_none());
    }
    for result in [
        json!({"action":"accept","content":{"revision":"9007199254740993"}}),
        json!({"action":"accept","_meta":{"extra":true},"content":required}),
        json!({"action":"decline","content":required}),
    ] {
        assert!(send(&mut tab, result).is_none());
    }
    let Some(BrowserRequest::Forward(message)) = send(
        &mut tab,
        json!({"action":"accept","content":{"revision":"9007199254740993","format":"full","enabled":false,"percent":"0.25","note":"🌿","labels":["one"]}}),
    ) else {
        anyhow::bail!("form response was dropped")
    };
    assert_eq!(
        serde_json::from_str::<Value>(&message)?["result"]["content"],
        json!({"revision":9007199254740993_u64,"format":"full","enabled":false,"percent":0.25,"note":"🌿","labels":["one"]})
    );
    assert!(send(&mut tab, json!({"action":"cancel"})).is_none());
    for (number, lower, upper) in [
        ("9007199254740993", "9007199254740992", "9007199254740994"),
        (
            "-9007199254740993",
            "-9007199254740994",
            "-9007199254740992",
        ),
        (
            "18446744073709551615",
            "18446744073709551614",
            "18446744073709551616",
        ),
        (
            "-9223372036854775808",
            "-9223372036854775809",
            "-9223372036854775807",
        ),
    ] {
        let exact = serde_json::from_str::<Value>(number)?;
        let schema = json!({"type":"integer","minimum":exact,"maximum":exact,"default":exact});
        params["requestedSchema"]["properties"]["revision"] = schema;
        let frame =
            json!({"id":82,"method":"mcpServer/elicitation/request","params":params}).to_string();
        let offered = browser_daemon_message(&frame, &mut tab, true).expect("attached form");
        let form: Value = serde_json::from_str(&offered)?;
        let revision = &form["params"]["requestedSchema"]["properties"]["revision"];
        for key in ["default", "minimum", "maximum"] {
            assert_eq!(revision[key], number);
        }
        let reply = |value| json!({"action":"accept","content":{"revision":value,"format":"full"}});
        for invalid in [lower, upper] {
            assert!(send(&mut tab, reply(invalid)).is_none());
        }
        let Some(BrowserRequest::Forward(wire)) = send(&mut tab, reply(number)) else {
            anyhow::bail!("exact form integer was rejected");
        };
        assert_eq!(
            serde_json::from_str::<Value>(&wire)?["result"]["content"]["revision"],
            exact
        );
    }
    assert!(offer(&mut tab, &params));
    assert!(forward_daemon(
        r#"{"method":"serverRequest/resolved","params":{"threadId":"one","requestId":82}}"#,
        &mut tab
    ));
    assert!(send(&mut tab, json!({"action":"accept","content":required})).is_none());
    params["_meta"] = json!({"codex_approval_kind":"mcp_tool_call"});
    assert!(!offer(&mut tab, &params));
    params["_meta"] = Value::Null;
    params["requestedSchema"]["required"] = json!(["missing"]);
    assert!(!offer(&mut tab, &params));
    Ok(())
}

#[test]
fn session_goals_read_only_the_confirmed_owner_and_redact_superseded_results() -> anyhow::Result<()>
{
    let mut tab = BrowserTab::default();
    let rpc = |tab: &mut BrowserTab, id: i64, method: &str, params: Value| {
        client_message(
            &json!({"id":id,"method":method,"params":params}).to_string(),
            tab,
            "/project",
        )
    };
    let attach = |tab: &mut BrowserTab, owner: &str| -> anyhow::Result<()> {
        rpc(tab, 1, "thread/resume", json!({"threadId":owner})).map_err(anyhow::Error::msg)?;
        assert!(forward_daemon(&json!({"id":1,"result":{"thread":{"id":owner,"cwd":"/project","canAcceptDirectInput":true}}}).to_string(),tab));
        Ok(())
    };
    let sample = |owner: &str| json!({"threadId":owner,"objective":"Restore the sample workspace","status":"active","tokenBudget":null,"tokensUsed":0,"timeUsedSeconds":0,"createdAt":1,"updatedAt":1});
    let update = |owner: &str, nested: &str| {
        json!({"method":"thread/goal/updated","params":{"threadId":owner,"turnId":null,"goal":sample(nested)}}).to_string()
    };
    let clear = |owner: &str| {
        json!({"method":"thread/goal/cleared","params":{"threadId":owner}}).to_string()
    };
    assert!(rpc(&mut tab, 2, "thread/goal/get", json!({"threadId":"one"})).is_err());
    assert!(!forward_daemon(&update("one", "one"), &mut tab));
    attach(&mut tab, "one")?;
    for method in ["thread/goal/set", "thread/goal/clear"] {
        assert!(rpc(&mut tab, 2, method, json!({"threadId":"one"})).is_err());
    }
    for params in [
        json!({"threadId":"two"}),
        json!({"threadId":"one","objective":"foo"}),
        json!({}),
    ] {
        assert!(rpc(&mut tab, 2, "thread/goal/get", params).is_err());
    }
    let get = |tab: &mut BrowserTab, id: i64, owner: &str| {
        rpc(tab, id, "thread/goal/get", json!({"threadId":owner})).map_err(anyhow::Error::msg)
    };
    let response = |tab: &mut BrowserTab, id: i64, g: Value| -> anyhow::Result<Value> {
        Ok(serde_json::from_str(
            &tab.goal_response(&json!({"id":id,"result":{"goal":g}}).to_string())
                .context("reply")?,
        )?)
    };
    assert!(get(&mut tab, 2, "one")?.is_some());
    assert!(get(&mut tab, 3, "one").is_err());
    assert!(forward_daemon(&update("one", "one"), &mut tab));
    assert!(forward_daemon(&clear("one"), &mut tab));
    assert!(!forward_daemon(&clear("two"), &mut tab));
    assert!(!forward_daemon(&update("two", "two"), &mut tab));
    assert!(!forward_daemon(&update("one", "two"), &mut tab));
    assert_eq!(
        response(&mut tab, 2, sample("one"))?["result"]["goal"],
        sample("one")
    );
    let safe = 9_007_199_254_740_991_i64;
    for (budget, used, browser_budget, browser_used) in [
        (safe, safe, json!(safe), json!(safe)),
        (safe + 1, 0, json!("9007199254740992"), json!(0)),
        (1, safe + 2, json!(1), json!("9007199254740993")),
        (
            i64::MAX,
            i64::MAX,
            json!(i64::MAX.to_string()),
            json!(i64::MAX.to_string()),
        ),
    ] {
        get(&mut tab, 2, "one")?;
        let mut goal = sample("one");
        goal["tokenBudget"] = json!(budget);
        goal["tokensUsed"] = json!(used);
        let read = response(&mut tab, 2, goal.clone())?;
        assert_eq!(read["result"]["goal"]["tokenBudget"], browser_budget);
        assert_eq!(read["result"]["goal"]["tokensUsed"], browser_used);
        let update = json!({
            "method":"thread/goal/updated",
            "params":{"threadId":"one","turnId":"turn","goal":goal}
        });
        let wire = update.to_string();
        let forwarded = browser_daemon_message(&wire, &mut tab, true).context("goal update")?;
        let mut expected = update;
        expected["params"]["goal"]["tokenBudget"] = browser_budget;
        expected["params"]["goal"]["tokensUsed"] = browser_used;
        assert_eq!(serde_json::from_str::<Value>(&forwarded)?, expected);
    }
    get(&mut tab, 3, "one")?;
    let foreign = response(&mut tab, 3, sample("two"))?;
    assert!(foreign.get("result").is_none());
    assert_eq!(foreign["error"]["code"], -32603);
    get(&mut tab, 4, "one")?;
    attach(&mut tab, "two")?;
    assert_eq!(
        response(&mut tab, 4, sample("one"))?["result"],
        json!({"goal":null})
    );
    assert!(get(&mut tab, 5, "two")?.is_some());
    assert!(forward_daemon(
        r#"{"method":"account/updated","params":{}}"#,
        &mut tab
    ));
    assert!(!forward_daemon(&update("two", "two"), &mut tab));
    assert_eq!(
        response(&mut tab, 5, sample("two"))?["result"]["goal"],
        Value::Null
    );
    get(&mut tab, 6, "two")?;
    assert!(
        tab.goal_response(r#"{"id":6,"error":{"code":-32601,"message":"private text"}}"#)
            .is_some_and(|r| r.contains("-32601") && !r.contains("private text"))
    );
    get(&mut tab, 7, "two")?;
    assert_eq!(
        response(&mut tab, 7, Value::Null)?["result"],
        json!({"goal":null,"canManage":false})
    );
    get(&mut tab, 8, "two")?;
    let malformed = tab
        .goal_response(r#"{"id":8,"result":{}}"#)
        .context("reply")?;
    assert_eq!(
        serde_json::from_str::<Value>(&malformed)?["error"]["code"],
        -32603
    );
    Ok(())
}

#[cfg(unix)]
#[tokio::test]
async fn concurrent_goal_creation_preserves_the_first_objective() -> anyhow::Result<()> {
    check_two_goal_creators("fixture/0.174.0", false).await
}

#[cfg(unix)]
#[tokio::test]
async fn goal_changes_on_older_daemons_find_the_session_in_account_scoped_pages()
-> anyhow::Result<()> {
    check_two_goal_creators("fixture/0.170.0", true).await
}

#[cfg(unix)]
async fn check_two_goal_creators(agent: &'static str, paged: bool) -> anyhow::Result<()> {
    use std::sync::atomic::AtomicUsize;
    use std::sync::atomic::Ordering;
    let dir = tempfile::tempdir()?;
    let socket = dir.path().join("goals.sock");
    let native = tokio::net::UnixListener::bind(&socket)?;
    let thread = ThreadId::new();
    let submitted = Arc::new(tokio::sync::Notify::new());
    let finish = Arc::new(tokio::sync::Notify::new());
    let writes = Arc::new(AtomicUsize::new(0));
    let serve = {
        let submitted = Arc::clone(&submitted);
        let finish = Arc::clone(&finish);
        let writes = Arc::clone(&writes);
        tokio::spawn(async move {
            while let Ok((client, _)) = native.accept().await {
                let submitted = Arc::clone(&submitted);
                let finish = Arc::clone(&finish);
                let writes = Arc::clone(&writes);
                tokio::spawn(async move {
                    let mut peer = tokio_tungstenite::accept_async(client).await?;
                    let goal = json!({"threadId":thread,"objective":"First goal","status":"active","tokenBudget":null,"createdAt":2,"updatedAt":2,"tokensUsed":0,"timeUsedSeconds":0});
                    while let Some(Ok(DaemonMessage::Text(text))) = peer.next().await {
                        let request: Value = serde_json::from_str(&text)?;
                        let p = &request["params"];
                        let result = match request["method"].as_str() {
                            Some("initialize") => json!({"userAgent":agent}),
                            Some("initialized") => continue,
                            Some("thread/resume") => {
                                json!({"thread":{"id":thread,"cwd":"/fixture","canAcceptDirectInput":true,"ephemeral":false}})
                            }
                            Some("thread/list") if paged => {
                                assert_eq!(p["currentAccountOnly"], true);
                                assert!(p.get("includedThreadIds").is_none());
                                assert_eq!(p["cwd"], "/fixture");
                                if p["cursor"].is_null() {
                                    json!({"data":[{"id":ThreadId::new()}],"nextCursor":"more"})
                                } else {
                                    assert_eq!(p["cursor"], "more");
                                    json!({"data":[{"id":thread}],"nextCursor":null})
                                }
                            }
                            Some("thread/list") => {
                                assert_eq!(p["currentAccountOnly"], true);
                                assert_eq!(p["includedThreadIds"], json!([thread]));
                                json!({"data":[{"id":thread}],"nextCursor":null})
                            }
                            Some("thread/goal/get") => {
                                json!({"goal":if writes.load(Ordering::SeqCst)==0{Value::Null}else{goal.clone()}})
                            }
                            Some("thread/goal/set") => {
                                assert_eq!(
                                    p,
                                    &json!({"threadId":thread,"status":"active","origin":"user","objective":"First goal"})
                                );
                                submitted.notify_one();
                                finish.notified().await;
                                writes.fetch_add(1, Ordering::SeqCst);
                                json!({"goal":goal})
                            }
                            _ => anyhow::bail!("unexpected request"),
                        };
                        peer.send(DaemonMessage::text(
                            json!({"id":request["id"],"result":result}).to_string(),
                        ))
                        .await?;
                    }
                    anyhow::Ok(())
                });
            }
        })
    };
    let addr = start_web(&socket).await?;
    let mut one = tab(addr).await?;
    let mut two = tab(addr).await?;
    let req = |id: i32, method: &str, params: Value| {
        DaemonMessage::text(json!({"id":id,"method":method,"params":params}).to_string())
    };
    for client in [&mut one, &mut two] {
        client.send(req(0, "initialize", json!({}))).await?;
        assert_eq!(next(client).await?["id"], 0);
        client
            .send(req(1, "thread/resume", json!({"threadId":thread})))
            .await?;
        assert_eq!(
            next(client).await?["result"]["thread"]["id"],
            thread.to_string()
        );
        client
            .send(req(2, "thread/goal/get", json!({"threadId":thread})))
            .await?;
        assert_eq!(
            next(client).await?["result"],
            json!({"goal":null,"canManage":true})
        );
    }
    let create = |id, objective| {
        req(
            id,
            "web/goal/change",
            json!({"threadId":thread,"action":"create","objective":objective}),
        )
    };
    one.send(create(3, "First goal")).await?;
    tokio::time::timeout(Duration::from_secs(3), submitted.notified()).await?;
    two.send(create(4, "Second goal")).await?;
    assert_eq!(
        next(&mut two).await?["error"]["message"],
        "A goal change is already in progress."
    );
    finish.notify_one();
    assert_eq!(
        next(&mut one).await?["result"]["goal"]["objective"],
        "First goal"
    );
    two.send(create(5, "Second goal")).await?;
    assert_eq!(
        next(&mut two).await?["error"]["message"],
        goal_actions::CHANGED
    );
    assert_eq!(writes.load(Ordering::SeqCst), 1);
    serve.abort();
    Ok(())
}

#[cfg(unix)]
#[path = "transcript_tests.rs"]
mod transcript_tests;
