use std::path::PathBuf;
use std::sync::Arc;

use chrono::DateTime;
use chrono::Utc;
use codex_protocol::ThreadId;
use codex_protocol::protocol::SessionMeta;
use codex_protocol::protocol::SessionMetaLine;
use codex_protocol::protocol::SessionSource;
use codex_state::ThreadMetadataBuilder;
use codex_utils_absolute_path::test_support::PathExt;
use pretty_assertions::assert_eq;
use tempfile::TempDir;

use super::DeleteConfirmation;
use super::SessionArchiveAction;
use super::run_session_archive_action_with_app_server;
use crate::SavedTranscriptSelection;
use crate::app_server_session::AppServerSession;
use crate::app_server_session::ThreadParamsMode;
use crate::legacy_core::config::Config;
use crate::legacy_core::config::ConfigBuilder;
use crate::session_export_command::export_session;
use crate::session_queue_commands::run_session_queue_action_with_app_server;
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

async fn start_app_server(config: Config) -> color_eyre::Result<AppServerSession> {
    Ok(AppServerSession::new(
        crate::backend_id::BackendId::new(),
        codex_app_server_client::AppServerClient::InProcess(
            start_test_embedded_app_server(config).await?,
        ),
        ThreadParamsMode::Embedded,
    ))
}

