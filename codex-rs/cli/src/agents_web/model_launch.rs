//! Select optional launch overrides from the daemon's account, catalog and configuration.
use super::DaemonRpc;
use codex_app_server_protocol::Config;
use codex_app_server_protocol::ConfigLayer;
use codex_app_server_protocol::ConfigLayerSource;
use codex_app_server_protocol::ConfigReadResponse;
use codex_app_server_protocol::ConfigRequirements;
use codex_app_server_protocol::ConfigRequirementsReadResponse;
use codex_app_server_protocol::Model;
use codex_config::config_toml::ConfigToml;
use codex_features::Feature;
use codex_features::FeatureConfigSource;
use codex_features::Features;
use codex_protocol::account::PlanType;
use codex_protocol::config_types::ServiceTier;
use codex_protocol::openai_models::ReasoningEffort;
use codex_protocol::openai_models::trials;
use serde_json::Value;
use serde_json::json;
use std::path::Path;
use std::time::Duration;
use tokio::sync::Semaphore;

pub(super) struct Choice {
    model: String,
    effort: ReasoningEffort,
}

impl Choice {
    pub(super) fn apply(self, params: &mut Value) {
        params["model"] = json!(self.model);
        params["config"]["model_reasoning_effort"] = json!(self.effort);
    }
}

fn builtin_route(provider: Option<&Value>) -> bool {
    let Some(provider) = provider else {
        return true;
    };
    let Ok(config) =
        serde_json::from_value::<ConfigToml>(json!({"model_providers":{"openai":provider}}))
    else {
        return false;
    };
    config
        .model_providers
        .get("openai")
        .is_some_and(|p| p.is_openai() && p.base_url.is_none())
}

fn allows_launch(config: &ConfigReadResponse) -> bool {
    let settings = &config.config;
    settings.has_builtin_launch_catalog("openai")
        && builtin_route(
            settings
                .additional
                .get("model_providers")
                .and_then(|p| p.get("openai")),
        )
        && config.layers.as_ref().is_some_and(|layers| {
            layers
                .iter()
                .filter(|l| l.disabled_reason.is_none())
                .all(|layer| {
                    layer.config.is_object()
                        && match &layer.name {
                            ConfigLayerSource::User { profile: None, .. } => true,
                            ConfigLayerSource::User {
                                profile: Some(_), ..
                            } => false,
                            _ => [
                                "model",
                                "model_reasoning_effort",
                                "plan_mode_reasoning_effort",
                            ]
                            .iter()
                            .all(|key| layer.config.get(*key).is_none()),
                        }
                })
        })
}

fn managed_allows_launch(policy: &ConfigRequirements) -> bool {
    policy
        .model_provider
        .as_deref()
        .is_none_or(|id| id == "openai")
        && policy
            .allowed_model_providers
            .as_ref()
            .is_none_or(|ids| ids.iter().any(|id| id == "openai"))
        && builtin_route(
            policy
                .model_providers
                .as_ref()
                .and_then(|p| p.get("openai")),
        )
        && !policy.protects_model_launch(trials::ASTRA)
}

fn declined_upgrade(config: &Config, source: &str) -> bool {
    config
        .additional
        .get("notice")
        .and_then(|n| n["model_migrations"].get(source))
        .and_then(Value::as_str)
        == Some(trials::ASTRA)
}

fn launch_features(
    cfg: &Config,
    policy: &ConfigRequirementsReadResponse,
) -> anyhow::Result<Features> {
    let extra = &cfg.additional;
    let configured = extra
        .get("features")
        .filter(|v| !v.is_null())
        .cloned()
        .map(serde_json::from_value)
        .transpose()?;
    let mut features = Features::from_sources(
        FeatureConfigSource {
            features: configured.as_ref(),
            ..Default::default()
        },
        Default::default(),
        Default::default(),
    );
    if let Some(flags) = policy
        .requirements
        .as_ref()
        .and_then(|p| p.feature_requirements.as_ref())
    {
        for (key, feature) in [
            ("fast_mode", Feature::FastMode),
            ("ultrafast_mode", Feature::UltrafastMode),
            ("cli_daybreak", Feature::CliDaybreak),
        ] {
            if let Some(enabled) = flags.get(key) {
                features.set_enabled(feature, *enabled);
            }
        }
        if policy.supports_independent_speed_modes != Some(true)
            && flags.get("fast_mode") == Some(&false)
        {
            features.disable(Feature::UltrafastMode);
        }
    }
    Ok(features)
}

