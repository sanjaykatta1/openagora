//! What OpenAgora remembers about installed and running apps.

use std::fs;
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

use anyhow::{Context, Result};
use serde::{Deserialize, Serialize, de::DeserializeOwned};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Installed {
    pub id: String,
    /// Seconds since the Unix epoch.
    pub installed_at: u64,
    /// Release assets downloaded during the install.
    #[serde(default)]
    pub assets: Vec<String>,
    /// Already on this computer, so OpenAgora recorded it without running its
    /// installer.
    #[serde(default)]
    pub adopted: bool,
    /// OpenAgora ran the installer on a computer that didn't have the app, so
    /// there is no earlier setup of it to bring along. False for records made
    /// before OpenAgora tracked this.
    #[serde(default)]
    pub clean: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BinaryStamp {
    pub mtime_secs: i64,
    pub mtime_nanos: u32,
    pub len: u64,
}

/// The personal agent's own profile, once OpenAgora has set it up.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AgentProfile {
    /// Hermes removed the files but still needs to settle this profile’s identity.
    #[serde(default)]
    pub deletion_pending: bool,
    pub profile: String,
    /// The profile's folder, as the agent reported it.
    pub dir: String,
    /// The agent version seen at setup, update, or live refresh, if known.
    pub version: Option<String>,
    /// Binary metadata `(mtime, len)` matching `version`, so status polls avoid
    /// re-spawning the binary until it changes.
    #[serde(default)]
    pub binary: Option<BinaryStamp>,
    pub set_up_at: u64,
    /// The profile uses OpenAgora's MCP gateway, per-reply hook and skills.
    #[serde(default)]
    pub connected: bool,
    /// `hooks_auto_accept` as it was before OpenAgora turned it on, so
    /// disconnecting can put it back.
    #[serde(default)]
    pub hooks_auto_accept_before: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Running {
    pub pid: u32,
    pub port: Option<u16>,
    pub url: Option<String>,
    pub started_at: u64,
    /// The agent's profile it was started under (personal agent only).
    #[serde(default)]
    pub profile: Option<String>,
}

/// The port an app with an MCP server keeps from start to start: OAuth grants
/// name the server's address.
#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
pub struct StickyPort {
    pub port: u16,
}

pub fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

pub fn read<T: DeserializeOwned>(path: &Path) -> Result<Option<T>> {
    match fs::read_to_string(path) {
        Ok(text) => toml::from_str(&text)
            .map(Some)
            .with_context(|| format!("reading {}", path.display())),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e).with_context(|| format!("reading {}", path.display())),
    }
}

/// Writes atomically, so a crash never leaves a half-written state file.
pub fn write<T: Serialize>(path: &Path, value: &T) -> Result<()> {
    let dir = path.parent().context("state path has no parent")?;
    fs::create_dir_all(dir).with_context(|| format!("creating {}", dir.display()))?;
    let tmp = path.with_extension("toml.tmp");
    fs::write(&tmp, toml::to_string(value)?)
        .with_context(|| format!("writing {}", tmp.display()))?;
    fs::rename(&tmp, path).with_context(|| format!("writing {}", path.display()))
}

/// Like `write`, for secrets: the file (and the folder it's in) only this
/// user can open, from the moment it exists.
pub fn write_private<T: Serialize>(path: &Path, value: &T) -> Result<()> {
    let dir = path.parent().context("state path has no parent")?;
    fs::create_dir_all(dir).with_context(|| format!("creating {}", dir.display()))?;
    let tmp = path.with_extension("toml.tmp");
    let _ = fs::remove_file(&tmp);
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
        fs::set_permissions(dir, fs::Permissions::from_mode(0o700))?;
        options.mode(0o600);
    }
    let mut file = options
        .open(&tmp)
        .with_context(|| format!("writing {}", tmp.display()))?;
    std::io::Write::write_all(&mut file, toml::to_string(value)?.as_bytes())
        .with_context(|| format!("writing {}", tmp.display()))?;
    drop(file);
    fs::rename(&tmp, path).with_context(|| format!("writing {}", path.display()))
}

pub fn remove(path: &Path) -> Result<()> {
    match fs::remove_file(path) {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => {
            Err(e).with_context(|| format!("removing {}", path.display()))
        }
        _ => Ok(()),
    }
}

/// Exclusive advisory lock on a sibling `<path>.lock` file, serializing
/// read-modify-write cycles across threads and processes.
pub struct FileLock {
    file: fs::File,
}

pub fn lock(path: &Path) -> Result<FileLock> {
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir).with_context(|| format!("creating {}", dir.display()))?;
    }
    let mut lock_os = path.as_os_str().to_os_string();
    lock_os.push(".lock");
    let lock_path = std::path::PathBuf::from(lock_os);
    let file = fs::OpenOptions::new()
        .create(true)
        .read(true)
        .write(true)
        .truncate(false)
        .open(&lock_path)
        .with_context(|| format!("opening {}", lock_path.display()))?;
    FileLock::acquire(file)
}

#[cfg(unix)]
impl FileLock {
    fn acquire(file: fs::File) -> Result<Self> {
        use std::os::unix::io::AsRawFd;
        loop {
            let rc = unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX) };
            if rc == 0 {
                return Ok(Self { file });
            }
            let err = std::io::Error::last_os_error();
            if err.kind() != std::io::ErrorKind::Interrupted {
                return Err(err).context("locking state file");
            }
        }
    }
}

#[cfg(unix)]
impl Drop for FileLock {
    fn drop(&mut self) {
        use std::os::unix::io::AsRawFd;
        unsafe {
            libc::flock(self.file.as_raw_fd(), libc::LOCK_UN);
        }
    }
}

#[cfg(windows)]
impl FileLock {
    fn acquire(file: fs::File) -> Result<Self> {
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::Storage::FileSystem::LockFile;
        let handle = file.as_raw_handle();
        for _ in 0..1000 {
            let ok = unsafe { LockFile(handle, 0, 0, u32::MAX, u32::MAX) };
            if ok != 0 {
                return Ok(Self { file });
            }
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        Err(std::io::Error::last_os_error()).context("locking state file")
    }
}

#[cfg(windows)]
impl Drop for FileLock {
    fn drop(&mut self) {
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::Storage::FileSystem::UnlockFile;
        unsafe {
            UnlockFile(self.file.as_raw_handle(), 0, 0, u32::MAX, u32::MAX);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[test]
    fn lock_serializes_concurrent_updates() {
        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("profile.toml");
        let active = Arc::new(AtomicUsize::new(0));
        let mut handles = Vec::new();
        for _ in 0..4 {
            let p = target.clone();
            let active = active.clone();
            handles.push(std::thread::spawn(move || {
                for _ in 0..10 {
                    let _guard = lock(&p).unwrap();
                    assert_eq!(active.fetch_add(1, Ordering::SeqCst), 0);
                    std::thread::sleep(std::time::Duration::from_millis(2));
                    assert_eq!(active.fetch_sub(1, Ordering::SeqCst), 1);
                }
            }));
        }
        for h in handles {
            h.join().unwrap();
        }
    }
}
