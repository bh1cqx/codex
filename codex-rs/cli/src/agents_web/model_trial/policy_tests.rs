use super::*;
use serde_json::json;

const OLD: &str = "gpt-6.2-astra";
const NEW: &str = "gpt-6.3-astra";

fn model(id: &str, announced: bool) -> Model {
    serde_json::from_value(json!({
        "id":id, "model":id, "displayName":id, "description":"Sample model",
        "availabilityNux":announced.then(||json!({"message":"Available"})),
        "hidden":false, "isDefault":false,
        "supportedReasoningEfforts":[
            {"reasoningEffort":"low","description":"Brief"},
            {"reasoningEffort":"high","description":"Detailed"}
        ],
        "defaultReasoningEffort":"low"
    }))
    .unwrap()
}

fn trial(
    rows: Vec<Model>,
    source: &str,
    resumed: bool,
    now: i64,
    config: serde_json::Value,
    daybreak: bool,
) -> Option<ModelTrial> {
    let view = TrialView {
        resumed,
        mode: ModeKind::Default,
        service_tier: None,
        default_effort: None,
        plan_effort: Some(ReasoningEffort::Low),
    };
    let session = TrialSession {
        model: source,
        provider: "sample",
        effort: Some(ReasoningEffort::High),
        daybreak,
        authenticated: false,
        plan_preset: None,
    };
    let mut features = Features::with_defaults();
    features.enable(Feature::FastMode);
    TrialCatalog::from_models(rows)?.offer(
        session,
        view,
        &serde_json::from_value(config).unwrap(),
        &features,
        TrialContext::Invitation(now),
    )
}

#[test]
fn resumed_trial_preserves_distinct_default_and_plan_efforts() {
    let offer = trial(
        vec![model(OLD, false), model(NEW, true)],
        OLD,
        true,
        target::END - 1,
        json!({}),
        false,
    )
    .unwrap();
    assert_eq!(offer.source, OLD);
    assert_eq!(offer.target, NEW);
    assert_eq!(offer.effort, ReasoningEffort::High);
    assert_eq!(offer.other_effort, Some(ReasoningEffort::Low));
}

#[test]
fn launch_window_catalog_priority_and_account_preferences_apply_to_trials() {
    let catalog = || vec![model(OLD, false), model(NEW, true)];
    assert!(trial(catalog(), OLD, true, target::END, json!({}), false).is_none());
    assert!(
        trial(
            catalog(),
            OLD,
            true,
            target::END - 1,
            json!({"tui":{"show_tooltips":false}}),
            false
        )
        .is_none()
    );
    assert!(trial(catalog(), OLD, true, target::END - 1, json!({}), true).is_none());
    let mut hidden = model("gpt-6-astra", true);
    hidden.hidden = true;
    assert!(TrialCatalog::from_models(vec![hidden, model(NEW, true)]).is_none());
    let mut newer = catalog();
    newer.push(model("gpt-7-next", false));
    assert!(TrialCatalog::from_models(newer).is_none());
    let mut priced = catalog();
    priced[1].service_tiers = serde_json::from_value(
        json!([{"id":"priority","name":"Fast","description":"Priority service"}]),
    )
    .unwrap();
    priced[1].default_service_tier = Some("priority".into());
    assert!(trial(priced, OLD, true, target::END - 1, json!({}), false).is_none());
}

#[test]
fn smaller_and_sol_models_receive_the_light_trial_only_on_new_chats() {
    for source in ["gpt-6.2-sol", "gpt-6-luna"] {
        let catalog = || vec![model(source, false), model(NEW, true)];
        let fresh = trial(catalog(), source, false, target::END - 1, json!({}), false).unwrap();
        assert_eq!(fresh.effort, ReasoningEffort::Low);
        assert_eq!(fresh.other_effort, Some(ReasoningEffort::Low));
        assert!(trial(catalog(), source, true, target::END - 1, json!({}), false).is_none());
    }
}

#[test]
fn automatic_restore_uses_the_announced_model_independently_of_invitation_preferences() {
    let candidate = |source: &str, resumed| {
        let rows = vec![model(source, false), model(NEW, true)];
        let catalog = TrialCatalog::from_models(rows)?;
        let view = TrialView {
            resumed,
            mode: ModeKind::Default,
            service_tier: None,
            default_effort: None,
            plan_effort: None,
        };
        let session = TrialSession {
            model: source,
            provider: "openai",
            effort: Some(ReasoningEffort::High),
            daybreak: false,
            authenticated: true,
            plan_preset: None,
        };
        catalog.offer(
            session,
            view,
            &serde_json::from_value(json!({"tui":{"show_tooltips":false}})).unwrap(),
            &Features::with_defaults(),
            TrialContext::Restore,
        )
    };
    let choice = candidate(OLD, true).unwrap();
    assert_eq!(choice.target, NEW);
    assert_eq!(choice.effort, ReasoningEffort::High);
    assert!(candidate(OLD, false).is_none());
    assert!(candidate("gpt-6.2-sol", true).is_none());
}
