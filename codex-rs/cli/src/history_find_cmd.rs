use crate::SessionArchiveCommand;
use crate::history_output::HistoryOutput;
use crate::history_output::HistoryOutputOptions;
use crate::history_output::JsonRows;
use crate::history_output::finish_output;
use crate::history_output::stdout_supports_highlighting;
use crate::history_output::write_count;
use crate::history_output::write_markdown;
use crate::session_link;
use crate::sessions_cmd::flatten_line;
use crate::sessions_cmd::message_query;
use crate::sessions_cmd::role_parser;
use crate::sessions_cmd::single_line;
use crate::sessions_cmd::stream_result;
use crate::sessions_cmd::write_json_line;
use clap::Args;
use codex_app_server_protocol::SortDirection;
use codex_app_server_protocol::ThreadSearchOccurrence;
use codex_app_server_protocol::ThreadSearchRole;
use codex_tui::SavedOccurrenceFilter;
use codex_tui::SavedSessionTarget;
use codex_tui::SessionArchiveCommandOptions;
use codex_utils_cli::sanitize_terminal_text_with_range;
use owo_colors::OwoColorize;
use std::borrow::Cow;
use std::io;
use std::io::IsTerminal;
use std::io::Write;
use std::num::NonZeroUsize;
use std::ops::ControlFlow;

#[derive(Debug, Args)]
#[command(mut_arg("worktree", |arg| arg.hide(true)))]
#[command(mut_arg("target", |arg| arg.index(1).value_name("SESSION|TEXT").help(
    "Session UUID or exact name, or the search text when using --from-link."
)))]
pub(super) struct FindCommand {
    #[command(flatten)]
    pub(super) session: SessionArchiveCommand,
    #[command(flatten)]
    pub(super) search: SearchOptions,
}

#[derive(Debug, Args)]
pub(super) struct SearchOptions {
    /// Case-insensitive literal text to find in saved prompts and replies.
    #[arg(index = 2, value_name = "TEXT", value_parser = message_query, required_unless_present = "from_link", conflicts_with = "from_link")]
    text: Option<String>,

    /// Search a copied CCX session, saved side-chat or turn link on the selected daemon.
    #[arg(long, value_name = "URL")]
    from_link: Option<String>,

    /// Search only messages from this author.
    #[arg(long, value_parser = role_parser())]
    role: Option<ThreadSearchRole>,

    /// Search only the saved turn with this exact ID.
    #[arg(long = "turn", value_name = "TURN_ID", value_parser = clap::builder::NonEmptyStringValueParser::new())]
    turn_id: Option<String>,

    /// Match the exact capitalization of the search text.
    #[arg(long)]
    match_case: bool,

    /// Exclude matches next to Unicode identifier characters, including underscores.
    #[arg(long)]
    whole_words: bool,

    /// Print one Command Center link per matching turn. The limit counts turns.
    #[arg(long, value_name = "WEB_URL", conflicts_with_all = ["count", "export"])]
    links: Option<String>,

    /// List the most recent matching occurrences first.
    #[arg(long)]
    newest_first: bool,

    /// Write the turn containing the Nth match as Markdown, counting from 1 in list order.
    #[arg(long, value_name = "N", conflicts_with_all = ["limit", "all", "json", "jsonl", "count"])]
    export: Option<NonZeroUsize>,

    #[command(flatten)]
    output: HistoryOutputOptions,
}

