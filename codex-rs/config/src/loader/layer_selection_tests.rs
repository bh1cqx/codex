#![cfg(test)]

//! Selecting user and managed config files and skipping layers or rules.

#[cfg(windows)]
use super::DEFAULT_PROGRAM_DATA_DIR_WINDOWS;
#[cfg(windows)]
use super::has_local_managed_configuration_with_system_requirements_path;
#[cfg(windows)]
use super::windows_codex_system_dir;
#[cfg(windows)]
use super::windows_program_data_dir_from_known_folder;
#[cfg(windows)]
use super::windows_system_config_toml_file;
use crate::CONFIG_TOML_FILE;
use crate::ConfigLayerSource;
use crate::ConfigLayerStack;
use crate::ConfigLoadOptions;
use crate::LoaderOverrides;
use crate::NoopThreadConfigLoader;
use crate::config_toml::ConfigToml;
use crate::loader::load_config_layers_state;
use crate::loader::test_support::TestFileSystem;
use crate::loader::test_support::load_layers;
use crate::loader::test_support::write_project_config;
use crate::multiline::MULTILINE_CONFIG_TOML_FILE;
use crate::test_support::CloudConfigBundleFixture;
use codex_protocol::config_types::TrustLevel;
use codex_utils_absolute_path::AbsolutePathBuf;
use pretty_assertions::assert_eq;
use std::io;
use std::path::Path;
#[cfg(windows)]
use std::path::PathBuf;
use tempfile::tempdir;
use toml::Value as TomlValue;

