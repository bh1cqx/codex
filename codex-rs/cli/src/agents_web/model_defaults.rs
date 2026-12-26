//! Prepare a narrowly scoped user preference change for an explicit model invitation.
use super::DaemonRpc;
use super::ThreadDirectory;
use super::model_launch::LaunchPolicy;
use super::model_trial;
use anyhow::Context as _;
use anyhow::ensure;
use codex_app_server_protocol::ConfigBatchWriteParams;
use codex_app_server_protocol::ConfigEdit;
use codex_app_server_protocol::ConfigWriteErrorCode;
use codex_app_server_protocol::ConfigWriteResponse;
use codex_app_server_protocol::MergeStrategy;
use codex_app_server_protocol::Model;
use codex_protocol::config_types::ModeKind;
use codex_protocol::openai_models::ReasoningEffort;
use codex_protocol::openai_models::trials;
use serde::Deserialize;
use serde_json::Value;
use serde_json::json;
use std::path::Path;
use std::path::PathBuf;
use uuid::Uuid;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct PreviewRequest {
    pub thread_id: String,
    pub view: model_trial::TrialView,
    #[serde(default)]
    pub prepare: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct SaveRequest {
    pub thread_id: String,
    pub ticket: Uuid,
}

#[derive(PartialEq)]
struct DeviceChoice {
    account: Value,
    previous: Vec<Value>,
    edits: Vec<ConfigEdit>,
}

pub(super) struct Ticket {
    pub owner: String,
    pub id: Uuid,
    pub offer: model_trial::ModelTrial,
    mode: ModeKind,
    service_tier: Option<String>,
    home: PathBuf,
    cwd: PathBuf,
    choice: DeviceChoice,
}

pub(super) struct Write {
    peer: DaemonRpc,
    params: Option<ConfigBatchWriteParams>,
    mode: ModeKind,
    service_tier: Option<String>,
}

pub(super) fn write_error(error: &anyhow::Error) -> &'static str {
    match error
        .downcast_ref::<super::DaemonError>()
        .and_then(|e| e.config_write_error.as_ref())
    {
        Some(ConfigWriteErrorCode::ConfigVersionConflict) => {
            "The preferences changed in another client before this save."
        }
        Some(
            ConfigWriteErrorCode::ConfigLayerReadonly
            | ConfigWriteErrorCode::ConfigRequirementReadonly,
        ) => "The current configuration policy makes these preferences read-only.",
        _ => "The daemon could not save the model preferences.",
    }
}

impl Write {
    pub(super) async fn commit(mut self) -> anyhow::Result<Value> {
        let Some(params) = self.params.take() else {
            return Ok(json!({"status":"ok"}));
        };
        let response: ConfigWriteResponse = serde_json::from_value(
            self.peer
                .call("config/batchWrite", serde_json::to_value(params)?)
                .await?,
        )?;
        Ok(json!({"status":response.status}))
    }
}

pub(super) enum Request {
    Preview(PreviewRequest, PathBuf),
    Save(Ticket),
}

pub(super) enum Step {
    Preview(Option<Ticket>, bool),
    Write(Write),
}

pub(super) fn matches_view(thread: &ThreadDirectory, mode: ModeKind, tier: Option<&str>) -> bool {
    let selected = thread.collaboration_mode.as_deref().unwrap_or("default");
    serde_json::from_value::<ModeKind>(json!(selected)).ok() == Some(mode)
        && thread.side_settings.service_tier.as_deref() == tier
}

impl Step {
    pub(super) fn belongs_to(&self, thread: &ThreadDirectory) -> bool {
        match self {
            Self::Preview(Some(ticket), _) => {
                matches_view(thread, ticket.mode, ticket.service_tier.as_deref())
            }
            Self::Preview(None, _) => true,
            Self::Write(write) => matches_view(thread, write.mode, write.service_tier.as_deref()),
        }
    }
}

impl Request {
    pub(super) async fn check(self, socket: &Path) -> anyhow::Result<Step> {
        match self {
            Self::Preview(request, home) => {
                let grant = request.prepare;
                Ok(Step::Preview(preview(socket, request, &home).await?, grant))
            }
            Self::Save(ticket) => Ok(Step::Write(ticket.checked_write(socket).await?)),
        }
    }
}

