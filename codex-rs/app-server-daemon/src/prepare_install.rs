//! Installs complete CLI packages after confirmation. Initial starts preserve
//! existing selections; explicit replacements migrate to dedicated packages and stay pinned.
//! WinGet sources are verified in their original layout before staging a canonical daemon package.

use std::collections::BTreeMap;
use std::io::ErrorKind;
use std::io::Read;
use std::io::Write;
use std::path::Path;
use std::path::PathBuf;

use anyhow::Context;
use anyhow::Result;
use anyhow::anyhow;
use codex_install_context::CodexPackageManifest;
use codex_install_context::InstallContext;

use crate::Daemon;
use crate::UpdateStatus;
use crate::install_lock::acquire_install_lock;
use crate::managed_install;
use crate::settings::DaemonSettings;

#[path = "ccx_install.rs"]
mod ccx;
pub use ccx::update_ccx_daemon;
pub use ccx::update_ccx_daemon_for_standalone;
pub use ccx::update_ccx_daemon_if_owned;

/// The complete CLI package offered for a daemon installation.
pub struct InstallRequest {
    pub source: PathBuf,
    pub version: String,
    pub destination: PathBuf,
    pub installed_version: Option<String>,
    pub restart_required: bool,
}

/// Check the command aliases and all mandatory tools for this platform.
pub fn standalone_cli_package_complete(package: &Path) -> bool {
    let suffix = std::env::consts::EXE_SUFFIX;
    validate_package(package, &format!("bin/codex{suffix}")).is_ok()
        && [
            format!("bin/ccx{suffix}"),
            format!("bin/codex-exec-server{suffix}"),
        ]
        .iter()
        .all(|name| {
            let Ok(meta) = package.join(name).metadata() else {
                return false;
            };
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                if meta.permissions().mode() & 0o111 == 0 {
                    return false;
                }
            }
            meta.is_file()
        })
        && standalone_alias_matches(
            &package.join(format!("bin/codex{suffix}")),
            &package.join(format!("bin/ccx{suffix}")),
        )
        .unwrap_or(false)
}

fn standalone_alias_matches(entry: &Path, alias: &Path) -> Result<bool> {
    let entry_meta = entry.metadata()?;
    let alias_meta = alias.metadata()?;
    if alias_meta.len() != entry_meta.len() {
        return Ok(false);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if (alias_meta.dev(), alias_meta.ino()) == (entry_meta.dev(), entry_meta.ino()) {
            return Ok(true);
        }
    }
    // Some extractors materialize the hardlink as a separate file.
    let identity =
        |file| managed_install::executable_identity_from_reader(std::fs::File::open(file)?);
    Ok(identity(entry)?.same_contents(&identity(alias)?))
}

/// Select a locally built standalone release only while the invoking package still owns current.
pub async fn select_standalone_cli_release(
    root: &Path,
    previous: &Path,
    staged: Option<&Path>,
    commit: &str,
) -> Result<PathBuf> {
    anyhow::ensure!(
        commit.len() == 40 && commit.bytes().all(|b| b.is_ascii_hexdigit()),
        "expected a full Git commit"
    );
    let releases = root.join("releases").canonicalize()?;
    anyhow::ensure!(
        previous.parent() == Some(&releases),
        "unexpected standalone package root"
    );
    let mut release = if staged.is_some() {
        releases.join(format!("ccx-{commit}"))
    } else {
        previous.to_owned()
    };
    let home = root
        .parent()
        .and_then(Path::parent)
        .context("invalid standalone root")?;
    let expected = || -> Result<PathBuf> {
        let current = root.join("current").canonicalize()?;
        anyhow::ensure!(
            current == previous || current == release,
            "the selected standalone installation changed during the update; run the installed ccx update again"
        );
        Ok(current)
    };
    expected()?;
    // Old daemons share current with the CLI. Migrate while their saved PID still matches it.
    if managed_install::package_root(home) == root {
        let executable = staged
            .unwrap_or(previous)
            .join("bin")
            .join(format!("codex{}", std::env::consts::EXE_SUFFIX));
        let _outcome = ccx::update_ccx_daemon(&executable).await?;
    }
    let _lock = acquire_install_lock(root).await?;
    let current = expected()?;
    anyhow::ensure!(
        managed_install::package_root(home) != root,
        "another daemon still owns the shared standalone selection; update it separately and retry ccx update"
    );
    if let Some(staged) = staged {
        let mut repair_number = 0_u32;
        while release.try_exists()? && !standalone_cli_package_complete(&release) {
            anyhow::ensure!(
                release.canonicalize()? == release,
                "unexpected standalone repair path"
            );
            repair_number += 1;
            release = releases.join(format!("ccx-{commit}-repair-{repair_number}"));
        }
        if release.try_exists()? {
            anyhow::ensure!(
                release.canonicalize()? == release
                    && package_tree(&release, None, &mut BTreeMap::new())?
                        == package_tree(staged, None, &mut BTreeMap::new())?,
                "the existing release differs from the newly built CCX package"
            );
        } else {
            std::fs::rename(staged, &release)?;
        }
    }
    let marker = root.join("auto-update-version");
    if marker.try_exists()? {
        std::fs::remove_file(marker)?;
    }
    if current != release {
        select_package(root, &release, Some(&current))?;
    }
    Ok(release)
}

