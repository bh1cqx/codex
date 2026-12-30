use std::path::PathBuf;
use std::sync::Arc;

use codex_app_server_client::AppServerClient;
use codex_app_server_client::CloudClient;
use codex_app_server_client::CloudOperation;
use codex_app_server_client::RemoteAppServerClient;
use codex_app_server_client::RemoteAppServerConnectArgs;
use codex_app_server_client::RemoteAppServerEndpoint;
use codex_app_server_protocol::ClientRequest;
use codex_app_server_protocol::JSONRPCErrorError;
use codex_app_server_protocol::JSONRPCMessage;
use codex_protocol::ThreadId;
use codex_protocol::protocol::SessionMeta;
use codex_protocol::protocol::SessionMetaLine;
use codex_protocol::protocol::SessionSource;
use codex_protocol::protocol::ThreadHistoryMode;
use codex_state::ThreadMetadataBuilder;
use codex_utils_absolute_path::test_support::PathExt;
use futures::SinkExt;
use futures::StreamExt;
use pretty_assertions::assert_eq;
use serde_json::json;
use tempfile::TempDir;
use tokio_tungstenite::tungstenite::Message;

use super::LabelVerification;
use super::SessionCollection;
use super::lookup;
use crate::app_server_session::AppServerSession;
use crate::app_server_session::ThreadParamsMode;
use crate::legacy_core::config::Config;
use crate::legacy_core::config::ConfigBuilder;
use crate::resume_source_kinds;
use crate::tests::start_test_embedded_app_server;

async fn build_config(temp_dir: &TempDir) -> std::io::Result<Config> {
    ConfigBuilder::default()
        .codex_home(temp_dir.path().to_path_buf())
        .build()
        .await
}

async fn state_runtime(config: &Config) -> std::io::Result<Arc<codex_state::StateRuntime>> {
    let runtime = codex_state::StateRuntime::init(
        codex_state::SqliteConfig::new_for_testing(config.codex_home.as_path().abs()),
        config.model_provider_id.clone(),
    )
    .await
    .map_err(std::io::Error::other)?;
    runtime
        .mark_backfill_complete(/*last_watermark*/ None)
        .await
        .map_err(std::io::Error::other)?;
    Ok(runtime)
}

async fn lookup_name(
    config: &Config,
    name: &str,
    collections: &[SessionCollection],
    mode: ThreadParamsMode,
    model_provider: Option<Vec<String>>,
) -> color_eyre::Result<Option<codex_app_server_protocol::Thread>> {
    let mut app_server = AppServerSession::new(
        crate::backend_id::BackendId::new(),
        codex_app_server_client::AppServerClient::InProcess(
            start_test_embedded_app_server(config.clone()).await?,
        ),
        mode,
    );
    let verification = LabelVerification::for_session_target(&app_server);
    let target = lookup(
        &mut app_server,
        config.codex_home.as_path(),
        name,
        collections,
        &[resume_source_kinds(/*include_non_interactive*/ false)],
        model_provider,
        verification,
    )
    .await?;
    app_server.shutdown().await?;
    Ok(target)
}

async fn upsert_thread(
    runtime: &codex_state::StateRuntime,
    metadata: codex_state::ThreadMetadata,
) -> std::io::Result<()> {
    runtime
        .upsert_thread(&metadata)
        .await
        .map_err(std::io::Error::other)
}

fn thread_metadata(
    config: &Config,
    thread_id: ThreadId,
    rollout_path: PathBuf,
    title: &str,
) -> codex_state::ThreadMetadata {
    let created_at = chrono::DateTime::parse_from_rfc3339("2025-02-01T10:00:00Z")
        .expect("timestamp should parse")
        .with_timezone(&chrono::Utc);
    let builder = ThreadMetadataBuilder::new(
        thread_id,
        rollout_path,
        created_at,
        serde_json::from_value(serde_json::json!("cli"))
            .expect("cli session source should deserialize"),
    )
    .with_cwd(config.codex_home.join("project").to_path_buf());
    let mut metadata = builder.build(config.model_provider_id.as_str());
    metadata.title = title.to_string();
    metadata.first_user_message = Some("preview text".to_string());
    metadata.preview = metadata.first_user_message.clone();
    metadata
}

