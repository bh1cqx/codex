//! Best-effort loaded-thread snapshots during managed app-server shutdown.

use super::connection_handling_websocket::DEFAULT_READ_TIMEOUT;
use super::connection_handling_websocket::create_config_toml;
use anyhow::Context;
use anyhow::Result;
use app_test_support::DEFAULT_APP_SERVER_TEST_ARGS;
use app_test_support::create_final_assistant_message_sse_response;
use codex_app_server_protocol::InitializeCapabilities;
use codex_app_server_protocol::JSONRPCMessage;
use codex_app_server_protocol::RequestId;
use codex_app_server_protocol::ThreadStartResponse;
use codex_app_server_transport::daemon_recovery;
use codex_app_server_transport::daemon_recovery_file_path;
use codex_protocol::protocol::EventMsg;
use codex_rollout::RolloutRecorder;
use codex_uds::UnixStream;
use core_test_support::streaming_sse::StreamingSseChunk;
use core_test_support::streaming_sse::start_streaming_sse_server;
use futures::SinkExt;
use futures::StreamExt;
use pretty_assertions::assert_eq;
use serde_json::json;
use std::path::Path;
#[cfg(unix)]
use std::process::Command as StdCommand;
use std::process::Stdio;
use tempfile::TempDir;
use tokio::process::Child;
use tokio::process::Command;
use tokio::sync::oneshot;
use tokio::time::Duration;
use tokio::time::sleep;
use tokio::time::timeout;
use tokio_tungstenite::WebSocketStream;
use tokio_tungstenite::client_async;
use tokio_tungstenite::tungstenite::Message;

#[tokio::test]
async fn managed_restart_resumes_loaded_threads_and_goal_without_client() -> Result<()> {
    let home = TempDir::new()?;
    let (release_response, response_gate) = oneshot::channel();
    let (release_recovered, recovered_gate) = oneshot::channel();
    let (mock, _completions) = start_streaming_sse_server(vec![
        vec![stream_chunk(Some(response_gate), "Done")?],
        vec![stream_chunk(Some(recovered_gate), "Recovered")?],
    ])
    .await;
    create_config_toml(home.path(), mock.uri(), "never")?;
    let socket_path = home.path().join("control/server.sock");
    let recovery_file = daemon_recovery_file_path(home.path());
    std::fs::create_dir_all(recovery_file.parent().context("snapshot parent")?)?;
    std::fs::write(&recovery_file, "invalid JSON")?;
    let mut server = spawn_server(home.path(), &socket_path)?;
    let mut client = connect_daemon_client(
        &socket_path,
        InitializeCapabilities {
            required_human_approval: false,
            experimental_api: true,
            extensions: Some(std::collections::HashMap::from([(
                "io.modelcontextprotocol/ui".into(),
                json!({"mimeTypes":["text/html"]}),
            )])),
            ..Default::default()
        },
    )
    .await?;
    assert!(!recovery_file.exists());
    let thread = start_thread(
        &mut client,
        /*id*/ 2,
        json!({
            "model":"gpt-5.2",
            "developerInstructions":"Session-only instructions",
            "dynamicTools":[{"name":"lookup_ticket","description":"Look up a ticket",
                             "inputSchema":{"type":"object","properties":{}}}]
        }),
    )
    .await?;
    for (id, method, params) in [
        (
            3,
            "skills/extraRoots/set",
            json!({"extraRoots":[home.path()]}),
        ),
        (
            4,
            "experimentalFeature/enablement/set",
            json!({"enablement":{"mcp_2026_07_28":true}}),
        ),
    ] {
        request(&mut client, id, method, params).await?;
    }
    let idle = start_thread(&mut client, /*id*/ 7, json!({})).await?;
    start_turn(&mut client, /*id*/ 5, &thread.thread.id).await?;
    wait_for_requests(&mock, /*count*/ 1).await?;
    request(
        &mut client,
        /*id*/ 6,
        "thread/goal/set",
        json!({
            "threadId":thread.thread.id,"objective":"continue after restart"
        }),
    )
    .await?;
    request_shutdown(&server, &socket_path).await?;
    assert_still_running(&mut server, "active turn must finish first").await;
    release_response.send(()).expect("response is waiting");
    wait_success(&mut server).await?;
    assert_eq!(
        daemon_recovery::read_candidates(&recovery_file)?,
        [thread.thread.id.clone(), idle.thread.id.clone()]
            .into_iter()
            .collect()
    );
    let mut saved = daemon_recovery::read_candidates(&recovery_file)?;
    saved.insert("!missing".into());
    daemon_recovery::write_candidates(&recovery_file, &saved)?;
    let mut successor = spawn_server(home.path(), &socket_path)?;
    // No client reconnects until the goal has made an inference request.
    wait_for_requests(&mock, /*count*/ 2).await?;
    let requests = mock.requests().await;
    let recovered: serde_json::Value = serde_json::from_slice(&requests[1])?;
    assert_eq!(recovered["model"], "gpt-5.2");
    assert!(recovered["input"]
        .as_array()
        .context("recovered conversation")?
        .iter()
        .any(|item| item["role"] == "assistant" && item["content"].to_string().contains("Done")));
    assert!(
        recovered["tools"].to_string().contains("lookup_ticket"),
        "{recovered}"
    );
    assert!(!recovery_file.exists());
    let mut reconnected = connect_daemon_client(
        &socket_path,
        InitializeCapabilities {
            required_human_approval: false,
            experimental_api: true,
            extensions: Some(std::collections::HashMap::from([(
                "io.modelcontextprotocol/ui".into(),
                json!({"mimeTypes":["text/html"]}),
            )])),
            ..Default::default()
        },
    )
    .await?;
    let resumed = request(
        &mut reconnected,
        /*id*/ 2,
        "thread/resume",
        json!({
            "threadId":thread.thread.id,"excludeTurns":true
        }),
    )
    .await?;
    assert_eq!(resumed["thread"]["id"], thread.thread.id);
    timeout(DEFAULT_READ_TIMEOUT, async {
        loop {
            let loaded = request(
                &mut reconnected,
                /*id*/ 4,
                "thread/loaded/list",
                json!({}),
            )
            .await?;
            if loaded["data"]
                .as_array()
                .context("loaded IDs")?
                .contains(&json!(idle.thread.id))
            {
                return Ok::<(), anyhow::Error>(());
            }
            sleep(Duration::from_millis(25)).await;
        }
    })
    .await??;
    request(
        &mut reconnected,
        /*id*/ 3,
        "thread/goal/clear",
        json!({"threadId":thread.thread.id}),
    )
    .await?;
    release_recovered
        .send(())
        .expect("recovered goal is waiting");
    request_shutdown(&successor, &socket_path).await?;
    wait_success(&mut successor).await?;
    Ok(())
}

#[tokio::test]
async fn managed_restart_starts_only_drain_time_queues() -> Result<()> {
    check_drain_queue_recovery(false).await
}

#[tokio::test]
async fn managed_restart_recovers_durable_queue_after_malformed_snapshot() -> Result<()> {
    check_drain_queue_recovery(true).await
}

async fn check_drain_queue_recovery(malformed_snapshot: bool) -> Result<()> {
    use codex_utils_absolute_path::test_support::PathExt;

    let home = TempDir::new()?;
    let (finish_guard, guard) = oneshot::channel();
    let (finish_delivery, delivery) = oneshot::channel();
    let (mock, _completions) = start_streaming_sse_server(vec![
        vec![stream_chunk(Some(guard), "Guard done")?],
        vec![stream_chunk(Some(delivery), "Queue delivered")?],
    ])
    .await;
    create_config_toml(home.path(), mock.uri(), "never")?;
    let socket = home.path().join("control/server.sock");
    let snapshot = daemon_recovery_file_path(home.path());
    let caps = || InitializeCapabilities {
        experimental_api: true,
        ..Default::default()
    };
    let mut first = spawn_server(home.path(), &socket)?;
    let mut client = connect_daemon_client(&socket, caps()).await?;
    let target = start_thread(&mut client, 2, json!({})).await?.thread.id;
    let ordinary = start_thread(&mut client, 3, json!({})).await?.thread.id;
    let missing = start_thread(&mut client, 4, json!({})).await?.thread;
    let alias = start_thread(&mut client, 5, json!({"historyMode":"legacy"}))
        .await?
        .thread;
    request_shutdown(&first, &socket).await?;
    wait_success(&mut first).await?;
    drop(client);
    // This generation starts with both saved roots unloaded.
    std::fs::remove_file(&snapshot)?;
    let mut draining = spawn_server(home.path(), &socket)?;
    let mut client = connect_daemon_client(&socket, caps()).await?;
    let add = |thread: &str| {
        json!({"threadId":thread, "clientUserMessageId":"stable",
        "input":[{"type":"text","text":"queued from a saved conversation"}],
        "responsesapiClientMetadata":{"client_type":"queue-test"}})
    };
    request(&mut client, 2, "thread/queue/add", add(&ordinary)).await?;
    let guard = start_thread(&mut client, 3, json!({})).await?.thread.id;
    start_turn(&mut client, 4, &guard).await?;
    wait_for_requests(&mock, 1).await?;
    request_shutdown(&draining, &socket).await?;
    // The initial snapshot is deliberately captured before the queue addition.
    timeout(DEFAULT_READ_TIMEOUT, async {
        while !snapshot.exists() {
            sleep(Duration::from_millis(10)).await;
        }
    })
    .await?;
    assert!(!daemon_recovery::read_candidates(&snapshot)?.contains(&target));
    let lease = std::sync::Arc::new(codex_rollout::WriterLockCoordinator::new(home.path()))
        .acquire(codex_protocol::ThreadId::from_string(&target)?)?;
    let conflict = request(&mut client, 5, "thread/queue/add", add(&target))
        .await
        .unwrap_err();
    assert!(
        conflict
            .to_string()
            .contains("already has an active writer"),
        "{conflict}"
    );
    drop(lease);
    let queued = request(&mut client, 6, "thread/queue/add", add(&target)).await?;
    assert_eq!(
        request(&mut client, 7, "thread/queue/add", add(&target)).await?,
        queued
    );
    assert_eq!(queued["queuedSubmission"]["clientUserMessageId"], "stable");
    assert_eq!(
        queued["queuedSubmission"]["responsesapiClientMetadata"]["client_type"],
        "queue-test"
    );
    // Cancel this extra drain submission only after the predecessor writes its handoff.
    let mut transient = add(&ordinary);
    transient["clientUserMessageId"] = json!("cancel-after-handoff");
    let transient = request(&mut client, 8, "thread/queue/add", transient).await?;
    request(&mut client, 9, "thread/queue/add", add(&missing.id)).await?;
    request(&mut client, 10, "thread/queue/add", add(&alias.id)).await?;
    // A legacy filename can outlive its index row and disagree with the header inside it.
    let sqlite = codex_state::SqliteConfig::new_for_testing(home.path().abs());
    let pool = sqlite.open_read_write_pool(&sqlite.state_db_path()).await?;
    sqlx::query("DELETE FROM threads WHERE id = ?")
        .bind(&alias.id)
        .execute(&pool)
        .await?;
    pool.close().await;
    let alias_path = alias.path.as_ref().context("legacy thread path")?;
    let contents = std::fs::read_to_string(alias_path)?;
    let (header, tail) = contents.split_once('\n').context("session header")?;
    let mut header: serde_json::Value = serde_json::from_str(header)?;
    header["payload"]["id"] = json!(missing.id);
    std::fs::write(alias_path, format!("{header}\n{tail}"))?;
    std::fs::remove_file(missing.path.as_ref().context("saved thread path")?)?;
    drop(client);
    finish_guard.send(()).expect("guard response");
    wait_success(&mut draining).await?;
    assert_eq!(mock.requests().await.len(), 1);
    let saved = daemon_recovery::read_snapshot(&snapshot)?;
    assert!(saved.loaded.contains(&guard));
    assert!(!saved.loaded.contains(&target));
    assert!(!saved.loaded.contains(&ordinary));
    assert!(saved.queue_only.contains(&target));
    assert!(saved.queue_only.contains(&ordinary));
    let legacy: std::collections::BTreeSet<String> =
        serde_json::from_slice(&std::fs::read(&snapshot)?)?;
    assert!(legacy.contains(&target));
    assert!(!legacy.contains(&missing.id));
    assert!(!legacy.contains(&alias.id));
    let db = codex_state::StateRuntime::init(
        codex_state::SqliteConfig::new_for_testing(home.path().abs()),
        "mock_provider".into(),
    )
    .await?;
    assert!(
        db.thread_queue()
            .delete(
                codex_protocol::ThreadId::from_string(&ordinary)?,
                transient["queuedSubmission"]["id"]
                    .as_str()
                    .context("queued ID")?
            )
            .await?
    );
    if malformed_snapshot {
        std::fs::write(&snapshot, b"incomplete shutdown record")?;
    }
    let mut successor = spawn_server(home.path(), &socket)?;
    wait_for_requests(&mock, 2).await?;
    let body: serde_json::Value = serde_json::from_slice(&mock.requests().await[1])?;
    assert!(
        body["input"]
            .to_string()
            .contains("queued from a saved conversation")
    );
    let mut client = connect_daemon_client(&socket, caps()).await?;
    let loaded = request(&mut client, 2, "thread/loaded/list", json!({})).await?;
    let loaded = loaded["data"].as_array().context("loaded roots")?;
    assert!(loaded.contains(&json!(target)));
    assert!(!loaded.contains(&json!(ordinary)));
    let remaining = request(
        &mut client,
        3,
        "thread/queue/list",
        json!({"threadId":ordinary}),
    )
    .await?;
    assert_eq!(remaining["data"].as_array().context("queue")?.len(), 1);
    request_shutdown(&successor, &socket).await?;
    finish_delivery.send(()).expect("queued response");
    wait_success(&mut successor).await?;
    assert_eq!(mock.requests().await.len(), 2);
    Ok(())
}

