use anyhow::Result;
use predicates::str::contains;
use std::path::Path;
use tempfile::TempDir;

fn codex_command(codex_home: &Path) -> Result<assert_cmd::Command> {
    let mut cmd = assert_cmd::Command::new(codex_utils_cargo_bin::cargo_bin("codex")?);
    cmd.env("CODEX_HOME", codex_home);
    Ok(cmd)
}

#[cfg(debug_assertions)]
#[tokio::test]
async fn update_does_not_start_interactive_prompt() -> Result<()> {
    let codex_home = TempDir::new()?;

    codex_command(codex_home.path())?
        .arg("update")
        .assert()
        .failure()
        .stderr(contains("`codex update` is not available in debug builds"));

    Ok(())
}

#[test]
fn bedrock_only_rejects_hosted_commands_before_reading_credentials() -> Result<()> {
    let home = TempDir::new()?;
    for args in [
        vec!["login", "--with-access-token"],
        vec!["responses-api-proxy"],
        vec!["tcp-tunnel", "--environment-id", "test"],
        vec![
            "tcp-tunnel",
            "--target",
            "127.0.0.1:22",
            "--token-file",
            "missing",
        ],
        vec!["remote-control", "pair"],
    ] {
        codex_command(home.path())?
            .args(args)
            .assert()
            .failure()
            .stderr(contains("Bedrock"));
    }
    assert!(!home.path().join("auth.json").exists());
    Ok(())
}
