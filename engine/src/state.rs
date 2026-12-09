//! What OpenAgora remembers about installed and running apps.

use std::borrow::Cow;
use std::collections::BTreeMap;
use std::fs::{self, File};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex, OnceLock, Weak};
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

/// The personal agent's own profile, once OpenAgora has set it up.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AgentProfile {
    /// Hermes removed the files but still needs to settle this profile’s identity.
    #[serde(default)]
    pub deletion_pending: bool,
    pub profile: String,
    /// The profile's folder, as the agent reported it.
    pub dir: String,
    /// The agent version seen at setup or update, if it could be read.
    pub version: Option<String>,
    pub set_up_at: u64,
    /// The profile uses OpenAgora's MCP gateway, per-reply hook and skills.
    #[serde(default)]
    pub connected: bool,
    /// `hooks_auto_accept` as it was before OpenAgora turned it on, so
    /// disconnecting can put it back.
    #[serde(default)]
    pub hooks_auto_accept_before: Option<bool>,
    /// Binary metadata (`modified` timestamp + byte length) when `version` was recorded.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exe_mtime_secs: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exe_mtime_nanos: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exe_len: Option<u64>,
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

static TMP_SEQ: AtomicU64 = AtomicU64::new(0);

/// Returns a unique temporary file path in the same directory as `path`,
/// preventing concurrent writers from colliding on a fixed `.tmp` name.
pub fn unique_tmp(path: &Path, suffix: &str) -> PathBuf {
    let dir = path.parent().unwrap_or_else(|| Path::new("."));
    let name = path
        .file_name()
        .map(|n| n.to_string_lossy())
        .unwrap_or(Cow::Borrowed("state"));
    let seq = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    dir.join(format!(".{name}.{}.{seq}.{suffix}", std::process::id()))
}

struct LocalSlot {
    held: Mutex<bool>,
    ready: Condvar,
}

struct LocalGuard(Arc<LocalSlot>);

impl Drop for LocalGuard {
    fn drop(&mut self) {
        let mut held = self.0.held.lock().unwrap_or_else(|e| e.into_inner());
        *held = false;
        self.0.ready.notify_one();
    }
}

type LockMap = Mutex<BTreeMap<PathBuf, Weak<LocalSlot>>>;
static LOCKS: OnceLock<LockMap> = OnceLock::new();

fn acquire_local(key: PathBuf) -> LocalGuard {
    let map = LOCKS.get_or_init(|| Mutex::new(BTreeMap::new()));
    let slot = {
        let mut map = map.lock().unwrap_or_else(|e| e.into_inner());
        if map.len() > 256 {
            map.retain(|_, v| v.strong_count() > 0);
        }
        if let Some(existing) = map.get(&key).and_then(Weak::upgrade) {
            existing
        } else {
            let fresh = Arc::new(LocalSlot {
                held: Mutex::new(false),
                ready: Condvar::new(),
            });
            map.insert(key, Arc::downgrade(&fresh));
            fresh
        }
    };
    let mut held = slot.held.lock().unwrap_or_else(|e| e.into_inner());
    while *held {
        held = slot.ready.wait(held).unwrap_or_else(|e| e.into_inner());
    }
    *held = true;
    drop(held);
    LocalGuard(slot)
}

/// Exclusive lock held across both threads in this process and other processes.
pub struct LockGuard {
    file: Option<File>,
    _local: LocalGuard,
}

impl Drop for LockGuard {
    fn drop(&mut self) {
        // Release the OS lock before waking another thread in this process.
        if let Some(file) = self.file.take() {
            unlock_file(&file);
            drop(file);
        }
    }
}

/// Acquires an exclusive intra-process and cross-process lock on `lock_path`.
pub fn lock(lock_path: &Path) -> Result<LockGuard> {
    let dir = lock_path.parent().context("lock path has no parent")?;
    fs::create_dir_all(dir).with_context(|| format!("creating {}", dir.display()))?;
    let canon_dir = fs::canonicalize(dir).unwrap_or_else(|_| dir.to_path_buf());
    let name = lock_path
        .file_name()
        .context("lock path has no file name")?;
    let local = acquire_local(canon_dir.join(name));
    let file = fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(lock_path)
        .with_context(|| format!("opening {}", lock_path.display()))?;
    lock_file(&file).with_context(|| format!("locking {}", lock_path.display()))?;
    Ok(LockGuard {
        file: Some(file),
        _local: local,
    })
}

#[cfg(unix)]
fn lock_file(file: &File) -> std::io::Result<()> {
    use std::os::unix::io::AsRawFd;
    loop {
        // SAFETY: `file` is an open descriptor owned by this process.
        let rc = unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX) };
        if rc == 0 {
            return Ok(());
        }
        let err = std::io::Error::last_os_error();
        if err.kind() != std::io::ErrorKind::Interrupted {
            return Err(err);
        }
    }
}

