use anyhow::Context;
use anyhow::Result;
use anyhow::bail;
use anyhow::ensure;
use serde::Deserialize;
use std::collections::BTreeMap;
use std::env;
use std::fs;
use std::io::ErrorKind;
use std::path::Path;
use std::path::PathBuf;
use std::process::Command;
use url::Url;

const FORK: &str = "https://github.com/bh1cqx/codex";
const BRANCH: &str = "dev/browser-command-center";

#[derive(Deserialize)]
struct CargoInstalls {
    v1: BTreeMap<String, Vec<String>>,
}

fn is_ccx_install(package: &str) -> bool {
    let Some((name, source)) = package.split_once(" (git+") else {
        return false;
    };
    let Some(source) = source.strip_suffix(')').and_then(|s| Url::parse(s).ok()) else {
        return false;
    };
    name.split_once(' ')
        .is_some_and(|(name, _)| name == "codex-cli")
        && matches!(source.scheme(), "https" | "ssh")
        && source.host_str() == Some("github.com")
        && source.port().is_none()
        && matches!(
            source.path().trim_end_matches('/'),
            "/bh1cqx/codex" | "/bh1cqx/codex.git"
        )
}

/// Identify Cargo's installation by the executable and its owning receipt.
pub(super) fn installation(executable: &Path) -> Result<Option<(PathBuf, String)>> {
    let Some(bin) = executable.parent().filter(|dir| dir.ends_with("bin")) else {
        return Ok(None);
    };
    let Some(root) = bin.parent() else {
        return Ok(None);
    };
    let suffix = env::consts::EXE_SUFFIX;
    let names = [format!("codex{suffix}"), format!("ccx{suffix}")];
    let Some(name) = executable.file_name().and_then(|n| n.to_str()) else {
        return Ok(None);
    };
    if !names.iter().any(|n| n == name) {
        return Ok(None);
    }
    let receipt = root.join(".crates.toml");
    let contents = match fs::read_to_string(&receipt) {
        Ok(contents) => contents,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error).with_context(|| format!("read {}", receipt.display())),
    };
    let records: CargoInstalls = toml::from_str(&contents)
        .with_context(|| format!("read Cargo install records from {}", receipt.display()))?;
    let owner = |bin_name: &str| {
        records
            .v1
            .iter()
            .find(|(_, bins)| bins.iter().any(|bin| bin == bin_name))
            .map(|(package, _)| package.as_str())
    };
    let Some(package) = owner(name).filter(|package| is_ccx_install(package)) else {
        return Ok(None);
    };
    for alias in &names {
        let path = bin.join(alias);
        match owner(alias) {
            Some(package) if is_ccx_install(package) => {}
            Some(package) => bail!("{} belongs to {package}", path.display()),
            None if !path.try_exists()? && !path.is_symlink() => {}
            None => bail!("{} is not owned by this Cargo installation", path.display()),
        }
    }
    Ok(Some((root.to_path_buf(), package.to_owned())))
}

#[derive(Default, Deserialize)]
#[serde(default)]
struct BuildOptions {
    features: Vec<String>,
    all_features: bool,
    no_default_features: bool,
    profile: Option<String>,
    target: Option<String>,
}

fn restore_build_options(command: &mut Command, root: &Path, package: &str) -> Result<()> {
    #[derive(Deserialize)]
    struct Receipt {
        installs: BTreeMap<String, serde_json::Value>,
    }
    let path = root.join(".crates2.json");
    let bytes = match fs::read(&path) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error).with_context(|| format!("read {}", path.display())),
    };
    // Cargo can leave an empty receipt when its first v2 install fails.
    if bytes.is_empty() {
        return Ok(());
    }
    let mut receipt: Receipt =
        serde_json::from_slice(&bytes).with_context(|| format!("read {}", path.display()))?;
    // Imported v1 installations can lack a v2 record.
    let Some(entry) = receipt.installs.remove(package) else {
        return Ok(());
    };
    let options: BuildOptions = serde_json::from_value(entry)
        .with_context(|| format!("read build options for {package}"))?;
    if options.all_features {
        command.arg("--all-features");
    }
    if options.no_default_features {
        command.arg("--no-default-features");
    }
    if !options.features.is_empty() {
        command.arg("--features").arg(options.features.join(","));
    }
    if let Some(profile) = options.profile {
        command.arg("--profile").arg(profile);
    }
    if let Some(target) = options.target {
        command.arg("--target").arg(target);
    }
    Ok(())
}

