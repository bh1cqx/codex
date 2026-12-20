use super::*;
use reqwest::Client;
use serde_json::Value;
use std::fs;
use tokio::net::TcpListener;

const TOKEN: &str = "local-file-fixture-token";

struct Fixture {
    home: tempfile::TempDir,
    origin: String,
    client: Client,
    state: Arc<WebState>,
}
impl Fixture {
    async fn new() -> anyhow::Result<Self> {
        let home = tempfile::tempdir()?;
        let listener = TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0)).await?;
        let addr = listener.local_addr()?;
        let state = Arc::new(WebState::new(
            &home.path().join("offline.sock"),
            addr.port(),
            TOKEN,
            home.path(),
            home.path(),
        )?);
        tokio::spawn(axum::serve(listener, super::super::routes(Arc::clone(&state))).into_future());
        Ok(Self {
            home,
            origin: format!("http://{addr}"),
            client: Client::builder().no_proxy().build()?,
            state,
        })
    }
    fn post(&self, op: &str, path: &Path) -> reqwest::RequestBuilder {
        self.client
            .post(format!("{}/local-file/{op}", self.origin))
            .bearer_auth(TOKEN)
            .header(header::ORIGIN, &self.origin)
            .json(&json!({"path":path}))
    }
    fn get(&self, url: &str) -> reqwest::RequestBuilder {
        self.client
            .get(format!("{}{url}", self.origin))
            .header("Sec-Fetch-Site", "same-origin")
    }
    async fn preview(&self, path: &Path) -> anyhow::Result<Value> {
        Ok(self
            .post("preview", path)
            .header("X-Codex-Preview-Audio", "wav")
            .send()
            .await?
            .error_for_status()?
            .json()
            .await?)
    }
    async fn prepare(&self, path: &Path) -> anyhow::Result<String> {
        let value = self
            .post("download", path)
            .send()
            .await?
            .error_for_status()?
            .json::<Value>()
            .await?;
        Ok(value["url"].as_str().unwrap().to_owned())
    }
}

#[test]
fn expired_download_tickets_allow_an_idle_restart() -> anyhow::Result<()> {
    let home = tempfile::tempdir()?;
    let path = home.path().join("file");
    fs::write(&path, b"small file")?;
    let target = Target::selected(path, true).expect("regular file");
    let downloads = Downloads::default();
    let now = Instant::now();
    downloads
        .pending
        .lock()
        .unwrap()
        .insert("ticket".into(), (now + TICKET_LIFETIME, target));
    assert!(downloads.busy());
    downloads
        .pending
        .lock()
        .unwrap()
        .get_mut("ticket")
        .unwrap()
        .0 = now;
    assert!(!downloads.busy());
    let worker = downloads.workers.try_acquire()?;
    assert!(downloads.busy());
    drop(worker);
    assert!(!downloads.busy());
    Ok(())
}

#[tokio::test]
async fn rechecks_the_rendered_preview_before_omitting_its_body() -> anyhow::Result<()> {
    let fixture = Fixture::new().await?;
    let path = fixture.home.path().join("notes");
    fs::write(&path, b"pea")?;
    let read = |revision: &str| {
        fixture
            .post("preview", &path)
            .header(PREVIEW_REVISION_HEADER, revision)
    };
    let first = read("").send().await?;
    assert_eq!(first.status(), StatusCode::OK);
    let revision = first.headers()[PREVIEW_REVISION_HEADER]
        .to_str()?
        .to_owned();
    assert_eq!(first.json::<Value>().await?["text"], "pea");
    let same = read(&revision).send().await?;
    assert_eq!(same.status(), StatusCode::NO_CONTENT);
    assert_eq!(same.headers()[PREVIEW_REVISION_HEADER], revision);
    assert!(same.bytes().await?.is_empty());

    let encoded = read(&revision)
        .json(&json!({"path":path, "encoding":"iso-8859-1"}))
        .send()
        .await?;
    assert_eq!(encoded.status(), StatusCode::OK);
    assert_eq!(encoded.json::<Value>().await?["encoding"], "iso-8859-1");
    let stamp = fs::metadata(&path)?.modified()?;
    fs::write(&path, b"fig")?;
    File::options()
        .write(true)
        .open(&path)?
        .set_modified(stamp)?;
    assert_eq!(fs::metadata(&path)?.modified()?, stamp);
    let edit = read(&revision).send().await?;
    assert_eq!(edit.status(), StatusCode::OK);
    assert_ne!(edit.headers()[PREVIEW_REVISION_HEADER], revision);
    assert_eq!(edit.json::<Value>().await?["text"], "fig");

    fs::remove_file(&path)?;
    assert_eq!(
        read(&revision).send().await?.status(),
        StatusCode::NOT_FOUND
    );
    Ok(())
}

#[tokio::test]
async fn text_preview_budgets_keep_legacy_prefixes_and_revalidate_expanded_bytes()
-> anyhow::Result<()> {
    let fixture = Fixture::new().await?;
    let path = fixture.home.path().join("long.txt");
    let mut content = vec![b'x'; MAX_TEXT_PREVIEW_BYTES + 1];
    fs::write(&path, &content)?;
    let legacy = fixture.preview(&path).await?;
    assert_eq!(legacy["text"].as_str().unwrap().len(), PREVIEW_BYTES);
    assert!(legacy.get("textPreviewBytes").is_none());
    let read = |limit: usize, rev: &str| {
        fixture
            .post("preview", &path)
            .header(TEXT_PREVIEW_HEADER, limit.to_string())
            .header(PREVIEW_REVISION_HEADER, rev)
    };
    let limit = PREVIEW_BYTES * 2;
    let first = read(PREVIEW_BYTES, "").send().await?.error_for_status()?;
    let rev = first.headers()[PREVIEW_REVISION_HEADER]
        .to_str()?
        .to_owned();
    let first = first.json::<Value>().await?;
    assert_eq!(first["text"], legacy["text"]);
    assert_eq!(first["textPreviewBytes"], PREVIEW_BYTES);
    assert_eq!(first["maxTextPreviewBytes"], MAX_TEXT_PREVIEW_BYTES);
    let expanded = read(limit, &rev).send().await?.error_for_status()?;
    assert_eq!(expanded.status(), StatusCode::OK);
    let rev = expanded.headers()[PREVIEW_REVISION_HEADER]
        .to_str()?
        .to_owned();
    let expanded = expanded.json::<Value>().await?;
    assert_eq!(expanded["text"].as_str().unwrap().len(), limit);
    assert_eq!(expanded["textPreviewBytes"], limit);
    assert_eq!(expanded["truncated"], true);
    content[limit] = b'z';
    fs::write(&path, &content)?;
    assert_eq!(
        read(limit, &rev).send().await?.status(),
        StatusCode::NO_CONTENT
    );
    content[limit - 1] = b'y';
    fs::write(&path, &content)?;
    assert_eq!(read(limit, &rev).send().await?.status(), StatusCode::OK);
    let largest = read(MAX_TEXT_PREVIEW_BYTES, "")
        .send()
        .await?
        .error_for_status()?
        .json::<Value>()
        .await?;
    assert_eq!(
        largest["text"].as_str().unwrap().len(),
        MAX_TEXT_PREVIEW_BYTES
    );
    assert_eq!(largest["truncated"], true);
    fs::write(&path, &content[..MAX_TEXT_PREVIEW_BYTES])?;
    let exact = read(MAX_TEXT_PREVIEW_BYTES, "")
        .send()
        .await?
        .error_for_status()?
        .json::<Value>()
        .await?;
    assert_eq!(exact["truncated"], false);
    for bad in [
        "131071",
        "1048577",
        "+131072",
        "1.5",
        "999999999999999999999",
        "",
    ] {
        let response = fixture
            .post("preview", &path)
            .header(TEXT_PREVIEW_HEADER, bad)
            .send()
            .await?;
        assert_eq!(response.status(), StatusCode::BAD_REQUEST, "{bad}");
    }
    let duplicate = read(PREVIEW_BYTES, "")
        .header(TEXT_PREVIEW_HEADER, "131072")
        .send()
        .await?;
    assert_eq!(duplicate.status(), StatusCode::BAD_REQUEST);
    Ok(())
}

