//! Apply Git's built-in check-in conversions to bounded working file contents.

use super::Encoding;
use super::Entry;
use super::FILE_BYTES;
use super::Git;
use super::IgnoreConfig;
use super::Objects;
use super::contents;
use super::from_entry;
use anyhow::Context;
use anyhow::Result;
use anyhow::ensure;
use gix_filter::eol::AttributesDigest;
use std::collections::HashMap;
use std::path::Path;

const ATTRIBUTES: [&str; 6] = [
    "text",
    "crlf",
    "eol",
    "ident",
    "working-tree-encoding",
    "filter",
];

pub(super) struct Settings {
    attrs: HashMap<String, [String; 6]>,
    auto_crlf: bool,
}

fn meaningful_encoding(value: &str) -> bool {
    !matches!(value, "unset" | "unspecified" | "")
        && !value.eq_ignore_ascii_case("utf-8")
        && !value.eq_ignore_ascii_case("utf8")
}

impl Settings {
    pub(super) fn preview_encoding(&self, name: &str) -> Option<Encoding> {
        let Some(attrs) = self.attrs.get(name) else {
            return Some(Encoding::Utf8);
        };
        if !meaningful_encoding(&attrs[4]) {
            Some(Encoding::Utf8)
        } else if self.has_filter(name) {
            None
        } else {
            Encoding::from_git(&attrs[4])
        }
    }

    pub(super) fn has_ident(&self, name: &str) -> bool {
        self.attrs
            .get(name)
            .is_some_and(|values| values[3] == "set")
    }

    pub(super) fn has_filter(&self, name: &str) -> bool {
        self.attrs.get(name).is_some_and(|values| {
            !matches!(values[5].as_str(), "unspecified" | "unset" | "set" | "")
        })
    }

    pub(super) fn changes_bytes(&self, name: &str) -> bool {
        let Some(values) = self.attrs.get(name) else {
            return self.auto_crlf;
        };
        let [text, crlf, eol, ident, encoding, _] = values.each_ref().map(String::as_str);
        if self.has_filter(name) || meaningful_encoding(encoding) || ident == "set" {
            return true;
        }
        self.eol(text, crlf, eol) != AttributesDigest::Binary
    }

    fn eol(&self, text: &str, crlf: &str, eol: &str) -> AttributesDigest {
        match [text, crlf]
            .into_iter()
            .find(|v| matches!(*v, "set" | "unset" | "input" | "auto"))
        {
            Some("unset") => AttributesDigest::Binary,
            Some("auto") => AttributesDigest::TextAuto,
            Some(_) => AttributesDigest::Text,
            None if matches!(eol, "lf" | "crlf") => AttributesDigest::Text,
            None if self.auto_crlf => AttributesDigest::TextAuto,
            None => AttributesDigest::Binary,
        }
    }

