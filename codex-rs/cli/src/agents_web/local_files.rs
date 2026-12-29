//! Previews and one-use downloads for files explicitly opened in the local browser UI.

use super::WebState;
use super::exact_header;
use super::file_encoding::Encoding;
use super::file_encoding::preview_text;
use super::file_encoding::preview_text_window;
use axum::Json;
use axum::body::Body;
use axum::body::Bytes;
use axum::extract::Path as RoutePath;
use axum::extract::State;
use axum::extract::rejection::JsonRejection;
use axum::response::IntoResponse;
use axum::response::Response;
use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use caseless::Caseless;
use codex_websocket_auth::authorize_upgrade;
use http::HeaderMap;
use http::HeaderValue;
use http::Method;
use http::StatusCode;
use http::header;
use serde::Deserialize;
use serde::Serialize;
use serde_json::Value;
use serde_json::json;
use sha2::Digest;
use sha2::Sha256;
use std::collections::HashMap;
use std::ffi::OsStr;
use std::ffi::OsString;
use std::fmt::Write as _;
use std::fs::File;
use std::fs::Metadata;
use std::io;
use std::io::Read;
use std::io::Seek;
use std::io::SeekFrom;
use std::io::Write;
use std::ops::Range;
use std::path::Path;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::Mutex;
use std::time::Duration;
use std::time::Instant;
use tokio::sync::Semaphore;
use tokio::sync::mpsc;
use unicode_normalization::UnicodeNormalization;

#[path = "local_file_watch.rs"]
pub(super) mod watch;

#[cfg(unix)]
#[path = "local_files_unix.rs"]
mod platform;
#[cfg(windows)]
#[path = "local_files_windows.rs"]
mod platform;
#[cfg(windows)]
pub(super) use platform::pin_directory_ancestors;
#[cfg(windows)]
pub(super) use platform::pin as pin_disk_path;

const MAX_PATH_BYTES: usize = 8192;
const MEDIA_PREVIEW_BYTES: u64 = 4 * 1024 * 1024;
const PREVIEW_BYTES: usize = 128 * 1024;
const MAX_TEXT_PREVIEW_BYTES: usize = 1024 * 1024;
const TEXT_PREVIEW_HEADER: &str = "x-codex-preview-text-bytes";
const TEXT_POSITION_HEADER: &str = "x-codex-preview-text-position";
const TEXT_PAGE_HEADER: &str = "x-codex-preview-text-page";
const PREVIEW_REVISION_HEADER: &str = "x-codex-preview-revision";
const DIRECTORY_ENTRIES: usize = 200;
const ARCHIVE_DEPTH: usize = 128;
const CHUNK_BYTES: usize = 64 * 1024;
const MAX_FILE_WORKERS: usize = 8;
const TICKET_LIFETIME: Duration = Duration::from_secs(60);

pub(super) struct Downloads {
    pending: Mutex<HashMap<String, (Instant, Target)>>,
    pub(super) workers: Arc<Semaphore>,
}

impl Downloads {
    #[cfg(any(unix, test))]
    pub(super) fn busy(&self) -> bool {
        let now = Instant::now();
        self.workers.available_permits() < MAX_FILE_WORKERS
            || self.pending.lock().map_or(true, |tickets| {
                tickets.values().any(|(expires, _)| *expires > now)
            })
    }
}

impl Default for Downloads {
    fn default() -> Self {
        Self {
            pending: Mutex::new(HashMap::new()),
            workers: Arc::new(Semaphore::new(MAX_FILE_WORKERS)),
        }
    }
}

fn expand_home(path: PathBuf, home: impl FnOnce() -> Option<PathBuf>) -> Result<PathBuf, Failure> {
    if let Ok(rest) = path.strip_prefix("~") {
        Ok(home()
            .ok_or(Failure(
                StatusCode::BAD_REQUEST,
                "The local home directory is unavailable.",
            ))?
            .join(rest))
    } else {
        Ok(path)
    }
}

struct Target {
    path: PathBuf,
    name: String,
    file: File,
    metadata: Metadata,
}

impl Target {
    fn open(path: PathBuf) -> Result<Self, Failure> {
        Self::selected(path, false)
    }

    fn selected(path: PathBuf, regular_file: bool) -> Result<Self, Failure> {
        let path = if regular_file {
            path
        } else {
            expand_home(path, std::env::home_dir)?
        };
        if !path.is_absolute()
            || path.as_os_str().len() > MAX_PATH_BYTES
            || path.to_string_lossy().contains('\0')
        {
            return Err(Failure(
                StatusCode::BAD_REQUEST,
                "Choose an absolute path on this host.",
            ));
        }
        let file = platform::open(&path, regular_file)?;
        let metadata = file.metadata()?;
        if !metadata.is_file() && (regular_file || !metadata.is_dir()) {
            return Err(unsupported().into());
        }
        let name = path
            .file_name()
            .and_then(|x| x.to_str())
            .filter(|x| !x.is_empty())
            .unwrap_or("root")
            .to_owned();
        Ok(Self {
            path,
            name,
            file,
            metadata,
        })
    }

