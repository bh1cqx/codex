#![cfg(test)]

use super::*;
use codex_app_server_client::CloudClient;
use codex_app_server_client::CloudOperation;
use pretty_assertions::assert_eq;
use serde_json::json;

#[test]
fn explicit_remote_directory_requires_a_server_that_supports_guarded_starts() {
    for unsupported in [None, Some("unknown"), Some("0.180.0-alpha.14")] {
        assert!(require_guarded_thread_start(unsupported).is_err());
    }
    for supported in ["0.180.0-alpha.15", "0.180.0", "0.181.0"] {
        assert!(require_guarded_thread_start(Some(supported)).is_ok());
    }
}

#[tokio::test]
async fn cloud_exec_only_replaces_output_after_recovering_the_completed_turn() -> anyhow::Result<()>
{
    let dir = tempfile::tempdir()?;
    let path = dir.path().join("last-message");
    for (history_available, rejection) in [
        (true, None),
        (false, None),
        (false, Some(-32602)),
        (false, Some(-32000)),
    ] {
        std::fs::write(&path, "previous output")?;
        let input = vec![codex_app_server_protocol::UserInput::Text {
            text: "Say hello".into(),
            text_elements: Vec::new(),
        }];
        let turn = PreparedTurn {
            target: ThreadTarget::New,
            input: input.clone(),
            attachments: Vec::new(),
            processor: Box::new(EventProcessorWithJsonOutput::new(Some(path.clone()))),
            bound_output: Some(codex_exec_server::BoundOutput::open(&path)?),
        };
        let (client, mut commands, events) = CloudClient::channel(/*capacity*/ 1);
        let worker = async {
            let start = commands.recv().await.unwrap();
            let CloudOperation::StartThreadWithEnvironment {
                environment: EnvironmentSelection::Saved(environment),
                params,
                ..
            } = start.operation
            else {
                panic!("expected Cloud prewarm");
            };
            assert_eq!(environment, "asenvcfg_test");
            assert_eq!(
                *params,
                ThreadStartParams {
                    model: Some("chosen".into()),
                    ..Default::default()
                }
            );
            start.response.send(Ok(Ok(json!({
            "thread": {
                "id": "thread", "sessionId": "thread", "preview": "", "ephemeral": false,
                "modelProvider": "openai", "createdAt": 0, "updatedAt": 0, "historyMode": "paginated",
                "status": {"type": "idle"}, "cwd": "/workspace", "cliVersion": "",
                "source": "cli", "turns": [],
            },
            "model": "chosen", "modelProvider": "openai", "cwd": "/workspace",
            "approvalPolicy": "never", "approvalsReviewer": "user", "sandbox": {"type": "readOnly"},
        })))).unwrap();

            let command = commands.recv().await.unwrap();
            let CloudOperation::Request(request) = command.operation else {
                panic!("expected request");
            };
            let ClientRequest::TurnStart { mut params, .. } = *request else {
                panic!("expected start-if-idle turn");
            };
            Uuid::parse_str(&params.client_user_message_id.take().unwrap()).unwrap();
            assert_eq!(
                params,
                TurnStartParams {
                    thread_id: "thread".into(),
                    input,
                    turn_trigger: Some("exec".into()),
                    ..Default::default()
                }
            );
            if let Some(code) = rejection {
                command
                    .response
                    .send(Ok(Err(codex_app_server_protocol::JSONRPCErrorError {
                        code,
                        message: "request failed".into(),
                        data: None,
                    })))
                    .unwrap();
                return;
            }
            let mut turn =
                json!({"id":"turn","items":[],"itemsView":"notLoaded","status":"inProgress"});
            command.response.send(Ok(Ok(json!({"turn":turn})))).unwrap();
            turn["status"] = json!("completed");
            let notification = serde_json::from_value(json!({
                "method": "turn/completed",
                "params": {"threadId":"thread", "turn":turn},
            }))
            .unwrap();
            events
                .send(AppServerEvent::ServerNotification(Box::new(notification)))
                .unwrap();

            let history = commands.recv().await.unwrap();
            assert!(
                matches!(history.operation, CloudOperation::Request(request) if matches!(*request, ClientRequest::ThreadItemsList { .. }))
            );
            if !history_available {
                history
                    .response
                    .send(Err(std::io::Error::other("history unavailable")))
                    .unwrap();
                return;
            }
            history.response.send(Ok(Ok(json!({
            "data":[{"turnId":"turn","item":{"type":"agentMessage","id":"item","text":"Hello!"}}]
        })))).unwrap();
            let unsubscribe = commands.recv().await.unwrap();
            assert!(
                matches!(unsubscribe.operation, CloudOperation::Request(request) if matches!(*request, ClientRequest::ThreadUnsubscribe { .. }))
            );
            unsubscribe
                .response
                .send(Ok(Ok(json!({"status":"unsubscribed"}))))
                .unwrap();
            let shutdown = commands.recv().await.unwrap();
            assert!(matches!(shutdown.operation, CloudOperation::Shutdown));
            shutdown.response.send(Ok(Ok(json!({})))).unwrap();
        };
        let (_, result) = tokio::join!(
            worker,
            run_turn(
                AppServerClient::Cloud(client),
                turn,
                ThreadStartParams {
                    model: Some("chosen".into()),
                    ..Default::default()
                },
                /*effort*/ None,
                Some(EnvironmentSelection::Saved("asenvcfg_test".into())),
            )
        );
        let output = std::fs::read_to_string(&path)?;
        if let Some(code) = rejection {
            let error = result.unwrap_err().to_string();
            assert_eq!(error.contains("Check Cloud thread"), code == -32000);
            assert_eq!(output, "previous output");
        } else if history_available {
            result?;
            assert_eq!(output, "Hello!");
        } else {
            assert!(
                result
                    .unwrap_err()
                    .to_string()
                    .contains("history unavailable")
            );
            assert_eq!(output, "previous output");
        }
    }
    Ok(())
}
