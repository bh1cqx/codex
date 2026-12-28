use std::io;
use std::io::Read;
use std::io::Seek;
use std::io::SeekFrom;
use std::path::PathBuf;

use serde::Deserialize;
use serde::de::DeserializeOwned;

use crate::RolloutItem;
use crate::RolloutLine;

const READ_CHUNK_SIZE: usize = 64 * 1024;

#[derive(Debug)]
pub enum ScanOutcome<T> {
    /// The record was valid JSON and deserialized as the requested type.
    Parsed(T),
    /// The record was not valid JSON for the requested type.
    #[allow(dead_code)]
    Rejected(serde_json::Error),
}

/// Read-only scanner for newline-delimited JSON records, starting from the end.
pub struct ReverseJsonlScanner<R> {
    reader: R,
    next_chunk_end: u64,
    chunk_position: usize,
    chunk: Vec<u8>,
    record_reversed: Vec<u8>,
    max_record_bytes: Option<usize>,
    discarding_oversized_record: bool,
}

impl<R> ReverseJsonlScanner<R>
where
    R: Read + Seek,
{
    pub fn new(mut reader: R) -> io::Result<Self> {
        let next_chunk_end = reader.seek(SeekFrom::End(0))?;
        Self::new_at(reader, next_chunk_end)
    }

    /// Creates a reverse scanner whose logical end is the given byte offset.
    ///
    /// This lets callers scan a frozen JSONL prefix without reading records appended after that
    /// prefix was captured.
    pub fn new_at(mut reader: R, end_byte_offset: u64) -> io::Result<Self> {
        let file_len = reader.seek(SeekFrom::End(0))?;
        if end_byte_offset > file_len {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "reverse JSONL scan end is past the file",
            ));
        }
        Ok(Self {
            reader,
            next_chunk_end: end_byte_offset,
            chunk_position: 0,
            chunk: vec![0; READ_CHUNK_SIZE],
            record_reversed: Vec::new(),
            max_record_bytes: None,
            discarding_oversized_record: false,
        })
    }

    /// Skips records larger than the configured limit without buffering or parsing them.
    pub fn with_max_record_bytes(mut self, max_record_bytes: usize) -> Self {
        self.max_record_bytes = Some(max_record_bytes);
        self
    }

    /// Scans the next nonblank record.
    ///
    /// I/O failures are returned as [`Err`]. Invalid JSON records are returned as
    /// [`ScanOutcome::Rejected`], and the scanner remains usable.
    pub fn scan_next<T>(&mut self) -> io::Result<Option<ScanOutcome<T>>>
    where
        T: DeserializeOwned,
    {
        self.scan_next_with(|bytes| serde_json::from_slice(bytes))
    }

    /// Scans the next rollout record through the canonical persisted JSON decoder.
    pub fn scan_next_rollout_line(&mut self) -> io::Result<Option<ScanOutcome<RolloutLine>>> {
        self.scan_next_with(crate::parse_rollout_line_bytes)
    }

    /// Finds the newest valid turn context without materializing unrelated tool outputs.
    pub fn latest_turn_context_cwd(&mut self) -> io::Result<Option<PathBuf>> {
        #[derive(Deserialize)]
        struct RecordType<'a> {
            #[serde(rename = "type")]
            kind: &'a str,
        }
        while let Some(record) = self.scan_next_with(|bytes| {
            if serde_json::from_slice::<RecordType<'_>>(bytes)
                .is_ok_and(|record| record.kind != "turn_context")
            {
                return Ok(None);
            }
            // The canonical decoder also handles escaped or repeated type keys.
            Ok(match crate::parse_rollout_line_bytes(bytes)?.item {
                RolloutItem::TurnContext(context) => Some(context.cwd.into_path_buf()),
                _ => None,
            })
        })? {
            if let ScanOutcome::Parsed(Some(cwd)) = record {
                return Ok(Some(cwd));
            }
        }
        Ok(None)
    }

    /// Reads an item for model reconstruction, omitting display-only tool data.
    /// Use [`Self::scan_next_rollout_line`] for the full transcript.
    pub fn scan_next_model_context_item(&mut self) -> io::Result<Option<ScanOutcome<RolloutItem>>> {
        self.scan_next_with(crate::model_context::parse_model_context_line)
    }

    fn scan_next_with<T>(
        &mut self,
        decode: impl Fn(&[u8]) -> serde_json::Result<T>,
    ) -> io::Result<Option<ScanOutcome<T>>> {
        loop {
            if self.chunk_position == 0 {
                if self.next_chunk_end == 0 {
                    return Ok(None);
                }

                let read_size = usize::try_from(self.next_chunk_end.min(READ_CHUNK_SIZE as u64))
                    .map_err(io::Error::other)?;
                let start = self.next_chunk_end - read_size as u64;
                self.reader.seek(SeekFrom::Start(start))?;
                self.reader.read_exact(&mut self.chunk[..read_size])?;
                self.next_chunk_end = start;
                self.chunk_position = read_size;
            }

            let chunk = &self.chunk[..self.chunk_position];
            let newline = memchr::memrchr(b'\n', chunk);
            let fragment = &chunk[newline.map_or(0, |pos| pos + 1)..];
            self.chunk_position = newline.unwrap_or(0);
            let complete = newline.is_some() || self.next_chunk_end == 0;

            if self.discarding_oversized_record
                || self.max_record_bytes.is_some_and(|limit| {
                    self.record_reversed.len().saturating_add(fragment.len()) > limit
                })
            {
                self.record_reversed.clear();
                self.discarding_oversized_record = !complete;
                continue;
            }

            // Borrow records whose boundaries are both known in this chunk.
            let record = if complete && self.record_reversed.is_empty() {
                fragment
            } else {
                self.record_reversed.extend(fragment.iter().rev().copied());
                if !complete {
                    continue;
                }
                self.record_reversed.reverse();
                &self.record_reversed
            };
            let result = (!record.iter().all(u8::is_ascii_whitespace)).then(|| decode(record));
            self.record_reversed.clear();
            if let Some(result) = result {
                return Ok(Some(match result {
                    Ok(value) => ScanOutcome::Parsed(value),
                    Err(error) => ScanOutcome::Rejected(error),
                }));
            }
        }
    }
}

#[cfg(test)]
#[path = "reverse_jsonl_scanner_tests.rs"]
mod tests;
