use crate::sessions_cmd::write_json_line;
use clap::Args;
use serde::Serialize;
use std::io;
use std::io::Write;
use std::num::NonZeroUsize;
use std::ops::ControlFlow;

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

pub(super) struct HistoryOutput<T> {
    options: HistoryOutputOptions,
    rows: Vec<T>,
    count: usize,
}

impl<T: Serialize> HistoryOutput<T> {
    pub(super) fn new(options: HistoryOutputOptions) -> Self {
        Self {
            options,
            rows: Vec::new(),
            count: 0,
        }
    }

    pub(super) fn write(
        &mut self,
        row: T,
        table_row: impl FnOnce(&mut dyn Write, &T, usize) -> io::Result<()>,
    ) -> io::Result<ControlFlow<()>> {
        self.count += 1;
        let result = if self.options.count {
            Ok(())
        } else if self.options.json {
            self.rows.push(row);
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
            write_json_line(io::stdout().lock(), &self.rows)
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
        assert!(output.rows.is_empty());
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