fn select_package(root: &Path, release: &Path, previous: Option<&Path>) -> Result<()> {
    #[cfg(unix)]
    {
        let temporary = tempfile::TempDir::new_in(root)?;
        let link = temporary.path().join("current");
        std::os::unix::fs::symlink(release, &link)?;
        std::fs::rename(link, root.join("current"))?;
    }
    #[cfg(windows)]
    windows::select_release(root, release)?;
    if let Err(error) = crate::release_pruning::record_selection(root, previous) {
        tracing::warn!(%error, "failed to record package selection for pruning");
    }
    Ok(())
}

/// Prepare a missing package while the caller holds the daemon operation lock.
pub(super) async fn prepare(daemon: &Daemon, settings: &DaemonSettings) -> Result<()> {
    let source = InstallContext::current().package_layout.as_ref();
    // Keep package replacement state out of the CLI dispatcher's async stack frame.
    Box::pin(prepare_from_package(
        daemon,
        settings,
        InstallMode::Missing,
        source.map(|layout| layout.package_dir.as_path()),
        &std::env::current_exe()?,
        |_| Ok(true),
    ))
    .await
    .map(|_| ())
}

/// Select this CLI's complete package and pin it, restarting only a running daemon.
/// Returns None when the user cancels without changing the installation.
pub async fn update_from_cli(
    confirm: impl FnOnce(&InstallRequest) -> Result<bool>,
) -> Result<Option<crate::UpdateOutput>> {
    update_from_cli_with_mode(InstallMode::Replace, confirm).await
}

/// Select this CLI's package only while the managed daemon is stopped.
/// Returns a deferred status if a running process or pending launch owns the daemon.
pub async fn update_from_cli_if_stopped(
    confirm: impl FnOnce(&InstallRequest) -> Result<bool>,
) -> Result<Option<crate::UpdateOutput>> {
    update_from_cli_with_mode(InstallMode::ReplaceIfStopped, confirm).await
}

async fn update_from_cli_with_mode(
    mode: InstallMode<'_>,
    confirm: impl FnOnce(&InstallRequest) -> Result<bool>,
) -> Result<Option<crate::UpdateOutput>> {
    crate::ensure_supported_platform()?;
    #[cfg(windows)]
    crate::backend::windows::ensure_not_elevated()?;
    let daemon = Daemon::from_environment()?;
    crate::update_policy::ensure_allowed(&daemon).await?;
    let settings = daemon.load_settings().await?;
    let source = InstallContext::current().package_layout.as_ref();
    let Some(status) = Box::pin(prepare_from_package(
        &daemon,
        &settings,
        mode,
        source.map(|layout| layout.package_dir.as_path()),
        &std::env::current_exe()?,
        confirm,
    ))
    .await?
    else {
        return Ok(None);
    };
    install_output(&daemon, status).await.map(Some)
}