fn write_rollout(
    config: &Config,
    thread_id: ThreadId,
    timestamp: &str,
    preview: &str,
    source: SessionSource,
    history_mode: ThreadHistoryMode,
) -> color_eyre::Result<PathBuf> {
    let rollout_path = config
        .codex_home
        .join("sessions/2025/02/01")
        .join(format!("rollout-2025-02-01T10-00-00-{thread_id}.jsonl"));
    std::fs::create_dir_all(rollout_path.parent().expect("rollout parent"))?;
    let session_meta = SessionMetaLine {
        meta: SessionMeta {
            session_id: thread_id.into(),
            id: thread_id,
            timestamp: timestamp.to_string(),
            cwd: config.codex_home.join("project").to_path_buf(),
            originator: "codex".to_string(),
            cli_version: "0.0.0".to_string(),
            source,
            model_provider: Some(config.model_provider_id.clone()),
            history_mode,
            ..Default::default()
        },
        git: None,
    };
    let lines = [
        serde_json::json!({
            "timestamp": timestamp,
            "type": "session_meta",
            "payload": session_meta,
        }),
        serde_json::json!({
            "timestamp": timestamp,
            "type": "response_item",
            "payload": {
                "type": "message",
                "role": "user",
                "content": [{"type": "input_text", "text": preview}],
            },
        }),
        serde_json::json!({
            "timestamp": timestamp,
            "type": "event_msg",
            "payload": {
                "type": "user_message",
                "message": preview,
                "kind": "plain",
            },
        }),
    ];
    std::fs::write(
        &rollout_path,
        lines
            .iter()
            .map(serde_json::Value::to_string)
            .collect::<Vec<_>>()
            .join("\n")
            + "\n",
    )?;
    Ok(rollout_path.to_path_buf())
}

