//! Fetches release assets from GitHub. Uses the system `curl` (present on macOS,
//! Linux and Windows 10+), which also honours the user's proxy settings.

use std::env;
use std::fs::{self, File};
use std::io::{Read, Write};
use std::path::Path;
use std::process::{Command, Stdio};

use anyhow::{Context, Result, bail};
use sha2::{Digest, Sha256};

const API_CURL_TIMEOUTS: &[&str] = &["--connect-timeout", "15", "--max-time", "60"];
const DOWNLOAD_CURL_TIMEOUTS: &[&str] = &[
    "--connect-timeout",
    "15",
    "--max-time",
    "600",
    "--speed-limit",
    "1024",
    "--speed-time",
    "30",
];

#[derive(Debug, Clone)]
pub struct Asset {
    pub name: String,
    pub url: String,
    /// `sha256:<hex>` when GitHub reports one.
    pub digest: Option<String>,
}

#[derive(Debug, Clone)]
pub struct Release {
    pub tag: String,
    pub assets: Vec<Asset>,
}

/// `OPENAGORA_GITHUB_API` points at another API root (tests, mirrors).
fn api_root() -> String {
    env::var("OPENAGORA_GITHUB_API").unwrap_or_else(|_| "https://api.github.com".into())
}

pub fn latest_release(repo: &str) -> Result<Release> {
    let url = format!("{}/repos/{repo}/releases/latest", api_root());
    let args = vec![
        "-H".to_string(),
        "Accept: application/vnd.github+json".to_string(),
        url.clone(),
    ];
    // A token raises the rate limit; curl does not forward it on redirects.
    // It goes to curl on stdin, not as an argument any user can read in `ps`.
    let config = env::var("GITHUB_TOKEN")
        .ok()
        .filter(|t| !t.is_empty())
        .map(|token| auth_config(&token))
        .transpose()?;
    let body = curl_with(API_CURL_TIMEOUTS, &args, config.as_deref())
        .with_context(|| format!("looking up the latest release of {repo}"))?;
    let json: serde_json::Value =
        serde_json::from_slice(&body).with_context(|| format!("reading {url}"))?;
    let assets = json["assets"]
        .as_array()
        .context("release has no asset list")?
        .iter()
        .filter_map(|a| {
            Some(Asset {
                name: a["name"].as_str()?.to_string(),
                url: a["browser_download_url"].as_str()?.to_string(),
                digest: a["digest"].as_str().map(str::to_string),
            })
        })
        .collect();
    Ok(Release {
        tag: json["tag_name"].as_str().unwrap_or("unknown").to_string(),
        assets,
    })
}

/// The single asset matching `pattern`, where `*` matches any run of characters.
pub fn pick<'a>(release: &'a Release, pattern: &str) -> Result<&'a Asset> {
    let matches: Vec<&Asset> = release
        .assets
        .iter()
        .filter(|a| glob(pattern, &a.name))
        .collect();
    match matches.as_slice() {
        [one] => Ok(one),
        [] => bail!("release {} has no asset matching {pattern:?}", release.tag),
        many => bail!(
            "release {} has {} assets matching {pattern:?}; the listing must pick one",
            release.tag,
            many.len()
        ),
    }
}