async fn install_output(daemon: &Daemon, status: UpdateStatus) -> Result<crate::UpdateOutput> {
    let managed_codex_path = daemon.current_managed_codex_bin()?;
    if status == UpdateStatus::Unsupported {
        return Ok(crate::UpdateOutput {
            status,
            managed_codex_path,
            installed_version: None,
            running_version: None,
            message: "Skipped the daemon update: no matching CCX daemon installation.".to_string(),
        });
    }
    if status == UpdateStatus::Deferred {
        return Ok(crate::UpdateOutput {
            status,
            managed_codex_path,
            installed_version: None,
            running_version: None,
            message: "Daemon update deferred. Retry when the managed daemon has stopped."
                .to_string(),
        });
    }
    Ok(crate::UpdateOutput {
        status,
        installed_version: Some(managed_install::managed_codex_version(&managed_codex_path).await?),
        running_version: crate::client::probe(&daemon.socket_path)
            .await
            .ok()
            .map(|info| info.app_server_version),
        managed_codex_path,
        message: if status == UpdateStatus::NoUpdate {
            "The daemon already uses the selected CLI package.".to_string()
        } else {
            "The CLI package is selected and pinned. Run `codex app-server daemon update` to return to production updates.".to_string()
        },
    })
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum InstallMode<'a> {
    Missing,
    Replace,
    ReplaceIfStopped,
    Ccx {
        if_stopped: bool,
        standalone: Option<(&'a Path, &'a Path)>,
    },
}

async fn managed_daemon_active(daemon: &Daemon, settings: &DaemonSettings) -> Result<bool> {
    // A startup reservation may precede the PID file that selects its package namespace.
    for pid in [crate::DAEMON_PID_FILE_NAME, crate::LEGACY_PID_FILE_NAME] {
        let mut paths = daemon.backend_paths(settings);
        paths.pid_file.set_file_name(pid);
        anyhow::ensure!(
            !paths.pid_file.is_symlink(),
            "cannot verify daemon PID file {}",
            paths.pid_file.display()
        );
        let backend = crate::backend::pid_backend(paths);
        if backend.is_starting_or_running().await? {
            return Ok(true);
        }
    }
    Ok(false)
}

fn package_executable<'a>(root: &Path, entrypoint: &'a str) -> &'a Path {
    if cfg!(target_os = "macos") && root.join("CodexCLI.app").is_dir() {
        Path::new("CodexCLI.app/Contents/MacOS/codex")
    } else {
        Path::new(entrypoint)
    }
}

async fn deferred_update(
    source: &Path,
    entrypoint: &str,
    running_identity: &managed_install::ExecutableIdentity,
) -> Result<Option<UpdateStatus>> {
    let exe = source
        .join(package_executable(source, entrypoint))
        .canonicalize()?;
    anyhow::ensure!(
        exe.starts_with(source.canonicalize()?),
        "package link escapes its root"
    );
    anyhow::ensure!(
        managed_install::executable_identity(&exe)
            .await?
            .same_contents(running_identity),
        "the CLI package differs from the running executable"
    );
    Ok(Some(UpdateStatus::Deferred))
}

