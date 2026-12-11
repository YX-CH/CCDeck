//! Updates: asks the app's releases on GitHub whether a newer version exists,
//! and on Windows downloads its installer and hands over to it.
//!
//! The repository is fixed at build time and holds nothing but installers, so
//! no account and no token are involved: a release is public or it is not
//! found. What is downloaded must come from that repository, be as long as
//! the release says, and match the digest GitHub publishes for it.

use serde::Serialize;
use serde_json::Value;
use tauri::AppHandle;

/// The public repository whose releases carry the installers, as
/// `owner/name`. Empty until one is chosen: nothing is checked then.
pub const RELEASES_REPO: &str = "YX-CH/CCDeck";

/// Characters of the release notes passed on to the window.
const NOTES_CHARS: usize = 2000;

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Asset {
    name: String,
    url: String,
    size: u64,
    /// `sha256:<hex>`, where GitHub publishes one.
    #[serde(skip)]
    #[cfg_attr(not(windows), allow(dead_code))]
    digest: Option<String>,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct UpdateInfo {
    current: String,
    latest: String,
    /// `latest` is newer than `current`.
    available: bool,
    notes: String,
    /// The release's page, for a system this app cannot install on.
    page: String,
    /// The installer of this system in the release, if it has one.
    asset: Option<Asset>,
    /// The app can download and run the installer itself.
    can_install: bool,
}

/// The numbers of a version such as `v1.2.3` or `1.2.3-beta`: what orders it.
fn version_numbers(text: &str) -> Vec<u64> {
    text.trim()
        .trim_start_matches(['v', 'V'])
        .split(['-', '+'])
        .next()
        .unwrap_or_default()
        .split('.')
        .map(|part| part.parse().unwrap_or(0))
        .collect()
}

fn is_newer(latest: &str, current: &str) -> bool {
    let (mut a, mut b) = (version_numbers(latest), version_numbers(current));
    let len = a.len().max(b.len());
    a.resize(len, 0);
    b.resize(len, 0);
    a > b
}

/// How the installer of the system this was built for ends, if there is one.
fn asset_suffix() -> Option<&'static str> {
    if cfg!(windows) {
        Some("-setup.exe")
    } else if cfg!(target_os = "android") {
        Some(".apk")
    } else {
        None
    }
}

/// Where the files of a release of the repository are downloaded from.
fn download_prefix() -> String {
    format!("https://github.com/{RELEASES_REPO}/releases/download/")
}

/// Reads a release as the GitHub API describes it.
fn read_release(release: &Value, current: &str) -> UpdateInfo {
    let text = |key: &str| {
        release
            .get(key)
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string()
    };
    let latest = text("tag_name").trim_start_matches(['v', 'V']).to_string();
    let prefix = download_prefix();
    let asset = asset_suffix().and_then(|suffix| {
        release
            .get("assets")?
            .as_array()?
            .iter()
            .filter_map(|asset| {
                let name = asset.get("name")?.as_str()?;
                let url = asset.get("browser_download_url")?.as_str()?;
                // A file name becomes a path here; one that is not plain is not ours.
                let plain = !name.contains(['/', '\\']) && !name.starts_with('.');
                (plain && name.ends_with(suffix) && url.starts_with(&prefix)).then(|| Asset {
                    name: name.to_string(),
                    url: url.to_string(),
                    size: asset.get("size").and_then(Value::as_u64).unwrap_or(0),
                    digest: asset
                        .get("digest")
                        .and_then(Value::as_str)
                        .map(str::to_string),
                })
            })
            .next()
    });
    UpdateInfo {
        available: !latest.is_empty() && is_newer(&latest, current),
        current: current.to_string(),
        latest,
        notes: text("body").chars().take(NOTES_CHARS).collect(),
        page: text("html_url"),
        asset,
        can_install: cfg!(windows),
    }
}

fn current_version(app: &AppHandle) -> String {
    app.package_info().version.to_string()
}

/// The newest release, compared with the version that is running.
pub async fn check(app: &AppHandle) -> Result<UpdateInfo, String> {
    let current = current_version(app);
    if RELEASES_REPO.is_empty() {
        return Err("未设置发布仓库。在 update.rs 中填写 RELEASES_REPO".to_string());
    }
    let response = crate::net::client()?
        .get(format!(
            "https://api.github.com/repos/{RELEASES_REPO}/releases/latest"
        ))
        .header("Accept", "application/vnd.github+json")
        .send()
        .await
        .map_err(|e| format!("无法连接 GitHub。检查网络后重试：{e}"))?;
    let status = response.status();
    // No release yet: the version that is running is the newest there is.
    if status.as_u16() == 404 {
        return Ok(read_release(&Value::Null, &current));
    }
    if !status.is_success() {
        return Err(format!("GitHub 返回 {}。稍后重试", status.as_u16()));
    }
    let release: Value = response
        .json()
        .await
        .map_err(|e| format!("无法读取版本信息：{e}"))?;
    Ok(read_release(&release, &current))
}

#[tauri::command]
pub async fn update_check(app: AppHandle) -> Result<UpdateInfo, String> {
    check(&app).await
}

#[cfg(windows)]
mod install {
    use std::{fs, io::Write, process::Command, time::Duration};

    use serde_json::json;
    use sha2::{Digest, Sha256};
    use tauri::{AppHandle, Emitter};

    use super::{check, Asset};