#[tokio::test]
async fn ignore_user_config_keeps_empty_user_layer() -> std::io::Result<()> {
    let tmp = tempdir().expect("tempdir");
    std::fs::write(
        tmp.path().join(CONFIG_TOML_FILE),
        r#"model = "from-user-config"
invalid = ["#,
    )
    .expect("write config");

    let cwd = AbsolutePathBuf::try_from(tmp.path()).expect("cwd");
    let layers = load_layers(
        tmp.path(),
        cwd,
        LoaderOverrides {
            ignore_user_config: true,
            ..LoaderOverrides::without_managed_config_for_tests()
        },
    )
    .await?;

    let user_layer = layers
        .get_active_user_layer()
        .expect("expected a user layer even when CODEX_HOME/config.toml is ignored");
    assert_eq!(
        user_layer.config,
        TomlValue::Table(toml::map::Map::new()),
        "expected ignored user config to preserve only layer metadata"
    );
    assert_eq!(layers.effective_config().get("model"), None);
    Ok(())
}

#[tokio::test]
async fn ignore_project_config_skips_project_discovery() -> std::io::Result<()> {
    let tmp = tempdir().expect("tempdir");
    let codex_home = tmp.path().join("home");
    let workspace = tmp.path().join("workspace");
    tokio::fs::create_dir_all(codex_home.as_path()).await?;
    tokio::fs::create_dir_all(workspace.join(".git")).await?;
    write_project_config(
        &codex_home,
        &workspace,
        TrustLevel::Trusted,
        /*project_root_markers*/ None,
    )
    .await?;
    let project_config_dir = workspace.join(".codex");
    tokio::fs::create_dir_all(&project_config_dir).await?;
    tokio::fs::write(
        project_config_dir.join(CONFIG_TOML_FILE),
        r#"model = "from-project"
invalid = ["#,
    )
    .await?;

    let cwd = AbsolutePathBuf::from_absolute_path(&workspace)?;
    let layers = load_config_layers_state(
        &TestFileSystem,
        &codex_home,
        Some(cwd),
        &[(
            "model".to_string(),
            TomlValue::String("from-session".to_string()),
        )],
        ConfigLoadOptions {
            loader_overrides: LoaderOverrides {
                ignore_project_config: true,
                ..LoaderOverrides::without_managed_config_for_tests()
            },
            cloud_config_bundle: CloudConfigBundleFixture::loader_with_enterprise_config(
                r#"review_model = "from-cloud""#,
            ),
            ..Default::default()
        },
        &NoopThreadConfigLoader,
    )
    .await?;

    assert!(
        layers
            .layers_low_to_high()
            .all(|layer| !matches!(layer.name, ConfigLayerSource::Project { .. }))
    );
    assert_eq!(
        layers.effective_config().get("model"),
        Some(&TomlValue::String("from-session".to_string()))
    );
    assert_eq!(
        layers.effective_config().get("review_model"),
        Some(&TomlValue::String("from-cloud".to_string()))
    );
    Ok(())
}

#[tokio::test]
async fn ignore_rules_marks_config_stack_for_exec_policy_rule_skip() -> std::io::Result<()> {
    let tmp = tempdir().expect("tempdir");
    let cwd = AbsolutePathBuf::try_from(tmp.path()).expect("cwd");

    let layers = load_layers(
        tmp.path(),
        cwd,
        LoaderOverrides {
            ignore_user_and_project_exec_policy_rules: true,
            ..LoaderOverrides::without_managed_config_for_tests()
        },
    )
    .await?;

    assert!(layers.ignore_user_and_project_exec_policy_rules());
    Ok(())
}

#[cfg(windows)]
#[test]
fn windows_codex_system_dir_uses_expected_suffix() {
    let expected = windows_program_data_dir_from_known_folder()
        .unwrap_or_else(|_| PathBuf::from(DEFAULT_PROGRAM_DATA_DIR_WINDOWS))
        .join("OpenAI")
        .join("Codex");
    assert_eq!(windows_codex_system_dir(), expected);
    assert!(windows_codex_system_dir().ends_with(Path::new("OpenAI").join("Codex")));
}

#[cfg(windows)]
#[test]
fn windows_system_config_toml_file_uses_expected_suffix() {
    let expected = windows_program_data_dir_from_known_folder()
        .unwrap_or_else(|_| PathBuf::from(DEFAULT_PROGRAM_DATA_DIR_WINDOWS))
        .join("OpenAI")
        .join("Codex")
        .join("config.toml");
    assert_eq!(
        windows_system_config_toml_file()
            .expect("config.toml path")
            .as_path(),
        expected.as_path()
    );
    assert!(
        windows_system_config_toml_file()
            .expect("config.toml path")
            .as_path()
            .ends_with(Path::new("OpenAI").join("Codex").join("config.toml"))
    );
}

#[cfg(windows)]
#[tokio::test]
async fn default_windows_managed_config_is_ignored_with_warning() {
    let tmp = tempdir().expect("tempdir");
    let codex_home = tmp.path().join("codex-home");
    std::fs::create_dir_all(&codex_home).expect("create codex home");
    let managed_config_path = codex_home.join("managed_config.toml");
    std::fs::write(
        &managed_config_path,
        r#"
model = "legacy-model"
approval_policy = "never"
sandbox_mode = "danger-full-access"
"#,
    )
    .expect("write default legacy managed config");
    std::fs::write(codex_home.join(CONFIG_TOML_FILE), r#"model = "user-model""#)
        .expect("write user config");

    let mut overrides = LoaderOverrides::without_managed_config_for_tests();
    overrides.managed_config_path = None;
    overrides.system_config_path = Some(tmp.path().join("system-config.toml"));
    overrides.system_requirements_path = Some(tmp.path().join("requirements.toml"));
    let stack = load_config_layers_state(
        &TestFileSystem,
        &codex_home,
        /*cwd*/ None,
        &[],
        overrides,
        &crate::NoopThreadConfigLoader,
    )
    .await
    .expect("load config layers");

    assert_eq!(
        stack.effective_config().get("model"),
        Some(&TomlValue::String("user-model".to_string()))
    );
    assert_eq!(stack.requirements_toml().allowed_approval_policies, None);
    assert_eq!(stack.requirements_toml().allowed_sandbox_modes, None);
    assert!(stack.all_layers_low_to_high().all(|layer| !matches!(
        &layer.name,
        ConfigLayerSource::LegacyManagedConfigTomlFromFile { .. }
    )));
    let expected_warnings = vec![format!(
        "Ignoring deprecated managed config file at {}; CODEX_HOME/managed_config.toml is no longer supported on Windows. Use %ProgramData%\\OpenAI\\Codex\\requirements.toml for enforced settings or config.toml for defaults.",
        managed_config_path.display()
    )];
    assert_eq!(stack.startup_warnings(), Some(expected_warnings.as_slice()));
}

#[cfg(windows)]
#[test]
fn windows_local_managed_configuration_ignores_legacy_file_but_detects_requirements() {
    let tmp = tempdir().expect("tempdir");
    let codex_home = tmp.path().join("codex-home");
    std::fs::create_dir_all(&codex_home).expect("create codex home");
    std::fs::write(codex_home.join("managed_config.toml"), "")
        .expect("write default legacy managed config");
    let system_requirements_path = tmp.path().join("requirements.toml");

    let legacy_only = has_local_managed_configuration_with_system_requirements_path(
        &codex_home,
        &system_requirements_path,
    )
    .expect("check legacy-only managed configuration");
    std::fs::write(&system_requirements_path, "").expect("write system requirements");
    let with_system_requirements = has_local_managed_configuration_with_system_requirements_path(
        &codex_home,
        &system_requirements_path,
    )
    .expect("check system managed configuration");

    assert_eq!((legacy_only, with_system_requirements), (false, true));
}

async fn load_work_profile(codex_home: &Path, base_config: &str) -> io::Result<ConfigLayerStack> {
    std::fs::write(codex_home.join(CONFIG_TOML_FILE), base_config)
        .expect("write default user config");
    std::fs::write(
        codex_home.join("work.config.toml"),
        r#"model = "gpt-work-v2""#,
    )
    .expect("write selected user config");

    let mut overrides = LoaderOverrides::without_managed_config_for_tests();
    overrides.user_config_path = Some(AbsolutePathBuf::resolve_path_against_base(
        "work.config.toml",
        codex_home,
    ));
    overrides.user_config_profile = Some("work".parse().expect("profile-v2 name"));

    load_config_layers_state(
        &TestFileSystem,
        codex_home,
        /*cwd*/ None,
        &[],
        overrides,
        &NoopThreadConfigLoader,
    )
    .await
}

#[test_case::test_case(
    r#"
model = "gpt-main"

[profiles.work]
model = "gpt-work"
"#,
    "[profiles.work]";
    "profile_table"
)]
#[test_case::test_case(
    r#"
profile = "work"
model = "gpt-main"
"#,
    r#"profile = "work""#;
    "profile_selector"
)]
#[tokio::test]
async fn profile_v2_rejects_matching_legacy_profile_in_base_user_config(
    base_config: &str,
    conflict: &str,
) {
    let tmp = tempdir().expect("tempdir");
    let err = load_work_profile(tmp.path(), base_config)
        .await
        .expect_err("profile-v2 should reject conflicting legacy config");

    assert_eq!(err.kind(), io::ErrorKind::InvalidData);
    let message = err.to_string();
    let separator = std::path::MAIN_SEPARATOR;
    for expected in [
        "--profile `work` cannot be used",
        &format!("{separator}config.toml"),
        &format!("{separator}work.config.toml"),
        conflict,
        "https://developers.openai.com/codex/config-advanced#profiles",
    ] {
        assert!(
            message.contains(expected),
            "missing {expected:?} in {message:?}"
        );
    }
}

