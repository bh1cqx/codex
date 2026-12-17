//! Catalog rules shared by clients that offer a model change for one conversation.
use super::ModelPreset;
use super::ReasoningEffort;
use crate::config_types::ModeKind;
use crate::config_types::SERVICE_TIER_DEFAULT_REQUEST_VALUE;

pub struct TrialDetails<'a> {
    pub id: &'a str,
    pub display_name: &'a str,
    pub visible: bool,
    pub is_default: bool,
    pub has_upgrade: bool,
    pub has_announcement: bool,
    pub specialized: bool,
    pub default_effort: &'a ReasoningEffort,
    pub default_tier: Option<&'a str>,
}

/// Both the core preset and the app-server catalog carry the same model-selection fields.
pub trait TrialModel {
    fn trial_details(&self) -> TrialDetails<'_>;
    fn effort_named(&self, name: &str) -> Option<ReasoningEffort>;
    fn offers_tier(&self, id: &str) -> bool;
}

impl TrialModel for ModelPreset {
    fn trial_details(&self) -> TrialDetails<'_> {
        TrialDetails {
            id: &self.model,
            display_name: &self.display_name,
            visible: self.show_in_picker,
            is_default: self.is_default,
            has_upgrade: self.upgrade.is_some(),
            has_announcement: self.availability_nux.is_some(),
            specialized: self.model_specialty.is_some(),
            default_effort: &self.default_reasoning_effort,
            default_tier: self.default_service_tier.as_deref(),
        }
    }
    fn effort_named(&self, name: &str) -> Option<ReasoningEffort> {
        self.supported_reasoning_efforts
            .iter()
            .find(|option| option.effort.as_str() == name)
            .map(|option| option.effort.clone())
    }
    fn offers_tier(&self, id: &str) -> bool {
        self.service_tiers.iter().any(|tier| tier.id == id)
    }
}

pub fn is_astra_model(model: &str) -> bool {
    model
        .split(|ch: char| !ch.is_alphanumeric() && ch != '_')
        .any(|part| part.eq_ignore_ascii_case("astra"))
}

pub const ASTRA: &str = "gpt-6.3-astra";

/// A newer general-purpose model or a catalog upgrade retires the 6.3 launch.
pub fn superseded<M: TrialModel>(models: &[M]) -> bool {
    models.iter().map(TrialModel::trial_details).any(|m| {
        (m.id == ASTRA && m.has_upgrade)
            || ((m.visible || m.is_default)
                && !m.specialized
                && version(m.id).is_some_and(|v| v.as_slice() > &[6, 3][..]))
    })
}

// 2027-01-15 00:00 Pacific. The invitation expires independently of model access.
pub const END: i64 = 1_800_000_000;
pub const SMALLER: [&str; 4] = [
    "gpt-6-luna",
    "gpt-6.1-terra",
    "gpt-5.6-terra",
    "gpt-5.6-luna",
];

pub fn older_astra(model: &str) -> bool {
    matches!(model, "gpt-6-astra" | "gpt-6.2-astra")
}

pub fn eligible<M: TrialModel>(models: &[M], source: &str, now: i64) -> bool {
    let sol = matches!(
        source,
        "gpt-5.6-sol" | "gpt-6-sol" | "gpt-6.1-sol" | "gpt-6.2-sol"
    );
    now < END
        && (source == ASTRA || older_astra(source) || sol || SMALLER.contains(&source))
        && !models
            .iter()
            .map(TrialModel::trial_details)
            .any(|m| m.id == source && m.specialized)
}

pub fn announced_model<M: TrialModel>(models: &[M]) -> Option<&M> {
    let target = models.iter().find(|m| m.trial_details().has_announcement)?;
    let info = target.trial_details();
    (info.visible
        && !info.display_name.is_empty()
        && !info.display_name.chars().any(char::is_control)
        && !info.specialized
        && is_astra_model(info.id)
        && (info.id != ASTRA || !superseded(models)))
    .then_some(target)
}

pub fn light(model: &impl TrialModel) -> Option<ReasoningEffort> {
    model
        .effort_named("light")
        .or_else(|| model.effort_named("low"))
}