#[tokio::test]
async fn text_ending_tracks_its_contents_and_first_record_boundary() -> anyhow::Result<()> {
    let fixture = Fixture::new().await?;
    let path = fixture.home.path().join("journal.jsonl");
    let mut bytes = vec![b'x'; PREVIEW_BYTES * 3];
    let cut = bytes.len() - PREVIEW_BYTES;
    bytes[cut..].fill(b'z');
    fs::write(&path, &bytes)?;
    let request = |position: &str, revision: &str| {
        fixture
            .post("preview", &path)
            .header(TEXT_POSITION_HEADER, position)
            .header(TEXT_PREVIEW_HEADER, PREVIEW_BYTES.to_string())
            .header(PREVIEW_REVISION_HEADER, revision)
    };
    let prefix = request("start", "").send().await?.error_for_status()?;
    let revision = prefix.headers()[PREVIEW_REVISION_HEADER]
        .to_str()?
        .to_owned();
    let prefix = prefix.json::<Value>().await?;
    assert_eq!(prefix["textPreviewPosition"], "start");
    assert_eq!(prefix["text"], "x".repeat(PREVIEW_BYTES));
    assert!(prefix.get("startsMidLine").is_none());

    let end = request("end", &revision).send().await?.error_for_status()?;
    let revision = end.headers()[PREVIEW_REVISION_HEADER].to_str()?.to_owned();
    let end = end.json::<Value>().await?;
    assert_eq!(end["textPreviewPosition"], "end");
    assert_eq!(end["startsMidLine"], true);
    assert_eq!(end["truncated"], true);
    assert_eq!(end["text"], "z".repeat(PREVIEW_BYTES));
    let expanded = fixture
        .post("preview", &path)
        .header(TEXT_POSITION_HEADER, "end")
        .header(TEXT_PREVIEW_HEADER, (PREVIEW_BYTES * 2).to_string())
        .header(PREVIEW_REVISION_HEADER, &revision)
        .send()
        .await?
        .error_for_status()?
        .json::<Value>()
        .await?;
    assert_eq!(
        expanded["text"],
        std::str::from_utf8(&bytes[PREVIEW_BYTES..])?
    );
    assert_eq!(expanded["textPreviewBytes"], PREVIEW_BYTES * 2);
    bytes[PREVIEW_BYTES + 2] = b'y';
    fs::write(&path, &bytes)?;
    assert_eq!(
        request("end", &revision).send().await?.status(),
        StatusCode::NO_CONTENT
    );
    bytes[cut - 1] = b'\n';
    fs::write(&path, &bytes)?;
    let fresh = request("end", &revision).send().await?.error_for_status()?;
    assert_ne!(fresh.headers()[PREVIEW_REVISION_HEADER], revision);
    assert_eq!(fresh.json::<Value>().await?["startsMidLine"], false);
    fs::write(&path, b"whole file")?;
    let end = request("end", &revision)
        .send()
        .await?
        .error_for_status()?
        .json::<Value>()
        .await?;
    assert_eq!(end["text"], "whole file");
    assert_eq!(end["startsMidLine"], false);
    assert_eq!(end["truncated"], false);
    let legacy = fixture.preview(&path).await?;
    assert!(legacy.get("textPreviewPosition").is_none());
    assert!(legacy.get("startsMidLine").is_none());
    for invalid in [
        request("last", ""),
        request("start", "").header(TEXT_POSITION_HEADER, "end"),
    ] {
        assert_eq!(invalid.send().await?.status(), StatusCode::BAD_REQUEST);
    }
    Ok(())
}

#[test]
fn ending_reads_stop_at_the_captured_length_and_detect_truncation() -> anyhow::Result<()> {
    let mut file = tempfile::tempfile()?;
    file.write_all(b"earlier records\nlast record")?;
    let size = file.stream_position()?;
    file.write_all(b"\na later record")?;
    let range = size - 11..size;
    let (_, end) = read_text_window(&mut file, size, &range).unwrap();
    assert!(end.ends_with(b"last record"));
    assert!(end.len() <= 16);
    assert_eq!(file.stream_position()?, size);
    file.set_len(size - 1)?;
    assert_eq!(
        read_text_window(&mut file, size, &range).unwrap_err().0,
        StatusCode::SERVICE_UNAVAILABLE
    );
    Ok(())
}

#[tokio::test]
async fn adjacent_text_pages_reconstruct_each_encoding_in_both_directions() -> anyhow::Result<()> {
    let fixture = Fixture::new().await?;
    let temp = tempfile::tempdir()?;
    let path = temp.path().join("journal");
    let budget = PREVIEW_BYTES + 1;
    for encoding in [
        Encoding::Utf8,
        Encoding::Utf16Le,
        Encoding::Utf16Be,
        Encoding::Latin1,
    ] {
        let record = if encoding == Encoding::Latin1 {
            "café\r\n"
        } else {
            "🌱é\u{feff}茶\r\n"
        };
        let text = record.repeat(PREVIEW_BYTES / 2);
        let (bytes, bom, lf): (Vec<_>, usize, &[u8]) = match encoding {
            Encoding::Latin1 => (text.chars().map(|c| c as u8).collect(), 0, b"\n"),
            Encoding::Utf8 => (["\u{feff}".as_bytes(), text.as_bytes()].concat(), 3, b"\n"),
            Encoding::Utf16Le | Encoding::Utf16Be => {
                let little = encoding == Encoding::Utf16Le;
                let encode = if little {
                    u16::to_le_bytes
                } else {
                    u16::to_be_bytes
                };
                (
                    std::iter::once(0xfeff)
                        .chain(text.encode_utf16())
                        .flat_map(encode)
                        .collect(),
                    2,
                    if little { b"\n\x00" } else { b"\x00\n" },
                )
            }
            _ => unreachable!(),
        };
        fs::write(&path, &bytes)?;
        let mid_line = |offset: usize| offset > bom && !bytes[..offset].ends_with(lf);
        for forward in [true, false] {
            let mut cursor = "current".to_owned();
            let mut boundary = if forward { 0 } else { bytes.len() };
            let mut pages = Vec::new();
            loop {
                let position = if !forward && cursor == "current" {
                    "end"
                } else {
                    "start"
                };
                let mut request = fixture
                    .post("preview", &path)
                    .header(TEXT_PAGE_HEADER, &cursor)
                    .header(TEXT_POSITION_HEADER, position)
                    .header(TEXT_PREVIEW_HEADER, budget.to_string());
                if encoding == Encoding::Latin1 {
                    request = request.json(&json!({"path":path,"encoding":"iso-8859-1"}));
                }
                let body = request
                    .send()
                    .await?
                    .error_for_status()?
                    .json::<Value>()
                    .await?;
                let page = &body["textPage"];
                assert_eq!(page["total"], bytes.len().to_string());
                let start = page["start"].as_str().unwrap().parse::<usize>()?;
                let end = page["end"].as_str().unwrap().parse::<usize>()?;
                assert!(start < end && end - start <= budget);
                assert_eq!(
                    page["previous"],
                    json!((start > 0).then(|| format!("before:{start}")))
                );
                assert_eq!(
                    page["next"],
                    json!((end < bytes.len()).then(|| format!("after:{end}")))
                );
                if cursor != "current" {
                    assert_eq!(body["textPreviewPosition"], "window");
                    assert_eq!(body["startsMidLine"], mid_line(start));
                    assert_eq!(body["endsMidLine"], end < bytes.len() && mid_line(end));
                }
                let next = if forward {
                    assert_eq!(start, boundary);
                    boundary = end;
                    &page["next"]
                } else {
                    assert_eq!(end, boundary);
                    boundary = start;
                    &page["previous"]
                };
                pages.push(body["text"].as_str().unwrap().to_owned());
                assert!(pages.len() < 20);
                let Some(next) = next.as_str() else { break };
                cursor = next.to_owned();
            }
            if !forward {
                pages.reverse();
            }
            assert_eq!(pages.concat(), text);
        }
    }
    Ok(())
}