/// Device defaults must also be safe after temporary speed and access overrides disappear.
fn temporary_routing(config: &ConfigReadResponse) -> bool {
    config.layers.as_ref().is_none_or(|layers| {
        layers
            .iter()
            .filter(|l| l.disabled_reason.is_none())
            .any(|layer| {
                !matches!(layer.name, ConfigLayerSource::User { profile: None, .. })
                    && [
                        "service_tier",
                        "notice.fast_default_opt_out",
                        "daybreak",
                        "features.fast_mode",
                        "features.ultrafast_mode",
                        "features.cli_daybreak",
                    ]
                    .iter()
                    .any(|key| {
                        key.split('.')
                            .try_fold(&layer.config, |value, key| value.get(key))
                            .is_some()
                    })
            })
    })
}

fn choose(
    plan: PlanType,
    config: &ConfigReadResponse,
    policy: &ConfigRequirementsReadResponse,
    catalog: &[Model],
) -> anyhow::Result<Option<Choice>> {
    let cfg = &config.config;
    let extra = &cfg.additional;
    let notice = extra.get("notice");
    let source = cfg.model.as_deref();
    let declined = source.is_some_and(|id| declined_upgrade(cfg, id));
    let plan_effort: Option<ReasoningEffort> = serde_json::from_value(
        extra
            .get("plan_mode_reasoning_effort")
            .cloned()
            .unwrap_or(Value::Null),
    )?;
    let Some((target, effort)) = trials::new_chat_model(
        catalog,
        Some(plan),
        source,
        cfg.model_reasoning_effort.clone(),
        plan_effort.as_ref(),
        declined,
    ) else {
        return Ok(None);
    };
    let features = launch_features(cfg, policy)?;
    let tier = cfg
        .service_tier
        .as_deref()
        .map(|id| ServiceTier::from_request_value(id).map_or(id, |t| t.request_value()));
    let routing = trials::LaunchRouting {
        source,
        tier,
        fast_default_opt_out: notice.and_then(|n| n["fast_default_opt_out"].as_bool()),
        daybreak_configured: extra
            .get("daybreak")
            .and_then(Value::as_bool)
            .unwrap_or(false),
        daybreak_feature: features.enabled(Feature::CliDaybreak),
        saving_for: None,
    };
    let programs = target.available_access_programs.clone().map(Into::into);
    Ok(routing
        .compatible(catalog, target, programs.as_ref(), |id| {
            features.service_tier_enabled(id)
        })
        .then(|| Choice {
            model: target.model.clone(),
            effort,
        }))
}

async fn read_config(rpc: &mut DaemonRpc, cwd: &Path) -> anyhow::Result<ConfigReadResponse> {
    Ok(serde_json::from_value(
        rpc.call("config/read", json!({"cwd":cwd,"includeLayers":true}))
            .await?,
    )?)
}

#[derive(PartialEq)]
pub(super) struct LaunchPolicy {
    account: Value,
    plan: PlanType,
    requirements: ConfigRequirementsReadResponse,
    pub(super) config: ConfigReadResponse,
}

impl LaunchPolicy {
    pub(super) async fn read(
        rpc: &mut DaemonRpc,
        home: &Path,
        cwd: &Path,
        previous: Option<&Self>,
    ) -> anyhow::Result<Option<Self>> {
        let account = rpc
            .call("account/read", json!({"refreshToken":false}))
            .await?;
        if account["account"]["type"] != "chatgpt"
            || previous.is_some_and(|p| {
                p.account["account"] != account["account"]
                    || p.account["userId"] != account["userId"]
            })
        {
            return Ok(None);
        }
        let plan: PlanType = serde_json::from_value(account["account"]["planType"].clone())?;
        if !(trials::consumer_or_business(plan) || plan.is_workspace_account()) {
            return Ok(None);
        }
        let requirements: ConfigRequirementsReadResponse =
            serde_json::from_value(rpc.call("configRequirements/read", Value::Null).await?)?;
        if requirements
            .requirements
            .as_ref()
            .is_some_and(|p| !managed_allows_launch(p))
        {
            return Ok(None);
        }
        if home != cwd && !allows_launch(&read_config(rpc, home).await?) {
            return Ok(None);
        }
        let config = read_config(rpc, cwd).await?;
        Ok(allows_launch(&config).then_some(Self {
            account,
            plan,
            requirements,
            config,
        }))
    }

    pub(super) async fn for_saved_model(
        rpc: &mut DaemonRpc,
        home: &Path,
        cwd: &Path,
    ) -> anyhow::Result<Option<Self>> {
        let Some(policy) = Self::read(rpc, home, cwd, None).await? else {
            return Ok(None);
        };
        if policy
            .requirements
            .requirements
            .as_ref()
            .and_then(|r| r.models.as_ref())
            .and_then(|m| m.new_thread.as_ref())
            .is_some()
            || temporary_routing(&policy.config)
            || home != cwd && temporary_routing(&read_config(rpc, home).await?)
        {
            return Ok(None);
        }
        Ok(Some(policy))
    }