pub fn trial_effort(
    current: &str,
    effort: Option<ReasoningEffort>,
    target: &impl TrialModel,
) -> Option<ReasoningEffort> {
    let info = target.trial_details();
    let (source, next) = (version(current)?, version(info.id)?);
    if source <= next && current.ends_with("-sol") {
        return light(target);
    }
    if source >= next || !is_astra_model(current) {
        return None;
    }
    effort
        .and_then(|value| target.effort_named(value.as_str()))
        .or_else(|| match info.default_effort {
            ReasoningEffort::Max | ReasoningEffort::Ultra => None,
            default => Some(default.clone()),
        })
}

pub fn same_effort<M: TrialModel>(
    models: &[M],
    source: &str,
    effort: Option<ReasoningEffort>,
    target: &M,
) -> Option<ReasoningEffort> {
    let previous = models
        .iter()
        .map(TrialModel::trial_details)
        .find(|m| m.id == source);
    if previous.as_ref().is_some_and(|m| m.specialized) {
        return None;
    }
    let effort = effort.or_else(|| {
        let default = previous?.default_effort;
        (!matches!(default, ReasoningEffort::Max | ReasoningEffort::Ultra)).then(|| default.clone())
    })?;
    target.effort_named(effort.as_str())
}

pub fn configured_service_tier(
    tier: Option<&str>,
    fast_default_opt_out: Option<bool>,
) -> Option<String> {
    tier.map(str::to_owned).or_else(|| {
        (fast_default_opt_out == Some(true)).then(|| SERVICE_TIER_DEFAULT_REQUEST_VALUE.to_string())
    })
}

pub fn effective_service_tier<M: TrialModel>(
    configured: Option<String>,
    model: Option<&M>,
    enabled: impl Fn(&str) -> bool,
) -> Option<String> {
    if configured.as_deref() == Some("flex") {
        return configured;
    }
    let Some(model) = model else {
        return configured.filter(|tier| enabled(tier));
    };
    match configured.as_deref() {
        Some(SERVICE_TIER_DEFAULT_REQUEST_VALUE) => configured,
        Some(tier) if model.offers_tier(tier) => configured,
        Some(_) => None,
        None => model
            .trial_details()
            .default_tier
            .filter(|id| model.offers_tier(id))
            .map(str::to_owned),
    }
    .filter(|tier| enabled(tier))
}

/// A trial changes the model shared by Default and Plan. Each mode keeps its compatible effort.
pub struct ModeEfforts {
    pub mode: ModeKind,
    pub current: Option<ReasoningEffort>,
    pub default: Option<ReasoningEffort>,
    pub plan: Option<ReasoningEffort>,
    pub plan_preset: Option<Option<ReasoningEffort>>,
}

impl ModeEfforts {
    pub fn for_trial<M: TrialModel>(
        self,
        models: &[M],
        source: &str,
        target: &M,
        resumed: bool,
    ) -> Option<(ReasoningEffort, Option<ReasoningEffort>)> {
        let upgrading = target.trial_details().id == ASTRA && source != ASTRA;
        let retain_effort = upgrading && older_astra(source);
        let smaller = !resumed && upgrading && SMALLER.contains(&source);
        if resumed && upgrading && !retain_effort {
            return None;
        }
        let choose = |effort| {
            if retain_effort {
                same_effort(models, source, effort, target)
            } else if smaller {
                light(target)
            } else {
                trial_effort(source, effort, target)
            }
        };
        let effort = choose(self.current)?;
        let other = if smaller || source.ends_with("-sol") {
            Some(effort.clone())
        } else if self.mode == ModeKind::Plan {
            let resolved = choose(self.default.clone())?;
            (retain_effort || self.default.is_some()).then_some(resolved)
        } else if let Some(plan) = self.plan {
            Some(choose(Some(plan))?)
        } else if let Some(preset) = self.plan_preset {
            let valid = choose(preset.clone())?;
            matches!(preset, Some(previous) if previous != valid).then_some(valid)
        } else {
            None
        };
        Some((effort, other))
    }
}

fn version(model: &str) -> Option<Vec<u32>> {
    let version = model.strip_prefix("gpt-")?.split('-').next()?;
    let parts = version.split('.').map(str::parse);
    let mut parts = parts.collect::<Result<Vec<_>, _>>().ok()?;
    while parts.last() == Some(&0) {
        parts.pop();
    }
    Some(parts)
}