#[tokio::test]
async fn a_changing_prefix_remains_readable_without_stale_page_cursors() -> anyhow::Result<()> {
    let temp = tempfile::tempdir()?;
    let path = temp.path().join("journal");
    let mut headers = HeaderMap::new();
    headers.insert(TEXT_PAGE_HEADER, HeaderValue::from_static("current"));
    for units in [7, PREVIEW_BYTES] {
        fs::write(&path, b"x")?;
        let target = Target::open(path.clone()).unwrap();
        let bytes: Vec<_> = std::iter::once(0xfeffu16)
            .chain(std::iter::repeat_n('a' as u16, units))
            .flat_map(u16::to_le_bytes)
            .collect();
        fs::write(&path, &bytes)?;
        let response = target.preview(None, false, &headers).unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let body: Value = serde_json::from_slice(
            &axum::body::to_bytes(response.into_body(), PREVIEW_BYTES + 1024).await?,
        )?;
        assert_eq!(body["kind"], "text");
        assert!(body.get("textPage").is_none());
        assert_eq!(body["textPreviewPosition"], "start");
        assert_eq!(
            body["text"].as_str().unwrap().len(),
            units.min(PREVIEW_BYTES / 2 - 1)
        );
        assert_eq!(body["truncated"], bytes.len() > PREVIEW_BYTES);
        assert_eq!(
            body["size"],
            json!((bytes.len() <= PREVIEW_BYTES).then_some(bytes.len()))
        );
    }
    Ok(())
}

#[tokio::test]
async fn text_page_cursors_validate_and_track_the_requested_range() -> anyhow::Result<()> {
    let fixture = Fixture::new().await?;
    let temp = tempfile::tempdir()?;
    let path = temp.path().join("notes");
    let mut bytes = vec![b'x'; PREVIEW_BYTES * 3];
    fs::write(&path, &bytes)?;
    let request = |page: &str, revision: &str| {
        fixture
            .post("preview", &path)
            .header(TEXT_PAGE_HEADER, page)
            .header(PREVIEW_REVISION_HEADER, revision)
    };
    assert!(fixture.preview(&path).await?.get("textPage").is_none());
    let first = request("current", "")
        .send()
        .await?
        .error_for_status()?
        .json::<Value>()
        .await?;
    assert_eq!(first["textPreviewPosition"], "start");
    let cursor = first["textPage"]["next"].as_str().unwrap();
    let middle = request(cursor, "").send().await?.error_for_status()?;
    let rev = middle.headers()[PREVIEW_REVISION_HEADER]
        .to_str()?
        .to_owned();
    *bytes.last_mut().unwrap() = b'y';
    fs::write(&path, &bytes)?;
    assert_eq!(
        request(cursor, &rev).send().await?.status(),
        StatusCode::NO_CONTENT
    );
    bytes[PREVIEW_BYTES - 1] = b'\n';
    fs::write(&path, &bytes)?;
    let changed = request(cursor, &rev)
        .send()
        .await?
        .error_for_status()?
        .json::<Value>()
        .await?;
    assert_eq!(changed["startsMidLine"], false);
    fs::write(&path, b"short")?;
    for (cursor, start, end, text) in [
        ("after:18446744073709551615", "5", "5", ""),
        ("before:18446744073709551615", "0", "5", "short"),
        ("before:0", "0", "0", ""),
        ("after:0", "0", "5", "short"),
    ] {
        let result = request(cursor, &rev)
            .send()
            .await?
            .error_for_status()?
            .json::<Value>()
            .await?;
        assert_eq!(result["textPage"]["start"], start);
        assert_eq!(result["textPage"]["end"], end);
        assert_eq!(result["text"], text);
    }
    for invalid in [
        "",
        "after:",
        "before:01",
        "after:+123",
        "after:-1",
        "after:1.0",
        "previous:1",
        "before:18446744073709551616",
    ] {
        assert_eq!(
            request(invalid, "").send().await?.status(),
            StatusCode::BAD_REQUEST
        );
    }
    assert_eq!(
        request("after:1", "")
            .header(TEXT_PAGE_HEADER, "current")
            .send()
            .await?
            .status(),
        StatusCode::BAD_REQUEST
    );
    assert_eq!(
        request("after:1", "")
            .header(TEXT_POSITION_HEADER, "end")
            .send()
            .await?
            .status(),
        StatusCode::BAD_REQUEST
    );
    Ok(())
}

#[test]
fn text_ending_uses_complete_scalars_and_preserves_interior_boms() {
    use Encoding::*;
    for (encoding, bom) in [
        (Utf8, true),
        (Utf8, false),
        (Utf16Be, true),
        (Utf16Le, false),
        (Latin1, false),
    ] {
        let text = if encoding == Latin1 {
            "café\r\nà"
        } else {
            "a\r\n🌵\u{feff}X\n茶"
        };
        let mut bytes = Vec::new();
        let mut characters = Vec::new();
        let mut line_start = true;
        for c in bom.then_some('\u{feff}').into_iter().chain(text.chars()) {
            if !bom || !bytes.is_empty() {
                characters.push((bytes.len(), c, line_start));
                line_start = c == '\n';
            }
            match encoding {
                Utf8 => bytes.extend_from_slice(c.encode_utf8(&mut [0; 4]).as_bytes()),
                Latin1 => bytes.push(c as u8),
                _ => {
                    for unit in c.encode_utf16(&mut [0; 2]) {
                        bytes.extend(if encoding == Utf16Le {
                            unit.to_le_bytes()
                        } else {
                            unit.to_be_bytes()
                        });
                    }
                }
            }
        }
        for cut in 1..bytes.len() {
            let from = cut.saturating_sub(4) & !1;
            let window = preview_text_window(
                &bytes[from..],
                from as u64,
                cut as u64..bytes.len() as u64,
                Some(bytes.len() as u64),
                encoding,
            )
            .unwrap_or_else(|| panic!("{encoding:?} at {cut}"));
            let visible = &characters[characters.partition_point(|(offset, _, _)| *offset < cut)..];
            assert_eq!(
                window.text,
                visible.iter().map(|(_, c, _)| *c).collect::<String>()
            );
            assert_eq!(
                window.starts_mid_line,
                !visible.first().map_or(line_start, |c| c.2),
                "{encoding:?} at {cut}"
            );
        }
    }
    for (bytes, limit, encoding) in [
        (&b"a\x80end"[..], 4, Utf8),
        (b"a\xffend", 4, Utf8),
        (b"start\xf0\x9f", 4, Utf8),
        (b"a\0\x00\xdcx\0", 4, Utf16Le),
        (b"\0a\xd8\x3c\0x", 3, Utf16Be),
        (b"a\0b\0x", 3, Utf16Le),
    ] {
        assert!(
            preview_text_window(
                bytes,
                0,
                (bytes.len() - limit) as u64..bytes.len() as u64,
                Some(bytes.len() as u64),
                encoding
            )
            .is_none(),
            "{bytes:?}"
        );
    }
}