    fn filename(&self) -> String {
        let mut name = self.name.clone();
        if self.metadata.is_dir() {
            name.push_str(".tar");
        }
        name
    }

    fn preview(
        self,
        encoding: Option<Encoding>,
        accepts_wav: bool,
        headers: &HeaderMap,
    ) -> Result<Response, Failure> {
        let Self {
            path,
            name,
            mut file,
            metadata,
        } = self;
        let known = headers.get(PREVIEW_REVISION_HEADER);
        let position = text_preview_position(headers)?;
        let page = text_page(headers, position)?;
        if metadata.is_dir() {
            let mut listing = DirectoryListing::new(headers)?;
            platform::listing(&file, &path, &mut listing)?;
            let mut data = json!({"path":path,"name":name,"kind":"directory","size":null,
                "truncated":listing.total > listing.entries.len(),"entries":listing.entries});
            if listing.paged {
                data["page"] = listing.page();
            }
            return preview_response(data, known, None, |_| {});
        }
        let requested_bytes = text_preview_budget(headers)?;
        let limit = requested_bytes.unwrap_or(PREVIEW_BYTES);
        let at_end = position == Some("end");
        let cursor = matches!(page, Some(TextPage::After(_) | TextPage::Before(_)));
        let snapshot = at_end || cursor;
        let size = if snapshot {
            file.metadata()?.len()
        } else {
            metadata.len()
        };
        let budget = limit as u64;
        let range = match page {
            Some(TextPage::After(offset)) => {
                Some(offset.min(size)..offset.saturating_add(budget).min(size))
            }
            Some(TextPage::Before(offset)) => {
                let end = offset.min(size);
                Some(end.saturating_sub(budget)..end)
            }
            _ if at_end && size > budget => Some(size - budget..size),
            _ => None,
        };
        let prefix_limit = if range.is_some() {
            PREVIEW_BYTES
        } else {
            limit
        };
        let mut bytes = preview_prefix(&mut file, prefix_limit)?;
        let size_matches = bytes.len() as u64 == size.min((prefix_limit + 2) as u64);
        if snapshot && !size_matches {
            return Err(file_changed());
        }
        // A changing file can still supply a prefix even when its cursors would be stale.
        let reported_size = if page.is_some() && !size_matches {
            (bytes.len() < prefix_limit + 2).then_some(bytes.len() as u64)
        } else {
            Some(size)
        };
        let size = reported_size.unwrap_or(size);
        let image = image::guess_format(&bytes).ok().filter(|format| {
            matches!(
                format,
                image::ImageFormat::Png
                    | image::ImageFormat::Jpeg
                    | image::ImageFormat::Gif
                    | image::ImageFormat::WebP
            )
        });
        let wave = accepts_wav && bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WAVE");
        if size <= MEDIA_PREVIEW_BYTES && (wave || image.is_some()) {
            let media_limit = if snapshot {
                size
            } else {
                MEDIA_PREVIEW_BYTES + 1
            };
            Read::by_ref(&mut file)
                .take(media_limit - bytes.len() as u64)
                .read_to_end(&mut bytes)?;
            if snapshot && bytes.len() as u64 != size {
                return Err(file_changed());
            }
            let media = if wave
                && codex_utils_audio::wav_duration_seconds(&bytes).is_some_and(|secs| secs > 0.0)
            {
                Some(("audio", "audio/wav"))
            } else {
                // Bound decoded dimensions as well as encoded data for very large compressed rasters.
                image
                    .filter(|format| {
                        image::ImageReader::with_format(io::Cursor::new(&bytes), *format)
                            .into_dimensions()
                            .is_ok_and(|(w, h)| {
                                w > 0 && h > 0 && u64::from(w) * u64::from(h) <= 32 * 1024 * 1024
                            })
                    })
                    .map(|format| ("image", format.to_mime_type()))
            };
            if bytes.len() as u64 == size
                && let Some((kind, mime)) = media
            {
                let prefix = format!("data:{mime};base64,");
                return preview_response(
                    json!({"path":path,"name":name,"kind":kind,"size":size,"truncated":false,"dataUrl":prefix}),
                    known,
                    Some(&bytes),
                    |preview| {
                        let mut url = prefix;
                        base64::engine::general_purpose::STANDARD.encode_string(&bytes, &mut url);
                        preview["dataUrl"] = url.into();
                    },
                );
            }
        }
        let buffer;
        let decoded = match (
            preview_text(&bytes, prefix_limit, reported_size, encoding),
            range,
        ) {
            (Some((_, encoding)), Some(range)) => {
                let (base, data) = read_text_window(&mut file, size, &range)?;
                buffer = data;
                preview_text_window(&buffer, base, range, Some(size), encoding)
                    .map(|text| (text, encoding))
            }
            (prefix, _) => prefix,
        };
        let mut result =
            json!({"path":path,"name":name,"kind":"binary","size":reported_size,"truncated":false});
        if let Some((window, encoding)) = decoded {
            result["kind"] = json!("text");
            if let Some(requested) = requested_bytes {
                result["textPreviewBytes"] = json!(requested);
                result["maxTextPreviewBytes"] = json!(MAX_TEXT_PREVIEW_BYTES);
            }
            if page.is_some() && size_matches {
                let Range { start, end } = window.range;
                result["textPage"] = json!({
                    "start": start.to_string(), "end": end.to_string(), "total": size.to_string(),
                    "previous": (start > 0).then(|| format!("before:{start}")),
                    "next": (end < size).then(|| format!("after:{end}")),
                });
            }
            if cursor {
                result["textPreviewPosition"] = json!("window");
                result["startsMidLine"] = json!(window.starts_mid_line);
                result["endsMidLine"] = json!(window.ends_mid_line);
            } else if let Some(position) = position.or(page.map(|_| "start")) {
                result["textPreviewPosition"] = json!(position);
                if at_end {
                    result["startsMidLine"] = json!(window.starts_mid_line);
                }
            }
            result["truncated"] = json!(if snapshot {
                window.range.start != 0 || window.range.end < size
            } else {
                bytes.len() > limit
            });
            result["text"] = Value::Null;
            if encoding != Encoding::Utf8 {
                result["encoding"] = json!(encoding);
            } else if bytes.starts_with("\u{feff}".as_bytes()) {
                result["utf8Bom"] = json!(true);
            }
            let text = window.text;
            return preview_response(result, known, Some(text.as_bytes()), |preview| {
                preview["text"] = json!(text);
            });
        }
        preview_response(result, known, None, |_| {})
    }
}