fn active_thread<'a>(response: &'a Value, id: &str, model: &str) -> Option<&'a Value> {
    let thread = &response["thread"];
    (thread["id"] == id
        && thread["modelProvider"] == "openai"
        && thread["model"] == model
        && thread["status"]["type"] == "idle"
        && thread["canAcceptDirectInput"] == true
        && thread["parentThreadId"].is_null()
        && thread["attachedToThreadId"].is_null())
    .then_some(thread)
}

fn edits_for_model(
    target: &Model,
    offer: &model_trial::ModelTrial,
    mode: ModeKind,
    configured: Option<&ReasoningEffort>,
) -> Option<Vec<ConfigEdit>> {
    let (mut default, plan) = if mode == ModeKind::Plan {
        (offer.other_effort.clone(), Some(offer.effort.clone()))
    } else {
        (Some(offer.effort.clone()), offer.other_effort.clone())
    };
    if [default.as_ref(), plan.as_ref()]
        .into_iter()
        .flatten()
        .any(|effort| {
            !target
                .supported_reasoning_efforts
                .iter()
                .any(|o| &o.reasoning_effort == effort)
        })
    {
        return None;
    }
    if default == Some(ReasoningEffort::Ultra) {
        default = trials::ordinary_saved_effort(
            configured,
            &target.default_reasoning_effort,
            target
                .supported_reasoning_efforts
                .iter()
                .map(|option| &option.reasoning_effort),
        );
    }
    let mut edits = ConfigEdit::model_selection(&target.model, default.as_ref());
    if let Some(effort) = plan.filter(|p| *p != ReasoningEffort::Ultra) {
        edits.push(ConfigEdit {
            key_path: "plan_mode_reasoning_effort".into(),
            value: json!(effort),
            merge_strategy: MergeStrategy::Replace,
        });
    }
    Some(edits)
}

async fn choice(
    peer: &mut DaemonRpc,
    home: &Path,
    cwd: &Path,
    offer: &model_trial::ModelTrial,
    mode: ModeKind,
) -> anyhow::Result<Option<(DeviceChoice, Option<String>)>> {
    let Some(policy) = LaunchPolicy::for_saved_model(peer, home, cwd).await? else {
        return Ok(None);
    };
    let models = peer
        .read_catalog_pages(
            "model/list",
            json!({"modelProvider":"openai","includeHidden":true}),
        )
        .await?
        .into_iter()
        .map(serde_json::from_value::<Model>)
        .collect::<Result<Vec<_>, _>>()?;
    let Some(target) = trials::announced_model(&models) else {
        return Ok(None);
    };
    if target.model != trials::ASTRA
        || offer.target != target.model
        || offer.name != target.display_name
        || !trials::eligible(&models, &offer.source, chrono::Utc::now().timestamp())
        || !policy.compatible_saved_model(&models, target)?
    {
        return Ok(None);
    }
    let Some(edits) = edits_for_model(
        target,
        offer,
        mode,
        policy.config.config.model_reasoning_effort.as_ref(),
    ) else {
        return Ok(None);
    };
    let layer = policy.user_layer();
    let previous = edits
        .iter()
        .map(|edit| {
            layer
                .and_then(|l| l.config.get(&edit.key_path))
                .cloned()
                .unwrap_or(Value::Null)
        })
        .collect();
    let version = layer.map(|l| l.version.clone()).filter(|s| !s.is_empty());
    Ok(Some((
        DeviceChoice {
            account: policy.account_identity(),
            previous,
            edits,
        },
        version,
    )))
}

