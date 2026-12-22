#![cfg(test)]
//! Keep Cloud discovery deferred and preserve typed model-list behavior on other targets.

use super::*;
use crate::backend_id::BackendId;
use assert_matches::assert_matches;
use codex_app_server_client::AppServerClient;
use codex_app_server_client::CloudClient;
use codex_app_server_client::CloudOperation;
use codex_app_server_protocol::JSONRPCErrorError;
use pretty_assertions::assert_eq;
use serde_json::json;

#[tokio::test]
async fn model_catalog_prefetch_and_refresh_use_server_discovery() -> color_eyre::Result<()> {
    let home = tempfile::tempdir()?;
    let config = crate::legacy_core::config::ConfigBuilder::default()
        .codex_home(home.path().to_path_buf())
        .build()
        .await?;
    let model = json!({
        "id": "cloud-model", "model": "cloud-model", "displayName": "Cloud Model",
        "description": "A model supplied by the connected server", "hidden": false,
        "supportedReasoningEfforts": [{"reasoningEffort": "medium", "description": "Medium"}],
        "defaultReasoningEffort": "medium", "isDefault": true,
        "serviceTiers": [{"id": "priority", "name": "Fast", "description": "Fast tier"}],
        "defaultServiceTier": "priority",
    });
    let preset = model_preset_from_api_model(serde_json::from_value(model.clone())?);
    for (mode, error_code) in [
        (ThreadParamsMode::Cloud, None),
        (ThreadParamsMode::Remote, None),
        (ThreadParamsMode::Embedded, None),
        (ThreadParamsMode::Cloud, Some(-32601)),
        (ThreadParamsMode::Cloud, Some(-32600)),
        (ThreadParamsMode::Remote, Some(-32601)),
        (ThreadParamsMode::Cloud, Some(-32603)),
    ] {
        let cloud = mode == ThreadParamsMode::Cloud;
        let restricted = mode == ThreadParamsMode::Remote && error_code.is_none();
        let (client, mut commands, _events) = CloudClient::channel(/*capacity*/ 1);
        let response = match error_code {
            None => Ok(json!({"data": [model.clone()], "nextCursor": null})),
            Some(code) => Err(JSONRPCErrorError {
                code,
                message: if code == -32600 {
                    "unknown variant `model/list`".into()
                } else {
                    "Discovery unavailable".into()
                },
                data: None,
            }),
        };
        let worker = tokio::spawn(async move {
            let providers = if cloud {
                vec![None]
            } else if restricted {
                vec![None, Some("openai"), Some("alternate")]
            } else {
                vec![None, Some("alternate")]
            };
            for provider in providers {
                let command = commands.recv().await.expect("model list request");
                let CloudOperation::Request(request) = command.operation else {
                    panic!("expected model/list");
                };
                let params =
                    assert_matches!(*request, ClientRequest::ModelList { params, .. } => params);
                let expected = ModelListParams {
                    model_provider: provider.map(str::to_owned),
                    include_hidden: Some(true),
                    ..Default::default()
                };
                assert_eq!(params, expected);
                command.response.send(Ok(response.clone())).unwrap();
            }
        });
        let client = AppServerClient::Cloud(client);
        let mut session = AppServerSession::new(BackendId::new(), client, mode);
        session.prefetch_model_list(&config);
        let initial = session
            .prefetched_model_list
            .take()
            .unwrap()
            .await
            .map(|catalog| catalog.models);
        match error_code {
            _ if cloud => assert!(initial?.is_empty()),
            None => assert_eq!(initial?, vec![preset.clone()]),
            Some(_) => assert!(initial.is_err()),
        }

        let mut expected = preset.clone();
        if restricted {
            let restrictions = serde_json::from_value(json!({
                "requirements": {"featureRequirements": {"fast_mode": false}}
            }))?;
            session.server_service_tiers =
                crate::service_tier_resolution::ServerServiceTiers::from_requirements(
                    &restrictions,
                );
            expected.service_tiers.clear();
            expected.default_service_tier = None;
            session.catalogs.bootstrap_provider = Some("alternate".into());
            session
                .ensure_provider_models(&config, /*fallback*/ None)
                .await;
            assert_eq!(
                &*session.models_for_provider("openai"),
                std::slice::from_ref(&expected)
            );
        }
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let request_id = Uuid::new_v4();
        session.request_view().fetch_models(
            request_id,
            &ModelCatalog::new(Vec::new(), Some("alternate".into())),
            /*timeout*/ None,
            AppEventSender::new(tx),
        );
        let event = tokio::time::timeout(std::time::Duration::from_secs(10), rx.recv()).await?;
        let (loaded, result) = assert_matches!(
            event,
            Some(AppEvent::ModelsLoaded { request_id, result }) => (request_id, result)
        );
        assert_eq!(loaded, request_id);
        match error_code {
            None => assert_eq!(result, Ok(vec![expected])),
            Some(-32601 | -32600) if cloud => assert_eq!(result, Ok(Vec::new())),
            Some(_) => assert!(result.is_err()),
        }
        worker.await?;
    }
    Ok(())
}

