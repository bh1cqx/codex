use std::env;
use std::ffi::OsStr;
use std::fs;
use std::path::Path;
use std::path::PathBuf;
use std::process::Command;

use anyhow::Context;
use anyhow::Result;
use anyhow::ensure;
use codex_install_context::InstallContext;
use serde_json::Value;

const FORK: &str = "https://github.com/bh1cqx/codex";
const BRANCH: &str = "dev/browser-command-center";

pub(super) fn selected_package(exe: &Path) -> Result<Option<(PathBuf, PathBuf, String)>> {
    let Some(layout) =
        InstallContext::from_exe(cfg!(target_os = "macos"), Some(exe), None).package_layout
    else {
        return Ok(None);
    };
    let root = codex_core::config::find_codex_home()?
        .as_path()
        .join("packages/standalone");
    let release = layout.package_dir.as_path();
    if release.parent() != root.join("releases").canonicalize().ok().as_deref() {
        return Ok(None);
    }
    let entry = format!("bin/codex{}", env::consts::EXE_SUFFIX);
    let metadata: Value = serde_json::from_slice(&fs::read(release.join("codex-package.json"))?)?;
    ensure!(
        metadata["entrypoint"] == entry.as_str() && metadata["variant"] == "codex",
        "unrecognized standalone CLI package"
    );
    ensure!(
        root.join("current").canonicalize()? == release,
        "the running standalone release was superseded; run the installed ccx update"
    );
    let target = metadata["target"]
        .as_str()
        .context("missing package build target")?
        .to_owned();
    Ok(Some((root, release.to_path_buf(), target)))
}

/// Build the complete fork package and swap the standalone installer's current selection.
pub(super) async fn update(exe: &Path) -> Result<bool> {
    let Some((root, release, target)) = selected_package(exe)? else {
        return Ok(false);
    };
    let entry = format!("bin/codex{}", env::consts::EXE_SUFFIX);
    let release = release.as_path();
    let target = target.as_str();
    let path = env::var_os("PATH").context("PATH is missing")?;
    let path = env::join_paths(env::split_paths(&path).filter(|dir| dir.is_absolute()))?;
    let git = program(&path, "git")?;
    // Stage outside releases so the installer's cleanup cannot remove a concurrent build.
    let stage = tempfile::Builder::new()
        .prefix(".ccx-update-")
        .tempdir_in(&root)?;
    let source = stage.path().join("source");
    let installed = codex_build_info::BuildInfo::get()
        .git_commit()
        .filter(|_| codex_app_server_daemon::standalone_cli_package_complete(release));
    let commit = match &installed {
        Some(commit) if branch_matches(&git, stage.path(), commit)? => commit.clone(),
        _ => fetch(&git, stage.path(), &source)?,
    };
    let commit = commit.as_str();
    if installed.as_deref() == Some(commit) {
        let selected =
            codex_app_server_daemon::select_standalone_cli_release(&root, release, None, commit)
                .await?;
        finish(&root, &selected, &entry).await?;
        prune(stage.path(), &source, &root);
        return Ok(true);
    }
    let python = program(&path, "python3").or_else(|_| program(&path, "python"))?;
    let package = stage.path().join("package");
    println!("Building CCX standalone package {commit}…");
    let mut build = Command::new(python);
    build
        .arg("-I")
        .arg(source.join("scripts/build_codex_package.py"))
        .args([
            "--target",
            target,
            "--variant",
            "codex",
            "--cargo-profile",
            "release",
            "--package-dir",
        ])
        .arg(&package)
        .current_dir(&source)
        .env("PATH", &path)
        .env("CODEX_REPO_ROOT", &source)
        .env("STABLE_GIT_COMMIT", commit)
        .env("CODEX_BUILD_COMMIT", commit);
    ensure!(
        build.status().context("build standalone CCX")?.success(),
        "CCX package build failed"
    );
    for name in ["codex", "ccx"] {
        let binary = package
            .join("bin")
            .join(format!("{name}{}", env::consts::EXE_SUFFIX));
        let output = Command::new(binary)
            .arg("--ccx-build-info")
            .current_dir(stage.path())
            .output()?;
        let info: Value = serde_json::from_slice(&output.stdout)
            .context("invalid CCX executable identification")?;
        ensure!(
            output.status.success()
                && info["distribution"] == "ccx"
                && info["repository"] == FORK
                && info["commit"] == commit,
            "the staged {name} executable does not match the requested CCX commit"
        );
    }
    let manifest = package.join("codex-package.json");
    let mut metadata: Value = serde_json::from_slice(&fs::read(&manifest)?)?;
    metadata["ccxRevision"] = commit.into();
    fs::write(manifest, serde_json::to_vec_pretty(&metadata)?)?;
    let selected = codex_app_server_daemon::select_standalone_cli_release(
        root.as_path(),
        release,
        Some(&package),
        commit,
    )
    .await?;
    finish(&root, &selected, &entry).await?;
    prune(stage.path(), &source, &root);
    Ok(true)
}