#[tokio::test]
async fn graceful_restart_waits_for_admitted_queue_edits_and_their_replies() -> Result<()> {
    let home = TempDir::new()?;
    let (release, gate) = oneshot::channel();
    let (mock, _) = start_streaming_sse_server(vec![vec![stream_chunk(Some(gate), "Done")?]]).await;
    create_config_toml(home.path(), mock.uri(), "never")?;
    let socket = home.path().join("control/server.sock");
    let mut server = spawn_server(home.path(), &socket)?;
    let mut client = connect_daemon_client(
        &socket,
        InitializeCapabilities {
            experimental_api: true,
            ..Default::default()
        },
    )
    .await?;
    let thread = start_thread(&mut client, 2, json!({})).await?.thread.id;
    let mut editor = connect_daemon_client(
        &socket,
        InitializeCapabilities {
            experimental_api: true,
            ..Default::default()
        },
    )
    .await?;
    start_turn(&mut client, 3, &thread).await?;
    wait_for_requests(&mock, 1).await?;

    let input = |text: &str| json!([{"type":"text", "text":text}]);
    let mut ids = Vec::new();
    for (i, name) in ["first", "second", "third"].into_iter().enumerate() {
        let response = request(
            &mut client,
            4 + i as i64,
            "thread/queue/add",
            json!({"threadId":thread, "clientUserMessageId":name, "input":input(name)}),
        )
        .await?;
        ids.push(
            response["queuedSubmission"]["id"]
                .as_str()
                .context("queued ID")?
                .to_owned(),
        );
    }

    let sqlite = codex_state::SqliteConfig::new_for_testing(home.path().try_into()?);
    let pool = sqlite.open_read_write_pool(&sqlite.queue_db_path()).await?;
    let lock = pool.begin_with("BEGIN IMMEDIATE").await?;
    let requests = [
        (
            10,
            "thread/queue/update",
            json!({"threadId":thread, "queuedSubmissionId":ids[0], "input":input("edited")}),
        ),
        (
            11,
            "thread/queue/delete",
            json!({"threadId":thread, "queuedSubmissionId":ids[1]}),
        ),
        (
            12,
            "thread/queue/reorder",
            json!({"threadId":thread, "queuedSubmissionIds":[ids[2],ids[0]]}),
        ),
    ];
    for (id, method, params) in requests {
        editor
            .send(Message::text(
                json!({"id":id,"method":method,"params":params}).to_string(),
            ))
            .await?;
    }
    // An unrelated reply confirms the three blocked writes reached dispatch on this socket.
    request(
        &mut editor,
        13,
        "account/read",
        json!({"refreshToken":false}),
    )
    .await?;
    request_restart(&server, &socket).await?;
    let snapshot = daemon_recovery_file_path(home.path());
    timeout(DEFAULT_READ_TIMEOUT, async {
        while !snapshot.exists() {
            sleep(Duration::from_millis(25)).await;
        }
    })
    .await
    .context("queue edits blocked the initial recovery snapshot")?;
    assert!(
        daemon_recovery::read_snapshot(&snapshot)?
            .interrupted
            .contains_key(&thread)
    );
    let _ = release.send(());
    timeout(DEFAULT_READ_TIMEOUT, async {
        loop {
            if let JSONRPCMessage::Notification(note) = next_message(&mut client).await?
                && note.method == "thread/status/changed"
                && note
                    .params
                    .as_ref()
                    .is_some_and(|p| p["threadId"] == thread && p["status"]["type"] != "active")
            {
                return Ok::<_, anyhow::Error>(());
            }
        }
    })
    .await
    .context("active turn did not finish or pause while queue edits were blocked")??;
    lock.rollback().await?;
    for (id, method) in [
        (10, "thread/queue/update"),
        (11, "thread/queue/delete"),
        (12, "thread/queue/reorder"),
    ] {
        read_reply(&mut editor, id, method).await?;
    }
    wait_success(&mut server).await?;
    let order = sqlx::query_scalar::<_, String>(
        "SELECT id FROM queued_items WHERE thread_id = ? ORDER BY queue_order",
    )
    .bind(&thread)
    .fetch_all(&pool)
    .await?;
    assert_eq!(order, vec![ids[2].clone(), ids[0].clone()]);
    Ok(())
}

#[tokio::test]
async fn managed_force_shutdown_exits_with_active_work() -> Result<()> {
    let home = TempDir::new()?;
    let (_release_response, response_gate) = oneshot::channel();
    let (mock, _completions) =
        start_streaming_sse_server(vec![vec![stream_chunk(Some(response_gate), "Done")?]]).await;
    create_config_toml(home.path(), mock.uri(), "never")?;
    let socket_path = home.path().join("control/server.sock");
    let mut server = spawn_server(home.path(), &socket_path)?;
    let mut client = connect_default_daemon_client(&socket_path).await?;
    let thread = start_thread(&mut client, /*id*/ 2, json!({})).await?;
    start_turn(&mut client, /*id*/ 3, &thread.thread.id).await?;
    wait_for_requests(&mock, /*count*/ 1).await?;
    request_shutdown(&server, &socket_path).await?;
    assert_still_running(&mut server, "graceful shutdown must wait").await;
    request_shutdown(&server, &socket_path).await?;
    wait_success(&mut server).await?;
    Ok(())
}

enum SnapshotScenario {
    WriteFailure,
    Ephemeral,
    Archived,
    Child,
    Parented,
}

#[test_case::test_case(SnapshotScenario::WriteFailure)]
#[test_case::test_case(SnapshotScenario::Ephemeral)]
#[test_case::test_case(SnapshotScenario::Archived)]
#[test_case::test_case(SnapshotScenario::Child)]
#[test_case::test_case(SnapshotScenario::Parented)]
#[tokio::test]
async fn managed_shutdown_skips_nonpersistent_threads_and_tolerates_save_failure(
    scenario: SnapshotScenario,
) -> Result<()> {
    let home = TempDir::new()?;
    create_config_toml(home.path(), "http://127.0.0.1:1", "never")?;
    let source = if matches!(scenario, SnapshotScenario::Child) {
        codex_protocol::protocol::SessionSource::SubAgent(
            codex_protocol::protocol::SubAgentSource::ThreadSpawn {
                parent_thread_id: codex_protocol::ThreadId::new(),
                depth: 1,
                agent_path: None,
                agent_nickname: None,
                agent_role: None,
            },
        )
    } else {
        codex_protocol::protocol::SessionSource::Cli
    };
    let stored = if matches!(scenario, SnapshotScenario::Parented) {
        app_test_support::create_fake_parented_rollout_with_source(
            home.path(),
            "2026-09-01T12-00-00",
            "2026-09-01T12:00:00Z",
            "Saved task",
            Some("mock_provider"),
            /*git_info*/ None,
            source,
            codex_protocol::SessionId::new(),
            codex_protocol::ThreadId::new(),
        )?
    } else {
        app_test_support::create_fake_rollout_with_source(
            home.path(),
            "2026-09-01T12-00-00",
            "2026-09-01T12:00:00Z",
            "Saved task",
            Some("mock_provider"),
            /*git_info*/ None,
            source,
        )?
    };
    let socket_path = home.path().join("control/server.sock");
    let mut server = spawn_server(home.path(), &socket_path)?;
    let mut client = connect_default_daemon_client(&socket_path).await?;
    if matches!(scenario, SnapshotScenario::Ephemeral) {
        request(
            &mut client,
            /*id*/ 2,
            "thread/start",
            json!({"ephemeral":true}),
        )
        .await?;
    } else {
        request(
            &mut client,
            /*id*/ 2,
            "thread/resume",
            json!({"threadId":stored}),
        )
        .await?;
    }
    let path = daemon_recovery_file_path(home.path());
    if matches!(scenario, SnapshotScenario::WriteFailure) {
        std::fs::create_dir_all(&path)?;
    } else if matches!(scenario, SnapshotScenario::Archived) {
        request(
            &mut client,
            /*id*/ 3,
            "thread/archive",
            json!({"threadId":stored}),
        )
        .await?;
    }
    request_shutdown(&server, &socket_path).await?;
    wait_success(&mut server).await?;
    if matches!(scenario, SnapshotScenario::WriteFailure) {
        assert!(path.is_dir());
    } else {
        assert_eq!(daemon_recovery::read_candidates(&path)?, Default::default());
    }
    Ok(())
}

#[test_case::test_case(false; "ordinary shutdown")]
#[test_case::test_case(true; "managed restart wakes a wait before the admitted resume finishes")]
#[tokio::test]
async fn managed_shutdown_preserves_admitted_resume(restart: bool) -> Result<()> {
    use core_test_support::responses;
    let home = TempDir::new()?;
    let mock = wiremock::MockServer::start().await;
    let (mcp, control) =
        core_test_support::apps_test_server::AppsTestServer::mount_with_startup_control(&mock)
            .await?;
    responses::mount_response_handler(&mock, |req| {
        let item = if req.function_call_output_text("held-sleep").is_some() {
            responses::ev_assistant_message("done", "The wait finished.")
        } else {
            responses::ev_function_call_with_namespace(
                "held-sleep",
                "clock",
                "sleep",
                r#"{"duration_ms":60000}"#,
            )
        };
        responses::sse_response(responses::sse(vec![item, responses::ev_completed("reply")]))
    })
    .await;
    create_config_toml(home.path(), &mock.uri(), "never")?;
    let config = home.path().join("config.toml");
    std::fs::write(
        &config,
        format!(
            "{}\n[features.current_time_reminder]\nenabled=true\nsleep_tool=true\n[mcp_servers.stalled]\nurl = {:?}\nrequired = true\nstartup_timeout_sec = 120\nhttp_headers = {{ Authorization = \"Bearer synthetic-test-token\" }}\n",
            std::fs::read_to_string(&config)?,
            format!("{}/api/codex/ps/mcp", mcp.chatgpt_base_url),
        ),
    )?;
    let id = app_test_support::create_fake_rollout(
        home.path(),
        "2026-09-01T12-00-00",
        "2026-09-01T12:00:00Z",
        "Saved task",
        Some("mock_provider"),
        /*git_info*/ None,
    )?;
    let socket = home.path().join("control/server.sock");
    let mut server = spawn_server(home.path(), &socket)?;
    let mut client = connect_default_daemon_client(&socket).await?;
    let mut expected = std::collections::BTreeSet::from([id.clone()]);
    let mut resuming = connect_default_daemon_client(&socket).await?;
    if restart {
        let active = start_thread(&mut client, 3, json!({})).await?.thread.id;
        start_turn(&mut client, 4, &active).await?;
        wait_for_item_start(&mut client, "held-sleep")
            .await
            .context("active thread did not begin sleeping")?;
        expected.insert(active);
    }
    let attempts = control.initialize_attempts();
    let release = control.hold_next_successful_initialize();
    resuming
        .send(Message::Text(
            json!({"id":2,"method":"thread/resume","params":{"threadId":id}})
                .to_string()
                .into(),
        ))
        .await?;
    // Required MCP startup holds the admitted resume before its runtime is registered.
    timeout(DEFAULT_READ_TIMEOUT, async {
        while control.initialize_attempts() == attempts {
            sleep(Duration::from_millis(25)).await;
        }
    })
    .await
    .context("required MCP initialization did not begin")?;
    if restart {
        request_restart(&server, &socket).await?;
        timeout(DEFAULT_READ_TIMEOUT, async {
            loop {
                if let JSONRPCMessage::Notification(note) = next_message(&mut client).await?
                    && note.method == "item/completed"
                    && note
                        .params
                        .as_ref()
                        .is_some_and(|p| p["item"]["id"] == "held-sleep")
                {
                    return anyhow::Ok(());
                }
            }
        })
        .await
        .context("sleep did not finish while the admitted resume was pending")??;
    } else {
        request_shutdown(&server, &socket).await?;
    }
    assert_still_running(&mut server, "shutdown must wait for the admitted resume").await;
    assert!(!daemon_recovery_file_path(home.path()).exists());
    release
        .send(())
        .expect("release required MCP initialization");
    wait_success(&mut server).await?;
    assert_eq!(
        daemon_recovery::read_candidates(&daemon_recovery_file_path(home.path()))?,
        expected,
    );
    Ok(())
}