    pub(super) fn account_identity(&self) -> Value {
        json!({"account":self.account["account"],"userId":self.account["userId"]})
    }

    pub(super) fn user_layer(&self) -> Option<&ConfigLayer> {
        self.config.layers.as_ref()?.iter().find(|l| {
            l.disabled_reason.is_none()
                && matches!(l.name, ConfigLayerSource::User { profile: None, .. })
        })
    }

    pub(super) fn compatible_saved_model(
        &self,
        catalog: &[Model],
        target: &Model,
    ) -> anyhow::Result<bool> {
        let user = self.user_layer().map(|l| &l.config);
        let saved = |key: &str| user.and_then(|v| v.get(key)).and_then(Value::as_str);
        let cfg = &self.config.config;
        let features = launch_features(cfg, &self.requirements)?;
        let tier = saved("service_tier")
            .map(|id| ServiceTier::from_request_value(id).map_or(id, |tier| tier.request_value()));
        let routing = trials::LaunchRouting {
            source: saved("model"),
            tier,
            saving_for: Some(self.plan),
            fast_default_opt_out: cfg
                .additional
                .get("notice")
                .and_then(|n| n["fast_default_opt_out"].as_bool()),
            daybreak_configured: cfg
                .additional
                .get("daybreak")
                .and_then(Value::as_bool)
                .unwrap_or(false),
            daybreak_feature: features.enabled(Feature::CliDaybreak),
        };
        let programs = target.available_access_programs.clone().map(Into::into);
        Ok(
            routing.compatible(catalog, target, programs.as_ref(), |id| {
                features.service_tier_enabled(id)
            }),
        )
    }

    pub(super) fn allows_restore(&self, source: &str) -> bool {
        trials::consumer_or_business(self.plan) && !declined_upgrade(&self.config.config, source)
    }
}

async fn discover(socket: &Path, home: &Path, cwd: &Path) -> anyhow::Result<Option<Choice>> {
    let mut rpc = DaemonRpc::new(socket, "codex_agents_web_model_launch").await?;
    let Some(policy) = LaunchPolicy::read(&mut rpc, home, cwd, None).await? else {
        return Ok(None);
    };
    let rows = rpc
        .read_catalog_pages(
            "model/list",
            json!({"modelProvider":"openai","includeHidden":true}),
        )
        .await?;
    let models = rows
        .into_iter()
        .map(serde_json::from_value::<Model>)
        .collect::<Result<Vec<_>, _>>()?;
    if choose(policy.plan, &policy.config, &policy.requirements, &models)?.is_none() {
        return Ok(None);
    }
    // A project or user preference can change while the catalog is being read.
    let Some(latest) = LaunchPolicy::read(&mut rpc, home, cwd, Some(&policy)).await? else {
        return Ok(None);
    };
    choose(latest.plan, &latest.config, &latest.requirements, &models)
}