#[tokio::test]
async fn resolves_name_and_preview_from_server_list() -> color_eyre::Result<()> {
    let temp_dir = TempDir::new()?;
    let config = build_config(&temp_dir).await?;
    let runtime = state_runtime(&config).await?;
    let named_id = ThreadId::new();
    let named_path = write_rollout(
        &config,
        named_id,
        "2025-02-01T10:00:00Z",
        "preview text",
        SessionSource::Cli,
        ThreadHistoryMode::Legacy,
    )?;
    upsert_thread(
        &runtime,
        thread_metadata(&config, named_id, named_path, "saved-session"),
    )
    .await?;
    let preview_id = ThreadId::new();
    let preview_path = write_rollout(
        &config,
        preview_id,
        "2025-02-02T10:00:00Z",
        "preview text",
        SessionSource::Cli,
        ThreadHistoryMode::Legacy,
    )?;
    upsert_thread(
        &runtime,
        thread_metadata(&config, preview_id, preview_path, "preview text"),
    )
    .await?;
    let other_id = ThreadId::new();
    let mut other_config = config.clone();
    other_config.model_provider_id = "another-provider".to_string();
    let other_path = write_rollout(
        &other_config,
        other_id,
        "2025-02-03T10:00:00Z",
        "preview text",
        SessionSource::Cli,
        ThreadHistoryMode::Legacy,
    )?;
    upsert_thread(
        &runtime,
        thread_metadata(&other_config, other_id, other_path, "saved-session"),
    )
    .await?;

    let named = lookup_name(
        &config,
        "saved-session",
        &[SessionCollection::Active],
        ThreadParamsMode::Embedded,
        Some(vec![config.model_provider_id.clone()]),
    )
    .await?;
    assert_eq!(named.as_ref().map(|thread| thread.preview.as_str()), Some(""));
    let preview = lookup_name(
        &config,
        "preview text",
        &[SessionCollection::Active],
        ThreadParamsMode::Embedded,
        Some(vec![config.model_provider_id.clone()]),
    )
    .await?;
    let switched_provider = lookup_name(
        &config,
        "saved-session",
        &[SessionCollection::Active],
        ThreadParamsMode::Embedded,
        Some(vec![other_config.model_provider_id.clone()]),
    )
    .await?;
    let remote = lookup_name(
        &other_config,
        "saved-session",
        &[SessionCollection::Active],
        ThreadParamsMode::Remote,
        /*model_provider*/ None,
    )
    .await?;
    let mut server = AppServerSession::new(
        crate::backend_id::BackendId::new(),
        codex_app_server_client::AppServerClient::InProcess(
            start_test_embedded_app_server(config.clone()).await?,
        ),
        ThreadParamsMode::Embedded,
    );
    let full_read_size = std::mem::size_of_val(&server.thread_read(named_id, false));
    let metadata_size = std::mem::size_of_val(&server.read_target_metadata(named_id));
    assert!(metadata_size <= full_read_size);
    let by_uuid = super::read_saved_session(
        &mut server,
        config.codex_home.as_path(),
        &preview_id.to_string(),
    )
    .await?;
    assert_eq!(by_uuid.id, preview_id.to_string());
    assert!(by_uuid.preview.is_empty());
    let by_preview =
        super::read_saved_session(&mut server, config.codex_home.as_path(), "preview text").await?;
    assert_eq!(by_preview.id, preview_id.to_string());
    assert_eq!(super::display_label(&by_preview), "preview text");
    let by_name = super::lookup_saved_label(
        &mut server,
        config.codex_home.as_path(),
        "saved-session",
        &[SessionCollection::Active],
        Some(vec![config.model_provider_id.clone()]),
    )
    .await?
    .expect("named thread");
    assert_eq!(by_name.id, named_id.to_string());
    assert!(by_name.preview.is_empty());
    let ambiguous =
        super::read_saved_session(&mut server, config.codex_home.as_path(), "saved-session")
            .await
            .unwrap_err();
    assert!(
        ambiguous
            .downcast_ref::<super::AmbiguousSessionName>()
            .is_some()
    );
    server.shutdown().await?;
    assert_eq!(
        (
            named.map(|thread| thread.id),
            preview.map(|thread| thread.id),
            switched_provider.map(|thread| thread.id),
            remote.map(|thread| thread.id),
        ),
        (
            Some(named_id.to_string()),
            Some(preview_id.to_string()),
            Some(other_id.to_string()),
            Some(other_id.to_string()),
        ),
    );
    codex_rollout::append_thread_name(config.codex_home.as_path(), preview_id, "Index-only name")
        .await?;
    let indexed = lookup_name(
        &config,
        "Index-only name",
        &[SessionCollection::Active],
        ThreadParamsMode::Embedded,
        Some(vec![config.model_provider_id.clone()]),
    )
    .await?;
    assert_eq!(
        indexed.map(|thread| thread.id),
        Some(preview_id.to_string())
    );
    Ok(())
}

#[tokio::test]
async fn paginated_exec_names_require_agreement_with_the_index() -> color_eyre::Result<()> {
    let temp_dir = TempDir::new()?;
    let config = build_config(&temp_dir).await?;
    let runtime = state_runtime(&config).await?;
    let id = ThreadId::new();
    let path = write_rollout(
        &config,
        id,
        "2025-02-01T10:00:00Z",
        "[Image]",
        SessionSource::Exec,
        ThreadHistoryMode::Paginated,
    )?;
    let mut metadata = thread_metadata(&config, id, path, "later-prompt");
    metadata.source = "exec".to_string();
    metadata.history_mode = ThreadHistoryMode::Paginated;
    metadata.name = Some("later-prompt".to_string());
    upsert_thread(&runtime, metadata).await?;
    let mut server = AppServerSession::new(
        crate::backend_id::BackendId::new(),
        codex_app_server_client::AppServerClient::InProcess(
            start_test_embedded_app_server(config.clone()).await?,
        ),
        ThreadParamsMode::Embedded,
    );
    let mut resolve = async |name: &str| {
        lookup(
            &mut server,
            config.codex_home.as_path(),
            name,
            &[SessionCollection::Active],
            &[resume_source_kinds(/*include_non_interactive*/ true)],
            /*model_providers*/ None,
            LabelVerification::ReadThreadWithNamedExec,
        )
        .await
    };
    // A missing entry can mean a migrated prompt or an incomplete rename.
    let expected = format!("Cannot verify the name of exec session {id}. Use a session UUID.");
    assert_eq!(
        resolve("later-prompt").await.unwrap_err().to_string(),
        expected
    );
    codex_rollout::append_thread_name(config.codex_home.as_path(), id, "indexed").await?;
    for name in ["indexed", "later-prompt"] {
        assert_eq!(resolve(name).await.unwrap_err().to_string(), expected);
    }
    codex_rollout::append_thread_name(config.codex_home.as_path(), id, "later-prompt").await?;
    assert_eq!(
        resolve("later-prompt").await?.map(|thread| thread.id),
        Some(id.to_string())
    );
    server.shutdown().await?;
    Ok(())
}

