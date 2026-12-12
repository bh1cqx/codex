#![cfg(test)]

use super::*;
use crate::app::test_support::enable_side_retention;
use crate::app::test_support::side_frame;
use crate::app::tests::make_test_app_with_channels;
use crate::app::tests::test_thread_session;
use crate::slash_command::SlashCommand;
use crate::test_support::boxed_future;
use codex_app_server_client::AppServerClient;
use codex_utils_path_uri::LegacyAppPathString;
use pretty_assertions::assert_eq;
use ratatui::layout::Size;
use tokio::sync::mpsc::UnboundedReceiver;

async fn invoke(
    app: &mut App,
    tui: &mut tui::Tui,
    server: &mut AppServerSession,
    events: &mut UnboundedReceiver<AppEvent>,
) -> Result<Uuid> {
    app.chat_widget.dispatch_command(SlashCommand::Diff);
    loop {
        let event = events.recv().await.unwrap();
        match event {
            AppEvent::OpenDiff { .. } => {
                boxed_future!(app.handle_event(tui, server, event)).await?;
            }
            AppEvent::SidebarDiffLoaded { request, .. } => return Ok(request),
            AppEvent::DiffResult { .. } => panic!("expected sidebar"),
            _ => {}
        }
    }
}

#[tokio::test]
async fn slash_diff_opens_one_reader_and_only_the_latest_result_updates_it() -> Result<()> {
    let (mut app, mut events, _ops) = make_test_app_with_channels().await;
    let (client, _commands, _events) =
        codex_app_server_client::CloudClient::channel(/*capacity*/ 1);
    let mut server = AppServerSession::new(
        BackendId::new(),
        AppServerClient::Cloud(client),
        crate::ThreadParamsMode::Cloud,
    );
    let thread = ThreadId::new();
    let local_session = test_thread_session(thread, app.config.cwd.to_path_buf());
    let mut remote_session = local_session.clone();
    let foreign_path = if cfg!(windows) { "/repo" } else { r"D:\repo" };
    remote_session.cwd = PathUri::try_from(LegacyAppPathString::from_string(foreign_path))?;
    app.configure_test_session(remote_session);
    enable_side_retention(&mut app)?;
    app.local_settings.tui.animations = false;
    let mut tui = crate::tui::test_support::make_test_tui()?;
    tui.set_owned_screen(/*owned*/ true)?;
    let wide = Size::new(/*width*/ 110, /*height*/ 12);
    let narrow = Size::new(/*width*/ 42, /*height*/ 12);
    let complete = |request, patch: &str| AppEvent::SidebarDiffLoaded {
        request,
        result: Ok(patch.to_owned()),
    };
    let patch = "diff --git a/fees.rs b/fees.rs\n\x1b[36m@@ -1 +1 @@\x1b[m\n\x1b[31m-const FEE: u32 = 5;\x1b[m\n\x1b[32m+const FEE: u32 = 7;\x1b[m\n";
    let first = invoke(&mut app, &mut tui, &mut server, &mut events).await?;
    assert_eq!(app.panel_focus(), Some(PaneFocus::Sidebar));
    assert!(side_frame(&mut app, &mut tui, wide)?.contains("Opening…"));
    let latest = invoke(&mut app, &mut tui, &mut server, &mut events).await?;
    boxed_future!(app.handle_event(&mut tui, &mut server, complete(latest, patch))).await?;
    boxed_future!(app.handle_event(&mut tui, &mut server, complete(first, "old patch"))).await?;
    let small = side_frame(&mut app, &mut tui, narrow)?;
    let buf = tui.terminal.previous_buffer();
    for (label, fg) in [
        ("-const", ratatui::style::Color::Red),
        ("+const", ratatui::style::Color::Green),
    ] {
        let (row, col) = small
            .lines()
            .enumerate()
            .find_map(|(y, l)| l.find(label).map(|x| (y, x)))
            .unwrap();
        assert_eq!(buf[(col as u16, row as u16)].fg, fg);
    }
    let refresh = invoke(&mut app, &mut tui, &mut server, &mut events).await?;
    let refreshing = side_frame(&mut app, &mut tui, narrow)?;
    assert!(refreshing.contains("Refreshing…"));
    assert!(refreshing.contains("+const FEE: u32 = 7;"));
    app.focus_workspace_composer(&mut tui);
    let updated =
        crate::get_git_diff::format_diff(patch, patch.replace("= 7", "= 8").replace("= 5", "= 7"));
    boxed_future!(app.handle_event(&mut tui, &mut server, complete(refresh, &updated))).await?;
    assert_eq!(app.panel_focus(), Some(PaneFocus::Main));
    let split = side_frame(&mut app, &mut tui, Size { height: 14, ..wide })?;
    assert!(!split.contains("Refreshing…"));
    let sidebar_text = |frame: &str| {
        frame
            .lines()
            .filter_map(|l| l.split_once('│').map(|(_, rhs)| rhs))
            .collect::<Vec<_>>()
            .join("\n")
    };
    let sidebar = sidebar_text(&split);
    let clean = invoke(&mut app, &mut tui, &mut server, &mut events).await?;
    boxed_future!(app.handle_event(&mut tui, &mut server, complete(clean, ""))).await?;
    assert!(side_frame(&mut app, &mut tui, wide)?.contains("No changes detected."));
    let pending = invoke(&mut app, &mut tui, &mut server, &mut events).await?;
    app.focus_workspace_composer(&mut tui);
    let refreshing_clean = side_frame(&mut app, &mut tui, wide)?;
    assert!(refreshing_clean.contains("No changes detected."));
    assert!(refreshing_clean.contains("Refreshing…"));
    let refreshing_clean = sidebar_text(&refreshing_clean);
    insta::assert_snapshot!(
        "slash_diff_sidebar",
        format!(
            "Focused at 42 columns\n{small}\n\nRefreshing at 42 columns\n{refreshing}\n\nRefreshed beside chat\n{sidebar}\n\nRefreshing a clean tree beside chat\n{refreshing_clean}"
        )
    );
    let tab = SidebarTab::Document(app.sidebar().unwrap().diff_tab().unwrap());
    app.activate_sidebar_tab(&mut tui, &mut server, tab).await?;
    boxed_future!(app.handle_tui_event(
        &mut tui,
        &mut server,
        TuiEvent::Key(KeyCode::Char('q').into())
    ))
    .await?;
    boxed_future!(app.handle_event(&mut tui, &mut server, complete(pending, patch))).await?;
    assert_eq!(app.panel_focus(), None);
    assert!(
        app.sidebar()
            .unwrap()
            .recent_tab(/*excluding*/ None)
            .is_none()
    );

    let pending = invoke(&mut app, &mut tui, &mut server, &mut events).await?;
    app.configure_test_session(local_session);
    boxed_future!(app.handle_event(&mut tui, &mut server, complete(pending, patch))).await?;
    assert_eq!(app.panel_focus(), None);
    assert!(
        app.sidebar()
            .unwrap()
            .recent_tab(/*excluding*/ None)
            .is_none()
    );
    Ok(())
}