pub(super) async fn run(
    session_or_text: &str,
    search: SearchOptions,
    options: SessionArchiveCommandOptions,
) -> anyhow::Result<()> {
    let link = search
        .from_link
        .as_deref()
        .map(session_link::from_url)
        .transpose()?;
    let (target, text, turn_id) = if let Some(link) = &link {
        let text = message_query(session_or_text).unwrap_or_else(|err| {
            clap::Error::raw(clap::error::ErrorKind::InvalidValue, err).exit()
        });
        let turn = link
            .selected_turn(search.turn_id.as_deref())
            .unwrap_or_else(|err| err.exit());
        (
            SavedSessionTarget::Linked {
                main: link.main,
                side: link.side,
            },
            text,
            turn,
        )
    } else {
        (
            SavedSessionTarget::NameOrId(session_or_text),
            search
                .text
                .expect("clap requires search text after a session"),
            search.turn_id.as_deref(),
        )
    };
    let filter = SavedOccurrenceFilter {
        role: search.role,
        turn_id,
        case_sensitive: search.match_case,
        whole_word: search.whole_words,
    };
    let direction = if search.newest_first {
        SortDirection::Desc
    } else {
        SortDirection::Asc
    };
    if let Some(number) = search.export {
        let markdown =
            codex_tui::export_saved_occurrence(target, &text, filter, direction, number, options)
                .await
                .map_err(|err| anyhow::anyhow!("{err:#}"))?;
        return Ok(write_markdown(io::stdout().lock(), &markdown)?);
    }
    let limit = search.output.limit();
    if let Some(address) = &search.links {
        let page = session_link::page_address(address)?;
        let mut array = JsonRows::default();
        let mut links = None;
        let mut out = io::stdout().lock();
        codex_tui::visit_saved_search_turn_targets(
            target,
            &text,
            filter,
            direction,
            limit,
            options,
            |main, side, turn| {
                let links = links
                    .get_or_insert_with(|| session_link::TurnLinkWriter::new(&page, main, side));
                let url = links.link(turn)?;
                if search.output.json {
                    array.push(url, serde_json::ser::CompactFormatter)?;
                    Ok(ControlFlow::Continue(()))
                } else if search.output.jsonl {
                    stream_result(write_json_line(&mut out, &url))
                } else {
                    stream_result(writeln!(out, "{url}"))
                }
            },
        )
        .await
        .map_err(|err| anyhow::anyhow!("{err:#}"))?;
        if search.output.json {
            finish_output(array.finish(out))?;
        } else {
            finish_output(out.flush())?;
        }
        return Ok(());
    }
    if search.output.count {
        let count = codex_tui::count_saved_occurrences(target, &text, filter, limit, options)
            .await
            .map_err(|err| anyhow::anyhow!("{err:#}"))?;
        return Ok(write_count(count as u64)?);
    }
    let numbered = io::stdout().is_terminal();
    let highlight = numbered && stdout_supports_highlighting();
    let mut output = HistoryOutput::new(search.output);
    codex_tui::visit_saved_occurrences(target, &text, filter, direction, limit, options, |row| {
        output.write(row, |out, row, number| {
            write_table_row(out, row, number, numbered, highlight)
        })
    })
    .await
    .map_err(|err| anyhow::anyhow!("{err:#}"))?;
    Ok(output.finish("No matching messages.")?)
}

fn write_table_row(
    out: &mut dyn Write,
    row: &ThreadSearchOccurrence,
    number: usize,
    numbered: bool,
    highlight: bool,
) -> io::Result<()> {
    if number == 1 {
        if numbered {
            write!(out, "#\t")?;
        }
        writeln!(out, "TURN ID\tITEM ID\tROLE\tMATCH")?;
    }
    if numbered {
        write!(out, "{number}\t")?;
    }
    let role = match row.role {
        Some(ThreadSearchRole::User) => "user",
        Some(ThreadSearchRole::Assistant) => "assistant",
        None => "-",
    };
    writeln!(
        out,
        "{}\t{}\t{role}\t{}",
        single_line(&row.turn_id),
        single_line(&row.item_id),
        if highlight {
            highlighted_snippet(row)
        } else {
            single_line(&row.snippet)
        }
    )?;
    out.flush()
}

