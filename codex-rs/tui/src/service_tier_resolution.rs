//! Resolve session and launch service tiers against client preferences and the server catalog.

use codex_features::Feature;
use codex_features::Features;
use codex_protocol::config_types::SERVICE_TIER_DEFAULT_REQUEST_VALUE;
use codex_protocol::config_types::ServiceTier;
use codex_protocol::openai_models::ModelPreset;

/// Server speed requirements apply to subsequent model lists on this connection too.
#[derive(Clone, Copy, Default)]
pub(crate) struct ServerServiceTiers {
    fast_disabled: bool,
    ultrafast_disabled: bool,
}

impl ServerServiceTiers {
    pub(crate) fn from_requirements(
        response: &codex_app_server_protocol::ConfigRequirementsReadResponse,
    ) -> Self {
        let Some(features) = response
            .requirements
            .as_ref()
            .and_then(|requirements| requirements.feature_requirements.as_ref())
        else {
            return Self::default();
        };
        let fast_disabled = features.get("fast_mode") == Some(&false);
        // Older servers enforce Ultra Fast through their shared Fast mode gate.
        let ultrafast_disabled = features.get("ultrafast_mode") == Some(&false)
            || (response.supports_independent_speed_modes != Some(true) && fast_disabled);
        Self {
            fast_disabled,
            ultrafast_disabled,
        }
    }

    pub(crate) fn constrain(self, models: &mut [ModelPreset]) {
        if !self.fast_disabled && !self.ultrafast_disabled {
            return;
        }
        let disabled = |tier: &str| match tier {
            "flex" => false,
            "ultrafast" => self.ultrafast_disabled,
            _ => self.fast_disabled,
        };
        for model in models {
            model.service_tiers.retain(|tier| !disabled(&tier.id));
            if model.default_service_tier.as_deref().is_some_and(disabled) {
                model.default_service_tier = None;
            }
        }
    }
}

pub(crate) use codex_protocol::openai_models::trials::configured_service_tier;

/// Without a selected model, keep omission and an explicit reset distinct.
pub(crate) fn launch_service_tier(
    tier: Option<Option<String>>,
    fast_default_opt_out: Option<bool>,
    features: &Features,
) -> Option<Option<String>> {
    tier.filter(|tier| {
        tier.as_deref().is_none_or(|tier| {
            tier == SERVICE_TIER_DEFAULT_REQUEST_VALUE || features.service_tier_enabled(tier)
        })
    })
    .or_else(|| configured_service_tier(/*tier*/ None, fast_default_opt_out).map(Some))
}

pub(crate) fn effective_service_tier(
    tier: Option<&str>,
    fast_default_opt_out: Option<bool>,
    features: &Features,
    model: &str,
    models: &[ModelPreset],
) -> Option<String> {
    codex_protocol::openai_models::trials::effective_service_tier(
        configured_service_tier(tier, fast_default_opt_out),
        models.iter().find(|preset| preset.model == model),
        |tier| features.service_tier_enabled(tier),
    )
}

pub(crate) fn service_tier_update_for_core(
    tier: Option<&str>,
    fast_default_opt_out: Option<bool>,
    features: &Features,
    model: &str,
    models: &[ModelPreset],
) -> Option<Option<String>> {
    let effective = effective_service_tier(tier, fast_default_opt_out, features, model, models);
    if let Some(service_tier) = effective {
        return Some(Some(service_tier));
    }

    if !features.enabled(Feature::FastMode) && !features.enabled(Feature::UltrafastMode) {
        return None;
    }

    if !models.iter().any(|preset| preset.model == model) {
        return None;
    }

    Some(Some(SERVICE_TIER_DEFAULT_REQUEST_VALUE.to_string()))
}

pub(crate) fn normalize_tier(tier: &str) -> String {
    ServiceTier::from_request_value(tier)
        .map_or_else(|| tier.to_owned(), |tier| tier.request_value().to_owned())
}