    pub(super) async fn read(
        git: &Git,
        config: &IgnoreConfig,
        root: &Path,
        paths: &[&str],
    ) -> Result<Self> {
        let mut attrs = HashMap::new();
        if paths.is_empty() {
            return Ok(Self {
                attrs,
                auto_crlf: false,
            });
        }
        let source = config
            .snapshot(git, root, "core.attributesFile", "git/attributes")
            .await?;
        let mut retained = 0usize;
        // Discard unrelated attributes before reading the next batch.
        for batch in paths.chunks(1024) {
            let mut names = Vec::new();
            for name in batch {
                names.extend_from_slice(name.as_bytes());
                names.push(0);
            }
            let raw = git
                .attributes(root, &names, source.as_ref().map(|file| file.path()))
                .await?;
            if raw.is_empty() {
                continue;
            }
            let records = raw.strip_suffix(&[0]).context("Invalid Git attributes.")?;
            let mut fields = records.split(|&byte| byte == 0);
            while let Some(name) = fields.next() {
                let key = fields.next().context("Missing Git attribute name.")?;
                let value = fields.next().context("Missing Git attribute value.")?;
                if let Some(column) = ATTRIBUTES.iter().position(|s| s.as_bytes() == key) {
                    retained += name.len() + key.len() + value.len() + 3;
                    ensure!(
                        retained <= super::METADATA_BYTES,
                        "Git attributes exceed the review limit."
                    );
                    let values = attrs
                        .entry(std::str::from_utf8(name)?.to_owned())
                        .or_insert_with(|| std::array::from_fn(|_| "unspecified".to_owned()));
                    values[column] = std::str::from_utf8(value)?.to_owned();
                }
            }
        }
        let mut command = config.config_command(git, root);
        command.args(["--get", "--type=bool-or-str", "core.autocrlf"]);
        let (status, value) = git.output(command, 128).await?;
        ensure!(
            status.success() || status.code() == Some(1),
            "Could not read core.autocrlf."
        );
        let auto_crlf = [b"true".as_slice(), b"input"]
            .iter()
            .any(|v| value.trim_ascii().eq_ignore_ascii_case(v));
        Ok(Self { attrs, auto_crlf })
    }

    pub(super) async fn clean(
        &self,
        objects: &mut Objects<'_>,
        name: &str,
        bytes: &mut Vec<u8>,
        staged: Option<&Entry>,
        base: Option<&Entry>,
        base_bytes: Option<&[u8]>,
    ) -> Result<()> {
        let [text, crlf, eol, ident, encoding, _] = self
            .attrs
            .get(name)
            .map(|values| values.each_ref().map(String::as_str))
            .unwrap_or(["unspecified"; ATTRIBUTES.len()]);
        let mut output = Vec::new();
        if !bytes.is_empty() && meaningful_encoding(encoding) {
            let be = bytes.starts_with(&[0xfe, 0xff]);
            let le = bytes.starts_with(&[0xff, 0xfe]);
            let input_encoding = match Encoding::from_git(encoding) {
                Some(Encoding::Utf16) => {
                    ensure!(be || le, "Expected a UTF-16 byte order mark.");
                    encoding
                }
                Some(Encoding::Utf16Le | Encoding::Utf16Be) => {
                    ensure!(!be && !le, "Unexpected UTF-16 byte order mark.");
                    encoding
                }
                // Git reads its UTF-16LE-BOM alias with the system UTF-16 converter.
                Some(Encoding::Utf16LeBom) => "UTF-16",
                Some(Encoding::Latin1) => "ISO-8859-1",
                _ => encoding,
            };
            let mut command = tokio::process::Command::new("/usr/bin/iconv");
            command
                .env_clear()
                .args(["-f", input_encoding, "-t", "UTF-8"]);
            *bytes = objects.git.transform(command, bytes, FILE_BYTES).await?;
        }
        if bytes.windows(2).any(|pair| pair == b"\r\n") {
            let digest = self.eol(text, crlf, eol);
            let cached;
            let staged_bytes =
                if let Some(staged) = staged.filter(|_| digest == AttributesDigest::TextAuto) {
                    if base == Some(staged) {
                        Some(base_bytes.context("The staged file exceeds the preview limit.")?)
                    } else {
                        cached = contents(objects, &from_entry(staged))
                            .await?
                            .context("The staged file exceeds the preview limit.")?;
                        Some(cached.as_slice())
                    }
                } else {
                    None
                };
            if gix_filter::eol::convert_to_git(
                bytes,
                digest,
                &mut output,
                &mut |buffer| {
                    Ok(staged_bytes.map(|data| {
                        buffer.clear();
                        buffer.extend_from_slice(data);
                    }))
                },
                Default::default(),
            )? {
                std::mem::swap(bytes, &mut output);
            }
        }
        if ident == "set" && gix_filter::ident::undo(bytes, &mut output)? {
            std::mem::swap(bytes, &mut output);
        }
        Ok(())
    }
}