fn write_rollout(
    config: &Config,
    thread_id: ThreadId,
    archived: bool,
    timestamp: &str,
    preview: &str,
    source: SessionSource,
) -> color_eyre::Result<PathBuf> {
    let subdir = if archived {
        "archived_sessions"
    } else {
        "sessions/2025/02/01"
    };
    let rollout_path = config
        .codex_home
        .join(subdir)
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

fn thread_metadata(
    config: &Config,
    thread_id: ThreadId,
    rollout_path: PathBuf,
    name: &str,
    archived: bool,
) -> codex_state::ThreadMetadata {
    let created_at = DateTime::parse_from_rfc3339("2025-02-01T10:00:00Z")
        .expect("timestamp should parse")
        .with_timezone(&Utc);
    let builder = ThreadMetadataBuilder::new(
        thread_id,
        rollout_path,
        created_at,
        serde_json::from_value(serde_json::json!("cli"))
            .expect("cli session source should deserialize"),
    )
    .with_cwd(config.codex_home.join("project").to_path_buf());
    let mut metadata = builder.build(config.model_provider_id.as_str());
    metadata.title = name.to_string();
    metadata.first_user_message = Some("preview text".to_string());
    metadata.preview = metadata.first_user_message.clone();
    metadata.archived_at = archived.then_some(created_at);
    metadata
}

#[tokio::test]
async fn archives_by_sqlite_name() -> color_eyre::Result<()> {
    let temp_dir = TempDir::new()?;
    let config = build_config(&temp_dir).await?;
    let runtime = state_runtime(&config).await?;
    let thread_id = ThreadId::new();
    let rollout_path = write_rollout(
        &config,
        thread_id,
        /*archived*/ false,
        "2025-02-01T10:00:00Z",
        "preview",
        SessionSource::Cli,
    )?;
    runtime
        .upsert_thread(&thread_metadata(
            &config,
            thread_id,
            rollout_path,
            "saved-session",
            /*archived*/ false,
        ))
        .await
        .map_err(std::io::Error::other)?;

    // A remote exec title cannot displace the named interactive session.
    let exec_id = ThreadId::new();
    let exec_path = write_rollout(
        &config,
        exec_id,
        /*archived*/ false,
        "2025-02-01T10:00:00Z",
        "[Image]",
        SessionSource::Exec,
    )?;
    let mut exec = thread_metadata(
        &config,
        exec_id,
        exec_path,
        "saved-session",
        /*archived*/ false,
    );
    exec.source = "exec".to_string();
    runtime
        .upsert_thread(&exec)
        .await
        .map_err(std::io::Error::other)?;
    let mut remote = AppServerSession::new(
        crate::backend_id::BackendId::new(),
        codex_app_server_client::AppServerClient::InProcess(
            start_test_embedded_app_server(config.clone()).await?,
        ),
        ThreadParamsMode::Remote,
    );
    let target = super::resolve_session_target(
        &mut remote,
        config.codex_home.as_path(),
        SessionArchiveAction::Archive,
        "saved-session",
    )
    .await?;
    assert_eq!(target.session_id, thread_id);
    remote.shutdown().await?;

    let mut app_server = start_app_server(config.clone()).await?;
    let message = run_session_archive_action_with_app_server(
        &mut app_server,
        config.codex_home.as_path(),
        SessionArchiveAction::Archive,
        "saved-session",
    )
    .await?;
    app_server.shutdown().await?;

    assert_eq!(
        (
            message,
            runtime
                .get_thread(thread_id)
                .await
                .map_err(std::io::Error::other)?
                .is_some_and(|metadata| metadata.archived_at.is_some()),
        ),
        (
            format!("Archived session saved-session ({thread_id})."),
            true,
        ),
    );
    Ok(())
}

#[tokio::test]
async fn unarchives_by_sqlite_name() -> color_eyre::Result<()> {
    let temp_dir = TempDir::new()?;
    let config = build_config(&temp_dir).await?;
    let runtime = state_runtime(&config).await?;
    let thread_id = ThreadId::new();
    let rollout_path = write_rollout(
        &config,
        thread_id,
        /*archived*/ true,
        "2025-02-01T10:00:00Z",
        "preview",
        SessionSource::Cli,
    )?;
    runtime
        .upsert_thread(&thread_metadata(
            &config,
            thread_id,
            rollout_path,
            "saved-session",
            /*archived*/ true,
        ))
        .await
        .map_err(std::io::Error::other)?;

    let mut app_server = start_app_server(config.clone()).await?;
    let message = run_session_archive_action_with_app_server(
        &mut app_server,
        config.codex_home.as_path(),
        SessionArchiveAction::Unarchive,
        "saved-session",
    )
    .await?;
    app_server.shutdown().await?;

    assert_eq!(
        (
            message,
            runtime
                .get_thread(thread_id)
                .await
                .map_err(std::io::Error::other)?
                .is_some_and(|metadata| metadata.archived_at.is_some()),
        ),
        (
            format!("Unarchived session saved-session ({thread_id})."),
            false,
        ),
    );
    Ok(())
}

#[tokio::test]
async fn session_commands_require_unique_explicit_exec_names() -> color_eyre::Result<()> {
    let temp_dir = TempDir::new()?;
    let config = build_config(&temp_dir).await?;
    let runtime = state_runtime(&config).await?;
    let named_id = ThreadId::new();
    let same_preview_id = ThreadId::new();
    for (id, preview) in [
        (named_id, "[Image]"),
        (same_preview_id, "saved-session"),
        (ThreadId::new(), "[Image]"),
    ] {
        let path = write_rollout(
            &config,
            id,
            /*archived*/ false,
            "2025-02-01T10:00:00Z",
            preview,
            SessionSource::Exec,
        )?;
        // After an image-only first message, a later prompt can supply the legacy title.
        let mut metadata =
            thread_metadata(&config, id, path, "saved-session", /*archived*/ false);
        metadata.source = "exec".to_string();
        metadata.first_user_message = Some(preview.to_string());
        metadata.preview = metadata.first_user_message.clone();
        runtime
            .upsert_thread(&metadata)
            .await
            .map_err(std::io::Error::other)?;
    }

    let mut app_server = start_app_server(config.clone()).await?;
    for id in [named_id, same_preview_id] {
        app_server
            .thread_set_name(id, "saved-session".to_string())
            .await?;
    }
    // Reconciliation can restore a later prompt over an explicit legacy title.
    runtime
        .update_thread_title(named_id, "later-prompt")
        .await
        .map_err(std::io::Error::other)?;
    let error = run_session_archive_action_with_app_server(
        &mut app_server,
        config.codex_home.as_path(),
        SessionArchiveAction::Archive,
        "saved-session",
    )
    .await
    .expect_err("a name equal to the preview must still count toward ambiguity");
    assert!(error.to_string().contains("Multiple sessions match"));

    app_server
        .thread_set_name(named_id, "other".to_string())
        .await?;
    for (action, verb) in [
        (SessionArchiveAction::Archive, "Archived"),
        (SessionArchiveAction::Unarchive, "Unarchived"),
        (
            SessionArchiveAction::Delete(DeleteConfirmation::Skip),
            "Deleted",
        ),
    ] {
        let message = run_session_archive_action_with_app_server(
            &mut app_server,
            config.codex_home.as_path(),
            action,
            "saved-session",
        )
        .await?;
        assert_eq!(
            message,
            format!("{verb} session saved-session ({same_preview_id}).")
        );
    }
    app_server.shutdown().await?;
    Ok(())
}

#[tokio::test]
async fn export_reads_active_and_archived_sessions_by_uuid_and_label() -> color_eyre::Result<()> {
    let temp_dir = TempDir::new()?;
    let config = build_config(&temp_dir).await?;
    let runtime = state_runtime(&config).await?;
    let mut server = start_app_server(config.clone()).await?;
    for (label, archived) in [("current ledger", false), ("past ledger", true)] {
        let id = ThreadId::new();
        let path = write_rollout(
            &config,
            id,
            archived,
            "2025-02-01T10:00:00Z",
            label,
            SessionSource::Cli,
        )?;
        runtime
            .upsert_thread(&thread_metadata(&config, id, path.clone(), label, archived))
            .await
            .map_err(std::io::Error::other)?;
        let original = std::fs::read(&path)?;
        for target in [id.to_string(), label.to_string()] {
            let text = export_session(
                &mut server,
                config.codex_home.as_path(),
                &target,
                SavedTranscriptSelection::All,
            )
            .await?;
            assert_eq!(
                text,
                format!("# Codex conversation\n\n## User\n\n{label}\n")
            );
        }
        assert_eq!(std::fs::read(&path)?, original);
        let record = runtime
            .get_thread(id)
            .await
            .map_err(std::io::Error::other)?
            .expect("saved metadata");
        assert_eq!(record.archived_at.is_some(), archived);
    }
    let missing = export_session(
        &mut server,
        config.codex_home.as_path(),
        "unlisted ledger",
        SavedTranscriptSelection::All,
    )
    .await
    .unwrap_err();
    assert!(
        missing
            .to_string()
            .contains("No active or archived session found")
    );
    server.shutdown().await?;
    Ok(())
}

#[tokio::test]
async fn export_rejects_changed_history_and_uses_server_display_settings() -> color_eyre::Result<()>
{
    use codex_app_server_client::AppServerClient;
    use codex_app_server_client::CloudClient;
    use codex_app_server_client::CloudOperation;
    use codex_app_server_protocol::ClientRequest;
    use codex_app_server_protocol::TurnItemsView;
    use serde_json::json;

    let (client, mut requests, _events) = CloudClient::channel(1);
    let mut server = AppServerSession::new(
        crate::backend_id::BackendId::new(),
        AppServerClient::Cloud(client),
        ThreadParamsMode::Remote,
    );
    let id = ThreadId::new();
    let cwd = r"C:\Users\reader";
    let replies = tokio::spawn(async move {
        for (show_raw, changed) in [(false, false), (true, false), (false, true)] {
            let mut boundaries = 0;
            let mut read_settings = false;
            while boundaries < 2 || (!changed && !read_settings) {
                let request = requests.recv().await.expect("request");
                let CloudOperation::Request(rpc) = request.operation else {
                    panic!("expected a read request");
                };
                let result = match *rpc {
                    ClientRequest::ThreadReadMetadata { params, .. } => {
                        assert_eq!(params.thread_id, id.to_string());
                        assert!(params.expected_label.is_none());
                        json!({"thread":{"id":id,"sessionId":id,"preview":"","ephemeral":false,
                            "modelProvider":"fixture","createdAt":1,"updatedAt":2,"status":{"type":"idle"},
                            "cwd":cwd,"cliVersion":"test","source":"cli","historyMode":"paginated","turns":[]}})
                    }
                    ClientRequest::ConfigRead { params, .. } => {
                        assert!(!changed && !read_settings);
                        read_settings = true;
                        assert_eq!(params.cwd.as_deref(), Some(cwd));
                        assert!(!params.include_layers);
                        if show_raw {
                            json!({"config":{"show_raw_agent_reasoning":true}})
                        } else {
                            json!({"config":{}})
                        }
                    }
                    ClientRequest::ThreadTurnsList { params, .. } => match params.items_view {
                        Some(TurnItemsView::NotLoaded) => {
                            boundaries += 1;
                            json!({"data":[{"id":"newer"}],"nextCursor":"prior","backwardsCursor":"last",
                                "itemsRevision":if changed && boundaries == 2 {"after"} else {"before"}})
                        }
                        Some(TurnItemsView::Full) if params.cursor.is_none() => {
                            assert!(params.defer_images && params.omit_audio_data);
                            json!({
                                "data":[{"id":"newer","status":"completed","items":[
                                    {"type":"userMessage","id":"mixed","content":[{"type":"audio"},
                                    {"type":"text","text":"Review the media."},
                                    {"type":"image","imageRef":{"turnId":"newer","itemId":"mixed","index":2}}]},
                                    {"type":"reasoning",
                                    "id":"r","summary":[],"content":["detailed reasoning"]},
                                    {"type":"agentMessage","id":"a","text":"**Finished**"}]}],
                                "nextCursor":"prior"
                            })
                        }
                        Some(TurnItemsView::Full) if params.cursor.as_deref() == Some("prior") => {
                            json!({
                                "data":[{"id":"older","status":"failed","error":{"message":"Recorded failure"},"items":[]}],
                                "nextCursor":null
                            })
                        }
                        _ => panic!("unexpected history page"),
                    },
                    _ => panic!("unexpected request in saved conversation export"),
                };
                request.response.send(Ok(Ok(result))).unwrap();
            }
        }
    });
    let temp = TempDir::new()?;
    for show_raw in [false, true] {
        let markdown = export_session(
            &mut server,
            temp.path(),
            &id.to_string(),
            SavedTranscriptSelection::All,
        )
        .await?;
        assert!(markdown.contains("Recorded failure"));
        assert!(markdown.contains("[Audio #1]\nReview the media.\n[Image #1]"));
        assert!(markdown.ends_with("## Assistant\n\n**Finished**\n"));
        assert_eq!(markdown.contains("detailed reasoning"), show_raw);
    }
    let error = export_session(
        &mut server,
        temp.path(),
        &id.to_string(),
        SavedTranscriptSelection::All,
    )
    .await
    .unwrap_err();
    assert!(error.to_string().contains("changed during export"));
    replies.await?;
    Ok(())
}

#[tokio::test]
async fn recent_export_limits_turn_reads_only_with_review_context_proof() -> color_eyre::Result<()>
{
    use codex_app_server_client::AppServerClient;
    use codex_app_server_client::CloudClient;
    use codex_app_server_client::CloudOperation;
    use codex_app_server_protocol::ClientRequest;
    use codex_app_server_protocol::SortDirection;
    use codex_app_server_protocol::TurnItemsView;
    use serde_json::json;
    use std::num::NonZeroUsize;

    let (client, mut requests, _events) = CloudClient::channel(1);
    let mut server = AppServerSession::new(
        crate::backend_id::BackendId::new(),
        AppServerClient::Cloud(client),
        ThreadParamsMode::Remote,
    );
    let id = ThreadId::new();
    let temp = TempDir::new()?;
    let cwd = temp.path().to_path_buf();
    let cases = [
        (Some(false), 1, false),
        (Some(false), 4, false),
        (Some(true), 1, false),
        (None, 1, false),
        (Some(false), 1, true),
    ];
    let mock = tokio::spawn(async move {
        for (proof, requested, change_revision) in cases {
            let mut boundaries = 0;
            let mut body_reads = 0;
            while boundaries < 2 {
                let request = requests.recv().await.expect("export request");
                let CloudOperation::Request(rpc) = request.operation else {
                    panic!("expected a read request");
                };
                let response = match *rpc {
                    ClientRequest::ThreadReadMetadata { params, .. } => {
                        assert_eq!(params.thread_id, id.to_string());
                        assert!(params.expected_label.is_none());
                        json!({"thread":{"id":id,"sessionId":id,"preview":"","ephemeral":false,
                            "modelProvider":"fixture","createdAt":1,"updatedAt":2,"status":{"type":"idle"},
                            "cwd":cwd,"cliVersion":"test","source":"cli","historyMode":"paginated","turns":[]}})
                    }
                    ClientRequest::ThreadTurnsList { params, .. } => {
                        assert_eq!(params.sort_direction, Some(SortDirection::Desc));
                        assert_eq!(params.limit, Some(1));
                        match params.items_view {
                            Some(TurnItemsView::NotLoaded) => {
                                boundaries += 1;
                                let mut page = json!({"data":[{"id":"newer"}],"nextCursor":"prior",
                                    "backwardsCursor":"last","itemsRevision":
                                    if change_revision && boundaries == 2 {"after"} else {"before"}});
                                if let Some(proof) = proof {
                                    page["hasReviewHistory"] = json!(proof);
                                }
                                page
                            }
                            Some(TurnItemsView::Full) => {
                                assert!(params.defer_images && params.omit_audio_data);
                                assert_eq!(
                                    params.cursor.as_deref(),
                                    (body_reads != 0).then_some("prior")
                                );
                                let newer = body_reads == 0;
                                body_reads += 1;
                                let turn = if newer {
                                    json!({"id":"newer","status":"completed","items":[
                                        {"type":"userMessage","id":"prompt","content":[{"type":"text","text":"New prompt"}]},
                                        {"type":"agentMessage","id":"reply","text":"New answer"}]})
                                } else if proof == Some(false) {
                                    json!({"id":"older","status":"failed","error":{"message":"Earlier outcome"},"items":[]})
                                } else {
                                    json!({"id":"older","status":"completed","items":[
                                        {"type":"reasoning","id":"r","summary":[],"content":["Outside the selected turn"]},
                                        {"type":"enteredReviewMode","id":"review","review":"Earlier review"}]})
                                };
                                json!({"data":[turn],"nextCursor":newer.then_some("prior")})
                            }
                            _ => panic!("unexpected item view"),
                        }
                    }
                    _ => panic!("unexpected export request"),
                };
                request.response.send(Ok(Ok(response))).unwrap();
            }
            assert_eq!(
                body_reads,
                if proof == Some(false) && requested == 1 {
                    1
                } else {
                    2
                }
            );
        }
    });
    for (proof, limit, change_revision) in cases {
        let markdown = export_session(
            &mut server,
            temp.path(),
            &id.to_string(),
            SavedTranscriptSelection::Last(NonZeroUsize::new(limit).expect("positive limit")),
        )
        .await;
        if change_revision {
            assert!(
                markdown
                    .unwrap_err()
                    .to_string()
                    .contains("changed during export")
            );
        } else {
            let markdown = markdown?;
            assert!(markdown.ends_with("## Assistant\n\nNew answer\n"));
            assert_eq!(markdown.contains("New prompt"), proof == Some(false));
            assert_eq!(markdown.contains("Earlier outcome"), limit > 1);
            assert!(!markdown.contains("Earlier review"));
        }
    }
    mock.await?;
    Ok(())
}

#[tokio::test]
async fn export_one_turn_scans_headers_and_reads_only_the_selected_body() -> color_eyre::Result<()>
{
    use codex_app_server_client::AppServerClient;
    use codex_app_server_client::CloudClient;
    use codex_app_server_client::CloudOperation;
    use codex_app_server_protocol::ClientRequest;
    use codex_app_server_protocol::SortDirection;
    use codex_app_server_protocol::TurnItemsView;
    use serde_json::json;

    let (client, mut requests, _events) = CloudClient::channel(1);
    let mut server = AppServerSession::new(
        crate::backend_id::BackendId::new(),
        AppServerClient::Cloud(client),
        ThreadParamsMode::Remote,
    );
    let id = ThreadId::new();
    let temp = TempDir::new()?;
    let cwd = temp.path().to_path_buf();
    let mock = tokio::spawn(async move {
        let mut items = 0;
        let mut full_reads = 0;
        let mut exports = 0;
        let mut short_prefixes = 0;
        while let Some(request) = requests.recv().await {
            let CloudOperation::Request(rpc) = request.operation else {
                panic!("expected read");
            };
            let response = match *rpc {
                ClientRequest::ThreadReadMetadata { params, .. } => {
                    exports += 1;
                    assert_eq!(params.thread_id, id.to_string());
                    assert!(params.expected_label.is_none());
                    json!({"thread":{"id":id,"sessionId":id,"preview":"","ephemeral":false,
                        "modelProvider":"fixture","createdAt":1,"updatedAt":2,"status":{"type":"idle"},
                        "cwd":cwd,"cliVersion":"test","source":"cli","historyMode":"paginated","turns":[]}})
                }
                ClientRequest::ConfigRead { .. } => json!({"config":{}}),
                ClientRequest::ThreadTurnsList { params, .. } => {
                    assert_eq!(params.sort_direction, Some(SortDirection::Desc));
                    let mut names =
                        vec!["newest", "second", "third", "chosen", "oldest", "repeated"];
                    names.extend(std::iter::repeat_n("padding", 80));
                    names.push("repeated");
                    let start = params
                        .cursor
                        .as_deref()
                        .unwrap_or("0")
                        .parse::<usize>()
                        .unwrap();
                    let count = usize::try_from(params.limit.unwrap()).unwrap();
                    if params.items_view == Some(TurnItemsView::Full) {
                        assert_eq!((exports, start, count), (2, 3, 1));
                        full_reads += 1;
                        let reply = json!({"data":[{"id":"chosen","status":"completed","items":[
                            {"type":"agentMessage","id":"reply","text":"Compatibility answer."}]}]});
                        request.response.send(Ok(Ok(reply))).unwrap();
                        continue;
                    }
                    let delivered = if start == 1 && count == 2 {
                        short_prefixes += 1;
                        1
                    } else {
                        count
                    };
                    let end = names.len().min(start + delivered);
                    assert_eq!(params.items_view, Some(TurnItemsView::NotLoaded));
                    let data: Vec<_> = names[start..end].iter().map(|turn|
                        json!({"id":turn,"status":"completed","items":[],"itemsView":"notLoaded"})
                    ).collect();
                    json!({"data":data,"itemsRevision":"stable","hasReviewHistory":false,
                        "nextCursor":(end < names.len()).then(||end.to_string())})
                }
                ClientRequest::ThreadItemsList { params, .. } => {
                    assert_eq!(params.sort_direction, Some(SortDirection::Asc));
                    assert_eq!(params.turn_id.as_deref(), Some("chosen"));
                    assert_eq!(params.limit, Some(1));
                    assert!(params.defer_images && params.omit_audio_data);
                    let missing_method = exports == 2 || (exports == 4 && params.cursor.is_some());
                    if missing_method || exports == 3 {
                        let rpc_error = codex_app_server_protocol::JSONRPCErrorError {
                            code: if missing_method { -32601 } else { -32000 },
                            message: if missing_method {
                                "Method not found"
                            } else {
                                "Access denied"
                            }
                            .into(),
                            data: None,
                        };
                        request.response.send(Ok(Err(rpc_error))).unwrap();
                        continue;
                    }
                    let (item, next) = if params.cursor.is_none() {
                        (
                            json!({"type":"agentMessage","id":"reply","text":"Selected answer."}),
                            Some("continue"),
                        )
                    } else {
                        assert_eq!(
                            params.cursor,
                            Some(codex_app_server_protocol::ThreadItemsListCursor::Opaque(
                                "continue".into()
                            ))
                        );
                        (
                            json!({"type":"agentMessage","id":"another","text":"Last page."}),
                            None,
                        )
                    };
                    items += 1;
                    json!({"data":[{"turnId":"chosen","item":item}],"nextCursor":next})
                }
                _ => panic!("unexpected export request"),
            };
            request.response.send(Ok(Ok(response))).unwrap();
        }
        assert_eq!(items, 3);
        assert_eq!(full_reads, 1);
        assert_eq!(short_prefixes, 4);
    });
    for (attempt, turn) in [
        "chosen", "chosen", "chosen", "chosen", "missing", "repeated",
    ]
    .into_iter()
    .enumerate()
    {
        let result = export_session(
            &mut server,
            temp.path(),
            &id.to_string(),
            SavedTranscriptSelection::Turn(turn),
        )
        .await;
        match attempt {
            0 => assert_eq!(
                result?,
                "# Codex conversation\n\n## Assistant\n\nSelected answer.\n\n## Assistant\n\nLast page.\n"
            ),
            1 => assert!(result?.ends_with("Compatibility answer.\n")),
            2 => assert!(format!("{:#}", result.unwrap_err()).contains("Access denied")),
            3 => assert!(format!("{:#}", result.unwrap_err()).contains("Method not found")),
            4 => assert!(result.unwrap_err().to_string().contains("No saved turn")),
            _ => assert!(result.unwrap_err().to_string().contains("ambiguous")),
        }
    }
    drop(server);
    mock.await?;
    Ok(())
}

#[tokio::test]
async fn delete_refuses_same_label_in_active_and_archived_sessions() -> color_eyre::Result<()> {
    let temp_dir = TempDir::new()?;
    let config = build_config(&temp_dir).await?;
    let runtime = state_runtime(&config).await?;
    let mut paths = Vec::new();
    let mut thread_ids = Vec::new();
    for archived in [false, true] {
        let thread_id = ThreadId::new();
        thread_ids.push(thread_id);
        let path = write_rollout(
            &config,
            thread_id,
            archived,
            "2025-02-01T10:00:00Z",
            "preview text",
            SessionSource::Cli,
        )?;
        runtime
            .upsert_thread(&thread_metadata(
                &config,
                thread_id,
                path.clone(),
                "preview text",
                archived,
            ))
            .await
            .map_err(std::io::Error::other)?;
        paths.push(path);
    }

    let mut app_server = start_app_server(config.clone()).await?;
    let error = export_session(
        &mut app_server,
        config.codex_home.as_path(),
        "preview text",
        SavedTranscriptSelection::All,
    )
    .await
    .expect_err("a label shared by active and archived sessions is ambiguous");
    assert!(error.to_string().contains("Multiple sessions match"));
    let error = run_session_archive_action_with_app_server(
        &mut app_server,
        config.codex_home.as_path(),
        SessionArchiveAction::Delete(DeleteConfirmation::Skip),
        "preview text",
    )
    .await
    .expect_err("duplicate previews must not pick a deletion target");
    app_server.shutdown().await?;
    assert_eq!(
        (error.to_string(), paths.iter().all(|path| path.exists())),
        (
            format!(
                "Multiple sessions match 'preview text' (including {} and {}); use a session UUID to disambiguate.",
                thread_ids[0], thread_ids[1]
            ),
            true,
        ),
    );
    Ok(())
}

#[tokio::test]
async fn refuses_action_with_stale_sqlite_collection() -> color_eyre::Result<()> {
    let temp_dir = TempDir::new()?;
    let config = build_config(&temp_dir).await?;
    let runtime = state_runtime(&config).await?;
    let cases = [
        (false, SessionArchiveAction::Archive, "active"),
        (true, SessionArchiveAction::Unarchive, "archived"),
    ];
    let mut paths = Vec::new();
    for (listed_archived, _, _) in cases {
        let stale_id = ThreadId::new();
        let stale_rollout_path = write_rollout(
            &config,
            stale_id,
            /*archived*/ !listed_archived,
            "2025-02-01T10:00:00Z",
            "stale preview",
            SessionSource::Cli,
        )?;
        runtime
            .upsert_thread(&thread_metadata(
                &config,
                stale_id,
                stale_rollout_path.clone(),
                &format!("stale-{listed_archived}"),
                listed_archived,
            ))
            .await
            .map_err(std::io::Error::other)?;
        paths.push((stale_id, stale_rollout_path));
    }

    let mut app_server = start_app_server(config.clone()).await?;
    for (listed_archived, action, scope) in cases {
        let name = format!("stale-{listed_archived}");
        let error = run_session_archive_action_with_app_server(
            &mut app_server,
            config.codex_home.as_path(),
            action,
            &name,
        )
        .await
        .expect_err("a stale row must not select a rollout in the wrong collection");
        assert_eq!(
            error.to_string(),
            format!("No {scope} session found matching '{name}'.")
        );
    }
    app_server.shutdown().await?;
    for (id, path) in paths {
        assert!(path.exists());
        assert!(
            runtime
                .get_thread(id)
                .await
                .map_err(std::io::Error::other)?
                .is_some()
        );
    }
    Ok(())
}

#[tokio::test]
async fn trusts_sqlite_name_over_legacy_index_for_delete() -> color_eyre::Result<()> {
    let temp_dir = TempDir::new()?;
    let config = build_config(&temp_dir).await?;
    let runtime = state_runtime(&config).await?;
    let thread_id = ThreadId::new();
    let rollout_path = write_rollout(
        &config,
        thread_id,
        /*archived*/ false,
        "2025-02-01T10:00:00Z",
        "preview",
        SessionSource::Cli,
    )?;
    runtime
        .upsert_thread(&thread_metadata(
            &config,
            thread_id,
            rollout_path.clone(),
            "new-session",
            /*archived*/ false,
        ))
        .await
        .map_err(std::io::Error::other)?;
    codex_rollout::append_thread_name(config.codex_home.as_path(), thread_id, "old-session")
        .await?;

    let mut app_server = start_app_server(config.clone()).await?;
    let error = run_session_queue_action_with_app_server(
        &mut app_server,
        config.codex_home.as_path(),
        "old-session",
        Some("do the thing"),
        &[],
        Some("stable-client-message-id"),
    )
    .await
    .expect_err("stale legacy names must not select renamed threads");
    assert_eq!(
        error.to_string(),
        "No active session found matching 'old-session'."
    );
    let message = run_session_archive_action_with_app_server(
        &mut app_server,
        config.codex_home.as_path(),
        SessionArchiveAction::Delete(DeleteConfirmation::Skip),
        "new-session",
    )
    .await?;
    app_server.shutdown().await?;

    assert_eq!(
        (
            message,
            rollout_path.exists(),
            runtime
                .get_thread(thread_id)
                .await
                .map_err(std::io::Error::other)?,
        ),
        (
            format!("Deleted session new-session ({thread_id})."),
            false,
            None,
        ),
    );
    Ok(())
}

#[tokio::test]
async fn queues_non_interactive_and_custom_sessions_by_server_label() -> color_eyre::Result<()> {
    let temp_dir = TempDir::new()?;
    let config = build_config(&temp_dir).await?;
    let runtime = state_runtime(&config).await?;
    let thread_id = ThreadId::new();
    let rollout_path = write_rollout(
        &config,
        thread_id,
        /*archived*/ false,
        "2025-02-01T10:00:00Z",
        "preview",
        SessionSource::Exec,
    )?;
    let mut metadata = thread_metadata(
        &config,
        thread_id,
        rollout_path,
        "saved-session",
        /*archived*/ false,
    );
    metadata.source = "exec".to_string();
    runtime
        .upsert_thread(&metadata)
        .await
        .map_err(std::io::Error::other)?;

    let mut app_server = start_app_server(config.clone()).await?;
    let (resolved_thread_id, response) = run_session_queue_action_with_app_server(
        &mut app_server,
        config.codex_home.as_path(),
        "saved-session",
        Some("do the thing"),
        &[],
        Some("stable-client-message-id"),
    )
    .await?;
    let queued = runtime
        .thread_queue()
        .list_page(thread_id, /*offset*/ 0, /*limit*/ 10)
        .await
        .map_err(|error| color_eyre::eyre::eyre!("{error}"))?;
    assert_eq!(resolved_thread_id, thread_id);
    assert_eq!(queued.len(), 1);
    assert_eq!(queued[0].id, response.queued_submission.id);
    assert_eq!(
        response.queued_submission.client_user_message_id,
        "stable-client-message-id"
    );

    let attachment = temp_dir.path().join("notes with spaces.docx");
    let bytes = b"\0\xff\n".repeat(20_000);
    let bytes = &bytes[..bytes.len() - 1];
    std::fs::write(&attachment, bytes)?;
    let binary = temp_dir.path().join("dataset");
    std::fs::write(&binary, [0, 1, 255])?;
    let files = [attachment, binary];
    let queue_file = async |server: &mut AppServerSession| {
        run_session_queue_action_with_app_server(
            server,
            config.codex_home.as_path(),
            "saved-session",
            Some("Read these files"),
            &files,
            Some("queue-file"),
        )
        .await
    };
    let (_, first) = queue_file(&mut app_server).await?;
    let (_, retry) = queue_file(&mut app_server).await?;
    assert_eq!(first.queued_submission, retry.queued_submission);
    let [
        codex_app_server_protocol::UserInput::Text { text: message, .. },
        attachments @ ..,
    ] = first.queued_submission.input.as_slice()
    else {
        panic!("expected the prompt before its attachment paths")
    };
    assert_eq!(message, "Read these files");
    assert_eq!(attachments.len(), files.len());
    for (part, file) in attachments.iter().zip(files) {
        let codex_app_server_protocol::UserInput::Text { text, .. } = part else {
            panic!("expected an attachment path");
        };
        let stored: PathBuf =
            serde_json::from_str(text.strip_prefix("Attached file ").expect("file reference"))?;
        assert!(stored.starts_with(config.codex_home.join("attachments")));
        assert_eq!(stored.file_name(), file.file_name());
        assert_eq!(std::fs::read(stored)?, std::fs::read(file)?);
    }

    let custom_thread_id = ThreadId::new();
    let custom_source = SessionSource::Custom("atlas".to_string());
    let custom_rollout_path = write_rollout(
        &config,
        custom_thread_id,
        /*archived*/ false,
        "2025-02-01T10:00:00Z",
        "preview",
        custom_source.clone(),
    )?;
    let mut custom_metadata = thread_metadata(
        &config,
        custom_thread_id,
        custom_rollout_path,
        "atlas-session",
        /*archived*/ false,
    );
    custom_metadata.source = serde_json::to_string(&custom_source)?;
    custom_metadata.recency_at += chrono::Duration::hours(/*hours*/ 1);
    custom_metadata.updated_at += chrono::Duration::hours(/*hours*/ 1);
    runtime
        .upsert_thread(&custom_metadata)
        .await
        .map_err(std::io::Error::other)?;
    let (resolved_custom_thread_id, _) = run_session_queue_action_with_app_server(
        &mut app_server,
        config.codex_home.as_path(),
        "atlas-session",
        Some("do the thing"),
        &[],
        Some("custom-client-message-id"),
    )
    .await?;
    assert_eq!(resolved_custom_thread_id, custom_thread_id);
    runtime
        .update_thread_title(custom_thread_id, "saved-session")
        .await
        .map_err(std::io::Error::other)?;

    let duplicate_error = run_session_queue_action_with_app_server(
        &mut app_server,
        config.codex_home.as_path(),
        "saved-session",
        Some("do the thing"),
        &[],
        Some("duplicate-client-message-id"),
    )
    .await
    .expect_err("different sources with the same label need a thread ID");
    app_server.shutdown().await?;
    let message = duplicate_error.to_string();
    assert!(
        [(thread_id, custom_thread_id), (custom_thread_id, thread_id)]
            .iter()
            .any(|(first, second)| message == format!(
                "Multiple sessions match 'saved-session' (including {first} and {second}); use a session UUID to disambiguate."
            )),
        "{message}"
    );
    Ok(())
}