#[derive(Clone, Copy)]
enum TextPage {
    Current,
    After(u64),
    Before(u64),
}

fn text_page(headers: &HeaderMap, position: Option<&str>) -> Result<Option<TextPage>, Failure> {
    let mut values = headers.get_all(TEXT_PAGE_HEADER).iter();
    let Some(value) = values.next() else {
        return Ok(None);
    };
    let invalid = || Failure(StatusCode::BAD_REQUEST, "Invalid text preview page.");
    if values.next().is_some() {
        return Err(invalid());
    }
    let value = value.to_str().map_err(|_| invalid())?;
    if value == "current" {
        return Ok(Some(TextPage::Current));
    }
    let (direction, raw) = value.split_once(':').ok_or_else(invalid)?;
    if position == Some("end")
        || (raw.len() > 1 && raw.starts_with('0'))
        || !raw.bytes().all(|b| b.is_ascii_digit())
    {
        return Err(invalid());
    }
    let offset = raw.parse::<u64>().map_err(|_| invalid())?;
    match direction {
        "after" => Ok(Some(TextPage::After(offset))),
        "before" => Ok(Some(TextPage::Before(offset))),
        _ => Err(invalid()),
    }
}

fn text_preview_position(headers: &HeaderMap) -> Result<Option<&'static str>, Failure> {
    let mut values = headers.get_all(TEXT_POSITION_HEADER).iter();
    match (values.next().map(HeaderValue::as_bytes), values.next()) {
        (None, None) => Ok(None),
        (Some(b"start"), None) => Ok(Some("start")),
        (Some(b"end"), None) => Ok(Some("end")),
        _ => Err(Failure(
            StatusCode::BAD_REQUEST,
            "Invalid text preview position.",
        )),
    }
}

fn file_changed() -> Failure {
    Failure(
        StatusCode::SERVICE_UNAVAILABLE,
        "The file changed while reading the preview. Try again.",
    )
}

fn read_text_window(
    file: &mut File,
    size: u64,
    range: &Range<u64>,
) -> Result<(u64, Vec<u8>), Failure> {
    // Keep boundary scalars and align the buffer for UTF-16 code units.
    let base = range.start.saturating_sub(4) & !1;
    let end = range.end.saturating_add(4).min(size);
    file.seek(SeekFrom::Start(base))?;
    let mut bytes = vec![0; (end - base) as usize];
    file.read_exact(&mut bytes).map_err(|error| {
        if error.kind() == io::ErrorKind::UnexpectedEof {
            file_changed()
        } else {
            Failure::from(error)
        }
    })?;
    Ok((base, bytes))
}