#[tokio::test]
async fn large_diff_keeps_its_last_hunk_visible_across_resize_and_refresh() -> Result<()> {
    let (mut app, mut events, _ops) = make_test_app_with_channels().await;
    let (client, _commands, _events) =
        codex_app_server_client::CloudClient::channel(/*capacity*/ 1);
    let mut server = AppServerSession::new(
        BackendId::new(),
        AppServerClient::Cloud(client),
        crate::ThreadParamsMode::Cloud,
    );
    enable_side_retention(&mut app)?;
    app.local_settings.tui.animations = false;
    let mut tui = crate::tui::test_support::make_test_tui()?;
    tui.set_owned_screen(/*owned*/ true)?;
    let wide = Size::new(/*width*/ 120, /*height*/ 12);
    let narrow = Size::new(/*width*/ 34, /*height*/ 12);
    let mut text = "+a line of generated output\n".repeat(66_000);
    for tail in ["+last hunk", "+refreshed hunk"] {
        text.push_str(tail);
        text.push('\n');
        let request = invoke(&mut app, &mut tui, &mut server, &mut events).await?;
        if tail == "+refreshed hunk" {
            let pending = side_frame(&mut app, &mut tui, narrow)?;
            assert!(pending.contains("Refreshing…"));
            assert!(pending.contains("+last hunk"));
        }
        let loaded = AppEvent::SidebarDiffLoaded {
            request,
            result: Ok(text.clone()),
        };
        boxed_future!(app.handle_event(&mut tui, &mut server, loaded)).await?;
        if tail == "+last hunk" {
            assert!(side_frame(&mut app, &mut tui, wide)?.contains("generated output"));
            boxed_future!(app.handle_tui_event(
                &mut tui,
                &mut server,
                TuiEvent::Key(KeyCode::End.into())
            ))
            .await?;
        }
        assert!(side_frame(&mut app, &mut tui, wide)?.contains(tail));
        assert!(side_frame(&mut app, &mut tui, narrow)?.contains(tail));
    }
    Ok(())
}

