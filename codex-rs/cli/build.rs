use std::collections::BTreeMap;
use std::env;
use std::fs;
use std::io;
use std::io::Write as _;
use std::path::Path;
use std::sync::LazyLock;

use flate2::Compression;
use flate2::write::GzEncoder;
use sha2::Digest;
use sha2::Sha256;

const STYLESHEETS: &[&str] = &["style.css", "navigation.css", "statusline.css"];

fn encoding_stamp(out: &Path, name: &str, digest: &str) -> io::Result<Option<[u8; 32]>> {
    // Bind reusable encodings to the build script and its compression settings.
    static GENERATOR: LazyLock<Option<[u8; 32]>> = LazyLock::new(|| {
        let mut hash = Sha256::new();
        io::copy(
            &mut fs::File::open(env::current_exe().ok()?).ok()?,
            &mut hash,
        )
        .ok()?;
        Some(hash.finalize().into())
    });
    let mut hash = Sha256::new();
    hash.update(GENERATOR.unwrap_or_default());
    hash.update(zstd::zstd_safe::version_number().to_le_bytes());
    hash.update(digest);
    for suffix in ["gz", "br", "zst"] {
        let encoded = format!("{name}.{suffix}");
        let data = fs::read(out.join(&encoded))?;
        hash.update((data.len() as u64).to_le_bytes());
        let digest = format!("{:x}", Sha256::digest(&data));
        hash.update(&digest);
        write_etag(out, &encoded, &digest)?;
    }
    Ok(GENERATOR.map(|_| hash.finalize().into()))
}

fn write_if_changed(path: &Path, body: &[u8]) -> io::Result<()> {
    if fs::read(path).is_ok_and(|previous| previous == body) {
        return Ok(());
    }
    fs::write(path, body)
}