fn text_preview_budget(headers: &HeaderMap) -> Result<Option<usize>, Failure> {
    let mut values = headers.get_all(TEXT_PREVIEW_HEADER).iter();
    let Some(value) = values.next() else {
        return Ok(None);
    };
    let budget = value
        .to_str()
        .ok()
        .filter(|raw| raw.bytes().all(|byte| byte.is_ascii_digit()))
        .and_then(|raw| raw.parse::<usize>().ok())
        .filter(|size| {
            (PREVIEW_BYTES..=MAX_TEXT_PREVIEW_BYTES).contains(size) && values.next().is_none()
        });
    budget.map(Some).ok_or(Failure(
        StatusCode::BAD_REQUEST,
        "Invalid text preview byte limit.",
    ))
}

fn preview_prefix(file: &mut File, limit: usize) -> io::Result<Vec<u8>> {
    let mut bytes = Vec::new();
    file.take((limit + 2) as u64).read_to_end(&mut bytes)?;
    Ok(bytes)
}

#[cfg(unix)]
pub(super) async fn can_preview_text(path: PathBuf, encoding: Encoding) -> bool {
    tokio::task::spawn_blocking(move || {
        let mut target = Target::selected(path, true).ok()?;
        let bytes = preview_prefix(&mut target.file, PREVIEW_BYTES).ok()?;
        let hint = (encoding != Encoding::Utf8).then_some(encoding);
        preview_text(&bytes, PREVIEW_BYTES, Some(target.metadata.len()), hint).map(|_| ())
    })
    .await
    .is_ok_and(|result| result.is_some())
}

#[derive(Serialize)]
struct Entry {
    #[serde(serialize_with = "display_name")]
    name: OsString,
    kind: &'static str,
    #[serde(skip)]
    directory: bool,
}

fn display_name<S: serde::Serializer>(name: &OsStr, serializer: S) -> Result<S::Ok, S::Error> {
    serializer.serialize_str(&name.to_string_lossy())
}

impl Entry {
    fn key(&self) -> (bool, &[u8]) {
        (!self.directory, self.name.as_encoded_bytes())
    }

    fn cursor(&self, direction: char) -> String {
        let group = if self.directory { 'd' } else { 'f' };
        format!(
            "{direction}{group}{}",
            URL_SAFE_NO_PAD.encode(self.name.as_encoded_bytes())
        )
    }
}

#[derive(Default)]
struct DirectoryListing {
    entries: Vec<Entry>,
    total: usize,
    start: usize,
    paged: bool,
    backwards: bool,
    boundary: Option<(bool, Vec<u8>)>,
    kind: Option<&'static str>,
    filter: Option<String>,
    folded_filter: String,
}

fn fold_name(value: &str) -> String {
    value.nfd().default_case_fold().nfd().collect()
}

fn matches_name(name: &OsStr, folded_filter: &str) -> bool {
    if folded_filter.is_empty() {
        return true;
    }
    let bytes = name.as_encoded_bytes();
    if bytes.is_ascii() {
        let query = folded_filter.as_bytes();
        return bytes
            .windows(query.len())
            .any(|part| part.eq_ignore_ascii_case(query));
    }
    fold_name(&name.to_string_lossy()).contains(folded_filter)
}

impl DirectoryListing {
    fn new(headers: &HeaderMap) -> Result<Self, Failure> {
        let page = headers.get("x-codex-folder-page");
        let mut kinds = headers.get_all("x-codex-folder-kind").iter();
        let kind = match (kinds.next().map(HeaderValue::as_bytes), kinds.next()) {
            (None, None) => None,
            (Some(b"file"), None) => Some("file"),
            (Some(b"directory"), None) => Some("directory"),
            (Some(b"symlink"), None) => Some("symlink"),
            _ => {
                return Err(Failure(
                    StatusCode::BAD_REQUEST,
                    "Invalid folder entry type.",
                ));
            }
        };
        let mut listing = Self {
            paged: page.is_some() || kind.is_some(),
            kind,
            ..Self::default()
        };
        if !listing.paged {
            return Ok(listing);
        }
        if let Some(encoded) = headers.get("x-codex-folder-filter") {
            let invalid = || Failure(StatusCode::BAD_REQUEST, "Invalid folder name filter.");
            if encoded.len() > MAX_PATH_BYTES {
                return Err(invalid());
            }
            let bytes = URL_SAFE_NO_PAD
                .decode(encoded.as_bytes())
                .map_err(|_| invalid())?;
            let query = String::from_utf8(bytes).map_err(|_| invalid())?;
            listing.folded_filter = fold_name(&query);
            listing.filter = Some(query);
        }
        let page = page.map_or(b"first".as_slice(), HeaderValue::as_bytes);
        if page == b"first" {
            return Ok(listing);
        }
        let invalid = || Failure(StatusCode::BAD_REQUEST, "Invalid folder page.");
        let [direction @ (b'p' | b'n'), group @ (b'd' | b'f'), name @ ..] = page else {
            return Err(invalid());
        };
        if name.is_empty() || name.len() > MAX_PATH_BYTES {
            return Err(invalid());
        }
        let name = URL_SAFE_NO_PAD.decode(name).map_err(|_| invalid())?;
        listing.backwards = *direction == b'p';
        listing.boundary = Some((*group == b'f', name));
        Ok(listing)
    }