#[tokio::test]
async fn startup_keeps_discovered_models_on_page_failure_or_repeated_cursor() {
    let cwd = codex_utils_absolute_path::AbsolutePathBuf::current_dir().unwrap();
    let model = json!({
        "id": "first", "model": "first", "displayName": "First", "description": "",
        "hidden": false, "supportedReasoningEfforts": [], "defaultReasoningEffort": "medium",
        "isDefault": true, "availableAccessPrograms": {"cyber": ["standard"]}
    });
    let first_page = json!({"data": [model], "nextCursor": "more"});
    for second_page in [
        Err(JSONRPCErrorError {
            code: -32603,
            message: "second page unavailable".into(),
            data: None,
        }),
        Ok(first_page.clone()),
    ] {
        let (client, mut commands, _events) = CloudClient::channel(/*capacity*/ 1);
        let client = AppServerClient::Cloud(client);
        let list = startup_list(
            ThreadParamsMode::Remote,
            client.request_handle(),
            RequestId::Integer(1),
            /*server_version*/ None,
            /*launch_provider*/ None,
            &cwd,
        );
        let (catalog, ()) = tokio::join!(list, async {
            let first = commands.recv().await.unwrap();
            first.response.send(Ok(Ok(first_page.clone()))).unwrap();
            let next = commands.recv().await.unwrap();
            next.response.send(Ok(second_page)).unwrap();
            commands.close();
        });
        assert!(commands.try_recv().is_err());
        let models = catalog.unwrap().models;
        assert_eq!(models.len(), 1);
        assert_eq!(models[0].model, "first");
        assert_eq!(
            crate::daybreak::program_for_turn(
                &models,
                "first",
                /*eligible_account*/ true,
                Some(false)
            ),
            Ok(Some(
                codex_protocol::turn_input::CyberAccessProgram::Standard
            ))
        );
    }
}

#[tokio::test(start_paused = true)]
async fn refresh_deadline_preserves_the_best_available_catalog() {
    let mut previous = crate::test_support::TEST_MODEL_PRESETS[0].clone();
    previous.available_access_programs =
        Some(serde_json::from_value(json!({"cyber": ["standard"]})).unwrap());
    for (cached, retained) in [(false, false), (true, false), (true, true)] {
        let (client, mut commands, _events) = CloudClient::channel(/*capacity*/ 1);
        let mut session = AppServerSession::new(
            BackendId::new(),
            AppServerClient::Cloud(client),
            ThreadParamsMode::Remote,
        );
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let request_id = Uuid::new_v4();
        let budget = Duration::from_secs(/*secs*/ 5);
        let first_page_time = Duration::from_secs(/*secs*/ 3);
        let start = Instant::now();
        let mut catalog = ModelCatalog::new(
            if cached {
                vec![previous.clone()]
            } else {
                Vec::new()
            },
            Some("openai".into()),
        );
        if retained {
            catalog.clear_models(Some("openai"));
        }
        session.fetch_models(request_id, &catalog, Some(budget), AppEventSender::new(tx));
        let first = commands.recv().await.unwrap();
        tokio::time::advance(first_page_time).await;
        let model = json!({
            "id": "selected", "model": "selected", "displayName": "Selected", "description": "",
            "hidden": false, "supportedReasoningEfforts": [], "defaultReasoningEffort": "medium",
            "isDefault": true, "availableAccessPrograms": {"cyber": ["standard"]}
        });
        first
            .response
            .send(Ok(Ok(json!({"data": [model], "nextCursor": "more"}))))
            .unwrap();
        let _stalled = commands.recv().await.unwrap();
        let result = assert_matches!(
            rx.recv().await,
            Some(AppEvent::ModelsLoaded { request_id: loaded, result }) if loaded == request_id => result
        );
        if cached {
            assert!(result.is_err());
        } else {
            let models = result.unwrap();
            assert_eq!(models.len(), 1);
            assert_eq!(models[0].model, "selected");
        }
        assert!((budget..budget + first_page_time).contains(&start.elapsed()));
    }
}