#[cfg(unix)]
#[tokio::test]
async fn managed_force_shutdown_exits_with_blocked_rollout_writer() -> Result<()> {
    use core_test_support::responses;

    let home = TempDir::new()?;
    let (release_spawn, spawn_gate) = oneshot::channel();
    let (_release_parent, parent_gate) = oneshot::channel();
    let (_release_child, child_gate) = oneshot::channel();
    let (mock, _completions) = start_streaming_sse_server(vec![
        vec![StreamingSseChunk {
            gate: Some(spawn_gate),
            body: responses::sse(vec![
                responses::ev_response_created("spawn-child"),
                responses::ev_function_call_with_namespace(
                    "spawn-child",
                    "collaboration",
                    "spawn_agent",
                    r#"{"task_name":"child","message":"Wait here","fork_turns":"none"}"#,
                ),
                responses::ev_completed("spawn-child"),
            ]),
        }],
        vec![stream_chunk(Some(parent_gate), "Done")?],
        vec![stream_chunk(Some(child_gate), "Done")?],
    ])
    .await;
    create_config_toml(home.path(), mock.uri(), "never")?;
    let config_path = home.path().join("config.toml");
    let config = std::fs::read_to_string(&config_path)?;
    std::fs::write(
        config_path,
        format!("{config}\n[features.multi_agent_v2]\nenabled = true\n"),
    )?;
    let socket_path = home.path().join("control/server.sock");
    let mut server = spawn_server(home.path(), &socket_path)?;
    let mut client = connect_default_daemon_client(&socket_path).await?;
    let thread = start_thread(&mut client, /*id*/ 2, json!({})).await?;
    let parent = start_thread(&mut client, /*id*/ 3, json!({})).await?;
    start_turn(&mut client, /*id*/ 4, &parent.thread.id).await?;
    wait_for_requests(&mock, /*count*/ 1).await?;
    let rollout = thread
        .thread
        .path
        .context("persistent thread rollout path")?;
    assert!(!rollout.exists(), "idle rollout should still be deferred");
    let compressed = rollout.with_extension("jsonl.zst");
    std::fs::create_dir_all(compressed.parent().context("rollout directory")?)?;
    assert!(
        StdCommand::new("mkfifo")
            .arg(&compressed)
            .status()?
            .success()
    );

    request_shutdown(&server, &socket_path).await?;
    // Opening the write end succeeds only once the real rollout writer opens
    // the compressed input. Keep it empty and open to block that writer's read.
    let _blocked_input = timeout(Duration::from_secs(10), async {
        loop {
            if let Ok(sender) = tokio::net::unix::pipe::OpenOptions::new().open_sender(&compressed)
            {
                return sender;
            }
            sleep(Duration::from_millis(25)).await;
        }
    })
    .await
    .context("rollout writer did not open the blocked input")?;
    // The running parent can create a child after admissions drain. Its listener
    // needs the unload lock held by the blocked snapshot.
    release_spawn.send(()).expect("parent is waiting to spawn");
    wait_for_requests(&mock, /*count*/ 3).await?;
    assert_still_running(&mut server, "graceful shutdown must wait for the writer").await;
    request_shutdown(&server, &socket_path).await?;
    wait_success(&mut server).await?;
    Ok(())
}

#[tokio::test]
async fn managed_restart_preserves_child_result_received_during_drain() -> Result<()> {
    use core_test_support::responses;

    let home = TempDir::new()?;
    let (release_first, first_gate) = oneshot::channel();
    let (release_second, second_gate) = oneshot::channel();
    let (release_guard, guard_gate) = oneshot::channel();
    let (mock, _completions) = start_streaming_sse_server(vec![
        vec![StreamingSseChunk {
            gate: None,
            body: responses::sse(vec![
                responses::ev_function_call_with_namespace(
                    "spawn-child",
                    "collaboration",
                    "spawn_agent",
                    r#"{"task_name":"child","message":"Return the report","fork_turns":"none"}"#,
                ),
                responses::ev_completed("spawn-child"),
            ]),
        }],
        vec![stream_chunk(
            Some(first_gate),
            "The child report is ready.",
        )?],
        vec![stream_chunk(
            Some(second_gate),
            "The child report is ready.",
        )?],
        vec![stream_chunk(Some(guard_gate), "Guard done")?],
        vec![stream_chunk(/*gate*/ None, "Result received")?],
        vec![stream_chunk(/*gate*/ None, "Resumed")?],
    ])
    .await;
    create_config_toml(home.path(), mock.uri(), "never")?;
    let config_path = home.path().join("config.toml");
    let config = std::fs::read_to_string(&config_path)?;
    std::fs::write(
        config_path,
        format!(
            "{config}\n[features]\nwake_on_agent_messages = true\ncode_mode = false\ncode_mode_only = false\n[features.multi_agent_v2]\nenabled = true\n"
        ),
    )?;
    let socket = home.path().join("control/server.sock");
    let mut server = spawn_server(home.path(), &socket)?;
    let mut client = connect_default_daemon_client(&socket).await?;
    let parent = start_thread(&mut client, /*id*/ 2, json!({}))
        .await?
        .thread
        .id;
    start_turn(&mut client, /*id*/ 3, &parent).await?;
    wait_for_requests(&mock, /*count*/ 3).await?;
    // Either the parent's continuation or the child can reach the mock first.
    // Release only the parent, leaving the child's final result gated.
    let requests = mock.requests().await;
    let first: serde_json::Value = serde_json::from_slice(&requests[1])?;
    let first_is_parent = first["input"]
        .as_array()
        .context("model input")?
        .iter()
        .any(|item| item["type"] == "function_call_output" && item["call_id"] == "spawn-child");
    let (release_parent, release_child) = if first_is_parent {
        (release_first, release_second)
    } else {
        (release_second, release_first)
    };
    release_parent.send(()).expect("parent response is waiting");
    timeout(DEFAULT_READ_TIMEOUT, async {
        loop {
            let read = request(
                &mut client,
                /*id*/ 4,
                "thread/read",
                json!({"threadId":parent,"includeTurns":false}),
            )
            .await?;
            if read["thread"]["status"]["type"] == "idle" {
                break;
            }
            tokio::task::yield_now().await;
        }
        Ok::<(), anyhow::Error>(())
    })
    .await??;
    let loaded = request(&mut client, /*id*/ 5, "thread/loaded/list", json!({})).await?;
    let child = loaded["data"]
        .as_array()
        .context("loaded threads")?
        .iter()
        .find(|id| **id != json!(parent))
        .context("child thread")?
        .clone();
    let guard = start_thread(&mut client, /*id*/ 6, json!({}))
        .await?
        .thread
        .id;
    start_turn(&mut client, /*id*/ 7, &guard).await?;
    wait_for_requests(&mock, /*count*/ 4).await?;
    request_shutdown(&server, &socket).await?;
    // Fence drain admission before the child finishes. The unrelated turn keeps
    // the daemon alive, independently of turn-publication timing.
    timeout(DEFAULT_READ_TIMEOUT, async {
        loop {
            if let Err(error) = request(&mut client, /*id*/ 8, "thread/start", json!({})).await {
                assert!(
                    error.to_string().contains("Server is draining"),
                    "{error:#}"
                );
                break;
            }
        }
        Ok::<(), anyhow::Error>(())
    })
    .await??;
    release_child.send(()).expect("child response is waiting");
    timeout(DEFAULT_READ_TIMEOUT, async {
        loop {
            let read = request(
                &mut client,
                /*id*/ 9,
                "thread/read",
                json!({"threadId":child,"includeTurns":false}),
            )
            .await?;
            if read["thread"]["status"]["type"] == "idle" {
                break;
            }
            tokio::task::yield_now().await;
        }
        Ok::<(), anyhow::Error>(())
    })
    .await??;
    assert_still_running(&mut server, "guard turn must keep drain open").await;
    release_guard.send(()).expect("guard response is waiting");
    wait_success(&mut server).await?;

    let previous_requests = mock.requests().await.len();
    let mut successor = spawn_server(home.path(), &socket)?;
    let mut client = connect_default_daemon_client(&socket).await?;
    request(
        &mut client,
        /*id*/ 2,
        "thread/resume",
        json!({"threadId":parent,"excludeTurns":true}),
    )
    .await?;
    start_turn(&mut client, /*id*/ 3, &parent).await?;
    wait_for_requests(&mock, previous_requests + 1).await?;
    let requests = mock.requests().await;
    let resumed: serde_json::Value =
        serde_json::from_slice(requests.last().context("resumed request")?)?;
    let results: Vec<_> = resumed["input"]
        .as_array()
        .context("resumed input")?
        .iter()
        .filter(|item| item["type"] == "agent_message" && item["author"] == "/root/child")
        .map(|item| item["content"].clone())
        .collect();
    successor.kill().await?;
    assert_eq!(
        results,
        vec![json!([{
            "type": "input_text",
            "text": "Message Type: FINAL_ANSWER\nTask name: /root\nSender: /root/child\nPayload:\nThe child report is ready.",
        }])],
        "child result must survive an actual restart"
    );
    Ok(())
}