fn highlighted_snippet(row: &ThreadSearchOccurrence) -> Cow<'_, str> {
    let Some(range) = codex_tui::snippet_match_bytes(row) else {
        return single_line(&row.snippet);
    };
    let (text, visible) = sanitize_terminal_text_with_range(&row.snippet, range);
    if visible.is_empty() {
        return flatten_line(text);
    }
    format!(
        "{}{}{}",
        flatten_line(text[..visible.start].into()),
        flatten_line(text[visible.clone()].into()).bold(),
        flatten_line(text[visible.end..].into())
    )
    .into()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::MultitoolCli;
    use crate::Subcommand;
    use clap::Parser;
    use codex_app_server_protocol::ThreadSearchTextRange;

    #[test]
    fn find_accepts_an_exact_session_label_and_preserves_literal_query_spaces() {
        let cli = MultitoolCli::try_parse_from([
            "codex",
            "find",
            "Field notes",
            " two words ",
            "--turn",
            " attempt:2 ",
            "--match-case",
            "--whole-words",
            "--role",
            "assistant",
            "--newest-first",
            "--limit",
            "3",
            "--json",
        ])
        .unwrap();
        let Some(Subcommand::Find(cmd)) = cli.subcommand else {
            panic!("expected find")
        };
        assert_eq!(cmd.session.target, "Field notes");
        assert_eq!(cmd.search.text.as_deref(), Some(" two words "));
        assert_eq!(cmd.search.turn_id.as_deref(), Some(" attempt:2 "));
        assert!(cmd.search.match_case && cmd.search.whole_words);
        assert_eq!(cmd.search.role, Some(ThreadSearchRole::Assistant));
        assert!(cmd.search.newest_first);
        assert_eq!(cmd.search.output.limit(), Some(3));
        for args in [
            &[" "][..],
            &["q", "--turn", ""],
            &["q", "--role", "both"],
            &["q", "--limit", "0"],
            &["q", "--json", "--jsonl"],
        ] {
            assert!(
                MultitoolCli::try_parse_from(
                    ["codex", "find", "Field notes"]
                        .into_iter()
                        .chain(args.iter().copied())
                )
                .is_err()
            );
        }
    }

    #[test]
    fn find_accepts_a_link_and_one_query_or_a_literal_session_and_one_query() {
        let url = "https://ccx.example/?thread=00000000-0000-4000-8000-000000000001";
        let parse = |args: &[&str]| {
            MultitoolCli::try_parse_from(["ccx", "find"].into_iter().chain(args.iter().copied()))
        };
        for args in [
            &["--from-link", url, " two words ", "--count"][..],
            &[" two words ", "--count", "--from-link", url],
        ] {
            let Some(Subcommand::Find(cmd)) = parse(args).unwrap().subcommand else {
                panic!("expected find")
            };
            assert_eq!(cmd.session.target, " two words ");
            assert_eq!(cmd.search.from_link.as_deref(), Some(url));
            assert!(cmd.search.text.is_none());
        }
        let Some(Subcommand::Find(cmd)) = parse(&[url, "--count", "needle"]).unwrap().subcommand
        else {
            panic!("expected find")
        };
        assert_eq!(cmd.session.target, url);
        assert!(cmd.search.from_link.is_none());
        assert!(parse(&["--from-link", url]).is_err());
        assert!(parse(&["--from-link", url, "name", "needle"]).is_err());
    }

    #[test]
    fn table_sanitizes_control_characters_without_altering_json_offsets() -> io::Result<()> {
        let row = ThreadSearchOccurrence {
            turn_id: "turn/α".into(),
            item_id: "item\t1".into(),
            role: None,
            snippet: "🌊\nTide\x1b[0m".into(),
            snippet_match_range: ThreadSearchTextRange { start: 3, end: 7 },
            turn_cursor: "opaque".into(),
        };
        let mut out = Vec::new();
        write_table_row(&mut out, &row, 1, false, false)?;
        assert_eq!(
            String::from_utf8(out).unwrap(),
            "TURN ID\tITEM ID\tROLE\tMATCH\nturn/α\titem 1\t-\t🌊 Tide\n"
        );
        let mut terminal = Vec::new();
        write_table_row(&mut terminal, &row, 1, true, false)?;
        write_table_row(&mut terminal, &row, 2, true, false)?;
        assert_eq!(
            String::from_utf8(terminal).unwrap(),
            "#\tTURN ID\tITEM ID\tROLE\tMATCH\n1\tturn/α\titem 1\t-\t🌊 Tide\n2\tturn/α\titem 1\t-\t🌊 Tide\n"
        );
        let json = serde_json::to_value(row)?;
        assert_eq!(json["snippet"], "🌊\nTide\x1b[0m");
        assert_eq!(
            json["snippetMatchRange"],
            serde_json::json!({"start":3,"end":7})
        );
        assert!(json.get("role").is_none());
        Ok(())
    }

    #[test]
    fn highlight_follows_the_selected_utf16_range_through_the_terminal_filter() {
        let snippet = "🌊 hit\x1b[31m\u{2028}hi\x1b[0mt\nhit";
        let start = snippet.find("hi\x1b").unwrap();
        let end = snippet.find("\nhit").unwrap();
        let mut row = ThreadSearchOccurrence {
            turn_id: "t".into(),
            item_id: "i".into(),
            role: None,
            snippet: snippet.into(),
            snippet_match_range: ThreadSearchTextRange {
                start: snippet[..start].encode_utf16().count() as u32,
                end: snippet[..end].encode_utf16().count() as u32,
            },
            turn_cursor: "c".into(),
        };
        assert_eq!(
            highlighted_snippet(&row),
            format!("🌊 hit {} hit", "hit".bold())
        );

        let link = "\x1b]8;;https://example.org\x07";
        row.snippet = format!("left{link}right");
        for (end, expected) in [
            ("left\x1b]8;;https".len(), "leftright".to_string()),
            (4 + link.len() + 2, format!("left{}ght", "ri".bold())),
        ] {
            row.snippet_match_range = ThreadSearchTextRange {
                start: 9,
                end: end as u32,
            };
            assert_eq!(highlighted_snippet(&row), expected);
        }
    }

    #[test]
    fn links_accept_output_formats_and_conflict_with_count_and_export() {
        let parse = |extra: &[&str]| {
            MultitoolCli::try_parse_from(
                [
                    "ccx",
                    "find",
                    "Notes",
                    "tide",
                    "--links",
                    "https://ccx.example",
                ]
                .into_iter()
                .chain(extra.iter().copied()),
            )
        };
        for output in [
            vec!["--limit", "2"],
            vec!["--json", "--all"],
            vec!["--jsonl", "--newest-first"],
        ] {
            let Some(Subcommand::Find(cmd)) = parse(&output).unwrap().subcommand else {
                panic!("expected find")
            };
            assert_eq!(cmd.search.links.as_deref(), Some("https://ccx.example"));
        }
        assert!(parse(&["--count"]).is_err());
        assert!(parse(&["--export", "1"]).is_err());
    }

    #[test]
    fn export_takes_a_positive_match_number_after_filtering_by_role() {
        let args = [
            "codex", "find", "notes", "retry", "--role", "user", "--export",
        ];
        let parse = |extra: &[&str]| {
            MultitoolCli::try_parse_from(args.into_iter().chain(extra.iter().copied()))
        };
        let Some(Subcommand::Find(cmd)) = parse(&["26"]).unwrap().subcommand else {
            panic!("expected find");
        };
        assert_eq!(cmd.search.export.map(NonZeroUsize::get), Some(26));
        assert_eq!(cmd.search.role, Some(ThreadSearchRole::User));
        for invalid in [
            &["0"][..],
            &["-1"],
            &["2", "--limit", "3"],
            &["2", "--all"],
            &["2", "--json"],
            &["2", "--jsonl"],
            &["2", "--count"],
        ] {
            assert!(parse(invalid).is_err(), "{invalid:?}");
        }
    }
}
