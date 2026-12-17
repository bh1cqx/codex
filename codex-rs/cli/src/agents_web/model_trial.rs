//! Read a trial for the selected conversation from its daemon and provider catalog.
use super::DaemonRpc;
use super::service_tier_flags;
use anyhow::Context as _;
use anyhow::ensure;
use codex_app_server_protocol::Model;
use codex_features::Feature;
use codex_features::Features;
#[path = "model_trial/policy.rs"]
mod policy;
use policy::TrialCatalog;
use policy::TrialSession;
pub(super) use policy::TrialView;
use serde::Deserialize;
use serde_json::Value;
use serde_json::json;
use std::collections::HashSet;
use std::path::Path;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Request {
    pub(super) thread_id: String,
    pub(super) view: TrialView,
}

async fn read_pages(
    rpc: &mut DaemonRpc,
    method: &str,
    mut params: Value,
) -> anyhow::Result<Vec<Value>> {
    let mut values = Vec::new();
    let mut cursors = HashSet::new();
    params["limit"] = json!(100);
    loop {
        let mut page = rpc.call(method, params.clone()).await?;
        values.append(
            page["data"]
                .as_array_mut()
                .context("Missing catalog entries")?,
        );
        if page["nextCursor"].is_null() {
            return Ok(values);
        }
        let cursor = page["nextCursor"]
            .as_str()
            .context("Invalid catalog cursor")?;
        ensure!(
            !cursor.is_empty() && cursors.insert(cursor.to_owned()),
            "Invalid or repeated catalog cursor"
        );
        params["cursor"] = json!(cursor);
    }
}

pub(super) async fn read(socket: &Path, id: &str, view: TrialView) -> anyhow::Result<Value> {
    let mut rpc = DaemonRpc::new(socket, "codex_agents_web_model_trial").await?;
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
    let models = read_pages(
        &mut rpc,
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
    let cwd = thread["cwd"]
        .as_str()
        .context("Missing session directory")?;
    let config = rpc
        .call("config/read", json!({"cwd":cwd,"includeLayers":false}))
        .await?;
    let config = serde_json::from_value(config["config"].clone())?;
    let flags = read_pages(&mut rpc, "experimentalFeature/list", json!({"threadId":id})).await?;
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
    Ok(serde_json::to_value(catalog.offer(
        session,
        view,
        &config,
        &features,
        chrono::Utc::now().timestamp(),
    ))?)
}