#[tokio::test]
async fn expanded_text_uses_encoded_byte_boundaries() -> anyhow::Result<()> {
    let fixture = Fixture::new().await?;
    let path = fixture.home.path().join("encoded");
    let limit = PREVIEW_BYTES * 2;
    let read = |limit: usize| {
        fixture
            .post("preview", &path)
            .header(TEXT_PREVIEW_HEADER, limit.to_string())
    };
    let mut utf8 = vec![b'b'; limit - 2];
    utf8.extend_from_slice("🌵end".as_bytes());
    fs::write(&path, &utf8)?;
    let split = read(limit)
        .send()
        .await?
        .error_for_status()?
        .json::<Value>()
        .await?;
    assert_eq!(split["text"].as_str().unwrap().len(), limit - 2);
    let entire = read(limit + 2)
        .send()
        .await?
        .error_for_status()?
        .json::<Value>()
        .await?;
    assert!(entire["text"].as_str().unwrap().ends_with('🌵'));

    for little in [true, false] {
        let encode = |unit: u16| {
            if little {
                unit.to_le_bytes()
            } else {
                unit.to_be_bytes()
            }
        };
        let mut bytes = encode(0xfeff).to_vec();
        let head = "x".repeat((limit - 4) / 2);
        bytes.extend(
            head.encode_utf16()
                .chain("🎵z".encode_utf16())
                .flat_map(encode),
        );
        fs::write(&path, &bytes)?;
        for (extra, suffix) in [(0, ""), (1, ""), (2, "🎵"), (3, "🎵"), (4, "🎵z")] {
            let data = read(limit + extra)
                .send()
                .await?
                .error_for_status()?
                .json::<Value>()
                .await?;
            assert_eq!(data["text"], format!("{head}{suffix}"));
            assert_eq!(data["truncated"], extra < 4);
            assert_eq!(
                data["encoding"],
                if little { "utf-16le" } else { "utf-16be" }
            );
        }
        bytes[limit..limit + 2].copy_from_slice(&encode(0x0041));
        fs::write(&path, &bytes)?;
        let invalid = read(limit + 1)
            .send()
            .await?
            .error_for_status()?
            .json::<Value>()
            .await?;
        assert_eq!(invalid["kind"], "binary");
        assert!(invalid.get("maxTextPreviewBytes").is_none());
    }
    Ok(())
}

#[tokio::test]
async fn a_watched_recording_revision_covers_its_path_and_original_bytes() -> anyhow::Result<()> {
    let fixture = Fixture::new().await?;
    let file = fixture.home.path().join("sample.wav");
    let copy = fixture.home.path().join("copy.wav");
    let mut frames = base64::engine::general_purpose::STANDARD
        .decode("UklGRiYAAABXQVZFZm10IBAAAAABAAEAwF0AAIC7AAACABAAZGF0YQIAAAAAAA==")?;
    fs::write(&file, &frames)?;
    fs::write(&copy, &frames)?;
    let read = |path: &Path, revision: &str| {
        fixture
            .post("preview", path)
            .header("X-Codex-Preview-Audio", "wav")
            .header(PREVIEW_REVISION_HEADER, revision)
    };
    let first = read(&file, "").send().await?;
    let revision = first.headers()[PREVIEW_REVISION_HEADER]
        .to_str()?
        .to_owned();
    let first = first.bytes().await?;
    assert_eq!(
        first,
        fixture
            .post("preview", &file)
            .header("X-Codex-Preview-Audio", "wav")
            .send()
            .await?
            .bytes()
            .await?
    );
    assert_eq!(
        read(&file, &revision).send().await?.status(),
        StatusCode::NO_CONTENT
    );
    assert_eq!(
        read(&copy, &revision).send().await?.status(),
        StatusCode::OK
    );
    let previous = URL_SAFE_NO_PAD.encode(Sha256::digest(&first));
    assert_eq!(read(&file, &previous).send().await?.bytes().await?, first);
    let plain = fixture
        .post("preview", &file)
        .header(PREVIEW_REVISION_HEADER, &revision)
        .send()
        .await?;
    assert_eq!(plain.status(), StatusCode::OK);
    assert_eq!(plain.json::<Value>().await?["kind"], "binary");

    *frames.last_mut().unwrap() ^= 1;
    let timestamp = fs::metadata(&file)?.modified()?;
    fs::write(&copy, &frames)?;
    File::options()
        .write(true)
        .open(&copy)?
        .set_modified(timestamp)?;
    fs::rename(copy, &file)?;
    let edit = read(&file, &revision).send().await?;
    assert_eq!(edit.status(), StatusCode::OK);
    assert_ne!(edit.headers()[PREVIEW_REVISION_HEADER], revision);
    assert_eq!(
        edit.json::<Value>().await?["dataUrl"],
        codex_utils_audio::audio_data_url("audio/wav", &frames)
    );
    Ok(())
}

#[test]
fn only_the_current_users_home_shorthand_is_expanded() -> anyhow::Result<()> {
    let home = tempfile::tempdir()?;
    for (path, name) in [("~", ""), ("~/garden/notes.md", "garden/notes.md")] {
        assert_eq!(
            expand_home(PathBuf::from(path), || Some(home.path().to_owned())).unwrap(),
            home.path().join(name)
        );
    }
    assert!(expand_home(PathBuf::from("~"), || None).is_err());
    assert_eq!(
        expand_home(PathBuf::from("~other"), || panic!("not an owner-home path")).unwrap(),
        Path::new("~other")
    );
    Ok(())
}

#[tokio::test]
async fn previews_utf16_and_declared_latin1_and_downloads_the_original_bytes() -> anyhow::Result<()>
{
    let fixture = Fixture::new().await?;
    let path = fixture.home.path().canonicalize()?.join("notes");
    let text = "Garden 🌵\r\n苗";
    for (label, encode) in [
        ("utf-16le", u16::to_le_bytes as fn(u16) -> [u8; 2]),
        ("utf-16be", u16::to_be_bytes),
    ] {
        let bytes: Vec<_> = text.encode_utf16().flat_map(encode).collect();
        for (bom, hint) in [
            (true, None),
            (true, Some("utf-16")),
            (true, Some("utf-16le-bom")),
            (false, Some(label)),
        ] {
            let mut raw = Vec::new();
            if bom {
                raw.extend_from_slice(&encode(0xfeff));
            }
            raw.extend_from_slice(&bytes);
            fs::write(&path, &raw)?;
            let v = fixture
                .post("preview", &path)
                .json(&json!({"path":path, "encoding":hint}))
                .send()
                .await?
                .error_for_status()?
                .json::<Value>()
                .await?;
            assert_eq!(v["kind"], "text");
            assert_eq!(v["text"], text);
            assert_eq!(v["encoding"], label);
            assert_eq!(v["size"], raw.len());
            assert_eq!(v["truncated"], false);
            let ticket = fixture.prepare(&path).await?;
            assert_eq!(
                fixture.get(&ticket).send().await?.bytes().await?.as_ref(),
                raw
            );
        }
    }

    let mut raw = vec![0xff, 0xfe];
    let prefix = "a".repeat((PREVIEW_BYTES - 4) / 2);
    raw.extend(
        prefix
            .encode_utf16()
            .chain("🌵tail".encode_utf16())
            .flat_map(u16::to_le_bytes),
    );
    fs::write(&path, &raw)?;
    let v = fixture.preview(&path).await?;
    assert_eq!(v["text"], prefix);
    assert_eq!(v["truncated"], true);
    assert_eq!(v["size"], raw.len());

    let bytes = b"\xef\xbb\xbfcost \x80 caf\xe9 / \xc3\xa9";
    fs::write(&path, bytes)?;
    assert_eq!(fixture.preview(&path).await?["kind"], "binary");
    let v = fixture
        .post("preview", &path)
        .json(&json!({"path":path, "encoding":"iso-8859-1"}))
        .send()
        .await?
        .error_for_status()?
        .json::<Value>()
        .await?;
    assert_eq!(v["text"], "ï»¿cost \u{80} café / Ã©");
    assert!(v.get("utf8Bom").is_none());
    assert_eq!(v["encoding"], "iso-8859-1");
    assert_eq!(v["size"], bytes.len());
    assert_eq!(
        fixture
            .post("preview", &path)
            .json(&json!({"path": path, "encoding": "unknown"}))
            .send()
            .await?
            .status(),
        StatusCode::BAD_REQUEST
    );
    Ok(())
}