async fn prepare_from_package(
    daemon: &Daemon,
    settings: &DaemonSettings,
    mode: InstallMode<'_>,
    source: Option<&Path>,
    running_exe: &Path,
    confirm: impl FnOnce(&InstallRequest) -> Result<bool>,
) -> Result<Option<UpdateStatus>> {
    let home = daemon
        .settings_file
        .parent()
        .and_then(Path::parent)
        .context("daemon settings path has no Codex home")?;
    let previous_root = managed_install::package_root(home);
    let root = home.join("packages/app-server-daemon");
    anyhow::ensure!(
        daemon.managed_codex_bin.starts_with(&previous_root),
        "daemon package location changed; retry the command"
    );
    if mode == InstallMode::Missing {
        if previous_root != root
            || daemon.running_backend_instance(settings).await?.is_some()
            || crate::client::probe(&daemon.socket_path).await.is_ok()
        {
            return Ok(Some(UpdateStatus::NoUpdate));
        }
        if !matches!(root.join("current").symlink_metadata(), Err(error) if error.kind() == std::io::ErrorKind::NotFound)
        {
            daemon.ensure_managed_codex_bin()?;
            return Ok(Some(UpdateStatus::NoUpdate));
        }
    }
    let ccx_only = matches!(mode, InstallMode::Ccx { .. });
    if ccx_only && !ccx::owns_daemon(daemon, settings).await? {
        return Ok(Some(UpdateStatus::Unsupported));
    }
    std::fs::create_dir_all(&root)?;
    anyhow::ensure!(
        managed_install::package_root(home) == previous_root,
        "daemon package location changed; retry the command"
    );
    let conditional = matches!(
        mode,
        InstallMode::ReplaceIfStopped | InstallMode::Ccx { if_stopped: true, .. }
    );
    let running = if conditional {
        managed_daemon_active(daemon, settings).await?
    } else {
        daemon.running_backend_instance(settings).await?.is_some()
    };
    anyhow::ensure!(
        running || crate::client::probe(&daemon.socket_path).await.is_err(),
        "app server is running but is not managed by codex app-server daemon"
    );
    let selected = managed_install::managed_codex_bin(home);
    let current = previous_root.join("current");
    let previous_release = current.canonicalize().ok();
    // Two dangling selections can have different targets even though neither resolves.
    let previous_link = std::fs::read_link(&current).ok();
    let installed = selected.is_file();
    let selection_unchanged = || {
        current.canonicalize().ok() == previous_release
            && std::fs::read_link(&current).ok() == previous_link
            && managed_install::managed_codex_bin(home).is_file() == installed
    };
    if !installed {
        anyhow::ensure!(
            !running || conditional,
            "stop the daemon with `codex app-server daemon stop` before repairing its package"
        );
        if previous_root == root && previous_link.is_none() {
            anyhow::ensure!(
                matches!(current.symlink_metadata(), Err(error) if error.kind() == std::io::ErrorKind::NotFound),
                "cannot replace {}; move the incomplete selection aside before retrying",
                current.display()
            );
        }
    }
    anyhow::ensure!(
        mode != InstallMode::Missing || (previous_link.is_none() && !installed),
        "daemon selection changed; retry the command"
    );
    // For Cargo installs, copy helpers from the selected daemon and replace its executable in staging.
    let loose = ccx_only && source.is_none();
    let installed_layout = if loose {
        InstallContext::from_exe(cfg!(target_os = "macos"), Some(&selected), None).package_layout
    } else {
        None
    };
    let source = source
        .or_else(|| installed_layout.as_ref().map(|layout| layout.package_dir.as_path()))
        .context("this CLI has no complete local package; install a packaged Codex CLI or use the standalone installer")?;
    anyhow::ensure!(
        !root.canonicalize()?.starts_with(source.canonicalize()?),
        "CODEX_HOME must be outside the source CLI package"
    );
    let manifest_bytes = std::fs::read(source.join("codex-package.json"))?;
    let manifest: CodexPackageManifest = serde_json::from_slice(&manifest_bytes)?;
    let version = if loose {
        managed_install::managed_codex_version(running_exe).await?
    } else {
        manifest.version.to_string()
    };
    let target = platform_target()?;
    let mut metadata: serde_json::Value = serde_json::from_slice(&manifest_bytes)?;
    let entrypoint = if cfg!(windows) {
        "bin/codex.exe"
    } else {
        "bin/codex"
    };
    let source_entrypoint = metadata["entrypoint"].as_str().unwrap_or_default();
    let winget = cfg!(windows)
        && metadata["layoutVersion"] == 1
        && source_entrypoint == format!("codex-{target}.exe");
    anyhow::ensure!(
        metadata["target"] == target && (source_entrypoint == entrypoint || winget),
        "the CLI package does not match this platform or executable"
    );
    validate_package(source, source_entrypoint)?;
    // A local build may replace the executable while confirmation is pending.
    let running_identity = managed_install::executable_identity(running_exe).await?;
    if conditional && running {
        if loose {
            return Ok(Some(UpdateStatus::Deferred));
        }
        return deferred_update(source, source_entrypoint, &running_identity).await;
    }
    if mode != InstallMode::Missing {
        if !confirm(&InstallRequest {
            source: source.to_path_buf(),
            version: version.clone(),
            destination: root.clone(),
            installed_version: tokio::time::timeout(
                std::time::Duration::from_secs(5),
                managed_install::managed_codex_version(&selected),
            )
            .await
            .ok()
            .and_then(Result::ok),
            restart_required: running,
        })? {
            return Ok(None);
        }
    } else {
        daemon.diagnostic(format_args!(
            "Installing daemon from CLI version {version} into {}...",
            root.display()
        ));
    }
    // Confirmation must not block lifecycle commands. Recheck the approved
    // selection and running state once this operation owns both locks.
    let _operation_lock = if mode != InstallMode::Missing {
        Some(daemon.acquire_operation_lock().await?)
    } else {
        None // Initial startup already holds the operation lock.
    };
    let current_settings = if mode != InstallMode::Missing {
        crate::update_policy::ensure_allowed(daemon).await?;
        Some(daemon.load_settings().await?)
    } else {
        None
    };
    let settings = current_settings.as_ref().unwrap_or(settings);
    let _install_lock = acquire_install_lock(&root).await?;
    let _standalone_lock = if let InstallMode::Ccx {
        standalone: Some((standalone, expected)),
        ..
    } = mode
    {
        anyhow::ensure!(
            standalone.canonicalize()? != root.canonicalize()?,
            "invalid standalone installer root"
        );
        let lock = acquire_install_lock(standalone).await?;
        anyhow::ensure!(
            standalone.join("current").canonicalize()? == expected.canonicalize()?,
            "a newer CLI update superseded this daemon update"
        );
        Some(lock)
    } else {
        None
    };
    if ccx_only && !ccx::owns_daemon(daemon, settings).await? {
        return Ok(Some(UpdateStatus::Unsupported));
    }
    // A concurrent start can create the initial selection and change the selected PID namespace.
    if conditional && managed_daemon_active(daemon, settings).await? {
        if loose {
            return Ok(Some(UpdateStatus::Deferred));
        }
        return deferred_update(source, source_entrypoint, &running_identity).await;
    }
    anyhow::ensure!(
        managed_install::package_root(home) == previous_root,
        "daemon package location changed; retry the command"
    );
    if mode == InstallMode::Missing && managed_install::managed_codex_bin(home).is_file() {
        return Ok(Some(UpdateStatus::NoUpdate));
    }
    anyhow::ensure!(
        selection_unchanged(),
        "daemon selection changed while awaiting confirmation; retry the command"
    );
    let backend = if conditional {
        None
    } else {
        let backend = daemon.running_backend_instance(settings).await?;
        anyhow::ensure!(
            backend.is_some() == running,
            "daemon running state changed while awaiting confirmation; retry the command"
        );
        backend
    };
    let stable = stable_version(&version).is_some();
    let releases = root.join("releases");
    std::fs::create_dir_all(&releases)?;
    let stage = tempfile::Builder::new()
        .prefix(".staging.")
        .tempdir_in(&releases)?;
    let mut staged_digests = BTreeMap::new();
    let digest = package_tree(source, Some(stage.path()), &mut staged_digests)?;
    let staged_exe = package_executable(stage.path(), source_entrypoint);
    anyhow::ensure!(
        package_tree(source, /*destination*/ None, &mut BTreeMap::new())? == digest
            && std::fs::read(stage.path().join("codex-package.json"))? == manifest_bytes
            && (loose
                || staged_digests.get(staged_exe).map(blake3::Hash::as_bytes)
                    == Some(&running_identity.digest)),
        "the CLI package changed while preparing the daemon or differs from the running executable"
    );
    // Reverse the WinGet archive's root filenames only after verifying the copied
    // source. Hash the final tree for reuse, since it now differs from the source.
    let digest = if loose {
        anyhow::ensure!(
            source_entrypoint == entrypoint,
            "unsupported installed CCX daemon package layout"
        );
        ccx::replace_executable(
            stage.path(),
            entrypoint,
            running_exe,
            &version,
            &running_identity,
            &mut staged_digests,
        )?
    } else if winget {
        std::fs::create_dir_all(stage.path().join("bin"))?;
        #[cfg(windows)]
        for (from, to) in [
            (staged_exe, Path::new(entrypoint)),
            (
                Path::new("codex-code-mode-host.exe"),
                Path::new("bin/codex-code-mode-host.exe"),
            ),
        ] {
            windows::publish_release(&stage.path().join(from), &stage.path().join(to)).await?;
            if let Some(digest) = staged_digests.remove(from) {
                staged_digests.insert(to.to_path_buf(), digest);
            }
        }
        let voice_path = stage.path().join("codex-resources/voice/manifest.json");
        if voice_path.try_exists()? {
            let mut voice: serde_json::Value =
                serde_json::from_slice(&std::fs::read(&voice_path)?)?;
            let checksums = voice["sha256"]
                .as_object_mut()
                .context("invalid WinGet voice manifest checksums")?;
            let checksum = checksums
                .remove(source_entrypoint)
                .context("WinGet voice manifest is missing the CLI checksum")?;
            checksums.insert(entrypoint.to_string(), checksum);
            let bytes = serde_json::to_vec_pretty(&voice)?;
            std::fs::write(voice_path, &bytes)?;
            staged_digests.insert(
                PathBuf::from("codex-resources/voice/manifest.json"),
                blake3::hash(&bytes),
            );
        }
        metadata["entrypoint"] = entrypoint.into();
        let bytes = serde_json::to_vec_pretty(&metadata)?;
        std::fs::write(stage.path().join("codex-package.json"), &bytes)?;
        staged_digests.insert(PathBuf::from("codex-package.json"), blake3::hash(&bytes));
        package_tree(stage.path(), /*destination*/ None, &mut staged_digests)?
    } else {
        digest
    };
    validate_package(stage.path(), entrypoint)?;
    let binary_version =
        managed_install::managed_codex_version(&stage.path().join(entrypoint)).await?;
    anyhow::ensure!(
        (!loose && !stable) || version == binary_version,
        "the CLI package version does not match its executable"
    );
    let mut name = if stable && mode == InstallMode::Missing {
        format!("{version}-{target}")
    } else {
        format!("local-{digest}-{target}")
    };
    let mut release = releases.join(&name);
    // A pinned copy of this very CLI may have lost its executable. Keep that
    // directory intact and use a distinct, reusable local release name.
    while mode != InstallMode::Missing
        && release.is_dir()
        && !release.join(entrypoint).try_exists()?
    {
        let alternate = blake3::hash(name.as_bytes());
        name = format!("local-{alternate}-{target}");
        release = releases.join(&name);
    }
    if !installed {
        if mode != InstallMode::Missing {
            crate::update_policy::ensure_allowed(daemon).await?;
        }
        // Check both PID namespaces under the locks before publishing: even
        // creating the release can make a dangling selection live again.
        for (pid, updater) in [
            (
                crate::DAEMON_PID_FILE_NAME,
                crate::DAEMON_UPDATE_PID_FILE_NAME,
            ),
            (
                crate::LEGACY_PID_FILE_NAME,
                crate::LEGACY_UPDATE_PID_FILE_NAME,
            ),
        ] {
            let mut paths = daemon.backend_paths(settings);
            paths.pid_file.set_file_name(pid);
            paths.update_pid_file.set_file_name(updater);
            for path in [&paths.pid_file, &paths.update_pid_file] {
                anyhow::ensure!(
                    !path.is_symlink(),
                    "cannot verify daemon PID file {}",
                    path.display()
                );
            }
            anyhow::ensure!(
                !crate::backend::pid_backend(paths.clone())
                    .is_starting_or_running()
                    .await?
                    && !crate::backend::pid_update_loop_backend(paths)
                        .is_starting_or_running()
                        .await?,
                "the daemon or updater is starting or running; both must be stopped before repairing the package"
            );
        }
        anyhow::ensure!(
            managed_install::package_root(home) == previous_root
                && selection_unchanged()
                && crate::client::probe(&daemon.socket_path).await.is_err(),
            "daemon selection or socket ownership changed while preparing its package; retry the command"
        );
    }
    #[cfg(windows)]
    windows::validate_selection(&root)?;
    if release.try_exists()? {
        anyhow::ensure!(
            !release.symlink_metadata()?.file_type().is_symlink()
                && package_tree(&release, /*destination*/ None, &mut BTreeMap::new())? == digest,
            "an existing daemon release has different contents; refusing to overwrite it"
        );
    } else {
        #[cfg(unix)]
        if !stage.path().join("codex").exists() {
            std::os::unix::fs::symlink("bin/codex", stage.path().join("codex"))?;
        }
        #[cfg(windows)]
        windows::publish_release(stage.path(), &release).await?;
        #[cfg(not(windows))]
        std::fs::rename(stage.path(), &release)?;
    }
    let release = release.canonicalize()?;
    if ccx_only
        && previous_root == root
        && previous_release.as_ref() == Some(&release)
        && !root.join("auto-update-version").exists()
    {
        return Ok(Some(UpdateStatus::NoUpdate));
    }
    let standalone = home.join("packages/standalone");
    let canonical_source = source.canonicalize()?;
    let follows_latest = mode == InstallMode::Missing
        && stable
        && (standalone.join("current").canonicalize().ok().as_deref()
            != Some(canonical_source.as_path())
            || std::fs::read_to_string(standalone.join("auto-update-version"))
                .ok()
                .as_deref()
                == canonical_source.file_name().and_then(|name| name.to_str()));
    anyhow::ensure!(
        managed_install::package_root(home) == previous_root
            && (backend.is_some() || crate::client::probe(&daemon.socket_path).await.is_err()),
        "daemon package location or socket ownership changed while preparing its package; retry the command"
    );
    #[cfg(windows)]
    if backend.is_some() {
        crate::backend::windows::ensure_detached_launch(&release.join(entrypoint))?;
    }
    if mode != InstallMode::Missing && installed {
        crate::update_policy::ensure_allowed(daemon).await?;
        let stopped = async {
            crate::backend::pid_update_loop_backend(daemon.backend_paths(settings))
                .stop()
                .await?;
            anyhow::ensure!(
                managed_install::package_root(home) == previous_root && selection_unchanged(),
                "daemon selection changed while preparing its package; retry the command"
            );
            if let Some(backend) = &backend {
                if let Err(error) = crate::thread_recovery::discard_pending(daemon) {
                    eprintln!(
                        "warning: failed to clear stale daemon recovery before replacement: {error}"
                    );
                }
                if ccx_only {
                    backend
                        .stop_for_restart(settings.shutdown_grace_seconds)
                        .await?;
                } else {
                    backend
                        .stop_with_grace(settings.shutdown_grace_seconds)
                        .await?;
                }
            }
            Ok::<(), anyhow::Error>(())
        }
        .await;
        if let Err(error) = stopped {
            if let Err(restore_error) = async {
                daemon
                    .current_installation()?
                    .ensure_managed_updater(settings)
                    .await
            }
            .await
            {
                eprintln!(
                    "warning: failed to restore the daemon updater after replacement failed: {restore_error:#}"
                );
            }
            return Err(error);
        }
    }
    let marker = root.join("auto-update-version");
    if follows_latest {
        let temporary = tempfile::NamedTempFile::new_in(&root)?;
        std::fs::write(temporary.path(), &name)?;
        temporary.persist(marker)?;
    } else if marker.exists() {
        std::fs::remove_file(marker)?;
    }
    if previous_release.as_deref() != Some(release.as_path()) {
        select_package(&root, &release, previous_release.as_deref())?;
    }
    if backend.is_some() {
        let selected = Daemon {
            pid_file: daemon.pid_file.with_file_name(crate::DAEMON_PID_FILE_NAME),
            update_pid_file: daemon
                .update_pid_file
                .with_file_name(crate::DAEMON_UPDATE_PID_FILE_NAME),
            managed_codex_bin: root.join("current").join(entrypoint),
            ..daemon.clone()
        };
        let backend = crate::backend::pid_backend(selected.backend_paths(settings));
        let result = if ccx_only {
            backend.start_after_ccx_update().await
        } else {
            backend.start().await
        };
        result.context("daemon package selected but could not start; retry with `codex app-server daemon start`")?;
        selected.wait_until_ready().await?;
    }
    if let Err(error) = crate::release_pruning::prune(daemon, &root, settings).await {
        tracing::debug!(%error, "skipped daemon release pruning");
    }
    Ok(Some(UpdateStatus::Updated))
}

