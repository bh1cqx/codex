use crate::sessions_cmd::write_json_line;
use clap::Args;
use serde::Serialize;
use std::fs::File;
use std::io;
use std::io::Read;
use std::io::Seek;
use std::io::Write;
use std::num::NonZeroUsize;
use std::ops::ControlFlow;

pub(super) struct IdJsonFormatter;

impl serde_json::ser::Formatter for IdJsonFormatter {
    fn write_string_fragment<W: ?Sized + Write>(
        &mut self,
        out: &mut W,
        text: &str,
    ) -> io::Result<()> {
        // Also escape C1 controls and Unicode line separators.
        let mut start = 0;
        for (offset, ch) in text
            .char_indices()
            .filter(|(_, ch)| ch.is_control() || matches!(ch, '\u{2028}' | '\u{2029}'))
        {
            out.write_all(&text.as_bytes()[start..offset])?;
            write!(out, "\\u{:04x}", ch as u32)?;
            start = offset + ch.len_utf8();
        }
        out.write_all(&text.as_bytes()[start..])
    }
}

pub(super) fn write_ids_json(
    mut out: impl Write,
    value: &(impl Serialize + ?Sized),
) -> io::Result<()> {
    value.serialize(&mut serde_json::Serializer::with_formatter(
        &mut out,
        IdJsonFormatter,
    ))?;
    writeln!(out)?;
    out.flush()
}

pub(super) fn is_single_line_id(id: &str) -> bool {
    !id.contains(|ch: char| {
        (ch.is_control() && ch != '\t') || matches!(ch, '\u{2028}' | '\u{2029}')
    })
}

pub(super) fn stdout_supports_highlighting() -> bool {
    std::env::var_os("NO_COLOR").is_none()
        && std::env::var("TERM").as_deref() != Ok("dumb")
        && codex_tui::stdout_supports_color()
}

#[derive(Debug, Args)]
pub(super) struct HistoryOutputOptions {
    /// Maximum number of matches (default: 25 when listing, unlimited when counting).
    #[arg(long, value_name = "N", conflicts_with = "all")]
    limit: Option<NonZeroUsize>,

    /// Print every matching result.
    #[arg(long)]
    all: bool,

    /// Print the results as a JSON array.
    #[arg(long, conflicts_with = "jsonl")]
    pub(super) json: bool,

    /// Write one JSON value per result as pages arrive.
    #[arg(long)]
    pub(super) jsonl: bool,

    /// Print the number of matches as a single integer.
    #[arg(long)]
    pub(super) count: bool,
}

impl HistoryOutputOptions {
    pub(super) fn count_limit(&self) -> Option<usize> {
        self.limit.map(NonZeroUsize::get)
    }

    pub(super) fn limit(&self) -> Option<usize> {
        self.count_limit()
            .or_else(|| (!self.all && !self.count).then_some(25))
    }
}

#[derive(Default)]
pub(super) struct JsonRows(BufferedRows);

impl JsonRows {
    pub(super) fn push(
        &mut self,
        row: &(impl Serialize + ?Sized),
        formatter: impl serde_json::ser::Formatter,
    ) -> io::Result<()> {
        self.0.push(|out, first| {
            out.push(if first { b'[' } else { b',' });
            row.serialize(&mut serde_json::Serializer::with_formatter(out, formatter))?;
            Ok(())
        })
    }

    pub(super) fn finish(mut self, out: impl Write) -> io::Result<()> {
        let end: &[u8] = if self.0.is_empty() { b"[]\n" } else { b"]\n" };
        self.0.bytes.extend_from_slice(end);
        self.0.finish(out)
    }
}

// Keep stdout empty until the last page succeeds.
#[derive(Default)]
pub(super) struct BufferedRows {
    bytes: Vec<u8>,
    prefix: Option<(File, u64)>,
    memory_only: bool,
}

impl BufferedRows {
    pub(super) fn is_empty(&self) -> bool {
        self.bytes.is_empty() && self.prefix.is_none()
    }

    pub(super) fn push(
        &mut self,
        row: impl FnOnce(&mut Vec<u8>, bool) -> io::Result<()>,
    ) -> io::Result<()> {
        let first = self.is_empty();
        row(&mut self.bytes, first)?;
        if self.memory_only || self.bytes.len() < 1024 * 1024 {
            return Ok(());
        }
        if self.prefix.is_none() {
            self.prefix = tempfile::tempfile().ok().map(|file| (file, 0));
        }
        if let Some((file, written)) = &mut self.prefix {
            if file.write_all(&self.bytes).is_ok() {
                *written += self.bytes.len() as u64;
                self.bytes.clear();
                return Ok(());
            }
            // A short write may have copied part of the chunk. Recover only the completed prefix.
            file.rewind()?;
            let mut prefix = Vec::new();
            if file.take(*written).read_to_end(&mut prefix)? as u64 != *written {
                return Err(io::ErrorKind::UnexpectedEof.into());
            }
            prefix.append(&mut self.bytes);
            self.bytes = prefix;
            self.prefix = None;
        }
        self.memory_only = true;
        Ok(())
    }