/// Downloads `asset` to `dest` and checks it against the SHA-256 GitHub
/// reports. An asset without one is refused: nothing else ties the bytes
/// to what the app's developers uploaded.
pub fn download(asset: &Asset, dest: &Path) -> Result<()> {
    let Some(expected) = asset
        .digest
        .as_deref()
        .and_then(|d| d.strip_prefix("sha256:"))
        .filter(|hex| hex.len() == 64 && hex.bytes().all(|b| b.is_ascii_hexdigit()))
    else {
        bail!(
            "GitHub reports no SHA-256 checksum for {}, so OpenAgora can't verify the download; nothing was installed",
            asset.name
        );
    };
    curl(
        DOWNLOAD_CURL_TIMEOUTS,
        &[
            "-o".to_string(),
            dest.display().to_string(),
            asset.url.clone(),
        ],
    )
    .with_context(|| format!("downloading {}", asset.name))?;
    let actual = sha256_file_hex(dest)?;
    if !actual.eq_ignore_ascii_case(expected) {
        let _ = fs::remove_file(dest);
        bail!("{} failed its checksum check; it was deleted", asset.name);
    }
    Ok(())
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    Sha256::digest(bytes)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

fn sha256_file_hex(path: &Path) -> Result<String> {
    let mut file = File::open(path).with_context(|| format!("reading {}", path.display()))?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 65_536];
    loop {
        let n = file.read(&mut buf)?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(hasher
        .finalize()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect())
}

/// A curl config (read with `-K -`) that sends `token` as a bearer token.
fn auth_config(token: &str) -> Result<String> {
    if token.chars().any(char::is_control) {
        bail!("GITHUB_TOKEN contains invalid control characters");
    }
    let escaped = token.replace('\\', "\\\\").replace('"', "\\\"");
    Ok(format!("header = \"Authorization: Bearer {escaped}\"\n"))
}

fn curl(extra: &[&str], args: &[String]) -> Result<Vec<u8>> {
    curl_with(extra, args, None)
}

/// Runs curl; `config`, when given, is passed on stdin so secrets in it
/// never appear on the command line.
fn curl_with(extra: &[&str], args: &[String], config: Option<&str>) -> Result<Vec<u8>> {
    let mut cmd = Command::new("curl");
    cmd.args(["-fsSL", "--retry", "2"]).args(extra);
    if config.is_some() {
        cmd.args(["-K", "-"]).stdin(Stdio::piped());
    } else {
        cmd.stdin(Stdio::null());
    }
    let mut child = cmd
        .args(args)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .context("running curl (is it installed?)")?;
    if let Some(config) = config {
        // A write error means curl exited early; its status says why.
        let mut stdin = child.stdin.take().context("curl's stdin")?;
        let _ = stdin.write_all(config.as_bytes());
    }
    let out = child.wait_with_output().context("running curl")?;
    if !out.status.success() {
        bail!("{}", String::from_utf8_lossy(&out.stderr).trim());
    }
    Ok(out.stdout)
}

pub fn glob(pattern: &str, name: &str) -> bool {
    let parts: Vec<&str> = pattern.split('*').collect();
    if parts.len() == 1 {
        return pattern == name;
    }
    let (first, last) = (parts[0], parts[parts.len() - 1]);
    if !name.starts_with(first) || name.len() < first.len() + last.len() || !name.ends_with(last) {
        return false;
    }
    let mut rest = &name[first.len()..name.len() - last.len()];
    for part in &parts[1..parts.len() - 1] {
        match rest.find(part) {
            Some(i) => rest = &rest[i + part.len()..],
            None => return false,
        }
    }
    true
}

#[cfg(test)]
mod tests {
    use super::{auth_config, glob};

    #[test]
    fn auth_config_escapes_the_token() {
        assert_eq!(
            auth_config(r#"ab"c\d"#).unwrap(),
            "header = \"Authorization: Bearer ab\\\"c\\\\d\"\n"
        );
    }

    #[test]
    fn auth_config_rejects_control_characters() {
        for bad in [
            "tok\nen",
            "tok\ren",
            "tok\r\nX-Evil: 1",
            "tok\0en",
            "tok\ten",
            "tok\x7fen",
        ] {
            let err = auth_config(bad).unwrap_err();
            let msg = format!("{err:#}");
            assert!(msg.contains("control characters"), "{msg}");
            assert!(!msg.contains("tok"), "error leaked token: {msg}");
        }
    }

    #[test]
    fn glob_matches() {
        assert!(glob("Handy_*_amd64.AppImage", "Handy_0.9.8_amd64.AppImage"));
        assert!(!glob(
            "Handy_*_amd64.AppImage",
            "Handy_0.9.8_amd64.AppImage.sig"
        ));
        assert!(!glob(
            "Handy_*_amd64.AppImage",
            "Handy_0.9.8_aarch64.AppImage"
        ));
        assert!(glob("Maccy.app.zip", "Maccy.app.zip"));
        assert!(!glob("Maccy.app.zip", "Maccy.app.zip.sig"));
        assert!(glob("a*b*c", "a-x-b-y-c"));
        assert!(!glob("ab*ba", "aba"));
    }
}