    fn full_legacy_page(&mut self) -> bool {
        if !self.paged && self.entries.len() == DIRECTORY_ENTRIES {
            self.total += 1;
            return true;
        }
        false
    }

    fn push(&mut self, name: &OsStr, kind: &'static str) {
        if self.kind.is_some_and(|selected| selected != kind)
            || !matches_name(name, &self.folded_filter)
        {
            return;
        }
        self.total += 1;
        let key = (kind != "directory", name.as_encoded_bytes());
        if let Some((group, name)) = &self.boundary {
            let boundary = (*group, name.as_slice());
            if self.backwards && key >= boundary {
                return;
            }
            if !self.backwards && key <= boundary {
                self.start += 1;
                return;
            }
        }
        // Keep the nearest page of entries on the requested side of the cursor.
        if self.entries.len() == DIRECTORY_ENTRIES {
            if self.backwards {
                self.start += 1;
                if key <= self.entries[0].key() {
                    return;
                }
                self.entries.remove(0);
            } else {
                if key > self.entries[DIRECTORY_ENTRIES - 1].key() {
                    return;
                }
                self.entries.pop();
            }
        }
        let index = self.entries.partition_point(|row| row.key() < key);
        self.entries.insert(
            index,
            Entry {
                name: name.to_owned(),
                kind: if name.to_str().is_some() {
                    kind
                } else {
                    "unavailable"
                },
                directory: kind == "directory",
            },
        );
    }

    fn page(&self) -> Value {
        let previous = self
            .entries
            .first()
            .filter(|_| self.start > 0)
            .map(|row| row.cursor('p'));
        let next = self
            .entries
            .last()
            .filter(|_| self.start + self.entries.len() < self.total)
            .map(|row| row.cursor('n'));
        let mut page = json!({
            "offset": self.start,
            "total": self.total,
            "previous": previous,
            "next": next,
            "kind": self.kind.unwrap_or_default(),
        });
        if let Some(filter) = &self.filter {
            page["filter"] = json!(filter);
        }
        page
    }
}

fn unsupported() -> io::Error {
    io::Error::new(
        io::ErrorKind::Unsupported,
        "Choose a regular file or directory on this host.",
    )
}