#[tokio::test]
async fn profile_v2_allows_unrelated_legacy_profiles_in_base_user_config() {
    let tmp = tempdir().expect("tempdir");
    let base_config = r#"
model = "gpt-main"

[profiles.dev]
model = "gpt-dev"
"#;
    load_work_profile(tmp.path(), base_config)
        .await
        .expect("profile-v2 should allow unrelated legacy profiles in base user config");
}

#[tokio::test]
async fn multiline_config_loads_automatically_over_the_base_user_config() -> anyhow::Result<()> {
    let dir = tempdir()?;
    let base = AbsolutePathBuf::resolve_path_against_base(CONFIG_TOML_FILE, dir.path());
    let multiline =
        AbsolutePathBuf::resolve_path_against_base(MULTILINE_CONFIG_TOML_FILE, dir.path());
    std::fs::write(
        &base,
        "model = 'base-model'\n[tui]\nstatus_line = ['current-dir']\n[tui.presets.0]\ninput = 'shared'\n",
    )?;
    let load = || {
        load_config_layers_state(
            &TestFileSystem,
            dir.path(),
            /*cwd*/ None,
            &[],
            ConfigLoadOptions {
                loader_overrides: LoaderOverrides::without_managed_config_for_tests(),
                strict_config: true,
                ..Default::default()
            },
            &crate::NoopThreadConfigLoader,
        )
    };
    let base_only = load().await?;
    assert_eq!(base_only.get_user_config_file(), Some(&base));

    std::fs::write(
        &multiline,
        "model = 'stale'\n[tui]\nstatus_line = []\nstatus_line_rows = [['model'], ['current-dir']]\nstatus_header = ['git-branch']\n[tui.keymap.global]\nprevious_answer = 'alt-b'\n[tui.presets.0]\ninput = 'stale'\n[tui.presets.9]\ninput = 99\n",
    )?;
    let stack = load().await?;
    assert_eq!(stack.get_user_config_file(), Some(&base));
    let updated = stack.with_user_config(
        &base,
        toml::toml! {
            [tui]
            status_header = ["obsolete"]
        }
        .into(),
    )?;
    assert_eq!(updated.get_user_config_file(), Some(&base));
    assert_eq!(
        updated.effective_config()["tui"]["status_header"][0].as_str(),
        Some("git-branch")
    );
    let config: ConfigToml = stack.effective_config().try_into()?;
    assert_eq!(config.model.as_deref(), Some("base-model"));
    let tui = config.tui.expect("TUI config");
    assert_eq!(tui.quick_dials.len(), 1);
    assert_eq!(tui.quick_dials["0"].input, "shared");
    assert!(tui.keymap.global.previous_answer.is_some());
    assert_eq!(tui.status_line, Some(vec!["current-dir".to_string()]));
    assert_eq!(tui.status_header, Some(vec!["git-branch".to_string()]));
    assert_eq!(
        tui.status_line_rows,
        Some(vec![
            vec!["model".to_string()],
            vec!["current-dir".to_string()],
        ])
    );

    std::fs::write(&multiline, "")?;
    assert_eq!(load().await?.get_user_config_file(), Some(&base));
    Ok(())
}

