//! Exercises early argument and helper dispatch through the real Codex CLI.
#![cfg(target_os = "linux")]

#[test]
fn fd_launch_dispatches_to_linux_sandbox() -> anyhow::Result<()> {
    assert_cmd::Command::new("/bin/sh")
        .args([
            "-ec",
            r#"exec 7<"$1"; exec /proc/self/fd/7 --apply-seccomp-then-exec --inner-exe-fd=7 --help"#,
            "sh",
        ])
        .arg(codex_utils_cargo_bin::cargo_bin("codex")?)
        .assert()
        .success()
        .stdout(predicates::str::contains("--sandbox-policy-cwd"));
    Ok(())
}

#[test]
fn parser_exits_before_creating_helper_aliases() -> anyhow::Result<()> {
    let home = tempfile::tempdir()?;
    let executable = codex_utils_cargo_bin::cargo_bin("codex")?;
    for (args, code) in [
        (&["agents", "--help"][..], 0),
        (&["--version"][..], 0),
        (&["agents", "--unknown-option"][..], 2),
    ] {
        assert_cmd::Command::new(&executable)
            .env("CODEX_HOME", home.path())
            .args(args)
            .assert()
            .code(code);
    }
    assert!(!home.path().join("tmp/arg0-linux").exists());
    Ok(())
}
