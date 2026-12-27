//! Selects an updated fork executable only for an existing CCX daemon.

use std::collections::BTreeMap;
use std::path::Path;
use std::path::PathBuf;
use std::process::Stdio;
use std::time::Duration;

use anyhow::Result;
use codex_install_context::InstallContext;
use sha2::Digest;
use sha2::Sha256;
use tokio::process::Command;
use tokio::time::timeout;

use super::InstallMode;
use super::InstallRequest;
use crate::Daemon;
use crate::UpdateOutput;
use crate::UpdateStatus;
use crate::managed_install;
use crate::settings::DaemonSettings;

async fn output(executable: &Path, args: &[&str]) -> Option<std::process::Output> {
    let mut probe = Command::new(executable);
    #[cfg(windows)]
    probe.creation_flags(windows_sys::Win32::System::Threading::CREATE_NO_WINDOW);
    timeout(
        Duration::from_secs(5),
        probe
            .args(args)
            .stdin(Stdio::null())
            .kill_on_drop(true)
            .output(),
    )
    .await
    .ok()?
    .ok()
}

async fn ccx_executable(executable: &Path) -> bool {
    let Some(marker) = output(executable, &["--ccx-build-info"]).await else {
        return false;
    };
    if marker.status.success() {
        return serde_json::from_slice::<serde_json::Value>(&marker.stdout).is_ok_and(|info| {
            info["distribution"] == "ccx" && info["repository"] == "https://github.com/bh1cqx/codex"
        });
    }
    // Older fork releases expose the Command Center's token input only on the agents subcommand.
    output(executable, &["agents", "--help"])
        .await
        .is_some_and(|help| {
            help.status.success()
                && String::from_utf8_lossy(&help.stdout)
                    .lines()
                    .any(|line| line.split_whitespace().next() == Some("--web-token-stdin"))
        })
}

pub(super) async fn owns_daemon(daemon: &Daemon, settings: &DaemonSettings) -> Result<bool> {
    let selected = daemon.current_managed_codex_bin()?;
    if !selected.is_file() || !ccx_executable(&selected).await {
        return Ok(false);
    }
    let Some(backend) = daemon.running_backend_instance(settings).await? else {
        // A successful transport connection has an owner even if its protocol is unrecognized.
        return Ok(matches!(
            timeout(crate::client::CONTROL_SOCKET_RESPONSE_TIMEOUT, codex_uds::UnixStream::connect(&daemon.socket_path)).await,
            Ok(Err(error)) if matches!(error.kind(), std::io::ErrorKind::NotFound | std::io::ErrorKind::ConnectionRefused)
        ));
    };
    let peer = crate::client::probe(&daemon.socket_path).await.ok();
    let Some(pid) = peer
        .filter(|peer| peer.cooperative_restart)
        .and_then(|peer| peer.pid)
    else {
        return Ok(false);
    };
    let identity = managed_install::executable_identity(&selected).await?;
    backend.owns_server(pid, &identity).await
}