#[tokio::test]
async fn later_pages_supply_hidden_model_programs_for_the_requested_provider() {
    use codex_protocol::turn_input::CyberAccessProgram;

    for (target, next) in [
        ("hidden", Some("page-three")),
        ("hidden", Some("page-two")),
        ("absent", None),
    ] {
        let (client, mut commands, _events) = CloudClient::channel(/*capacity*/ 1);
        let client = AppServerClient::Cloud(client);
        let handle = client.request_handle();
        let list = list_models(
            &handle,
            RequestId::Integer(1),
            Some("openai".into()),
            ModelQuery::Background {
                target,
                supports_selector: true,
            },
            /*timeout*/ None,
        );
        let (models, ()) = tokio::join!(list, async {
            let hidden = json!({
                "id": "hidden", "model": "hidden", "displayName": "Hidden",
                "description": "", "hidden": true, "supportedReasoningEfforts": [],
                "defaultReasoningEffort": "medium", "isDefault": false,
                "availableAccessPrograms": {"cyber": ["standard", "daybreakBlue"]}
            });
            for (cursor, page) in [
                (None, json!({"data": [], "nextCursor": "page-two"})),
                (
                    Some("page-two"),
                    // The target is usable even if the next cursor repeats.
                    json!({"data": [hidden], "nextCursor": next}),
                ),
            ] {
                let command = commands.recv().await.unwrap();
                let CloudOperation::Request(request) = command.operation else {
                    panic!("expected model/list");
                };
                let params =
                    assert_matches!(*request, ClientRequest::ModelList { params, .. } => params);
                assert_eq!(
                    params,
                    ModelListParams {
                        cursor: cursor.map(str::to_owned),
                        include_hidden: Some(true),
                        model_provider: Some("openai".into()),
                        limit: None,
                        refresh: false,
                    }
                );
                command.response.send(Ok(Ok(page))).unwrap();
            }
            commands.close();
        });
        assert!(commands.try_recv().is_err());
        let models = models.unwrap();
        if target == "absent" {
            assert!(models.is_empty());
            continue;
        }
        assert_eq!(
            crate::daybreak::side_chat_program_for_turn(
                &models, "hidden", /*eligible_account*/ true
            ),
            Ok(Some(CyberAccessProgram::Standard))
        );
        for (enabled, expected) in [
            (false, CyberAccessProgram::Standard),
            (true, CyberAccessProgram::DaybreakBlue),
        ] {
            assert_eq!(
                crate::daybreak::program_for_turn(
                    &models,
                    "hidden",
                    /*eligible_account*/ true,
                    Some(enabled)
                ),
                Ok(Some(expected))
            );
        }
    }
}

#[tokio::test]
async fn background_discovery_never_falls_back_to_the_default_provider() {
    for supports_selector in [false, true] {
        let (client, mut commands, _events) = CloudClient::channel(/*capacity*/ 1);
        let client = AppServerClient::Cloud(client);
        let handle = client.request_handle();
        let lookup = list_models(
            &handle,
            RequestId::Integer(1),
            Some("openai".into()),
            ModelQuery::Background {
                target: "hidden",
                supports_selector,
            },
            /*timeout*/ None,
        );
        let (result, ()) = tokio::join!(lookup, async {
            if supports_selector {
                let command = commands.recv().await.unwrap();
                let CloudOperation::Request(request) = command.operation else {
                    panic!("expected model/list");
                };
                assert_matches!(*request, ClientRequest::ModelList { params, .. }
                    if params.model_provider.as_deref() == Some("openai"));
                command
                    .response
                    .send(Ok(Err(JSONRPCErrorError {
                        code: -32602,
                        message: "unsupported modelProvider".into(),
                        data: None,
                    })))
                    .unwrap();
            }
            commands.close();
        });
        if supports_selector {
            assert_matches!(result, Err(TypedRequestError::Server { source, .. }) if source.code == -32602);
        } else {
            assert_matches!(result, Err(TypedRequestError::Transport { source, .. }) if source.kind() == std::io::ErrorKind::Unsupported);
        }
        assert!(commands.try_recv().is_err());
    }
}

#[test]
fn only_hosts_with_scoped_discovery_can_verify_a_custom_provider() {
    for version in [None, Some("unknown"), Some("0.168.0")] {
        assert!(!supports_model_provider_selector(version));
    }
    assert!(supports_model_provider_selector(Some("0.169.0")));
}

