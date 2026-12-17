//! Catalog-backed, per-thread model trials for the local browser console.
use codex_app_server_protocol::Config;
use codex_app_server_protocol::Model;
use codex_features::Feature;
use codex_features::Features;
use codex_protocol::config_types::ModeKind;
use codex_protocol::config_types::ServiceTier;
use codex_protocol::openai_models::ModelAccessPrograms;
use codex_protocol::openai_models::ReasoningEffort;
use codex_protocol::openai_models::trials as target;
use serde::Deserialize;
use serde::Serialize;

/// The active tab owns the distinction between a newly created and a resumed conversation.
#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TrialView {
    pub resumed: bool,
    pub mode: ModeKind,
    pub service_tier: Option<String>,
    pub default_effort: Option<ReasoningEffort>,
    pub plan_effort: Option<ReasoningEffort>,
}

#[derive(Clone, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ModelTrial {
    pub source: String,
    pub target: String,
    pub name: String,
    pub effort: ReasoningEffort,
    pub other_effort: Option<ReasoningEffort>,
}

pub struct TrialSession<'a> {
    pub model: &'a str,
    pub provider: &'a str,
    pub effort: Option<ReasoningEffort>,
    pub daybreak: bool,
    pub authenticated: bool,
    pub plan_preset: Option<Option<ReasoningEffort>>,
}

pub enum TrialContext {
    Invitation(i64),
    Restore,
}

pub struct TrialCatalog(Vec<Model>);

impl TrialCatalog {
    pub fn from_models(models: Vec<Model>) -> Option<Self> {
        target::announced_model(&models)?;
        Some(Self(models))
    }

    pub fn offer(
        &self,
        session: TrialSession<'_>,
        view: TrialView,
        config: &Config,
        features: &Features,
        context: TrialContext,
    ) -> Option<ModelTrial> {
        let models = &self.0;
        let target = target::announced_model(models)?;
        let source = session.model;
        if target.model == source || (view.resumed && source.ends_with("-sol")) {
            return None;
        }
        match context {
            TrialContext::Restore
                if !view.resumed
                    || target.model != target::ASTRA
                    || !target::older_astra(source) =>
            {
                return None;
            }
            TrialContext::Invitation(now)
                if (target.model == target::ASTRA && !target::eligible(models, source, now))
                    || config
                        .additional
                        .get("tui")
                        .and_then(|t| t["show_tooltips"].as_bool())
                        == Some(false) =>
            {
                return None;
            }
            _ => {}
        }

        let programs: Option<ModelAccessPrograms> =
            target.available_access_programs.clone().map(Into::into);
        let supports_daybreak = programs
            .as_ref()
            .and_then(ModelAccessPrograms::daybreak)
            .is_some();
        if session.daybreak && !supports_daybreak {
            return None;
        }
        if programs
            .as_ref()
            .is_some_and(|p| p.standard().is_none() && p.daybreak().is_some())
        {
            let provider = config
                .additional
                .get("model_providers")
                .and_then(|p| p.get(session.provider));
            let allowed = match provider {
                Some(provider) => {
                    let settings: codex_config::config_toml::ConfigToml = serde_json::from_value(
                        serde_json::json!({"model_providers":{(session.provider):provider}}),
                    )
                    .ok()?;
                    let provider = settings.model_providers.get(session.provider)?;
                    provider.supports_cyber_access_programs(session.provider)
                        && (provider.has_command_auth() || session.authenticated)
                }
                None => session.provider == "openai" && session.authenticated,
            };
            if !session.daybreak || !features.enabled(Feature::CliDaybreak) || !allowed {
                return None;
            }
        }
        let opt_out = config
            .additional
            .get("notice")
            .and_then(|n| n["fast_default_opt_out"].as_bool());
        let configured = view
            .service_tier
            .as_deref()
            .map(|id| ServiceTier::from_request_value(id).map_or(id, |tier| tier.request_value()));
        let configured = target::configured_service_tier(configured, opt_out);
        let tier = |id: &str| {
            target::effective_service_tier(
                configured.clone(),
                models.iter().find(|m| m.model == id),
                |t| features.service_tier_enabled(t),
            )
        };
        if tier(source) != tier(&target.model) {
            return None;
        }
        let configured_plan = config.additional.get("plan_mode_reasoning_effort");
        let configured_plan = match configured_plan {
            Some(value) => serde_json::from_value(value.clone()).ok()?,
            None => None,
        };
        let modes = target::ModeEfforts {
            mode: view.mode,
            current: session.effort,
            default: view
                .default_effort
                .or_else(|| config.model_reasoning_effort.clone()),
            plan: view.plan_effort.or(configured_plan),
            plan_preset: session.plan_preset,
        };
        let (effort, other_effort) = modes.for_trial(models, source, target, view.resumed)?;
        Some(ModelTrial {
            source: source.to_string(),
            target: target.model.clone(),
            name: target.display_name.clone(),
            effort,
            other_effort,
        })
    }
}

#[cfg(test)]
#[path = "policy_tests.rs"]
mod tests;
