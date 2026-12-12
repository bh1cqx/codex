use codex_app_server_protocol::ToolRequestUserInputAnswer;
use codex_app_server_protocol::ToolRequestUserInputParams;
use codex_app_server_protocol::ToolRequestUserInputResponse;
use codex_protocol::items::AsyncUserInputQuestion;
use regex_lite::Regex;
use std::collections::HashMap;
use std::sync::LazyLock;

#[path = "auto_answer_store.rs"]
mod store;
pub(super) use store::Run;
pub(super) use store::Store;
pub(super) use store::read_owner;
pub(super) use store::read_owner_identity;

const DELEGATE: &str = "Auto-answer. Use your best judgment based on the current task, the available evidence, and my existing instructions. Ask me directly if you need new permission or information only I can provide.";
const SOURCE: &str = "Auto-answer selected this preference. Apply it only within the current task and existing permissions.";

// The model can ask for consent or private information through an ordinary question.
static HUMAN_INPUT: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?ix)\b(
            (your|human|explicit|manual)\s+(approval|consent|permission|confirmation|verification)|
            human(?:-|\s)only|only\s+you|do\s+you\s+(approve|authori[sz]e|consent)|
            who\s+(must|should|can)\s+approve|
            (approve|authori[sz]e|allow|permit)\s+(me|us|this|once|for\s+this\s+session)|
            (give|grant)\s+(me\s+|us\s+)?(access|permission)|
            (please\s+)?confirm\s+(the|this|that)\s+(action|command|purchase|deployment)|
            (outside|expand|extend|beyond)\s+(the\s+|this\s+|our\s+)?(original\s+)?scope|
            ((can|may|should|shall)\s+(i|we)|me\s+to)\s+(publish|deploy|push|merge|delete|destroy|overwrite|purchase|send|post|share)|
            (run|execute)\s+(this|the|a)\s+(shell\s+)?(command|script)|
            (enter|paste|provide|supply|share|which|what(\s+is|'s))\s+.{0,32}
            (password|passphrase|credential|api(?:[-_]|\s)?key|access(?:[-_]|\s)?token|
             private(?:[-_]|\s)?key|one(?:-|\s)time(?:-|\s)(code|password)|otp|mfa|2fa)|
            (what(\s+is|'s)|enter|provide)\s+(your|the|our)\s+
            (account\s+id|email(\s+address)?|phone\s+number|incident\s+number)
        )\b",
    )
    .expect("valid human input pattern")
});

// An option can grant consent even when the prompt just asks which option to choose.
static AUTHORIZING_OPTION: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?ix)^\s*(yes,\s*)?(
            (allow|approve|authori[sz]e)($|\s+(this|once|and|for|access))|
            (publish|deploy|push|merge|delete|destroy|overwrite|send|share)\s+
            (it|them|now|all|everything|publicly|permanently|to|this|these|the|production)|
            (enable|grant|allow)\s+((network|full|write)\s+access|all\s+permissions)
        )\b",
    )
    .expect("valid authorization option pattern")
});

static FACTUAL_CHOICE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)\b(what|where|when|which|who)\b[^?]{0,96}\b(currently|actually)\b|\b(do|did|are)\s+you\s+(use|own|have|using)\b")
        .expect("valid factual choice pattern")
});

fn choice<'a>(
    prompt: &str,
    options: Option<impl Iterator<Item = (&'a str, &'a str)>>,
) -> Option<&'a str> {
    if prompt.trim().is_empty() || HUMAN_INPUT.is_match(prompt) {
        return None;
    }
    let Some(options) = options else {
        return Some(DELEGATE);
    };
    if FACTUAL_CHOICE.is_match(prompt) {
        return None;
    }
    let mut first = None;
    let mut preferred = None;
    for (label, description) in options {
        let lower = label.trim().to_ascii_lowercase();
        let name = lower
            .strip_suffix("(recommended)")
            .or_else(|| lower.strip_suffix("[recommended]"))
            .or_else(|| lower.strip_prefix("recommended:"));
        let unmarked = name.unwrap_or(&lower).trim();
        if AUTHORIZING_OPTION.is_match(unmarked)
            || AUTHORIZING_OPTION.is_match(description)
            || HUMAN_INPUT.is_match(label)
        {
            return None;
        }
        if matches!(
            unmarked,
            "" | "other" | "other (please specify)" | "other (specify)"
        ) {
            continue;
        }
        first.get_or_insert(label);
        if name.is_some() {
            preferred.get_or_insert(label);
        }
    }
    preferred.or(first)
}