/// Cargo serializes installation, fetches the branch and updates its receipts for both names.
pub(super) fn update(root: &Path, package: &str) -> Result<PathBuf> {
    let search = env::var_os("PATH").context("PATH is missing")?;
    let search = env::join_paths(env::split_paths(&search).filter(|path| path.is_absolute()))?;
    let cargo = which::which_in_global("cargo", Some(&search))?
        .next()
        .context("Cargo is required to update this CCX installation")?;
    let output_dir = root
        .ancestors()
        .last()
        .context("invalid Cargo install root")?;
    ensure!(
        output_dir.is_absolute(),
        "Cargo installation path must be absolute"
    );
    let mut command = Command::new(cargo);
    command
        .args([
            "install", "--locked", "--git", FORK, "--branch", BRANCH, "--root",
        ])
        .arg(root);
    restore_build_options(&mut command, root, package)?;
    let status = command
        .args(["--bin", "codex", "--bin", "ccx", "codex-cli"])
        // Cargo reads configuration from the current directory and its ancestors.
        .current_dir(output_dir)
        .status()
        .context("start cargo install")?;
    ensure!(status.success(), "cargo install failed with {status}");
    Ok(root
        .join("bin")
        .join(format!("codex{}", env::consts::EXE_SUFFIX)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use pretty_assertions::assert_eq;

    #[test]
    fn cargo_update_reuses_the_owning_receipts_build_options() -> Result<()> {
        let root = tempfile::tempdir()?;
        let owner = "codex-cli 1.0 (git+https://github.com/bh1cqx/codex#aaaa)";
        let mut cargo = Command::new("cargo");
        restore_build_options(&mut cargo, root.path(), owner)?;
        assert_eq!(cargo.get_args().count(), 0);
        let path = root.path().join(".crates2.json");
        fs::write(&path, "")?;
        restore_build_options(&mut cargo, root.path(), owner)?;
        assert_eq!(cargo.get_args().count(), 0);
        fs::write(&path, "{")?;
        assert!(restore_build_options(&mut cargo, root.path(), owner).is_err());
        let records = serde_json::json!({"installs": {
            "other": {"profile": "unrelated"},
            owner: {"profile": "small", "target": "test-target", "all_features": true,
                "no_default_features": true, "features": ["a", "b"]},
        }});
        fs::write(path, serde_json::to_vec(&records)?)?;
        restore_build_options(&mut cargo, root.path(), owner)?;
        assert_eq!(
            cargo.get_args().collect::<Vec<_>>(),
            [
                "--all-features",
                "--no-default-features",
                "--features",
                "a,b",
                "--profile",
                "small",
                "--target",
                "test-target"
            ]
        );
        Ok(())
    }

    #[test]
    fn cargo_receipt_identifies_the_owner_of_each_command() -> Result<()> {
        let install = tempfile::tempdir()?;
        let bin = install.path().join("bin");
        fs::create_dir(&bin)?;
        let codex = format!("codex{}", env::consts::EXE_SUFFIX);
        let ccx = format!("ccx{}", env::consts::EXE_SUFFIX);
        let exe = bin.join(&codex);
        let records = install.path().join(".crates.toml");
        let official = "codex-cli 1.0.0 (git+https://github.com/openai/codex#aaaa)";
        let fork = "codex-cli 1.0.0 (git+https://github.com/bh1cqx/codex.git?rev=aaaa#aaaa)";
        fs::write(&exe, "")?;
        assert_eq!(installation(&exe)?, None);
        fs::write(&records, format!("[v1]\n{official:?} = [{codex:?}]\n"))?;
        assert_eq!(installation(&exe)?, None);
        fs::write(&records, format!("[v1]\n{fork:?} = [{codex:?}]\n"))?;
        assert_eq!(
            installation(&exe)?,
            Some((install.path().to_owned(), fork.to_string()))
        );
        fs::write(bin.join(&ccx), "")?;
        assert!(installation(&exe).is_err());
        fs::write(
            &records,
            format!("[v1]\n{fork:?} = [{ccx:?}]\n{official:?} = [{codex:?}]\n"),
        )?;
        assert!(installation(&bin.join(&ccx)).is_err());
        fs::write(&records, format!("[v1]\n{fork:?} = [{ccx:?}, {codex:?}]\n"))?;
        assert_eq!(
            installation(&bin.join(ccx))?,
            Some((install.path().to_owned(), fork.to_string()))
        );
        Ok(())
    }
}