#[cfg(unix)]
#[cfg(unix)]
#[tokio::test]
async fn managed_restart_pauses_another_turn_while_one_history_read_is_blocked() -> Result<()> {
    use std::io::Write;

    let home = TempDir::new()?;
    let (_first, first_gate) = oneshot::channel();
    let (_second, second_gate) = oneshot::channel();
    let (mock, _) = start_streaming_sse_server(vec![
        vec![stream_chunk(Some(first_gate), "First reply")?],
        vec![stream_chunk(Some(second_gate), "Second reply")?],
    ])
    .await;
    create_config_toml(home.path(), mock.uri(), "never")?;
    let socket = home.path().join("control/server.sock");
    let mut server = spawn_server(home.path(), &socket)?;
    let mut client = connect_daemon_client(
        &socket,
        InitializeCapabilities {
            experimental_api: true,
            ..Default::default()
        },
    )
    .await?;
    let mut threads = Vec::new();
    for id in [2, 4] {
        let thread = start_thread(&mut client, id, json!({"historyMode":"legacy"}))
            .await?
            .thread;
        start_turn(&mut client, id + 1, &thread.id).await?;
        threads.push(thread);
    }
    wait_for_requests(&mock, 2).await?;
    threads.sort_by(|a, b| a.id.cmp(&b.id));
    let path = threads[0].path.as_deref().context("first rollout")?;
    let original = path.with_extension("saved");
    std::fs::rename(path, &original)?;
    assert!(StdCommand::new("mkfifo").arg(path).status()?.success());
    request_restart(&server, &socket).await?;
    let pipe = timeout(DEFAULT_READ_TIMEOUT, async {
        loop {
            if let Ok(writer) = tokio::net::unix::pipe::OpenOptions::new().open_sender(path) {
                return writer;
            }
            sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .context("first history read")?
    .into_blocking_fd()?;
    let snapshot = daemon_recovery::read_snapshot(&daemon_recovery_file_path(home.path()))?;
    assert_eq!(snapshot.interrupted.len(), 2);
    timeout(DEFAULT_READ_TIMEOUT, async {
        loop {
            let other = request(
                &mut client,
                6,
                "thread/read",
                json!({"threadId": threads[1].id, "includeTurns":false}),
            )
            .await?;
            if other["thread"]["status"]["type"] == "notLoaded" {
                return anyhow::Ok(());
            }
            sleep(Duration::from_millis(25)).await;
        }
    })
    .await
    .context("second turn did not pause while the first read was blocked")??;
    std::fs::rename(&original, path)?;
    let settings = std::fs::read(path)?;
    std::fs::File::from(pipe).write_all(&settings)?;
    wait_success(&mut server).await?;
    assert_eq!(mock.requests().await.len(), 2);
    Ok(())
}

#[cfg(unix)]
#[tokio::test]
async fn a_queued_thread_recovers_while_another_loads_configuration() -> Result<()> {
    use std::io::Write;

    let home = TempDir::new()?;
    let first = TempDir::new()?;
    let second = TempDir::new()?;
    let (release, gate) = oneshot::channel();
    let (mock, _) = start_streaming_sse_server(vec![
        partial_reply(gate, "Original reply", /*total_tokens*/ 0),
        vec![stream_chunk(None, "Independent reply")?],
        vec![stream_chunk(None, "Slower reply")?],
    ])
    .await;
    create_config_toml(home.path(), mock.uri(), "never")?;
    let socket = home.path().join("control/server.sock");
    let mut predecessor = spawn_server(home.path(), &socket)?;
    let mut client = connect_daemon_client(
        &socket,
        InitializeCapabilities {
            experimental_api: true,
            ..Default::default()
        },
    )
    .await?;
    let mut threads = Vec::new();
    for (i, dir) in [(2, first.path()), (3, second.path())] {
        let thread = start_thread(&mut client, i, json!({"cwd":dir}))
            .await?
            .thread;
        threads.push((thread.id, dir));
    }
    threads.sort();
    let guard = start_thread(&mut client, 4, json!({})).await?.thread;
    start_turn(&mut client, 5, &guard.id).await?;
    wait_for_partial_reply(&mut client).await?;
    request_restart(&predecessor, &socket).await?;
    timeout(DEFAULT_READ_TIMEOUT, async {
        while !daemon_recovery_file_path(home.path()).exists() {
            sleep(Duration::from_millis(10)).await;
        }
    })
    .await?;
    for ((thread, _), (id, text)) in threads
        .iter()
        .zip([(6, "Blocked queue"), (7, "Independent queue")])
    {
        request(
            &mut client,
            id,
            "thread/queue/add",
            json!({
                "threadId":thread, "clientUserMessageId":text, "input":[{"type":"text","text":text}]
            }),
        )
        .await?;
    }
    release.send(()).expect("original turn is waiting");
    wait_success(&mut predecessor).await?;
    drop(client);

    let dir = threads[0].1;
    let catalog = dir.join("catalog");
    std::fs::create_dir(dir.join(".git"))?;
    std::fs::create_dir(dir.join(".codex"))?;
    std::fs::write(
        dir.join(".codex/config.toml"),
        format!("model_catalog_json = {}\n", json!(catalog)),
    )?;
    writeln!(
        std::fs::OpenOptions::new()
            .append(true)
            .open(home.path().join("config.toml"))?,
        "\n[projects.{}]\ntrust_level = \"trusted\"",
        json!(dir)
    )?;
    assert!(StdCommand::new("mkfifo").arg(&catalog).status()?.success());
    let mut successor = spawn_server(home.path(), &socket)?;
    let writer = timeout(DEFAULT_READ_TIMEOUT, async {
        loop {
            if let Ok(file) = tokio::net::unix::pipe::OpenOptions::new().open_sender(&catalog) {
                return file;
            }
            sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .context("first queued thread did not read its project config")?
    .into_blocking_fd()?;
    let delivered = wait_for_requests(&mock, 2).await;
    std::fs::remove_file(&catalog)?;
    let models = serde_json::to_vec(&codex_models_manager::bundled_models_response()?)?;
    std::fs::write(&catalog, &models)?;
    std::fs::File::from(writer).write_all(&models)?;
    delivered.context("another thread's configuration delayed the independent queue")?;
    wait_for_requests(&mock, 3).await?;
    let requests = mock.requests().await;
    assert_eq!(requests.len(), 3);
    for (request, expected) in requests
        .iter()
        .skip(1)
        .zip(["Independent queue", "Blocked queue"])
    {
        let body: serde_json::Value = serde_json::from_slice(request)?;
        assert!(body["input"].to_string().contains(expected));
    }
    request_shutdown(&successor, &socket).await?;
    wait_success(&mut successor).await?;
    Ok(())
}

#[cfg(unix)]
#[tokio::test]
async fn another_restart_keeps_a_continuation_still_loading_its_project() -> Result<()> {
    use std::io::Write;

    let home = TempDir::new()?;
    let project = TempDir::new()?;
    let (_hold, gate) = oneshot::channel();
    let (mock, _) = start_streaming_sse_server(vec![
        vec![stream_chunk(Some(gate), "Pending reply")?],
        vec![stream_chunk(None, "Resumed reply")?],
    ])
    .await;
    create_config_toml(home.path(), mock.uri(), "never")?;
    let socket = home.path().join("control/server.sock");
    let mut first = spawn_server(home.path(), &socket)?;
    let mut client = connect_default_daemon_client(&socket).await?;
    let tid = start_thread(&mut client, 2, json!({"cwd":project.path()}))
        .await?
        .thread
        .id;
    start_turn(&mut client, 3, &tid).await?;
    wait_for_requests(&mock, 1).await?;
    request_restart(&first, &socket).await?;
    wait_success(&mut first).await?;
    drop(client);

    let file = daemon_recovery_file_path(home.path());
    let mut saved = daemon_recovery::read_snapshot(&file)?;
    let original = saved
        .interrupted
        .get(&tid)
        .context("original turn")?
        .clone();
    saved.loaded.remove(&tid);
    saved.owner_checked.insert(tid.clone());
    daemon_recovery::write_snapshot(&file, &saved)?;
    let catalog = project.path().join("catalog");
    std::fs::create_dir(project.path().join(".git"))?;
    std::fs::create_dir(project.path().join(".codex"))?;
    std::fs::write(
        project.path().join(".codex/config.toml"),
        format!("model_catalog_json = {}\n", json!(catalog)),
    )?;
    writeln!(
        std::fs::OpenOptions::new()
            .append(true)
            .open(home.path().join("config.toml"))?,
        "\n[projects.{}]\ntrust_level = \"trusted\"",
        json!(project.path())
    )?;
    assert!(StdCommand::new("mkfifo").arg(&catalog).status()?.success());
    let mut middle = spawn_server(home.path(), &socket)?;
    let writer = timeout(DEFAULT_READ_TIMEOUT, async {
        loop {
            if let Ok(pipe) = tokio::net::unix::pipe::OpenOptions::new().open_sender(&catalog) {
                return pipe;
            }
            sleep(Duration::from_millis(10)).await;
        }
    })
    .await?
    .into_blocking_fd()?;
    request_restart(&middle, &socket).await?;
    let mut client = connect_default_daemon_client(&socket).await?;
    timeout(DEFAULT_READ_TIMEOUT, async {
        loop {
            if request(
                &mut client,
                2,
                "thread/resume",
                json!({"threadId": "no-such-thread"}),
            )
            .await
            .is_err_and(|e| e.to_string().contains("Server is draining"))
            {
                break;
            }
            sleep(Duration::from_millis(10)).await;
        }
    })
    .await?;
    drop(client);
    std::fs::remove_file(&catalog)?;
    let models = serde_json::to_vec(&codex_models_manager::bundled_models_response()?)?;
    std::fs::write(&catalog, &models)?;
    std::fs::File::from(writer).write_all(&models)?;
    wait_success(&mut middle).await?;
    let saved = daemon_recovery::read_snapshot(&file)?;
    assert_eq!(saved.interrupted.get(&tid), Some(&original));
    assert!(saved.owner_checked.contains(&tid));
    assert!(!saved.loaded.contains(&tid));
    let mut last = spawn_server(home.path(), &socket)?;
    wait_for_requests(&mock, 2).await?;
    request_shutdown(&last, &socket).await?;
    wait_success(&mut last).await?;
    assert_eq!(mock.requests().await.len(), 2);
    Ok(())
}

#[cfg(unix)]
#[tokio::test]
async fn managed_restart_continues_work_before_loading_idle_history() -> Result<()> {
    use std::io::Write;

    let home = TempDir::new()?;
    let (_hold, gate) = oneshot::channel();
    let (mock, _) = start_streaming_sse_server(vec![
        vec![stream_chunk(Some(gate), "First reply")?],
        vec![stream_chunk(None, "Continued reply")?],
    ])
    .await;
    create_config_toml(home.path(), mock.uri(), "never")?;
    let socket = home.path().join("control/server.sock");
    let mut server = spawn_server(home.path(), &socket)?;
    let mut client = connect_daemon_client(
        &socket,
        InitializeCapabilities {
            experimental_api: true,
            ..Default::default()
        },
    )
    .await?;
    let mut roots = Vec::new();
    for id in [2, 3] {
        roots.push(
            start_thread(&mut client, id, json!({"historyMode":"legacy"}))
                .await?
                .thread,
        );
    }
    roots.sort_by(|a, b| a.id.cmp(&b.id));
    let idle = roots[0].path.as_deref().context("idle rollout")?;
    start_turn(&mut client, 4, &roots[1].id).await?;
    wait_for_requests(&mock, 1).await?;
    request_restart(&server, &socket).await?;
    wait_success(&mut server).await?;
    drop(client);

    let saved = home.path().join("idle-history");
    std::fs::rename(idle, &saved)?;
    assert!(StdCommand::new("mkfifo").arg(idle).status()?.success());
    let mut successor = spawn_server(home.path(), &socket)?;
    let pipe = timeout(DEFAULT_READ_TIMEOUT, async {
        loop {
            if let Ok(writer) = tokio::net::unix::pipe::OpenOptions::new().open_sender(idle) {
                return writer;
            }
            sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .context("idle history read")?
    .into_blocking_fd()?;
    let resumed = wait_for_requests(&mock, 2).await;
    std::fs::rename(&saved, idle)?;
    std::fs::File::from(pipe).write_all(&std::fs::read(idle)?)?;
    resumed.context("the successor waited for idle history before continuing work")?;
    let mut client = connect_default_daemon_client(&socket).await?;
    timeout(DEFAULT_READ_TIMEOUT, async {
        loop {
            let loaded = request(&mut client, 2, "thread/loaded/list", json!({})).await?;
            if roots.iter().all(|root| {
                loaded["data"]
                    .as_array()
                    .is_some_and(|ids| ids.contains(&json!(root.id)))
            }) {
                return anyhow::Ok(());
            }
            sleep(Duration::from_millis(10)).await;
        }
    })
    .await??;
    request_shutdown(&successor, &socket).await?;
    wait_success(&mut successor).await?;
    assert_eq!(mock.requests().await.len(), 2);
    Ok(())
}

#[test_case::test_case(false; "healthy checkpoint file")]
#[test_case::test_case(true; "checkpoint storage recovers")]
#[tokio::test]
async fn managed_restart_saves_each_root_after_its_prompt_hook_finishes(
    fail_write: bool,
) -> Result<()> {
    let home = TempDir::new()?;
    let (_first_response, first) = oneshot::channel();
    let (_second_response, second) = oneshot::channel();
    let (mock, _) = start_streaming_sse_server(vec![
        vec![stream_chunk(Some(first), "First")?],
        vec![stream_chunk(Some(second), "Second")?],
    ])
    .await;
    create_config_toml(home.path(), mock.uri(), "never")?;
    let config = home.path().join("config.toml");
    std::fs::write(
        &config,
        format!(
            "{}\n[features]\nhooks = true\n",
            std::fs::read_to_string(&config)?
        ),
    )?;
    let script = home.path().join("submit.py");
    std::fs::write(
        &script,
        r#"import json, pathlib, sys, time
home = pathlib.Path(__file__).parent
tag = json.load(sys.stdin)["prompt"]
(home / ("entered-" + tag)).touch()
deadline = time.monotonic() + 30
while not (home / ("release-" + tag)).exists() and time.monotonic() < deadline:
    time.sleep(0.01)
print("{}")
"#,
    )?;
    std::fs::write(
        home.path().join("hooks.json"),
        json!({"hooks":{"UserPromptSubmit":[{
            "hooks":[{"type":"command","command":format!("python3 '{}'", script.display())}]
        }]}})
        .to_string(),
    )?;
    let socket = home.path().join("control/server.sock");
    let mut server = spawn_server(home.path(), &socket)?;
    let mut client = connect_default_daemon_client(&socket).await?;
    let hooks = request(&mut client, 2, "hooks/list", json!({"cwds":[home.path()]})).await?;
    let hook = hooks["data"][0]["hooks"]
        .as_array()
        .context("discovered hooks")?
        .iter()
        .find(|hook| hook["eventName"] == "userPromptSubmit")
        .context("prompt hook")?;
    let key = hook["key"].as_str().context("hook key")?;
    request(
        &mut client,
        3,
        "config/batchWrite",
        json!({
            "edits": [{"keyPath": "hooks.state", "mergeStrategy": "upsert",
                        "value": {key: {"trusted_hash": hook["currentHash"]}}}],
            "reloadUserConfig": true
        }),
    )
    .await?;
    let mut expected = std::collections::BTreeMap::new();
    for (i, tag) in ["one", "two"].into_iter().enumerate() {
        let id = 4 + 2 * i64::try_from(i)?;
        let thread = start_thread(&mut client, id, json!({"cwd":home.path()}))
            .await?
            .thread
            .id;
        let started = request(
            &mut client,
            id + 1,
            "turn/start",
            json!({"threadId":thread,"input":[{"type":"text","text":tag}]}),
        )
        .await?;
        expected.insert(
            thread,
            started["turn"]["id"]
                .as_str()
                .context("started turn")?
                .to_owned(),
        );
        wait_for_path(&home.path().join(format!("entered-{tag}"))).await?;
    }
    let file = daemon_recovery_file_path(home.path());
    request_restart(&server, &socket).await?;
    wait_for_path(&file).await?;
    let initial = daemon_recovery::read_snapshot(&file)?;
    assert!(initial.interrupted.is_empty());
    assert_eq!(
        initial.loaded.into_iter().collect::<Vec<_>>(),
        expected.keys().cloned().collect::<Vec<_>>()
    );
    let previous = file.with_extension("previous");
    if fail_write {
        std::fs::rename(&file, &previous)?;
        std::fs::create_dir(&file)?;
    }
    for tag in ["one", "two"] {
        std::fs::write(home.path().join(format!("release-{tag}")), "")?;
    }
    if fail_write {
        wait_for_requests(&mock, 2).await?;
        assert_still_running(
            &mut server,
            "turns must keep running until the snapshot is durable",
        )
        .await;
        std::fs::remove_dir(&file)?;
        std::fs::rename(&previous, &file)?;
    }
    wait_success(&mut server).await?;
    let saved = daemon_recovery::read_snapshot(&file)?;
    let turns = saved
        .interrupted
        .into_iter()
        .map(|(thread, turn)| (thread, turn.turn_id))
        .collect::<std::collections::BTreeMap<_, _>>();
    assert_eq!(turns, expected);
    Ok(())
}

async fn wait_for_path(path: &Path) -> Result<()> {
    timeout(DEFAULT_READ_TIMEOUT, async {
        while !path.exists() {
            sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .with_context(|| format!("waiting for {}", path.display()))
}

#[test_case::test_case(vec![]; "response created")]
#[test_case::test_case(vec![core_test_support::responses::ev_message_item_added("empty", "")]; "empty assistant item")]
#[test_case::test_case(vec![json!({"type":"response.output_item.added","item":{
    "type":"message","role":"assistant","id":"empty","content":[
        {"type":"output_text","text":"","annotations":[],"logprobs":[]}
    ]
}})]; "empty assistant output metadata")]
#[test_case::test_case(vec![core_test_support::responses::ev_reasoning_item_added("empty", &[])]; "empty reasoning item")]
#[test_case::test_case(vec![json!({"type":"response.output_item.added","item":{
    "type":"reasoning","id":"empty","summary":[{"type":"summary_text","text":""}],
    "content":[{"type":"reasoning_text","text":""},{"type":"text","text":""}]
}})]; "empty reasoning text parts")]
#[test_case::test_case(vec![json!({"type":"response.output_item.added","item":{
    "type":"custom_tool_call","name":"apply_patch","call_id":"uncommitted","input":""
}})]; "empty custom tool input")]
#[test_case::test_case(vec![core_test_support::responses::ev_reasoning_item_added("empty", &[]),
    core_test_support::responses::ev_reasoning_summary_text_delta("")]; "empty summary delta")]
