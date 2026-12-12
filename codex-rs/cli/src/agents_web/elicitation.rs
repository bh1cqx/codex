use codex_app_server_protocol::McpServerElicitationRequest;
use codex_protocol::mcp_approval_meta::APPROVAL_KIND_KEY;
use serde_json::Number;
use serde_json::Value;
use std::collections::HashSet;

pub(super) enum Kind {
    Url { can_complete: bool },
    Form(Value),
}

impl Kind {
    pub(super) fn from_request(
        request: McpServerElicitationRequest,
        schema: &Value,
    ) -> Option<Self> {
        match request {
            McpServerElicitationRequest::Url {
                url,
                elicitation_id,
                ..
            } if !elicitation_id.trim().is_empty() => {
                let can_complete = !url.chars().any(char::is_control)
                    && url::Url::parse(&url).is_ok_and(|u| {
                        u.scheme() == "https"
                            && u.host().is_some()
                            && u.username().is_empty()
                            && u.password().is_none()
                    });
                Some(Self::Url { can_complete })
            }
            McpServerElicitationRequest::Form {
                meta,
                requested_schema,
                ..
            } if !requested_schema.properties.is_empty()
                && !meta
                    .as_ref()
                    .is_some_and(|m| m.get(APPROVAL_KIND_KEY).is_some())
                && requested_schema
                    .required
                    .iter()
                    .flatten()
                    .all(|key| requested_schema.properties.contains_key(key)) =>
            {
                // Older typed schemas store number bounds as f64. Keep the original JSON for replies.
                Some(Self::Form(schema.clone()))
            }
            _ => None,
        }
    }

    pub(super) fn prepare_reply(&self, reply: &mut Value) -> bool {
        let Some(object) = reply.as_object_mut() else {
            return false;
        };
        if object
            .keys()
            .any(|key| !matches!(key.as_str(), "action" | "content" | "_meta"))
            || object.get("_meta").is_some_and(|v| !v.is_null())
        {
            return false;
        }
        let no_content = object.get("content").is_none_or(Value::is_null);
        match object.get("action").and_then(Value::as_str) {
            Some("decline" | "cancel") => no_content,
            Some("accept") => match self {
                Self::Url { can_complete } => *can_complete && no_content,
                Self::Form(schema) => object
                    .get_mut("content")
                    .and_then(Value::as_object_mut)
                    .is_some_and(|content| {
                        let properties = &schema["properties"];
                        schema["required"]
                            .as_array()
                            .into_iter()
                            .flatten()
                            .all(|key| key.as_str().is_some_and(|id| content.contains_key(id)))
                            && content.iter_mut().all(|(id, value)| {
                                properties
                                    .get(id)
                                    .is_some_and(|field| prepare_field(field, value))
                            })
                    }),
            },
            _ => false,
        }
    }
}

pub(super) fn encode_browser_numbers(schema: &mut Value) -> bool {
    let Some(fields) = schema["properties"].as_object_mut() else {
        return false;
    };
    let mut changed = false;
    for field in fields.values_mut() {
        if !matches!(field["type"].as_str(), Some("integer" | "number")) {
            continue;
        }
        for key in ["minimum", "maximum", "default"] {
            if let Some(value) = field.get_mut(key)
                && let Some(integer) = value.as_number().and_then(Number::as_i128)
                && integer.unsigned_abs() > (1_u128 << 53) - 1
            {
                *value = Value::String(integer.to_string());
                changed = true;
            }
        }
    }
    changed
}

fn below(left: &Number, right: &Number) -> bool {
    match (left.as_i128(), right.as_i128()) {
        (Some(a), Some(b)) => a < b,
        (Some(a), None) => right
            .as_f64()
            .is_some_and(|b| b >= -(i128::MIN as f64) || a < b.ceil() as i128),
        (None, Some(b)) => left
            .as_f64()
            .is_some_and(|a| a < i128::MIN as f64 || (a.floor() as i128) < b),
        (None, None) => left.as_f64() < right.as_f64(),
    }
}

fn choices(field: &Value) -> impl Iterator<Item = &str> {
    field["enum"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .chain(
            field
                .get("oneOf")
                .or_else(|| field.get("anyOf"))
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .filter_map(|entry| entry["const"].as_str()),
        )
}

fn within_count(count: usize, min: &Value, max: &Value) -> bool {
    let count = count as u64;
    min.as_u64().is_none_or(|n| count >= n) && max.as_u64().is_none_or(|n| count <= n)
}

fn prepare_field(field: &Value, value: &mut Value) -> bool {
    match field["type"].as_str() {
        Some("integer" | "number") => {
            // The browser sends numeric input as text so JSON.stringify cannot round a 64-bit integer.
            let Some(input) = value.as_str() else {
                return false;
            };
            let number = if field["type"] == "integer" {
                input
                    .parse::<i64>()
                    .map(Number::from)
                    .or_else(|_| input.parse::<u64>().map(Number::from))
                    .ok()
            } else {
                input.parse::<Number>().ok()
            };
            let Some(number) = number else { return false };
            let Some(n) = number.as_f64().filter(|n| n.is_finite()) else {
                return false;
            };
            if field["minimum"]
                .as_number()
                .is_some_and(|bound| below(&number, bound))
                || field["maximum"]
                    .as_number()
                    .is_some_and(|bound| below(bound, &number))
            {
                return false;
            }
            if number.as_i128().is_some() {
                *value = Value::Number(number);
            } else {
                *value = Value::from(n);
            }
            true
        }
        Some("boolean") => value.is_boolean(),
        Some("string") if field.get("enum").is_some() || field.get("oneOf").is_some() => value
            .as_str()
            .is_some_and(|s| choices(field).any(|option| option == s)),
        Some("string") => value.as_str().is_some_and(|s| {
            within_count(s.chars().count(), &field["minLength"], &field["maxLength"])
                && match field["format"].as_str() {
                    Some("date") => chrono::NaiveDate::parse_from_str(s, "%Y-%m-%d").is_ok(),
                    Some("date-time") => chrono::DateTime::parse_from_rfc3339(s).is_ok(),
                    Some("uri") => url::Url::parse(s).is_ok(),
                    Some("email") => s.split_once('@').is_some_and(|(name, host)| {
                        !name.is_empty()
                            && !host.is_empty()
                            && !host.contains('@')
                            && !s.chars().any(char::is_whitespace)
                    }),
                    _ => true,
                }
        }),
        Some("array") => value.as_array().is_some_and(|items| {
            let mut available: HashSet<_> = choices(&field["items"]).collect();
            within_count(items.len(), &field["minItems"], &field["maxItems"])
                && items
                    .iter()
                    .all(|v| v.as_str().is_some_and(|s| available.remove(s)))
        }),
        _ => false,
    }
}
