//! Ask Git to pair additions and deletions from the already converted comparison.

use super::Git;
use super::METADATA_BYTES;
use super::Patch;
use anyhow::Context;
use anyhow::Result;
use anyhow::ensure;
use std::collections::BTreeMap;
use std::path::Path;
use tokio::process::Command;

fn candidate(patch: &Patch) -> Option<(&str, &[u8])> {
    if patch.raw_filter {
        return None;
    }
    match (patch.old_mode, patch.new_mode) {
        (Some(0o100644 | 0o100755), None) => Some(("old", patch.old_data.as_deref()?)),
        (None, Some(0o100644 | 0o100755)) => Some(("new", patch.new_data.as_deref()?)),
        _ => None,
    }
}

fn merge(patches: &mut [Patch], src: usize, dst: usize, score: u8) -> Result<()> {
    let [source, dest] = patches.get_disjoint_mut([src, dst])?;
    ensure!(
        source.new_mode.is_none() && dest.old_mode.is_none(),
        "Unexpected Git rename pair."
    );
    dest.old_mode = source.old_mode.take();
    dest.old_data = source.old_data.take();
    dest.rename = Some((source.name.clone(), score));
    Ok(())
}

#[derive(PartialEq, Eq, PartialOrd, Ord)]
enum Exact<'a> {
    Object(u32, &'a str),
    Symlink(&'a [u8]),
}

fn exact(patch: &Patch, mode: u32) -> Option<Exact<'_>> {
    let contents = if patch.old_mode.is_some() {
        patch.old_data.as_deref()
    } else {
        patch.new_data.as_deref()
    };
    match (mode, contents) {
        // Git must see every readable regular file together to break ties between identical blobs.
        (0o100644 | 0o100755, Some(_)) => return None,
        (0o120000, Some(target)) => return Some(Exact::Symlink(target)),
        _ => {}
    }
    patch
        .object
        .as_deref()
        .map(|id| Exact::Object(mode & 0o170000, id))
}

fn pair_exact(patches: &[Patch]) -> Vec<(usize, usize)> {
    let mut sources = BTreeMap::<_, Vec<usize>>::new();
    for (i, source) in patches.iter().enumerate() {
        if let Some(mode) = source.old_mode.filter(|_| source.new_mode.is_none())
            && let Some(key) = exact(source, mode)
        {
            sources.entry(key).or_default().push(i);
        }
    }
    let mut pairs = Vec::new();
    for (i, dest) in patches.iter().enumerate() {
        if let Some(mode) = dest.new_mode.filter(|_| dest.old_mode.is_none())
            && let Some(options) = exact(dest, mode).and_then(|key| sources.get_mut(&key))
            && !options.is_empty()
        {
            let name = Path::new(&dest.name).file_name();
            let best = options
                .iter()
                .position(|&j| Path::new(&patches[j].name).file_name() == name)
                .unwrap_or(0);
            pairs.push((options.remove(best), i));
        }
    }
    pairs
}

pub(super) async fn pair(git: &Git, patches: &mut [Patch]) -> Result<()> {
    for (src, dst) in pair_exact(patches) {
        merge(patches, src, dst, 100)?;
    }
    let mut old = false;
    let mut new = false;
    for patch in patches.iter() {
        match candidate(patch) {
            Some(("old", _)) => old = true,
            Some(_) => new = true,
            None => {}
        }
    }
    if !old || !new {
        return Ok(());
    }
    let temp = tempfile::tempdir()?;
    let root = temp.path();
    let mut names = BTreeMap::new();
    for (i, patch) in patches.iter().enumerate() {
        let Some((side, bytes)) = candidate(patch) else {
            continue;
        };
        git.remaining()?;
        let path = root.join(side).join(&patch.name);
        tokio::fs::create_dir_all(path.parent().context("Missing snapshot directory.")?).await?;
        tokio::fs::write(&path, bytes).await?;
        names.insert(patch.name.clone(), i);
    }
    // Compare the private snapshots without reading the checkout's configuration.
    let mut command = Command::new(&git.program);
    command
        .current_dir(root)
        .env_clear()
        .env("PATH", "/usr/bin:/bin")
        .env("LANG", "C")
        .env("GIT_DIR", root)
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .env("GIT_ATTR_NOSYSTEM", "1")
        .args([
            "--no-pager",
            "diff",
            "--no-index",
            "--no-ext-diff",
            "--no-textconv",
            "--find-renames=50%",
            "--name-status",
            "-z",
            "--",
            "old",
            "new",
        ]);
    let (status, output) = git.output(command, METADATA_BYTES).await?;
    ensure!(
        matches!(status.code(), Some(0 | 1)),
        "Git could not compare renamed files."
    );
    let mut fields = output.split(|&b| b == 0);
    while let Some(status) = fields.next().filter(|s| !s.is_empty()) {
        let before = std::str::from_utf8(fields.next().context("Missing Git comparison path.")?)?;
        let Some(score) = status.strip_prefix(b"R") else {
            ensure!(
                matches!(status, b"A" | b"D"),
                "Unexpected Git comparison status."
            );
            continue;
        };
        let score: u8 = std::str::from_utf8(score)?.parse()?;
        let after = std::str::from_utf8(fields.next().context("Missing Git rename destination.")?)?;
        let entry = |path: &str, side| -> Result<usize> {
            let relative = Path::new(path)
                .strip_prefix(side)?
                .to_str()
                .context("Invalid Git comparison path.")?;
            names
                .get(relative)
                .copied()
                .context("Unrecognized Git comparison path.")
        };
        let src = entry(before, "old")?;
        let dst = entry(after, "new")?;
        merge(patches, src, dst, score)?;
    }
    Ok(())
}