async fn preview(
    socket: &Path,
    request: PreviewRequest,
    home: &Path,
) -> anyhow::Result<Option<Ticket>> {
    let id = &request.thread_id;
    let mode = request.view.mode;
    let service_tier = request.view.service_tier.clone();
    let mut peer = DaemonRpc::new(socket, "codex_agents_web_model_default").await?;
    let reply = peer
        .call("thread/read", json!({"threadId":id,"includeTurns":false}))
        .await?;
    let Some(source) = reply["thread"]["model"].as_str() else {
        return Ok(None);
    };
    let Some(thread) = active_thread(&reply, id, source) else {
        return Ok(None);
    };
    let cwd = PathBuf::from(
        thread["cwd"]
            .as_str()
            .context("Missing session directory")?,
    );
    let Some(offer): Option<model_trial::ModelTrial> =
        serde_json::from_value(model_trial::read(socket, id, request.view, None).await?)?
    else {
        return Ok(None);
    };
    if offer.target != trials::ASTRA || offer.source != source {
        return Ok(None);
    }
    let Some((choice, _)) = choice(&mut peer, home, &cwd, &offer, mode).await? else {
        return Ok(None);
    };
    if request.prepare {
        let queue = peer
            .call("thread/queue/list", json!({"threadId":id,"limit":1}))
            .await?;
        if !queue["data"].as_array().is_some_and(Vec::is_empty) || !queue["nextCursor"].is_null() {
            return Ok(None);
        }
        let latest = peer
            .call("thread/read", json!({"threadId":id,"includeTurns":false}))
            .await?;
        let Some(live) = active_thread(&latest, id, source) else {
            return Ok(None);
        };
        if ["cwd", "reasoningEffort", "daybreakEnabled"]
            .iter()
            .any(|key| live[*key] != thread[*key])
        {
            return Ok(None);
        }
    }
    Ok(Some(Ticket {
        owner: request.thread_id,
        id: Uuid::new_v4(),
        offer,
        mode,
        service_tier,
        home: home.into(),
        cwd,
        choice,
    }))
}

impl Ticket {
    pub(super) fn response(&self, grant: bool) -> Value {
        if grant {
            json!({"offer":self.offer,"ticket":self.id})
        } else {
            json!({"offer":self.offer})
        }
    }

