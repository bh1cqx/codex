use std::collections::BTreeMap;
use std::env;
use std::fs;
use std::io;
use std::io::Write as _;
use std::path::Path;

use flate2::Compression;
use flate2::write::GzEncoder;
use sha2::Digest;
use sha2::Sha256;

const STYLESHEETS: &[&str] = &[
    "style.css",
    "navigation.css",
    "file-preview.css",
    "statusline.css",
];

fn encode(out: &Path, name: &str, body: &[u8]) -> io::Result<()> {
    fs::write(
        out.join(format!("{name}.sha256")),
        format!("{:x}", Sha256::digest(body)),
    )?;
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
    Ok(())
}

fn write_pages(out: &Path, assets: &Path, urls: &BTreeMap<String, String>) -> io::Result<()> {
    let mut imports = BTreeMap::new();
    let mut preloads = String::new();
    for (path, url) in urls.iter().filter(|(path, _)| path.ends_with(".js")) {
        // An open tab can request a lazy module after a gateway restart.
        let target = match path.as_str() {
            "/directory-picker.js"
            | "/file-preview.js"
            | "/patch-view.js"
            | "/session-finder.js"
            | "/statusline.js"
            | "/terminal-output.js"
            | "/xterm.js"
            | "/xterm-fit.js"
            | "/xterm-search.js" => path,
            "/workspace-terminal.js" => "/assets/workspace-terminal.js",
            _ => url,
        };
        imports.insert(path.clone(), target);
        imports.insert(format!("/assets{path}"), target);
        if target == url
            && !matches!(
                path.as_str(),
                "/app.js" | "/diff-panel.js" | "/diff-patch.js"
            )
        {
            preloads.push_str(&format!(
                r#"<link rel="modulepreload" fetchpriority="low" href="{url}">"#
            ));
        }
    }
    let import_map = serde_json::json!({"imports": imports}).to_string();
    fs::write(out.join("web-import-map.json"), &import_map)?;
    let index = fs::read_to_string(assets.join("index.html"))?;
    let boot = fs::read_to_string(assets.join("boot.js"))?;

    let html = index.replace(r#"<script src="/boot.js"></script>"#, &format!("<script>{boot}</script>"))
        .replace(r#"href="/style.css""#, &format!(r#"href="{}""#, urls["/style.css"]))
        .replace(r#"<script id="browser-app" type="module" src="/app.js"></script>"#, &format!(
            r#"<script type="importmap">{import_map}</script><script id="browser-app" type="module" src="{}"></script>{preloads}"#, urls["/app.js"]));
    let mut pages = BTreeMap::new();
    for (file, attributes, panels) in [
        ("catalog.html", "", &[][..]),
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
    fs::write(out.join("web-revision"), &revision)?;
    for (name, page) in pages {
        let page = page.replace("__CODEX_WEB_REVISION__", &revision);
        fs::write(out.join(&name), &page)?;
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
        ("terminal.css", &["xterm.css", "terminal-panel.css"][..]),
    ] {
        let stylesheet = files
            .iter()
            .map(|file| fs::read_to_string(assets.join(file)))
            .collect::<io::Result<Vec<_>>>()?
            .join("\n");
        fs::write(out.join(name), &stylesheet)?;
        encode(out, name, stylesheet.as_bytes())?;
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
    fs::write(out.join("web-modules.rs"), declaration)?;
    for name in ["style.css", "terminal.css"] {
        modules.insert(name.into(), name.into());
    }
    let mut urls = BTreeMap::new();
    for (path, file) in modules {
        let digest = fs::read_to_string(out.join(format!("{file}.sha256")))?;
        urls.insert(format!("/{path}"), format!("/assets/{digest}-{path}"));
    }
    write_pages(out, assets, &urls)
}