/// Hash the complete tree and optionally copy those same bytes. Relative file
/// links are materialized; escaping links and directory links are rejected.
/// Only reuse digests for a private staging directory; source and release
/// validation must pass a fresh map.
fn package_tree(
    root: &Path,
    destination: Option<&Path>,
    file_digests: &mut BTreeMap<PathBuf, blake3::Hash>,
) -> Result<String> {
    let canonical_root = root.canonicalize()?;
    let mut hasher = blake3::Hasher::new();
    let mut buffer = vec![0; 1024 * 1024];
    let mut paths = vec![root.to_path_buf()];
    while let Some(path) = paths.pop() {
        let relative = path.strip_prefix(root)?;
        // The Unix installer adds this alias outside the package layout.
        if cfg!(unix)
            && relative == Path::new("codex")
            && std::fs::read_link(&path).ok().as_deref() == Some(Path::new("bin/codex"))
        {
            continue;
        }
        anyhow::ensure!(
            path.canonicalize()?.starts_with(&canonical_root),
            "package link escapes its root"
        );
        let metadata = path.metadata()?;
        hasher.update(relative.as_os_str().as_encoded_bytes());
        hasher.update(&[0]);
        if metadata.is_dir() {
            anyhow::ensure!(
                !path.symlink_metadata()?.file_type().is_symlink(),
                "package contains a directory link"
            );
            hasher.update(b"directory");
            if let Some(destination) = destination
                && !relative.as_os_str().is_empty()
            {
                std::fs::create_dir(destination.join(relative))?;
            }
            let mut entries = std::fs::read_dir(&path)?
                .map(|entry| entry.map(|entry| entry.path()))
                .collect::<std::io::Result<Vec<_>>>()?;
            entries.sort();
            paths.extend(entries);
        } else {
            anyhow::ensure!(metadata.is_file(), "package contains an unsupported file");
            let digest = if let Some(digest) = file_digests.get(relative)
                && destination.is_none()
            {
                *digest
            } else {
                let mut source = std::fs::File::open(&path)?;
                let mut staged = destination
                    .map(|directory| std::fs::File::create_new(directory.join(relative)))
                    .transpose()?;
                let mut file_hasher = blake3::Hasher::new();
                loop {
                    match source.read(&mut buffer) {
                        Ok(0) => break,
                        Ok(n) => {
                            let chunk = &buffer[..n];
                            file_hasher.update(chunk);
                            if let Some(file) = &mut staged {
                                file.write_all(chunk)?;
                            }
                        }
                        Err(err) if err.kind() == ErrorKind::Interrupted => continue,
                        Err(err) => return Err(err.into()),
                    }
                }
                if let Some(file) = staged {
                    file.set_permissions(metadata.permissions())?;
                }
                let digest = file_hasher.finalize();
                file_digests.insert(relative.to_path_buf(), digest);
                digest
            };
            hasher.update(b"file");
            hasher.update(digest.as_bytes());
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                hasher.update(&(metadata.permissions().mode() & 0o777).to_le_bytes());
            }
        }
    }
    Ok(hasher.finalize().to_hex().to_string())
}