#[tokio::test]
async fn managed_restart_recovers_a_turn_waiting_for_model_output(
    items: Vec<serde_json::Value>,
) -> Result<()> {
    use core_test_support::responses;

    let home = TempDir::new()?;
    let (_release, gate) = oneshot::channel();
    let expect_item_start = items.iter().any(|event| event["item"]["id"] == "empty");
    let mut events = vec![responses::ev_response_created("waiting")];
    events.extend(items);
    let (mock, _) = start_streaming_sse_server(vec![
        vec![
            StreamingSseChunk {
                gate: None,
                body: responses::sse(events),
            },
            stream_chunk(Some(gate), "Unreleased first response")?,
        ],
        vec![stream_chunk(None, "Continued response")?],
    ])
    .await;
    create_config_toml(home.path(), mock.uri(), "never")?;
    let socket = home.path().join("control/server.sock");
    let mut server = spawn_server(home.path(), &socket)?;
    let mut client = connect_default_daemon_client(&socket).await?;
    let thread = start_thread(&mut client, 2, json!({})).await?.thread;
    let turn = request(&mut client, 3, "turn/start", json!({
        "threadId":thread.id, "input":[{"type":"text","text":"Carry this prompt through restart"}]
    })).await?;
    if expect_item_start {
        wait_for_item_start(&mut client, "empty").await?;
    } else {
        wait_for_requests(&mock, 1).await?;
    }
    request_restart(&server, &socket).await?;
    wait_success(&mut server).await?;
    assert_eq!(mock.requests().await.len(), 1);
    let saved = daemon_recovery::read_snapshot(&daemon_recovery_file_path(home.path()))?;
    assert_eq!(
        saved.interrupted[&thread.id].turn_id,
        turn["turn"]["id"].as_str().context("turn ID")?
    );
    drop(client);
    let mut successor = spawn_server(home.path(), &socket)?;
    wait_for_requests(&mock, 2).await?;
    let resumed: serde_json::Value = serde_json::from_slice(&mock.requests().await[1])?;
    assert!(
        resumed["input"]
            .to_string()
            .contains("Carry this prompt through restart")
    );
    let mut client = connect_default_daemon_client(&socket).await?;
    timeout(DEFAULT_READ_TIMEOUT, async {
        loop {
            let read = request(
                &mut client,
                2,
                "thread/read",
                json!({"threadId":thread.id,"includeTurns":true}),
            )
            .await?;
            let turns = read["thread"]["turns"].as_array().context("turns")?;
            if let [original, continued] = turns.as_slice()
                && continued["status"] == "completed"
            {
                assert_eq!(original["id"], turn["turn"]["id"]);
                assert_ne!(continued["id"], original["id"]);
                assert!(
                    original["items"]
                        .as_array()
                        .context("original items")?
                        .iter()
                        .all(|item| item["id"] != "empty")
                );
                assert!(
                    original["items"]
                        .to_string()
                        .contains("Carry this prompt through restart")
                );
                let items = continued["items"].as_array().context("continued items")?;
                assert!(items.iter().all(|item| item["type"] != "userMessage"));
                assert!(
                    continued["items"]
                        .to_string()
                        .contains("Continued response")
                );
                return anyhow::Ok(());
            }
            sleep(Duration::from_millis(25)).await;
        }
    })
    .await??;
    request_shutdown(&successor, &socket).await?;
    wait_success(&mut successor).await?;
    assert_eq!(mock.requests().await.len(), 2);
    Ok(())
}

#[tokio::test]
async fn managed_restart_pauses_while_the_provider_is_unreachable() -> Result<()> {
    let home = TempDir::new()?;
    let unavailable = tokio::net::TcpSocket::new_v4()?;
    unavailable.bind(([127, 0, 0, 1], 0).into())?;
    let uri = format!("http://{}", unavailable.local_addr()?);
    create_config_toml(home.path(), &uri, "never")?;
    let socket = home.path().join("control/server.sock");
    let mut server = spawn_server(home.path(), &socket)?;
    let mut client = connect_default_daemon_client(&socket).await?;
    let thread = start_thread(&mut client, 2, json!({})).await?.thread;
    start_turn(&mut client, 3, &thread.id).await?;
    timeout(DEFAULT_READ_TIMEOUT, async {
        loop {
            if let JSONRPCMessage::Notification(note) = next_message(&mut client).await?
                && note.method == "error"
            {
                let params = note.params.context("connection retry")?;
                assert_eq!(
                    params["error"]["message"],
                    "Reconnecting... waiting for network"
                );
                assert_eq!(params["willRetry"], true);
                return anyhow::Ok(());
            }
        }
    })
    .await??;
    request_restart(&server, &socket).await?;
    timeout(Duration::from_secs(3), wait_success(&mut server)).await??;
    let snapshot = daemon_recovery::read_snapshot(&daemon_recovery_file_path(home.path()))?;
    assert!(snapshot.interrupted.contains_key(&thread.id));
    Ok(())
}

#[tokio::test]
async fn managed_restart_pauses_during_local_reconnect_backoff() -> Result<()> {
    use core_test_support::responses;

    let home = TempDir::new()?;
    let (mock, mut finished) = start_streaming_sse_server(vec![
        vec![StreamingSseChunk {
            gate: None,
            body: responses::sse(vec![responses::ev_response_created("closed")]),
        }],
        vec![stream_chunk(None, "Finished after restart")?],
    ])
    .await;
    create_config_toml(home.path(), mock.uri(), "never")?;
    let socket = home.path().join("control/server.sock");
    let mut server = spawn_server(home.path(), &socket)?;
    let mut client = connect_default_daemon_client(&socket).await?;
    let thread = start_thread(&mut client, 2, json!({})).await?.thread;
    start_turn(&mut client, 3, &thread.id).await?;
    finished.remove(0).await?;
    // Let the sampler enter its five-second reconnect delay after the provider closes.
    sleep(Duration::from_millis(100)).await;
    request_restart(&server, &socket).await?;
    timeout(Duration::from_secs(3), wait_success(&mut server)).await??;
    assert_eq!(mock.requests().await.len(), 1);
    drop(client);
    let mut successor = spawn_server(home.path(), &socket)?;
    wait_for_requests(&mock, 2).await?;
    finished.remove(0).await?;
    request_shutdown(&successor, &socket).await?;
    wait_success(&mut successor).await?;
    assert_eq!(mock.requests().await.len(), 2);
    Ok(())
}

#[test_case::test_case("clock", "sleep", "duration_ms", "Sleep interrupted for a daemon restart"; "sleep")]
#[test_case::test_case("collaboration", "wait_agent", "timeout_ms", "Wait interrupted for a daemon restart"; "agent wait")]
#[tokio::test]
async fn managed_restart_completes_wait_before_recovering_the_turn(
    namespace: &str,
    tool: &str,
    timeout_param: &str,
    expected_output: &str,
) -> Result<()> {
    use core_test_support::responses;

    let home = TempDir::new()?;
    let (mock, _) = start_streaming_sse_server(vec![
        vec![StreamingSseChunk {
            gate: None,
            body: responses::sse(vec![
                responses::ev_function_call_with_namespace(
                    "held-wait",
                    namespace,
                    tool,
                    &json!({timeout_param: 60000}).to_string(),
                ),
                responses::ev_completed("wait"),
            ]),
        }],
        vec![stream_chunk(None, "Continued after the wait")?],
    ])
    .await;
    create_config_toml(home.path(), mock.uri(), "never")?;
    let config = home.path().join("config.toml");
    let base = std::fs::read_to_string(&config)?;
    std::fs::write(
        config,
        format!(
            "{base}\n[features.current_time_reminder]\nenabled = true\nsleep_tool = true\n[features.multi_agent_v2]\nenabled = true\ntool_namespace = \"collaboration\"\n"
        ),
    )?;
    let socket = home.path().join("control/server.sock");
    let mut server = spawn_server(home.path(), &socket)?;
    let mut client = connect_default_daemon_client(&socket).await?;
    let thread = start_thread(&mut client, 2, json!({})).await?.thread;
    start_turn(&mut client, 3, &thread.id).await?;
    wait_for_item_start(&mut client, "held-wait").await?;
    request_restart(&server, &socket).await?;
    wait_success(&mut server).await?;
    assert_eq!(mock.requests().await.len(), 1);

    let mut successor = spawn_server(home.path(), &socket)?;
    wait_for_requests(&mock, 2).await?;
    let body: serde_json::Value = serde_json::from_slice(&mock.requests().await[1])?;
    let outputs = body["input"]
        .as_array()
        .context("continuation input")?
        .iter()
        .filter(|item| item["type"] == "function_call_output" && item["call_id"] == "held-wait")
        .collect::<Vec<_>>();
    assert_eq!(outputs.len(), 1);
    assert!(outputs[0]["output"].to_string().contains(expected_output));
    request_shutdown(&successor, &socket).await?;
    wait_success(&mut successor).await?;
    assert_eq!(mock.requests().await.len(), 2);
    Ok(())
}

#[tokio::test]
async fn managed_restart_interrupts_a_v1_wait_without_claiming_a_child_result() -> Result<()> {
    use core_test_support::responses;

    let home = TempDir::new()?;
    let mock = responses::start_sse_server().await;
    let requests = responses::mount_response_handler(&mock, |req| {
        let (item, delay) = if req.header("x-openai-subagent").is_some() {
            (
                responses::ev_assistant_message("child", "Child finished"),
                Duration::from_secs(60),
            )
        } else if req.has_function_call("held-wait") {
            (
                responses::ev_assistant_message("parent", "Parent finished"),
                Duration::ZERO,
            )
        } else if let Some(spawn) = req.function_call_output_text("spawn") {
            let spawn: serde_json::Value = serde_json::from_str(&spawn).expect("spawn result");
            (
                responses::ev_function_call_with_namespace(
                    "held-wait",
                    "multi_agent_v1",
                    "wait_agent",
                    &json!({"targets":[spawn["agent_id"]],"timeout_ms":60000}).to_string(),
                ),
                Duration::ZERO,
            )
        } else {
            (
                responses::ev_function_call_with_namespace(
                    "spawn",
                    "multi_agent_v1",
                    "spawn_agent",
                    r#"{"message":"Wait for input"}"#,
                ),
                Duration::ZERO,
            )
        };
        responses::sse_response(responses::sse(vec![
            item,
            responses::ev_completed("response"),
        ]))
        .set_delay(delay)
    })
    .await;
    create_config_toml(home.path(), &mock.uri(), "never")?;
    let config = home.path().join("config.toml");
    let text = std::fs::read_to_string(&config)?;
    std::fs::write(
        config,
        format!(
            "{text}\n[features]\nmulti_agent = true\ncode_mode = false\ncode_mode_only = false\n"
        ),
    )?;

    let socket = home.path().join("control/server.sock");
    let mut server = spawn_server(home.path(), &socket)?;
    let mut client = connect_default_daemon_client(&socket).await?;
    let parent = start_thread(&mut client, 2, json!({"persistExtendedHistory":true}))
        .await?
        .thread;
    start_turn(&mut client, 3, &parent.id).await?;
    wait_for_item_start(&mut client, "held-wait").await?;
    let spawn: serde_json::Value = serde_json::from_str(
        &requests
            .function_call_output_text("spawn")
            .context("spawn output")?,
    )?;
    let child = spawn["agent_id"].as_str().context("child id")?;
    let history = request(
        &mut client,
        4,
        "thread/read",
        json!({"threadId":child,"includeTurns":true}),
    )
    .await?;
    let turn = history["thread"]["turns"][0]["id"]
        .as_str()
        .context("child turn")?;
    request(
        &mut client,
        5,
        "turn/interrupt",
        json!({"threadId":child,"turnId":turn}),
    )
    .await?;
    request_restart(&server, &socket).await?;
    wait_success(&mut server).await?;
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(
            &requests
                .function_call_output_text("held-wait")
                .context("wait result")?,
        )?,
        json!({"status":{}, "timed_out":false, "message":"Wait interrupted for a daemon restart."}),
    );

    let mut successor = spawn_server(home.path(), &socket)?;
    let mut client = connect_default_daemon_client(&socket).await?;
    let history = request(
        &mut client,
        2,
        "thread/read",
        json!({"threadId":parent.id,"includeTurns":true}),
    )
    .await?;
    let wait = history["thread"]["turns"][0]["items"]
        .as_array()
        .context("parent items")?
        .iter()
        .find(|item| item["id"] == "held-wait")
        .context("saved wait")?;
    assert_eq!(wait["status"], "interrupted");
    assert_eq!(wait["receiverThreadIds"], json!([child]));
    assert_eq!(wait["agentsStates"], json!({}));
    request_shutdown(&successor, &socket).await?;
    wait_success(&mut successor).await?;
    Ok(())
}