    async fn checked_write(self, socket: &Path) -> anyhow::Result<Write> {
        let mut peer = DaemonRpc::new(socket, "codex_agents_web_model_default").await?;
        let (current, version) = choice(&mut peer, &self.home, &self.cwd, &self.offer, self.mode)
            .await?
            .context("The model can no longer be saved as the default.")?;
        ensure!(
            current.account == self.choice.account && current.edits == self.choice.edits,
            "The account or model choices changed before saving."
        );
        let already_saved = current
            .previous
            .iter()
            .eq(current.edits.iter().map(|edit| &edit.value));
        ensure!(
            already_saved || current.previous == self.choice.previous,
            "The saved model preferences changed before saving."
        );
        let queue = peer
            .call(
                "thread/queue/list",
                json!({"threadId":self.owner,"limit":1}),
            )
            .await?;
        ensure!(
            queue["data"].as_array().is_some_and(Vec::is_empty) && queue["nextCursor"].is_null(),
            "The session queue changed."
        );
        let reply = peer
            .call(
                "thread/read",
                json!({"threadId":self.owner,"includeTurns":false}),
            )
            .await?;
        let thread = active_thread(&reply, &self.owner, &self.offer.target)
            .context("The selected session did not confirm the model change.")?;
        ensure!(
            thread["cwd"]
                .as_str()
                .is_some_and(|p| Path::new(p) == self.cwd)
                && thread["reasoningEffort"] == json!(self.offer.effort),
            "The session settings changed before saving."
        );
        let params = ConfigBatchWriteParams {
            edits: current.edits,
            file_path: None,
            expected_version: version,
            reload_user_config: true,
        };
        Ok(Write {
            peer,
            params: (!already_saved).then_some(params),
            mode: self.mode,
            service_tier: self.service_tier,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ReasoningEffort::High;
    use ReasoningEffort::Low;
    use ReasoningEffort::Ultra;

    fn target() -> Model {
        serde_json::from_value(json!({"id":trials::ASTRA,"model":trials::ASTRA,"displayName":"Astra","description":"Model","isDefault":false,"hidden":false,
            "defaultReasoningEffort":"low","supportedReasoningEfforts":[{"reasoningEffort":"low","description":"Brief"},{"reasoningEffort":"high","description":"Detailed"},{"reasoningEffort":"ultra","description":"Temporary"}]})).unwrap()
    }
    #[test]
    fn persisted_values_follow_default_and_plan_separately_and_keep_ultra_local() {
        let model = target();
        for (mode, active, other, normal, plan) in [
            (
                ModeKind::Default,
                Ultra,
                Some(Low),
                json!("high"),
                Some(json!("low")),
            ),
            (ModeKind::Default, Low, Some(Ultra), json!("low"), None),
            (
                ModeKind::Plan,
                High,
                Some(Low),
                json!("low"),
                Some(json!("high")),
            ),
            (ModeKind::Plan, Ultra, None, Value::Null, None),
            (ModeKind::Default, High, None, json!("high"), None),
        ] {
            let offer = model_trial::ModelTrial {
                source: "gpt-6.2-astra".into(),
                target: model.model.clone(),
                name: model.display_name.clone(),
                effort: active,
                other_effort: other,
            };
            let edits = edits_for_model(&model, &offer, mode, Some(&High)).unwrap();
            assert_eq!(edits[0].key_path, "model");
            assert_eq!(edits[0].value, json!(trials::ASTRA));
            assert_eq!(edits[1].key_path, "model_reasoning_effort");
            assert_eq!(edits[1].value, normal);
            assert_eq!(
                edits.get(2).map(|e| (e.key_path.as_str(), e.value.clone())),
                plan.map(|v| ("plan_mode_reasoning_effort", v))
            );
        }
    }
    #[test]
    fn preferences_accept_only_a_server_issued_identifier_on_the_selected_session() {
        use super::super::BrowserRequest;
        use super::super::BrowserTab;
        use super::super::client_message;
        use super::super::forward_daemon;
        let mut tab = BrowserTab {
            daemon_release: Some((0, 178, 0, true)),
            home: Some("/home/test".into()),
            ..Default::default()
        };
        let ask = |tab: &mut BrowserTab, method, params| {
            client_message(
                &json!({"id":2,"method":method,"params":params}).to_string(),
                tab,
                "/project",
            )
        };
        assert!(
            client_message(
                r#"{"id":1,"method":"thread/resume","params":{"threadId":"one"}}"#,
                &mut tab,
                "/project"
            )
            .is_ok()
        );
        forward_daemon(&json!({"id":1,"result":{"thread":{"id":"one","cwd":"/project","model":"gpt-6.2-astra","canAcceptDirectInput":true},"serviceTier":"default"}}).to_string(),&mut tab);
        for (mode, tier, allowed) in [
            ("default", "default", true),
            ("plan", "default", false),
            ("default", "priority", false),
        ] {
            let view = json!({"resumed":true,"mode":mode,"serviceTier":tier});
            assert_eq!(
                ask(
                    &mut tab,
                    "web/modelTrial/defaultPreview",
                    json!({"threadId":"one","view":view})
                )
                .is_ok(),
                allowed
            );
        }
        let id = Uuid::new_v4();
        tab.default_ticket = Some(Ticket {
            owner: "one".into(),
            id,
            offer: model_trial::ModelTrial {
                source: "gpt-6.2-astra".into(),
                target: trials::ASTRA.into(),
                name: "Astra".into(),
                effort: High,
                other_effort: None,
            },
            mode: ModeKind::Default,
            service_tier: Some("default".into()),
            home: "/home/test".into(),
            cwd: "/project".into(),
            choice: DeviceChoice {
                account: Value::Null,
                previous: Vec::new(),
                edits: Vec::new(),
            },
        });
        for params in [
            json!({"threadId":"two","ticket":id}),
            json!({"threadId":"one","ticket":Uuid::new_v4()}),
            json!({"threadId":"one","ticket":id,"filePath":"/other"}),
            json!({"threadId":"one","ticket":id,"edits":[]}),
        ] {
            assert!(ask(&mut tab, "web/modelTrial/saveDefault", params).is_err());
        }
        let current = json!({"threadId":"one","ticket":id});
        assert!(matches!(
            ask(&mut tab, "web/modelTrial/saveDefault", current.clone()),
            Ok(Some(BrowserRequest::ModelDefault(_, _, Request::Save(_))))
        ));
        assert!(ask(&mut tab, "web/modelTrial/saveDefault", current).is_err());
        for method in ["config/batchWrite", "config/value/write"] {
            assert!(ask(&mut tab, method, json!({})).is_err());
        }
    }
}
