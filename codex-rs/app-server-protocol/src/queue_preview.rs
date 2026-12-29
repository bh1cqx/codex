//! Compact queued inputs and identify their complete native content.
use anyhow::Context;
use anyhow::Result;
use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use serde_json::Value;
use sha2::Digest;
use sha2::Sha256;

fn inline(part: &Value) -> bool {
    matches!(part["type"].as_str(), Some("image" | "audio"))
        && part["url"].as_str().is_some_and(|url| {
            url.get(..5)
                .is_some_and(|prefix| prefix.eq_ignore_ascii_case("data:"))
        })
}

/// Identify the full typed input retained by a deferred queue row.
pub fn revision(input: &Value) -> Result<String> {
    let mut hash = Sha256::new();
    serde_json::to_writer(&mut hash, input)?;
    Ok(URL_SAFE_NO_PAD.encode(hash.finalize()))
}

/// Remove inline media URLs while retaining the revision of the complete input.
pub fn project_row(row: &mut Value) -> Result<()> {
    let input = row.get_mut("input").context("Invalid queued input.")?;
    let parts = input.as_array().context("Invalid queued input.")?;
    if parts.iter().any(inline) {
        let rev = revision(input)?;
        for part in input
            .as_array_mut()
            .into_iter()
            .flatten()
            .filter(|part| inline(part))
        {
            part.as_object_mut().expect("media part").remove("url");
        }
        row["webInputRevision"] = rev.into();
    }
    Ok(())
}
