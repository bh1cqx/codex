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
    "xterm.css",
    "terminal-panel.css",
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

fn main() -> io::Result<()> {
    if env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
        println!("cargo:rustc-link-arg=-ObjC");
    }
    println!("cargo:rerun-if-changed=build.rs");
    let out = env::var_os("OUT_DIR").expect("Cargo sets OUT_DIR");
    let out = Path::new(&out);
    let assets = Path::new("src/agents_web");
    println!("cargo:rerun-if-changed={}", assets.display());
    let stylesheet = STYLESHEETS
        .iter()
        .map(|name| fs::read_to_string(assets.join(name)))
        .collect::<io::Result<Vec<_>>>()?
        .join("\n");
    fs::write(out.join("agents_web_style.css"), &stylesheet)?;
    encode(out, "style.css", stylesheet.as_bytes())?;
    for entry in fs::read_dir(assets)? {
        let file = entry?.path();
        if file.extension().is_some_and(|ext| ext == "js") {
            let name = file.file_name().expect("directory entry has a name");
            encode(
                out,
                name.to_str().expect("web asset names are UTF-8"),
                &fs::read(&file)?,
            )?;
        }
    }
    Ok(())
}