fn branch_matches(git: &Path, stage: &Path, installed: &str) -> Result<bool> {
    let reference = format!("refs/heads/{BRANCH}");
    let output = Command::new(git)
        .args(["ls-remote", "--exit-code", "--refs", "--", FORK, &reference])
        .current_dir(stage)
        .stderr(std::process::Stdio::inherit())
        .output()
        .context("check the CCX development branch")?;
    ensure!(
        output.status.success(),
        "checking the CCX development branch {BRANCH} failed ({})",
        output.status
    );
    Ok(has_revision(
        std::str::from_utf8(&output.stdout)?,
        installed,
        &reference,
    ))
}

fn has_revision(advertisement: &str, installed: &str, reference: &str) -> bool {
    let expected = format!("{installed}\t{reference}");
    advertisement.lines().any(|line| line == expected)
}

fn fetch(git: &Path, stage: &Path, source: &Path) -> Result<String> {
    let mut clone = Command::new(git);
    clone
        .args([
            "clone",
            "--quiet",
            "--depth=1",
            "--single-branch",
            "--branch",
            BRANCH,
            "--",
            FORK,
        ])
        .arg(source)
        .current_dir(stage);
    ensure!(
        clone.status().context("fetch CCX source")?.success(),
        "fetching the CCX development branch failed"
    );
    let output = Command::new(git)
        .args([
            "rev-parse",
            "--verify",
            &format!("refs/heads/{BRANCH}^{{commit}}"),
        ])
        .current_dir(source)
        .output()?;
    ensure!(
        output.status.success(),
        "could not identify the fetched CCX commit"
    );
    let commit = std::str::from_utf8(&output.stdout)?.trim();
    ensure!(
        commit.len() == 40 && commit.bytes().all(|b| b.is_ascii_hexdigit()),
        "invalid CCX source commit"
    );
    Ok(commit.to_owned())
}

fn prune(stage: &Path, source: &Path, root: &Path) {
    let Some(home) = root.parent().and_then(Path::parent) else {
        return;
    };
    #[cfg(unix)]
    let (name, script) = (
        "install.sh",
        include_bytes!("../../../scripts/install/install.sh"),
    );
    #[cfg(windows)]
    let (name, script) = (
        "install.ps1",
        include_bytes!("../../../scripts/install/install.ps1"),
    );
    let installer = if source.is_dir() {
        source.join("scripts/install").join(name)
    } else {
        let installer = stage.join(name);
        if let Err(error) = fs::write(&installer, script) {
            eprintln!("Skipped pruning older CCX standalone packages: {error}");
            return;
        }
        installer
    };
    #[cfg(unix)]
    let result = Command::new("/bin/sh")
        .arg(installer)
        .arg("--prune-ccx-releases")
        .current_dir(stage)
        .env("CODEX_HOME", home)
        .env_remove("CODEX_INSTALL_DAEMON_ONLY")
        .env_remove("CODEX_INSTALL_DEFER_SELECTION")
        .status();
    #[cfg(windows)]
    let result = Command::new(
        Path::new(&env::var_os("SystemRoot").unwrap_or_default())
            .join("System32/WindowsPowerShell/v1.0/powershell.exe"),
    )
    .args([
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
    ])
    .arg(installer)
    .arg("-PruneCcxReleases")
    .current_dir(stage)
    .env("CODEX_HOME", home)
    .status();
    if !result.is_ok_and(|status| status.success()) {
        eprintln!("Skipped pruning older CCX standalone packages.");
    }
}

async fn finish(root: &Path, selected: &Path, entry: &str) -> Result<()> {
    let output = codex_app_server_daemon::update_ccx_daemon_for_standalone(
        &selected.join(entry),
        root,
        selected,
    )
    .await?;
    if let Some(output) = output {
        println!("{}", output.message);
    }
    println!(
        "CCX standalone installation is up to date at {}.",
        selected.display()
    );
    Ok(())
}

fn program(path: &OsStr, name: &str) -> Result<PathBuf> {
    which::which_in_global(name, Some(path))?
        .next()
        .with_context(|| format!("standalone CCX updates require {name} on PATH"))
}

#[cfg(test)]
mod tests {
    use super::has_revision;

    #[test]
    fn only_the_exact_branch_and_installed_revision_match() {
        let reference = "refs/heads/dev/browser-command-center";
        let current = "a".repeat(40);
        let changed = "b".repeat(40);
        let other = format!("{current}\trefs/heads/nested/{reference}\n");
        let found = |advertisement: &str| has_revision(advertisement, &current, reference);
        assert!(found(&format!("{current}\t{reference}\n")));
        assert!(found(&format!("{other}{current}\t{reference}\r\n")));
        assert!(!found(&format!("{changed}\t{reference}\n{other}")));
        assert!(!found(""));
    }
}