struct LocalGitRunner;

impl crate::workspace_command::WorkspaceCommandExecutor for LocalGitRunner {
    fn run(
        &self,
        command: crate::workspace_command::WorkspaceCommand,
    ) -> std::pin::Pin<
        Box<
            dyn std::future::Future<
                    Output = std::result::Result<
                        crate::workspace_command::WorkspaceCommandOutput,
                        crate::workspace_command::WorkspaceCommandError,
                    >,
                > + Send
                + '_,
        >,
    > {
        Box::pin(async move {
            assert_eq!(command.argv[0], "git");
            let mut process = tokio::process::Command::new(&command.argv[0]);
            process
                .args(&command.argv[1..])
                .current_dir(command.cwd)
                .kill_on_drop(true);
            for (key, value) in command.env {
                match value {
                    Some(value) => {
                        process.env(key, value);
                    }
                    None => {
                        process.env_remove(key);
                    }
                }
            }
            let output = process.output().await.expect("git fixture");
            Ok(crate::workspace_command::WorkspaceCommandOutput {
                exit_code: output.status.code().expect("git exit code"),
                stdout: String::from_utf8(output.stdout).expect("git stdout"),
                stderr: String::from_utf8(output.stderr).expect("git stderr"),
            })
        })
    }
}

async fn next_sidebar_diff(
    events: &mut UnboundedReceiver<AppEvent>,
) -> (Uuid, Result<String, String>) {
    tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            if let AppEvent::SidebarDiffLoaded { request, result } =
                events.recv().await.expect("event channel")
            {
                return (request, result);
            }
        }
    })
    .await
    .expect("Git result")
}

