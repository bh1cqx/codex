use std::io::Cursor;
use std::io::Read;
use std::io::Seek;

use pretty_assertions::assert_eq;
use serde::Deserialize;
use serde::Serialize;

use super::ReverseJsonlScanner;
use super::ScanOutcome;

#[derive(Debug, Deserialize, Serialize, PartialEq)]
struct TestRecord {
    value: String,
}

fn record(value: &str) -> TestRecord {
    TestRecord {
        value: value.to_string(),
    }
}

fn parsed<T>(outcome: Option<ScanOutcome<T>>) -> T {
    let Some(ScanOutcome::Parsed(record)) = outcome else {
        panic!("expected parsed record");
    };
    record
}

#[test]
fn latest_cwd_skips_unrelated_payloads_and_invalid_contexts() -> std::io::Result<()> {
    let home = tempfile::tempdir()?;
    let cwd = home.path().join("newest");
    let context = serde_json::json!({
        "timestamp": "2026-01-08T00:00:00Z", "type": "turn_context",
        "payload": { "cwd": cwd, "model": "test-model", "approval_policy": "never",
            "sandbox_policy": {"type": "read-only"} }
    })
    .to_string();
    let other = serde_json::json!({
        "type": "response_item", "payload": {"type":"turn_context","text":"x".repeat(100_000)}
    });
    let invalid = r#"{"type":"turn_context","payload":{"cwd":"/invalid"}}"#;
    for tag in [
        r#""type":"turn_context""#,
        r#""type":"turn\u005fcontext""#,
        r#""type":"event_msg","type":"turn_context""#,
    ] {
        let valid = context.replace(r#""type":"turn_context""#, tag);
        let log = format!("{valid}\n{other}\n{invalid}\n");
        let mut scanner = ReverseJsonlScanner::new(Cursor::new(log))?;
        assert_eq!(scanner.latest_turn_context_cwd()?, Some(cwd.clone()));
        assert_eq!(scanner.latest_turn_context_cwd()?, None);
    }
    Ok(())
}

fn assert_records<R>(scanner: &mut ReverseJsonlScanner<R>, expected: &[&str]) -> std::io::Result<()>
where
    R: Read + Seek,
{
    for value in expected {
        assert_eq!(parsed(scanner.scan_next::<TestRecord>()?), record(value));
    }
    assert!(scanner.scan_next::<TestRecord>()?.is_none());
    Ok(())
}

#[test]
fn scans_jsonl_records_from_end() -> std::io::Result<()> {
    let input = br#"{"value":"first"}
{"value":"second"}
{"value":"third"}
"#;

    assert_records(
        &mut ReverseJsonlScanner::new(Cursor::new(input))?,
        &["third", "second", "first"],
    )
}

#[test]
fn rejects_invalid_json_and_continues_scanning() -> std::io::Result<()> {
    let input = br#"{"value":"first"}
not-json
{"value":"third"}
"#;
    let mut scanner = ReverseJsonlScanner::new(Cursor::new(input))?;

    assert_eq!(parsed(scanner.scan_next::<TestRecord>()?), record("third"));
    let Some(ScanOutcome::Rejected(error)) = scanner.scan_next::<TestRecord>()? else {
        panic!("expected rejected record");
    };
    assert!(error.is_syntax());
    assert_eq!(parsed(scanner.scan_next::<TestRecord>()?), record("first"));
    Ok(())
}

#[test]
fn skips_records_over_the_configured_limit() -> std::io::Result<()> {
    let oversized = record(&"x".repeat(128));
    let input = format!(
        "{}\n{}\n{}\n",
        serde_json::to_string(&record("first"))?,
        serde_json::to_string(&oversized)?,
        serde_json::to_string(&record("third"))?
    );
    let mut scanner = ReverseJsonlScanner::new(Cursor::new(input.into_bytes()))?
        .with_max_record_bytes(/*max_record_bytes*/ 32);

    assert_records(&mut scanner, &["third", "first"])
}

#[test]
fn applies_the_size_limit_across_chunks() -> std::io::Result<()> {
    let value = "café🌱".repeat(super::READ_CHUNK_SIZE / 4);
    let exact = serde_json::to_string(&record(&value))?;
    let short = serde_json::to_string(&record("newest"))?;
    let input = format!("{exact} \n{exact}\n{exact} \n{short}");
    let mut scanner =
        ReverseJsonlScanner::new(Cursor::new(input))?.with_max_record_bytes(exact.len());

    assert_records(&mut scanner, &["newest", &value])
}

#[test]
fn accepts_valid_json_at_eof() -> std::io::Result<()> {
    let input = b"{\"value\":\"first\"}\n{\"value\":\"second\"}";

    assert_records(
        &mut ReverseJsonlScanner::new(Cursor::new(input))?,
        &["second", "first"],
    )
}

#[test]
fn scans_from_a_frozen_prefix_end() -> std::io::Result<()> {
    let prefix = b"{\"value\":\"first\"}\n{\"value\":\"second\"}\n";
    let mut input = prefix.to_vec();
    input.extend_from_slice(b"{\"value\":\"later\"}\n");

    assert_records(
        &mut ReverseJsonlScanner::new_at(Cursor::new(input), prefix.len() as u64)?,
        &["second", "first"],
    )
}

#[test]
fn retries_the_same_chunk_after_a_short_read() -> std::io::Result<()> {
    let input = serde_json::to_vec(&record("first"))?;
    let mut scanner = ReverseJsonlScanner::new(Cursor::new(input))?;
    let last = scanner.reader.get_mut().pop().expect("nonempty record");
    let error = scanner.scan_next::<TestRecord>().expect_err("short read");
    assert_eq!(error.kind(), std::io::ErrorKind::UnexpectedEof);
    scanner.reader.get_mut().push(last);

    assert_records(&mut scanner, &["first"])
}

#[test]
fn rejects_invalid_json_at_eof_and_continues_scanning() -> std::io::Result<()> {
    let input = b"{\"value\":\"first\"}\n{\"value\":";
    let mut scanner = ReverseJsonlScanner::new(Cursor::new(input))?;

    let Some(ScanOutcome::Rejected(error)) = scanner.scan_next::<TestRecord>()? else {
        panic!("expected rejected record");
    };
    assert!(error.is_eof());
    assert_eq!(parsed(scanner.scan_next::<TestRecord>()?), record("first"));
    Ok(())
}

#[test]
fn skips_blank_lines_with_or_without_termination() -> std::io::Result<()> {
    let input = b"{\"value\":\"first\"}\r\n\n \t\r";

    assert_records(
        &mut ReverseJsonlScanner::new(Cursor::new(input))?,
        &["first"],
    )
}

#[test]
fn scans_across_read_chunk_boundaries() -> std::io::Result<()> {
    let empty_record_len = serde_json::to_string(&record(""))?.len();
    for distance_from_eof in [
        super::READ_CHUNK_SIZE - 1,
        super::READ_CHUNK_SIZE,
        super::READ_CHUNK_SIZE + 1,
    ] {
        let large_value = "x".repeat(distance_from_eof - empty_record_len - 2);
        let input = format!(
            "{}\n{}\n",
            serde_json::to_string(&record("first"))?,
            serde_json::to_string(&record(&large_value))?
        );
        let mut scanner = ReverseJsonlScanner::new(Cursor::new(input.into_bytes()))?;

        assert_eq!(
            parsed(scanner.scan_next::<TestRecord>()?),
            record(&large_value)
        );
        assert_eq!(parsed(scanner.scan_next::<TestRecord>()?), record("first"));
    }
    Ok(())
}

#[test]
fn scans_record_spanning_three_read_chunks() -> std::io::Result<()> {
    let large_value = "x".repeat(super::READ_CHUNK_SIZE * 2);
    let input = format!(
        "{}\n{}\n{}\n",
        serde_json::to_string(&record("first"))?,
        serde_json::to_string(&record(&large_value))?,
        serde_json::to_string(&record("third"))?
    );
    let mut scanner = ReverseJsonlScanner::new(Cursor::new(input.into_bytes()))?;

    assert_records(&mut scanner, &["third", &large_value, "first"])
}
