//! Read a trial for the selected conversation from its daemon and provider catalog.
use super::DaemonRpc;
use super::context::owned_rollout;
use super::model_launch::LaunchPolicy;
use super::service_tier_flags;
use anyhow::Context as _;
use codex_app_server_protocol::Model;
use codex_features::Feature;
use codex_features::Features;
use codex_protocol::ThreadId;
use codex_protocol::openai_models::trials;
#[path = "model_trial/policy.rs"]
mod policy;
pub(super) use policy::ModelTrial;
use policy::TrialCatalog;
use policy::TrialContext;
use policy::TrialSession;
pub(super) use policy::TrialView;
use serde::Deserialize;
use serde_json::Value;
use serde_json::json;
use std::path::Path;
use std::path::PathBuf;
use std::time::Duration;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Request {
    pub(super) thread_id: String,
    pub(super) view: TrialView,
}

pub(super) async fn read(
    socket: &Path,
    id: &str,
    view: TrialView,
    restore_home: Option<&Path>,
) -> anyhow::Result<Value> {
    let client = if restore_home.is_some() {
        "codex_agents_web_model_restore"
    } else {
        "codex_agents_web_model_trial"
    };
    let mut rpc = DaemonRpc::new(socket, client).await?;
    let response = rpc
        .call("thread/read", json!({"threadId":id,"includeTurns":false}))
        .await?;
    let thread = &response["thread"];
    if thread["id"].as_str() != Some(id)
        || thread["status"]["type"] != "idle"
        || thread["canAcceptDirectInput"] != true
        || !thread["parentThreadId"].is_null()
        || !thread["attachedToThreadId"].is_null()
    {
        return Ok(Value::Null);
    }
    let Some(model) = thread["model"].as_str() else {
        return Ok(Value::Null);
    };
    let provider = thread["modelProvider"]
        .as_str()
        .context("Missing model provider")?;
    let cwd = thread["cwd"].as_str();
    let restore = if let Some(home) = restore_home {
        if !view.resumed || provider != "openai" || !trials::older_astra(model) {
            return Ok(Value::Null);
        }
        let Some(policy) = LaunchPolicy::read(
            &mut rpc,
            home,
            Path::new(cwd.context("Missing session directory")?),
            None,
        )
        .await?
        .filter(|p| p.allows_restore(model)) else {
            return Ok(Value::Null);
        };
        Some((home, policy))
    } else {
        None
    };
    let models = rpc
        .read_catalog_pages(
            "model/list",
            json!({"modelProvider":provider,"includeHidden":true}),
        )
        .await?;
    let models = models
        .into_iter()
        .map(serde_json::from_value::<Model>)
        .collect::<Result<_, _>>()?;
    let Some(catalog) = TrialCatalog::from_models(models) else {
        return Ok(Value::Null);
    };
    let manual_config;
    let config = match &restore {
        Some((_, policy)) => &policy.config.config,
        None => {
            let cwd = cwd.context("Missing session directory")?;
            let response = rpc
                .call("config/read", json!({"cwd":cwd,"includeLayers":false}))
                .await?;
            manual_config = serde_json::from_value(response["config"].clone())?;
            &manual_config
        }
    };
    let flags = rpc
        .read_catalog_pages("experimentalFeature/list", json!({"threadId":id}))
        .await?;
    let tiers = service_tier_flags(&flags)?;
    let mut features = Features::with_defaults();
    features.set_enabled(Feature::FastMode, tiers["fast"] == true);
    features.set_enabled(Feature::UltrafastMode, tiers["ultrafast"] == true);
    features.set_enabled(
        Feature::CliDaybreak,
        flags
            .iter()
            .any(|f| f["name"] == "cli_daybreak" && f["enabled"] == true),
    );
    let modes = rpc.call("collaborationMode/list", json!({})).await?;
    let plan_preset = modes["data"]
        .as_array()
        .context("Missing collaboration modes")?
        .iter()
        .find(|m| m["mode"] == "plan")
        .and_then(|m| m.get("reasoning_effort"))
        .cloned()
        .map(serde_json::from_value)
        .transpose()?;
    let daybreak = thread["daybreakEnabled"] == true;
    let authenticated = if daybreak {
        let account = rpc
            .call("account/read", json!({"refreshToken":false}))
            .await?;
        matches!(
            account["account"]["type"].as_str(),
            Some("apiKey" | "chatgpt")
        )
    } else {
        false
    };
    let session = TrialSession {
        model,
        provider,
        daybreak,
        authenticated,
        effort: serde_json::from_value(thread["reasoningEffort"].clone())?,
        plan_preset,
    };
    let context = if restore.is_some() {
        TrialContext::Restore
    } else {
        TrialContext::Invitation(chrono::Utc::now().timestamp())
    };
    let Some(offer) = catalog.offer(session, view, config, &features, context) else {
        return Ok(Value::Null);
    };
    match restore {
        Some((home, policy)) => check_restore(&mut rpc, thread, home, &policy, offer).await,
        None => Ok(serde_json::to_value(offer)?),
    }
}

/// Keep an explicit switch back, even if neither model sent a turn.
async fn check_restore(
    rpc: &mut DaemonRpc,
    thread: &Value,
    home: &Path,
    policy: &LaunchPolicy,
    offer: ModelTrial,
) -> anyhow::Result<Value> {
    let id = thread["id"].as_str().context("Missing thread ID")?;
    let owner = ThreadId::from_string(id)?;
    let Some(path) = thread["path"].as_str().map(PathBuf::from) else {
        return Ok(Value::Null);
    };
    let directory = home.to_owned();
    let history = tokio::task::spawn_blocking(move || {
        let stored = owned_rollout(&directory, &path, owner)?;
        codex_rollout::recorded_model_selection(&stored, owner, trials::ASTRA)
    });
    let Ok(Ok(Some(tried))) = tokio::time::timeout(Duration::from_millis(250), history).await
    else {
        return Ok(Value::Null);
    };
    let cwd = thread["cwd"]
        .as_str()
        .context("Missing session directory")?;
    if LaunchPolicy::read(rpc, home, Path::new(cwd), Some(policy))
        .await?
        .as_ref()
        != Some(policy)
    {
        return Ok(Value::Null);
    }
    let queue = rpc
        .call("thread/queue/list", json!({"threadId":id,"limit":1}))
        .await?;
    let live = rpc
        .call("thread/read", json!({"threadId":id,"includeTurns":false}))
        .await?;
    let latest = &live["thread"];
    if !queue["data"].as_array().is_some_and(Vec::is_empty)
        || !queue["nextCursor"].is_null()
        || latest["status"]["type"] != "idle"
        || [
            "id",
            "cwd",
            "path",
            "model",
            "modelProvider",
            "reasoningEffort",
            "daybreakEnabled",
            "canAcceptDirectInput",
            "attachedToThreadId",
            "parentThreadId",
        ]
        .iter()
        .any(|key| latest[*key] != thread[*key])
    {
        return Ok(Value::Null);
    }
    if tried {
        return Ok(json!({"action":"keep"}));
    }
    Ok(json!({"action":"upgrade","offer":offer}))
}