    /// An installer is tens of megabytes; a slow line still gets there.
    const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(15 * 60);
    /// Progress is reported once per this many bytes.
    const PROGRESS_STEP: u64 = 256 * 1024;

    fn hex(bytes: &[u8]) -> String {
        bytes.iter().map(|b| format!("{b:02x}")).collect()
    }

    async fn download(app: &AppHandle, asset: &Asset) -> Result<std::path::PathBuf, String> {
        let dir = std::env::temp_dir().join("CCDeck-update");
        fs::create_dir_all(&dir).map_err(|e| format!("无法创建下载目录：{e}"))?;
        let path = dir.join(&asset.name);
        let mut response = crate::net::client()?
            .get(&asset.url)
            .timeout(DOWNLOAD_TIMEOUT)
            .send()
            .await
            .map_err(|e| format!("下载失败。检查网络后重试：{e}"))?;
        if !response.status().is_success() {
            return Err(format!("下载失败：GitHub 返回 {}", response.status().as_u16()));
        }
        let total = response.content_length().unwrap_or(asset.size);
        let mut file = fs::File::create(&path).map_err(|e| format!("无法写入安装包：{e}"))?;
        let mut hasher = Sha256::new();
        let (mut received, mut reported) = (0u64, 0u64);
        while let Some(chunk) = response
            .chunk()
            .await
            .map_err(|e| format!("下载中断。重试：{e}"))?
        {
            file.write_all(&chunk)
                .map_err(|e| format!("无法写入安装包：{e}"))?;
            hasher.update(&chunk);
            received += chunk.len() as u64;
            if received - reported >= PROGRESS_STEP {
                reported = received;
                let _ = app.emit("update:progress", json!({ "received": received, "total": total }));
            }
        }
        file.flush().map_err(|e| format!("无法写入安装包：{e}"))?;
        drop(file);
        let _ = app.emit("update:progress", json!({ "received": received, "total": total }));

        let whole = asset.size == 0 || received == asset.size;
        let matches = match asset.digest.as_deref().and_then(|d| d.strip_prefix("sha256:")) {
            Some(expected) => hex(&hasher.finalize()).eq_ignore_ascii_case(expected),
            None => true,
        };
        if !whole || !matches {
            let _ = fs::remove_file(&path);
            return Err("安装包校验失败。重试".to_string());
        }
        Ok(path)
    }

    /// Downloads the installer of the newest release and starts it; the app
    /// then exits so its files can be replaced. The installer shows only its
    /// progress and opens the new version when it is done.
    pub async fn run(app: &AppHandle) -> Result<(), String> {
        // Asked again here: what is run is what the repository holds now, not
        // an address the window passed in.
        let info = check(app).await?;
        if !info.available {
            return Err("已是最新版本".to_string());
        }
        let asset = info.asset.ok_or("这个版本没有 Windows 安装包。稍后重试")?;
        let installer = download(app, &asset).await?;
        // /P: progress only. /R: open the app afterwards. /UPDATE: keep what
        // the installed version was set up with.
        Command::new(&installer)
            .args(["/P", "/R", "/UPDATE"])
            .spawn()
            .map_err(|e| format!("无法启动安装包：{e}"))?;
        app.exit(0);
        Ok(())
    }
}

/// Downloads and installs the newest release, then exits. Windows only: other
/// systems are sent to the release's page by the window.
#[tauri::command]
pub async fn update_install(app: AppHandle) -> Result<(), String> {
    #[cfg(windows)]
    {
        install::run(&app).await
    }
    #[cfg(not(windows))]
    {
        let _ = app;
        Err("这个系统不支持自动安装。在发布页下载".to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn versions_are_ordered_by_their_numbers() {
        assert!(is_newer("v0.2.0", "0.1.9"));
        assert!(is_newer("0.10.0", "0.9.0"));
        assert!(is_newer("1.0", "0.9.9"));
        assert!(!is_newer("0.1.0", "0.1.0"));
        assert!(!is_newer("v0.1", "0.1.0"));
        assert!(!is_newer("0.0.9", "0.1.0"));
    }

    #[test]
    fn only_an_installer_from_the_repository_is_taken() {
        let suffix = asset_suffix().unwrap_or(".none");
        let good = format!("{}v9.0.0/CCDeck_9.0.0_x64{suffix}", download_prefix());
        let release = json!({
            "tag_name": "v9.0.0",
            "html_url": "https://github.com/x/y/releases/tag/v9.0.0",
            "body": "notes",
            "assets": [
                { "name": format!("evil{suffix}"), "browser_download_url": format!("https://example.com/evil{suffix}"), "size": 1 },
                { "name": "notes.txt", "browser_download_url": format!("{}v9.0.0/notes.txt", download_prefix()), "size": 1 },
                { "name": format!("CCDeck_9.0.0_x64{suffix}"), "browser_download_url": good, "size": 7, "digest": "sha256:ab" },
            ],
        });
        let info = read_release(&release, "0.1.0");
        assert!(info.available);
        assert_eq!(info.latest, "9.0.0");
        if asset_suffix().is_some() {
            let asset = info.asset.unwrap();
            assert_eq!(asset.url, good);
            assert_eq!(asset.size, 7);
        }
    }

    #[test]
    fn no_release_means_nothing_newer() {
        let info = read_release(&Value::Null, "0.1.0");
        assert!(!info.available);
        assert!(info.asset.is_none());
    }
}
