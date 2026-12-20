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
    table_row: fn(&mut dyn Write, &T, bool) -> io::Result<()>,
    rows: Vec<T>,
    first: bool,
}

impl<T: Serialize> HistoryOutput<T> {
    pub(super) fn new(
        options: HistoryOutputOptions,
        table_row: fn(&mut dyn Write, &T, bool) -> io::Result<()>,
    ) -> Self {
        Self {
            options,
            table_row,
            rows: Vec::new(),
            first: true,
        }
    }

    pub(super) fn write(&mut self, row: T) -> io::Result<ControlFlow<()>> {
        let result = if self.options.json {
            self.rows.push(row);
            Ok(())
        } else if self.options.jsonl {
            write_json_line(io::stdout().lock(), &row)
        } else {
            (self.table_row)(&mut io::stdout().lock(), &row, self.first)
        };
        self.first = false;
        match result {
            Ok(()) => Ok(ControlFlow::Continue(())),
            Err(error) if error.kind() == io::ErrorKind::BrokenPipe => Ok(ControlFlow::Break(())),
            Err(error) => Err(error),
        }
    }

    pub(super) fn finish(self, empty_message: &str) -> io::Result<()> {
        let result = if self.options.json {
            write_json_line(io::stdout().lock(), &self.rows)
        } else if self.first && !self.options.jsonl {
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