fn stable_version(value: &str) -> Option<semver::Version> {
    let version = semver::Version::parse(value).ok()?;
    (version.pre.is_empty()
        && version.build.is_empty()
        && (version.major, version.minor, version.patch) != (0, 0, 0))
        .then_some(version)
}

fn validate_package(root: &Path, entrypoint: &str) -> Result<()> {
    let code_mode_host = Path::new(entrypoint).with_file_name(if cfg!(windows) {
        "codex-code-mode-host.exe"
    } else {
        "codex-code-mode-host"
    });
    let code_mode_host = code_mode_host.to_string_lossy();
    let mut names = vec![
        "codex-package.json",
        entrypoint,
        code_mode_host.as_ref(),
        if cfg!(windows) {
            "codex-path/rg.exe"
        } else {
            "codex-path/rg"
        },
    ];
    if cfg!(windows) {
        names.extend([
            "codex-resources/codex-command-runner.exe",
            "codex-resources/codex-windows-sandbox-setup.exe",
        ]);
    } else if cfg!(target_os = "linux") {
        names.push("codex-resources/bwrap");
    }
    for name in names {
        if !root.join(name).is_file() {
            return Err(anyhow!(
                "local Codex package is missing {name}; reinstall the CLI or use the standalone installer"
            ));
        }
        #[cfg(unix)]
        if name != "codex-package.json" {
            use std::os::unix::fs::PermissionsExt;
            if std::fs::metadata(root.join(name))?.permissions().mode() & 0o111 == 0 {
                return Err(anyhow!(
                    "local Codex package file {name} is not executable; reinstall the CLI or use the standalone installer"
                ));
            }
        }
    }
    Ok(())
}

fn platform_target() -> Result<&'static str> {
    match (std::env::consts::OS, std::env::consts::ARCH) {
        ("macos", "aarch64") => Ok("aarch64-apple-darwin"),
        ("macos", "x86_64") => Ok("x86_64-apple-darwin"),
        ("linux", "aarch64") if cfg!(target_env = "gnu") => Ok("aarch64-unknown-linux-gnu"),
        ("linux", "aarch64") => Ok("aarch64-unknown-linux-musl"),
        ("linux", "x86_64") if cfg!(target_env = "gnu") => Ok("x86_64-unknown-linux-gnu"),
        ("linux", "x86_64") => Ok("x86_64-unknown-linux-musl"),
        ("windows", "aarch64") => Ok("aarch64-pc-windows-msvc"),
        ("windows", "x86_64") => Ok("x86_64-pc-windows-msvc"),
        (os, arch) => Err(anyhow!("unsupported packaged daemon platform {os}/{arch}")),
    }
}

#[cfg(windows)]
#[path = "prepare_install_windows.rs"]
mod windows;

#[cfg(test)]
#[path = "prepare_install_tests.rs"]
mod tests;