#[cfg(unix)]
fn unlock_file(file: &File) {
    use std::os::unix::io::AsRawFd;
    // SAFETY: `file` is an open descriptor owned by this process.
    unsafe {
        libc::flock(file.as_raw_fd(), libc::LOCK_UN);
    }
}

#[cfg(windows)]
fn lock_file(file: &File) -> std::io::Result<()> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Foundation::HANDLE;
    use windows_sys::Win32::Storage::FileSystem::{LOCKFILE_EXCLUSIVE_LOCK, LockFileEx};
    use windows_sys::Win32::System::IO::OVERLAPPED;
    // SAFETY: `overlapped` is zero-initialized for a synchronous lock; `file` is a valid handle.
    let mut overlapped: OVERLAPPED = unsafe { std::mem::zeroed() };
    let ok = unsafe {
        LockFileEx(
            file.as_raw_handle() as HANDLE,
            LOCKFILE_EXCLUSIVE_LOCK,
            0,
            u32::MAX,
            u32::MAX,
            &mut overlapped,
        )
    };
    if ok == 0 {
        Err(std::io::Error::last_os_error())
    } else {
        Ok(())
    }
}

#[cfg(windows)]
fn unlock_file(file: &File) {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Foundation::HANDLE;
    use windows_sys::Win32::Storage::FileSystem::UnlockFileEx;
    use windows_sys::Win32::System::IO::OVERLAPPED;
    // SAFETY: `overlapped` is zero-initialized and matches the locked byte range.
    unsafe {
        let mut overlapped: OVERLAPPED = std::mem::zeroed();
        UnlockFileEx(
            file.as_raw_handle() as HANDLE,
            0,
            u32::MAX,
            u32::MAX,
            &mut overlapped,
        );
    }
}

/// Writes atomically, so a crash never leaves a half-written state file.
pub fn write<T: Serialize>(path: &Path, value: &T) -> Result<()> {
    let dir = path.parent().context("state path has no parent")?;
    fs::create_dir_all(dir).with_context(|| format!("creating {}", dir.display()))?;
    let tmp = unique_tmp(path, "tmp");
    let body = toml::to_string(value)?;
    if let Err(e) = fs::write(&tmp, body) {
        let _ = fs::remove_file(&tmp);
        return Err(e).with_context(|| format!("writing {}", tmp.display()));
    }
    if let Err(e) = fs::rename(&tmp, path) {
        let _ = fs::remove_file(&tmp);
        return Err(e).with_context(|| format!("writing {}", path.display()));
    }
    Ok(())
}

/// Like `write`, for secrets: the file (and the folder it's in) only this
/// user can open, from the moment it exists.
pub fn write_private<T: Serialize>(path: &Path, value: &T) -> Result<()> {
    let dir = path.parent().context("state path has no parent")?;
    fs::create_dir_all(dir).with_context(|| format!("creating {}", dir.display()))?;
    let tmp = unique_tmp(path, "tmp");
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
        fs::set_permissions(dir, fs::Permissions::from_mode(0o700))?;
        options.mode(0o600);
    }
    let body = toml::to_string(value)?;
    let mut file = options
        .open(&tmp)
        .with_context(|| format!("writing {}", tmp.display()))?;
    if let Err(e) = std::io::Write::write_all(&mut file, body.as_bytes()) {
        drop(file);
        let _ = fs::remove_file(&tmp);
        return Err(e).with_context(|| format!("writing {}", tmp.display()));
    }
    drop(file);
    if let Err(e) = fs::rename(&tmp, path) {
        let _ = fs::remove_file(&tmp);
        return Err(e).with_context(|| format!("writing {}", path.display()));
    }
    Ok(())
}

pub fn remove(path: &Path) -> Result<()> {
    match fs::remove_file(path) {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => {
            Err(e).with_context(|| format!("removing {}", path.display()))
        }
        _ => Ok(()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(Debug, Default, Serialize, Deserialize)]
    struct Counter {
        count: u64,
    }

    #[test]
    fn unique_tmp_generates_distinct_paths_and_concurrent_writes_succeed() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("counter.toml");
        assert_ne!(unique_tmp(&path, "tmp"), unique_tmp(&path, "tmp"));

        let lock_path = path.with_extension("toml.lock");
        std::thread::scope(|scope| {
            for _ in 0..8 {
                scope.spawn(|| {
                    for _ in 0..20 {
                        let _guard = lock(&lock_path).unwrap();
                        let mut c = read::<Counter>(&path).unwrap().unwrap_or_default();
                        c.count += 1;
                        write(&path, &c).unwrap();
                    }
                });
            }
        });
        assert_eq!(read::<Counter>(&path).unwrap().unwrap().count, 160);
    }
}