#[test]
fn utf16_previews_validate_split_surrogates_and_reject_binary_text() {
    use Encoding::*;
    for (bytes, hint) in [
        (&b"\xff\xfeA"[..], None),
        (b"\xfe\xff\xdc\x00", None),
        (b"\xff\xfe\x00\xd8", None),
        (b"\xfe\xff\x00\x1b", None),
        (b"\xff\xfe\x00\x00", None),
        (b"\x00\x00\xfe\xff", Some(Utf16Be)),
        (b"\xff\xfeA\x00", Some(Utf16Le)),
        (b"\xfe\xff\x00A", Some(Utf16Le)),
        (b"A\x00", Some(Utf16)),
        (b"A\x00", None),
        (b"ab\x00", Some(Latin1)),
    ] {
        assert!(
            preview_text(bytes, PREVIEW_BYTES, Some(bytes.len() as u64), hint).is_none(),
            "{bytes:?} {hint:?}"
        );
    }
    let preview = |bytes: &[u8], limit, hint| {
        preview_text(bytes, limit, Some(bytes.len() as u64), hint)
            .map(|(window, encoding)| (window.text.into_owned(), encoding))
    };
    assert_eq!(preview(b"", 6, Some(Utf16)), Some((String::new(), Utf8)));
    assert_eq!(
        preview(b"\xfe\xff", 6, None),
        Some((String::new(), Utf16Be))
    );
    assert_eq!(
        preview(b"M\x00", 6, Some(Utf16LeBom)),
        Some(("M".into(), Utf16Le))
    );
    let bytes = b"\xfe\xff\x00M\xd8\x3c\xdf\x35";
    assert_eq!(preview(bytes, 6, None), Some(("M".into(), Utf16Be)));
    assert_eq!(preview(bytes, 8, None), Some(("M🌵".into(), Utf16Be)));
    assert!(preview(&bytes[..7], 6, None).is_none());
    assert!(preview(b"\xfe\xff\x00M\xd8\x3c\x00x", 6, None).is_none());
    assert!(preview(b"\xfe\xff\xdc\x00\xd8\x3c\xdf\x35", 6, None).is_none());
}

#[cfg(unix)]
#[tokio::test]
async fn worktree_source_checks_share_the_preview_byte_limit_and_open_rules() -> anyhow::Result<()>
{
    let dir = tempfile::tempdir()?;
    let path = dir.path().canonicalize()?.join("notes");
    let mut data = vec![b'x'; PREVIEW_BYTES];
    data.push(0x1b);
    fs::write(&path, &data)?;
    assert!(can_preview_text(path.clone(), Encoding::Utf8).await);
    data[PREVIEW_BYTES - 1] = 0x1b;
    fs::write(&path, data)?;
    assert!(!can_preview_text(path.clone(), Encoding::Utf8).await);
    let alias = path.with_file_name("alias");
    std::os::unix::fs::symlink(&path, &alias)?;
    assert!(!can_preview_text(alias, Encoding::Utf8).await);
    Ok(())
}

#[tokio::test]
async fn previews_bounded_utf8_images_and_directories_without_loading_a_daemon()
-> anyhow::Result<()> {
    use image::ImageEncoder;
    let fixture = Fixture::new().await?;
    let notes = fixture.home.path().join("notes.md");
    fs::write(&notes, "\u{feff}# Fixture\n<script>literal</script>\n")?;
    let v = fixture.preview(&notes).await?;
    assert_eq!(v["kind"], "text");
    assert_eq!(v["text"], "# Fixture\n<script>literal</script>\n");
    assert_eq!(v["utf8Bom"], true);
    assert!(v.get("encoding").is_none());
    assert_eq!(v["truncated"], false);
    let mut bytes = vec![b'a'; PREVIEW_BYTES - 1];
    bytes.extend_from_slice("🌵tail".as_bytes());
    fs::write(&notes, &bytes)?;
    let v = fixture.preview(&notes).await?;
    assert_eq!(v["truncated"], true);
    assert_eq!(v["size"], bytes.len());
    assert_eq!(v["text"].as_str().unwrap().len(), PREVIEW_BYTES - 1);
    assert!(v.get("utf8Bom").is_none());
    fs::write(&notes, [0, 1, 2])?;
    let v = fixture.preview(&notes).await?;
    assert_eq!(v["kind"], "binary");
    assert!(v.get("text").is_none());
    let mut png = Vec::new();
    image::codecs::png::PngEncoder::new(&mut png).write_image(
        &[1, 2, 3],
        1,
        1,
        image::ExtendedColorType::Rgb8,
    )?;
    fs::write(&notes, &png)?;
    let v = fixture.preview(&notes).await?;
    assert_eq!(v["kind"], "image");
    assert_eq!(
        v["dataUrl"],
        format!(
            "data:image/png;base64,{}",
            base64::engine::general_purpose::STANDARD.encode(png)
        )
    );
    fs::write(&notes, b"\x89PNG\r\n\x1a\nnot an image")?;
    assert_eq!(fixture.preview(&notes).await?["kind"], "binary");
    let wav = base64::engine::general_purpose::STANDARD
        .decode("UklGRiYAAABXQVZFZm10IBAAAAABAAEAwF0AAIC7AAACABAAZGF0YQIAAAAAAA==")?;
    fs::write(&notes, &wav)?;
    let legacy = fixture
        .post("preview", &notes)
        .send()
        .await?
        .json::<Value>()
        .await?;
    assert_eq!(legacy["kind"], "binary");
    assert!(legacy.get("dataUrl").is_none());
    let v = fixture.preview(&notes).await?;
    assert_eq!(v["kind"], "audio");
    assert_eq!(
        v["dataUrl"],
        codex_utils_audio::audio_data_url("audio/wav", &wav)
    );
    fs::OpenOptions::new()
        .write(true)
        .open(&notes)?
        .set_len(MEDIA_PREVIEW_BYTES + 1)?;
    let too_large = fixture.preview(&notes).await?;
    assert_eq!(too_large["kind"], "binary");
    assert!(too_large.get("dataUrl").is_none());
    fs::write(&notes, &wav[..16])?;
    assert_eq!(fixture.preview(&notes).await?["kind"], "binary");
    let dir = fixture.home.path().join("directory");
    fs::create_dir(&dir)?;
    fs::create_dir(dir.join("z"))?;
    fs::write(dir.join("a"), [])?;
    let v = fixture.preview(&dir).await?;
    assert_eq!(v["kind"], "directory");
    assert_eq!(v["size"], Value::Null);
    assert_eq!(
        v["entries"],
        json!([{"name":"z","kind":"directory"},{"name":"a","kind":"file"}])
    );
    for n in 0..DIRECTORY_ENTRIES {
        fs::write(dir.join(n.to_string()), [])?;
    }
    let v = fixture.preview(&dir).await?;
    assert_eq!(v["truncated"], true);
    assert_eq!(v["entries"].as_array().unwrap().len(), DIRECTORY_ENTRIES);
    assert_eq!(
        fixture
            .post("preview", Path::new("relative"))
            .send()
            .await?
            .status(),
        StatusCode::BAD_REQUEST
    );
    assert_eq!(
        fixture
            .post("preview", Path::new("~another/file"))
            .send()
            .await?
            .status(),
        StatusCode::BAD_REQUEST
    );
    assert_eq!(
        fixture
            .post("preview", &dir.join("missing"))
            .send()
            .await?
            .status(),
        StatusCode::NOT_FOUND
    );
    Ok(())
}