#[tokio::test]
async fn saved_upload_filename_matches_the_raw_preview_and_rejects_a_name_collision()
-> color_eyre::Result<()> {
    let home = TempDir::new()?;
    let config = build_config(&home).await?;
    let runtime = state_runtime(&config).await?;
    let name = r#"Field "東京".docx"#;
    let path = format!("/data/attachments/prompt-{}/{name}", "a1".repeat(32));
    let raw = format!("Attached file {}", json!(path));
    let id = ThreadId::new();
    let rollout = write_rollout(
        &config,
        id,
        "2025-02-01T10:00:00Z",
        &raw,
        SessionSource::Cli,
        ThreadHistoryMode::Legacy,
    )?;
    let mut metadata = thread_metadata(&config, id, rollout, &raw);
    metadata.first_user_message = Some(raw.clone());
    metadata.preview = Some(raw.clone());
    upsert_thread(&runtime, metadata).await?;
    let mut server = AppServerSession::new(
        crate::backend_id::BackendId::new(),
        AppServerClient::InProcess(start_test_embedded_app_server(config.clone()).await?),
        ThreadParamsMode::Embedded,
    );
    for term in [name, raw.as_str()] {
        let found = super::read_saved_session(&mut server, home.path(), term).await?;
        assert_eq!(found.id, id.to_string());
        assert_eq!(found.preview, term);
    }
    let other = ThreadId::new();
    let rollout = write_rollout(
        &config,
        other,
        "2025-02-02T10:00:00Z",
        "preview text",
        SessionSource::Cli,
        ThreadHistoryMode::Legacy,
    )?;
    upsert_thread(&runtime, thread_metadata(&config, other, rollout, name)).await?;
    let error = super::read_saved_session(&mut server, home.path(), name)
        .await
        .unwrap_err();
    assert!(matches!(
        error.downcast_ref::<super::AmbiguousSessionName>(),
        Some(super::AmbiguousSessionName::Multiple { .. })
    ));
    server.shutdown().await?;
    Ok(())
}

