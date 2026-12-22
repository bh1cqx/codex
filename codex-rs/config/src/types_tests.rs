use super::*;
use pretty_assertions::assert_eq;

#[test]
fn status_header_uses_a_flat_item_list_and_defaults_hidden() {
    let tui: Tui =
        toml::from_str(r#"status_header = ["model-with-reasoning", "current-dir", "git-branch"]"#)
            .unwrap();
    assert_eq!(
        tui.status_header,
        Some(vec![
            "model-with-reasoning".to_string(),
            "current-dir".to_string(),
            "git-branch".to_string(),
        ])
    );
    let round_trip: Tui = toml::from_str(&toml::to_string(&tui).unwrap()).unwrap();
    assert_eq!(round_trip, tui);
    assert_eq!(toml::from_str::<Tui>("").unwrap().status_header, None);
    assert_eq!(
        toml::from_str::<Tui>("status_header = []")
            .unwrap()
            .status_header,
        Some(vec![])
    );
    for invalid in [r#"true"#, r#"[["model"]]"#, r#"["model", 1]"#] {
        assert!(toml::from_str::<Tui>(&format!("status_header = {invalid}")).is_err());
    }
}

#[test]
fn legacy_web_status_line_rows_round_trip_independently_of_the_terminal_footer() {
    let config = r#"
status_line = ["model"]
status_line_rows = [["model-with-reasoning", "git-branch"], [], ["context-used"]]
"#;
    let tui: Tui = toml::from_str(config).unwrap();
    assert_eq!(tui.status_line, Some(vec!["model".to_string()]));
    assert_eq!(
        tui.status_line_rows,
        Some(serde_json::json!([
            ["model-with-reasoning", "git-branch"],
            [],
            ["context-used"]
        ]))
    );
    let round_trip: Tui = toml::from_str(&toml::to_string(&tui).unwrap()).unwrap();
    assert_eq!(round_trip, tui);

    let legacy: Tui = toml::from_str(r#"status_line = ["model"]"#).unwrap();
    assert_eq!(legacy.status_line_rows, None);
    let hidden: Tui = toml::from_str("status_line_rows = []").unwrap();
    assert_eq!(hidden.status_line_rows, Some(serde_json::json!([])));
}

#[test]
fn malformed_legacy_web_status_line_rows_preserve_the_terminal_settings() {
    let tui: Tui = toml::from_str(
        "status_line = ['git-branch']\nstatus_header = ['context-used']\nstatus_line_rows = 'typo'",
    )
    .unwrap();
    assert_eq!(tui.status_line, Some(vec!["git-branch".to_string()]));
    assert_eq!(tui.status_header, Some(vec!["context-used".to_string()]));
    assert_eq!(tui.status_line_rows, Some(serde_json::json!("typo")));
}

#[test]
fn plugin_activation_inherits_defaults_without_explicit_enablement() {
    for default_enabled in [None, Some(false), Some(true)] {
        let default_config = default_enabled.map_or_else(String::new, |enabled| {
            format!("[_default]\nenabled = {enabled}\n")
        });
        let config: PluginsConfigToml = toml::from_str(&format!(
            r#"{default_config}
["empty@market"]
["mcp@market".mcp_servers.example]
enabled = false
["approval@market".mcp_servers.example]
default_tools_approval_mode = "approve"
["enabled@market"]
enabled = true
["disabled@market"]
enabled = false
["remote@market"]
remote_plugin_id = "remote-plugin-123"
release_id = "plugin-release-123"
auto_provision = true
"#
        ))
        .expect("plugin activation config");
        assert_eq!(
            [
                "empty@market",
                "mcp@market",
                "approval@market",
                "enabled@market",
                "disabled@market",
                "remote@market"
            ]
            .map(|plugin_id| config.plugins[plugin_id].enabled),
            [None, None, None, Some(true), Some(false), None],
        );
        assert_eq!(
            [
                "missing@market",
                "empty@market",
                "mcp@market",
                "approval@market",
                "enabled@market",
                "disabled@market",
                "remote@market"
            ]
            .map(|plugin_id| config.allows_plugin(plugin_id)),
            match default_enabled {
                None | Some(true) => [true, true, true, true, true, false, true],
                Some(false) => [false, false, false, false, true, false, false],
            },
        );
        let round_trip: PluginsConfigToml =
            toml::from_str(&toml::to_string(&config).expect("serialize plugin config"))
                .expect("deserialize plugin config");
        assert_eq!(round_trip, config);
    }
}

#[test]
fn max_conversation_width_is_optional_and_accepts_columns() {
    let default: Tui = toml::from_str("").unwrap();
    assert_eq!(default.max_conversation_width, None);
    let configured: Tui = toml::from_str("max_conversation_width = 80").unwrap();
    assert_eq!(configured.max_conversation_width, Some(80));
}

#[test]
fn max_conversation_width_rejects_values_below_minimum() {
    let error = toml::from_str::<Tui>("max_conversation_width = 19").unwrap_err();
    assert!(
        error
            .to_string()
            .contains("tui.max_conversation_width must be at least 20 columns"),
        "{error}"
    );
}

#[test]
fn mouse_scroll_speed_accepts_integer_and_fractional_multipliers() {
    for (value, expected) in [("1", 1.0), ("0.5", 0.5), ("3.0", 3.0)] {
        let tui: Tui = toml::from_str(&format!("mouse_scroll_speed = {value}")).unwrap();
        assert_eq!(tui.mouse_scroll_speed, Some(expected));
    }
}

#[test]
fn mouse_scroll_speed_rejects_nonpositive_and_nonfinite_values() {
    for value in ["0", "-0.5", "nan", "inf", "-inf"] {
        let error = toml::from_str::<Tui>(&format!("mouse_scroll_speed = {value}")).unwrap_err();
        assert!(
            error
                .to_string()
                .contains("tui.mouse_scroll_speed must be a finite positive number"),
            "{error}"
        );
    }
}

#[test]
fn deserialize_skill_config_with_name_selector() {
    let cfg: SkillConfig = toml::from_str(
        r#"
            name = "github:yeet"
            enabled = false
        "#,
    )
    .expect("should deserialize skill config with name selector");

    assert_eq!(cfg.name.as_deref(), Some("github:yeet"));
    assert_eq!(cfg.path, None);
    assert!(!cfg.enabled);
}

#[test]
fn deserialize_skill_config_with_path_selector() {
    let tempdir = tempfile::tempdir().expect("tempdir");
    let skill_path = tempdir.path().join("skills").join("demo").join("SKILL.md");
    let cfg: SkillConfig = toml::from_str(&format!(
        r#"
            path = {path:?}
            enabled = false
        "#,
        path = skill_path.display().to_string(),
    ))
    .expect("should deserialize skill config with path selector");

    assert_eq!(
        cfg,
        SkillConfig {
            path: Some(
                AbsolutePathBuf::from_absolute_path(&skill_path)
                    .expect("skill path should be absolute"),
            ),
            name: None,
            enabled: false,
        }
    );
}

#[test]
fn memories_config_clamps_count_limits_to_nonzero_values() {
    let config = MemoriesConfig::from(MemoriesToml {
        max_raw_memories_for_consolidation: Some(0),
        max_rollouts_per_startup: Some(0),
        ..Default::default()
    });

    assert_eq!(
        config,
        MemoriesConfig {
            max_raw_memories_for_consolidation: 1,
            max_rollouts_per_startup: 1,
            ..MemoriesConfig::default()
        }
    );
}

#[test]
fn memories_config_clamps_rate_limit_remaining_threshold() {
    let config = MemoriesConfig::from(MemoriesToml {
        min_rate_limit_remaining_percent: Some(101),
        ..Default::default()
    });
    assert_eq!(
        config,
        MemoriesConfig {
            min_rate_limit_remaining_percent: 100,
            ..MemoriesConfig::default()
        }
    );

    let config = MemoriesConfig::from(MemoriesToml {
        min_rate_limit_remaining_percent: Some(-1),
        ..Default::default()
    });
    assert_eq!(
        config,
        MemoriesConfig {
            min_rate_limit_remaining_percent: 0,
            ..MemoriesConfig::default()
        }
    );
}

#[test]
fn memories_version_selects_pipeline_without_changing_other_defaults() {
    for (source, version) in [
        ("", MemoryVersion::V1),
        ("version = \"v2\"", MemoryVersion::V2),
    ] {
        let parsed: MemoriesToml = toml::from_str(source).expect("parse memories config");
        assert_eq!(
            MemoriesConfig::from(parsed),
            MemoriesConfig {
                version,
                ..Default::default()
            }
        );
    }
    assert!(toml::from_str::<MemoriesToml>("version = \"v3\"").is_err());
}

#[test]
fn rendering_preferences_default_individually_and_ignore_animation_switch() {
    for key in ["mermaid", "math", "tables", "lists"] {
        let tui: Tui =
            toml::from_str(&format!("animations = false\n[rendering]\n{key} = false\n")).unwrap();
        assert_eq!(
            tui.rendering,
            TuiRendering {
                mermaid: key != "mermaid",
                math: key != "math",
                tables: key != "tables",
                lists: key != "lists",
            }
        );
    }
}