#[tokio::test]
async fn directory_pages_reach_every_entry_in_both_directions() -> anyhow::Result<()> {
    let fixture = Fixture::new().await?;
    let dir = fixture.home.path().join("reports");
    fs::create_dir(&dir)?;
    fs::create_dir(dir.join("z folder"))?;
    let mut names = vec!["z folder".to_string()];
    names.extend((0..DIRECTORY_ENTRIES * 2 + 1).map(|n| format!("{n:03} ü & %.txt")));
    for name in names[1..].iter().rev() {
        fs::write(dir.join(name), [])?;
    }
    let read = |cursor: &str| {
        fixture
            .post("preview", &dir)
            .header("X-Codex-Folder-Page", cursor)
    };
    let mut cursor = "first".to_owned();
    let mut pages = Vec::new();
    for (n, chunk) in names.chunks(DIRECTORY_ENTRIES).enumerate() {
        let page = read(&cursor)
            .send()
            .await?
            .error_for_status()?
            .json::<Value>()
            .await?;
        assert_eq!(page["page"]["offset"], n * DIRECTORY_ENTRIES);
        assert_eq!(page["page"]["total"], names.len());
        assert_eq!(page["page"]["previous"].is_null(), n == 0);
        let rows = page["entries"]
            .as_array()
            .unwrap()
            .iter()
            .map(|row| row["name"].as_str().unwrap())
            .collect::<Vec<_>>();
        assert_eq!(rows, chunk);
        cursor = page["page"]["next"].as_str().unwrap_or_default().to_owned();
        pages.push(page);
    }
    assert!(cursor.is_empty());
    for n in (1..pages.len()).rev() {
        let back = read(pages[n]["page"]["previous"].as_str().unwrap())
            .send()
            .await?
            .error_for_status()?
            .json::<Value>()
            .await?;
        assert_eq!(back, pages[n - 1]);
    }
    let next = pages[0]["page"]["next"].as_str().unwrap();
    fs::remove_file(dir.join(&names[DIRECTORY_ENTRIES - 1]))?;
    let refreshed = read(next)
        .send()
        .await?
        .error_for_status()?
        .json::<Value>()
        .await?;
    assert_eq!(refreshed["entries"], pages[1]["entries"]);
    assert_eq!(refreshed["page"]["offset"], DIRECTORY_ENTRIES - 1);
    for name in &names[DIRECTORY_ENTRIES..] {
        fs::remove_file(dir.join(name))?;
    }
    let empty = read(next)
        .send()
        .await?
        .error_for_status()?
        .json::<Value>()
        .await?;
    assert_eq!(empty["entries"], json!([]));
    assert_eq!(empty["page"]["total"], DIRECTORY_ENTRIES - 1);
    assert_eq!(
        read("bad-page").send().await?.status(),
        StatusCode::BAD_REQUEST
    );
    assert!(fixture.preview(&dir).await?.get("page").is_none());
    Ok(())
}

#[test]
fn fast_name_matching_agrees_with_canonical_caseless_substrings() {
    let queries = [
        "",
        "x",
        "SS",
        "ß",
        "fi",
        "ﬁ",
        "K",
        "K",
        "É",
        "e\u{301}",
        "�",
        ".",
        "_90Z",
        "TOO-LONG-TO-FIT",
    ];
    for name in [
        "",
        "a",
        "File-TEST-90z.01",
        "KELVIN",
        "ss",
        "PREFIX_90z",
        "ßﬁ",
        "Cafe\u{301} K",
        "bad�",
    ] {
        for query in queries {
            let query = fold_name(query);
            assert_eq!(
                matches_name(OsStr::new(name), &query),
                fold_name(name).contains(&query),
                "{name:?} {query:?}"
            );
        }
    }
}

#[tokio::test]
async fn directory_filters_match_names_before_paging_and_preserve_native_spelling()
-> anyhow::Result<()> {
    let fixture = Fixture::new().await?;
    let dir = fixture.home.path().join("logs");
    fs::create_dir(&dir)?;
    for n in 0..=DIRECTORY_ENTRIES {
        fs::write(dir.join(format!("field-{n:03} data")), [])?;
        fs::write(dir.join(format!("alpha {n:03}")), [])?;
    }
    let name = "z-Cafe\u{301} Straße";
    fs::write(dir.join(name), [])?;
    let read = |cursor: &str, filter: &str| {
        fixture
            .post("preview", &dir)
            .header("X-Codex-Folder-Page", cursor)
            .header("X-Codex-Folder-Filter", URL_SAFE_NO_PAD.encode(filter))
    };
    let all = read("first", "")
        .send()
        .await?
        .error_for_status()?
        .json::<Value>()
        .await?;
    assert_eq!(all["page"]["filter"], "");
    assert_eq!(all["page"]["kind"], "");
    assert!(
        !all["entries"]
            .as_array()
            .unwrap()
            .iter()
            .any(|row| row["name"] == name)
    );
    let query = "CAFÉ STRASSE";
    let exact = read("first", query)
        .send()
        .await?
        .error_for_status()?
        .json::<Value>()
        .await?;
    assert_eq!(exact["entries"], json!([{"name":name, "kind":"file"}]));
    assert_eq!(exact["page"]["total"], 1);
    assert_eq!(exact["page"]["filter"], query);
    let first = read("first", "FIELD")
        .send()
        .await?
        .error_for_status()?
        .json::<Value>()
        .await?;
    assert_eq!(first["page"]["total"], DIRECTORY_ENTRIES + 1);
    assert_eq!(
        first["entries"].as_array().unwrap().len(),
        DIRECTORY_ENTRIES
    );
    let last = read(first["page"]["next"].as_str().unwrap(), "FIELD")
        .send()
        .await?
        .error_for_status()?
        .json::<Value>()
        .await?;
    assert_eq!(last["page"]["offset"], DIRECTORY_ENTRIES);
    assert_eq!(
        last["entries"],
        json!([{"name":format!("field-{DIRECTORY_ENTRIES:03} data"), "kind":"file"}])
    );
    let back = read(last["page"]["previous"].as_str().unwrap(), "FIELD")
        .send()
        .await?
        .error_for_status()?
        .json::<Value>()
        .await?;
    assert_eq!(back, first);
    let empty = read("first", "/")
        .send()
        .await?
        .error_for_status()?
        .json::<Value>()
        .await?;
    assert_eq!(empty["entries"], json!([]));
    assert_eq!(empty["page"]["total"], 0);
    let old = fixture
        .post("preview", &dir)
        .header("X-Codex-Folder-Page", "first")
        .send()
        .await?
        .error_for_status()?
        .json::<Value>()
        .await?;
    assert!(old["page"].get("filter").is_none());
    Ok(())
}

#[tokio::test]
async fn directory_type_and_name_filters_apply_before_paging() -> anyhow::Result<()> {
    let fixture = Fixture::new().await?;
    let dir = fixture.home.path().join("entries");
    fs::create_dir(&dir)?;
    let folder = "field folder";
    fs::create_dir(dir.join(folder))?;
    fs::write(dir.join("other"), [])?;
    for n in 0..=DIRECTORY_ENTRIES {
        fs::write(dir.join(format!("field-{n:03}")), [])?;
    }
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(folder, dir.join("field link"))?;
        std::os::unix::fs::symlink("missing", dir.join("field broken"))?;
    }
    let request = |kind: &str| {
        fixture
            .post("preview", &dir)
            .header("X-Codex-Folder-Kind", kind)
            .header("X-Codex-Folder-Filter", URL_SAFE_NO_PAD.encode("FIELD"))
    };
    let read = |kind, cursor: String| {
        let request = request(kind).header("X-Codex-Folder-Page", cursor);
        async move {
            request
                .send()
                .await?
                .error_for_status()?
                .json::<Value>()
                .await
        }
    };
    let first = read("file", "first".into()).await?;
    assert_eq!(first["page"]["kind"], "file");
    assert_eq!(first["page"]["total"], DIRECTORY_ENTRIES + 1);
    assert_eq!(
        first["entries"].as_array().unwrap().len(),
        DIRECTORY_ENTRIES
    );
    assert!(
        first["entries"]
            .as_array()
            .unwrap()
            .iter()
            .all(|row| row["kind"] == "file")
    );
    let last = read("file", first["page"]["next"].as_str().unwrap().into()).await?;
    assert_eq!(last["page"]["offset"], DIRECTORY_ENTRIES);
    assert_eq!(
        last["entries"],
        json!([{"name": format!("field-{DIRECTORY_ENTRIES:03}"), "kind": "file"}])
    );
    assert_eq!(
        read("file", last["page"]["previous"].as_str().unwrap().into()).await?,
        first
    );

    let folders = request("directory")
        .send()
        .await?
        .error_for_status()?
        .json::<Value>()
        .await?;
    assert_eq!(folders["page"]["kind"], "directory");
    assert_eq!(folders["page"]["total"], 1);
    assert_eq!(
        folders["entries"],
        json!([{"name":folder, "kind":"directory"}])
    );
    #[cfg(unix)]
    {
        let links = read("symlink", "first".into()).await?;
        assert_eq!(links["page"]["total"], 2);
        assert_eq!(
            links["entries"],
            json!([
                {"name":"field broken", "kind":"symlink"}, {"name":"field link", "kind":"symlink"}
            ])
        );
    }
    for invalid in [
        request("unknown"),
        request("file").header("X-Codex-Folder-Kind", "directory"),
    ] {
        assert_eq!(invalid.send().await?.status(), StatusCode::BAD_REQUEST);
    }
    Ok(())
}