#[test_case::test_case(false; "final answer skips a post-turn summary")]
#[test_case::test_case(true; "user cancellation")]
#[tokio::test]
async fn terminal_outcome_during_drain_supersedes_the_saved_continuation(
    cancel: bool,
) -> Result<()> {
    let home = TempDir::new()?;
    let (release, gate) = oneshot::channel();
    let (mock, _) =
        start_streaming_sse_server(vec![partial_reply(gate, "Work complete", 60_000)]).await;
    create_config_toml(home.path(), mock.uri(), "never")?;
    let config = home.path().join("config.toml");
    let base = std::fs::read_to_string(&config)?;
    std::fs::write(
        config,
        format!(
            "model_context_window = 100_000\nmodel_post_turn_compact_threshold_percent = 50\n{base}"
        ),
    )?;
    let socket = home.path().join("control/server.sock");
    let mut first = spawn_server(home.path(), &socket)?;
    let mut client = connect_default_daemon_client(&socket).await?;
    let thread = start_thread(&mut client, 2, json!({})).await?.thread;
    let turn = request(
        &mut client,
        3,
        "turn/start",
        json!({
            "threadId":thread.id, "input":[{"type":"text","text":"Finish this work"}]
        }),
    )
    .await?;
    wait_for_partial_reply(&mut client).await?;
    request_restart(&first, &socket).await?;
    let snapshot = daemon_recovery_file_path(home.path());
    timeout(DEFAULT_READ_TIMEOUT, async {
        while !snapshot.is_file() {
            sleep(Duration::from_millis(25)).await;
        }
    })
    .await?;
    assert!(
        daemon_recovery::read_snapshot(&snapshot)?
            .interrupted
            .contains_key(&thread.id)
    );
    if cancel {
        request(
            &mut client,
            4,
            "turn/interrupt",
            json!({"threadId":thread.id, "turnId":turn["turn"]["id"]}),
        )
        .await?;
    } else {
        release.send(()).expect("initial response is waiting");
    }
    wait_success(&mut first).await?;
    drop(client);
    let mut successor = spawn_server(home.path(), &socket)?;
    let mut client = connect_default_daemon_client(&socket).await?;
    request(
        &mut client,
        2,
        "thread/resume",
        json!({"threadId":thread.id,"excludeTurns":true}),
    )
    .await?;
    let read = request(
        &mut client,
        3,
        "thread/read",
        json!({"threadId":thread.id,"includeTurns":true}),
    )
    .await?;
    let turns = read["thread"]["turns"].as_array().context("turns")?;
    assert_eq!(turns.len(), 1);
    assert_eq!(
        turns[0]["status"],
        if cancel { "interrupted" } else { "completed" }
    );
    request_shutdown(&successor, &socket).await?;
    wait_success(&mut successor).await?;
    assert_eq!(mock.requests().await.len(), 1);
    Ok(())
}

#[tokio::test]
async fn managed_restart_wakes_a_sleeping_child_and_delivers_its_result_once() -> Result<()> {
    use core_test_support::responses;

    let home = TempDir::new()?;
    let mock = responses::start_sse_server().await;
    let requests = responses::mount_response_handler(&mock, |req| {
        let item = if req.header("x-openai-subagent").is_some() {
            if req.function_call_output_text("child-sleep").is_some() {
                responses::ev_assistant_message("report", "The child report is ready.")
            } else {
                responses::ev_function_call_with_namespace(
                    "child-sleep",
                    "clock",
                    "sleep",
                    r#"{"duration_ms":60000}"#,
                )
            }
        } else if req.function_call_output_text("spawn").is_some() {
            responses::ev_assistant_message("parent", "Finished the parent step.")
        } else {
            responses::ev_function_call_with_namespace(
                "spawn",
                "collaboration",
                "spawn_agent",
                r#"{"task_name":"child","message":"Wait and return a report","fork_turns":"none"}"#,
            )
        };
        responses::sse_response(responses::sse(vec![
            item,
            responses::ev_completed("response"),
        ]))
    })
    .await;
    create_config_toml(home.path(), &mock.uri(), "never")?;
    let config = home.path().join("config.toml");
    let text = std::fs::read_to_string(&config)?;
    std::fs::write(
        config,
        format!(
            "{text}\n[features]\nwake_on_agent_messages = true\ncode_mode = false\ncode_mode_only = false\n[features.current_time_reminder]\nenabled = true\nsleep_tool = true\n[features.multi_agent_v2]\nenabled = true\n"
        ),
    )?;
    let socket = home.path().join("control/server.sock");
    let mut server = spawn_server(home.path(), &socket)?;
    let mut client = connect_default_daemon_client(&socket).await?;
    let parent = start_thread(&mut client, 2, json!({})).await?.thread;
    start_turn(&mut client, 3, &parent.id).await?;
    timeout(DEFAULT_READ_TIMEOUT, requests.wait_for_request(2)).await?;
    let loaded = request(&mut client, 5, "thread/loaded/list", json!({})).await?;
    let child_id = loaded["data"]
        .as_array()
        .context("loaded threads")?
        .iter()
        .find(|id| **id != json!(parent.id))
        .context("child id")?;
    timeout(DEFAULT_READ_TIMEOUT, async {
        loop {
            let read =
                request(&mut client, 4, "thread/read", json!({"threadId":parent.id})).await?;
            if read["thread"]["status"]["type"] == "idle" {
                return anyhow::Ok(());
            }
            tokio::task::yield_now().await;
        }
    })
    .await??;
    let child = request(&mut client, 6, "thread/read", json!({"threadId":child_id})).await?;
    assert_eq!(child["thread"]["status"]["type"], "active");
    let child_path = child["thread"]["path"].as_str().context("child rollout")?;
    assert_eq!(requests.requests().len(), 3);
    let notice = "The daemon is preparing to restart.";
    assert!(
        requests
            .requests()
            .iter()
            .all(|r| !r.body_json().to_string().contains(notice))
    );
    request_restart(&server, &socket).await?;
    wait_success(&mut server).await?;
    let previous = requests.requests();
    assert_eq!(previous.len(), 4);
    let child = &previous[3];
    assert!(child.header("x-openai-subagent").is_some());
    assert!(
        child
            .function_call_output_text("child-sleep")
            .context("sleep result")?
            .contains("Sleep interrupted for a daemon restart")
    );
    assert!(child.input().iter().any(|item|
        item["role"] == "developer" && item["content"].to_string().contains(notice)));
    let mut successor = spawn_server(home.path(), &socket)?;
    let mut client = connect_default_daemon_client(&socket).await?;
    request(
        &mut client,
        2,
        "thread/resume",
        json!({"threadId":parent.id,"excludeTurns":true}),
    )
    .await?;
    start_turn(&mut client, 3, &parent.id).await?;
    let resumed = timeout(DEFAULT_READ_TIMEOUT, requests.wait_for_request(4)).await?;
    let reports = resumed
        .inputs_of_type("agent_message")
        .into_iter()
        .filter(|item| item["author"] == "/root/child")
        .collect::<Vec<_>>();
    assert_eq!(reports.len(), 1);
    assert!(
        reports[0]["content"]
            .to_string()
            .contains("The child report is ready.")
    );
    assert!(!resumed.body_json().to_string().contains(notice));
    assert!(!std::fs::read_to_string(child_path)?.contains(notice));
    assert!(!std::fs::read_to_string(parent.path.context("parent rollout")?)?.contains(notice));
    request_shutdown(&successor, &socket).await?;
    wait_success(&mut successor).await?;
    assert_eq!(requests.requests().len(), 5);
    Ok(())
}

#[tokio::test]
async fn managed_restart_steers_parent_and_child_after_a_child_is_admitted() -> Result<()> {
    use core_test_support::responses;

    let home = TempDir::new()?;
    let (release, gate) = oneshot::channel();
    let (mock, _) = start_streaming_sse_server(vec![
        vec![
            StreamingSseChunk {
                gate: None,
                body: responses::sse(vec![
                    responses::ev_response_created("spawn"),
                    responses::ev_message_item_added("progress", ""),
                    responses::ev_output_text_delta("Preparing the child"),
                ]),
            },
            StreamingSseChunk {
                gate: Some(gate),
                body: responses::sse(vec![
                    responses::ev_assistant_message("progress", "Preparing the child"),
                    responses::ev_function_call_with_namespace(
                        "admitted-child", "collaboration", "spawn_agent",
                        r#"{"task_name":"worker","message":"Return one result","fork_turns":"none"}"#,
                    ),
                    responses::ev_completed("spawn"),
                ]),
            },
        ],
        vec![stream_chunk(None, "First result")?],
        vec![stream_chunk(None, "Second result")?],
        vec![stream_chunk(None, "Queued work finished")?],
    ])
    .await;
    create_config_toml(home.path(), mock.uri(), "never")?;
    let config = home.path().join("config.toml");
    let text = std::fs::read_to_string(&config)?;
    std::fs::write(
        config,
        format!("{text}\n[features.multi_agent_v2]\nenabled = true\n"),
    )?;
    let socket = home.path().join("control/server.sock");
    let mut server = spawn_server(home.path(), &socket)?;
    let mut client = connect_daemon_client(
        &socket,
        InitializeCapabilities {
            experimental_api: true,
            ..Default::default()
        },
    )
    .await?;
    let root = start_thread(&mut client, 2, json!({})).await?.thread;
    start_turn(&mut client, 3, &root.id).await?;
    wait_for_partial_reply(&mut client).await?;
    request_restart(&server, &socket).await?;
    let file = daemon_recovery_file_path(home.path());
    wait_for_path(&file).await?;
    assert!(
        daemon_recovery::read_snapshot(&file)?
            .interrupted
            .contains_key(&root.id)
    );
    request(
        &mut client,
        4,
        "thread/queue/add",
        json!({
            "threadId":root.id, "clientUserMessageId":"follow",
            "input":[{"type":"text","text":"Follow up after restart"}]
        }),
    )
    .await?;
    release.send(()).expect("partial response waiting");
    wait_success(&mut server).await?;
    let first = mock.requests().await;
    assert_eq!(first.len(), 3);
    let notice = "The daemon is preparing to restart.";
    assert!(!String::from_utf8(first[0].clone())?.contains(notice));
    for request in &first[1..] {
        let body: serde_json::Value = serde_json::from_slice(request)?;
        let items = body["input"].as_array().context("items")?;
        let hints: Vec<_> = items
            .iter()
            .filter(|item| item["content"].to_string().contains(notice))
            .collect();
        assert_eq!(hints.len(), 1);
        assert_eq!(hints[0]["role"], "developer");
    }
    assert!(!std::fs::read_to_string(root.path.context("rollout")?)?.contains(notice));
    let mut successor = spawn_server(home.path(), &socket)?;
    wait_for_requests(&mock, 4).await?;
    let later = String::from_utf8(mock.requests().await[3].clone())?;
    assert!(later.contains("Follow up after restart"));
    assert!(!later.contains(notice));
    request_shutdown(&successor, &socket).await?;
    wait_success(&mut successor).await?;
    assert_eq!(mock.requests().await.len(), 4);
    Ok(())
}