fn write_etag(out: &Path, name: &str, digest: &str) -> io::Result<()> {
    write_if_changed(
        &out.join(format!("{name}.etag")),
        format!(r#""{digest}""#).as_bytes(),
    )
}

fn encode(out: &Path, name: &str, body: &[u8]) -> io::Result<()> {
    write_if_changed(&out.join(name), body)?;
    let digest = format!("{:x}", Sha256::digest(body));
    let digest_path = out.join(format!("{name}.sha256"));
    let stamp_path = out.join(format!("{name}.encodings"));
    write_etag(out, name, &digest)?;
    if let Ok(saved) = fs::read(&stamp_path)
        && fs::read_to_string(&digest_path).ok().as_ref() == Some(&digest)
        && let Some(stamp) = encoding_stamp(out, name, &digest).ok().flatten()
        && stamp[..] == saved
    {
        return Ok(());
    }
    fs::write(digest_path, &digest)?;
    let mut gzip = GzEncoder::new(
        fs::File::create(out.join(format!("{name}.gz")))?,
        Compression::best(),
    );
    gzip.write_all(body)?;
    gzip.finish()?;

    let params = brotli::enc::BrotliEncoderParams {
        quality: 11,
        mode: brotli::enc::backward_references::BrotliEncoderMode::BROTLI_MODE_TEXT,
        ..Default::default()
    };
    let mut br = fs::File::create(out.join(format!("{name}.br")))?;
    brotli::BrotliCompress(&mut &body[..], &mut br, &params)?;

    let mut zstd =
        zstd::stream::write::Encoder::new(fs::File::create(out.join(format!("{name}.zst")))?, 18)?;
    // RFC 8878 limits the HTTP decoding window to 8 MiB.
    zstd.window_log(23)?;
    zstd.set_pledged_src_size(Some(body.len() as u64))?;
    zstd.write_all(body)?;
    zstd.finish()?;
    if let Some(stamp) = encoding_stamp(out, name, &digest)? {
        fs::write(stamp_path, stamp)?;
    }
    Ok(())
}

fn encode_page_styles(out: &Path, stylesheet: &str) -> io::Result<()> {
    const BEGIN: &str = "/* Load after the catalog paints. */\n";
    const END: &str = "/* End deferred styles. */\n";
    let mut catalog = String::new();
    let mut deferred = Vec::new();
    let mut tail = stylesheet;
    while let Some((before, section)) = tail.split_once(BEGIN) {
        let (rules, after) = section
            .split_once(END)
            .expect("unterminated deferred stylesheet section");
        catalog.push_str(before);
        catalog.push_str("@media all {}\n");
        deferred.push(rules);
        tail = after;
    }
    catalog.push_str(tail);
    encode(out, "catalog.css", catalog.as_bytes())?;
    encode(out, "catalog-styles.json", &serde_json::to_vec(&deferred)?)?;
    encode(
        out,
        "style.css",
        stylesheet.replace(BEGIN, "").replace(END, "").as_bytes(),
    )
}

fn write_pages(out: &Path, assets: &Path, urls: &BTreeMap<String, String>) -> io::Result<()> {
    let mut imports = BTreeMap::new();
    let mut preloads = String::new();
    for (path, url) in urls.iter().filter(|(path, _)| path.ends_with(".js")) {
        // An open tab can request a lazy module after a gateway restart.
        let target = match path.as_str() {
            "/decision-inbox.js"
            | "/directory-picker.js"
            | "/file-preview.js"
            | "/patch-view.js"
            | "/session-finder.js"
            | "/statusline.js"
            | "/terminal-output.js"
            | "/xterm.js"
            | "/xterm-fit.js"
            | "/xterm-search.js" => path,
            "/resource-details.js" => "/navigation.js?panel=resources",
            "/workspace-terminal.js" => "/assets/workspace-terminal.js",
            _ => url,
        };
        imports.insert(path.clone(), target);
        imports.insert(format!("/assets{path}"), target);
        if target == url
            && !matches!(
                path.as_str(),
                "/app.js"
                    | "/directory-continuation.js"
                    | "/diff-panel.js"
                    | "/diff-patch.js"
                    | "/preferences.js"
                    | "/saved-views.js"
                    | "/session-tools.js"
            )
        {
            preloads.push_str(&format!(
                r#"<link rel="modulepreload" fetchpriority="low" href="{url}">"#
            ));
        }
    }
    let preloads = format!(r#"<template id="startup-modules">{preloads}</template>"#);
    let import_map = serde_json::json!({"imports": imports}).to_string();
    write_if_changed(&out.join("web-import-map.json"), import_map.as_bytes())?;
    let index = fs::read_to_string(assets.join("index.html"))?;
    let boot = fs::read_to_string(assets.join("boot.js"))?;
    write_if_changed(&out.join("boot.js"), boot.as_bytes())?;

    let html = index.replace(r#"<script src="/boot.js"></script>"#, &format!("<script>{boot}</script>"))
        .replace(r#"href="/style.css""#, &format!(r#"href="{}""#, urls["/style.css"]))
        .replace(r#"<script id="browser-app" type="module" src="/app.js"></script>"#, &format!(
            r#"<script type="importmap">{import_map}</script><script id="browser-app" type="module" src="{}"></script>{preloads}"#, urls["/app.js"]));
    let mut pages = BTreeMap::new();
    for (file, attributes, panels) in [
        ("catalog.html", "", &[][..]),
        ("workspace.html", "", &[][..]),
        ("session.html", "data-session-window ", &[][..]),
        (
            "diff.html",
            "data-session-window data-diff-window ",
            &[urls["/diff-panel.js"].as_str(), "/patch-view.js"][..],
        ),
        (
            "file.html",
            "data-session-window data-file-window ",
            &["/file-preview.js"][..],
        ),
    ] {
        let mut page = html.replacen("<html ", &format!("<html {attributes}"), 1);
        if file == "catalog.html" {
            page = page.replace(
                &format!(r#"<link rel="stylesheet" href="{}" />"#, urls["/style.css"]),
                &format!(r#"<link rel="stylesheet" href="{}" data-deferred-css="{}" data-full-css="{}" />"#,
                    urls["/catalog.css"], urls["/catalog-styles.json"], urls["/style.css"]),
            );
            page = page.replacen(
                r#"<script id="browser-app" type="module" src="#,
                r#"<script id="browser-app" type="module" data-after-css="#,
                1,
            );
        }
        if file == "file.html" {
            page = page.replacen(
                r#"<script type="importmap">"#,
                &format!(r#"<link id="file-window-style" rel="stylesheet" href="{}"><script type="importmap">"#, urls["/file-window.css"]),
                1,
            );
        } else if !panels.is_empty() {
            page = page.replace(
                "</head>",
                r#"<link rel="preload" as="style" href="/style.css?panel=viewer"></head>"#,
            );
        }
        for panel in panels {
            page = page.replace(
                "</head>",
                &format!(r#"<link rel="modulepreload" href="{panel}"></head>"#),
            );
        }
        pages.insert(file.to_owned(), page);
    }

    let mut hash = Sha256::new();
    for (name, body) in urls.iter().chain(&pages) {
        for part in [name, body] {
            hash.update((part.len() as u64).to_le_bytes());
            hash.update(part.as_bytes());
        }
    }
    let revision = format!("{:x}", hash.finalize());
    write_if_changed(&out.join("web-revision"), revision.as_bytes())?;
    for (name, page) in pages {
        let page = page.replace("__CODEX_WEB_REVISION__", &revision);
        encode(out, &name, page.as_bytes())?;
    }
    Ok(())
}

fn main() -> io::Result<()> {
    if env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
        println!("cargo:rustc-link-arg=-ObjC");
    }
    println!("cargo:rerun-if-changed=build.rs");
    let out = env::var_os("OUT_DIR").expect("Cargo sets OUT_DIR");
    let out = Path::new(&out);
    let assets = Path::new("src/agents_web");
    println!("cargo:rerun-if-changed={}", assets.display());
    for (name, files) in [
        ("style.css", STYLESHEETS),
        ("viewer.css", &["diff-panel.css", "file-preview.css"][..]),
        ("file-window.css", &["file-preview.css"][..]),
        ("terminal.css", &["xterm.css", "terminal-panel.css"][..]),
    ] {
        let stylesheet = files
            .iter()
            .map(|file| fs::read_to_string(assets.join(file)))
            .collect::<io::Result<Vec<_>>>()?
            .join("\n");
        if name == "style.css" {
            encode_page_styles(out, &stylesheet)?;
        } else {
            encode(out, name, stylesheet.as_bytes())?;
        }
    }
    let mut modules = BTreeMap::new();
    for entry in fs::read_dir(assets)? {
        let file = entry?.path();
        if file.extension().is_some_and(|ext| ext == "js") {
            let name = file
                .file_name()
                .and_then(|n| n.to_str())
                .expect("web asset names are UTF-8");
            // The boot script is embedded in every page.
            if name != "boot.js" {
                modules.insert(name.to_owned(), name.to_owned());
                encode(out, name, &fs::read(&file)?)?;
            }
        }
    }
    modules.insert("diff-patch.js".into(), "patch-view.js".into());
    let mut declaration = String::from("web_modules! {\n");
    for (path, file) in &modules {
        declaration.push_str(&format!(
            "    {path:?} => {file:?},\n",
            path = format!("/{path}")
        ));
    }
    declaration.push_str("}\n");
    write_if_changed(&out.join("web-modules.rs"), declaration.as_bytes())?;
    for name in [
        "style.css",
        "catalog.css",
        "catalog-styles.json",
        "terminal.css",
        "viewer.css",
        "file-window.css",
    ] {
        modules.insert(name.into(), name.into());
    }
    let mut urls = BTreeMap::new();
    for (path, file) in modules {
        let digest = fs::read_to_string(out.join(format!("{file}.sha256")))?;
        urls.insert(format!("/{path}"), format!("/assets/{digest}-{path}"));
    }
    write_pages(out, assets, &urls)
}
