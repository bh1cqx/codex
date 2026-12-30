use super::*;
use axum::http::StatusCode;

#[tokio::test]
async fn exports_complete_saved_turns_and_refuses_changed_or_partial_history() -> anyhow::Result<()>
{
    BuildInfo::initialize("0123456789abcdef0123456789abcdef01234567");
    let dir = tempfile::tempdir()?;
    let path = dir.path().join("daemon.sock");
    let daemon = tokio::net::UnixListener::bind(&path)?;
    let origin = format!("http://{}", start_web(&path).await?);
    let session = ThreadId::new();
    let parent = ThreadId::new();
    let params = json!({"threadId":session,"parentThreadId":parent});
    let client = reqwest::Client::new();
    let request = || {
        client
            .post(format!("{origin}/transcript/export"))
            .header(header::ORIGIN, &origin)
    };
    assert_eq!(
        request().json(&params).send().await?.status(),
        StatusCode::UNAUTHORIZED
    );
    for invalid in [json!(0), json!(-1), json!(1.5), json!("3")] {
        let mut invalid_params = params.clone();
        invalid_params["lastTurns"] = invalid;
        let response = request()
            .json(&invalid_params)
            .bearer_auth(TEST_TOKEN)
            .send()
            .await?;
        assert_eq!(response.status(), StatusCode::BAD_REQUEST);
    }
    for options in [
        json!({"turnId":"","threadId":session}),
        json!({"turnId":"first","lastTurns":1,"threadId":session}),
    ] {
        let response = request()
            .json(&options)
            .bearer_auth(TEST_TOKEN)
            .send()
            .await?;
        assert_eq!(response.status(), StatusCode::BAD_REQUEST);
        assert!(!response.headers().contains_key("x-codex-export-scope"));
    }

    for scenario in [
        "paged",
        "rollout-paged",
        "rollout-unpaged",
        "rollout-active",
        "rollout-active-header",
        "rollout-active-large",
        "rollout-active-match",
        "rollout-repeated",
        "rollout-repeated-changed",
        "rollout-repeated-overlap",
        "indexed-repeated",
        "small-frames",
        "changed",
        "partial",
        "lost-owner",
        "invalid-page",
        "daemon-error",
        "archive-indexed",
        "archive-paged",
        "archive-restored",
        "archive-hidden-source",
        "limited",
        "limited-changed",
        "limited-partial",
        "limited-large-turn",
        "limited-no-proof",
        "limited-review",
        "turn-selected",
        "turn-review",
        "turn-no-proof",
        "turn-missing",
        "turn-repeated",
        "turn-changed",
        "turn-lost-owner",
        "turn-unscoped-items",
        "turn-paged-fallback",
        "rollout-turn-repeated",
        "rollout-turn",
        "rollout-turn-changed",
        "rollout-turn-wrong-page",
        "rollout-turn-replay",
        "changed-outcome",
        "changed-header-revision",
        "limited-body-revision",
        "turn-fallback-revision",
        "rollout-turn-scan-revision",
        "rollout-turn-prefix-revision",
        "rollout-turn-body-revision",
    ] {
        let legacy = scenario.starts_with("rollout");
        let legacy_single =
            scenario.starts_with("rollout-turn") && scenario != "rollout-turn-repeated";
        let matched_peer = matches!(
            scenario,
            "rollout-active-match" | "rollout-repeated" | "paged" | "limited-large-turn"
        );
        let same_build = matched_peer && BuildInfo::get().git_commit().is_some();
        let first_id = if scenario.contains("repeated")
            || scenario.starts_with("rollout-active") && scenario != "rollout-active-match"
        {
            "last"
        } else {
            "first"
        };
        let archived = scenario.starts_with("archive");
        let mut params = if archived {
            json!({"threadId":session,"archived":true})
        } else {
            params.clone()
        };
        if scenario.starts_with("limited") {
            params["lastTurns"] = json!(1);
        }
        let single = scenario.starts_with("turn-") || scenario.starts_with("rollout-turn");
        if single {
            params["turnId"] = json!(match scenario {
                "turn-missing" => "other",
                "turn-review" | "turn-no-proof" | "turn-repeated" | "rollout-turn-repeated" =>
                    "last",
                _ => "first",
            });
        }
        let review = matches!(scenario, "turn-review" | "turn-no-proof");
        let suffix = if matches!(
            scenario,
            "small-frames" | "rollout-active-large" | "limited-large-turn"
        ) {
            ".".repeat(if scenario == "limited-large-turn" {
                2100
            } else {
                1500
            })
        } else {
            String::new()
        };
        let mut image = json!({"type":"userMessage","id":"image","content":[{"type":"text","text":"See attachment","textElements":[]},{"type":"image","url":"data:image/png;base64,AA=="},{"type":"audio","url":"data:audio/wav;base64,c291bmQ="}]});
        let answer = |id: &str, text: &str| json!({"type":"agentMessage","id":id,"text":format!("{text}{suffix}")});
        let early = answer("early", "**earlier answer**");
        let extra = answer("extra", "continued first turn");
        let late = answer("late", "later answer");
        let enter = json!({"type":"enteredReviewMode","id":"marker","review":"review"});
        let hidden = json!({"type":"userMessage","id":"review-input","content":[{"type":"text","text":"hidden review question","textElements":[]}]});
        let turn = |id: &str, items: Vec<&Value>| json!({"id":id,"status":"completed","itemsView":"full","items":items});
        let first = turn(first_id, vec![&image, &early, &extra]);
        let last = if scenario == "limited-large-turn" {
            turn("last", vec![&image, &extra, &late])
        } else {
            turn("last", vec![&late])
        };
        image["content"][1] =
            json!({"type":"image","imageRef":{"turnId":"first","itemId":"image","index":1}});
        if same_build {
            image["content"][2] = json!({"type":"audio"});
        }
        let entry = |turn: &str, item: &Value| json!({"turnId":turn,"item":item});
        let fake = async {
            let mut boundaries = 0;
            let mut finished = false;
            let mut connections = 0;
            'connections: loop {
                connections += 1;
                let (stream, _) = daemon.accept().await?;
                let mut ws = tokio_tungstenite::accept_async(stream).await?;
                while let Some(message) = ws.next().await {
                    let Ok(DaemonMessage::Text(text)) = message else {
                        break;
                    };
                    let req: Value = serde_json::from_str(&text)?;
                    let p = &req["params"];
                    let method = req["method"].as_str().unwrap();
                    let error = if method == "thread/items/list" && scenario == "daemon-error" {
                        Some((-32000, "Saved history storage is offline."))
                    } else if method == "thread/turns/list" && scenario == "rollout-unpaged" {
                        Some((
                            -32600,
                            "Invalid request: unknown variant `thread/turns/list`",
                        ))
                    } else if method == "thread/items/list"
                        && matches!(
                            scenario,
                            "rollout-paged" | "turn-paged-fallback" | "turn-fallback-revision"
                        )
                    {
                        Some((-32601, "Method not found"))
                    } else {
                        None
                    };
                    if let Some((code, message)) = error {
                        ws.send(DaemonMessage::text(
                            json!({"id":req["id"],"error":{"code":code,"message":message}})
                                .to_string(),
                        ))
                        .await?;
                        continue;
                    }
                    let mut result = match method {
                        "initialized" => continue,
                        "initialize" => {
                            let stamp = match scenario {
                                _ if matched_peer => BuildInfo::get().git_commit(),
                                "rollout-active-header" => Some("1234567".to_string()),
                                "rollout-active" => Some("f".repeat(40)),
                                _ => None,
                            };
                            json!({"userAgent":if scenario == "archive-paged" {"codex/0.170.0"} else {"codex/0.179.0"},"buildCommit":stamp})
                        }
                        "thread/list" if archived => {
                            assert_eq!(p["archived"], true);
                            assert_eq!(p["currentAccountOnly"], true);
                            assert_eq!(p["useStateDbOnly"], true);
                            assert_eq!(
                                p["sourceKinds"],
                                json!(["cli", "vscode", "exec", "appServer", "subAgent"])
                            );
                            let paged = scenario == "archive-paged";
                            if paged {
                                assert!(p.get("includedThreadIds").is_none());
                            } else {
                                assert_eq!(p["includedThreadIds"], json!([session]));
                            }
                            if paged && p["cursor"].is_null() {
                                json!({"data":[{"id":parent,"source":"cli"}],"nextCursor":"more"})
                            } else if finished && scenario == "archive-restored" {
                                json!({"data":[],"nextCursor":null})
                            } else {
                                if paged {
                                    assert_eq!(p["cursor"], "more");
                                }
                                let source = if scenario == "archive-hidden-source" {
                                    json!("unknown")
                                } else {
                                    json!({"subAgent":"review"})
                                };
                                json!({"data":[{"id":session,"source":source}],"nextCursor":null})
                            }
                        }
                        "thread/list" | "thread/list/metadata" => {
                            assert_eq!(method == "thread/list/metadata", same_build);
                            let id = &p["includedThreadIds"][0];
                            assert_eq!(p["currentAccountOnly"], true);
                            assert!(*id == json!(parent) || *id == json!(session));
                            let attached = (id == &json!(session)).then_some(parent);
                            assert_eq!(p["attachedToThreadId"], json!(attached));
                            let rows = if matches!(scenario, "lost-owner" | "turn-lost-owner")
                                && finished
                            {
                                vec![]
                            } else {
                                vec![json!({"id":id,"attachedToThreadId":attached})]
                            };
                            json!({"data":rows,"nextCursor":null})
                        }
                        "thread/read" => {
                            assert_eq!(p["threadId"], json!(session));
                            let turns = if p["includeTurns"] == true {
                                assert!(!same_build);
                                assert!(
                                    scenario.starts_with("rollout-active")
                                        || matches!(
                                            scenario,
                                            "rollout-unpaged" | "rollout-repeated-overlap"
                                        )
                                );
                                vec![&first, &last]
                            } else {
                                vec![]
                            };
                            assert_ne!(scenario, "archive-hidden-source");
                            json!({"thread":{"id":session,"attachedToThreadId":(!archived).then_some(parent),"ephemeral":false,"cwd":"/project",
                                "historyMode":if legacy {"legacy"} else {"paginated"}, "turns":turns,
                                "status":{"type":if matches!(scenario,"rollout-active"|"rollout-active-large"|"rollout-active-match") {"active"} else {"idle"}}}})
                        }
                        "config/read" => json!({"config":{}}),
                        "thread/turns/list" => {
                            assert_eq!(p["threadId"], json!(session));
                            assert_eq!(
                                p.get("omitAudioData").and_then(Value::as_bool),
                                (same_build && p["itemsView"] == "full").then_some(true),
                            );
                            if legacy_single {
                                assert_eq!(p["sortDirection"], "desc");
                                if p["itemsView"] == "full" {
                                    assert_ne!(scenario, "rollout-turn-replay");
                                    assert_eq!(p["limit"], 1);
                                    assert_eq!(p["cursor"], "target-anchor");
                                    assert_eq!(p["deferImages"], true);
                                    let row = if scenario == "rollout-turn-wrong-page" {
                                        &last
                                    } else {
                                        &first
                                    };
                                    json!({"data":[row],"nextCursor":null})
                                } else if p["cursor"].is_null() {
                                    boundaries += 1;
                                    assert_eq!(p["limit"], 1);
                                    json!({"data":[{"id":"last"}],"hasReviewHistory":false,"nextCursor":"earlier","backwardsCursor":if scenario=="rollout-turn-changed" && boundaries==2 {"changed"} else {"last-occurrence"}})
                                } else if p["cursor"] == "replay" {
                                    assert_eq!(scenario, "rollout-turn-replay");
                                    json!({"data":[{"id":"first"}],"nextCursor":null})
                                } else {
                                    assert_eq!(p["cursor"], "earlier");
                                    if p["limit"] == 1 {
                                        json!({"data":[{"id":"middle"}],"nextCursor":"target-anchor"})
                                    } else {
                                        json!({"data":[{"id":"middle"},{"id":"first"}],"nextCursor":(scenario=="rollout-turn-replay").then_some("replay")})
                                    }
                                }
                            } else if p["sortDirection"] == "desc"
                                && p["itemsView"] == "full"
                                && scenario.starts_with("limited")
                            {
                                assert!(!matches!(scenario, "limited-review" | "limited-no-proof"));
                                assert_eq!(p["limit"], 1);
                                assert!(p["cursor"].is_null());
                                assert_eq!(p["deferImages"], true);
                                finished = true;
                                let mut row = last.clone();
                                if scenario == "limited-partial" {
                                    row["itemsView"] = json!("summary");
                                }
                                let result = json!({"data":[row], "nextCursor":"unread-prefix"});
                                if scenario == "limited-large-turn" {
                                    assert_eq!(connections, 1);
                                    let response =
                                        json!({"id":req["id"],"result":result}).to_string();
                                    assert!(response.len() > 4096);
                                    ws.send(DaemonMessage::text(response)).await?;
                                    continue 'connections;
                                }
                                result
                            } else if scenario == "limited-large-turn"
                                && connections == 2
                                && boundaries == 1
                            {
                                assert_eq!(p["sortDirection"], "desc");
                                assert_eq!(p["itemsView"], "notLoaded");
                                assert_eq!(p["limit"], 1);
                                // The next newest-first header read splits the oversized turn into item pages.
                                boundaries += 1;
                                json!({"data":[turn("last", vec![])],"nextCursor":"unread-prefix"})
                            } else if scenario.starts_with("rollout-active") && !same_build {
                                assert_eq!(scenario, "rollout-active-header");
                                assert_eq!(p["itemsView"], "notLoaded");
                                json!({"data":[{"id":"last","status":"inProgress","itemsView":"notLoaded","items":[]}],"nextCursor":null})
                            } else if p["sortDirection"] == "desc" && p["limit"] != 1 {
                                assert!(
                                    scenario.starts_with("rollout")
                                        && scenario.contains("repeated")
                                );
                                let data = if scenario == "rollout-repeated-overlap" {
                                    json!([{"id":"last"}])
                                } else {
                                    json!([{"id":"last"},{"id":"last"}])
                                };
                                json!({"data":data,"nextCursor":null})
                            } else if p["sortDirection"] == "desc" {
                                boundaries += 1;
                                let anchor =
                                    if boundaries == 2 && scenario == "rollout-repeated-changed" {
                                        "new occurrence"
                                    } else {
                                        "last occurrence"
                                    };
                                let mut page = json!({"data":[{"id":"last"}],"backwardsCursor":anchor,"itemsRevision":if boundaries == 2 && matches!(scenario,"changed"|"limited-changed"|"turn-changed") {"b"} else {"a"},"nextCursor":null});
                                if (scenario.starts_with("limited")
                                    || (single && scenario != "rollout-turn-repeated"))
                                    && !scenario.ends_with("-no-proof")
                                {
                                    page["hasReviewHistory"] =
                                        json!(review || scenario == "limited-review");
                                }
                                page
                            } else if p["itemsView"] == "full" {
                                assert!(matches!(
                                    scenario,
                                    "rollout-paged"
                                        | "rollout-repeated"
                                        | "rollout-repeated-changed"
                                        | "rollout-turn-repeated"
                                        | "turn-paged-fallback"
                                        | "turn-fallback-revision"
                                ));
                                if p["cursor"].is_null() {
                                    let mut row = first.clone();
                                    if same_build {
                                        row["items"][0]["content"][2] = json!({"type":"audio"});
                                    }
                                    json!({"data":[row],"nextCursor":"last"})
                                } else {
                                    json!({"data":[&last],"nextCursor":null})
                                }
                            } else {
                                let headers = [first_id,"last"].map(|id|json!({"id":id,"status":if matches!(scenario,"paged"|"rollout-active-match") && id == "last" {"inProgress"} else {"completed"},"itemsView":"notLoaded","items":[]}));
                                if single && !legacy {
                                    if p["cursor"].is_null() {
                                        json!({"data":[&headers[0]],"nextCursor":"target-tail"})
                                    } else {
                                        assert_eq!(p["cursor"], "target-tail");
                                        json!({"data":[&headers[1]],"nextCursor":null})
                                    }
                                } else {
                                    json!({"data":headers, "nextCursor":null})
                                }
                            }
                        }
                        "thread/items/list" => {
                            assert_eq!(p["threadId"], json!(session));
                            assert_eq!(
                                p.get("omitAudioData").and_then(Value::as_bool),
                                same_build.then_some(true)
                            );
                            assert_eq!(p["deferImages"], true);
                            assert_eq!(p["sortDirection"], "asc");
                            if single {
                                if review {
                                    assert!(p.get("turnId").is_none());
                                    json!({"data":[entry("first",&enter),entry("first",&early),entry("last",&hidden),entry("last",&late)],"nextCursor":null})
                                } else {
                                    assert!(matches!(
                                        scenario,
                                        "turn-selected"
                                            | "turn-changed"
                                            | "turn-lost-owner"
                                            | "turn-unscoped-items"
                                    ));
                                    assert_eq!(p["turnId"], "first");
                                    finished = true;
                                    json!({"data":[entry("first",&image),entry(if scenario=="turn-unscoped-items" {"last"} else {"first"},&early),entry("first",&extra)],"nextCursor":null})
                                }
                            } else if scenario == "limited-large-turn" {
                                assert_eq!(p["turnId"], "last");
                                if p["cursor"].is_null() {
                                    let mut image = image.clone();
                                    image["content"][1]["imageRef"]["turnId"] = json!("last");
                                    json!({"data":[entry("last",&image),entry("last",&extra)],"nextCursor":"tail"})
                                } else {
                                    assert_eq!(p["cursor"], "tail");
                                    json!({"data":[entry("last",&late)],"nextCursor":null})
                                }
                            } else {
                                match p["cursor"].as_str() {
                                    None if scenario == "partial" => {
                                        json!({"data":[{"turnId":"first","item":&early,"outputDeferred":true}],"nextCursor":null})
                                    }
                                    None if scenario == "invalid-page" => json!(false),
                                    None => {
                                        json!({"data":[entry("first",&image)],"nextCursor":"rest"})
                                    }
                                    Some("rest")
                                        if scenario == "small-frames"
                                            && p["limit"].as_u64().unwrap() > 2 =>
                                    {
                                        // Each reply fits the modeled connection budget. Three together exceed it.
                                        let large = json!({"id":req["id"],"result":{"data":[entry("first",&early),entry("first",&extra),entry("last",&late)],"nextCursor":null}});
                                        assert!(large.to_string().len() > 4096);
                                        ws.send(DaemonMessage::text(large.to_string())).await?;
                                        continue 'connections;
                                    }
                                    Some("rest") => {
                                        json!({"data":[entry("first",&early),entry("first",&extra)],"nextCursor":"tail"})
                                    }
                                    Some("tail") => {
                                        finished = true;
                                        json!({"data":[entry("last",&late)],"nextCursor":null})
                                    }
                                    cursor => anyhow::bail!("unexpected item cursor {cursor:?}"),
                                }
                            }
                        }
                        other => anyhow::bail!("unexpected method {other}"),
                    };
                    if method == "thread/turns/list" {
                        let full = p["itemsView"] == "full";
                        let boundary = !full
                            && p["sortDirection"] == "desc"
                            && p["limit"] == 1
                            && p["cursor"].is_null();
                        if scenario == "changed-outcome" && boundary {
                            result["data"][0]["status"] = json!(if boundaries == 1 {
                                "completed"
                            } else {
                                "interrupted"
                            });
                        }
                        let mismatch = match scenario {
                            "changed-header-revision" => !boundary,
                            "limited-body-revision"
                            | "turn-fallback-revision"
                            | "rollout-turn-body-revision" => full,
                            "rollout-turn-scan-revision" => !full && p["limit"] == 32,
                            "rollout-turn-prefix-revision" => !full && !boundary && p["limit"] == 1,
                            _ => false,
                        };
                        if mismatch {
                            result["itemsRevision"] = json!("transient");
                        } else if !full && result["itemsRevision"].is_null() && !legacy_single {
                            result["itemsRevision"] = json!("a");
                        }
                    }
                    ws.send(DaemonMessage::text(
                        json!({"id":req["id"],"result":result}).to_string(),
                    ))
                    .await?;
                }
                break;
            }
            assert_eq!(
                connections > 1,
                matches!(scenario, "small-frames" | "limited-large-turn")
            );
            anyhow::Ok(())
        };
        let receive = async {
            if scenario == "rollout-active-large" {
                let state = WebState::new(&path, 1, TEST_TOKEN, Path::new("/project"), dir.path())?;
                let error =
                    transcript::markdown(&state, &serde_json::from_value(params.clone())?, 4096)
                        .await
                        .unwrap_err();
                assert!(
                    error
                        .to_string()
                        .contains("Retry after the active turn finishes"),
                    "{error}"
                );
                return anyhow::Ok(());
            }
            let text = if matches!(scenario, "small-frames" | "limited-large-turn") {
                let state = WebState::new(&path, 1, TEST_TOKEN, Path::new("/project"), dir.path())?;
                transcript::markdown(&state, &serde_json::from_value(params.clone())?, 4096).await?
            } else {
                let response = request()
                    .json(&params)
                    .bearer_auth(TEST_TOKEN)
                    .send()
                    .await?;
                if !matches!(
                    scenario,
                    "paged"
                        | "rollout-paged"
                        | "rollout-unpaged"
                        | "rollout-active"
                        | "rollout-active-header"
                        | "rollout-active-match"
                        | "rollout-repeated"
                        | "rollout-repeated-overlap"
                        | "archive-indexed"
                        | "archive-paged"
                        | "limited"
                        | "limited-review"
                        | "limited-no-proof"
                        | "turn-selected"
                        | "turn-review"
                        | "turn-no-proof"
                        | "turn-paged-fallback"
                        | "rollout-turn"
                ) {
                    assert_eq!(response.status(), StatusCode::UNPROCESSABLE_ENTITY);
                    assert!(!response.headers().contains_key("x-codex-export-scope"));
                    let body = response.json::<Value>().await?;
                    if scenario.ends_with("-revision") || scenario == "changed-outcome" {
                        assert_eq!(
                            body["error"], "Saved turns changed during export. Try again.",
                            "{scenario}"
                        );
                    }
                    if matches!(
                        scenario,
                        "turn-repeated" | "rollout-turn-repeated" | "rollout-turn-replay"
                    ) {
                        assert_eq!(
                            body["error"], "The saved turn ID is ambiguous.",
                            "{scenario}"
                        );
                    } else if scenario == "turn-missing" {
                        assert_eq!(body["error"], "No saved turn matches that ID.");
                    }
                    if scenario == "daemon-error" {
                        assert_eq!(body["error"], "Saved history storage is offline.");
                    }
                    if archived {
                        assert_eq!(
                            body["error"],
                            "This session is no longer available in the archive."
                        );
                    }
                    assert!(
                        body["error"].is_string() && !body.to_string().contains("earlier answer")
                    );
                    return anyhow::Ok(());
                }
                assert_eq!(response.status(), StatusCode::OK);
                assert_eq!(
                    response
                        .headers()
                        .get("x-codex-export-scope")
                        .and_then(|h| h.to_str().ok()),
                    single.then_some("turn")
                );
                assert_eq!(
                    response.headers()[header::CONTENT_TYPE],
                    "text/markdown; charset=utf-8"
                );
                response.text().await?
            };
            assert!(text.starts_with("# Codex conversation\n"));
            if single {
                if review {
                    assert!(text.contains("later answer") && !text.contains("earlier answer"));
                    assert!(!text.contains("hidden review question"));
                } else {
                    assert!(text.contains(&codex_protocol::models::local_image_label_text(1)));
                    assert!(
                        text.contains("earlier answer") && text.contains("continued first turn")
                    );
                    assert!(!text.contains("later answer"));
                }
                return anyhow::Ok(());
            }
            if scenario.starts_with("limited") {
                assert!(!text.contains("earlier answer") && text.contains("later answer"));
                if scenario == "limited-large-turn" {
                    assert!(text.contains(&codex_protocol::models::local_image_label_text(1)));
                    assert!(
                        text.find("continued first turn").unwrap()
                            < text.find("later answer").unwrap()
                    );
                } else {
                    assert!(!text.contains("continued first turn"));
                }
                return anyhow::Ok(());
            }
            assert!(text.contains(&codex_protocol::models::local_image_label_text(1)));
            let a = text.find("**earlier answer**").unwrap();
            let b = text.find("continued first turn").unwrap();
            let c = text.find("later answer").unwrap();
            assert!(a < b && b < c);
            assert_eq!(text.matches("## Assistant").count(), 3);
            Ok(())
        };
        tokio::time::timeout(Duration::from_secs(10), async {
            tokio::try_join!(fake, receive)
        })
        .await??;
    }
    Ok(())
}