#[tokio::test]
async fn rejects_duplicate_labels_across_server_pages() -> color_eyre::Result<()> {
    let temp_dir = TempDir::new()?;
    let config = build_config(&temp_dir).await?;
    let runtime = state_runtime(&config).await?;
    let mut relevant_ids = Vec::new();
    for index in 0..102 {
        let thread_id = ThreadId::from_string(&format!("00000000-0000-0000-0000-{index:012}"))?;
        if matches!(index, 0 | 1 | 101) {
            relevant_ids.push(thread_id);
        }
        let rollout_path = write_rollout(
            &config,
            thread_id,
            "2025-02-01T10:00:00Z",
            "preview text",
            SessionSource::Cli,
            ThreadHistoryMode::Legacy,
        )?;
        let name = if index == 0 || index == 101 {
            "same-label".to_string()
        } else {
            format!("other-{index}")
        };
        let mut metadata = thread_metadata(&config, thread_id, rollout_path, &name);
        metadata.recency_at += chrono::Duration::seconds(index);
        metadata.updated_at += chrono::Duration::seconds(index);
        upsert_thread(&runtime, metadata).await?;
    }

    let mut app_server = AppServerSession::new(
        crate::backend_id::BackendId::new(),
        codex_app_server_client::AppServerClient::InProcess(
            start_test_embedded_app_server(config.clone()).await?,
        ),
        ThreadParamsMode::Embedded,
    );
    let error = lookup(
        &mut app_server,
        config.codex_home.as_path(),
        "same-label",
        &[SessionCollection::Active],
        &[resume_source_kinds(/*include_non_interactive*/ false)],
        Some(vec![config.model_provider_id.clone()]),
        LabelVerification::ReadThread,
    )
    .await
    .expect_err("duplicate labels should require an ID");
    let unique = lookup(
        &mut app_server,
        config.codex_home.as_path(),
        "other-1",
        &[SessionCollection::Active],
        &[resume_source_kinds(/*include_non_interactive*/ false)],
        Some(vec![config.model_provider_id.clone()]),
        LabelVerification::ReadThread,
    )
    .await?;
    app_server.shutdown().await?;
    assert_eq!(
        error.to_string(),
        format!(
            "Multiple sessions match 'same-label' (including {} and {}); use a session UUID to disambiguate.",
            relevant_ids[2], relevant_ids[0]
        )
    );
    assert_eq!(
        unique.map(|thread| thread.id),
        Some(relevant_ids[1].to_string())
    );
    Ok(())
}

#[tokio::test]
async fn skips_stale_listed_thread_before_valid_label() -> color_eyre::Result<()> {
    let temp_dir = TempDir::new()?;
    let config = build_config(&temp_dir).await?;
    let runtime = state_runtime(&config).await?;
    let stale_id = ThreadId::new();
    let stale_path = write_rollout(
        &config,
        stale_id,
        "2025-02-01T10:00:00Z",
        "same-label",
        SessionSource::Cli,
        ThreadHistoryMode::Legacy,
    )?;
    upsert_thread(
        &runtime,
        thread_metadata(&config, stale_id, stale_path.clone(), "same-label"),
    )
    .await?;
    std::fs::remove_file(stale_path)?;

    let corrupt_id = ThreadId::new();
    let corrupt_path = write_rollout(
        &config,
        corrupt_id,
        "2025-02-01T10:00:00Z",
        "same-label",
        SessionSource::Cli,
        ThreadHistoryMode::Legacy,
    )?;
    upsert_thread(
        &runtime,
        thread_metadata(&config, corrupt_id, corrupt_path.clone(), "same-label"),
    )
    .await?;
    std::fs::write(corrupt_path, "invalid session header\n")?;

    let valid_id = ThreadId::new();
    let valid_path = write_rollout(
        &config,
        valid_id,
        "2025-02-01T10:00:01Z",
        "same-label",
        SessionSource::Cli,
        ThreadHistoryMode::Legacy,
    )?;
    upsert_thread(
        &runtime,
        thread_metadata(&config, valid_id, valid_path.clone(), "same-label"),
    )
    .await?;
    let wrong_id = ThreadId::new();
    upsert_thread(
        &runtime,
        thread_metadata(&config, wrong_id, valid_path, "same-label"),
    )
    .await?;

    let found = lookup_name(
        &config,
        "same-label",
        &[SessionCollection::Active],
        ThreadParamsMode::Embedded,
        Some(vec![config.model_provider_id.clone()]),
    )
    .await?;
    assert_eq!(found.map(|thread| thread.id), Some(valid_id.to_string()));
    Ok(())
}