pub(super) fn replace_executable(
    stage: &Path,
    entrypoint: &str,
    executable: &Path,
    version: &str,
    identity: &managed_install::ExecutableIdentity,
    digests: &mut BTreeMap<PathBuf, blake3::Hash>,
) -> Result<String> {
    let app = stage.join("CodexCLI.app");
    if cfg!(target_os = "macos") && app.is_dir() {
        // A Cargo executable is unsigned by the original app bundle.
        std::fs::remove_dir_all(app)?;
    }
    let bin = stage.join(entrypoint);
    std::fs::copy(executable, &bin)?;
    let copied = managed_install::executable_identity_from_reader(std::fs::File::open(&bin)?)?;
    anyhow::ensure!(
        identity.same_contents(&copied),
        "the updated CCX executable changed while staging"
    );
    let alias = Path::new(entrypoint).with_file_name(if cfg!(windows) { "ccx.exe" } else { "ccx" });
    if stage.join(&alias).exists() {
        std::fs::remove_file(stage.join(&alias))?;
    }
    std::fs::hard_link(&bin, stage.join(&alias))
        .or_else(|_| std::fs::copy(&bin, stage.join(&alias)).map(|_| ()))?;
    let digest = blake3::Hash::from_bytes(copied.digest);
    digests.insert(entrypoint.into(), digest);
    digests.insert(alias.clone(), digest);
    let voice_path = Path::new("codex-resources/voice/manifest.json");
    if stage.join(voice_path).try_exists()? {
        let mut voice: serde_json::Value =
            serde_json::from_slice(&std::fs::read(stage.join(voice_path))?)?;
        let checksums = voice["sha256"]
            .as_object_mut()
            .ok_or_else(|| anyhow::anyhow!("invalid voice package checksums"))?;
        anyhow::ensure!(
            checksums.contains_key(entrypoint),
            "voice manifest does not cover the daemon executable"
        );
        let mut hasher = Sha256::new();
        std::io::copy(&mut std::fs::File::open(&bin)?, &mut hasher)?;
        let sha = format!("{:x}", hasher.finalize());
        if let Some(sum) = checksums.get_mut(&alias.to_string_lossy().replace('\\', "/")) {
            *sum = sha.clone().into();
        }
        checksums.insert(entrypoint.to_owned(), sha.into());
        voice["appVersion"] = version.into();
        let bytes = serde_json::to_vec_pretty(&voice)?;
        std::fs::write(stage.join(voice_path), &bytes)?;
        digests.insert(voice_path.into(), blake3::hash(&bytes));
    }
    let manifest = Path::new("codex-package.json");
    let mut metadata: serde_json::Value =
        serde_json::from_slice(&std::fs::read(stage.join(manifest))?)?;
    metadata["version"] = version.into();
    let bytes = serde_json::to_vec_pretty(&metadata)?;
    std::fs::write(stage.join(manifest), &bytes)?;
    digests.insert(manifest.into(), blake3::hash(&bytes));
    super::package_tree(stage, None, digests)
}

/// Pin the updated CLI in an existing CCX daemon, restarting it if it was running.
pub async fn update_ccx_daemon(updated_exe: &Path) -> Result<Option<UpdateOutput>> {
    update_ccx_daemon_if_owned(updated_exe, false, |_| Ok(true)).await
}

/// Apply the fork-only ownership guard to an explicit daemon package installation.
pub async fn update_ccx_daemon_if_owned(
    updated_exe: &Path,
    if_stopped: bool,
    confirm: impl FnOnce(&InstallRequest) -> Result<bool>,
) -> Result<Option<UpdateOutput>> {
    update(updated_exe, if_stopped, None, confirm).await
}

/// Refresh the daemon only while standalone/current still selects this new CLI package.
pub async fn update_ccx_daemon_for_standalone(
    updated_exe: &Path,
    root: &Path,
    expected: &Path,
) -> Result<Option<UpdateOutput>> {
    anyhow::ensure!(
        expected.canonicalize()?.parent() == Some(root.join("releases").canonicalize()?.as_path())
            && updated_exe
                .canonicalize()?
                .starts_with(expected.canonicalize()?),
        "the updated CLI does not belong to the expected standalone release"
    );
    update(updated_exe, false, Some((root, expected)), |_| Ok(true)).await
}

async fn update(
    updated_exe: &Path,
    if_stopped: bool,
    standalone: Option<(&Path, &Path)>,
    confirm: impl FnOnce(&InstallRequest) -> Result<bool>,
) -> Result<Option<UpdateOutput>> {
    crate::ensure_supported_platform()?;
    #[cfg(windows)]
    crate::backend::windows::ensure_not_elevated()?;
    let daemon = match Daemon::from_environment() {
        Err(error)
            if error
                .downcast_ref::<std::io::Error>()
                .is_some_and(|e| e.kind() == std::io::ErrorKind::NotFound) =>
        {
            return Ok(None);
        }
        result => result?,
    };
    let managed = daemon.current_managed_codex_bin()?;
    if !managed.is_file() || !ccx_executable(&managed).await {
        return super::install_output(&daemon, UpdateStatus::Unsupported)
            .await
            .map(Some);
    }
    let settings = daemon.load_settings().await?;
    let installed = updated_exe.canonicalize()?;
    anyhow::ensure!(
        ccx_executable(&installed).await,
        "the updated executable does not identify itself as CCX"
    );
    let context = InstallContext::from_exe(cfg!(target_os = "macos"), Some(&installed), None);
    let result = Box::pin(super::prepare_from_package(
        &daemon,
        &settings,
        InstallMode::Ccx {
            if_stopped,
            standalone,
        },
        context
            .package_layout
            .as_ref()
            .map(|layout| layout.package_dir.as_path()),
        &installed,
        confirm,
    ))
    .await?;
    match result {
        Some(status) => super::install_output(&daemon, status).await.map(Some),
        None => Ok(None),
    }
}
