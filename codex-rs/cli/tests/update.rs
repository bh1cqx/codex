use anyhow::Result;
use predicates::str::contains;
use std::path::Path;
use tempfile::TempDir;

fn codex_command(home: &Path) -> Result<assert_cmd::Command> {
    let mut cmd = assert_cmd::Command::new(codex_utils_cargo_bin::cargo_bin("codex")?);
    cmd.env("HOME", home)
        .env("USERPROFILE", home)
        .env("CARGO_HOME", home.join("cargo"))
        .env("CODEX_HOME", home);
    Ok(cmd)
}

#[test]
fn unidentified_install_reports_the_fork_install_command() -> Result<()> {
    let home = TempDir::new()?;
    codex_command(home.path())?
        .env("CODEX_MANAGED_BY_NPM", "1")
        .arg("update")
        .assert()
        .failure()
        .stderr(contains("Could not identify the CCX installation"))
        .stderr(contains("https://github.com/bh1cqx/codex"));
    Ok(())
}

#[test]
fn fork_identity_can_be_read_without_starting_a_session() -> Result<()> {
    let home = TempDir::new()?;
    let result = codex_command(home.path())?
        .arg("--ccx-build-info")
        .assert()
        .success();
    let info: serde_json::Value = serde_json::from_slice(&result.get_output().stdout)?;
    assert_eq!(info["distribution"], "ccx");
    assert_eq!(info["repository"], "https://github.com/bh1cqx/codex");
    assert!(
        info["commit"]
            .as_str()
            .is_some_and(|commit| !commit.is_empty())
    );
    Ok(())
}

#[cfg(unix)]
#[test]
fn desktop_update_uses_the_selected_install_and_propagates_its_result() -> Result<()> {
    use std::fs;
    use std::os::unix::fs::symlink;

    let home = TempDir::new()?;
    let home = home.path().canonicalize()?;
    let desktop = home.join(".local/share/ccx/desktop");
    let release = desktop.join("releases").join("a".repeat(40));
    let bin = release.join("bin");
    let launchers = home.join(".local/bin");
    fs::create_dir_all(&bin)?;
    fs::create_dir_all(&launchers)?;
    let installed = bin.join("codex");
    let original = codex_utils_cargo_bin::cargo_bin("codex")?;
    if fs::hard_link(&original, &installed).is_err() {
        fs::copy(&original, &installed)?;
    }
    symlink("codex", bin.join("ccx"))?;
    symlink(&release, desktop.join("current"))?;
    symlink(bin.join("ccx"), launchers.join("ccx"))?;
    symlink("ccx", launchers.join("codex"))?;
    let helper = desktop.join("update");
    codex_utils_cargo_bin::write_executable(
        &helper,
        r#"#!/bin/sh
[ -z "${CODEX_ACCESS_TOKEN+x}${CODEX_EXEC_SERVER_URL+x}${OPENAI_FEDERATION_RULE_ID+x}" ] || exit 9
pwd -P > invoked-from
"#,
    )?;
    let run = |name: &str| {
        let mut cmd = assert_cmd::Command::new(launchers.join(name));
        cmd.env("HOME", &home)
            .env("CODEX_HOME", &home)
            .env("CODEX_ACCESS_TOKEN", "test")
            .env("CODEX_EXEC_SERVER_URL", "none")
            .env("OPENAI_FEDERATION_RULE_ID", "test")
            .arg("update");
        cmd
    };
    run("ccx").assert().success();
    assert_eq!(
        fs::read_to_string(desktop.join("invoked-from"))?.trim(),
        desktop.to_string_lossy()
    );
    fs::remove_file(desktop.join("current"))?;
    codex_utils_cargo_bin::write_executable(&helper, "#!/bin/sh\nexit 17\n")?;
    run("codex")
        .assert()
        .failure()
        .stderr(contains("CCX desktop update failed"));
    fs::remove_file(&helper)?;
    run("ccx")
        .assert()
        .failure()
        .stderr(contains("Missing CCX desktop updater"));
    fs::remove_file(launchers.join("ccx"))?;
    let mut stale = assert_cmd::Command::new(&installed);
    stale
        .env("HOME", &home)
        .env("CODEX_HOME", &home)
        .arg("update");
    stale
        .assert()
        .failure()
        .stderr(contains("has been superseded"));
    Ok(())
}
