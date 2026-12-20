use crate::sessions_cmd::write_json_line;
use clap::Args;
use serde::Serialize;
use std::io;
use std::io::Write;
use std::num::NonZeroUsize;
use std::ops::ControlFlow;

#[derive(Debug, Args)]
pub(super) struct HistoryOutputOptions {
    /// Maximum number of matching results to print (default: 25).
    #[arg(long, value_name = "N", conflicts_with = "all")]
    limit: Option<NonZeroUsize>,

    /// Print every matching result.
    #[arg(long)]
    all: bool,

    /// Print the results as a JSON array.
    #[arg(long, conflicts_with = "jsonl")]
    json: bool,

    /// Write one JSON object per result as pages arrive.
    #[arg(long)]
    pub(super) jsonl: bool,
}

impl HistoryOutputOptions {
    pub(super) fn limit(&self) -> Option<usize> {
        (!self.all).then(|| self.limit.map_or(25, NonZeroUsize::get))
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
        let result = if self.options.json {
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
        let result = if self.options.json {
            write_json_line(io::stdout().lock(), &self.rows)
        } else if self.count == 0 && !self.options.jsonl {
            writeln!(io::stdout().lock(), "{empty_message}")
        } else {
            Ok(())
        };
        match result {
            Err(error) if error.kind() == io::ErrorKind::BrokenPipe => Ok(()),
            result => result,
        }
    }
}

pub(super) fn write_markdown(mut out: impl Write, markdown: &str) -> io::Result<()> {
    match out
        .write_all(markdown.as_bytes())
        .and_then(|()| out.flush())
    {
        Err(error) if error.kind() == io::ErrorKind::BrokenPipe => Ok(()),
        result => result,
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