#[cfg(unix)]
#[tokio::test]
async fn managed_drain_finishes_an_overridden_local_cwd_in_the_original_daemon() -> Result<()> {
    use core_test_support::responses;

    let home = TempDir::new()?;
    let original = TempDir::new()?;
    let turn_cwd = TempDir::new()?;
    let (release, gate) = oneshot::channel();
    let (mock, _) = start_streaming_sse_server(vec![
        vec![StreamingSseChunk {
            gate: Some(gate),
            body: responses::sse(vec![
                responses::ev_function_call("cwd", "exec_command", r#"{"cmd":"pwd"}"#),
                responses::ev_completed("first-step"),
            ]),
        }],
        vec![stream_chunk(None, "Work done in the requested directory")?],
    ])
    .await;
    create_config_toml(home.path(), mock.uri(), "never")?;
    let config_path = home.path().join("config.toml");
    let config = std::fs::read_to_string(&config_path)?;
    std::fs::write(
        config_path,
        format!("{config}\n[features]\ncode_mode = false\ncode_mode_only = false\n"),
    )?;
    let socket = home.path().join("control/server.sock");
    let mut server = spawn_server(home.path(), &socket)?;
    let mut client = connect_daemon_client(
        &socket,
        InitializeCapabilities {
            experimental_api: true,
            ..Default::default()
        },
    )
    .await?;
    let thread = start_thread(&mut client, 2, json!({"cwd":original.path()}))
        .await?
        .thread;
    let local = thread
        .environments
        .as_ref()
        .and_then(|env| env.first())
        .context("local environment")?;
    request(
        &mut client,
        3,
        "turn/start",
        json!({
            "threadId":thread.id, "input":[{"type":"text","text":"Report the directory"}],
            "environments":[{"environmentId":local.environment_id,"cwd":turn_cwd.path()}]
        }),
    )
    .await?;
    wait_for_requests(&mock, 1).await?;
    request_restart(&server, &socket).await?;
    let snapshot = daemon_recovery_file_path(home.path());
    timeout(DEFAULT_READ_TIMEOUT, async {
        while !snapshot.is_file() {
            sleep(Duration::from_millis(25)).await;
        }
    })
    .await?;
    let saved = daemon_recovery::read_snapshot(&snapshot)?;
    assert_eq!(
        saved.interrupted[&thread.id]
            .local_environment
            .as_ref()
            .context("turn environment")?
            .cwd
            .to_string(),
        turn_cwd.path().display().to_string()
    );
    release.send(()).expect("original response is waiting");
    wait_success(&mut server).await?;
    assert_eq!(mock.requests().await.len(), 2);
    let second: serde_json::Value = serde_json::from_slice(&mock.requests().await[1])?;
    assert!(
        second["input"]
            .to_string()
            .contains(&turn_cwd.path().display().to_string())
    );
    Ok(())
}

#[cfg(unix)]
#[test_case::test_case(false; "unattended")]
#[test_case::test_case(true; "client resumes first")]
#[tokio::test]
async fn managed_drain_waits_for_the_tool_then_continues_before_queued_input(
    reconnect_first: bool,
) -> Result<()> {
    use core_test_support::responses;

    let home = TempDir::new()?;
    let workspace = TempDir::new()?;
    let blocker = TempDir::new()?;
    let (release_guard, guard_gate) = oneshot::channel();
    let (release_continuation, continuation_gate) = oneshot::channel();
    let (send_queued_tool, queued_tool_gate) = oneshot::channel();
    let tool_args = json!({
        "cmd": "echo started > started; while ! test -f release; do sleep 0.05; done; echo once >> receipts; echo checkpoint-output",
        "yield_time_ms": 10_000
    });
    let (mock, _completions) = start_streaming_sse_server(vec![
        partial_reply(guard_gate, "Guard completed", /*total_tokens*/ 0),
        vec![
            StreamingSseChunk {
                gate: None,
                body: responses::sse(vec![responses::ev_function_call(
                    "held-tool",
                    "exec_command",
                    &tool_args.to_string(),
                )]),
            },
            StreamingSseChunk {
                gate: Some(queued_tool_gate),
                body: responses::sse(vec![
                    responses::ev_function_call(
                        "queued-plan",
                        "update_plan",
                        r#"{"plan":[{"step":"Report the result","status":"pending"}]}"#,
                    ),
                    responses::ev_completed("tool-step"),
                ]),
            },
        ],
        vec![stream_chunk(
            Some(continuation_gate),
            "Original work finished",
        )?],
        vec![stream_chunk(None, "Queued work finished")?],
    ])
    .await;
    create_config_toml(home.path(), mock.uri(), "never")?;
    let config_path = home.path().join("config.toml");
    let config = std::fs::read_to_string(&config_path)?.replace(
        "sandbox_mode = \"read-only\"",
        "sandbox_mode = \"danger-full-access\"",
    );
    std::fs::write(
        config_path,
        format!("{config}\n[features]\ncode_mode = false\ncode_mode_only = false\n"),
    )?;
    let socket = home.path().join("control/server.sock");
    let mut server = spawn_server(home.path(), &socket)?;
    let mut client = connect_daemon_client(
        &socket,
        InitializeCapabilities {
            experimental_api: true,
            ..Default::default()
        },
    )
    .await?;
    let guard = start_thread(&mut client, 10, json!({"cwd":blocker.path()}))
        .await?
        .thread;
    start_turn(&mut client, 11, &guard.id).await?;
    wait_for_partial_reply(&mut client).await?;
    let thread = start_thread(&mut client, 2, json!({"cwd":workspace.path()}))
        .await?
        .thread;
    start_turn(&mut client, 3, &thread.id).await?;
    let started = workspace.path().join("started");
    timeout(DEFAULT_READ_TIMEOUT, async {
        while !started.is_file() {
            sleep(Duration::from_millis(25)).await;
        }
    })
    .await
    .context("shell tool did not start")?;
    // The exclusive plan update waits behind the running shell.
    send_queued_tool.send(()).expect("the tool stream is open");
    request_restart(&server, &socket).await?;
    let snapshot = daemon_recovery_file_path(home.path());
    timeout(DEFAULT_READ_TIMEOUT, async {
        while !snapshot.is_file() {
            sleep(Duration::from_millis(25)).await;
        }
    })
    .await
    .context("shutdown snapshot was not written")?;
    assert!(
        daemon_recovery::read_snapshot(&snapshot)?
            .interrupted
            .contains_key(&thread.id)
    );
    assert_still_running(&mut server, "the shell is still using the workspace").await;
    std::fs::write(workspace.path().join("release"), "")?;
    timeout(DEFAULT_READ_TIMEOUT, async {
        loop {
            let read = request(
                &mut client,
                4,
                "thread/read",
                json!({"threadId":thread.id, "includeTurns":false}),
            )
            .await?;
            if read["thread"]["status"]["type"] == "notLoaded" {
                break;
            }
            sleep(Duration::from_millis(25)).await;
        }
        Ok::<(), anyhow::Error>(())
    })
    .await
    .context("completed tool did not reach the checkpoint")??;
    let saved = json!({
        "threadId":thread.id, "clientUserMessageId":"queued-after-checkpoint",
        "input":[{"type":"text","text":"A separate queued task"}]
    });
    let lease = std::sync::Arc::new(codex_rollout::WriterLockCoordinator::new(home.path()))
        .acquire(codex_protocol::ThreadId::from_string(&thread.id)?)?;
    let conflict = request(&mut client, 5, "thread/queue/add", saved.clone())
        .await
        .unwrap_err();
    assert!(
        conflict
            .to_string()
            .contains("already has an active writer"),
        "{conflict:#}"
    );
    drop(lease);
    let queued = request(&mut client, 6, "thread/queue/add", saved.clone()).await?;
    assert_eq!(
        request(&mut client, 7, "thread/queue/add", saved).await?,
        queued
    );
    release_guard.send(()).expect("guard turn is waiting");
    wait_success(&mut server).await?;
    assert_eq!(mock.requests().await.len(), 2);
    let (history, ..) =
        RolloutRecorder::load_rollout_items(thread.path.as_deref().context("rollout path")?)
            .await?;
    assert!(!history.iter().any(|item| matches!(
        item.event_msg(),
        Some(EventMsg::TurnAborted(_) | EventMsg::TurnComplete(_))
    )));
    drop(client);
    // Block the first saved root in config loading, where the resume permit is released.
    let catalog = blocker.path().join("catalog");
    if reconnect_first {
        // Private queued roots are represented by owner_checked instead of loaded.
        let mut saved = daemon_recovery::read_snapshot(&snapshot)?;
        saved.include_queued_threads([(thread.id.clone(), false)]);
        daemon_recovery::write_snapshot(&snapshot, &saved)?;
        let root = blocker.path();
        std::fs::create_dir(root.join(".git"))?;
        std::fs::create_dir(root.join(".codex"))?;
        std::fs::write(
            root.join(".codex/config.toml"),
            format!("model_catalog_json = {}", json!(catalog)),
        )?;
        let config = home.path().join("config.toml");
        let original = std::fs::read_to_string(&config)?;
        std::fs::write(
            config,
            format!(
                "{original}\n[projects.{}]\ntrust_level = \"trusted\"\n",
                json!(root)
            ),
        )?;
        assert!(StdCommand::new("mkfifo").arg(&catalog).status()?.success());
    }
    let mut successor = spawn_server(home.path(), &socket)?;
    if reconnect_first {
        let writer = timeout(DEFAULT_READ_TIMEOUT, async {
            loop {
                if let Ok(writer) = tokio::net::unix::pipe::OpenOptions::new().open_sender(&catalog)
                {
                    return writer;
                }
                sleep(Duration::from_millis(25)).await;
            }
        })
        .await
        .context("background restore did not reach the first root")?;
        let mut client = connect_default_daemon_client(&socket).await?;
        request(
            &mut client,
            2,
            "thread/resume",
            json!({"threadId":thread.id, "excludeTurns":true}),
        )
        .await?;
        wait_for_requests(&mock, 3).await?;
        // Finish the unrelated config read so background restore can reach the same thread.
        std::fs::remove_file(&catalog)?;
        drop(writer);
    }
    wait_for_requests(&mock, 3).await?;
    let requests = mock.requests().await;
    let resume: serde_json::Value = serde_json::from_slice(&requests[2])?;
    let resumed_input = resume["input"].to_string();
    assert!(
        resumed_input.contains("Continue the unfinished work"),
        "{resumed_input}"
    );
    assert!(
        resumed_input.contains("checkpoint-output"),
        "{resumed_input}"
    );
    let deferred = resume["input"]
        .as_array()
        .context("resumed inputs")?
        .iter()
        .filter(|item| item["type"] == "function_call_output" && item["call_id"] == "queued-plan")
        .collect::<Vec<_>>();
    assert_eq!(deferred.len(), 1);
    assert!(
        deferred[0]["output"]
            .to_string()
            .contains("Tool call not started during daemon restart. Retry this call")
    );
    assert!(
        !resumed_input.contains("A separate queued task"),
        "{resumed_input}"
    );
    release_continuation
        .send(())
        .expect("continuation is waiting");
    wait_for_requests(&mock, 4).await?;
    let queued: serde_json::Value = serde_json::from_slice(&mock.requests().await[3])?;
    assert!(
        queued["input"]
            .to_string()
            .contains("A separate queued task")
    );
    assert_eq!(
        std::fs::read_to_string(workspace.path().join("receipts"))?,
        "once\n"
    );
    request_shutdown(&successor, &socket).await?;
    wait_success(&mut successor).await?;
    assert_eq!(mock.requests().await.len(), 4);
    Ok(())
}

async fn wait_success(server: &mut Child) -> Result<()> {
    anyhow::ensure!(
        timeout(Duration::from_secs(10), server.wait())
            .await??
            .success(),
        "server did not exit successfully"
    );
    Ok(())
}

async fn assert_still_running(server: &mut Child, message: &str) {
    assert!(
        timeout(Duration::from_millis(300), server.wait())
            .await
            .is_err(),
        "{message}"
    );
}

#[test_case::test_case("running")]
#[test_case::test_case("plan")]
#[test_case::test_case("read_only")]
#[test_case::test_case("stricter_config")]
#[test_case::test_case("different_environment")]
#[test_case::test_case("legacy_snapshot")]
#[test_case::test_case("completed")]
#[test_case::test_case("canceled")]
#[test_case::test_case("compacting")]
#[tokio::test]
async fn managed_shutdown_records_interrupted_turn(outcome: &str) -> Result<()> {
    let home = TempDir::new()?;
    let (release, gate) = oneshot::channel();
    let (release_compaction, compaction_gate) = oneshot::channel();
    let (mock, _completions) = start_streaming_sse_server(vec![
        vec![stream_chunk(Some(gate), "Original")?],
        vec![stream_chunk(Some(compaction_gate), "Compacted")?],
    ])
    .await;
    create_config_toml(home.path(), mock.uri(), "never")?;
    let socket = home.path().join("control/server.sock");
    let mut server = spawn_server(home.path(), &socket)?;
    let mut client = connect_daemon_client(
        &socket,
        InitializeCapabilities {
            experimental_api: true,
            ..Default::default()
        },
    )
    .await?;
    let thread = start_thread(&mut client, /*id*/ 2, json!({})).await?;
    let local_environment = thread
        .thread
        .environments
        .as_ref()
        .and_then(|environments| environments.first())
        .cloned();
    let id = thread.thread.id;
    let mode = if outcome == "plan" { "plan" } else { "default" };
    let schema = json!({"type":"object","properties":{},"additionalProperties":false});
    let turn = request(
        &mut client,
        /*id*/ 3,
        "turn/start",
        json!({
            "threadId":id,"input":[{"type":"text","text":"Do the work"}],"outputSchema":schema,
            "sandboxPolicy": match outcome {
                "read_only" => json!({"type":"readOnly"}),
                "stricter_config" => json!({"type":"workspaceWrite","writableRoots":[],"networkAccess":false,"excludeTmpdirEnvVar":false,"excludeSlashTmp":false}),
                _ => serde_json::Value::Null,
            },
            "collaborationMode":{"mode":mode,"settings":{"model":"mock-model","reasoning_effort":null,"developer_instructions":null}}
        }),
    )
    .await?;
    wait_for_requests(&mock, /*count*/ 1).await?;
    match outcome {
        "completed" => {
            release.send(()).expect("original request is waiting");
            timeout(DEFAULT_READ_TIMEOUT, async {
                loop {
                    let Message::Text(text) = client.next().await.context("socket closed")?? else {
                        continue;
                    };
                    if let JSONRPCMessage::Notification(notification) = serde_json::from_str(&text)?
                        && notification.method == "turn/completed"
                    {
                        break;
                    }
                }
                Ok::<(), anyhow::Error>(())
            })
            .await??;
        }
        "canceled" => {
            request(
                &mut client,
                /*id*/ 4,
                "turn/interrupt",
                json!({"threadId":id,"turnId":turn["turn"]["id"]}),
            )
            .await?;
        }
        "compacting" => {
            request(
                &mut client,
                /*id*/ 4,
                "thread/compact/start",
                json!({"threadId":id}),
            )
            .await?;
            wait_for_requests(&mock, /*count*/ 2).await?;
        }
        "running"
        | "plan"
        | "read_only"
        | "stricter_config"
        | "different_environment"
        | "legacy_snapshot" => {}
        _ => unreachable!(),
    }
    request_shutdown(&server, &socket).await?;
    let path = daemon_recovery_file_path(home.path());
    timeout(DEFAULT_READ_TIMEOUT, async {
        while !path.exists() {
            sleep(Duration::from_millis(25)).await;
        }
    })
    .await?;
    let interrupted = !matches!(outcome, "completed" | "canceled" | "compacting");
    let expected = if interrupted {
        [(
            id.clone(),
            daemon_recovery::InterruptedTurn {
                turn_id: turn["turn"]["id"].as_str().context("turn ID")?.to_string(),
                client_turn_id: None,
                output_schema: Some(schema.clone()),
                service_tier: Some("default".into()),
                cyber_access_program: None,
                local_environment,
            },
        )]
        .into()
    } else {
        Default::default()
    };
    assert_eq!(
        daemon_recovery::read_snapshot(&path)?,
        daemon_recovery::RecoverySnapshot {
            loaded: [id.clone()].into(),
            interrupted: expected,
            ..Default::default()
        }
    );
    // Existing binaries can still read the candidate array and ignore the metadata entry.
    let legacy: std::collections::BTreeSet<String> =
        serde_json::from_slice(&std::fs::read(&path)?)?;
    assert!(legacy.contains(&id));
    if server.try_wait()?.is_none() {
        server.kill().await?;
    }
    if !interrupted {
        return Ok(());
    }
    let client_turn_id = "caller/turn:017";
    if outcome == "running" {
        let mut snapshot = daemon_recovery::read_snapshot(&path)?;
        snapshot
            .interrupted
            .get_mut(&id)
            .context("interrupted turn")?
            .client_turn_id = Some(client_turn_id.to_owned());
        daemon_recovery::write_snapshot(&path, &snapshot)?;
        // A prior recovery can append an older turn's abort after this turn started.
        codex_rollout::append_rollout_item_to_path(
            thread.thread.path.as_ref().context("rollout path")?,
            &serde_json::from_value(json!({
                "type":"event_msg",
                "payload":{"type":"turn_aborted","turn_id":"older-turn","reason":"interrupted"}
            }))?,
        )
        .await?;
    }
    if outcome == "read_only" {
        let config = home.path().join("config.toml");
        let contents = std::fs::read_to_string(&config)?;
        std::fs::write(
            config,
            contents.replace(
                "sandbox_mode = \"read-only\"",
                "default_permissions = \":workspace\"",
            ),
        )?;
    }
    if matches!(outcome, "different_environment" | "legacy_snapshot") {
        let mut snapshot = daemon_recovery::read_snapshot(&path)?;
        let saved = snapshot
            .interrupted
            .get_mut(&id)
            .context("interrupted turn")?;
        if outcome == "legacy_snapshot" {
            saved.local_environment = None;
        } else {
            saved
                .local_environment
                .as_mut()
                .context("local environment")?
                .environment_id = "remote".into();
        }
        daemon_recovery::write_snapshot(&path, &snapshot)?;
    }
    let mut successor = spawn_server(home.path(), &socket)?;
    if !matches!(outcome, "running" | "plan" | "read_only") {
        let mut client = connect_default_daemon_client(&socket).await?;
        timeout(DEFAULT_READ_TIMEOUT, async {
            loop {
                let loaded =
                    request(&mut client, /*id*/ 2, "thread/loaded/list", json!({})).await?;
                if loaded["data"]
                    .as_array()
                    .context("loaded IDs")?
                    .contains(&json!(id))
                {
                    break;
                }
                sleep(Duration::from_millis(25)).await;
            }
            Ok::<(), anyhow::Error>(())
        })
        .await??;
        // Resume serializes with the ongoing daemon restore, so the recovery attempt has finished.
        request(
            &mut client,
            /*id*/ 3,
            "thread/resume",
            json!({"threadId":id,"excludeTurns":true}),
        )
        .await?;
        let response = request(
            &mut client,
            /*id*/ 2,
            "thread/read",
            json!({"threadId":id,"includeTurns":true}),
        )
        .await?;
        assert_eq!(response["thread"]["status"]["type"], "idle");
        assert_eq!(mock.requests().await.len(), 1);
        successor.kill().await?;
        return Ok(());
    }
    // Recovery starts without a client, then its internal message survives reconnect.
    wait_for_requests(&mock, /*count*/ 2).await?;
    let mut client = connect_default_daemon_client(&socket).await?;
    request(
        &mut client,
        /*id*/ 2,
        "thread/resume",
        json!({"threadId":id,"excludeTurns":true}),
    )
    .await?;
    let response = request(
        &mut client,
        /*id*/ 3,
        "thread/read",
        json!({"threadId":id,"includeTurns":true}),
    )
    .await?;
    let statuses: Vec<_> = response["thread"]["turns"]
        .as_array()
        .context("turns")?
        .iter()
        .filter(|turn| turn["id"] != "older-turn")
        .map(|turn| turn["status"].clone())
        .collect();
    assert_eq!(statuses, vec![json!("interrupted"), json!("inProgress")]);
    if outcome == "running" {
        let original_turn_id = turn["turn"]["id"].as_str().context("turn ID")?;
        let (items, _, _) = RolloutRecorder::load_rollout_items(
            thread.thread.path.as_deref().context("rollout path")?,
        )
        .await?;
        let abort = items.iter().find_map(|item| match item.event_msg() {
            Some(EventMsg::TurnAborted(event))
                if event.turn_id.as_deref() == Some(original_turn_id) =>
            {
                Some(event)
            }
            _ => None,
        });
        let continued_start = items.iter().rev().find_map(|item| match item.event_msg() {
            Some(EventMsg::TurnStarted(event)) if event.turn_id != original_turn_id => Some(event),
            _ => None,
        });
        assert_eq!(
            (
                abort
                    .context("persisted interrupted turn")?
                    .client_turn_id
                    .as_deref(),
                continued_start
                    .context("persisted continuation turn")?
                    .turn_attribution
                    .as_ref()
                    .and_then(|attribution| attribution.client_turn_id.as_deref()),
            ),
            (Some(client_turn_id), None)
        );
    }
    release_compaction
        .send(())
        .expect("continuation is waiting");
    timeout(DEFAULT_READ_TIMEOUT, async {
        loop {
            let response = request(
                &mut client,
                /*id*/ 3,
                "thread/read",
                json!({"threadId":id,"includeTurns":true}),
            )
            .await?;
            let turns = response["thread"]["turns"].as_array().context("turns")?;
            if let Some(continued) = turns.last()
                && continued["status"] == "completed"
            {
                assert_ne!(continued["id"], turn["turn"]["id"]);
                assert!(
                    continued["items"]
                        .as_array()
                        .context("items")?
                        .iter()
                        .all(|item| item["type"] != "userMessage")
                );
                break;
            }
            sleep(Duration::from_millis(25)).await;
        }
        Ok::<(), anyhow::Error>(())
    })
    .await??;
    let requests = mock.requests().await;
    assert_eq!(requests.len(), 2);
    let body: serde_json::Value = serde_json::from_slice(&requests[1])?;
    assert_eq!(body["text"]["format"]["schema"], schema);
    let input = body["input"].to_string();
    assert!(
        input.contains("Do the work") && input.contains("Continue the unfinished work"),
        "{input}"
    );
    let collaboration = input
        .rsplit("<collaboration_mode>")
        .next()
        .context("collaboration instructions")?;
    assert_eq!(
        collaboration.contains("# Plan Mode"),
        mode == "plan",
        "{input}"
    );
    successor.kill().await?;
    Ok(())
}

fn partial_reply(
    gate: oneshot::Receiver<()>,
    text: &str,
    total_tokens: i64,
) -> Vec<StreamingSseChunk> {
    use core_test_support::responses;
    vec![
        StreamingSseChunk {
            gate: None,
            body: responses::sse(vec![
                responses::ev_response_created("in-progress"),
                responses::ev_message_item_added("reply", ""),
                responses::ev_output_text_delta(text),
            ]),
        },
        StreamingSseChunk {
            gate: Some(gate),
            body: responses::sse(vec![
                responses::ev_assistant_message("reply", text),
                responses::ev_completed_with_tokens("in-progress", total_tokens),
            ]),
        },
    ]
}

async fn wait_for_partial_reply(client: &mut WebSocketStream<UnixStream>) -> Result<()> {
    timeout(DEFAULT_READ_TIMEOUT, async {
        loop {
            if let JSONRPCMessage::Notification(note) = next_message(client).await?
                && note.method == "item/agentMessage/delta"
            {
                return anyhow::Ok(());
            }
        }
    })
    .await??;
    Ok(())
}

async fn wait_for_item_start(client: &mut WebSocketStream<UnixStream>, id: &str) -> Result<()> {
    timeout(DEFAULT_READ_TIMEOUT, async {
        loop {
            if let JSONRPCMessage::Notification(note) = next_message(client).await?
                && note.method == "item/started"
                && note.params.as_ref().is_some_and(|p| p["item"]["id"] == id)
            {
                return anyhow::Ok(());
            }
        }
    })
    .await??;
    Ok(())
}

fn stream_chunk(gate: Option<oneshot::Receiver<()>>, body: &str) -> Result<StreamingSseChunk> {
    Ok(StreamingSseChunk {
        gate,
        body: create_final_assistant_message_sse_response(body)?,
    })
}

async fn wait_for_requests(
    mock: &core_test_support::streaming_sse::StreamingSseServer,
    count: usize,
) -> Result<()> {
    timeout(Duration::from_secs(5), mock.wait_for_request_count(count)).await?;
    Ok(())
}

async fn start_turn(
    websocket: &mut WebSocketStream<UnixStream>,
    id: i64,
    thread_id: impl serde::Serialize,
) -> Result<()> {
    request(
        websocket,
        id,
        "turn/start",
        json!({"threadId":thread_id,"input":[{"type":"text","text":"Hello"}]}),
    )
    .await?;
    Ok(())
}

async fn start_thread(
    websocket: &mut WebSocketStream<UnixStream>,
    id: i64,
    params: serde_json::Value,
) -> Result<ThreadStartResponse> {
    Ok(serde_json::from_value(
        request(websocket, id, "thread/start", params).await?,
    )?)
}

async fn connect_default_daemon_client(socket_path: &Path) -> Result<WebSocketStream<UnixStream>> {
    connect_daemon_client(socket_path, InitializeCapabilities::default()).await
}

pub(super) async fn connect_daemon_client(
    socket_path: &Path,
    capabilities: InitializeCapabilities,
) -> Result<WebSocketStream<UnixStream>> {
    connect_initialized(socket_path, capabilities, "daemon_recovery_test", "0.1.0").await
}

pub(super) fn spawn_server(home: &Path, socket_path: &Path) -> Result<Child> {
    let binary = codex_utils_cargo_bin::cargo_bin("codex-app-server")?;
    Ok(Command::new(binary)
        .args(["--listen", &format!("unix://{}", socket_path.display())])
        .args(DEFAULT_APP_SERVER_TEST_ARGS)
        .env("CODEX_HOME", home)
        // Match TestAppServer's isolation from the host's managed configuration.
        .env(
            "CODEX_APP_SERVER_MANAGED_CONFIG_PATH",
            home.join("managed_config.toml"),
        )
        .current_dir(home)
        .arg("--managed-daemon")
        .env(
            codex_app_server_transport::DAEMON_SHUTDOWN_SOCKET_ENV,
            socket_path,
        )
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()?)
}

#[cfg(unix)]
async fn request_shutdown(server: &Child, _socket_path: &Path) -> Result<()> {
    signal_server(server, "-TERM")
}

#[cfg(unix)]
fn signal_server(server: &Child, signal: &str) -> Result<()> {
    let pid = server.id().context("server pid")?;
    let status = StdCommand::new("kill")
        .arg(signal)
        .arg(pid.to_string())
        .status()?;
    anyhow::ensure!(status.success(), "failed to signal server {pid}: {status}");
    Ok(())
}

#[cfg(unix)]
async fn request_restart(server: &Child, _socket_path: &Path) -> Result<()> {
    signal_server(server, "-HUP")
}

#[cfg(windows)]
async fn request_shutdown(server: &Child, socket_path: &Path) -> Result<()> {
    request_manager_exit(server, socket_path, false).await
}

#[cfg(windows)]
async fn request_restart(server: &Child, socket_path: &Path) -> Result<()> {
    request_manager_exit(server, socket_path, true).await
}

#[cfg(windows)]
async fn request_manager_exit(server: &Child, socket_path: &Path, restart: bool) -> Result<()> {
    let pid = server.id().context("server pid")?.to_string();
    let command = if restart {
        format!("restart {pid}")
    } else {
        pid.clone()
    };
    timeout(DEFAULT_READ_TIMEOUT, async {
        let stream = UnixStream::connect(socket_path).await?;
        let (mut websocket, _) = client_async("ws://localhost/daemon/shutdown", stream).await?;
        websocket.send(Message::Text(command.into())).await?;
        let reply = websocket
            .next()
            .await
            .context("missing shutdown acknowledgment")??;
        assert_eq!(reply, Message::Text(pid.into()));
        websocket.close(None).await?;
        Ok(())
    })
    .await?
}

async fn connect_initialized(
    socket_path: &Path,
    capabilities: InitializeCapabilities,
    client_name: &str,
    client_version: &str,
) -> Result<WebSocketStream<UnixStream>> {
    let mut websocket = timeout(DEFAULT_READ_TIMEOUT, async {
        loop {
            if let Ok(stream) = UnixStream::connect(socket_path).await
                && let Ok((websocket, _)) = client_async("ws://localhost/", stream).await
            {
                return websocket;
            }
            sleep(Duration::from_millis(25)).await;
        }
    })
    .await
    .context("server did not open its control socket")?;
    request(
        &mut websocket,
        /*id*/ 1,
        "initialize",
        json!({"clientInfo":{"name":client_name,"version":client_version},"capabilities":capabilities}),
    )
    .await?;
    websocket
        .send(Message::Text(
            json!({"method":"initialized"}).to_string().into(),
        ))
        .await?;
    Ok(websocket)
}

pub(super) async fn request(
    websocket: &mut WebSocketStream<UnixStream>,
    id: i64,
    method: &str,
    params: serde_json::Value,
) -> Result<serde_json::Value> {
    websocket
        .send(Message::Text(
            json!({"id":id,"method":method,"params":params})
                .to_string()
                .into(),
        ))
        .await?;
    read_reply(websocket, id, method).await
}

async fn next_message(websocket: &mut WebSocketStream<UnixStream>) -> Result<JSONRPCMessage> {
    loop {
        if let Message::Text(text) = websocket.next().await.context("socket closed")?? {
            return Ok(serde_json::from_str(&text)?);
        }
    }
}

async fn read_reply(
    websocket: &mut WebSocketStream<UnixStream>,
    id: i64,
    method: &str,
) -> Result<serde_json::Value> {
    timeout(DEFAULT_READ_TIMEOUT, async {
        loop {
            match next_message(websocket).await? {
                JSONRPCMessage::Response(response) if response.id == RequestId::Integer(id) => {
                    return Ok(response.result);
                }
                JSONRPCMessage::Error(error) if error.id == RequestId::Integer(id) => {
                    anyhow::bail!("{}: {}", method, error.error.message);
                }
                _ => {}
            }
        }
    })
    .await
    .context("timed out waiting for app-server response")?
}