#[derive(Debug)]
pub(super) struct Failure(StatusCode, &'static str);

impl From<io::Error> for Failure {
    fn from(e: io::Error) -> Self {
        match e.kind() {
            io::ErrorKind::NotFound | io::ErrorKind::NotADirectory => {
                Self(StatusCode::NOT_FOUND, "This path could not be found.")
            }
            io::ErrorKind::PermissionDenied => {
                Self(StatusCode::FORBIDDEN, "This path is not readable.")
            }
            io::ErrorKind::WouldBlock => Self(
                StatusCode::SERVICE_UNAVAILABLE,
                "The host could not read this path yet. Try again.",
            ),
            io::ErrorKind::Unsupported
            | io::ErrorKind::InvalidInput
            | io::ErrorKind::InvalidData => Self(
                StatusCode::UNPROCESSABLE_ENTITY,
                "Choose a regular file or directory on this host.",
            ),
            _ => Self(
                StatusCode::INTERNAL_SERVER_ERROR,
                "The host could not read this path.",
            ),
        }
    }
}

impl IntoResponse for Failure {
    fn into_response(self) -> Response {
        let mut response = (self.0, Json(json!({"error":self.1}))).into_response();
        if self.0 == StatusCode::UNAUTHORIZED {
            response
                .headers_mut()
                .insert(header::WWW_AUTHENTICATE, HeaderValue::from_static("Bearer"));
        }
        response
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(super) struct Selected {
    path: PathBuf,
    #[serde(default)]
    regular_file: bool,
    encoding: Option<Encoding>,
}

fn forbid() -> Failure {
    Failure(
        StatusCode::FORBIDDEN,
        "Open this download from the same browser site.",
    )
}
fn busy() -> Failure {
    Failure(
        StatusCode::TOO_MANY_REQUESTS,
        "Too many file operations are in progress. Try again shortly.",
    )
}
fn internal() -> Failure {
    Failure(
        StatusCode::INTERNAL_SERVER_ERROR,
        "The host could not complete this file operation.",
    )
}

fn same_origin_site(headers: &HeaderMap) -> bool {
    !headers.contains_key("sec-fetch-site")
        || exact_header(
            headers,
            http::HeaderName::from_static("sec-fetch-site"),
            "same-origin",
        )
}

pub(super) fn authorize(state: &WebState, headers: &HeaderMap) -> Result<(), Failure> {
    if !exact_header(headers, header::ORIGIN, &state.origin) || !same_origin_site(headers) {
        return Err(forbid());
    }
    if headers.get_all(header::AUTHORIZATION).iter().count() != 1
        || authorize_upgrade(headers, &state.auth).is_err()
    {
        return Err(Failure(
            StatusCode::UNAUTHORIZED,
            "The browser session token is required.",
        ));
    }
    Ok(())
}

async fn selected(
    state: &WebState,
    headers: &HeaderMap,
    body: Result<Json<Selected>, JsonRejection>,
) -> Result<(tokio::sync::OwnedSemaphorePermit, Target, Option<Encoding>), Failure> {
    authorize(state, headers)?;
    let Json(Selected {
        path,
        regular_file,
        encoding,
    }) = body.map_err(|_| {
        Failure(
            StatusCode::BAD_REQUEST,
            "Send a JSON object with a local path.",
        )
    })?;
    let permit = Arc::clone(&state.downloads.workers)
        .try_acquire_owned()
        .map_err(|_| busy())?;
    let target = tokio::task::spawn_blocking(move || Target::selected(path, regular_file))
        .await
        .map_err(|_| internal())??;
    Ok((permit, target, encoding))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct DirectoryLocation {
    path: Option<PathBuf>,
    #[serde(default, rename = "nearestParent")]
    nearest_parent: bool,
}

pub(super) async fn directories(
    State(state): State<Arc<WebState>>,
    headers: HeaderMap,
    body: Result<Json<DirectoryLocation>, JsonRejection>,
) -> Result<Response, Failure> {
    authorize(&state, &headers)?;
    let Json(location) =
        body.map_err(|_| Failure(StatusCode::BAD_REQUEST, "Invalid directory request."))?;
    let path = location.path.unwrap_or_else(|| PathBuf::from(&state.cwd));
    if !path.is_absolute()
        || path.as_os_str().len() > MAX_PATH_BYTES
        || path.to_string_lossy().contains('\0')
    {
        return Err(Failure(
            StatusCode::BAD_REQUEST,
            "Choose an absolute directory path.",
        ));
    }
    let path =
        codex_utils_absolute_path::AbsolutePathBuf::from_absolute_path(path)?.into_path_buf();
    if location.nearest_parent && path.parent().is_none() {
        return Err(Failure(
            StatusCode::BAD_REQUEST,
            "This directory has no parent.",
        ));
    }
    let _permit = state.downloads.workers.try_acquire().map_err(|_| busy())?;
    // Read through the same app server that receives the working directory in thread/start.
    let request = async {
        let mut peer = super::DaemonRpc::new(&state.socket, "codex_web_directories")
            .await
            .map_err(|_| {
                Failure(
                    StatusCode::SERVICE_UNAVAILABLE,
                    "The session host is unavailable.",
                )
            })?;
        for candidate in path.ancestors().skip(usize::from(location.nearest_parent)) {
            match peer
                .call("fs/readDirectory", json!({"path": candidate}))
                .await
            {
                Ok(result) => {
                    let listing: codex_app_server_protocol::FsReadDirectoryResponse =
                        serde_json::from_value(result).map_err(|_| internal())?;
                    return Ok(Some((candidate, listing)));
                }
                Err(error) => match error.downcast_ref::<super::DaemonError>().map(|e| e.code) {
                    Some(-32601) => {
                        return Err(Failure(
                            StatusCode::NOT_IMPLEMENTED,
                            "This session host does not support directory browsing.",
                        ));
                    }
                    Some(-32602 | -32603) if location.nearest_parent => continue,
                    Some(-32602 | -32603) => break,
                    _ => {
                        return Err(Failure(
                            StatusCode::BAD_REQUEST,
                            "This directory could not be opened on the session host.",
                        ));
                    }
                },
            }
        }
        Ok::<_, Failure>(None)
    };
    let result = tokio::time::timeout(Duration::from_secs(20), request)
        .await
        .map_err(|_| {
            Failure(
                StatusCode::GATEWAY_TIMEOUT,
                "The directory request timed out.",
            )
        })??;
    let Some((path, listing)) = result else {
        let message = if location.nearest_parent {
            "No parent directory could be opened on the session host."
        } else {
            "This directory could not be opened on the session host."
        };
        return Ok((
            StatusCode::BAD_REQUEST,
            Json(json!({
                "error": message,
                "canBrowseParent": !location.nearest_parent && path.parent().is_some(),
            })),
        )
            .into_response());
    };
    let mut names: Vec<_> = listing
        .entries
        .into_iter()
        .filter(|entry| {
            entry.is_directory
                && Path::new(&entry.file_name).file_name() == Some(entry.file_name.as_ref())
        })
        .map(|entry| entry.file_name)
        .collect();
    names.sort_unstable();
    let folders: Vec<_> = names
        .into_iter()
        .map(|name| json!({"path": path.join(&name), "name": name}))
        .collect();
    Ok(Json(json!({
        "path": path,
        "parent": path.parent(),
        "root": path.ancestors().last(),
        "directories": folders,
    }))
    .into_response())
}

pub(super) async fn preview(
    State(state): State<Arc<WebState>>,
    headers: HeaderMap,
    body: Result<Json<Selected>, JsonRejection>,
) -> Result<Response, Failure> {
    let (permit, target, encoding) = selected(&state, &headers, body).await?;
    tokio::task::spawn_blocking(move || {
        let _permit = permit;
        let accepts_wav = headers
            .get("x-codex-preview-audio")
            .is_some_and(|value| value == "wav");
        target.preview(encoding, accepts_wav, &headers)
    })
    .await
    .map_err(|_| internal())?
}

fn preview_response(
    mut preview: Value,
    known: Option<&HeaderValue>,
    content: Option<&[u8]>,
    finish: impl FnOnce(&mut Value),
) -> Result<Response, Failure> {
    let Some(known) = known else {
        finish(&mut preview);
        return Ok(Json(preview).into_response());
    };
    // JSON contains no literal NUL, so the fields and unexpanded payload have an unambiguous boundary.
    let fields = serde_json::to_vec(&preview).map_err(|_| internal())?;
    let mut hash = Sha256::new();
    hash.update(&fields);
    if let Some(bytes) = content {
        hash.update([0]);
        hash.update(bytes);
    }
    let revision = URL_SAFE_NO_PAD.encode(hash.finalize());
    let response = if known.as_bytes() == revision.as_bytes() {
        StatusCode::NO_CONTENT.into_response()
    } else if content.is_none() {
        ([(header::CONTENT_TYPE, "application/json")], fields).into_response()
    } else {
        finish(&mut preview);
        Json(preview).into_response()
    };
    Ok(([(PREVIEW_REVISION_HEADER, revision)], response).into_response())
}

pub(super) async fn prepare(
    State(state): State<Arc<WebState>>,
    headers: HeaderMap,
    body: Result<Json<Selected>, JsonRejection>,
) -> Result<Response, Failure> {
    let (_permit, target, _) = selected(&state, &headers, body).await?;
    let filename = target.filename();
    let ticket = URL_SAFE_NO_PAD.encode(rand::random::<[u8; 32]>());
    let now = Instant::now();
    let mut pending = state.downloads.pending.lock().map_err(|_| internal())?;
    pending.retain(|_, (until, _)| *until > now);
    if pending.len() >= 64 {
        return Err(busy());
    }
    pending.insert(ticket.clone(), (now + TICKET_LIFETIME, target));
    Ok(
        Json(json!({"url":format!("/local-file/download/{ticket}"),"filename":filename}))
            .into_response(),
    )
}

pub(super) async fn download(
    State(state): State<Arc<WebState>>,
    method: Method,
    headers: HeaderMap,
    RoutePath(ticket): RoutePath<String>,
) -> Result<Response, Failure> {
    if method != Method::GET {
        return Err(Failure(
            StatusCode::METHOD_NOT_ALLOWED,
            "Use a GET request to download this file.",
        ));
    }
    let origin = headers.contains_key(header::ORIGIN);
    if !same_origin_site(&headers)
        || (origin && !exact_header(&headers, header::ORIGIN, &state.origin))
        || (!origin && !headers.contains_key("sec-fetch-site"))
    {
        return Err(forbid());
    }
    let permit = Arc::clone(&state.downloads.workers)
        .try_acquire_owned()
        .map_err(|_| busy())?;
    let (_, target) = state
        .downloads
        .pending
        .lock()
        .map_err(|_| internal())?
        .remove(&ticket)
        .filter(|(until, _)| *until > Instant::now())
        .ok_or(Failure(
            StatusCode::NOT_FOUND,
            "This download expired or was already used. Start a new download.",
        ))?;
    let mut response = Response::new(Body::empty());
    let h = response.headers_mut();
    h.insert(
        header::CONTENT_DISPOSITION,
        disposition(&target.filename())?,
    );
    let size = target.metadata.len();
    let dir = target.metadata.is_dir();
    if !dir {
        h.insert(header::CONTENT_LENGTH, HeaderValue::from(size));
    }
    h.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static(if dir {
            "application/x-tar"
        } else {
            "application/octet-stream"
        }),
    );
    let (tx, rx) = mpsc::channel::<io::Result<Bytes>>(2);
    tokio::task::spawn_blocking(move || {
        let _permit = permit;
        let mut sink = StreamWriter(&tx);
        let result = if dir {
            platform::archive(&mut sink, target)
        } else {
            io::copy(&mut target.file.take(size), &mut sink).and_then(|copied| {
                if copied == size {
                    Ok(())
                } else {
                    Err(io::Error::from(io::ErrorKind::UnexpectedEof))
                }
            })
        };
        if let Err(error) = result {
            let _ = tx.blocking_send(Err(error));
        }
    });
    *response.body_mut() = Body::from_stream(futures::stream::unfold(rx, |mut rx| async move {
        rx.recv().await.map(|v| (v, rx))
    }));
    Ok(response)
}

struct StreamWriter<'a>(&'a mpsc::Sender<io::Result<Bytes>>);
impl Write for StreamWriter<'_> {
    fn write(&mut self, data: &[u8]) -> io::Result<usize> {
        let count = data.len().min(CHUNK_BYTES);
        self.0
            .blocking_send(Ok(Bytes::copy_from_slice(&data[..count])))
            .map_err(|_| io::Error::from(io::ErrorKind::BrokenPipe))?;
        Ok(count)
    }
    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

fn disposition(filename: &str) -> Result<HeaderValue, Failure> {
    let safe: String = filename
        .chars()
        .map(|x| {
            if x.is_control() || matches!(x, '/' | '\\') {
                '_'
            } else {
                x
            }
        })
        .collect();
    let ascii: String = safe
        .chars()
        .map(|x| {
            if x.is_ascii_alphanumeric() || matches!(x, '.' | '_' | '-' | ' ') {
                x
            } else {
                '_'
            }
        })
        .collect();
    let mut encoded = String::new();
    for &b in safe.as_bytes() {
        if b.is_ascii_alphanumeric() || b"!#$&+-.^_`|~".contains(&b) {
            encoded.push(char::from(b));
        } else {
            write!(&mut encoded, "%{b:02X}").map_err(|_| internal())?;
        }
    }
    HeaderValue::from_str(&format!(
        "attachment; filename=\"{ascii}\"; filename*=UTF-8''{encoded}"
    ))
    .map_err(|_| internal())
}

fn member_name(name: &std::ffi::OsStr) -> io::Result<()> {
    use std::path::Component;
    let path = Path::new(name);
    let mut parts = path.components();
    if !matches!(parts.next(), Some(Component::Normal(_)))
        || parts.next().is_some()
        || name.as_encoded_bytes().contains(&b'\\')
        || name.as_encoded_bytes().get(1) == Some(&b':')
    {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "Unsupported archive member name.",
        ));
    }
    Ok(())
}

fn append<W: Write>(
    archive: &mut tar::Builder<W>,
    path: &Path,
    file: &File,
    meta: &Metadata,
) -> io::Result<()> {
    let mut header = tar::Header::new_gnu();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        header.set_mode(meta.permissions().mode() & 0o777);
    }
    #[cfg(not(unix))]
    header.set_mode(if meta.is_dir() { 0o755 } else { 0o644 });
    let modified = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_secs())
        .unwrap_or_default();
    header.set_mtime(modified);
    if meta.is_dir() {
        header.set_size(0);
        header.set_entry_type(tar::EntryType::Directory);
        archive.append_data(&mut header, path, io::empty())
    } else {
        header.set_size(meta.len());
        header.set_entry_type(tar::EntryType::Regular);
        let mut contents = file.take(meta.len());
        archive.append_data(&mut header, path, &mut contents)?;
        if contents.limit() != 0 {
            return Err(io::ErrorKind::UnexpectedEof.into());
        }
        Ok(())
    }
}

#[cfg(test)]
#[path = "local_files_tests.rs"]
mod tests;