#[tokio::test]
async fn multiline_config_preserves_explicit_selection_and_reports_invalid_files()
-> anyhow::Result<()> {
    let dir = tempdir()?;
    let base = AbsolutePathBuf::resolve_path_against_base(CONFIG_TOML_FILE, dir.path());
    let multiline =
        AbsolutePathBuf::resolve_path_against_base(MULTILINE_CONFIG_TOML_FILE, dir.path());
    let selected = AbsolutePathBuf::resolve_path_against_base("work.config.toml", dir.path());
    std::fs::write(&base, "[tui]\nstatus_line = ['current-dir']\n")?;
    std::fs::write(&multiline, "[malformed")?;
    std::fs::write(&selected, "[tui]\nstatus_line = ['codex-version']\n")?;
    let load = |loader_overrides| {
        load_config_layers_state(
            &TestFileSystem,
            dir.path(),
            /*cwd*/ None,
            &[],
            ConfigLoadOptions {
                loader_overrides,
                strict_config: true,
                ..Default::default()
            },
            &crate::NoopThreadConfigLoader,
        )
    };
    let error = load(LoaderOverrides::without_managed_config_for_tests())
        .await
        .expect_err("malformed automatic config");
    assert!(error.to_string().contains(MULTILINE_CONFIG_TOML_FILE));

    let stack = load(LoaderOverrides {
        user_config_path: Some(selected.clone()),
        user_config_profile: Some("work".parse()?),
        ..LoaderOverrides::without_managed_config_for_tests()
    })
    .await?;
    assert_eq!(stack.get_user_config_file(), Some(&selected));
    let config: ConfigToml = stack.effective_config().try_into()?;
    let tui = config.tui.expect("TUI config");
    assert_eq!(tui.status_line, Some(vec!["codex-version".to_string()]));
    assert_eq!(tui.status_line_rows, None);

    let ignored = load(LoaderOverrides {
        ignore_user_config: true,
        ..LoaderOverrides::without_managed_config_for_tests()
    })
    .await?;
    assert_eq!(ignored.get_user_config_file(), Some(&base));
    Ok(())
}