    pub(super) fn finish(self, mut out: impl Write) -> io::Result<()> {
        if let Some((mut file, _)) = self.prefix {
            file.rewind()?;
            io::copy(&mut file, &mut out)?;
        }
        out.write_all(&self.bytes)?;
        out.flush()
    }
}

pub(super) struct HistoryOutput {
    options: HistoryOutputOptions,
    json: JsonRows,
    count: usize,
}

impl HistoryOutput {
    pub(super) fn new(options: HistoryOutputOptions) -> Self {
        Self {
            options,
            json: JsonRows::default(),
            count: 0,
        }
    }

    pub(super) fn write<T: Serialize>(
        &mut self,
        row: T,
        table_row: impl FnOnce(&mut dyn Write, &T, usize) -> io::Result<()>,
    ) -> io::Result<ControlFlow<()>> {
        self.count += 1;
        let result = if self.options.count {
            Ok(())
        } else if self.options.json {
            self.json.push(&row, serde_json::ser::CompactFormatter)?;
            Ok(())
        } else if self.options.jsonl {
            write_json_line(io::stdout().lock(), &row)
        } else {
            table_row(&mut io::stdout().lock(), &row, self.count)
        };
        match result {
            Ok(()) => Ok(ControlFlow::Continue(())),
            Err(error) if error.kind() == io::ErrorKind::BrokenPipe => Ok(ControlFlow::Break(())),
            Err(error) => Err(error),
        }
    }

    pub(super) fn finish(self, empty_message: &str) -> io::Result<()> {
        if self.options.count {
            return write_count(self.count as u64);
        }
        let result = if self.options.json {
            self.json.finish(io::stdout().lock())
        } else if self.count == 0 && !self.options.jsonl {
            writeln!(io::stdout().lock(), "{empty_message}")
        } else {
            Ok(())
        };
        finish_output(result)
    }
}

pub(super) fn write_count(count: u64) -> io::Result<()> {
    finish_output(write_json_line(io::stdout().lock(), &count))
}

pub(super) fn finish_output(result: io::Result<()>) -> io::Result<()> {
    match result {
        Err(error) if error.kind() == io::ErrorKind::BrokenPipe => Ok(()),
        result => result,
    }
}

pub(super) fn write_markdown(mut out: impl Write, markdown: &str) -> io::Result<()> {
    finish_output(
        out.write_all(markdown.as_bytes())
            .and_then(|()| out.flush()),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use clap::Parser;

    #[derive(Parser)]
    struct Command {
        #[command(flatten)]
        output: HistoryOutputOptions,
    }

    #[test]
    fn json_history_keeps_escaped_rows_in_order_across_spills() {
        let mut json = JsonRows::default();
        let rows = ["before", &"雪\n\"".repeat(260_000), "after"];
        for row in rows {
            json.push(row, serde_json::ser::CompactFormatter).unwrap();
        }
        assert!(json.0.prefix.is_some());
        let mut actual = Vec::new();
        json.finish(&mut actual).unwrap();
        let mut expected = serde_json::to_vec(&rows).unwrap();
        expected.push(b'\n');
        assert_eq!(actual, expected);
    }

    #[test]
    fn buffered_table_restarts_after_spilling_and_keeps_one_header() -> io::Result<()> {
        let mut rows = BufferedRows::default();
        rows.push(|out, first| {
            assert!(first);
            out.resize(2 * 1024 * 1024, b'x');
            Ok(())
        })?;
        assert!(rows.prefix.is_some());
        assert!(!rows.is_empty());
        rows = BufferedRows::default();
        for title in ["one", "two"] {
            rows.push(|out, first| {
                if first {
                    writeln!(out, "TITLE")?;
                }
                writeln!(out, "{title}")
            })?;
        }
        let mut actual = Vec::new();
        rows.finish(&mut actual)?;
        assert_eq!(actual, b"TITLE\none\ntwo\n");
        Ok(())
    }

    #[test]
    fn count_defaults_to_all_matches_and_skips_row_output() {
        let options = |args: &[&str]| {
            Command::try_parse_from(std::iter::once("ccx").chain(args.iter().copied()))
                .unwrap()
                .output
        };
        assert_eq!(options(&[]).limit(), Some(25));
        assert_eq!(options(&["--count"]).limit(), None);
        assert_eq!(options(&["--count", "--limit", "3"]).limit(), Some(3));
        let mut output = HistoryOutput::new(options(&["--count", "--json"]));
        for row in ["one", "two"] {
            assert!(
                output
                    .write(row, |_, _, _| panic!("count rendered a table row"))
                    .unwrap()
                    .is_continue()
            );
        }
        assert_eq!(output.count, 2);
        assert!(output.json.0.is_empty());
    }
}

#[cfg(all(test, unix))]
#[test]
fn markdown_accepts_a_closed_pipe_on_write_or_flush() -> io::Result<()> {
    let (mut output, reader) = std::os::unix::net::UnixStream::pair()?;
    drop(reader);
    write_markdown(&mut output, "# Turn\n")?;
    write_markdown(io::BufWriter::new(output), "# Turn\n")?;
    let error = write_markdown(&mut [][..], "# Turn\n").unwrap_err();
    assert_eq!(error.kind(), io::ErrorKind::WriteZero);
    Ok(())
}