#[tokio::test]
async fn fallback_revalidation_requires_confirmation_from_the_daemon() -> color_eyre::Result<()> {
    let model = json!({
        "id":"example", "model":"example", "displayName":"Example", "description":"Example model",
        "hidden":false, "isDefault":true, "supportedReasoningEfforts":[],
        "defaultReasoningEffort":"medium", "inputModalities":["text"], "supportsPersonality":false
    });
    for (refresh, confirmations, expected) in [
        (false, &[false][..], 1),
        (true, &[false], 0),
        (true, &[true], 1),
        (true, &[true, false], 0),
        (true, &[true, true], 2),
    ] {
        let (client, mut commands, _events) = CloudClient::channel(1);
        let client = AppServerClient::Cloud(client);
        let read = list(
            ThreadParamsMode::Remote,
            client.request_handle(),
            RequestId::Integer(1),
            Some("gateway".into()),
            ModelQuery::Refresh {
                require_fresh: refresh,
            },
            /*timeout*/ None,
        );
        let (rows, ()) = tokio::join!(read, async {
            let mut cursor = None;
            for (index, &confirmed) in confirmations.iter().enumerate() {
                let command = commands.recv().await.unwrap();
                let CloudOperation::Request(request) = command.operation else {
                    panic!("expected model/list")
                };
                let params =
                    assert_matches!(*request, ClientRequest::ModelList { params, .. } => params);
                assert_eq!(params.model_provider.as_deref(), Some("gateway"));
                assert_eq!(params.refresh, refresh);
                assert_eq!(params.cursor.as_deref(), cursor);

                cursor = (index + 1 < confirmations.len()).then_some("next");
                let mut reply = json!({"data": [model], "nextCursor": cursor});
                if confirmed {
                    reply["refreshed"] = true.into();
                }
                command.response.send(Ok(Ok(reply))).unwrap();
            }
        });
        assert_eq!(rows?.len(), expected);
    }
    Ok(())
}

#[tokio::test]
async fn repeated_new_chats_recheck_after_unconfirmed_or_unavailable_refresh()
-> color_eyre::Result<()> {
    let home = tempfile::tempdir()?;
    let mut config = crate::legacy_core::config::ConfigBuilder::default()
        .codex_home(home.path().to_path_buf())
        .build()
        .await?;
    config.model = Some("saved-choice".into());
    config
        .model_providers
        .get_mut("openai")
        .unwrap()
        .model_catalog_url = Some("https://example.test/models".into());
    let defaults = serde_json::from_value(json!({"model":"saved-choice"}))?;
    let (client, mut commands, _events) = CloudClient::channel(1);
    let mut session = AppServerSession::new(
        BackendId::new(),
        AppServerClient::Cloud(client),
        ThreadParamsMode::Remote,
    );
    let mut model = crate::test_support::TEST_MODEL_PRESETS[0].clone();
    model.model = "available-default".into();
    model.is_default = true;
    session.catalogs = crate::model_catalog::ProviderCatalogs::new(
        Some("openai".into()),
        vec![model],
        config.model_providers.get("openai"),
    );
    let previously_cached = json!({"id":"available-default","model":"available-default","displayName":"Default","description":"Gateway model","hidden":false,"isDefault":true,"supportedReasoningEfforts":[],"defaultReasoningEffort":"medium","inputModalities":["text"],"supportsPersonality":false});
    let mut restored = previously_cached.clone();
    restored["id"] = "saved-choice".into();
    restored["model"] = "saved-choice".into();
    restored["isDefault"] = false.into();
    for (reply, available) in [
        (json!({"data":[previously_cached],"nextCursor":null}), false),
        (json!({"data":[],"nextCursor":null,"refreshed":true}), false),
        (
            json!({"data":[previously_cached,restored],"nextCursor":null,"refreshed":true}),
            true,
        ),
    ] {
        let (warning, ()) = tokio::join!(
            session.ensure_provider_models(&config, Some(&defaults)),
            async {
                let cmd = commands.recv().await.expect("requested revalidation");
                let CloudOperation::Request(req) = cmd.operation else {
                    panic!("expected request")
                };
                assert_matches!(*req,ClientRequest::ModelList{params,..} if params.refresh && params.model_provider.as_deref()==Some("openai"));
                cmd.response.send(Ok(Ok(reply))).unwrap();
            }
        );
        assert_eq!(warning.is_none(), available);
        assert!(
            session
                .provider_fallback(&config, "openai", &defaults)
                .is_none()
        );
    }
    assert!(
        session
            .ensure_provider_models(&config, Some(&defaults))
            .await
            .is_none()
    );
    Ok(())
}