#[cfg(unix)]
#[tokio::test]
async fn folder_pages_distinguish_native_names_with_the_same_display_text() -> anyhow::Result<()> {
    use std::os::unix::ffi::OsStrExt;

    let fixture = Fixture::new().await?;
    let dir = fixture.home.path().join("names");
    fs::create_dir(&dir)?;
    fs::create_dir(dir.join(OsStr::from_bytes(b"z\xff")))?;
    for i in 0..DIRECTORY_ENTRIES - 2 {
        fs::write(dir.join(format!("a{i}")), [])?;
    }
    fs::write(dir.join("bad�"), "valid")?;
    fs::write(dir.join(OsStr::from_bytes(b"bad\xff")), "other")?;
    let read = |cursor: &str| {
        fixture
            .post("preview", &dir)
            .header("X-Codex-Folder-Page", cursor)
    };
    let first = read("first")
        .send()
        .await?
        .error_for_status()?
        .json::<Value>()
        .await?;
    assert_eq!(
        first["entries"][0],
        json!({"name":"z�","kind":"unavailable"})
    );
    let directories = read("first")
        .header("X-Codex-Folder-Kind", "directory")
        .send()
        .await?
        .error_for_status()?
        .json::<Value>()
        .await?;
    assert_eq!(directories["entries"], json!([first["entries"][0]]));
    assert_eq!(
        first["entries"][DIRECTORY_ENTRIES - 1],
        json!({"name":"bad�","kind":"file"})
    );
    let last = read(first["page"]["next"].as_str().unwrap())
        .send()
        .await?
        .error_for_status()?
        .json::<Value>()
        .await?;
    assert_eq!(
        last["entries"],
        json!([{"name":"bad�","kind":"unavailable"}])
    );
    let back = read(last["page"]["previous"].as_str().unwrap())
        .send()
        .await?
        .error_for_status()?
        .json::<Value>()
        .await?;
    assert_eq!(back, first);

    let small = fixture.home.path().join("legacy");
    fs::create_dir(&small)?;
    fs::write(small.join(OsStr::from_bytes(b"bad\xff")), [])?;
    assert_eq!(fixture.preview(&small).await?["entries"], last["entries"]);
    Ok(())
}

#[tokio::test]
async fn file_requests_require_the_launch_token_and_download_grants_are_one_use()
-> anyhow::Result<()> {
    let f = Fixture::new().await?;
    let path = f.home.path().join("notes file-ñ.txt");
    let original = vec![42u8; CHUNK_BYTES * 6 + 7];
    fs::write(&path, &original)?;
    let base = format!("{}/local-file/preview", f.origin);
    let post = || f.client.post(&base).json(&json!({"path":path}));
    let unauth = post().header(header::ORIGIN, &f.origin).send().await?;
    assert_eq!(unauth.status(), StatusCode::UNAUTHORIZED);
    assert_eq!(unauth.headers()[header::WWW_AUTHENTICATE], "Bearer");
    assert_eq!(
        post().bearer_auth(TOKEN).send().await?.status(),
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        post()
            .bearer_auth(TOKEN)
            .header(header::ORIGIN, "https://other.invalid")
            .send()
            .await?
            .status(),
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        f.post("preview", &path)
            .header(header::AUTHORIZATION, "Bearer duplicate")
            .send()
            .await?
            .status(),
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        f.post("preview", &path)
            .header("Sec-Fetch-Site", "cross-site")
            .send()
            .await?
            .status(),
        StatusCode::FORBIDDEN
    );
    let url = f.prepare(&path).await?;
    assert_eq!(url.strip_prefix("/local-file/download/").unwrap().len(), 43);
    assert!(!url.contains(TOKEN));
    let target = format!("{}{url}", f.origin);
    assert_eq!(
        f.client.get(&target).send().await?.status(),
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        f.get(&url)
            .header(header::ORIGIN, "https://elsewhere.invalid")
            .send()
            .await?
            .status(),
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        f.client
            .head(&target)
            .header(header::ORIGIN, &f.origin)
            .send()
            .await?
            .status(),
        StatusCode::METHOD_NOT_ALLOWED
    );
    let response = f.get(&url).send().await?;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
    assert_eq!(response.content_length(), Some(original.len() as u64));
    assert!(
        response.headers()[header::CONTENT_DISPOSITION]
            .to_str()?
            .contains("filename*=UTF-8''notes%20file-%C3%B1.txt")
    );
    assert_eq!(response.bytes().await?.as_ref(), original);
    assert_eq!(f.get(&url).send().await?.status(), StatusCode::NOT_FOUND);
    let expire = f.prepare(&path).await?;
    f.state
        .downloads
        .pending
        .lock()
        .unwrap()
        .get_mut(expire.rsplit('/').next().unwrap())
        .unwrap()
        .0 = Instant::now() - Duration::from_secs(1);
    assert_eq!(f.get(&expire).send().await?.status(), StatusCode::NOT_FOUND);
    Ok(())
}

#[cfg(unix)]
#[tokio::test]
async fn regular_file_previews_do_not_follow_replaced_files_or_directories() -> anyhow::Result<()> {
    use std::os::unix::fs::symlink;

    let f = Fixture::new().await?;
    let root = f.home.path().canonicalize()?;
    let folder = root.join("worktree");
    let other = root.join("other");
    fs::create_dir(&folder)?;
    fs::create_dir(&other)?;
    let path = folder.join("notes.txt");
    fs::write(&path, "Selected notes")?;
    fs::write(other.join("notes.txt"), "Separate notes")?;
    let preview = |path: &Path| {
        f.post("preview", path)
            .json(&json!({"path":path, "regularFile":true}))
    };
    assert_eq!(
        preview(&path)
            .send()
            .await?
            .error_for_status()?
            .json::<Value>()
            .await?["text"],
        "Selected notes"
    );
    assert_eq!(
        preview(&folder).send().await?.status(),
        StatusCode::UNPROCESSABLE_ENTITY
    );

    fs::remove_file(&path)?;
    symlink(other.join("notes.txt"), &path)?;
    let response = preview(&path).send().await?;
    assert!(response.status().is_client_error());
    assert!(response.json::<Value>().await?.get("text").is_none());
    assert_eq!(f.preview(&path).await?["text"], "Separate notes");

    fs::remove_file(&path)?;
    fs::remove_dir(&folder)?;
    symlink(&other, &folder)?;
    let response = preview(&path).send().await?;
    assert!(response.status().is_client_error());
    assert!(response.json::<Value>().await?.get("text").is_none());
    assert_eq!(f.preview(&path).await?["text"], "Separate notes");
    Ok(())
}