#[tokio::test]
async fn saved_label_retries_only_the_older_source_group() -> color_eyre::Result<()> {
    for (legacy, queue) in [(false, false), (true, false), (false, true), (true, true)] {
        let (client, mut requests, _events) = CloudClient::channel(1);
        let mut server = AppServerSession::new(
            crate::backend_id::BackendId::new(),
            AppServerClient::Cloud(client),
            ThreadParamsMode::Remote,
        );
        let replies = tokio::spawn(async move {
            let mut scopes = Vec::new();
            while let Some(command) = requests.recv().await {
                let CloudOperation::Request(rpc) = command.operation else {
                    panic!("expected a request")
                };
                let ClientRequest::ThreadList { params, .. } = *rpc else {
                    panic!("expected a compatible full catalog page")
                };
                assert!(params.search_term.is_none());
                assert_eq!(params.model_providers, (!queue).then(Vec::new));
                let kinds = params.source_kinds.unwrap();
                let reply = if scopes.is_empty() && legacy {
                    Err(JSONRPCErrorError {
                        code: -32602,
                        message: "unknown variant `interactive`, expected `cli`".into(),
                        data: None,
                    })
                } else {
                    Ok(json!({"data": [], "nextCursor": null}))
                };
                scopes.push((params.archived.unwrap(), kinds));
                command.response.send(Ok(reply)).unwrap();
            }
            scopes
        });
        let home = TempDir::new()?;
        if queue {
            let error = crate::session_queue_commands::run_session_queue_action_with_app_server(
                &mut server,
                home.path(),
                "missing name",
                Some("message"),
                &[],
                Some("stable-message-id"),
            )
            .await
            .unwrap_err();
            assert!(error.to_string().contains("No active session"));
        } else {
            let error = super::read_saved_session(&mut server, home.path(), "missing name")
                .await
                .unwrap_err();
            assert!(error.to_string().contains("No active or archived session"));
        }
        drop(server);
        let combined = crate::session_list_command::SAVED_SOURCE_KINDS.to_vec();
        let mut expected = vec![(false, combined.clone())];
        if legacy {
            let collections = if queue { &[false][..] } else { &[false, true] };
            for &archived in collections {
                expected.push((
                    archived,
                    resume_source_kinds(/*include_non_interactive*/ true),
                ));
                expected.push((archived, Vec::new()));
            }
        } else if !queue {
            expected.push((true, combined));
        }
        assert_eq!(replies.await?, expected);
    }
    Ok(())
}

#[tokio::test]
async fn saved_side_name_checks_both_the_listed_and_current_parent() -> color_eyre::Result<()> {
    let home = TempDir::new()?;
    let parent = ThreadId::new();
    let other_parent = ThreadId::new();
    let child = ThreadId::new();
    let stale = ThreadId::new();
    let row = |id: ThreadId, owner: ThreadId| {
        json!({
            "id": id.to_string(), "sessionId": id.to_string(), "attachedToThreadId": owner.to_string(),
            "name": "Calendar", "preview": "", "updatedAt": 2, "createdAt": 1, "cwd": "/work",
            "ephemeral": false, "modelProvider": "test", "cliVersion": "test", "source": "cli",
            "status": {"type":"notLoaded"}, "turns": []
        })
    };
    let (client, mut requests, _events) = CloudClient::channel(1);
    let mut server = AppServerSession::new(
        crate::backend_id::BackendId::new(),
        AppServerClient::Cloud(client),
        ThreadParamsMode::Remote,
    );
    let peer = tokio::spawn(async move {
        let req = requests.recv().await.unwrap();
        let CloudOperation::Request(rpc) = req.operation else {
            panic!("expected request")
        };
        let ClientRequest::ThreadList { params, .. } = *rpc else {
            panic!("expected thread listing")
        };
        assert_eq!(
            serde_json::to_value(params.attached_to_thread_id).unwrap(),
            json!(parent.to_string())
        );
        assert!(params.current_account_only);
        assert_eq!(params.archived, Some(false));
        req.response.send(Ok(Ok(json!({
            "data": [row(ThreadId::new(),other_parent), row(stale,parent), row(child,parent)], "nextCursor": null
        })))).unwrap();
        for (id, actual_parent) in [(stale, other_parent), (child, parent)] {
            let req = requests.recv().await.unwrap();
            let CloudOperation::Request(rpc) = req.operation else {
                panic!("expected request")
            };
            let ClientRequest::ThreadRead { params, .. } = *rpc else {
                panic!("expected fresh metadata")
            };
            assert_eq!(params.thread_id, id.to_string());
            let mut metadata = row(id, actual_parent);
            metadata["threadSource"] = json!("tui_side_chat");
            req.response
                .send(Ok(Ok(json!({"thread":metadata}))))
                .unwrap();
        }
    });
    let found = super::lookup_saved_side_chat(&mut server, home.path(), parent, "Calendar").await?;
    assert_eq!(found.id, child.to_string());
    peer.await?;
    Ok(())
}