#[tokio::test]
async fn legacy_servers_and_failed_discovery_keep_the_startup_catalog_unscoped() {
    let cwd = codex_utils_absolute_path::AbsolutePathBuf::current_dir().unwrap();
    for (mode, version, error) in [
        (ThreadParamsMode::Remote, Some("0.168.0"), None),
        (ThreadParamsMode::Embedded, Some("0.168.0"), None),
        (ThreadParamsMode::Remote, None, None),
        (ThreadParamsMode::Remote, Some("0.169.0"), Some(-32601)),
        (ThreadParamsMode::Remote, Some("0.170.0"), Some(-32602)),
    ] {
        let (client, mut commands, _events) = CloudClient::channel(/*capacity*/ 1);
        let client = AppServerClient::Cloud(client);
        let request = startup_list(
            mode,
            client.request_handle(),
            RequestId::Integer(1),
            version,
            /*launch_provider*/ None,
            &cwd,
        );
        let (catalog, ()) = tokio::join!(request, async {
            if let Some(code) = error {
                let mut command = commands.recv().await.unwrap();
                let CloudOperation::Request(request) = command.operation else {
                    panic!("expected provider discovery");
                };
                assert_matches!(*request, ClientRequest::ConfigRead { params, .. } if params.cwd.is_none());
                if code == -32602 {
                    command
                        .response
                        .send(Ok(Ok(json!({"config": {"model_provider": "gateway"}}))))
                        .unwrap();
                    command = commands.recv().await.unwrap();
                    let CloudOperation::Request(request) = command.operation else {
                        panic!("expected scoped discovery");
                    };
                    assert_matches!(*request, ClientRequest::ModelList { params, .. } if params.model_provider.as_deref() == Some("gateway"));
                }
                command
                    .response
                    .send(Ok(Err(JSONRPCErrorError {
                        code,
                        message: "unsupported".into(),
                        data: None,
                    })))
                    .unwrap();
            }
            let command = commands.recv().await.unwrap();
            let CloudOperation::Request(request) = command.operation else {
                panic!("expected unscoped discovery");
            };
            assert_matches!(*request, ClientRequest::ModelList { params, .. } if params.model_provider.is_none());
            command
                .response
                .send(Ok(Ok(json!({"data": [], "nextCursor": null}))))
                .unwrap();
        });
        assert_eq!(catalog.unwrap().provider, None);
        if mode == ThreadParamsMode::Embedded {
            drop(commands);
            let catalog = startup_list(
                mode,
                client.request_handle(),
                RequestId::Integer(0),
                version,
                Some("ollama".into()),
                &cwd,
            )
            .await
            .unwrap();
            assert!(catalog.models.is_empty());
            assert_eq!(catalog.provider, None);
        }
    }
}

#[tokio::test]
async fn account_update_invalidates_all_providers_including_request_views() {
    use codex_app_server_client::AppServerEvent;
    use codex_app_server_protocol::AccountUpdateReason;
    use codex_app_server_protocol::AccountUpdatedNotification;
    use codex_app_server_protocol::AuthMode;
    use codex_app_server_protocol::ServerNotification;

    let (client, _commands, events) = CloudClient::channel(/*capacity*/ 1);
    let mut session = AppServerSession::new(
        BackendId::new(),
        AppServerClient::Cloud(client),
        ThreadParamsMode::Remote,
    );
    let models = crate::test_support::TEST_MODEL_PRESETS.clone();
    session.catalogs = crate::model_catalog::ProviderCatalogs::new(
        Some("openai".into()),
        models.clone(),
        /*definition*/ None,
    );
    let view = session.request_view();
    session.catalogs.insert(
        Some("gateway".into()),
        models.clone(),
        /*definition*/ None,
    );
    assert_eq!(&*view.models_for_provider("gateway"), models);
    events
        .send(AppServerEvent::ServerNotification(Box::new(
            ServerNotification::AccountUpdated(AccountUpdatedNotification {
                reason: Some(AccountUpdateReason::WorkspaceRoutingReady),
                auth_mode: Some(AuthMode::Chatgpt),
                plan_type: None,
            }),
        )))
        .unwrap();
    session.next_event().await.expect("account event");
    assert!(session.models_for_provider("openai").is_empty());
    assert!(view.models_for_provider("gateway").is_empty());
}
