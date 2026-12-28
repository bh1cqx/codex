use std::ffi::OsStr;
use std::path::Path;
use std::path::PathBuf;
use std::process::Command;

use anyhow::Context;
use anyhow::Result;

const INSTALL: &str = "cargo install --locked --git https://github.com/bh1cqx/codex --branch dev/browser-command-center --bin codex --bin ccx codex-cli";

#[cfg(any(not(debug_assertions), test))]
pub(super) fn owns_install(exe: &Path) -> Result<bool> {
    if let Some(home) = std::env::home_dir()
        && desktop_updater(&home, exe)?.is_some()
    {
        return Ok(true);
    }
    Ok(crate::cargo_update::installation(exe)?.is_some()
        || crate::standalone_update::selected_package(exe)?.is_some())
}

pub(super) async fn run() -> Result<()> {
    let exe = std::env::current_exe()?.canonicalize()?;
    if let Some(home) = std::env::home_dir()
        && let Some(updater) = desktop_updater(&home, &exe)?
    {
        let status = updater_command(&updater)
            .current_dir(
                updater
                    .parent()
                    .context("missing desktop installation directory")?,
            )
            .status()
            .with_context(|| {
                format!(
                    "could not run the CCX desktop updater at {}",
                    updater.display()
                )
            })?;
        anyhow::ensure!(status.success(), "CCX desktop update failed ({status})");
        return Ok(());
    }

    if crate::standalone_update::update(&exe).await? {
        return Ok(());
    }
    let Some((root, package)) = crate::cargo_update::installation(&exe)? else {
        anyhow::bail!(
            "Could not identify the CCX installation that owns {}. To install both commands from the fork, run:\n{INSTALL}",
            exe.display()
        );
    };
    let updated = crate::cargo_update::update(&root, &package)?;
    println!("CCX CLI is up to date at {}.", updated.display());

    if let Some(output) = codex_app_server_daemon::update_ccx_daemon(&updated)
        .await
        .context(
            "The CLI update succeeded. Run `ccx update` again to retry the CCX daemon update.",
        )?
    {
        println!("{}", output.message);
    }
    Ok(())
}

fn updater_command(program: &Path) -> Command {
    let mut command = Command::new(program);
    codex_protocol::shell_environment::scrub_non_inheritable_env_vars(&mut command);
    command
        .env_remove(codex_login::CODEX_ACCESS_TOKEN_ENV_VAR)
        .env_remove(codex_exec_server::CODEX_EXEC_SERVER_URL_ENV_VAR)
        .env_remove(codex_exec_server::CODEX_EXEC_SERVER_NOISE_REGISTRY_URL_ENV_VAR)
        .env_remove(codex_protocol::shell_environment::SPIFFE_ENDPOINT_SOCKET_ENV_VAR);
    command
}

fn desktop_updater(home: &Path, exe: &Path) -> Result<Option<PathBuf>> {
    let desktop = home.join(".local/share/ccx/desktop");
    let Some(bin) = exe.parent() else {
        return Ok(None);
    };
    let Some(release) = bin.parent() else {
        return Ok(None);
    };
    let release_id = release.file_name().and_then(OsStr::to_str).unwrap_or("");
    if !matches!(
        exe.file_name().and_then(OsStr::to_str),
        Some("codex" | "ccx")
    ) || bin.file_name() != Some(OsStr::new("bin"))
        || release_id.len() != 40
        || !release_id.bytes().all(|b| b.is_ascii_hexdigit())
        || release.parent() != desktop.join("releases").canonicalize().ok().as_deref()
    {
        return Ok(None);
    }
    let current = desktop.join("current").canonicalize().ok();
    // The desktop can advance its CLI while a busy daemon keeps the older release.
    let launcher = home.join(".local/bin/ccx").canonicalize().ok();
    let selected_cli = launcher.as_deref().is_some_and(|path| {
        path.parent() == Some(bin)
            && matches!(
                path.file_name().and_then(OsStr::to_str),
                Some("ccx" | "codex")
            )
    });
    anyhow::ensure!(
        current.as_deref() == Some(release) || selected_cli,
        "This CCX desktop release has been superseded. Run the installed `ccx update`."
    );
    let helper = desktop.join("update");
    anyhow::ensure!(
        helper.is_file(),
        "Missing CCX desktop updater at {}.",
        helper.display()
    );
    Ok(Some(helper))
}