#[tokio::test]
async fn diff_panel_auto_refreshes_external_edits_without_stealing_focus() -> Result<()> {
    let repo = tempfile::tempdir()?;
    assert!(
        std::process::Command::new("git")
            .args(["init", "--quiet"])
            .arg(repo.path())
            .status()?
            .success()
    );
    let file = repo.path().join("changed.txt");
    std::fs::write(&file, "original content\n")?;
    let (mut app, mut events, _ops) = make_test_app_with_channels().await;
    let (client, _commands, _events) = codex_app_server_client::CloudClient::channel(1);
    let mut server = AppServerSession::new(
        app.selected_backend_id(),
        AppServerClient::Cloud(client),
        crate::ThreadParamsMode::Cloud,
    );
    let backend = server.backend_id();
    enable_side_retention(&mut app)?;
    app.local_settings.tui.animations = false;
    app.workspace_command_runner = Some(Arc::new(LocalGitRunner));
    let thread = ThreadId::new();
    crate::app::owned_transcript::tests::attach_thread(&mut app, thread);
    app.chat_widget
        .handle_thread_session_quiet(test_thread_session(thread, repo.path().to_path_buf()));
    app.chat_widget.apply_external_edit("unsent draft".into());
    let mut tui = crate::tui::test_support::make_test_tui()?;
    tui.set_owned_screen(true)?;
    let size = Size::new(140, 24);
    let cwd = app.chat_widget.session_cwd().clone();
    boxed_future!(app.open_diff(&mut tui, &mut server, Some(thread), cwd)).await?;
    let (initial, patch) = next_sidebar_diff(&mut events).await;
    app.finish_sidebar_diff(&mut tui, backend, initial, patch)
        .await;
    let frame = side_frame(&mut app, &mut tui, size)?;
    assert!(frame.contains("+original content"), "{frame}");
    app.focus_workspace_composer(&mut tui);
    let tab = app.sidebar().unwrap().diff_tab().unwrap();
    let source = |app: &App| -> (Option<Uuid>, Instant) {
        let doc = &app.sidebar().unwrap().documents[&tab];
        let DocumentSource::Diff(diff) = &doc.source else {
            panic!("expected diff tab")
        };
        (
            diff.pending.as_ref().map(|pending| pending.id),
            diff.next_refresh,
        )
    };

    std::fs::write(&file, "externally updated content\n")?;
    let deadline = source(&app).1;
    app.refresh_visible_diff(&tui.frame_requester(), deadline - Duration::from_millis(1));
    assert_eq!(source(&app).0, None);
    app.refresh_visible_diff(&tui.frame_requester(), deadline);
    let pending = source(&app).0.expect("refresh requested");
    app.refresh_visible_diff(&tui.frame_requester(), deadline + REFRESH_INTERVAL);
    assert_eq!(source(&app).0, Some(pending));
    let during = side_frame(&mut app, &mut tui, size)?;
    assert!(during.contains("+original content"), "{during}");
    let (current, patch) = next_sidebar_diff(&mut events).await;
    assert_eq!(current, pending);
    app.finish_sidebar_diff(&mut tui, backend, current, patch)
        .await;
    let changed = side_frame(&mut app, &mut tui, size)?;
    assert!(changed.contains("+externally updated content"), "{changed}");
    assert_eq!(app.panel_focus(), Some(PaneFocus::Main));
    assert_eq!(app.chat_widget.composer_text_with_pending(), "unsent draft");

    app.workspace_command_runner = None;
    app.refresh_visible_diff(&tui.frame_requester(), source(&app).1);
    let (failed, error) = next_sidebar_diff(&mut events).await;
    app.finish_sidebar_diff(&mut tui, backend, failed, error)
        .await;
    let failed = side_frame(&mut app, &mut tui, size)?;
    assert!(failed.contains("Refresh failed"), "{failed}");
    assert!(failed.contains("+externally updated content"), "{failed}");
    app.workspace_command_runner = Some(Arc::new(LocalGitRunner));
    std::fs::remove_file(file)?;
    app.refresh_visible_diff(&tui.frame_requester(), source(&app).1);
    let (clean, patch) = next_sidebar_diff(&mut events).await;
    app.sidebar_mut().hide();
    app.finish_sidebar_diff(&mut tui, backend, clean, patch)
        .await;
    app.refresh_visible_diff(&tui.frame_requester(), Instant::now() + REFRESH_INTERVAL);
    assert_eq!(source(&app).0, None);
    assert!(app.sidebar().unwrap().visible_content().is_none());
    app.sidebar_mut()
        .show(SidebarContent::Document(tab), PaneFocus::Main);
    side_frame(&mut app, &mut tui, size)?;
    let (restored, patch) = next_sidebar_diff(&mut events).await;
    app.finish_sidebar_diff(&mut tui, backend, restored, patch)
        .await;
    let clean = side_frame(&mut app, &mut tui, size)?;
    assert!(clean.contains("No changes detected."), "{clean}");
    assert!(!clean.contains("Refresh failed"), "{clean}");
    Ok(())
}