#[cfg(unix)]
#[tokio::test]
async fn tar_uses_selected_handles_and_omits_descendant_symlinks_and_special_files()
-> anyhow::Result<()> {
    use std::os::unix::fs::symlink;
    let f = Fixture::new().await?;
    let root = f.home.path().join("bundle");
    let outside = f.home.path().join("elsewhere");
    fs::create_dir_all(root.join("nested"))?;
    fs::create_dir(&outside)?;
    fs::write(outside.join("outside.txt"), b"external")?;
    fs::write(root.join("nested/inside.txt"), b"inside")?;
    symlink(&outside, root.join("dir-link"))?;
    symlink(outside.join("outside.txt"), root.join("file-link"))?;
    rustix::fs::mkfifoat(
        rustix::fs::CWD,
        root.join("pipe"),
        rustix::fs::Mode::RUSR | rustix::fs::Mode::WUSR,
    )?;
    assert_eq!(
        f.post("preview", &root.join("pipe")).send().await?.status(),
        StatusCode::UNPROCESSABLE_ENTITY
    );
    let v = f.preview(&root.join("file-link")).await?;
    assert_eq!(v["text"], "external");
    let file_ticket = f.prepare(&root.join("nested/inside.txt")).await?;
    fs::rename(root.join("nested/inside.txt"), root.join("original.txt"))?;
    fs::write(root.join("nested/inside.txt"), b"new")?;
    assert_eq!(
        f.get(&file_ticket).send().await?.bytes().await?.as_ref(),
        b"inside"
    );
    let ticket = f.prepare(&root).await?;
    fs::rename(&root, f.home.path().join("renamed"))?;
    symlink(&outside, &root)?;
    let response = f.get(&ticket).send().await?;
    assert_eq!(
        response.headers()[header::CONTENT_TYPE],
        "application/x-tar"
    );
    assert!(
        response.headers()[header::CONTENT_DISPOSITION]
            .to_str()?
            .contains("bundle.tar")
    );
    let bytes = response.bytes().await?;
    let mut archive = tar::Archive::new(&bytes[..]);
    let mut names = Vec::new();
    for entry in archive.entries()? {
        let mut entry = entry?;
        let name = entry.path()?.into_owned();
        if name == Path::new("bundle/original.txt") {
            let mut text = String::new();
            entry.read_to_string(&mut text)?;
            assert_eq!(text, "inside");
        }
        names.push(name);
    }
    names.sort();
    assert_eq!(
        names,
        [
            "bundle",
            "bundle/nested",
            "bundle/nested/inside.txt",
            "bundle/original.txt"
        ]
        .map(PathBuf::from)
    );
    Ok(())
}

#[cfg(target_os = "linux")]
#[tokio::test]
async fn pseudo_files_and_magic_paths_are_unavailable() -> anyhow::Result<()> {
    let f = Fixture::new().await?;
    let alias = f.home.path().join("generated");
    std::os::unix::fs::symlink("/proc", &alias)?;
    for path in [
        PathBuf::from("/proc"),
        alias.join("self/status"),
        PathBuf::from("/dev/null"),
    ] {
        assert_eq!(
            f.post("preview", &path).send().await?.status(),
            StatusCode::UNPROCESSABLE_ENTITY
        );
    }
    Ok(())
}

#[cfg(unix)]
async fn serve_directory_probes(
    listener: &tokio::net::UnixListener,
    expected: Vec<(PathBuf, Value)>,
) -> anyhow::Result<()> {
    use futures::SinkExt;
    use futures::StreamExt;
    use tokio_tungstenite::tungstenite::Message;

    let (socket, _) = listener.accept().await?;
    let mut peer = tokio_tungstenite::accept_async(socket).await?;
    let mut replies = expected.into_iter().peekable();
    while let Some(frame) = peer.next().await {
        let request: Value = serde_json::from_str(frame?.to_text()?)?;
        let mut response = match request["method"].as_str() {
            Some("initialize") => json!({"result":{}}),
            Some("initialized") => continue,
            Some("fs/readDirectory") => {
                let (path, response) = replies.next().expect("unexpected directory probe");
                assert_eq!(request["params"], json!({"path":path}));
                response
            }
            method => panic!("unexpected request {method:?}"),
        };
        response["id"] = request["id"].clone();
        peer.send(Message::text(response.to_string())).await?;
        if replies.peek().is_none() {
            break;
        }
    }
    assert!(replies.next().is_none());
    Ok(())
}

#[cfg(unix)]
#[tokio::test]
async fn working_directory_picker_uses_the_session_hosts_listing() -> anyhow::Result<()> {
    let fixture = Fixture::new().await?;
    let listener = tokio::net::UnixListener::bind(&fixture.state.socket)?;
    let cwd = fixture.home.path().to_owned();
    let expected = cwd.clone();
    let daemon = tokio::spawn(async move {
        let entries = json!([
            {"fileName":"unseen folder","isDirectory":true,"isFile":false},
            {"fileName":"notes.txt","isDirectory":false,"isFile":true},
            {"fileName":".settings","isDirectory":true,"isFile":false}
        ]);
        serve_directory_probes(
            &listener,
            vec![(expected, json!({"result":{"entries":entries}}))],
        )
        .await
    });
    let url = format!("{}/local-file/directories", fixture.origin);
    let request = || {
        fixture
            .client
            .post(&url)
            .header(header::ORIGIN, &fixture.origin)
    };
    assert_eq!(
        request().json(&json!({})).send().await?.status(),
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        request()
            .bearer_auth(TOKEN)
            .json(&json!({"path":"relative"}))
            .send()
            .await?
            .status(),
        StatusCode::BAD_REQUEST
    );
    let listing: Value = request()
        .bearer_auth(TOKEN)
        .json(&json!({}))
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    daemon.await??;
    assert_eq!(
        listing,
        json!({
            "path":cwd, "parent":cwd.parent(), "root":cwd.ancestors().last(),
            "directories":[{"name":".settings","path":cwd.join(".settings")},{"name":"unseen folder","path":cwd.join("unseen folder")}]
        })
    );
    Ok(())
}

#[cfg(unix)]
#[tokio::test]
async fn missing_directories_find_the_first_readable_parent_on_request() -> anyhow::Result<()> {
    let fixture = Fixture::new().await?;
    let listener = tokio::net::UnixListener::bind(&fixture.state.socket)?;
    let parent = fixture.home.path().join("reports");
    let removed = parent.join("old checkout");
    let requested = removed.join("working");
    let unavailable = json!({"error":{"code":-32603,"message":"Directory unavailable"}});
    let unsupported = json!({"error":{"code":-32601,"message":"Unsupported method"}});
    let unexpected = json!({"error":{"code":-32000,"message":"Service unavailable"}});
    let listing =
        json!({"result":{"entries":[{"fileName":"current","isDirectory":true,"isFile":false}]}});
    let probes = vec![
        vec![(requested.clone(), unavailable.clone())],
        vec![(removed.clone(), unavailable), (parent.clone(), listing)],
        vec![(removed.clone(), unsupported)],
        vec![(removed, unexpected)],
    ];
    let daemon = tokio::spawn(async move {
        for expected in probes {
            serve_directory_probes(&listener, expected).await?;
        }
        anyhow::Ok(())
    });
    let url = format!("{}/local-file/directories", fixture.origin);
    let post = |body: Value| {
        fixture
            .client
            .post(&url)
            .header(header::ORIGIN, &fixture.origin)
            .bearer_auth(TOKEN)
            .json(&body)
    };
    let failed = post(json!({"path": requested})).send().await?;
    assert_eq!(failed.status(), StatusCode::BAD_REQUEST);
    assert_eq!(failed.json::<Value>().await?["canBrowseParent"], true);
    let nearest = json!({"path":requested,"nearestParent":true});
    let opened = post(nearest.clone())
        .send()
        .await?
        .error_for_status()?
        .json::<Value>()
        .await?;
    assert_eq!(opened["path"], json!(parent));
    assert_eq!(
        opened["directories"],
        json!([{"name":"current","path":parent.join("current")}])
    );
    for status in [StatusCode::NOT_IMPLEMENTED, StatusCode::BAD_REQUEST] {
        let failed = post(nearest.clone()).send().await?;
        assert_eq!(failed.status(), status);
        assert!(failed.json::<Value>().await?["canBrowseParent"].is_null());
    }
    daemon.await??;
    let root = post(json!({"path":"/","nearestParent":true}))
        .send()
        .await?;
    assert_eq!(root.status(), StatusCode::BAD_REQUEST);
    Ok(())
}