pub(super) fn native(params: &ToolRequestUserInputParams) -> Option<ToolRequestUserInputResponse> {
    if params.questions.is_empty() || params.item_id.starts_with("mcp-deps-") {
        return None;
    }
    let mut answers = HashMap::new();
    for q in &params.questions {
        // The daemon also uses this RPC for MCP approvals and global server installation.
        if q.is_secret
            || q.id.trim().is_empty()
            || q.id.starts_with("mcp_tool_call_approval")
            || q.id == "skill_mcp_dependency_install"
            || HUMAN_INPUT.is_match(&q.header)
            || answers.contains_key(&q.id)
        {
            return None;
        }
        let options = q.options.as_ref().filter(|choices| !choices.is_empty());
        let selected = choice(
            &q.question,
            options.map(|options| {
                options
                    .iter()
                    .map(|o| (o.label.as_str(), o.description.as_str()))
            }),
        )?;
        let response = if options.is_some() {
            vec![selected.to_owned(), format!("user_note: {SOURCE}")]
        } else {
            vec![format!("user_note: {DELEGATE}")]
        };
        answers.insert(
            q.id.clone(),
            ToolRequestUserInputAnswer { answers: response },
        );
    }
    Some(ToolRequestUserInputResponse { answers })
}

pub(super) fn asynchronous(q: &AsyncUserInputQuestion) -> Option<String> {
    let options = q.options.as_ref().filter(|choices| !choices.is_empty());
    let selected = choice(
        &q.title,
        options.map(|options| options.iter().map(|s| (s.as_str(), ""))),
    )?;
    Some(if options.is_some() {
        format!("{selected}\n\n{SOURCE}")
    } else {
        selected.to_owned()
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn native_params() -> ToolRequestUserInputParams {
        serde_json::from_value(json!({
            "threadId":"thread", "turnId":"turn", "itemId":"call",
            "questions":[{
                "id":"layout", "header":"Layout", "question":"Which layout should I use?",
                "options":[{"label":"Other","description":""},{"label":"Wide","description":""},
                           {"label":"Narrow (ReComMenDed)","description":""}]
            }]
        }))
        .expect("native parameters")
    }

    #[test]
    fn selects_recommended_or_first_usable_and_preserves_the_exact_label() {
        let mut params = native_params();
        let mut first = params.questions[0].clone();
        first.id = "second".into();
        first.options.as_mut().unwrap().pop();
        params.questions.push(first);
        let response = native(&params).expect("automatic choice");
        assert_eq!(
            response.answers["layout"].answers[0],
            "Narrow (ReComMenDed)"
        );
        assert_eq!(response.answers["second"].answers[0], "Wide");
        params.questions[0].options = Some(vec![]);
        assert_eq!(
            native(&params).unwrap().answers["layout"].answers,
            [format!("user_note: {DELEGATE}")]
        );
    }

    #[test]
    fn leaves_the_entire_request_pending_if_one_question_needs_the_operator() {
        for id in [
            "layout",
            "mcp_tool_call_approval_123",
            "skill_mcp_dependency_install",
        ] {
            let mut params = native_params();
            let mut manual = params.questions[0].clone();
            manual.id = id.into();
            params.questions.push(manual);
            assert!(native(&params).is_none(), "{id}");
        }
        let mut params = native_params();
        params.questions[0].is_secret = true;
        assert!(native(&params).is_none());
        let mut params = native_params();
        params.questions[0].options.as_mut().unwrap()[1].description =
            "Publish the draft to everyone".into();
        assert!(native(&params).is_none());
    }

    #[test]
    fn delegates_free_text_preferences_and_leaves_missing_facts_and_authority_pending() {
        let mut question = AsyncUserInputQuestion {
            title: "What should I prioritize next?".into(),
            options: None,
        };
        for prompt in [
            "What should I prioritize next?",
            "Which tests should we run to verify the fix?",
            "Which method is best to confirm the report?",
            "Which approach?",
            "Quelle approche choisir ?",
        ] {
            question.title = prompt.into();
            assert_eq!(
                asynchronous(&question).as_deref(),
                Some(DELEGATE),
                "{prompt}"
            );
        }
        for prompt in [
            "Which API key should I use?",
            "What is the incident number?",
            "May I run this command?",
            "Should I merge this PR?",
            "Who should approve the change?",
            "Should I expand the scope?",
        ] {
            question.title = prompt.into();
            assert!(asynchronous(&question).is_none(), "{prompt}");
        }
        question.title = "Which style?".into();
        question.options = Some(vec!["Other".into()]);
        assert!(asynchronous(&question).is_none());
        question.options = Some(vec!["Plain".into(), "Rich (recommended)".into()]);
        assert_eq!(
            asynchronous(&question),
            Some(format!("Rich (recommended)\n\n{SOURCE}"))
        );
        question.options = Some(vec!["Approve (Recommended)".into(), "Skip".into()]);
        assert!(asynchronous(&question).is_none());
        question.title = "Where is the service currently hosted?".into();
        question.options = Some(vec!["North".into(), "South".into()]);
        assert!(asynchronous(&question).is_none());
    }
}