pub(super) async fn for_start(
    socket: &Path,
    home: Option<&Path>,
    cwd: &str,
    slots: &Semaphore,
) -> Option<Choice> {
    let home = home?;
    tokio::time::timeout(Duration::from_secs(2), async {
        let _slot = slots.acquire().await.ok()?;
        discover(socket, home, Path::new(cwd)).await.ok().flatten()
    })
    .await
    .ok()
    .flatten()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn config(settings: Value, layers: Option<Vec<Value>>) -> ConfigReadResponse {
        serde_json::from_value(json!({"config":settings,"origins":{},"layers":layers})).unwrap()
    }
    fn layer(name: Value, settings: Value) -> Value {
        json!({"name":name,"version":"fixture","config":settings})
    }
    fn model(id: &str) -> Model {
        serde_json::from_value(json!({
            "id":id,"model":id,"displayName":id,"description":"Model","isDefault":id=="gpt-6.2-sol","hidden":false,
            "defaultReasoningEffort":"low","supportedReasoningEfforts":[
                {"reasoningEffort":"low","description":"Short"},{"reasoningEffort":"medium","description":"Normal"},{"reasoningEffort":"high","description":"Detailed"}]
        })).unwrap()
    }

    #[test]
    fn only_enabled_layers_owning_model_or_effort_block_the_builtin_launch() {
        let user = json!({"type":"user","file":"/home/test/config.toml","profile":null});
        let project = json!({"type":"project","dotCodexFolder":"/work/project/.codex"});
        let regular = layer(
            user.clone(),
            json!({"model":"gpt-6.2-astra","model_reasoning_effort":"high"}),
        );
        assert!(allows_launch(&config(
            json!({}),
            Some(vec![regular.clone()])
        )));
        assert!(!allows_launch(&config(json!({}), None)));
        for key in [
            "model",
            "model_reasoning_effort",
            "plan_mode_reasoning_effort",
        ] {
            let mut pinned = layer(project.clone(), json!({(key):"chosen"}));
            assert!(!allows_launch(&config(
                json!({}),
                Some(vec![regular.clone(), pinned.clone()])
            )));
            pinned["disabledReason"] = json!("Project is not trusted");
            assert!(allows_launch(&config(
                json!({}),
                Some(vec![regular.clone(), pinned])
            )));
        }
        assert!(!allows_launch(&config(
            json!({}),
            Some(vec![layer(
                json!({"profile":"selected","type":"user","file":"/home/test/selected.config.toml"}),
                json!({})
            )])
        )));
        for explicit in [
            json!({"model_provider":"sample"}),
            json!({"openai_base_url":"https://example.test"}),
            json!({"model_catalog_json":"/models.json"}),
            json!({"model_providers":{"openai":{"name":"Custom","base_url":"https://example.test"}}}),
        ] {
            assert!(!allows_launch(&config(
                explicit,
                Some(vec![regular.clone()])
            )));
        }
    }

    #[test]
    fn saved_defaults_recheck_temporary_routing_in_enabled_non_user_layers() {
        let user = json!({"type":"user","file":"/home/test/config.toml","profile":null});
        let flags = json!({"type":"sessionFlags"});
        for values in [
            json!({"service_tier":"default"}),
            json!({"daybreak":false}),
            json!({"notice":{"fast_default_opt_out":true}}),
            json!({"features":{"fast_mode":true}}),
            json!({"features":{"ultrafast_mode":false}}),
            json!({"features":{"cli_daybreak":false}}),
        ] {
            let ordinary = config(
                values.clone(),
                Some(vec![layer(user.clone(), values.clone())]),
            );
            assert!(!temporary_routing(&ordinary));
            let mut pinned = layer(flags.clone(), values);
            assert!(temporary_routing(&config(
                json!({}),
                Some(vec![pinned.clone()])
            )));
            pinned["disabledReason"] = json!("Disabled layer");
            assert!(!temporary_routing(&config(json!({}), Some(vec![pinned]))));
        }
    }

    #[test]
    fn managed_defaults_catalog_and_required_review_take_precedence() {
        for (input, allowed) in [
            (json!({}), true),
            (json!({"modelProvider":"sample"}), false),
            (json!({"allowedModelProviders":["sample"]}), false),
            (
                json!({"models":{"newThread":{"model":"prescribed"}}}),
                false,
            ),
            (
                json!({"models":{"newThread":{"modelReasoningEffort":"high"}}}),
                false,
            ),
            (
                json!({"autoReview":{"requiredOnModels":[trials::ASTRA]}}),
                false,
            ),
            (
                json!({"autoReview":{"requiredOnModels":["different"]}}),
                true,
            ),
        ] {
            assert_eq!(
                managed_allows_launch(&serde_json::from_value(input).unwrap()),
                allowed
            );
        }
    }

    #[test]
    fn launch_selects_compatible_efforts_and_preserves_the_start_parameters() {
        let old = "gpt-6.2-astra";
        let sol = "gpt-6.2-sol";
        let catalog = vec![model(sol), model(old), model(trials::ASTRA)];
        let policy = serde_json::from_value(json!({"requirements":null})).unwrap();
        for (plan, settings, expected) in [
            (PlanType::Plus, json!({}), Some((trials::ASTRA, "low"))),
            (
                PlanType::Business,
                json!({"model_reasoning_effort":"high"}),
                Some((trials::ASTRA, "high")),
            ),
            (PlanType::Enterprise, json!({}), Some((sol, "medium"))),
            (
                PlanType::Plus,
                json!({"model":old,"model_reasoning_effort":"high"}),
                Some((trials::ASTRA, "high")),
            ),
            (
                PlanType::Plus,
                json!({"model":old,"notice":{"model_migrations":{(old):trials::ASTRA}}}),
                None,
            ),
            (PlanType::Plus, json!({"model":"other"}), None),
            (
                PlanType::Plus,
                json!({"plan_mode_reasoning_effort":"max"}),
                None,
            ),
        ] {
            let choice = choose(plan, &config(settings, Some(vec![])), &policy, &catalog).unwrap();
            assert_eq!(
                choice
                    .as_ref()
                    .map(|c| (c.model.as_str(), c.effort.as_str())),
                expected
            );
            if let Some(choice) = choice {
                let mut params = json!({"cwd":"/project","projectId":"one","config":{"model_reasoning_summary":"concise"}});
                choice.apply(&mut params);
                assert_eq!(
                    params,
                    json!({"cwd":"/project","projectId":"one","model":expected.unwrap().0,
                    "config":{"model_reasoning_summary":"concise","model_reasoning_effort":expected.unwrap().1}})
                );
            }
        }
    }
}