#[tokio::test]
async fn named_session_rejects_nonadvancing_catalog_pages() -> color_eyre::Result<()> {
    let home = TempDir::new()?;
    for cursors in [vec![""], vec!["first", "next", "first"]] {
        let (client, mut requests, _events) = CloudClient::channel(1);
        let mut server = AppServerSession::new(
            crate::backend_id::BackendId::new(),
            AppServerClient::Cloud(client),
            ThreadParamsMode::Remote,
        );
        let replies = tokio::spawn(async move {
            for cursor in cursors {
                let command = requests.recv().await.expect("catalog request");
                let CloudOperation::Request(rpc) = command.operation else {
                    panic!("expected thread/list")
                };
                assert!(matches!(*rpc, ClientRequest::ThreadList { .. }));
                command
                    .response
                    .send(Ok(Ok(json!({"data": [], "nextCursor": cursor}))))
                    .unwrap();
            }
        });
        let err = super::read_saved_session(&mut server, home.path(), "missing name")
            .await
            .expect_err("invalid cursor must stop lookup");
        assert!(err.to_string().contains("repeated or empty session cursor"));
        replies.await?;
    }
    Ok(())
}

#[tokio::test]
async fn verifies_name_uniqueness_across_server_pages() -> color_eyre::Result<()> {
    let temp_dir = TempDir::new()?;
    let config = build_config(&temp_dir).await?;
    let runtime = state_runtime(&config).await?;
    let thread_id = ThreadId::new();
    let path = write_rollout(
        &config,
        thread_id,
        "2025-02-01T10:00:00Z",
        "preview text",
        SessionSource::Cli,
        ThreadHistoryMode::Legacy,
    )?;
    upsert_thread(
        &runtime,
        thread_metadata(&config, thread_id, path, "saved-session"),
    )
    .await?;
    let mut embedded = AppServerSession::new(
        crate::backend_id::BackendId::new(),
        codex_app_server_client::AppServerClient::InProcess(
            start_test_embedded_app_server(config.clone()).await?,
        ),
        ThreadParamsMode::Embedded,
    );
    let listed = embedded
        .thread_read(thread_id, /*include_turns*/ false)
        .await?;
    embedded.shutdown().await?;

    for (mode, next_cursor) in [
        (ThreadParamsMode::Remote, None),
        (ThreadParamsMode::Embedded, None),
        (ThreadParamsMode::Cloud, Some("unique".into())),
        (ThreadParamsMode::Cloud, Some("duplicate".into())),
        (
            ThreadParamsMode::Remote,
            Some("2025-02-01T10:00:00Z".to_string()),
        ),
        (
            ThreadParamsMode::Remote,
            Some(format!("2025-02-01T10:00:00Z|{thread_id}")),
        ),
    ] {
        let unverified_pagination = next_cursor
            .as_ref()
            .is_some_and(|cursor| !cursor.contains('|'));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
        let url = format!("ws://{}", listener.local_addr()?);
        let listed_for_server = listed.clone();
        let mut unreadable = listed.clone();
        let unreadable_id = ThreadId::new();
        unreadable.id = unreadable_id.to_string();
        let paginated = next_cursor.is_some();
        let duplicate = next_cursor.as_deref() == Some("duplicate");
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut socket = tokio_tungstenite::accept_async(stream).await.unwrap();
            while let Some(Ok(Message::Text(text))) = socket.next().await {
                let JSONRPCMessage::Request(request) = serde_json::from_str(&text).unwrap() else {
                    continue;
                };
                let last_page = request.method == "thread/list"
                    && request
                        .params
                        .as_ref()
                        .is_some_and(|params| params["cursor"].is_string());
                let response = match request.method.as_str() {
                    "initialize" => {
                        json!({"id": request.id, "result": {"userAgent": "lookup-test", "buildCommit": "1111111111111111111111111111111111111111"}})
                    }
                    "thread/list" => {
                        assert_eq!(
                            request.params.as_ref().unwrap()["sortKey"],
                            json!(codex_app_server_protocol::ThreadSortKey::CreatedAt)
                        );
                        assert_eq!(
                            request.params.as_ref().unwrap()["useStateDbOnly"],
                            json!(true)
                        );
                        let data = if mode == ThreadParamsMode::Cloud && !last_page {
                            vec![listed_for_server.clone()]
                        } else if last_page && duplicate {
                            vec![unreadable.clone()]
                        } else if last_page {
                            Vec::new()
                        } else {
                            vec![unreadable.clone(), listed_for_server.clone()]
                        };
                        let cursor = if last_page { None } else { next_cursor.clone() };
                        json!({"id": request.id, "result": {"data": data, "nextCursor": cursor}})
                    }
                    "thread/read" if mode == ThreadParamsMode::Cloud => panic!("unattached read"),
                    "thread/read"
                        if request.params.as_ref().unwrap()["threadId"] == unreadable.id =>
                    {
                        json!({"id": request.id, "error": {
                            "code": -32603,
                            "message": format!("thread not loaded: {unreadable_id}")
                        }})
                    }
                    "thread/read" => {
                        json!({"id": request.id, "result": {"thread": listed_for_server}})
                    }
                    other => panic!("unexpected request: {other}"),
                };
                socket
                    .send(Message::Text(response.to_string().into()))
                    .await
                    .unwrap();
                if last_page
                    || (!paginated
                        && request.method == "thread/read"
                        && request.params.as_ref().unwrap()["threadId"] == listed_for_server.id)
                {
                    break;
                }
            }
        });
        let client = RemoteAppServerClient::connect(RemoteAppServerConnectArgs {
            required_human_approval: true,
            endpoint: RemoteAppServerEndpoint::WebSocket {
                websocket_url: url,
                auth_token: None,
            },
            client_name: "lookup-test".to_string(),
            client_version: "0.0.0".to_string(),
            experimental_api: true,
            mcp_server_openai_form_elicitation: false,
            opt_out_notification_methods: Vec::new(),
            channel_capacity: 8,
        })
        .await?;
        let mut remote = AppServerSession::new(
            crate::backend_id::BackendId::new(),
            codex_app_server_client::AppServerClient::Remote(client),
            mode,
        );
        assert_eq!(
            remote.request_view().server_build_commit(),
            Some("1111111111111111111111111111111111111111")
        );
        if mode == ThreadParamsMode::Cloud {
            let target = crate::lookup_startup_session_target(
                crate::resume_picker::SessionPickerAction::Resume,
                &mut remote,
                &config,
                "saved-session",
            )
            .await;
            if duplicate {
                assert!(matches!(
                    target
                        .unwrap_err()
                        .downcast_ref::<super::AmbiguousSessionName>(),
                    Some(super::AmbiguousSessionName::Multiple { .. })
                ));
            } else {
                assert_eq!(target?.unwrap().thread_id, thread_id);
            }
            server.await?;
            continue;
        }
        let found = lookup(
            &mut remote,
            config.codex_home.as_path(),
            "saved-session",
            &[SessionCollection::Active],
            &[resume_source_kinds(/*include_non_interactive*/ false)],
            /*model_providers*/ None,
            LabelVerification::ReadThread,
        )
        .await;
        if unverified_pagination {
            assert_eq!(
                found
                    .expect_err("timestamp-only cursors cannot prove uniqueness")
                    .to_string(),
                format!(
                    "Cannot verify a unique session label across server pages; matching session UUID: {thread_id}. Use it only if this is the session you want."
                )
            );
        } else {
            assert_eq!(found?, Some(listed.clone()));
        }
        server.await?;
    }
    Ok(())
}
