use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Instant, SystemTime, UNIX_EPOCH};

const HASH_BUFFER_BYTES: usize = 1024 * 1024;
static NEXT_SEQ: AtomicU64 = AtomicU64::new(1);
static ACTIVE_AUTORECOVER_TEMPS: OnceLock<Mutex<HashSet<PathBuf>>> = OnceLock::new();

fn active_autorecover_temps() -> &'static Mutex<HashSet<PathBuf>> {
    ACTIVE_AUTORECOVER_TEMPS.get_or_init(|| Mutex::new(HashSet::new()))
}

pub fn is_active_autorecover_temp(path: &Path) -> bool {
    active_autorecover_temps()
        .lock()
        .map(|set| set.contains(path))
        .unwrap_or(false)
}

struct ActiveAutoRecoverTempGuard(PathBuf);

impl ActiveAutoRecoverTempGuard {
    fn register(path: PathBuf) -> Self {
        if let Ok(mut set) = active_autorecover_temps().lock() {
            set.insert(path.clone());
        }
        Self(path)
    }
}

impl Drop for ActiveAutoRecoverTempGuard {
    fn drop(&mut self) {
        if let Ok(mut set) = active_autorecover_temps().lock() {
            set.remove(&self.0);
        }
    }
}

pub(crate) fn sha256_finalize_hex(hasher: Sha256) -> String {
    let digest = hasher.finalize();
    let mut out = String::with_capacity(64);
    for b in digest {
        use std::fmt::Write;
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

pub fn hash_file_sha256(path: &Path) -> io::Result<String> {
    let mut file = File::open(path)?;
    let mut buf = vec![0u8; HASH_BUFFER_BYTES];
    let mut hasher = Sha256::new();
    loop {
        let n = file.read(&mut buf)?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(sha256_finalize_hex(hasher))
}

// ---------------------------------------------------------------------------
// Public API result & error types
// ---------------------------------------------------------------------------

/// Only diagnostic builds collect timings. Keep document identifiers and
/// contents out of the report, and never perform extra file I/O for it.
#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WriteTimings {
    #[serde(skip_serializing_if = "Option::is_none")]
    seed_ms: Option<f64>,
    write_and_hash_ms: f64,
    sync_ms: f64,
    backup_and_verify_ms: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    overlapped: Option<bool>,
    publish_ms: f64,
}

fn elapsed_ms(start: Instant) -> f64 {
    start.elapsed().as_secs_f64() * 1000.0
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AtomicWriteResult {
    #[serde(skip_serializing_if = "Option::is_none")]
    timings: Option<WriteTimings>,
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub revision: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub conflict: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub recovery_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

impl AtomicWriteResult {
    pub fn success(revision: String, timings: Option<WriteTimings>) -> Self {
        Self {
            timings,
            ok: true,
            code: None,
            revision: Some(revision),
            conflict: None,
            recovery_path: None,
            error: None,
        }
    }

    pub fn failure(err: AtomicWriteError) -> Self {
        let conflict = matches!(err, AtomicWriteError::Conflict(_));
        let code = err.code();
        let recovery_path = match &err {
            AtomicWriteError::RecoveryRequired { recovery_path, .. } => {
                Some(recovery_path.clone())
            }
            _ => None,
        };
        Self {
            timings: None,
            ok: false,
            code,
            revision: None,
            conflict: if conflict { Some(true) } else { None },
            recovery_path,
            error: Some(err.to_string()),
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AtomicWriteBeginResult {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub revision: Option<String>,
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub write_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub conflict: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

impl AtomicWriteBeginResult {
    pub fn success(write_id: String) -> Self {
        Self {
            ok: true,
            code: None,
            revision: None,
            write_id: Some(write_id),
            conflict: None,
            error: None,
        }
    }

    pub fn failure(err: AtomicWriteError) -> Self {
        let conflict = matches!(err, AtomicWriteError::Conflict(_));
        Self {
            ok: false,
            code: err.code(),
            revision: None,
            write_id: None,
            conflict: if conflict { Some(true) } else { None },
            error: Some(err.to_string()),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AtomicWriteError {
    SourceChanged,
    Conflict(String),
    ReadOnly(String),
    Locked(String),
    DiskFull(String),
    ConcurrentWrite(String),
    #[cfg_attr(not(any(unix, test)), allow(dead_code))]
    Unsupported(String),
    InvalidPayload(String),
    #[cfg_attr(not(any(windows, test)), allow(dead_code))]
    RecoveryRequired {
        message: String,
        recovery_path: String,
    },
    Io(String),
}

impl AtomicWriteError {
    pub fn code(&self) -> Option<&'static str> {
        match self {
            Self::SourceChanged => Some("SOURCE_CHANGED"),
            Self::Conflict(_) => Some("CONFLICT"),
            Self::DiskFull(_) => Some("ENOSPC"),
            Self::Locked(_) | Self::ConcurrentWrite(_) => Some("EBUSY"),
            Self::ReadOnly(_) => Some("EROFS"),
            Self::Unsupported(_) => Some("ENOTSUP"),
            _ => None,
        }
    }
}

impl std::fmt::Display for AtomicWriteError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::SourceChanged => f.write_str("Source PDF changed since opening"),
            Self::Conflict(m)
            | Self::ReadOnly(m)
            | Self::Locked(m)
            | Self::DiskFull(m)
            | Self::ConcurrentWrite(m)
            | Self::Unsupported(m)
            | Self::InvalidPayload(m)
            | Self::Io(m) => f.write_str(m),
            Self::RecoveryRequired { message, .. } => f.write_str(message),
        }
    }
}

impl std::error::Error for AtomicWriteError {}

fn classify_io_error(err: &io::Error, context: &str) -> AtomicWriteError {
    let raw = err.raw_os_error();
    #[cfg(unix)]
    {
        if raw == Some(libc::ENOSPC) || raw == Some(libc::EDQUOT) {
            return AtomicWriteError::DiskFull(format!(
                "{context}: no space left on device ({err})"
            ));
        }
        if raw == Some(libc::EROFS) {
            return AtomicWriteError::ReadOnly(format!("{context}: read-only filesystem ({err})"));
        }
        if raw == Some(libc::EBUSY) {
            return AtomicWriteError::Locked(format!(
                "{context}: file is busy or locked by another process ({err})"
            ));
        }
    }
    #[cfg(windows)]
    {
        if raw == Some(112) || raw == Some(39) {
            return AtomicWriteError::DiskFull(format!("{context}: disk is full ({err})"));
        }
        if raw == Some(32) || raw == Some(33) {
            return AtomicWriteError::Locked(format!(
                "{context}: file is locked by another process ({err})"
            ));
        }
    }
    if err.kind() == io::ErrorKind::StorageFull {
        return AtomicWriteError::DiskFull(format!("{context}: no space left on device ({err})"));
    }
    if err.kind() == io::ErrorKind::PermissionDenied
        || err.kind() == io::ErrorKind::ReadOnlyFilesystem
    {
        return AtomicWriteError::ReadOnly(format!("{context}: permission denied ({err})"));
    }
    AtomicWriteError::Io(format!("{context}: {err}"))
}

// ---------------------------------------------------------------------------
// Test hooks (compiled ONLY in #[cfg(test)])
// ---------------------------------------------------------------------------

#[cfg(test)]
#[derive(Default)]
struct TestHooks {
    overlap: bool,
    on_before_sync: Option<Box<dyn Fn() -> Result<(), AtomicWriteError> + Send + Sync>>,
    on_backup_staged: Option<Box<dyn Fn() + Send + Sync>>,
    on_before_write_chunk: Option<Box<dyn Fn() -> Result<(), AtomicWriteError> + Send + Sync>>,
    on_after_hash_before_backup: Option<Box<dyn Fn(&Path) + Send + Sync>>,
    on_before_backup_replace: Option<Box<dyn Fn(&Path, &Path) -> Result<(), AtomicWriteError> + Send + Sync>>,
    on_before_commit_rename: Option<Box<dyn Fn(&Path, &Path) -> Result<(), AtomicWriteError> + Send + Sync>>,
}

#[cfg(test)]
fn run_hook_before_write_chunk(hooks: Option<&TestHooks>) -> Result<(), AtomicWriteError> {
    if let Some(f) = hooks.and_then(|h| h.on_before_write_chunk.as_ref()) {
        f()?;
    }
    Ok(())
}

#[cfg(test)]
fn run_hook_after_hash_before_backup(hooks: Option<&TestHooks>, target: &Path) {
    if let Some(f) = hooks.and_then(|h| h.on_after_hash_before_backup.as_ref()) {
        f(target);
    }
}

#[cfg(test)]
fn run_hook_before_backup_replace(
    hooks: Option<&TestHooks>,
    src: &Path,
    dst: &Path,
) -> Result<(), AtomicWriteError> {
    if let Some(f) = hooks.and_then(|h| h.on_before_backup_replace.as_ref()) {
        f(src, dst)?;
    }
    Ok(())
}

#[cfg(test)]
fn run_hook_before_commit_rename(
    hooks: Option<&TestHooks>,
    src: &Path,
    dst: &Path,
) -> Result<(), AtomicWriteError> {
    if let Some(f) = hooks.and_then(|h| h.on_before_commit_rename.as_ref()) {
        f(src, dst)?;
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Per-target active write lock (RAII)
// ---------------------------------------------------------------------------

struct TargetWriteGuard {
    active: Arc<Mutex<HashSet<PathBuf>>>,
    key: PathBuf,
}

impl Drop for TargetWriteGuard {
    fn drop(&mut self) {
        if let Ok(mut set) = self.active.lock() {
            set.remove(&self.key);
        }
    }
}

fn unique_token(prefix: &str) -> String {
    let seq = NEXT_SEQ.fetch_add(1, Ordering::Relaxed);
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    format!("{prefix}-{}-{seq}-{nanos}", std::process::id())
}

fn target_parent(path: &Path) -> PathBuf {
    match path.parent() {
        Some(p) if !p.as_os_str().is_empty() => p.to_path_buf(),
        _ => PathBuf::from("."),
    }
}

#[cfg(windows)]
#[derive(Clone, Copy, PartialEq, Eq)]
struct WinFileIdentity {
    volume_serial: u32,
    file_index_high: u32,
    file_index_low: u32,
    creation_time_low: u32,
    creation_time_high: u32,
    last_write_time_low: u32,
    last_write_time_high: u32,
}

#[cfg(unix)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct DirIdentity {
    dev: u64,
    ino: u64,
}

#[cfg(windows)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct WinDirIdentity {
    volume_serial: u32,
    file_index_high: u32,
    file_index_low: u32,
}

#[cfg(windows)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct DirIdentity(Option<WinDirIdentity>);

impl DirIdentity {
    fn to_state_string(self) -> String {
        #[cfg(unix)]
        {
            format!("{}:{}", self.dev, self.ino)
        }
        #[cfg(windows)]
        {
            match self.0 {
                Some(w) => format!(
                    "{}:{}:{}",
                    w.volume_serial, w.file_index_high, w.file_index_low
                ),
                None => "none".to_string(),
            }
        }
    }
}

fn capture_dir_identity(dir: &Path) -> Result<DirIdentity, AtomicWriteError> {
    let meta = fs::metadata(dir)
        .map_err(|e| classify_io_error(&e, "Failed to inspect destination folder"))?;
    if !meta.is_dir() {
        return Err(AtomicWriteError::Io(
            "Destination parent path is not a directory".to_string(),
        ));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        Ok(DirIdentity {
            dev: meta.dev(),
            ino: meta.ino(),
        })
    }
    #[cfg(windows)]
    {
        let dir_w = to_wide_null(dir);
        let handle = unsafe {
            CreateFileW(
                dir_w.as_ptr(),
                FILE_READ_ATTRIBUTES,
                FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                std::ptr::null(),
                OPEN_EXISTING,
                FILE_FLAG_BACKUP_SEMANTICS,
                std::ptr::null_mut(),
            )
        };
        if handle == INVALID_HANDLE_VALUE || handle.is_null() {
            return Ok(DirIdentity(None));
        }
        let _guard = HandleGuard(handle);
        let mut info = std::mem::MaybeUninit::<ByHandleFileInformation>::zeroed();
        let ok = unsafe { GetFileInformationByHandle(handle, info.as_mut_ptr()) };
        if ok == 0 {
            return Ok(DirIdentity(None));
        }
        let b = unsafe { info.assume_init() };
        Ok(DirIdentity(Some(WinDirIdentity {
            volume_serial: b.dw_volume_serial_number,
            file_index_high: b.n_file_index_high,
            file_index_low: b.n_file_index_low,
        })))
    }
}

fn encode_path_for_state(path: &Path) -> String {
    let normalized = lock_key_for_path(path);
    if let Some(s) = normalized.to_str() {
        return s.to_string();
    }
    #[cfg(unix)]
    {
        use std::fmt::Write as _;
        use std::os::unix::ffi::OsStrExt;
        let bytes = normalized.as_os_str().as_bytes();
        let mut out = String::with_capacity(5 + bytes.len() * 2);
        out.push_str("\0hex:");
        for &b in bytes {
            let _ = write!(&mut out, "{b:02x}");
        }
        out
    }
    #[cfg(windows)]
    {
        use std::fmt::Write as _;
        use std::os::windows::ffi::OsStrExt;
        let mut out = String::from("\0w16:");
        for u in normalized.as_os_str().encode_wide() {
            let _ = write!(&mut out, "{u:04x}");
        }
        out
    }
}

fn anchor_requested_path(path: &Path) -> Result<PathBuf, AtomicWriteError> {
    if path.as_os_str().is_empty() {
        return Err(AtomicWriteError::Io("Invalid empty PDF path".to_string()));
    }
    if path.is_absolute() {
        Ok(path.to_path_buf())
    } else {
        let cwd = std::env::current_dir()
            .map_err(|e| classify_io_error(&e, "Failed to resolve working directory"))?;
        Ok(cwd.join(path))
    }
}

fn resolve_nonexistent_path(
    requested_path: &Path,
    missing_parent_is_conflict: bool,
) -> Result<(PathBuf, DirIdentity), AtomicWriteError> {
    let file_name = requested_path
        .file_name()
        .ok_or_else(|| AtomicWriteError::Io("Target PDF path has no file name".to_string()))?;
    let parent = target_parent(requested_path);
    let canon_parent = fs::canonicalize(&parent).map_err(|e| {
        if missing_parent_is_conflict && e.kind() == io::ErrorKind::NotFound {
            AtomicWriteError::Conflict(
                "Destination folder was moved or deleted after it was selected".to_string(),
            )
        } else {
            classify_io_error(&e, "Destination folder does not exist")
        }
    })?;
    let parent_id = capture_dir_identity(&canon_parent)?;
    Ok((canon_parent.join(file_name), parent_id))
}

#[derive(Clone, Copy)]
struct FileSnapshot {
    len: u64,
    modified: Option<SystemTime>,
    #[cfg(unix)]
    dev: u64,
    #[cfg(unix)]
    ino: u64,
    #[cfg(unix)]
    ctime: i64,
    #[cfg(unix)]
    ctime_nsec: i64,
    #[cfg(windows)]
    win_id: Option<WinFileIdentity>,
}

impl FileSnapshot {
    fn capture(path: &Path, meta: &fs::Metadata) -> Result<Self, AtomicWriteError> {
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            let _ = path;
            Ok(Self {
                len: meta.len(),
                modified: meta.modified().ok(),
                dev: meta.dev(),
                ino: meta.ino(),
                ctime: meta.ctime(),
                ctime_nsec: meta.ctime_nsec(),
            })
        }
        #[cfg(windows)]
        {
            use std::os::windows::io::AsRawHandle;
            let file = File::open(path)
                .map_err(|e| classify_io_error(&e, "Failed to inspect target PDF identity"))?;
            let mut info = std::mem::MaybeUninit::<ByHandleFileInformation>::zeroed();
            let ok = unsafe {
                GetFileInformationByHandle(
                    file.as_raw_handle() as *mut core::ffi::c_void,
                    info.as_mut_ptr(),
                )
            };
            let win_id = if ok != 0 {
                let b = unsafe { info.assume_init() };
                Some(WinFileIdentity {
                    volume_serial: b.dw_volume_serial_number,
                    file_index_high: b.n_file_index_high,
                    file_index_low: b.n_file_index_low,
                    creation_time_low: b.ft_creation_time.dw_low_date_time,
                    creation_time_high: b.ft_creation_time.dw_high_date_time,
                    last_write_time_low: b.ft_last_write_time.dw_low_date_time,
                    last_write_time_high: b.ft_last_write_time.dw_high_date_time,
                })
            } else {
                None
            };
            Ok(Self {
                len: meta.len(),
                modified: meta.modified().ok(),
                win_id,
            })
        }
    }

    fn matches_strict(&self, other: &Self) -> bool {
        if self.len != other.len || self.modified != other.modified {
            return false;
        }
        #[cfg(unix)]
        if self.dev != other.dev
            || self.ino != other.ino
            || self.ctime != other.ctime
            || self.ctime_nsec != other.ctime_nsec
        {
            return false;
        }
        #[cfg(windows)]
        if self.win_id != other.win_id {
            return false;
        }
        true
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DestinationState {
    pub existed: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub revision: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub size: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub modified_secs: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub modified_nanos: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unix_dev: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unix_ino: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unix_ctime: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unix_ctime_nsec: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub win_volume_serial: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub win_file_index_high: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub win_file_index_low: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub win_creation_time_low: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub win_creation_time_high: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub win_last_write_time_low: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub win_last_write_time_high: Option<u32>,
}

impl DestinationState {
    fn nonexistent(target: String, parent: String) -> Self {
        Self {
            existed: false,
            target: Some(target),
            parent: Some(parent),
            revision: None,
            size: None,
            modified_secs: None,
            modified_nanos: None,
            unix_dev: None,
            unix_ino: None,
            unix_ctime: None,
            unix_ctime_nsec: None,
            win_volume_serial: None,
            win_file_index_high: None,
            win_file_index_low: None,
            win_creation_time_low: None,
            win_creation_time_high: None,
            win_last_write_time_low: None,
            win_last_write_time_high: None,
        }
    }
}

fn system_time_to_parts(t: Option<SystemTime>) -> (Option<String>, Option<u32>) {
    let Some(t) = t else {
        return (None, None);
    };
    match t.duration_since(UNIX_EPOCH) {
        Ok(d) => (Some(d.as_secs().to_string()), Some(d.subsec_nanos())),
        Err(err) => {
            let d = err.duration();
            let secs = -(d.as_secs() as i128);
            (Some(secs.to_string()), Some(d.subsec_nanos()))
        }
    }
}

fn parts_to_system_time(
    secs: Option<&str>,
    nanos: Option<u32>,
) -> Result<Option<SystemTime>, AtomicWriteError> {
    let (Some(secs_str), Some(nanos)) = (secs, nanos) else {
        return Ok(None);
    };
    let parsed: i128 = secs_str.parse().map_err(|_| {
        AtomicWriteError::InvalidPayload("Invalid destination modified timestamp".to_string())
    })?;
    if parsed >= 0 {
        let d = std::time::Duration::new(parsed as u64, nanos);
        Ok(UNIX_EPOCH.checked_add(d))
    } else {
        let d = std::time::Duration::new((-parsed) as u64, nanos);
        Ok(UNIX_EPOCH.checked_sub(d))
    }
}

impl FileSnapshot {
    fn to_destination_state(
        self,
        revision: String,
        target: String,
        parent: String,
    ) -> DestinationState {
        let (modified_secs, modified_nanos) = system_time_to_parts(self.modified);
        #[cfg(unix)]
        {
            DestinationState {
                existed: true,
                target: Some(target),
                parent: Some(parent),
                revision: Some(revision),
                size: Some(self.len.to_string()),
                modified_secs,
                modified_nanos,
                unix_dev: Some(self.dev.to_string()),
                unix_ino: Some(self.ino.to_string()),
                unix_ctime: Some(self.ctime.to_string()),
                unix_ctime_nsec: Some(self.ctime_nsec.to_string()),
                win_volume_serial: None,
                win_file_index_high: None,
                win_file_index_low: None,
                win_creation_time_low: None,
                win_creation_time_high: None,
                win_last_write_time_low: None,
                win_last_write_time_high: None,
            }
        }
        #[cfg(windows)]
        {
            let wid = self.win_id;
            DestinationState {
                existed: true,
                target: Some(target),
                parent: Some(parent),
                revision: Some(revision),
                size: Some(self.len.to_string()),
                modified_secs,
                modified_nanos,
                unix_dev: None,
                unix_ino: None,
                unix_ctime: None,
                unix_ctime_nsec: None,
                win_volume_serial: wid.map(|w| w.volume_serial),
                win_file_index_high: wid.map(|w| w.file_index_high),
                win_file_index_low: wid.map(|w| w.file_index_low),
                win_creation_time_low: wid.map(|w| w.creation_time_low),
                win_creation_time_high: wid.map(|w| w.creation_time_high),
                win_last_write_time_low: wid.map(|w| w.last_write_time_low),
                win_last_write_time_high: wid.map(|w| w.last_write_time_high),
            }
        }
    }

    fn from_destination_state(state: &DestinationState) -> Result<Self, AtomicWriteError> {
        let len: u64 = state
            .size
            .as_deref()
            .ok_or_else(|| {
                AtomicWriteError::InvalidPayload("Missing destination size in state".to_string())
            })?
            .parse()
            .map_err(|_| {
                AtomicWriteError::InvalidPayload("Invalid destination size in state".to_string())
            })?;
        let modified = parts_to_system_time(state.modified_secs.as_deref(), state.modified_nanos)?;
        #[cfg(unix)]
        {
            let dev: u64 = state
                .unix_dev
                .as_deref()
                .ok_or_else(|| {
                    AtomicWriteError::InvalidPayload("Missing unix_dev in destination state".to_string())
                })?
                .parse()
                .map_err(|_| {
                    AtomicWriteError::InvalidPayload("Invalid unix_dev in destination state".to_string())
                })?;
            let ino: u64 = state
                .unix_ino
                .as_deref()
                .ok_or_else(|| {
                    AtomicWriteError::InvalidPayload("Missing unix_ino in destination state".to_string())
                })?
                .parse()
                .map_err(|_| {
                    AtomicWriteError::InvalidPayload("Invalid unix_ino in destination state".to_string())
                })?;
            let ctime: i64 = state
                .unix_ctime
                .as_deref()
                .ok_or_else(|| {
                    AtomicWriteError::InvalidPayload(
                        "Missing unix_ctime in destination state".to_string(),
                    )
                })?
                .parse()
                .map_err(|_| {
                    AtomicWriteError::InvalidPayload(
                        "Invalid unix_ctime in destination state".to_string(),
                    )
                })?;
            let ctime_nsec: i64 = state
                .unix_ctime_nsec
                .as_deref()
                .ok_or_else(|| {
                    AtomicWriteError::InvalidPayload("Missing unix_ctime_nsec in destination state".to_string())
                })?
                .parse()
                .map_err(|_| {
                    AtomicWriteError::InvalidPayload("Invalid unix_ctime_nsec in destination state".to_string())
                })?;
            Ok(Self {
                len,
                modified,
                dev,
                ino,
                ctime,
                ctime_nsec,
            })
        }
        #[cfg(windows)]
        {
            let win_id = match (
                state.win_volume_serial,
                state.win_file_index_high,
                state.win_file_index_low,
                state.win_creation_time_low,
                state.win_creation_time_high,
                state.win_last_write_time_low,
                state.win_last_write_time_high,
            ) {
                (Some(vs), Some(fih), Some(fil), Some(ctl), Some(cth), Some(lwl), Some(lwh)) => {
                    Some(WinFileIdentity {
                        volume_serial: vs,
                        file_index_high: fih,
                        file_index_low: fil,
                        creation_time_low: ctl,
                        creation_time_high: cth,
                        last_write_time_low: lwl,
                        last_write_time_high: lwh,
                    })
                }
                _ => None,
            };
            Ok(Self {
                len,
                modified,
                win_id,
            })
        }
    }
}

/// Captures the destination's existence, identity, metadata, and (when it
/// already exists) SHA-256 revision right when the user picks a Save As target.
pub fn capture_destination_state(path: &Path) -> Result<DestinationState, AtomicWriteError> {
    let requested_path = anchor_requested_path(path)?;
    match fs::symlink_metadata(&requested_path) {
        Ok(_) => {
            let real = fs::canonicalize(&requested_path)
                .map_err(|e| classify_io_error(&e, "Failed to resolve destination PDF path"))?;
            let meta = fs::metadata(&real)
                .map_err(|e| classify_io_error(&e, "Failed to inspect destination PDF"))?;
            if !meta.is_file() {
                return Err(AtomicWriteError::Io(
                    "Expected a regular PDF file".to_string(),
                ));
            }
            if meta.permissions().readonly() {
                return Err(AtomicWriteError::ReadOnly(
                    "Target PDF is read-only and cannot be overwritten".to_string(),
                ));
            }
            // Non-truncating probe so locked/exclusively-opened files fail at selection time
            // before expensive PDF preparation begins.
            match OpenOptions::new().write(true).open(&real) {
                Ok(probe) => drop(probe),
                Err(e) => return Err(classify_io_error(&e, "Target PDF is not writable")),
            }
            let parent_id = capture_dir_identity(&target_parent(&real))?;
            let snapshot = FileSnapshot::capture(&real, &meta)?;
            let revision = hash_file_sha256(&real).map_err(|e| {
                classify_io_error(&e, "Failed to hash destination PDF at selection time")
            })?;
            verify_target_unchanged(&requested_path, &real, &parent_id, &snapshot, None, false)?;
            Ok(snapshot.to_destination_state(
                revision,
                encode_path_for_state(&real),
                parent_id.to_state_string(),
            ))
        }
        Err(err) if err.kind() == io::ErrorKind::NotFound => {
            let (resolved_target, parent_id) = resolve_nonexistent_path(&requested_path, false)?;
            verify_nonexistent_target_unchanged(&requested_path, &resolved_target, &parent_id)?;
            Ok(DestinationState::nonexistent(
                encode_path_for_state(&resolved_target),
                parent_id.to_state_string(),
            ))
        }
        Err(err) => Err(classify_io_error(&err, "Failed to inspect destination PDF")),
    }
}

struct ResolvedTarget {
    requested_path: PathBuf,
    target: PathBuf,
    parent_id: DirIdentity,
    existing: bool,
    initial_snapshot: Option<FileSnapshot>,
    initial_revision: Option<String>,
    _guard: TargetWriteGuard,
}

#[cfg(windows)]
#[repr(C)]
struct WinFileTime {
    dw_low_date_time: u32,
    dw_high_date_time: u32,
}

#[cfg(windows)]
#[repr(C)]
struct ByHandleFileInformation {
    dw_file_attributes: u32,
    ft_creation_time: WinFileTime,
    ft_last_access_time: WinFileTime,
    ft_last_write_time: WinFileTime,
    dw_volume_serial_number: u32,
    n_file_size_high: u32,
    n_file_size_low: u32,
    n_number_of_links: u32,
    n_file_index_high: u32,
    n_file_index_low: u32,
}

#[cfg(windows)]
const TOKEN_QUERY: u32 = 0x0008;
#[cfg(windows)]
const TOKEN_USER_CLASS: u32 = 1;
#[cfg(windows)]
const SDDL_REVISION_1: u32 = 1;
#[cfg(windows)]
const GENERIC_READ: u32 = 0x8000_0000;
#[cfg(windows)]
const GENERIC_WRITE: u32 = 0x4000_0000;
#[cfg(windows)]
const FILE_READ_ATTRIBUTES: u32 = 0x0080;
#[cfg(windows)]
const FILE_SHARE_READ: u32 = 0x0000_0001;
#[cfg(windows)]
const FILE_SHARE_WRITE: u32 = 0x0000_0002;
#[cfg(windows)]
const FILE_SHARE_DELETE: u32 = 0x0000_0004;
#[cfg(windows)]
const CREATE_NEW: u32 = 1;
#[cfg(windows)]
const OPEN_EXISTING: u32 = 3;
#[cfg(windows)]
const FILE_ATTRIBUTE_NORMAL: u32 = 0x0000_0080;
#[cfg(windows)]
const FILE_FLAG_BACKUP_SEMANTICS: u32 = 0x0200_0000;
#[cfg(windows)]
const INVALID_HANDLE_VALUE: *mut core::ffi::c_void = (-1isize) as *mut core::ffi::c_void;
#[cfg(windows)]
const ERROR_INSUFFICIENT_BUFFER: i32 = 122;
#[cfg(windows)]
const ERROR_UNABLE_TO_REMOVE_REPLACED: i32 = 1175;
#[cfg(windows)]
const ERROR_UNABLE_TO_MOVE_REPLACEMENT: i32 = 1176;
#[cfg(windows)]
const ERROR_UNABLE_TO_MOVE_REPLACEMENT_2: i32 = 1177;

#[cfg(windows)]
#[repr(C)]
struct SecurityAttributes {
    n_length: u32,
    lp_security_descriptor: *mut core::ffi::c_void,
    b_inherit_handle: i32,
}

#[cfg(windows)]
#[repr(C)]
struct SidAndAttributes {
    sid: *mut core::ffi::c_void,
    attributes: u32,
}

#[cfg(windows)]
#[repr(C)]
struct TokenUser {
    user: SidAndAttributes,
}

#[cfg(windows)]
#[link(name = "kernel32")]
extern "system" {
    fn GetCurrentProcess() -> *mut core::ffi::c_void;
    fn CloseHandle(h_object: *mut core::ffi::c_void) -> i32;
    fn LocalFree(h_mem: *mut core::ffi::c_void) -> *mut core::ffi::c_void;
    fn CreateFileW(
        lp_file_name: *const u16,
        dw_desired_access: u32,
        dw_share_mode: u32,
        lp_security_attributes: *const SecurityAttributes,
        dw_creation_disposition: u32,
        dw_flags_and_attributes: u32,
        h_template_file: *mut core::ffi::c_void,
    ) -> *mut core::ffi::c_void;
    fn GetFileInformationByHandle(
        h_file: *mut core::ffi::c_void,
        lp_file_information: *mut ByHandleFileInformation,
    ) -> i32;
    fn MoveFileExW(
        lp_existing_file_name: *const u16,
        lp_new_file_name: *const u16,
        dw_flags: u32,
    ) -> i32;
    fn ReplaceFileW(
        lp_replaced_file_name: *const u16,
        lp_replacement_file_name: *const u16,
        lp_backup_file_name: *const u16,
        dw_replace_flags: u32,
        lp_exclude: *mut core::ffi::c_void,
        lp_reserved: *mut core::ffi::c_void,
    ) -> i32;
}

#[cfg(windows)]
#[link(name = "advapi32")]
extern "system" {
    fn OpenProcessToken(
        process_handle: *mut core::ffi::c_void,
        desired_access: u32,
        token_handle: *mut *mut core::ffi::c_void,
    ) -> i32;
    fn GetTokenInformation(
        token_handle: *mut core::ffi::c_void,
        token_information_class: u32,
        token_information: *mut core::ffi::c_void,
        token_information_length: u32,
        return_length: *mut u32,
    ) -> i32;
    fn ConvertSidToStringSidW(
        sid: *mut core::ffi::c_void,
        string_sid: *mut *mut u16,
    ) -> i32;
    fn ConvertStringSecurityDescriptorToSecurityDescriptorW(
        string_security_descriptor: *const u16,
        string_sd_revision: u32,
        security_descriptor: *mut *mut core::ffi::c_void,
        security_descriptor_size: *mut u32,
    ) -> i32;
}

#[cfg(windows)]
struct HandleGuard(*mut core::ffi::c_void);

#[cfg(windows)]
impl Drop for HandleGuard {
    fn drop(&mut self) {
        if !self.0.is_null() && self.0 != INVALID_HANDLE_VALUE {
            unsafe {
                CloseHandle(self.0);
            }
        }
    }
}

#[cfg(windows)]
struct LocalFreeGuard(*mut core::ffi::c_void);

#[cfg(windows)]
impl Drop for LocalFreeGuard {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe {
                LocalFree(self.0);
            }
        }
    }
}

/// Builds a protected, owner-only Windows security descriptor (`D:P(A;;FA;;;{sid})`)
/// blocking parent-folder ACL inheritance for temporary and backup PDF files.
#[cfg(windows)]
fn build_owner_only_security_descriptor() -> Result<LocalFreeGuard, AtomicWriteError> {
    let mut token_raw: *mut core::ffi::c_void = std::ptr::null_mut();
    let ok = unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token_raw) };
    if ok == 0 || token_raw.is_null() {
        return Err(AtomicWriteError::ReadOnly(format!(
            "Failed to open process token for owner-only ACL ({})",
            io::Error::last_os_error()
        )));
    }
    let _token = HandleGuard(token_raw);

    let mut needed: u32 = 0;
    let first = unsafe {
        GetTokenInformation(token_raw, TOKEN_USER_CLASS, std::ptr::null_mut(), 0, &mut needed)
    };
    let last_err = io::Error::last_os_error();
    if first != 0 || last_err.raw_os_error() != Some(ERROR_INSUFFICIENT_BUFFER) || needed == 0 {
        return Err(AtomicWriteError::ReadOnly(format!(
            "Failed to query token user size for owner-only ACL ({last_err})"
        )));
    }

    let mut buf = vec![0u64; (needed as usize + 7) / 8];
    let ok = unsafe {
        GetTokenInformation(
            token_raw,
            TOKEN_USER_CLASS,
            buf.as_mut_ptr().cast(),
            needed,
            &mut needed,
        )
    };
    if ok == 0 {
        return Err(AtomicWriteError::ReadOnly(format!(
            "Failed to read token user for owner-only ACL ({})",
            io::Error::last_os_error()
        )));
    }

    let token_user = unsafe { &*(buf.as_ptr() as *const TokenUser) };
    let mut sid_w_ptr: *mut u16 = std::ptr::null_mut();
    let ok = unsafe { ConvertSidToStringSidW(token_user.user.sid, &mut sid_w_ptr) };
    if ok == 0 || sid_w_ptr.is_null() {
        return Err(AtomicWriteError::ReadOnly(format!(
            "Failed to format user SID for owner-only ACL ({})",
            io::Error::last_os_error()
        )));
    }
    let _sid_guard = LocalFreeGuard(sid_w_ptr.cast());

    let mut sid_len = 0usize;
    unsafe {
        while *sid_w_ptr.add(sid_len) != 0 {
            sid_len += 1;
        }
    }
    let sid_slice = unsafe { std::slice::from_raw_parts(sid_w_ptr, sid_len) };
    let sid_str = String::from_utf16_lossy(sid_slice);

    let sddl = format!("D:P(A;;FA;;;{sid_str})");
    let sddl_w: Vec<u16> = sddl.encode_utf16().chain(std::iter::once(0)).collect();
    let mut sd_raw: *mut core::ffi::c_void = std::ptr::null_mut();
    let ok = unsafe {
        ConvertStringSecurityDescriptorToSecurityDescriptorW(
            sddl_w.as_ptr(),
            SDDL_REVISION_1,
            &mut sd_raw,
            std::ptr::null_mut(),
        )
    };
    if ok == 0 || sd_raw.is_null() {
        return Err(AtomicWriteError::ReadOnly(format!(
            "Failed to create owner-only security descriptor ({})",
            io::Error::last_os_error()
        )));
    }
    Ok(LocalFreeGuard(sd_raw))
}

#[cfg(windows)]
fn to_wide_null(path: &Path) -> Vec<u16> {
    use std::os::windows::ffi::OsStrExt;
    path.as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect()
}

fn normalized_nonexistent_path(path: &Path) -> Option<PathBuf> {
    let name = path.file_name()?;
    let parent = target_parent(path);
    let canon_parent = fs::canonicalize(&parent).ok()?;
    #[cfg(windows)]
    let normalized_name = name.to_string_lossy().to_lowercase();
    #[cfg(not(windows))]
    let normalized_name = name.to_os_string();
    #[cfg(windows)]
    let normalized_parent = PathBuf::from(canon_parent.to_string_lossy().to_lowercase());
    #[cfg(not(windows))]
    let normalized_parent = canon_parent;
    Some(normalized_parent.join(normalized_name))
}

/// Compares true OS file identity across symlinks, aliases, junctions, case
/// variations, and hard links. Falls back to canonical parent + filename when
/// one or both paths do not yet exist.
pub fn paths_refer_to_same_file(path_a: &Path, path_b: &Path) -> Result<bool, AtomicWriteError> {
    if path_a.as_os_str().is_empty() || path_b.as_os_str().is_empty() {
        return Ok(false);
    }

    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if let (Ok(meta_a), Ok(meta_b)) = (fs::metadata(path_a), fs::metadata(path_b)) {
            return Ok(meta_a.dev() == meta_b.dev() && meta_a.ino() == meta_b.ino());
        }
    }

    #[cfg(windows)]
    {
        use std::os::windows::io::AsRawHandle;
        if let (Ok(file_a), Ok(file_b)) = (File::open(path_a), File::open(path_b)) {
            let mut info_a = std::mem::MaybeUninit::<ByHandleFileInformation>::zeroed();
            let mut info_b = std::mem::MaybeUninit::<ByHandleFileInformation>::zeroed();
            let ok_a = unsafe {
                GetFileInformationByHandle(
                    file_a.as_raw_handle() as *mut core::ffi::c_void,
                    info_a.as_mut_ptr(),
                )
            };
            let ok_b = unsafe {
                GetFileInformationByHandle(
                    file_b.as_raw_handle() as *mut core::ffi::c_void,
                    info_b.as_mut_ptr(),
                )
            };
            if ok_a != 0 && ok_b != 0 {
                let a = unsafe { info_a.assume_init() };
                let b = unsafe { info_b.assume_init() };
                return Ok(a.dw_volume_serial_number == b.dw_volume_serial_number
                    && a.n_file_index_high == b.n_file_index_high
                    && a.n_file_index_low == b.n_file_index_low);
            }
        }
    }

    match (normalized_nonexistent_path(path_a), normalized_nonexistent_path(path_b)) {
        (Some(a), Some(b)) => Ok(a == b),
        _ => Ok(false),
    }
}

fn lock_key_for_path(path: &Path) -> PathBuf {
    #[cfg(windows)]
    {
        return PathBuf::from(path.to_string_lossy().to_lowercase());
    }
    #[cfg(not(windows))]
    {
        path.to_path_buf()
    }
}

fn resolve_and_lock_target(
    active: &Arc<Mutex<HashSet<PathBuf>>>,
    path: &Path,
    expected_revision: Option<&str>,
    destination_state: Option<&DestinationState>,
) -> Result<ResolvedTarget, AtomicWriteError> {
    let requested_path = anchor_requested_path(path)?;

    let (target, parent_id, existing, target_meta) = match fs::symlink_metadata(&requested_path) {
        Ok(_) => {
            let real = fs::canonicalize(&requested_path).map_err(|e| {
                if e.kind() == io::ErrorKind::NotFound
                    && (expected_revision.is_some() || destination_state.is_some())
                {
                    AtomicWriteError::Conflict(
                        "Destination symlink target is missing or was moved".to_string(),
                    )
                } else {
                    classify_io_error(&e, "Failed to resolve target PDF path")
                }
            })?;
            let meta = fs::metadata(&real)
                .map_err(|e| classify_io_error(&e, "Failed to inspect target PDF"))?;
            if !meta.is_file() {
                return Err(AtomicWriteError::Io("Expected a regular PDF file".to_string()));
            }
            let parent_id = capture_dir_identity(&target_parent(&real))?;
            (real, parent_id, true, Some(meta))
        }
        Err(err) if err.kind() == io::ErrorKind::NotFound => {
            if expected_revision.is_some() {
                return Err(AtomicWriteError::Conflict(
                    "Original PDF is missing or was moved".to_string(),
                ));
            }
            if destination_state.is_some_and(|ds| ds.existed) {
                return Err(AtomicWriteError::Conflict(
                    "Destination PDF was moved or deleted after it was selected".to_string(),
                ));
            }
            let (resolved_target, parent_id) =
                resolve_nonexistent_path(&requested_path, destination_state.is_some())?;
            (resolved_target, parent_id, false, None)
        }
        Err(err) => return Err(classify_io_error(&err, "Failed to inspect target PDF")),
    };

    if existing && destination_state.is_some_and(|ds| !ds.existed) {
        return Err(AtomicWriteError::Conflict(
            "Destination PDF was created after it was selected".to_string(),
        ));
    }

    if let Some(ds) = destination_state {
        let expected_target = ds.target.as_deref().ok_or_else(|| {
            AtomicWriteError::InvalidPayload("Missing destination target in state".to_string())
        })?;
        if encode_path_for_state(&target) != expected_target {
            return Err(AtomicWriteError::Conflict(
                "Destination path changed or symlink was repointed after it was selected"
                    .to_string(),
            ));
        }
        let expected_parent = ds.parent.as_deref().ok_or_else(|| {
            AtomicWriteError::InvalidPayload("Missing destination parent in state".to_string())
        })?;
        if parent_id.to_state_string() != expected_parent {
            return Err(AtomicWriteError::Conflict(
                "Destination folder changed after it was selected".to_string(),
            ));
        }
    }

    let key = lock_key_for_path(&target);
    {
        let mut set = active
            .lock()
            .map_err(|_| AtomicWriteError::Io("Write lock poisoned".to_string()))?;
        if set.contains(&key) {
            return Err(AtomicWriteError::ConcurrentWrite(
                "Another save is already in progress for this file".to_string(),
            ));
        }
        set.insert(key.clone());
    }
    let guard = TargetWriteGuard {
        active: Arc::clone(active),
        key,
    };

    let mut initial_snapshot = None;
    let mut initial_revision = None;

    if let Some(meta) = target_meta {
        if meta.permissions().readonly() {
            return Err(AtomicWriteError::ReadOnly(
                "Target PDF is read-only and cannot be overwritten".to_string(),
            ));
        }
        // Verify writability (and on Windows, check exclusive locks / NTFS ACLs) without truncating.
        match OpenOptions::new().write(true).open(&target) {
            Ok(probe) => drop(probe),
            Err(err) => return Err(classify_io_error(&err, "Target PDF is not writable")),
        }
        let current_snap = FileSnapshot::capture(&target, &meta)?;
        if let Some(ds) = destination_state {
            let expected_snap = FileSnapshot::from_destination_state(ds)?;
            if !expected_snap.matches_strict(&current_snap) {
                return Err(AtomicWriteError::Conflict(
                    "Destination PDF changed after it was selected".to_string(),
                ));
            }
            let expected_rev = ds
                .revision
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| {
                    AtomicWriteError::InvalidPayload(
                        "Missing destination revision in state".to_string(),
                    )
                })?
                .to_string();
            // Reuse selection-time snapshot & SHA-256 without re-reading the whole file;
            // backup verification at commit() hashes the file during the single copy pass.
            initial_snapshot = Some(expected_snap);
            initial_revision = Some(expected_rev);
        } else {
            initial_snapshot = Some(current_snap);
            if expected_revision.is_none() {
                initial_revision = Some(hash_file_sha256(&target).map_err(|e| {
                    classify_io_error(&e, "Failed to hash existing destination PDF at save start")
                })?);
            }
        }
    }

    Ok(ResolvedTarget {
        requested_path,
        target,
        parent_id,
        existing,
        initial_snapshot,
        initial_revision,
        _guard: guard,
    })
}

fn open_temp_file(temp_path: &Path) -> Result<File, AtomicWriteError> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(temp_path)
            .map_err(|e| classify_io_error(&e, "Failed to create temporary PDF file"))
    }
    #[cfg(windows)]
    {
        use std::os::windows::io::{FromRawHandle, RawHandle};
        let sd = build_owner_only_security_descriptor()?;
        let sa = SecurityAttributes {
            n_length: std::mem::size_of::<SecurityAttributes>() as u32,
            lp_security_descriptor: sd.0,
            b_inherit_handle: 0,
        };
        let path_w = to_wide_null(temp_path);
        // dwShareMode = 0 prevents any other process from reading or modifying
        // the temporary/backup file while it is being staged.
        let handle = unsafe {
            CreateFileW(
                path_w.as_ptr(),
                GENERIC_READ | GENERIC_WRITE,
                0,
                &sa,
                CREATE_NEW,
                FILE_ATTRIBUTE_NORMAL,
                std::ptr::null_mut(),
            )
        };
        if handle == INVALID_HANDLE_VALUE || handle.is_null() {
            let err = io::Error::last_os_error();
            return Err(classify_io_error(&err, "Failed to create temporary PDF file"));
        }
        Ok(unsafe { File::from_raw_handle(handle as RawHandle) })
    }
}

#[cfg(unix)]
fn best_effort_sync_dir(dir: &Path) {
    if let Ok(d) = File::open(dir) {
        let _ = d.sync_all();
    }
}

#[cfg(not(unix))]
fn best_effort_sync_dir(_dir: &Path) {}

fn verify_target_unchanged(
    requested_path: &Path,
    target: &Path,
    expected_parent_id: &DirIdentity,
    expected: &FileSnapshot,
    expected_revision: Option<&str>,
    rehash: bool,
) -> Result<(), AtomicWriteError> {
    match fs::symlink_metadata(requested_path) {
        Ok(_) => {}
        Err(err) if err.kind() == io::ErrorKind::NotFound => {
            return Err(AtomicWriteError::Conflict(
                "PDF was moved or deleted during save".to_string(),
            ));
        }
        Err(err) => {
            return Err(classify_io_error(
                &err,
                "Failed to re-inspect requested PDF path before replace",
            ));
        }
    }
    let current_real = match fs::canonicalize(requested_path) {
        Ok(real) => real,
        Err(err) if err.kind() == io::ErrorKind::NotFound => {
            return Err(AtomicWriteError::Conflict(
                "PDF symlink target was moved or deleted during save".to_string(),
            ));
        }
        Err(err) => {
            return Err(classify_io_error(
                &err,
                "Failed to resolve requested PDF path before replace",
            ));
        }
    };
    if lock_key_for_path(&current_real) != lock_key_for_path(target) {
        return Err(AtomicWriteError::Conflict(
            "Destination path changed or symlink was repointed during save".to_string(),
        ));
    }
    let current_parent_id = match capture_dir_identity(&target_parent(&current_real)) {
        Ok(id) => id,
        Err(AtomicWriteError::Io(_)) => {
            return Err(AtomicWriteError::Conflict(
                "Destination folder changed during save".to_string(),
            ));
        }
        Err(err) => return Err(err),
    };
    if current_parent_id != *expected_parent_id {
        return Err(AtomicWriteError::Conflict(
            "Destination folder was replaced during save".to_string(),
        ));
    }

    let meta = match fs::metadata(target) {
        Ok(m) => m,
        Err(err) if err.kind() == io::ErrorKind::NotFound => {
            return Err(AtomicWriteError::Conflict(
                "PDF was moved or deleted during save".to_string(),
            ));
        }
        Err(err) => {
            return Err(classify_io_error(
                &err,
                "Failed to re-inspect target PDF before replace",
            ));
        }
    };
    if !meta.is_file() {
        return Err(AtomicWriteError::Conflict(
            "Destination PDF was replaced with a non-file during save".to_string(),
        ));
    }
    let current = FileSnapshot::capture(target, &meta)?;
    if !expected.matches_strict(&current) {
        return Err(AtomicWriteError::Conflict(
            "PDF changed during save".to_string(),
        ));
    }
    if rehash {
        if let Some(rev) = expected_revision {
            let actual = hash_file_sha256(target).map_err(|e| {
                classify_io_error(&e, "Failed to re-hash original PDF before retry")
            })?;
            if !actual.eq_ignore_ascii_case(rev.trim()) {
                return Err(AtomicWriteError::Conflict(
                    "PDF changed during save".to_string(),
                ));
            }
        }
    }
    Ok(())
}

fn verify_nonexistent_target_unchanged(
    requested_path: &Path,
    expected_target: &Path,
    expected_parent_id: &DirIdentity,
) -> Result<(), AtomicWriteError> {
    match fs::symlink_metadata(requested_path) {
        Ok(_) => {
            return Err(AtomicWriteError::Conflict(
                "Destination PDF was created before save completed".to_string(),
            ));
        }
        Err(err) if err.kind() == io::ErrorKind::NotFound => {}
        Err(err) => {
            return Err(classify_io_error(
                &err,
                "Failed to re-inspect destination PDF before publish",
            ));
        }
    }
    let (current_target, current_parent_id) = resolve_nonexistent_path(requested_path, true)?;
    if lock_key_for_path(&current_target) != lock_key_for_path(expected_target) {
        return Err(AtomicWriteError::Conflict(
            "Destination parent path changed or symlink was repointed during save".to_string(),
        ));
    }
    if current_parent_id != *expected_parent_id {
        return Err(AtomicWriteError::Conflict(
            "Destination folder was replaced during save".to_string(),
        ));
    }
    Ok(())
}

#[cfg(target_os = "linux")]
const RENAME_NOREPLACE: libc::c_uint = 1;

/// Atomically publishes a staged file to a destination that did not exist at
/// `begin()`. Never overwrites a destination created concurrently and never
/// copies bytes directly into the final destination path (fails closed if the
/// filesystem cannot perform atomic non-replacing creation).
fn atomic_publish_new_file(src: &Path, dst: &Path) -> Result<(), AtomicWriteError> {
    #[cfg(unix)]
    {
        use std::ffi::CString;
        use std::os::unix::ffi::OsStrExt;

        let src_c = CString::new(src.as_os_str().as_bytes())
            .map_err(|_| AtomicWriteError::Io("Invalid NUL byte in staged PDF path".to_string()))?;
        let dst_c = CString::new(dst.as_os_str().as_bytes())
            .map_err(|_| AtomicWriteError::Io("Invalid NUL byte in destination PDF path".to_string()))?;

        #[cfg(target_os = "linux")]
        {
            let rc = unsafe {
                libc::syscall(
                    libc::SYS_renameat2,
                    libc::AT_FDCWD,
                    src_c.as_ptr(),
                    libc::AT_FDCWD,
                    dst_c.as_ptr(),
                    RENAME_NOREPLACE,
                )
            };
            if rc == 0 {
                best_effort_sync_dir(&target_parent(dst));
                return Ok(());
            }
            let err = io::Error::last_os_error();
            let raw = err.raw_os_error();
            if raw == Some(libc::EEXIST) {
                return Err(AtomicWriteError::Conflict(
                    "Destination PDF was created before save completed".to_string(),
                ));
            }
            let rename_unsupported = matches!(
                raw,
                Some(libc::ENOSYS) | Some(libc::EINVAL) | Some(libc::ENOTSUP)
            );
            if !rename_unsupported {
                return Err(classify_io_error(&err, "Failed to publish new PDF"));
            }
        }

        // Fallback when atomic non-replacing rename is unsupported: hard_link is
        // still kernel-atomic and never exposes a partially written destination.
        match fs::hard_link(src, dst) {
            Ok(()) => {
                best_effort_sync_dir(&target_parent(dst));
                let _ = fs::remove_file(src);
                return Ok(());
            }
            Err(err) if err.kind() == io::ErrorKind::AlreadyExists => {
                return Err(AtomicWriteError::Conflict(
                    "Destination PDF was created before save completed".to_string(),
                ));
            }
            Err(err) => {
                let raw = err.raw_os_error();
                if matches!(
                    raw,
                    Some(libc::EPERM)
                        | Some(libc::ENOTSUP)
                        | Some(libc::ENOSYS)
                        | Some(libc::EINVAL)
                        | Some(libc::EXDEV)
                ) || raw == Some(libc::EOPNOTSUPP)
                {
                    return Err(AtomicWriteError::Unsupported(format!(
                        "Destination filesystem does not support atomic non-replacing PDF creation ({err})"
                    )));
                }
                return Err(classify_io_error(&err, "Failed to publish new PDF"));
            }
        }
    }

    #[cfg(windows)]
    {
        let src_w = to_wide_null(src);
        let dst_w = to_wide_null(dst);
        let ok = unsafe { MoveFileExW(src_w.as_ptr(), dst_w.as_ptr(), 0) };
        if ok != 0 {
            return Ok(());
        }
        let err = io::Error::last_os_error();
        let raw = err.raw_os_error();
        if raw == Some(183) || raw == Some(80) {
            return Err(AtomicWriteError::Conflict(
                "Destination PDF was created before save completed".to_string(),
            ));
        }
        Err(classify_io_error(&err, "Failed to publish new PDF"))
    }
}

/// Safely replaces an existing backup file `.veditor.bak` without ever
/// deleting it beforehand. Retries transient sharing/lock errors on Windows.
fn atomic_replace_backup_file(src: &Path, dst: &Path) -> Result<(), AtomicWriteError> {
    #[cfg(windows)]
    {
        const RETRY_DELAYS_MS: [u64; 5] = [30, 60, 120, 200, 300];
        let mut last_err: Option<io::Error> = None;
        for attempt in 0..=RETRY_DELAYS_MS.len() {
            match fs::rename(src, dst) {
                Ok(()) => return Ok(()),
                Err(err) => {
                    let raw = err.raw_os_error();
                    let is_locked = raw == Some(32) || raw == Some(33);
                    let dst_is_readonly = fs::metadata(dst)
                        .map(|m| m.permissions().readonly())
                        .unwrap_or(false);
                    let transient_access = raw == Some(5) && !dst_is_readonly;
                    if (is_locked || transient_access) && attempt < RETRY_DELAYS_MS.len() {
                        last_err = Some(err);
                        std::thread::sleep(std::time::Duration::from_millis(RETRY_DELAYS_MS[attempt]));
                        continue;
                    }
                    if is_locked || transient_access {
                        return Err(AtomicWriteError::Locked(format!(
                            "Could not replace backup PDF because it is locked by another process ({err})"
                        )));
                    }
                    return Err(classify_io_error(&err, "Failed to replace backup PDF"));
                }
            }
        }
        let err = last_err.unwrap_or_else(|| io::Error::other("rename failed"));
        return Err(AtomicWriteError::Locked(format!(
            "Could not replace backup PDF after retries ({err})"
        )));
    }

    #[cfg(not(windows))]
    {
        fs::rename(src, dst).map_err(|e| classify_io_error(&e, "Failed to replace backup PDF"))?;
        best_effort_sync_dir(&target_parent(dst));
        Ok(())
    }
}

/// Safely replaces an existing target PDF.
/// - On Windows: uses `ReplaceFileW` with `dwReplaceFlags = 0` (per Microsoft
///   Learn docs, `REPLACEFILE_WRITE_THROUGH` is not supported) and a unique
///   `lpBackupFileName` so NTFS DACLs, attributes, creation time, and ADS are
///   preserved and errors 1175/1176/1177 keep the original recoverable.
///   Re-verifies the target snapshot (and re-hashes when `expected_revision`
///   is set) before every retry.
/// - On Unix: re-verifies the target snapshot immediately before `rename(2)`
///   and syncs the parent directory.
fn atomic_replace_existing_file(
    requested_path: &Path,
    src: &Path,
    dst: &Path,
    parent_id: &DirIdentity,
    snapshot: &FileSnapshot,
    expected_revision: Option<&str>,
) -> Result<(), AtomicWriteError> {
    #[cfg(windows)]
    {
        const RETRY_DELAYS_MS: [u64; 5] = [30, 60, 120, 200, 300];
        let src_w = to_wide_null(src);
        let dst_w = to_wide_null(dst);
        let parent = target_parent(dst);
        let mut last_err: Option<io::Error> = None;

        for attempt in 0..=RETRY_DELAYS_MS.len() {
            match verify_target_unchanged(
                requested_path,
                dst,
                parent_id,
                snapshot,
                expected_revision,
                attempt > 0,
            ) {
                Ok(()) => {}
                Err(AtomicWriteError::Locked(msg)) if attempt < RETRY_DELAYS_MS.len() => {
                    last_err = Some(io::Error::other(msg));
                    std::thread::sleep(std::time::Duration::from_millis(RETRY_DELAYS_MS[attempt]));
                    continue;
                }
                Err(err) => return Err(err),
            }
            let temp_replace_backup = parent.join(format!("{}.tmp", unique_token(".veditor-rpl")));
            let bak_w = to_wide_null(&temp_replace_backup);
            let replaced = unsafe {
                ReplaceFileW(
                    dst_w.as_ptr(),
                    src_w.as_ptr(),
                    bak_w.as_ptr(),
                    0,
                    std::ptr::null_mut(),
                    std::ptr::null_mut(),
                )
            };
            if replaced != 0 {
                let _ = fs::remove_file(&temp_replace_backup);
                return Ok(());
            }

            let err = io::Error::last_os_error();
            let raw = err.raw_os_error();

            // ERROR_UNABLE_TO_MOVE_REPLACEMENT_2 (1177): `dst` was renamed to
            // `temp_replace_backup` and `src` could not be moved into `dst`.
            // Attempt immediate non-replacing rollback (retrying brief transient
            // locks without ever clobbering a newly created `dst`); keep backup
            // if rollback fails.
            if raw == Some(ERROR_UNABLE_TO_MOVE_REPLACEMENT_2) {
                const ROLLBACK_DELAYS_MS: [u64; 3] = [20, 50, 100];
                let mut rollback_ok = false;
                for rb_attempt in 0..=ROLLBACK_DELAYS_MS.len() {
                    if unsafe { MoveFileExW(bak_w.as_ptr(), dst_w.as_ptr(), 0) } != 0 {
                        rollback_ok = true;
                        break;
                    }
                    let rb_raw = io::Error::last_os_error().raw_os_error();
                    let transient = matches!(rb_raw, Some(32) | Some(33) | Some(5));
                    if transient && rb_attempt < ROLLBACK_DELAYS_MS.len() {
                        std::thread::sleep(std::time::Duration::from_millis(
                            ROLLBACK_DELAYS_MS[rb_attempt],
                        ));
                        continue;
                    }
                    break;
                }
                if rollback_ok {
                    return Err(AtomicWriteError::Io(format!(
                        "ReplaceFileW failed after staging backup; original PDF was restored ({err})"
                    )));
                }
                let recovery_path = temp_replace_backup.display().to_string();
                return Err(AtomicWriteError::RecoveryRequired {
                    message: format!(
                        "ReplaceFileW failed (1177) and automatic rollback failed; original PDF is preserved at '{recovery_path}' ({err})"
                    ),
                    recovery_path,
                });
            }

            // ERROR_UNABLE_TO_MOVE_REPLACEMENT (1176): with non-NULL lpBackupFileName,
            // Microsoft docs guarantee both `dst` and `src` retain their original names.
            if raw == Some(ERROR_UNABLE_TO_MOVE_REPLACEMENT) {
                let _ = fs::remove_file(&temp_replace_backup);
                return Err(AtomicWriteError::Io(format!(
                    "ReplaceFileW could not move replacement PDF; original PDF remains intact ({err})"
                )));
            }

            let _ = fs::remove_file(&temp_replace_backup);

            // Fallback to rename only on filesystems without ReplaceFileW support (e.g. FAT32/exFAT).
            if raw == Some(50) || raw == Some(1) {
                verify_target_unchanged(
                    requested_path,
                    dst,
                    parent_id,
                    snapshot,
                    expected_revision,
                    true,
                )?;
                return fs::rename(src, dst)
                    .map_err(|e| classify_io_error(&e, "Failed to replace target PDF"));
            }

            let is_locked = raw == Some(32)
                || raw == Some(33)
                || raw == Some(ERROR_UNABLE_TO_REMOVE_REPLACED);
            let dst_is_readonly = fs::metadata(dst)
                .map(|m| m.permissions().readonly())
                .unwrap_or(false);
            let transient_access = raw == Some(5) && !dst_is_readonly;
            if (is_locked || transient_access) && attempt < RETRY_DELAYS_MS.len() {
                last_err = Some(err);
                std::thread::sleep(std::time::Duration::from_millis(RETRY_DELAYS_MS[attempt]));
                continue;
            }
            if is_locked || transient_access {
                return Err(AtomicWriteError::Locked(format!(
                    "Could not replace target PDF because it is locked by another process ({err})"
                )));
            }
            return Err(classify_io_error(&err, "Failed to replace target PDF"));
        }

        let err = last_err.unwrap_or_else(|| io::Error::other("replace failed"));
        return Err(AtomicWriteError::Locked(format!(
            "Could not replace target PDF after retries ({err})"
        )));
    }

    #[cfg(not(windows))]
    {
        verify_target_unchanged(
            requested_path,
            dst,
            parent_id,
            snapshot,
            expected_revision,
            false,
        )?;
        fs::rename(src, dst).map_err(|e| classify_io_error(&e, "Failed to replace target PDF"))?;
        best_effort_sync_dir(&target_parent(dst));
        Ok(())
    }
}

/// Preserves Unix group ownership, mode bits, ACLs, and user xattrs on the
/// staged temp file before syncing/renaming. Fails closed (never widens access)
/// if group ownership or restrictive ACLs cannot be preserved.
#[cfg(unix)]
fn preserve_unix_security_and_metadata(target: &Path, temp_file: &File) -> Result<(), AtomicWriteError> {
    use std::os::unix::fs::{MetadataExt, PermissionsExt};
    use std::os::unix::io::AsRawFd;

    let target_file = File::open(target)
        .map_err(|e| classify_io_error(&e, "Failed to inspect target PDF security metadata"))?;
    let target_meta = target_file
        .metadata()
        .map_err(|e| classify_io_error(&e, "Failed to read target PDF metadata"))?;
    let temp_meta = temp_file
        .metadata()
        .map_err(|e| classify_io_error(&e, "Failed to read temporary PDF metadata"))?;

    let target_gid = target_meta.gid();
    let mut temp_gid = temp_meta.gid();
    let temp_fd = temp_file.as_raw_fd();
    let target_fd = target_file.as_raw_fd();

    if temp_gid != target_gid {
        let rc = unsafe { libc::fchown(temp_fd, u32::MAX, target_gid) };
        if rc == 0 {
            if let Ok(updated) = temp_file.metadata() {
                temp_gid = updated.gid();
            }
        }
    }

    // Never grant group bits to a mismatched group; strip suid/sgid/sticky.
    let mut safe_mode = target_meta.mode() & 0o777;
    if temp_gid != target_gid {
        safe_mode &= !0o070;
    }

    temp_file
        .set_permissions(fs::Permissions::from_mode(safe_mode))
        .map_err(|e| classify_io_error(&e, "Failed to restore PDF file permissions"))?;

    #[cfg(target_os = "linux")]
    {
        use std::ffi::CStr;
        let acl_name = CStr::from_bytes_with_nul(b"system.posix_acl_access\0").unwrap();
        let acl_len = unsafe {
            libc::fgetxattr(target_fd, acl_name.as_ptr(), std::ptr::null_mut(), 0)
        };
        if acl_len > 0 {
            let mut acl_buf = vec![0u8; acl_len as usize];
            let got = unsafe {
                libc::fgetxattr(
                    target_fd,
                    acl_name.as_ptr(),
                    acl_buf.as_mut_ptr().cast(),
                    acl_buf.len(),
                )
            };
            if got <= 0
                || unsafe {
                    libc::fsetxattr(
                        temp_fd,
                        acl_name.as_ptr(),
                        acl_buf.as_ptr().cast(),
                        got as usize,
                        0,
                    )
                } != 0
            {
                let _ = temp_file.set_permissions(fs::Permissions::from_mode(safe_mode & 0o700));
                return Err(AtomicWriteError::ReadOnly(
                    "Could not preserve restrictive POSIX ACL on target PDF".to_string(),
                ));
            }
        } else if acl_len < 0 {
            let raw = io::Error::last_os_error().raw_os_error();
            let absent_or_unsupported = matches!(
                raw,
                Some(libc::ENODATA) | Some(libc::ENOTSUP)
            );
            if !absent_or_unsupported {
                let _ = temp_file.set_permissions(fs::Permissions::from_mode(safe_mode & 0o700));
                return Err(AtomicWriteError::ReadOnly(
                    "Could not inspect POSIX ACL on target PDF".to_string(),
                ));
            }
        }

        // Best-effort copy of user.* extended attributes.
        let list_len = unsafe { libc::flistxattr(target_fd, std::ptr::null_mut(), 0) };
        if list_len > 0 {
            let mut list_buf = vec![0u8; list_len as usize];
            let got = unsafe {
                libc::flistxattr(target_fd, list_buf.as_mut_ptr().cast(), list_buf.len())
            };
            if got > 0 {
                for raw_name in list_buf[..got as usize].split(|&b| b == 0) {
                    if !raw_name.starts_with(b"user.") {
                        continue;
                    }
                    let mut cname_bytes = Vec::with_capacity(raw_name.len() + 1);
                    cname_bytes.extend_from_slice(raw_name);
                    cname_bytes.push(0);
                    let Ok(cname) = CStr::from_bytes_with_nul(&cname_bytes) else {
                        continue;
                    };
                    let vlen = unsafe {
                        libc::fgetxattr(target_fd, cname.as_ptr(), std::ptr::null_mut(), 0)
                    };
                    if vlen >= 0 {
                        let mut vbuf = vec![0u8; vlen as usize];
                        let vgot = if vlen == 0 {
                            0
                        } else {
                            unsafe {
                                libc::fgetxattr(
                                    target_fd,
                                    cname.as_ptr(),
                                    vbuf.as_mut_ptr().cast(),
                                    vbuf.len(),
                                )
                            }
                        };
                        if vgot >= 0 {
                            let _ = unsafe {
                                libc::fsetxattr(
                                    temp_fd,
                                    cname.as_ptr(),
                                    vbuf.as_ptr().cast(),
                                    vgot as usize,
                                    0,
                                )
                            };
                        }
                    }
                }
            }
        }
    }

    Ok(())
}

fn copy_and_hash_to_temp_backup(
    target: &Path,
    temp_backup: &Path,
    expected_revision: &str,
) -> Result<(), AtomicWriteError> {
    let mut src = File::open(target)
        .map_err(|e| classify_io_error(&e, "Failed to open original PDF for backup and conflict check"))?;
    let mut dst = open_temp_file(temp_backup)?;
    let mut buf = vec![0u8; HASH_BUFFER_BYTES];
    let mut hasher = Sha256::new();

    let copy_res = (|| -> Result<String, AtomicWriteError> {
        loop {
            let n = src
                .read(&mut buf)
                .map_err(|e| classify_io_error(&e, "Failed to read original PDF for backup"))?;
            if n == 0 {
                break;
            }
            dst.write_all(&buf[..n])
                .map_err(|e| classify_io_error(&e, "Failed to write backup PDF copy"))?;
            hasher.update(&buf[..n]);
        }
        let actual = sha256_finalize_hex(hasher);
        if !actual.eq_ignore_ascii_case(expected_revision.trim()) {
            return Err(AtomicWriteError::Conflict(
                "PDF changed since opening".to_string(),
            ));
        }
        dst.sync_all()
            .map_err(|e| classify_io_error(&e, "Failed to sync backup PDF to disk"))?;
        Ok(actual)
    })();

    drop(dst);
    drop(src);

    if let Err(err) = copy_res {
        let _ = fs::remove_file(temp_backup);
        return Err(err);
    }
    Ok(())
}

// Only a successfully staged copy owns its temporary path. Dropping it on
// either side of a failed join must never remove a previous healthy backup.
struct StagedBackup {
    temp: PathBuf,
    destination: PathBuf,
    published: bool,
}

impl Drop for StagedBackup {
    fn drop(&mut self) {
        if !self.published {
            let _ = fs::remove_file(&self.temp);
        }
    }
}

fn stage_backup(
    requested_path: &Path,
    target: &Path,
    parent_id: &DirIdentity,
    initial_snapshot: &FileSnapshot,
    expected_revision: &str,
) -> Result<StagedBackup, AtomicWriteError> {
    // Reject any modification or file replacement that happened between begin() and commit()
    // before reading or touching the existing healthy `.veditor.bak`.
    verify_target_unchanged(
        requested_path,
        target,
        parent_id,
        initial_snapshot,
        None,
        false,
    )?;

    let parent = target_parent(target);
    let file_name = target
        .file_name()
        .ok_or_else(|| AtomicWriteError::Io("Target PDF has no file name".to_string()))?
        .to_string_lossy();
    let backup_path = parent.join(format!(".{file_name}.veditor.bak"));
    let temp_backup = parent.join(format!("{}.tmp", unique_token(".veditor-bak")));

    // Always produce an independent owner-only durable copy (never a shared-inode
    // hard link) verified against the expected revision captured at begin() or open().
    copy_and_hash_to_temp_backup(target, &temp_backup, expected_revision)?;

    Ok(StagedBackup { temp: temp_backup, destination: backup_path, published: false })
}

fn publish_backup(
    mut backup: StagedBackup,
    requested_path: &Path,
    target: &Path,
    parent_id: &DirIdentity,
    initial_snapshot: &FileSnapshot,
    #[cfg(test)] hooks: Option<&TestHooks>,
) -> Result<(), AtomicWriteError> {
    #[cfg(test)]
    run_hook_after_hash_before_backup(hooks, target);
    verify_target_unchanged(
        requested_path,
        target,
        parent_id,
        initial_snapshot,
        None,
        false,
    )?;
    #[cfg(test)]
    run_hook_before_backup_replace(hooks, &backup.temp, &backup.destination)?;
    atomic_replace_backup_file(&backup.temp, &backup.destination)?;
    backup.published = true;
    Ok(())
}

/// Atomically writes a private AutoRecover snapshot using a collision-free
/// temporary file, owner-only permissions/ACL, fsync, and in-place atomic
/// replacement without ever deleting an existing good snapshot beforehand.
pub fn write_autorecover_snapshot(
    dir: &Path,
    key: &str,
    suffix: &str,
    temp_prefix: &str,
    payload: &[u8],
) -> Result<(), AtomicWriteError> {
    write_autorecover_snapshot_with_replace(
        dir,
        key,
        suffix,
        temp_prefix,
        payload,
        atomic_replace_backup_file,
    )
}

fn write_autorecover_snapshot_with_replace<F>(
    dir: &Path,
    key: &str,
    suffix: &str,
    temp_prefix: &str,
    payload: &[u8],
    replace_fn: F,
) -> Result<(), AtomicWriteError>
where
    F: FnOnce(&Path, &Path) -> Result<(), AtomicWriteError>,
{
    if key.is_empty() || payload.is_empty() {
        return Err(AtomicWriteError::InvalidPayload(
            "Invalid AutoRecover snapshot arguments".to_string(),
        ));
    }
    fs::create_dir_all(dir)
        .map_err(|e| classify_io_error(&e, "Failed to create AutoRecover directory"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(dir, fs::Permissions::from_mode(0o700)).map_err(|e| {
            classify_io_error(&e, "Failed to restrict AutoRecover directory permissions")
        })?;
    }
    let final_path = dir.join(format!("{key}{suffix}"));
    let temp_path = dir.join(format!(
        "{}.tmp",
        unique_token(&format!("{temp_prefix}{key}"))
    ));
    let _active_temp_guard = ActiveAutoRecoverTempGuard::register(temp_path.clone());

    let write_res = (|| -> Result<(), AtomicWriteError> {
        let mut file = open_temp_file(&temp_path)?;
        file.write_all(payload)
            .map_err(|e| classify_io_error(&e, "Failed to write AutoRecover snapshot"))?;
        file.sync_all()
            .map_err(|e| classify_io_error(&e, "Failed to sync AutoRecover snapshot"))?;
        drop(file);

        // Replace in-place without ever unlinking the prior good snapshot first.
        replace_fn(&temp_path, &final_path)?;
        Ok(())
    })();

    if let Err(err) = write_res {
        let _ = fs::remove_file(&temp_path);
        return Err(err);
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Streaming session manager (managed Tauri state)
// ---------------------------------------------------------------------------

/// Only Save As accepts a separate source. Its destination snapshot is mandatory.
#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase", deny_unknown_fields)]
pub enum IncrementalTarget {
    Original,
    Copy { source_path: PathBuf, destination_state: DestinationState },
}

struct StagedWriteSession {
    timings: Option<WriteTimings>,
    requested_path: PathBuf,
    target: PathBuf,
    parent_id: DirIdentity,
    temp_path: PathBuf,
    file: Option<File>,
    committed: bool,
    hasher: Sha256,
    expected_revision: Option<String>,
    initial_snapshot: Option<FileSnapshot>,
    expected_size: u64,
    written_bytes: u64,
    disallow_same_file_as: Option<PathBuf>,
    existing: bool,
    owner: Option<String>,
    owner_generation: u64,
    _guard: TargetWriteGuard,
}

impl StagedWriteSession {
    // The session is private until the complete base has been verified. Hash the
    // exact bytes copied to the temporary file, retaining the state for the delta.
    fn seed<F>(
        &mut self,
        size: u64,
        revision: &str,
        mut is_cancelled: F,
    ) -> Result<(), AtomicWriteError>
    where
        F: FnMut() -> bool,
    {
        let start = self.timings.as_ref().map(|_| Instant::now());
        let source = self.disallow_same_file_as.as_ref().unwrap_or(&self.target);
        let changed = || {
            if self.disallow_same_file_as.is_some() {
                AtomicWriteError::SourceChanged
            } else {
                AtomicWriteError::Conflict("Original PDF changed since opening".into())
            }
        };
        let source_error = |err: io::Error| match err.kind() {
            io::ErrorKind::NotFound | io::ErrorKind::UnexpectedEof => changed(),
            _ => classify_io_error(&err, "Failed to read the base PDF"),
        };
        let meta = fs::metadata(source).map_err(source_error)?;
        if !meta.is_file() || meta.len() != size {
            return Err(changed());
        }
        let mut input = File::open(source).map_err(source_error)?;
        let output = self
            .file
            .as_mut()
            .ok_or_else(|| AtomicWriteError::Io("Write handle already closed".into()))?;
        let mut buf = vec![0; HASH_BUFFER_BYTES];
        while self.written_bytes < size {
            if is_cancelled() {
                return Err(AtomicWriteError::Io(
                    "Write session cancelled because webview reloaded".into(),
                ));
            }
            let n = (size - self.written_bytes).min(buf.len() as u64) as usize;
            input.read_exact(&mut buf[..n]).map_err(source_error)?;
            output
                .write_all(&buf[..n])
                .map_err(|e| classify_io_error(&e, "Failed to stage base PDF"))?;
            self.hasher.update(&buf[..n]);
            self.written_bytes += n as u64;
        }
        if is_cancelled() {
            return Err(AtomicWriteError::Io(
                "Write session cancelled because webview reloaded".into(),
            ));
        }
        if input.metadata().map_err(source_error)?.len() != size
            || !sha256_finalize_hex(self.hasher.clone()).eq_ignore_ascii_case(revision)
        {
            return Err(changed());
        }
        if let (Some(timings), Some(start)) = (&mut self.timings, start) {
            timings.seed_ms = Some(elapsed_ms(start));
        }
        Ok(())
    }

    fn cleanup_temp(&mut self) {
        let _ = self.file.take();
        let _ = fs::remove_file(&self.temp_path);
    }
}

impl Drop for StagedWriteSession {
    fn drop(&mut self) {
        if !self.committed {
            self.cleanup_temp();
        }
    }
}

#[derive(Default)]
struct SessionRegistry {
    sessions: HashMap<String, StagedWriteSession>,
    owner_generations: HashMap<String, u64>,
}

pub struct AtomicWriteManager {
    active_targets: Arc<Mutex<HashSet<PathBuf>>>,
    registry: Mutex<SessionRegistry>,
    #[cfg(test)]
    hooks: Option<TestHooks>,
}

impl Default for AtomicWriteManager {
    fn default() -> Self {
        Self::new()
    }
}

impl AtomicWriteManager {
    pub fn new() -> Self {
        Self {
            active_targets: Arc::new(Mutex::new(HashSet::new())),
            registry: Mutex::new(SessionRegistry::default()),
            #[cfg(test)]
            hooks: None,
        }
    }

    #[cfg(test)]
    fn with_hooks(hooks: TestHooks) -> Self {
        Self {
            active_targets: Arc::new(Mutex::new(HashSet::new())),
            registry: Mutex::new(SessionRegistry::default()),
            hooks: Some(hooks),
        }
    }

    pub fn owner_generation(&self, owner: &str) -> u64 {
        self.registry
            .lock()
            .ok()
            .and_then(|reg| reg.owner_generations.get(owner).copied())
            .unwrap_or(0)
    }

    /// Invalidates all staged write sessions owned by a reloading or destroyed
    /// webview, cleaning up their temporary files and releasing target locks
    /// without interrupting sessions from other owners or already-committing saves.
    pub fn abort_owner(&self, owner: &str) -> usize {
        let abandoned: Vec<StagedWriteSession> = {
            let Ok(mut reg) = self.registry.lock() else {
                return 0;
            };
            let gen = reg.owner_generations.entry(owner.to_string()).or_insert(0);
            *gen = gen.wrapping_add(1);
            let stale_ids: Vec<String> = reg
                .sessions
                .iter()
                .filter_map(|(id, session)| {
                    (session.owner.as_deref() == Some(owner)).then(|| id.clone())
                })
                .collect();
            stale_ids
                .into_iter()
                .filter_map(|id| reg.sessions.remove(&id))
                .collect()
        };
        let count = abandoned.len();
        drop(abandoned);
        count
    }

    pub fn begin(
        &self,
        path: &Path,
        expected_revision: Option<String>,
        expected_size: u64,
    ) -> Result<String, AtomicWriteError> {
        self.begin_checked(path, expected_revision, expected_size, None)
    }

    pub fn begin_checked(
        &self,
        path: &Path,
        expected_revision: Option<String>,
        expected_size: u64,
        disallow_same_file_as: Option<&Path>,
    ) -> Result<String, AtomicWriteError> {
        self.begin_with_destination_state(
            path,
            expected_revision,
            expected_size,
            disallow_same_file_as,
            None,
        )
    }

    pub fn begin_with_destination_state(
        &self,
        path: &Path,
        expected_revision: Option<String>,
        expected_size: u64,
        disallow_same_file_as: Option<&Path>,
        destination_state: Option<&DestinationState>,
    ) -> Result<String, AtomicWriteError> {
        let session = self.stage(
            path,
            expected_revision,
            expected_size,
            disallow_same_file_as,
            destination_state,
            None,
            0,
        )?;
        self.register(session)
    }

    fn is_owner_generation_stale(&self, owner: Option<&str>, expected_generation: u64) -> bool {
        let Some(owner) = owner else {
            return false;
        };
        self.owner_generation(owner) != expected_generation
    }

    pub fn begin_with_destination_state_for_owner(
        &self,
        path: &Path,
        expected_revision: Option<String>,
        expected_size: u64,
        disallow_same_file_as: Option<&Path>,
        destination_state: Option<&DestinationState>,
        owner: &str,
        owner_generation: u64,
    ) -> Result<String, AtomicWriteError> {
        if self.is_owner_generation_stale(Some(owner), owner_generation) {
            return Err(AtomicWriteError::Io(
                "Write session cancelled because webview reloaded".to_string(),
            ));
        }
        let session = self.stage(
            path,
            expected_revision,
            expected_size,
            disallow_same_file_as,
            destination_state,
            Some(owner.to_string()),
            owner_generation,
        )?;
        self.register(session)
    }

    #[cfg(test)]
    pub fn begin_incremental(
        &self,
        path: &Path,
        target: IncrementalTarget,
        source_revision: String,
        base_size: u64,
        delta_size: u64,
    ) -> Result<AtomicWriteBeginResult, AtomicWriteError> {
        self.begin_incremental_internal(
            path,
            target,
            source_revision,
            base_size,
            delta_size,
            None,
            0,
        )
    }

    pub fn begin_incremental_for_owner(
        &self,
        path: &Path,
        target: IncrementalTarget,
        source_revision: String,
        base_size: u64,
        delta_size: u64,
        owner: &str,
        owner_generation: u64,
    ) -> Result<AtomicWriteBeginResult, AtomicWriteError> {
        self.begin_incremental_internal(
            path,
            target,
            source_revision,
            base_size,
            delta_size,
            Some(owner.to_string()),
            owner_generation,
        )
    }

    fn begin_incremental_internal(
        &self,
        path: &Path,
        target: IncrementalTarget,
        source_revision: String,
        base_size: u64,
        delta_size: u64,
        owner: Option<String>,
        owner_generation: u64,
    ) -> Result<AtomicWriteBeginResult, AtomicWriteError> {
        if self.is_owner_generation_stale(owner.as_deref(), owner_generation) {
            return Err(AtomicWriteError::Io(
                "Write session cancelled because webview reloaded".into(),
            ));
        }
        if base_size == 0
            || source_revision.len() != 64
            || !source_revision.bytes().all(|b| b.is_ascii_hexdigit())
        {
            return Err(AtomicWriteError::InvalidPayload("Invalid base PDF revision or size".into()));
        }
        let total = base_size
            .checked_add(delta_size)
            .ok_or_else(|| AtomicWriteError::InvalidPayload("Incremental PDF size overflow".into()))?;
        let mut session = match target {
            IncrementalTarget::Original if delta_size == 0 => {
                // Even a no-op Save must detect a missing or externally modified PDF.
                let locked =
                    resolve_and_lock_target(&self.active_targets, path, Some(&source_revision), None)?;
                let initial = locked
                    .initial_snapshot
                    .as_ref()
                    .filter(|s| s.len == base_size)
                    .ok_or_else(|| AtomicWriteError::Conflict("Base PDF size changed".into()))?;
                verify_target_unchanged(
                    &locked.requested_path,
                    &locked.target,
                    &locked.parent_id,
                    initial,
                    Some(&source_revision),
                    true,
                )?;
                verify_target_unchanged(
                    &locked.requested_path,
                    &locked.target,
                    &locked.parent_id,
                    initial,
                    None,
                    false,
                )?;
                return Ok(AtomicWriteBeginResult {
                    ok: true,
                    revision: Some(source_revision),
                    code: None,
                    write_id: None,
                    conflict: None,
                    error: None,
                });
            }
            IncrementalTarget::Original => self.stage(
                path,
                Some(source_revision.clone()),
                total,
                None,
                None,
                owner,
                owner_generation,
            )?,
            IncrementalTarget::Copy { source_path, destination_state } => {
                if source_path.as_os_str().is_empty() {
                    return Err(AtomicWriteError::InvalidPayload("Empty source PDF path".into()));
                }
                self.stage(
                    path,
                    None,
                    total,
                    Some(&source_path),
                    Some(&destination_state),
                    owner,
                    owner_generation,
                )?
            }
        };
        let owner_for_seed = session.owner.clone();
        let gen_for_seed = session.owner_generation;
        session.seed(base_size, &source_revision, || {
            self.is_owner_generation_stale(owner_for_seed.as_deref(), gen_for_seed)
        })?;
        self.register(session).map(AtomicWriteBeginResult::success)
    }

    fn stage(
        &self,
        path: &Path,
        expected_revision: Option<String>,
        expected_size: u64,
        disallow_same_file_as: Option<&Path>,
        destination_state: Option<&DestinationState>,
        owner: Option<String>,
        owner_generation: u64,
    ) -> Result<StagedWriteSession, AtomicWriteError> {
        if expected_size == 0 {
            return Err(AtomicWriteError::InvalidPayload(
                "Refusing to write an empty PDF (0 bytes)".to_string(),
            ));
        }
        let normalized_rev = expected_revision.and_then(|r| {
            let t = r.trim();
            if t.is_empty() {
                None
            } else {
                Some(t.to_string())
            }
        });
        let resolved = resolve_and_lock_target(
            &self.active_targets,
            path,
            normalized_rev.as_deref(),
            destination_state,
        )?;
        if let Some(source) = disallow_same_file_as {
            if paths_refer_to_same_file(&resolved.requested_path, source)?
                || paths_refer_to_same_file(&resolved.target, source)?
            {
                return Err(AtomicWriteError::Conflict(
                    "Destination refers to the same file as the source PDF".to_string(),
                ));
            }
        }
        let temp_path = target_parent(&resolved.target).join(format!("{}.tmp", unique_token(".veditor")));
        let file = open_temp_file(&temp_path)?;
        Ok(StagedWriteSession {
            timings: (option_env!("VITE_TAURI_SAVE_PROFILE") == Some("1"))
                .then(WriteTimings::default),
            requested_path: resolved.requested_path,
            target: resolved.target,
            parent_id: resolved.parent_id,
            temp_path,
            file: Some(file),
            committed: false,
            hasher: Sha256::new(),
            expected_revision: normalized_rev.or(resolved.initial_revision),
            initial_snapshot: resolved.initial_snapshot,
            expected_size,
            written_bytes: 0,
            disallow_same_file_as: disallow_same_file_as.map(Path::to_path_buf),
            existing: resolved.existing,
            owner,
            owner_generation,
            _guard: resolved._guard,
        })
    }

    fn register(&self, session: StagedWriteSession) -> Result<String, AtomicWriteError> {
        let write_id = unique_token("w");
        let (abandoned, displaced) = {
            let mut reg = self
                .registry
                .lock()
                .map_err(|_| AtomicWriteError::Io("Write session table poisoned".to_string()))?;
            let is_stale = session.owner.as_deref().is_some_and(|owner| {
                reg.owner_generations.get(owner).copied().unwrap_or(0) != session.owner_generation
            });
            if is_stale {
                (Some(session), None)
            } else {
                (None, reg.sessions.insert(write_id.clone(), session))
            }
        };
        drop(displaced);
        if let Some(mut stale_session) = abandoned {
            stale_session.cleanup_temp();
            drop(stale_session);
            return Err(AtomicWriteError::Io(
                "Write session cancelled because webview reloaded".to_string(),
            ));
        }
        Ok(write_id)
    }

    pub fn write_chunk(&self, write_id: &str, chunk: &[u8]) -> Result<(), AtomicWriteError> {
        self.write_chunk_for_owner(write_id, None, chunk)
    }

    pub fn write_chunk_for_owner(
        &self,
        write_id: &str,
        owner: Option<&str>,
        chunk: &[u8],
    ) -> Result<(), AtomicWriteError> {
        let mut session = {
            let mut reg = self
                .registry
                .lock()
                .map_err(|_| AtomicWriteError::Io("Write session table poisoned".to_string()))?;
            if let Some(expected_owner) = owner {
                match reg.sessions.get(write_id) {
                    Some(s) if s.owner.as_deref() == Some(expected_owner) => {}
                    _ => {
                        return Err(AtomicWriteError::Io(
                            "Unknown or closed write session".to_string(),
                        ));
                    }
                }
            }
            reg.sessions.remove(write_id).ok_or_else(|| {
                AtomicWriteError::Io("Unknown or closed write session".to_string())
            })?
        };

        if !chunk.is_empty() {
            let Some(next_written) = session.written_bytes.checked_add(chunk.len() as u64) else {
                session.cleanup_temp();
                return Err(AtomicWriteError::InvalidPayload(
                    "PDF write size overflow".to_string(),
                ));
            };
            if next_written > session.expected_size {
                session.cleanup_temp();
                return Err(AtomicWriteError::InvalidPayload(format!(
                    "PDF chunk exceeds expected size ({next_written} > {})",
                    session.expected_size
                )));
            }

            #[cfg(test)]
            if let Err(err) = run_hook_before_write_chunk(self.hooks.as_ref()) {
                session.cleanup_temp();
                return Err(err);
            }

            let start = session.timings.as_ref().map(|_| Instant::now());
            let write_res = session
                .file
                .as_mut()
                .ok_or_else(|| AtomicWriteError::Io("Write handle already closed".to_string()))
                .and_then(|file| {
                    file.write_all(chunk)
                        .map_err(|e| classify_io_error(&e, "Failed while writing temporary PDF"))
                });
            if let Err(err) = write_res {
                session.cleanup_temp();
                return Err(err);
            }
            session.written_bytes = next_written;
            session.hasher.update(chunk);
            if let (Some(timings), Some(start)) = (&mut session.timings, start) {
                timings.write_and_hash_ms += elapsed_ms(start);
            }
        }

        let (abandoned, displaced) = {
            let mut reg = self
                .registry
                .lock()
                .map_err(|_| AtomicWriteError::Io("Write session table poisoned".to_string()))?;
            let is_stale = session.owner.as_deref().is_some_and(|session_owner| {
                reg.owner_generations
                    .get(session_owner)
                    .copied()
                    .unwrap_or(0)
                    != session.owner_generation
            });
            if is_stale {
                (Some(session), None)
            } else {
                (None, reg.sessions.insert(write_id.to_string(), session))
            }
        };
        drop(displaced);
        if let Some(mut stale_session) = abandoned {
            stale_session.cleanup_temp();
            drop(stale_session);
            return Err(AtomicWriteError::Io(
                "Write session cancelled because webview reloaded".to_string(),
            ));
        }
        Ok(())
    }

    fn overlap_guard(&self, session: &StagedWriteSession) -> Option<File> {
        // Only large incremental saves to the original in the diagnostic build.
        let requested = cfg!(feature = "save-overlap-probe")
            && session.initial_snapshot.is_some_and(|s| s.len >= 16 * 1024 * 1024)
            && session.timings.as_ref().is_some_and(|t| t.seed_ms.is_some())
            && std::env::var("VEDITOR_SAVE_MODE").as_deref() == Ok("overlap");
        #[cfg(test)]
        let requested = requested || self.hooks.as_ref().is_some_and(|h| h.overlap);
        if !requested || !session.existing || session.disallow_same_file_as.is_some() {
            return None;
        }

        // On Windows exclude writers and renames while reading the original
        // earlier than usual. If unavailable, stay serial.
        let mut options = OpenOptions::new();
        options.read(true);
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            options.share_mode(1); // FILE_SHARE_READ
        }
        options.open(&session.target).ok()
    }

    fn sync_for_commit(
        &self,
        session: &mut StagedWriteSession,
        file: &File,
    ) -> Result<Option<StagedBackup>, AtomicWriteError> {
        let sync = |session: &mut StagedWriteSession| {
            #[cfg(test)]
            if let Some(hook) = self.hooks.as_ref().and_then(|h| h.on_before_sync.as_ref()) {
                hook()?;
            }
            let sync_start = session.timings.as_ref().map(|_| Instant::now());
            file.sync_all()
                .map_err(|e| classify_io_error(&e, "Failed to sync temporary PDF to disk"))?;
            if let (Some(timings), Some(start)) = (&mut session.timings, sync_start) {
                timings.sync_ms = elapsed_ms(start);
            }
            let disk_len = file
                .metadata()
                .map_err(|e| classify_io_error(&e, "Failed to verify staged PDF size"))?
                .len();
            if disk_len != session.expected_size {
                return Err(AtomicWriteError::InvalidPayload(format!(
                    "Staged PDF size mismatch: {disk_len} != {}",
                    session.expected_size
                )));
            }
            Ok(())
        };

        let Some(_guard) = self.overlap_guard(session) else {
            sync(session)?;
            return Ok(None);
        };
        let snapshot = session.initial_snapshot.ok_or_else(|| {
            AtomicWriteError::Conflict("Missing initial destination snapshot".into())
        })?;
        let revision = session.expected_revision.clone().ok_or_else(|| {
            AtomicWriteError::Conflict("Missing initial destination revision".into())
        })?;
        let requested_path = session.requested_path.clone();
        let target = session.target.clone();
        let parent_id = session.parent_id;
        std::thread::scope(|scope| {
            let worker = std::thread::Builder::new().spawn_scoped(scope, || {
                let start = Instant::now();
                let backup =
                    stage_backup(&requested_path, &target, &parent_id, &snapshot, &revision)?;
                #[cfg(test)]
                if let Some(hook) = self.hooks.as_ref().and_then(|h| h.on_backup_staged.as_ref()) {
                    hook();
                }
                Ok::<_, AtomicWriteError>((backup, elapsed_ms(start)))
            });
            let Ok(worker) = worker else {
                sync(session)?;
                return Ok(None);
            };
            let synced = sync(session);
            // Always join before releasing the guard or returning an error.
            let staged = worker.join().map_err(|_| {
                AtomicWriteError::Io("Backup staging thread failed".into())
            })?;
            synced?;
            let (backup, elapsed) = staged?;
            if let Some(t) = &mut session.timings {
                t.overlapped = Some(true);
                t.backup_and_verify_ms = Some(elapsed);
            }
            Ok(Some(backup))
        })
    }

    pub fn commit(&self, write_id: &str) -> Result<String, AtomicWriteError> {
        self.commit_with_timings(write_id).map(|(revision, _)| revision)
    }

    pub fn commit_with_timings(
        &self,
        write_id: &str,
    ) -> Result<(String, Option<WriteTimings>), AtomicWriteError> {
        self.commit_with_timings_for_owner(write_id, None)
    }

    pub fn commit_with_timings_for_owner(
        &self,
        write_id: &str,
        owner: Option<&str>,
    ) -> Result<(String, Option<WriteTimings>), AtomicWriteError> {
        let mut session = {
            let mut reg = self
                .registry
                .lock()
                .map_err(|_| AtomicWriteError::Io("Write session table poisoned".to_string()))?;
            if let Some(expected_owner) = owner {
                match reg.sessions.get(write_id) {
                    Some(s) if s.owner.as_deref() == Some(expected_owner) => {}
                    _ => {
                        return Err(AtomicWriteError::Io(
                            "Unknown or closed write session".to_string(),
                        ));
                    }
                }
            }
            let session = reg.sessions.remove(write_id).ok_or_else(|| {
                AtomicWriteError::Io("Unknown or closed write session".to_string())
            })?;
            if let Some(ref session_owner) = session.owner {
                let current = reg
                    .owner_generations
                    .get(session_owner)
                    .copied()
                    .unwrap_or(0);
                if session.owner_generation != current {
                    drop(reg);
                    drop(session);
                    return Err(AtomicWriteError::Io(
                        "Write session cancelled because webview reloaded".to_string(),
                    ));
                }
            }
            session
        };

        let result = (|| -> Result<String, AtomicWriteError> {
            if session.written_bytes == 0 {
                return Err(AtomicWriteError::InvalidPayload(
                    "Refusing to commit empty PDF write session".to_string(),
                ));
            }
            if session.written_bytes != session.expected_size {
                return Err(AtomicWriteError::InvalidPayload(format!(
                    "Incomplete PDF write: wrote {} of {} expected bytes",
                    session.written_bytes, session.expected_size
                )));
            }

            if session.existing {
                let initial_snapshot = session.initial_snapshot.ok_or_else(|| {
                    AtomicWriteError::Conflict("Missing initial destination snapshot".to_string())
                })?;
                verify_target_unchanged(
                    &session.requested_path,
                    &session.target,
                    &session.parent_id,
                    &initial_snapshot,
                    None,
                    false,
                )?;
            } else {
                verify_nonexistent_target_unchanged(
                    &session.requested_path,
                    &session.target,
                    &session.parent_id,
                )?;
            }

            let file = session
                .file
                .take()
                .ok_or_else(|| AtomicWriteError::Io("Write handle already closed".to_string()))?;

            #[cfg(unix)]
            if session.existing {
                preserve_unix_security_and_metadata(&session.target, &file)?;
            }

            let staged_backup = self.sync_for_commit(&mut session, &file)?;
            drop(file);

            if let Some(ref source) = session.disallow_same_file_as {
                if paths_refer_to_same_file(&session.requested_path, source)?
                    || paths_refer_to_same_file(&session.target, source)?
                {
                    return Err(AtomicWriteError::Conflict(
                        "Destination refers to the same file as the source PDF".to_string(),
                    ));
                }
            }

            let mut publish_start = session.timings.as_ref().map(|_| Instant::now());
            if session.existing {
                let initial_snapshot = session.initial_snapshot.ok_or_else(|| {
                    AtomicWriteError::Conflict("Missing initial destination snapshot".to_string())
                })?;
                let expected_revision = session.expected_revision.as_deref().ok_or_else(|| {
                    AtomicWriteError::Conflict("Missing initial destination revision".to_string())
                })?;

                let backup = match staged_backup {
                    Some(backup) => backup,
                    None => stage_backup(
                        &session.requested_path,
                        &session.target,
                        &session.parent_id,
                        &initial_snapshot,
                        expected_revision,
                    )?,
                };
                publish_backup(
                    backup,
                    &session.requested_path,
                    &session.target,
                    &session.parent_id,
                    &initial_snapshot,
                    #[cfg(test)]
                    self.hooks.as_ref(),
                )?;

                if let (Some(timings), Some(start)) = (&mut session.timings, publish_start) {
                    *timings.backup_and_verify_ms.get_or_insert(0.0) += elapsed_ms(start);
                    publish_start = Some(Instant::now());
                }

                #[cfg(test)]
                run_hook_before_commit_rename(
                    self.hooks.as_ref(),
                    &session.temp_path,
                    &session.target,
                )?;

                atomic_replace_existing_file(
                    &session.requested_path,
                    &session.temp_path,
                    &session.target,
                    &session.parent_id,
                    &initial_snapshot,
                    Some(expected_revision),
                )?;
            } else {
                #[cfg(test)]
                run_hook_before_commit_rename(
                    self.hooks.as_ref(),
                    &session.temp_path,
                    &session.target,
                )?;

                verify_nonexistent_target_unchanged(
                    &session.requested_path,
                    &session.target,
                    &session.parent_id,
                )?;
                atomic_publish_new_file(&session.temp_path, &session.target)?;
            }

            session.committed = true;
            if let (Some(timings), Some(start)) = (&mut session.timings, publish_start) {
                timings.publish_ms = elapsed_ms(start);
            }
            Ok(sha256_finalize_hex(session.hasher.clone()))
        })();

        if result.is_err() {
            session.cleanup_temp();
        }
        result.map(|revision| (revision, session.timings.take()))
    }

    pub fn write_bytes(
        &self,
        path: &Path,
        bytes: &[u8],
        expected_revision: Option<&str>,
    ) -> Result<String, AtomicWriteError> {
        let write_id = self.begin(
            path,
            expected_revision.map(str::to_string),
            bytes.len() as u64,
        )?;
        self.write_chunk(&write_id, bytes)?;
        self.commit(&write_id)
    }

    #[cfg(test)]
    pub fn abort(&self, write_id: &str) -> bool {
        self.abort_for_owner(write_id, None)
    }

    pub fn abort_for_owner(&self, write_id: &str, owner: Option<&str>) -> bool {
        let session = self.registry.lock().ok().and_then(|mut reg| {
            if let Some(expected_owner) = owner {
                match reg.sessions.get(write_id) {
                    Some(s) if s.owner.as_deref() == Some(expected_owner) => {}
                    _ => return None,
                }
            }
            reg.sessions.remove(write_id)
        });
        if let Some(mut s) = session {
            s.cleanup_temp();
            return true;
        }
        false
    }
}

#[cfg(test)]
pub fn write_pdf_atomically(
    path: &Path,
    bytes: &[u8],
    expected_revision: Option<&str>,
) -> Result<String, AtomicWriteError> {
    AtomicWriteManager::new().write_bytes(path, bytes, expected_revision)
}

// ---------------------------------------------------------------------------
// Comprehensive Unit & Failure-Mode Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicBool;

    fn make_temp_dir(label: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(unique_token(&format!("veditor-aw-{label}")));
        fs::create_dir_all(&dir).expect("create temp dir");
        dir
    }

    fn sha256_hex(data: &[u8]) -> String {
        let mut h = Sha256::new();
        h.update(data);
        sha256_finalize_hex(h)
    }

    fn list_tmp_files(dir: &Path) -> Vec<String> {
        fs::read_dir(dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .filter(|n| n.ends_with(".tmp"))
            .collect()
    }

    #[test]
    fn sha256_matches_nist_vectors_and_streaming_chunks() {
        assert_eq!(
            sha256_hex(b""),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        assert_eq!(
            sha256_hex(b"abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        let payload: Vec<u8> = (0..130_000).map(|i| (i * 37 % 251) as u8).collect();
        let expected = sha256_hex(&payload);
        let mut streamed = Sha256::new();
        for chunk in payload.chunks(1021) {
            streamed.update(chunk);
        }
        assert_eq!(sha256_finalize_hex(streamed), expected);
    }

    #[test]
    fn writes_new_file_with_persian_unicode_path_and_returns_revision() {
        let dir = make_temp_dir("persian-new");
        let file_path = dir.join("کتاب فارسی آزمون ۱.pdf");
        let bytes = b"%PDF-1.7\nhello persian\n%%EOF";

        let rev = write_pdf_atomically(&file_path, bytes, None).expect("write new file");
        assert_eq!(rev, sha256_hex(bytes));
        assert_eq!(fs::read(&file_path).unwrap(), bytes);
        assert!(list_tmp_files(&dir).is_empty());

        let _ = fs::remove_dir_all(&dir);
    }

    fn copy_target(source: &Path, dest: &Path) -> IncrementalTarget {
        serde_json::from_value(serde_json::json!({
            "kind": "copy",
            "sourcePath": source,
            "destinationState": capture_destination_state(dest).unwrap(),
        }))
        .unwrap()
    }

    #[test]
    fn incremental_saves_chain_revisions_and_keep_independent_backups() {
        let dir = make_temp_dir("incremental");
        let file = dir.join("متن.pdf");
        let backup = dir.join(".متن.pdf.veditor.bak");
        let manager = AtomicWriteManager::new();
        let mut bytes = make_synthetic_pdf(b'0', HASH_BUFFER_BYTES + 15);
        fs::write(&file, &bytes).unwrap();
        for update in [b"\nfirst".as_slice(), b"\nsecond"] {
            let begin = manager
                .begin_incremental(
                    &file,
                    IncrementalTarget::Original,
                    sha256_hex(&bytes),
                    bytes.len() as u64,
                    update.len() as u64,
                )
                .unwrap();
            let id = begin.write_id.unwrap();
            assert_eq!(fs::read(&file).unwrap(), bytes);
            for part in update.chunks(2) {
                manager.write_chunk(&id, part).unwrap();
            }
            let (revision, timings) = manager.commit_with_timings(&id).unwrap();
            if let Some(t) = timings {
                assert!(t.seed_ms.unwrap() >= 0.0);
            }
            assert_eq!(fs::read(&backup).unwrap(), bytes);
            bytes.extend_from_slice(update);
            assert_eq!(fs::read(&file).unwrap(), bytes);
            assert_eq!(revision, sha256_hex(&bytes));
        }
        let previous = fs::read(&backup).unwrap();
        let no_op = manager
            .begin_incremental(
                &file,
                IncrementalTarget::Original,
                sha256_hex(&bytes),
                bytes.len() as u64,
                0,
            )
            .unwrap();
        assert_eq!(no_op.revision, Some(sha256_hex(&bytes)));
        assert!(no_op.write_id.is_none());
        assert_eq!(fs::read(&backup).unwrap(), previous);
        assert!(list_tmp_files(&dir).is_empty());
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn incremental_copy_checks_source_and_destination_independently() {
        let dir = make_temp_dir("incremental-copy");
        let src = dir.join("src.pdf");
        let dst = dir.join("copy.pdf");
        let backup = dir.join(".copy.pdf.veditor.bak");
        let original = b"%PDF-1.7\noriginal";
        fs::write(&src, original).unwrap();
        let manager = AtomicWriteManager::new();
        let begin = |target, delta| {
            manager.begin_incremental(&dst, target, sha256_hex(original), original.len() as u64, delta)
        };
        let id = begin(copy_target(&src, &dst), 0).unwrap().write_id.unwrap();
        assert_eq!(manager.commit(&id).unwrap(), sha256_hex(original));
        assert_eq!(fs::read(&dst).unwrap(), original);
        assert!(!backup.exists());

        fs::write(&dst, b"prior").unwrap();
        let id = begin(copy_target(&src, &dst), 3).unwrap().write_id.unwrap();
        manager.write_chunk(&id, b"new").unwrap();
        let expected = [original.as_slice(), b"new"].concat();
        assert_eq!(manager.commit(&id).unwrap(), sha256_hex(&expected));
        assert_eq!(fs::read(&backup).unwrap(), b"prior");
        assert_eq!(fs::read(&dst).unwrap(), expected);
        assert_eq!(fs::read(&src).unwrap(), original);

        let selected = copy_target(&src, &dst);
        fs::write(&dst, b"external edit").unwrap();
        assert!(matches!(begin(selected, 1), Err(AtomicWriteError::Conflict(_))));
        let id = begin(copy_target(&src, &dst), 1).unwrap().write_id.unwrap();
        fs::write(&dst, b"another edit").unwrap();
        manager.write_chunk(&id, b"x").unwrap();
        assert!(matches!(manager.commit(&id), Err(AtomicWriteError::Conflict(_))));
        assert_eq!(fs::read(&dst).unwrap(), b"another edit");
        assert_eq!(fs::read(&backup).unwrap(), b"prior");
        assert!(list_tmp_files(&dir).is_empty());
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn only_a_stale_copy_source_allows_export_from_memory() {
        let dir = make_temp_dir("stale-base");
        let src = dir.join("src.pdf");
        let dst = dir.join("dst.pdf");
        let manager = AtomicWriteManager::new();
        fs::write(&src, b"changed").unwrap();
        let rev = sha256_hex(b"initial");
        for delta in [0, 7] {
            let err = manager
                .begin_incremental(&src, IncrementalTarget::Original, rev.clone(), 7, delta)
                .unwrap_err();
            assert!(matches!(err, AtomicWriteError::Conflict(_)));
        }
        for content in [Some("changed"), Some("short"), None] {
            if let Some(data) = content {
                fs::write(&src, data).unwrap();
            } else {
                fs::remove_file(&src).unwrap();
            }
            let err =
                manager.begin_incremental(&dst, copy_target(&src, &dst), rev.clone(), 7, 1).unwrap_err();
            assert_eq!(AtomicWriteBeginResult::failure(err).code, Some("SOURCE_CHANGED"));
            assert!(!dst.exists());
            assert!(list_tmp_files(&dir).is_empty());
        }
        assert!(manager.active_targets.lock().unwrap().is_empty());
        assert!(manager.registry.lock().unwrap().sessions.is_empty());
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn incremental_rejects_alias_bad_sizes_and_stale_original_after_begin() {
        let dir = make_temp_dir("incremental-guard");
        let src = dir.join("src.pdf");
        let alias = dir.join("link.pdf");
        fs::write(&src, b"base").unwrap();
        fs::hard_link(&src, &alias).unwrap();
        let manager = AtomicWriteManager::new();
        let rev = sha256_hex(b"base");
        assert!(matches!(
            manager.begin_incremental(&alias, copy_target(&src, &alias), rev.clone(), 4, 1),
            Err(AtomicWriteError::Conflict(_))
        ));
        assert!(serde_json::from_str::<IncrementalTarget>(r#"{"kind":"copy","sourcePath":"src.pdf"}"#)
            .is_err());
        let begin =
            |size| manager.begin_incremental(&src, IncrementalTarget::Original, rev.clone(), size, 2);
        assert!(matches!(begin(u64::MAX), Err(AtomicWriteError::InvalidPayload(_))));
        assert!(matches!(begin(3), Err(AtomicWriteError::Conflict(_))));
        let id = begin(4).unwrap().write_id.unwrap();
        assert!(matches!(begin(4), Err(AtomicWriteError::ConcurrentWrite(_))));
        assert!(manager.abort(&id));
        let id = begin(4).unwrap().write_id.unwrap();
        assert!(manager.write_chunk(&id, b"abc").is_err());
        let id = begin(4).unwrap().write_id.unwrap();
        manager.write_chunk(&id, b"a").unwrap();
        assert!(manager.commit(&id).is_err());
        assert_eq!(fs::read(&src).unwrap(), b"base");
        let id = begin(4).unwrap().write_id.unwrap();
        manager.write_chunk(&id, b"ab").unwrap();
        fs::write(&src, b"edit").unwrap();
        assert!(matches!(manager.commit(&id), Err(AtomicWriteError::Conflict(_))));
        assert_eq!(fs::read(&src).unwrap(), b"edit");
        assert!(!dir.join(".src.pdf.veditor.bak").exists());
        assert!(list_tmp_files(&dir).is_empty());
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn incremental_disk_full_after_staging_preserves_original_and_prior_backup() {
        let dir = make_temp_dir("incremental-disk-full");
        let src = dir.join("src.pdf");
        let bak = dir.join(".src.pdf.veditor.bak");
        fs::write(&src, b"base").unwrap();
        fs::write(&bak, b"prior").unwrap();
        let manager = AtomicWriteManager::with_hooks(TestHooks {
            on_before_write_chunk: Some(Box::new(|| Err(AtomicWriteError::DiskFull("full".into())))),
            ..Default::default()
        });
        let id = manager
            .begin_incremental(&src, IncrementalTarget::Original, sha256_hex(b"base"), 4, 1)
            .unwrap()
            .write_id
            .unwrap();
        assert!(matches!(manager.write_chunk(&id, b"x"), Err(AtomicWriteError::DiskFull(_))));
        assert_eq!(fs::read(&src).unwrap(), b"base");
        assert_eq!(fs::read(&bak).unwrap(), b"prior");
        assert!(list_tmp_files(&dir).is_empty());
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn overlapped_sync_failure_discards_ready_backup_and_allows_retry() {
        let dir = make_temp_dir("overlap-sync");
        let target = dir.join("original.pdf");
        let backup = dir.join(".original.pdf.veditor.bak");
        fs::write(&target, b"base").unwrap();
        fs::write(&backup, b"prior").unwrap();
        let (tx, rx) = std::sync::mpsc::channel();
        let rx = Mutex::new(rx);
        let first = AtomicBool::new(true);
        let manager = AtomicWriteManager::with_hooks(TestHooks {
            overlap: true,
            on_backup_staged: Some(Box::new(move || tx.send(()).unwrap())),
            on_before_sync: Some(Box::new(move || {
                // Require actual overlap, with no assumptions about disk speed.
                rx.lock().unwrap().recv_timeout(std::time::Duration::from_secs(5)).unwrap();
                if first.swap(false, Ordering::SeqCst) {
                    return Err(AtomicWriteError::DiskFull("injected sync failure".into()));
                }
                Ok(())
            })),
            ..Default::default()
        });
        let save = || {
            let id = manager
                .begin_incremental(&target, IncrementalTarget::Original, sha256_hex(b"base"), 4, 3)
                .unwrap().write_id.unwrap();
            manager.write_chunk(&id, b"ink").unwrap();
            manager.commit_with_timings(&id)
        };
        assert!(matches!(save(), Err(AtomicWriteError::DiskFull(_))));
        assert_eq!(fs::read(&target).unwrap(), b"base");
        assert_eq!(fs::read(&backup).unwrap(), b"prior");
        assert!(list_tmp_files(&dir).is_empty());

        let (revision, timings) = save().unwrap();
        assert_eq!(revision, sha256_hex(b"baseink"));
        if let Some(t) = timings {
            assert_eq!(t.overlapped, Some(true));
        }
        assert_eq!(fs::read(&target).unwrap(), b"baseink");
        assert_eq!(fs::read(&backup).unwrap(), b"base");
        assert!(list_tmp_files(&dir).is_empty());
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn overlapped_backup_failure_never_publishes_the_synced_pdf() {
        let dir = make_temp_dir("overlap-backup-error");
        let target = dir.join("original.pdf");
        let backup = dir.join(".original.pdf.veditor.bak");
        fs::write(&target, b"base").unwrap();
        fs::write(&backup, b"prior").unwrap();
        let manager = AtomicWriteManager::with_hooks(TestHooks {
            overlap: true,
            ..Default::default()
        });
        let id = manager
            .begin_incremental(&target, IncrementalTarget::Original, sha256_hex(b"base"), 4, 3)
            .unwrap().write_id.unwrap();
        manager.write_chunk(&id, b"ink").unwrap();
        // A same-size external edit must fail even if timestamps match.
        fs::write(&target, b"edit").unwrap();
        assert!(matches!(manager.commit(&id), Err(AtomicWriteError::Conflict(_))));
        assert_eq!(fs::read(&target).unwrap(), b"edit");
        assert_eq!(fs::read(&backup).unwrap(), b"prior");
        assert!(list_tmp_files(&dir).is_empty());
        fs::remove_dir_all(dir).unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn existing_writer_disables_overlap_without_blocking_serial_save() {
        let dir = make_temp_dir("overlap-fallback");
        let target = dir.join("original.pdf");
        fs::write(&target, b"base").unwrap();
        let writer = OpenOptions::new().write(true).open(&target).unwrap();
        let manager = AtomicWriteManager::with_hooks(TestHooks {
            overlap: true,
            on_backup_staged: Some(Box::new(|| panic!("expected serial fallback"))),
            on_before_sync: Some(Box::new({
                let held = Mutex::new(Some(writer));
                move || {
                    drop(held.lock().unwrap().take());
                    Ok(())
                }
            })),
            ..Default::default()
        });
        let id = manager
            .begin_incremental(&target, IncrementalTarget::Original, sha256_hex(b"base"), 4, 3)
            .unwrap().write_id.unwrap();
        manager.write_chunk(&id, b"ink").unwrap();
        manager.commit(&id).unwrap();
        assert_eq!(fs::read(&target).unwrap(), b"baseink");
        assert_eq!(fs::read(dir.join(".original.pdf.veditor.bak")).unwrap(), b"base");
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn overlapped_backup_rechecks_target_after_join() {
        let dir = make_temp_dir("overlap-conflict");
        let target = dir.join("original.pdf");
        let backup = dir.join(".original.pdf.veditor.bak");
        fs::write(&target, b"base").unwrap();
        fs::write(&backup, b"prior").unwrap();
        let staged = Arc::new(AtomicBool::new(false));
        let seen = staged.clone();
        let manager = AtomicWriteManager::with_hooks(TestHooks {
            overlap: true,
            on_backup_staged: Some(Box::new(move || seen.store(true, Ordering::SeqCst))),
            on_after_hash_before_backup: Some(Box::new(|path| fs::write(path, b"external").unwrap())),
            ..Default::default()
        });
        let id = manager
            .begin_incremental(&target, IncrementalTarget::Original, sha256_hex(b"base"), 4, 3)
            .unwrap().write_id.unwrap();
        manager.write_chunk(&id, b"ink").unwrap();
        assert!(matches!(manager.commit(&id), Err(AtomicWriteError::Conflict(_))));
        assert!(staged.load(Ordering::SeqCst));
        assert_eq!(fs::read(&target).unwrap(), b"external");
        assert_eq!(fs::read(&backup).unwrap(), b"prior");
        assert!(list_tmp_files(&dir).is_empty());
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn commit_timings_are_opt_in_and_scoped_to_the_session() {
        let dir = make_temp_dir("timings");
        let target = dir.join("sample.pdf");
        let manager = AtomicWriteManager::new();
        let data = b"%PDF-1.7\nexample\n%%EOF";
        let mut expected = None;
        for existing in [false, true] {
            let id = manager.begin(&target, expected, data.len() as u64).unwrap();
            for chunk in data.chunks(8) {
                manager.write_chunk(&id, chunk).unwrap();
            }
            let (revision, timings) = manager.commit_with_timings(&id).unwrap();
            assert_eq!(revision, sha256_hex(data));
            expected = Some(revision.clone());
            let response = AtomicWriteResult::success(revision, timings);
            let json = serde_json::to_value(response).unwrap();
            if option_env!("VITE_TAURI_SAVE_PROFILE") == Some("1") {
                let metrics = &json["timings"];
                for field in ["writeAndHashMs", "syncMs", "publishMs"] {
                    assert!(metrics[field].as_f64().unwrap() >= 0.0);
                }
                assert_eq!(metrics["backupAndVerifyMs"].is_number(), existing);
                assert_eq!(metrics.as_object().unwrap().len(), 4);
            } else {
                assert!(json.get("timings").is_none());
            }
        }
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn replaces_existing_file_and_keeps_healthy_backup() {
        let dir = make_temp_dir("replace-backup");
        let file_path = dir.join("کتاب اصلی.pdf");
        let original = b"%PDF-1.7\noriginal-v1\n%%EOF";
        let updated = b"%PDF-1.7\nupdated-v2-with-notes\n%%EOF";
        fs::write(&file_path, original).unwrap();
        let original_rev = sha256_hex(original);

        let new_rev =
            write_pdf_atomically(&file_path, updated, Some(&original_rev)).expect("atomic replace");
        assert_eq!(new_rev, sha256_hex(updated));
        assert_eq!(fs::read(&file_path).unwrap(), updated);
        let backup = dir.join(".کتاب اصلی.pdf.veditor.bak");
        assert_eq!(fs::read(&backup).unwrap(), original);
        assert!(list_tmp_files(&dir).is_empty());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn rejects_external_modification_before_save_without_touching_original() {
        let dir = make_temp_dir("external-change");
        let file_path = dir.join("doc.pdf");
        let initial = b"%PDF-1.7\ninitial\n%%EOF";
        let external = b"%PDF-1.7\nmodified-by-other-app\n%%EOF";
        fs::write(&file_path, external).unwrap();
        let stale_rev = sha256_hex(initial);

        let err = write_pdf_atomically(&file_path, b"%PDF-1.7\nours\n%%EOF", Some(&stale_rev))
            .expect_err("must detect conflict");
        assert!(matches!(err, AtomicWriteError::Conflict(_)));
        assert_eq!(fs::read(&file_path).unwrap(), external);
        assert!(!dir.join(".doc.pdf.veditor.bak").exists());
        assert!(list_tmp_files(&dir).is_empty());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn detects_mid_save_toctou_modification_and_preserves_external_file() {
        let dir = make_temp_dir("toctou");
        let file_path = dir.join("race.pdf");
        let original = b"%PDF-1.7\nv1\n%%EOF";
        let external = b"%PDF-1.7\nexternal-mid-save-longer\n%%EOF";
        fs::write(&file_path, original).unwrap();
        let original_rev = sha256_hex(original);

        let injected = Arc::new(AtomicBool::new(false));
        let injected_clone = Arc::clone(&injected);
        let manager = AtomicWriteManager::with_hooks(TestHooks {
            on_after_hash_before_backup: Some(Box::new(move |target| {
                if !injected_clone.swap(true, Ordering::SeqCst) {
                    fs::write(target, external).unwrap();
                }
            })),
            ..Default::default()
        });

        let id = manager.begin(&file_path, Some(original_rev), b"%PDF-1.7\nours\n%%EOF".len() as u64).unwrap();
        manager.write_chunk(&id, b"%PDF-1.7\nours\n%%EOF").unwrap();
        let err = manager.commit(&id).expect_err("must detect TOCTOU");
        assert!(matches!(err, AtomicWriteError::Conflict(_)));
        assert_eq!(fs::read(&file_path).unwrap(), external);
        assert!(list_tmp_files(&dir).is_empty());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn simulated_crash_or_abort_cleans_temp_and_keeps_original() {
        let dir = make_temp_dir("abort");
        let file_path = dir.join("keep.pdf");
        let original = b"%PDF-1.7\nsafe-original\n%%EOF";
        fs::write(&file_path, original).unwrap();
        let rev = sha256_hex(original);

        let manager = AtomicWriteManager::new();
        let id = manager.begin(&file_path, Some(rev), b"%PDF-1.7\npartial".len() as u64).unwrap();
        manager.write_chunk(&id, b"%PDF-1.7\npartial").unwrap();
        assert_eq!(list_tmp_files(&dir).len(), 1);
        assert!(manager.abort(&id));
        assert_eq!(fs::read(&file_path).unwrap(), original);
        assert!(list_tmp_files(&dir).is_empty());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn simulated_disk_full_cleans_temp_and_keeps_original() {
        let dir = make_temp_dir("disk-full");
        let file_path = dir.join("full.pdf");
        let original = b"%PDF-1.7\noriginal-before-enospc\n%%EOF";
        fs::write(&file_path, original).unwrap();
        let rev = sha256_hex(original);

        let manager = AtomicWriteManager::with_hooks(TestHooks {
            on_before_write_chunk: Some(Box::new(|| {
                Err(AtomicWriteError::DiskFull("simulated ENOSPC".to_string()))
            })),
            ..Default::default()
        });

        let id = manager.begin(&file_path, Some(rev), b"new data".len() as u64).unwrap();
        let err = manager.write_chunk(&id, b"new data").expect_err("must fail disk full");
        assert!(matches!(err, AtomicWriteError::DiskFull(_)));
        assert_eq!(fs::read(&file_path).unwrap(), original);
        assert!(list_tmp_files(&dir).is_empty());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn simulated_rename_lock_failure_preserves_original_and_backup() {
        let dir = make_temp_dir("rename-fail");
        let file_path = dir.join("locked.pdf");
        let original = b"%PDF-1.7\nlocked-original\n%%EOF";
        fs::write(&file_path, original).unwrap();
        let rev = sha256_hex(original);

        let manager = AtomicWriteManager::with_hooks(TestHooks {
            on_before_commit_rename: Some(Box::new(|_src, _dst| {
                Err(AtomicWriteError::Locked("simulated sharing violation".to_string()))
            })),
            ..Default::default()
        });

        let id = manager.begin(&file_path, Some(rev), b"%PDF-1.7\nnew-content\n%%EOF".len() as u64).unwrap();
        manager.write_chunk(&id, b"%PDF-1.7\nnew-content\n%%EOF").unwrap();
        let err = manager.commit(&id).expect_err("must fail rename");
        assert!(matches!(err, AtomicWriteError::Locked(_)));
        assert_eq!(fs::read(&file_path).unwrap(), original);
        assert_eq!(fs::read(dir.join(".locked.pdf.veditor.bak")).unwrap(), original);
        assert!(list_tmp_files(&dir).is_empty());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn rejects_readonly_file_without_creating_temp_or_backup() {
        let dir = make_temp_dir("readonly");
        let file_path = dir.join("ro.pdf");
        let original = b"%PDF-1.7\nreadonly-content\n%%EOF";
        fs::write(&file_path, original).unwrap();
        let mut perms = fs::metadata(&file_path).unwrap().permissions();
        perms.set_readonly(true);
        fs::set_permissions(&file_path, perms).unwrap();

        let err = write_pdf_atomically(&file_path, b"%PDF-1.7\noverwrite\n%%EOF", None)
            .expect_err("must reject read-only file");
        assert!(matches!(err, AtomicWriteError::ReadOnly(_)));
        assert_eq!(fs::read(&file_path).unwrap(), original);
        assert!(!dir.join(".ro.pdf.veditor.bak").exists());
        assert!(list_tmp_files(&dir).is_empty());

        let mut restore = fs::metadata(&file_path).unwrap().permissions();
        restore.set_readonly(false);
        fs::set_permissions(&file_path, restore).unwrap();
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn prevents_concurrent_writes_to_same_path() {
        let dir = make_temp_dir("concurrent");
        let file_path = dir.join("busy.pdf");
        fs::write(&file_path, b"%PDF-1.7\ninit\n%%EOF").unwrap();

        let manager = AtomicWriteManager::new();
        let id1 = manager.begin(&file_path, None, b"%PDF-1.7\nfinal\n%%EOF".len() as u64).expect("first lock succeeds");
        let err = manager.begin(&file_path, None, b"%PDF-1.7\nfinal\n%%EOF".len() as u64).expect_err("second lock must fail");
        assert!(matches!(err, AtomicWriteError::ConcurrentWrite(_)));

        assert!(manager.abort(&id1));
        let id2 = manager.begin(&file_path, None, b"%PDF-1.7\nfinal\n%%EOF".len() as u64).expect("lock succeeds after abort");
        manager.write_chunk(&id2, b"%PDF-1.7\nfinal\n%%EOF").unwrap();
        manager.commit(&id2).unwrap();
        assert_eq!(fs::read(&file_path).unwrap(), b"%PDF-1.7\nfinal\n%%EOF");

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn preserves_unix_permissions_and_follows_symlinks() {
        use std::os::unix::fs::{symlink, PermissionsExt};
        let dir = make_temp_dir("unix-perms-symlink");
        let real_path = dir.join("real.pdf");
        let link_path = dir.join("link.pdf");
        fs::write(&real_path, b"%PDF-1.7\norig\n%%EOF").unwrap();
        fs::set_permissions(&real_path, fs::Permissions::from_mode(0o640)).unwrap();
        symlink(&real_path, &link_path).unwrap();

        write_pdf_atomically(&link_path, b"%PDF-1.7\nnew\n%%EOF", None).expect("write through symlink");
        assert!(fs::symlink_metadata(&link_path).unwrap().file_type().is_symlink());
        assert_eq!(fs::read(&real_path).unwrap(), b"%PDF-1.7\nnew\n%%EOF");
        let mode = fs::metadata(&real_path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o640);
        assert!(list_tmp_files(&dir).is_empty());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn backup_is_independent_from_target_after_save_and_failed_rename() {
        let dir = make_temp_dir("backup-independent");
        let file_path = dir.join("doc.pdf");
        let backup_path = dir.join(".doc.pdf.veditor.bak");
        let v1 = b"%PDF-1.7\nhealthy-v1-backup\n%%EOF";
        let v2 = b"%PDF-1.7\nupdated-v2-content\n%%EOF";
        let v3 = b"%PDF-1.7\nupdated-v3-content\n%%EOF";
        let in_place_corrupt = b"CORRUPT-IN-PLACE-WRITE-BYTES";

        fs::write(&file_path, v1).unwrap();
        let rev1 = sha256_hex(v1);
        let rev2 = write_pdf_atomically(&file_path, v2, Some(&rev1)).expect("save v2");
        assert_eq!(fs::read(&backup_path).unwrap(), v1);

        // Simulate an external app mutating `target` in-place (same inode, no rename).
        {
            let mut f = OpenOptions::new().write(true).open(&file_path).unwrap();
            f.write_all(in_place_corrupt).unwrap();
            f.sync_all().unwrap();
        }
        assert_eq!(
            fs::read(&backup_path).unwrap(),
            v1,
            "in-place mutation of target must never alter .veditor.bak"
        );

        // Restore v2 and verify independence when commit rename fails.
        fs::write(&file_path, v2).unwrap();
        let manager = AtomicWriteManager::with_hooks(TestHooks {
            on_before_commit_rename: Some(Box::new(|_src, _dst| {
                Err(AtomicWriteError::Locked("simulated rename lock".to_string()))
            })),
            ..Default::default()
        });
        let id = manager.begin(&file_path, Some(rev2), v3.len() as u64).unwrap();
        manager.write_chunk(&id, v3).unwrap();
        assert!(matches!(manager.commit(&id), Err(AtomicWriteError::Locked(_))));
        assert_eq!(fs::read(&backup_path).unwrap(), v2);

        {
            let mut f = OpenOptions::new().write(true).open(&file_path).unwrap();
            f.write_all(in_place_corrupt).unwrap();
            f.sync_all().unwrap();
        }
        assert_eq!(
            fs::read(&backup_path).unwrap(),
            v2,
            "failed rename must not leave .veditor.bak hard-linked to live target"
        );
        assert!(list_tmp_files(&dir).is_empty());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn mid_save_conflict_preserves_previous_healthy_backup() {
        let dir = make_temp_dir("conflict-keeps-bak");
        let file_path = dir.join("doc.pdf");
        let backup_path = dir.join(".doc.pdf.veditor.bak");
        let v1 = b"%PDF-1.7\nhealthy-v1\n%%EOF";
        let v2 = b"%PDF-1.7\nhealthy-v2\n%%EOF";
        let v3 = b"%PDF-1.7\nnew-v3\n%%EOF";
        let external = b"%PDF-1.7\nexternal-mid-save-overwrite\n%%EOF";

        fs::write(&file_path, v1).unwrap();
        let rev1 = sha256_hex(v1);
        let rev2 = write_pdf_atomically(&file_path, v2, Some(&rev1)).expect("save v2");
        assert_eq!(fs::read(&backup_path).unwrap(), v1);

        let injected = Arc::new(AtomicBool::new(false));
        let injected_clone = Arc::clone(&injected);
        let manager = AtomicWriteManager::with_hooks(TestHooks {
            on_after_hash_before_backup: Some(Box::new(move |target| {
                if !injected_clone.swap(true, Ordering::SeqCst) {
                    fs::write(target, external).unwrap();
                }
            })),
            ..Default::default()
        });

        let id = manager.begin(&file_path, Some(rev2), v3.len() as u64).unwrap();
        manager.write_chunk(&id, v3).unwrap();
        let err = manager.commit(&id).expect_err("must detect mid-save conflict");
        assert!(matches!(err, AtomicWriteError::Conflict(_)));
        assert_eq!(fs::read(&file_path).unwrap(), external);
        assert_eq!(
            fs::read(&backup_path).unwrap(),
            v1,
            "mid-save conflict must not overwrite previous healthy .veditor.bak"
        );
        assert!(list_tmp_files(&dir).is_empty());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn hash_file_sha256_matches_in_memory_hash() {
        let dir = make_temp_dir("hash-file");
        let file_path = dir.join("sample.pdf");
        let payload: Vec<u8> = (0..1_250_000).map(|i| ((i * 31) % 253) as u8).collect();
        fs::write(&file_path, &payload).unwrap();
        assert_eq!(hash_file_sha256(&file_path).unwrap(), sha256_hex(&payload));
        let _ = fs::remove_dir_all(&dir);
    }

    fn make_synthetic_pdf(label: u8, size: usize) -> Vec<u8> {
        let mut data = vec![label; size];
        let header = b"%PDF-1.7\n";
        let trailer = b"\n%%EOF\n";
        data[..header.len()].copy_from_slice(header);
        let end = data.len();
        data[end - trailer.len()..].copy_from_slice(trailer);
        data
    }

    fn write_ready_and_wait_for_kill(ready_file: &Path) -> ! {
        let mut f = File::create(ready_file).expect("create ready marker");
        f.write_all(b"ready").expect("write ready marker");
        f.sync_all().expect("sync ready marker");
        drop(f);
        loop {
            std::thread::sleep(std::time::Duration::from_secs(30));
        }
    }

    #[test]
    fn crash_worker_entry() {
        let Ok(stage) = std::env::var("VEDITOR_CRASH_STAGE") else {
            return;
        };
        let target = PathBuf::from(std::env::var("VEDITOR_CRASH_TARGET").expect("target env"));
        let expected_rev = std::env::var("VEDITOR_CRASH_REV").expect("rev env");
        let ready_file = PathBuf::from(std::env::var("VEDITOR_CRASH_READY_FILE").expect("ready env"));
        let payload = make_synthetic_pdf(b'N', 512 * 1024);

        match stage.as_str() {
            "mid_delta" | "overlap_staged" => {
                let manager = if stage == "overlap_staged" {
                    let ready = ready_file.clone();
                    AtomicWriteManager::with_hooks(TestHooks {
                        overlap: true,
                        on_backup_staged: Some(Box::new(move || write_ready_and_wait_for_kill(&ready))),
                        ..Default::default()
                    })
                } else {
                    AtomicWriteManager::new()
                };
                let id = manager
                    .begin_incremental(
                        &target,
                        IncrementalTarget::Original,
                        expected_rev,
                        fs::metadata(&target).unwrap().len(),
                        payload.len() as u64,
                    )
                    .unwrap()
                    .write_id
                    .unwrap();
                if stage == "overlap_staged" {
                    manager.write_chunk(&id, &payload).unwrap();
                    manager.commit(&id).unwrap();
                    panic!("worker should have been killed during backup staging");
                }
                manager.write_chunk(&id, &payload[..256 * 1024]).unwrap();
                write_ready_and_wait_for_kill(&ready_file);
            }
            "mid_chunk_write" => {
                let manager = AtomicWriteManager::new();
                let id = manager
                    .begin(&target, Some(expected_rev), payload.len() as u64)
                    .expect("begin");
                manager.write_chunk(&id, &payload[..256 * 1024]).expect("partial chunk");
                write_ready_and_wait_for_kill(&ready_file);
            }
            "before_backup_replace" => {
                let ready = ready_file.clone();
                let manager = AtomicWriteManager::with_hooks(TestHooks {
                    on_before_backup_replace: Some(Box::new(move |_src, _dst| {
                        write_ready_and_wait_for_kill(&ready);
                    })),
                    ..Default::default()
                });
                let id = manager
                    .begin(&target, Some(expected_rev), payload.len() as u64)
                    .expect("begin");
                manager.write_chunk(&id, &payload).expect("write chunk");
                let _ = manager.commit(&id);
                panic!("crash worker should have been killed before backup replace");
            }
            "before_commit_rename" => {
                let ready = ready_file.clone();
                let manager = AtomicWriteManager::with_hooks(TestHooks {
                    on_before_commit_rename: Some(Box::new(move |_src, _dst| {
                        write_ready_and_wait_for_kill(&ready);
                    })),
                    ..Default::default()
                });
                let id = manager
                    .begin(&target, Some(expected_rev), payload.len() as u64)
                    .expect("begin");
                manager.write_chunk(&id, &payload).expect("write chunk");
                let _ = manager.commit(&id);
                panic!("crash worker should have been killed before commit rename");
            }
            other => panic!("unknown VEDITOR_CRASH_STAGE: {other}"),
        }
    }

    fn run_real_process_kill_at_stage(
        stage: &str,
        target: &Path,
        expected_rev: &str,
        ready_file: &Path,
    ) {
        use std::process::{Command, Stdio};

        let exe = std::env::current_exe().expect("current test binary path");
        let mut child = Command::new(exe)
            .args(["--exact", "atomic_write::tests::crash_worker_entry", "--nocapture"])
            .env("VEDITOR_CRASH_STAGE", stage)
            .env("VEDITOR_CRASH_TARGET", target)
            .env("VEDITOR_CRASH_REV", expected_rev)
            .env("VEDITOR_CRASH_READY_FILE", ready_file)
            .stdin(Stdio::null())
            .stdout(Stdio::inherit())
            .stderr(Stdio::inherit())
            .spawn()
            .expect("spawn crash worker subprocess");

        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(15);
        while !ready_file.exists() {
            if let Some(status) = child.try_wait().expect("poll crash worker") {
                panic!("crash worker exited early at stage {stage}: {status}");
            }
            assert!(
                std::time::Instant::now() < deadline,
                "timed out waiting for crash worker ready signal at stage {stage}"
            );
            std::thread::sleep(std::time::Duration::from_millis(15));
        }

        // Send genuine OS abrupt kill: SIGKILL on Unix, TerminateProcess on Windows.
        child.kill().expect("kill crash worker process");
        let status = child.wait().expect("wait killed crash worker");
        assert!(!status.success(), "killed worker must not exit cleanly");
        #[cfg(unix)]
        {
            use std::os::unix::process::ExitStatusExt;
            assert_eq!(status.signal(), Some(9), "expected real SIGKILL (signal 9)");
        }
    }

    #[test]
    fn real_sigkill_during_overlap_keeps_both_previous_files() {
        let dir = make_temp_dir("sigkill-overlap");
        let file = dir.join("src.pdf");
        let backup = dir.join(".src.pdf.veditor.bak");
        fs::write(&file, b"base").unwrap();
        fs::write(&backup, b"prior").unwrap();
        run_real_process_kill_at_stage("overlap_staged", &file, &sha256_hex(b"base"), &dir.join("ready"));
        assert_eq!(fs::read(&file).unwrap(), b"base");
        assert_eq!(fs::read(&backup).unwrap(), b"prior");
        assert!(list_tmp_files(&dir).len() >= 2);
        write_pdf_atomically(&file, b"next", Some(&sha256_hex(b"base"))).unwrap();
        assert_eq!(fs::read(&file).unwrap(), b"next");
        assert_eq!(fs::read(&backup).unwrap(), b"base");
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn real_sigkill_mid_delta_preserves_original_and_previous_backup() {
        let dir = make_temp_dir("sigkill-mid-delta");
        let file = dir.join("src.pdf");
        let backup = dir.join(".src.pdf.veditor.bak");
        fs::write(&file, b"base").unwrap();
        fs::write(&backup, b"prior").unwrap();
        run_real_process_kill_at_stage("mid_delta", &file, &sha256_hex(b"base"), &dir.join("ready"));
        assert_eq!(fs::read(&file).unwrap(), b"base");
        assert_eq!(fs::read(&backup).unwrap(), b"prior");
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn real_sigkill_mid_chunk_write_preserves_original_and_previous_backup() {
        let dir = make_temp_dir("sigkill-mid-chunk");
        let file_path = dir.join("کتاب آزمایشی.pdf");
        let backup_path = dir.join(".کتاب آزمایشی.pdf.veditor.bak");
        let ready_file = dir.join("ready.flag");
        let prev_v1 = make_synthetic_pdf(b'1', 256 * 1024);
        let orig_v2 = make_synthetic_pdf(b'2', 512 * 1024);
        let next_v3 = make_synthetic_pdf(b'3', 384 * 1024);

        fs::write(&file_path, &orig_v2).unwrap();
        fs::write(&backup_path, &prev_v1).unwrap();
        let rev_v2 = sha256_hex(&orig_v2);

        run_real_process_kill_at_stage("mid_chunk_write", &file_path, &rev_v2, &ready_file);

        assert_eq!(fs::read(&file_path).unwrap(), orig_v2);
        assert_eq!(fs::read(&backup_path).unwrap(), prev_v1);
        assert!(
            !list_tmp_files(&dir).is_empty(),
            "orphaned .tmp file confirms abrupt termination bypassed Drop"
        );

        let rev_v3 = write_pdf_atomically(&file_path, &next_v3, Some(&rev_v2))
            .expect("subsequent save succeeds despite orphaned temp file");
        assert_eq!(rev_v3, sha256_hex(&next_v3));
        assert_eq!(fs::read(&file_path).unwrap(), next_v3);
        assert_eq!(fs::read(&backup_path).unwrap(), orig_v2);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn real_sigkill_before_backup_replace_preserves_original_and_previous_backup() {
        let dir = make_temp_dir("sigkill-before-bak");
        let file_path = dir.join("doc-bak.pdf");
        let backup_path = dir.join(".doc-bak.pdf.veditor.bak");
        let ready_file = dir.join("ready.flag");
        let prev_v1 = make_synthetic_pdf(b'A', 256 * 1024);
        let orig_v2 = make_synthetic_pdf(b'B', 512 * 1024);
        let next_v3 = make_synthetic_pdf(b'C', 384 * 1024);

        fs::write(&file_path, &orig_v2).unwrap();
        fs::write(&backup_path, &prev_v1).unwrap();
        let rev_v2 = sha256_hex(&orig_v2);

        run_real_process_kill_at_stage("before_backup_replace", &file_path, &rev_v2, &ready_file);

        assert_eq!(fs::read(&file_path).unwrap(), orig_v2);
        assert_eq!(fs::read(&backup_path).unwrap(), prev_v1);
        assert!(
            list_tmp_files(&dir).len() >= 2,
            "both staged PDF and temp backup must remain after abrupt kill before backup promotion"
        );

        let rev_v3 = write_pdf_atomically(&file_path, &next_v3, Some(&rev_v2))
            .expect("subsequent save succeeds after crash before backup replace");
        assert_eq!(rev_v3, sha256_hex(&next_v3));
        assert_eq!(fs::read(&file_path).unwrap(), next_v3);
        assert_eq!(fs::read(&backup_path).unwrap(), orig_v2);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn real_sigkill_before_commit_rename_preserves_original_and_independent_backup() {
        let dir = make_temp_dir("sigkill-before-rename");
        let file_path = dir.join("doc-rename.pdf");
        let backup_path = dir.join(".doc-rename.pdf.veditor.bak");
        let ready_file = dir.join("ready.flag");
        let prev_v1 = make_synthetic_pdf(b'X', 256 * 1024);
        let orig_v2 = make_synthetic_pdf(b'Y', 512 * 1024);
        let next_v3 = make_synthetic_pdf(b'Z', 384 * 1024);

        fs::write(&file_path, &orig_v2).unwrap();
        fs::write(&backup_path, &prev_v1).unwrap();
        let rev_v2 = sha256_hex(&orig_v2);

        run_real_process_kill_at_stage("before_commit_rename", &file_path, &rev_v2, &ready_file);

        assert_eq!(fs::read(&file_path).unwrap(), orig_v2);
        assert_eq!(fs::read(&backup_path).unwrap(), orig_v2);
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            let t_meta = fs::metadata(&file_path).unwrap();
            let b_meta = fs::metadata(&backup_path).unwrap();
            assert_ne!(t_meta.ino(), b_meta.ino(), "backup must not share inode with target");
            assert_eq!(t_meta.nlink(), 1);
            assert_eq!(b_meta.nlink(), 1);
        }
        assert!(
            !list_tmp_files(&dir).is_empty(),
            "orphaned staged PDF confirms abrupt termination before rename"
        );

        let rev_v3 = write_pdf_atomically(&file_path, &next_v3, Some(&rev_v2))
            .expect("subsequent save succeeds after crash before commit rename");
        assert_eq!(rev_v3, sha256_hex(&next_v3));
        assert_eq!(fs::read(&file_path).unwrap(), next_v3);
        assert_eq!(fs::read(&backup_path).unwrap(), orig_v2);

        // Verify in-place mutation of target does not corrupt the backup.
        {
            let mut f = OpenOptions::new().write(true).open(&file_path).unwrap();
            f.write_all(b"MUTATED-IN-PLACE").unwrap();
            f.sync_all().unwrap();
        }
        assert_eq!(fs::read(&backup_path).unwrap(), orig_v2);

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(windows)]
    #[test]
    fn real_windows_exclusive_lock_rejects_save_and_preserves_original() {
        use std::os::windows::fs::OpenOptionsExt;

        let dir = make_temp_dir("win-exclusive-lock");
        let file_path = dir.join("locked-win.pdf");
        let original = b"%PDF-1.7\nwindows-locked-original\n%%EOF";
        fs::write(&file_path, original).unwrap();
        let rev = sha256_hex(original);

        // Hold an exclusive OS handle (share_mode = 0) simulating another viewer locking the file.
        let lock_handle = OpenOptions::new()
            .read(true)
            .write(true)
            .share_mode(0)
            .open(&file_path)
            .expect("acquire exclusive Windows handle");

        let err = write_pdf_atomically(&file_path, b"%PDF-1.7\nshould-fail\n%%EOF", Some(&rev))
            .expect_err("must fail while locked exclusively on Windows");
        assert!(
            matches!(err, AtomicWriteError::Locked(_)),
            "expected Locked error, got {err:?}"
        );
        drop(lock_handle);

        assert_eq!(fs::read(&file_path).unwrap(), original);
        assert!(list_tmp_files(&dir).is_empty());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn rejects_empty_truncated_and_oversized_writes_without_touching_target() {
        let dir = make_temp_dir("length-checks");
        let file_path = dir.join("doc.pdf");
        let original = b"%PDF-1.7\noriginal-safe\n%%EOF";
        fs::write(&file_path, original).unwrap();
        let rev = sha256_hex(original);
        let manager = AtomicWriteManager::new();

        // 0-byte expected size rejected immediately at begin().
        assert!(matches!(
            manager.begin(&file_path, Some(rev.clone()), 0),
            Err(AtomicWriteError::InvalidPayload(_))
        ));
        assert!(list_tmp_files(&dir).is_empty());

        // Truncated commit rejected before modifying target or creating backup.
        let id_short = manager.begin(&file_path, Some(rev.clone()), 20).unwrap();
        manager.write_chunk(&id_short, b"%PDF-1.7\n").unwrap();
        assert!(matches!(
            manager.commit(&id_short),
            Err(AtomicWriteError::InvalidPayload(_))
        ));
        assert_eq!(fs::read(&file_path).unwrap(), original);
        assert!(!dir.join(".doc.pdf.veditor.bak").exists());
        assert!(list_tmp_files(&dir).is_empty());

        // Oversized chunk rejected and temp cleaned up.
        let id_over = manager.begin(&file_path, Some(rev), 5).unwrap();
        assert!(matches!(
            manager.write_chunk(&id_over, b"123456"),
            Err(AtomicWriteError::InvalidPayload(_))
        ));
        assert_eq!(fs::read(&file_path).unwrap(), original);
        assert!(list_tmp_files(&dir).is_empty());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn paths_refer_to_same_file_detects_symlinks_and_hard_links() {
        let dir = make_temp_dir("same-file-id");
        let original_path = dir.join("original.pdf");
        let hard_link_path = dir.join("hardlink.pdf");
        let copy_path = dir.join("separate.pdf");
        let payload = b"%PDF-1.7\nsource\n%%EOF";
        fs::write(&original_path, payload).unwrap();
        fs::write(&copy_path, payload).unwrap();
        fs::hard_link(&original_path, &hard_link_path).unwrap();

        assert!(paths_refer_to_same_file(&original_path, &hard_link_path).unwrap());
        assert!(!paths_refer_to_same_file(&original_path, &copy_path).unwrap());

        let manager = AtomicWriteManager::new();
        let err = manager
            .begin_checked(&hard_link_path, None, payload.len() as u64, Some(&original_path))
            .expect_err("Save As over hard link to source must fail");
        assert!(matches!(err, AtomicWriteError::Conflict(_)));

        #[cfg(unix)]
        {
            use std::os::unix::fs::symlink;
            let sym_path = dir.join("alias.pdf");
            symlink(&original_path, &sym_path).unwrap();
            assert!(paths_refer_to_same_file(&original_path, &sym_path).unwrap());
            let err = manager
                .begin_checked(&sym_path, None, payload.len() as u64, Some(&original_path))
                .expect_err("Save As over symlink to source must fail");
            assert!(matches!(err, AtomicWriteError::Conflict(_)));

            let sub_dir = dir.join("sub");
            let sym_dir = dir.join("sub_alias");
            fs::create_dir(&sub_dir).unwrap();
            let sub_orig = sub_dir.join("nested.pdf");
            fs::write(&sub_orig, payload).unwrap();
            symlink(&sub_dir, &sym_dir).unwrap();
            assert!(paths_refer_to_same_file(&sub_orig, &sym_dir.join("nested.pdf")).unwrap());
            assert!(
                paths_refer_to_same_file(&sub_dir.join("new.pdf"), &sym_dir.join("new.pdf"))
                    .unwrap()
            );
        }

        // Unrelated separate copy succeeds.
        let id = manager
            .begin_checked(&copy_path, None, payload.len() as u64, Some(&original_path))
            .expect("Save As to distinct file must succeed");
        manager.write_chunk(&id, payload).unwrap();
        manager.commit(&id).unwrap();

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn write_bytes_shares_concurrency_lock_with_streaming_session() {
        let dir = make_temp_dir("shared-lock");
        let file_path = dir.join("shared.pdf");
        let payload = b"%PDF-1.7\ncontent\n%%EOF";
        fs::write(&file_path, payload).unwrap();

        let manager = AtomicWriteManager::new();
        let id = manager.begin(&file_path, None, payload.len() as u64).unwrap();
        let err = manager
            .write_bytes(&file_path, payload, None)
            .expect_err("write_bytes must share active_targets lock with begin");
        assert!(matches!(err, AtomicWriteError::ConcurrentWrite(_)));
        assert!(manager.abort(&id));
        assert!(manager.write_bytes(&file_path, payload, None).is_ok());

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn never_widens_permissions_and_preserves_user_xattrs_when_supported() {
        use std::ffi::CStr;
        use std::os::unix::fs::PermissionsExt;
        use std::os::unix::io::AsRawFd;

        let dir = make_temp_dir("linux-sec-xattr");
        let file_path = dir.join("secret.pdf");
        fs::write(&file_path, b"%PDF-1.7\nv1\n%%EOF").unwrap();
        fs::set_permissions(&file_path, fs::Permissions::from_mode(0o600)).unwrap();

        let attr_name = CStr::from_bytes_with_nul(b"user.veditor_test\0").unwrap();
        let attr_val = b"tag-42";
        let xattr_supported = {
            let f = OpenOptions::new().write(true).open(&file_path).unwrap();
            unsafe {
                libc::fsetxattr(
                    f.as_raw_fd(),
                    attr_name.as_ptr(),
                    attr_val.as_ptr().cast(),
                    attr_val.len(),
                    0,
                ) == 0
            }
        };

        write_pdf_atomically(&file_path, b"%PDF-1.7\nv2\n%%EOF", None).unwrap();
        let mode = fs::metadata(&file_path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600, "permissions must never widen past 0o600");

        if xattr_supported {
            let f = File::open(&file_path).unwrap();
            let mut buf = [0u8; 32];
            let got = unsafe {
                libc::fgetxattr(
                    f.as_raw_fd(),
                    attr_name.as_ptr(),
                    buf.as_mut_ptr().cast(),
                    buf.len(),
                )
            };
            assert_eq!(got, attr_val.len() as isize);
            assert_eq!(&buf[..got as usize], attr_val);
        }

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn backup_and_new_files_are_owner_only_0600() {
        use std::os::unix::fs::PermissionsExt;

        let dir = make_temp_dir("owner-only-0600");
        let new_path = dir.join("brand-new.pdf");
        let new_bytes = b"%PDF-1.7\nbrand-new\n%%EOF";
        write_pdf_atomically(&new_path, new_bytes, None).unwrap();
        let new_mode = fs::metadata(&new_path).unwrap().permissions().mode() & 0o777;
        assert_eq!(new_mode, 0o600, "newly created PDF must be owner-only 0o600");

        let existing_path = dir.join("existing.pdf");
        let backup_path = dir.join(".existing.pdf.veditor.bak");
        let v1 = b"%PDF-1.7\nv1-world-readable\n%%EOF";
        let v2 = b"%PDF-1.7\nv2-updated\n%%EOF";
        let v3 = b"%PDF-1.7\nv3-saveas\n%%EOF";
        fs::write(&existing_path, v1).unwrap();
        fs::set_permissions(&existing_path, fs::Permissions::from_mode(0o644)).unwrap();

        let rev1 = sha256_hex(v1);
        write_pdf_atomically(&existing_path, v2, Some(&rev1)).unwrap();
        let bak_mode_rev = fs::metadata(&backup_path).unwrap().permissions().mode() & 0o777;
        assert_eq!(bak_mode_rev, 0o600, "backup with revision must be owner-only 0o600");

        // Save As over existing file without expected_revision must also keep .veditor.bak at 0o600.
        write_pdf_atomically(&existing_path, v3, None).unwrap();
        let bak_mode_no_rev = fs::metadata(&backup_path).unwrap().permissions().mode() & 0o777;
        assert_eq!(bak_mode_no_rev, 0o600, "backup without revision must be owner-only 0o600");

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(windows)]
    #[test]
    fn windows_replace_file_preserves_target_and_cleans_temp_backup() {
        let dir = make_temp_dir("win-replace-file");
        let file_path = dir.join("win-target.pdf");
        let backup_path = dir.join(".win-target.pdf.veditor.bak");
        let v1 = b"%PDF-1.7\nwin-v1\n%%EOF";
        let v2 = b"%PDF-1.7\nwin-v2\n%%EOF";
        let v3 = b"%PDF-1.7\nwin-v3-no-rev\n%%EOF";

        fs::write(&file_path, v1).unwrap();
        let rev1 = sha256_hex(v1);
        write_pdf_atomically(&file_path, v2, Some(&rev1)).expect("ReplaceFileW with revision");
        assert_eq!(fs::read(&file_path).unwrap(), v2);
        assert_eq!(fs::read(&backup_path).unwrap(), v1);
        assert!(list_tmp_files(&dir).is_empty(), "no .veditor-*.tmp or .veditor-rpl-*.tmp left");

        write_pdf_atomically(&file_path, v3, None).expect("ReplaceFileW without revision");
        assert_eq!(fs::read(&file_path).unwrap(), v3);
        assert_eq!(fs::read(&backup_path).unwrap(), v2);
        assert!(list_tmp_files(&dir).is_empty(), "no leftover temp files");

        let _ = fs::remove_dir_all(&dir);
    }
}

// Regression tests for TOCTOU, empty-commit, and Save As conflict handling.
#[cfg(test)]
mod review_regressions {
    use super::*;
    struct Fixture(PathBuf);
    impl Fixture {
        fn new() -> Self {
            let path = std::env::temp_dir().join(unique_token("veditor-review"));
            fs::create_dir(&path).unwrap();
            Self(path)
        }
    }
    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn new_destination_that_appears_during_save_is_preserved() {
        let dir = Fixture::new();
        let target = dir.0.join("copy.pdf");
        let manager = AtomicWriteManager::new();
        let payload = b"%PDF-1.7\nours\n%%EOF";
        let id = manager.begin(&target, None, payload.len() as u64).unwrap();
        manager.write_chunk(&id, payload).unwrap();
        fs::write(&target, b"created by another writer").unwrap();
        let result = manager.commit(&id);
        assert_eq!(fs::read(&target).unwrap(), b"created by another writer");
        assert!(result.is_err());
    }

    #[test]
    fn late_edit_after_backup_is_preserved() {
        let dir = Fixture::new();
        let target = dir.0.join("doc.pdf");
        fs::write(&target, b"%PDF-1.7\noriginal\n%%EOF").unwrap();
        let manager = AtomicWriteManager::with_hooks(TestHooks {
            on_before_commit_rename: Some(Box::new(|_, destination| {
                fs::write(destination, b"late edit from another program").unwrap();
                Ok(())
            })),
            ..Default::default()
        });
        let payload = b"%PDF-1.7\nours\n%%EOF";
        let id = manager
            .begin(&target, Some(hash_file_sha256(&target).unwrap()), payload.len() as u64)
            .unwrap();
        manager.write_chunk(&id, payload).unwrap();
        let result = manager.commit(&id);
        assert_eq!(fs::read(&target).unwrap(), b"late edit from another program");
        assert!(result.is_err());
    }

    #[test]
    fn empty_commit_keeps_existing_pdf() {
        let dir = Fixture::new();
        let target = dir.0.join("doc.pdf");
        let original = b"%PDF-1.7\noriginal\n%%EOF";
        fs::write(&target, original).unwrap();
        let manager = AtomicWriteManager::new();
        let id = manager
            .begin(&target, Some(hash_file_sha256(&target).unwrap()), original.len() as u64)
            .unwrap();
        let result = manager.commit(&id);
        assert_eq!(fs::read(&target).unwrap(), original);
        assert!(result.is_err());
    }

    #[test]
    fn export_over_existing_copy_syncs_backup_without_expected_revision() {
        let dir = Fixture::new();
        let target = dir.0.join("copy.pdf");
        let old = b"%PDF-1.7\nold\n%%EOF";
        let new = b"%PDF-1.7\nnew\n%%EOF";
        fs::write(&target, old).unwrap();
        let manager = AtomicWriteManager::new();
        let id = manager.begin(&target, None, new.len() as u64).unwrap();
        manager.write_chunk(&id, new).unwrap();
        manager.commit(&id).unwrap();
        assert_eq!(fs::read(&target).unwrap(), new);
        assert_eq!(fs::read(dir.0.join(".copy.pdf.veditor.bak")).unwrap(), old);
    }
}

// Regression tests for Save As destination-state capture and recovery errors.
#[cfg(test)]
mod save_as_review_v2 {
    use super::*;
    struct Sandbox(PathBuf);
    impl Drop for Sandbox {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn check_concurrent_save_as(recreate: bool) {
        let root = std::env::temp_dir().join(unique_token("veditor-save-as-review"));
        fs::create_dir(&root).unwrap();
        let sandbox = Sandbox(root);
        let source = sandbox.0.join("original.pdf");
        let target = sandbox.0.join("copy.pdf");
        let before = b"%PDF-1.7\nbefore\n%%EOF";
        let export = b"%PDF-1.7\nexport\n%%EOF";
        let external: &[u8] = if recreate {
            b"%PDF-1.7\nnewest\n%%EOF"
        } else {
            b"%PDF-1.7\nexternal update\n%%EOF"
        };
        fs::write(&source, before).unwrap();
        fs::write(&target, before).unwrap();
        let mtime = fs::metadata(&target).unwrap().modified().unwrap();
        let manager = AtomicWriteManager::new();
        let id = manager.begin_checked(&target, None, export.len() as u64, Some(&source)).unwrap();
        manager.write_chunk(&id, &export[..8]).unwrap();
        if recreate {
            let other = sandbox.0.join("replacement.pdf");
            fs::write(&other, external).unwrap();
            OpenOptions::new().write(true).open(&other).unwrap().set_modified(mtime).unwrap();
            fs::remove_file(&target).unwrap();
            fs::rename(&other, &target).unwrap();
        } else {
            fs::write(&target, external).unwrap();
        }
        let result = manager.write_chunk(&id, &export[8..]).and_then(|_| manager.commit(&id));
        assert_eq!(fs::read(&source).unwrap(), before);
        assert!(fs::read(&target).unwrap() == external, "External update overwritten. Result: {result:?}");
        assert!(matches!(result, Err(AtomicWriteError::Conflict(_))), "{result:?}");
    }
    #[test]
    fn existing_destination_edited_during_transfer() { check_concurrent_save_as(false); }
    #[test]
    fn existing_destination_replaced_same_size_and_mtime() { check_concurrent_save_as(true); }

    #[test]
    fn in_place_edit_with_same_size_and_mtime_is_rejected_without_expected_revision() {
        let root = std::env::temp_dir().join(unique_token("veditor-save-as-inplace"));
        fs::create_dir(&root).unwrap();
        let sandbox = Sandbox(root);
        let source = sandbox.0.join("original.pdf");
        let target = sandbox.0.join("copy.pdf");
        let backup = sandbox.0.join(".copy.pdf.veditor.bak");
        let before = b"%PDF-1.7\nbefore\n%%EOF";
        let prev_bak = b"%PDF-1.7\noldbak\n%%EOF";
        let export = b"%PDF-1.7\nexport\n%%EOF";
        let external = b"%PDF-1.7\nnewest\n%%EOF";
        assert_eq!(before.len(), external.len());

        fs::write(&source, before).unwrap();
        fs::write(&target, before).unwrap();
        fs::write(&backup, prev_bak).unwrap();
        let orig_mtime = fs::metadata(&target).unwrap().modified().unwrap();

        let manager = AtomicWriteManager::new();
        let id = manager
            .begin_checked(&target, None, export.len() as u64, Some(&source))
            .unwrap();
        manager.write_chunk(&id, &export[..8]).unwrap();

        // Overwrite target in-place (same inode, same size) and reset mtime to original.
        {
            let mut f = OpenOptions::new().write(true).open(&target).unwrap();
            f.write_all(external).unwrap();
            f.set_modified(orig_mtime).unwrap();
            f.sync_all().unwrap();
        }

        let result = manager.write_chunk(&id, &export[8..]).and_then(|_| manager.commit(&id));
        assert!(matches!(result, Err(AtomicWriteError::Conflict(_))), "{result:?}");
        assert_eq!(fs::read(&target).unwrap(), external);
        assert_eq!(fs::read(&backup).unwrap(), prev_bak);
        let _ = fs::remove_dir_all(&sandbox.0);
    }

    #[test]
    fn recovery_required_error_serializes_recovery_path() {
        let path = r"C:\Users\test\.veditor-rpl-123.tmp".to_string();
        let res = AtomicWriteResult::failure(AtomicWriteError::RecoveryRequired {
            message: format!("Original PDF is preserved at '{path}'"),
            recovery_path: path.clone(),
        });
        let json = serde_json::to_value(&res).unwrap();
        assert_eq!(json["ok"], false);
        assert_eq!(json["recoveryPath"], path);
        assert!(json["conflict"].is_null());
    }

    #[test]
    fn destination_state_roundtrips_json_losslessly() {
        let root = std::env::temp_dir().join(unique_token("veditor-dest-json"));
        fs::create_dir(&root).unwrap();
        let sandbox = Sandbox(root);
        let new_path = sandbox.0.join("missing.pdf");
        let existing_path = sandbox.0.join("existing.pdf");
        fs::write(&existing_path, b"%PDF-1.7\nhello\n%%EOF").unwrap();

        let state_new = capture_destination_state(&new_path).unwrap();
        assert!(!state_new.existed);
        let round_new: DestinationState =
            serde_json::from_str(&serde_json::to_string(&state_new).unwrap()).unwrap();
        assert_eq!(state_new, round_new);

        let state_existing = capture_destination_state(&existing_path).unwrap();
        assert!(state_existing.existed);
        assert_eq!(state_existing.revision.as_deref(), Some(hash_file_sha256(&existing_path).unwrap().as_str()));
        let round_existing: DestinationState =
            serde_json::from_str(&serde_json::to_string(&state_existing).unwrap()).unwrap();
        assert_eq!(state_existing, round_existing);
    }

    #[test]
    fn save_as_gap_nonexistent_created_before_begin_is_rejected() {
        let root = std::env::temp_dir().join(unique_token("veditor-gap-new"));
        fs::create_dir(&root).unwrap();
        let sandbox = Sandbox(root);
        let target = sandbox.0.join("copy.pdf");
        let source = sandbox.0.join("orig.pdf");
        fs::write(&source, b"%PDF-1.7\norig\n%%EOF").unwrap();

        let captured = capture_destination_state(&target).unwrap();
        assert!(!captured.existed);

        // External writer creates the destination before PDF export finishes and begin() runs.
        let external = b"%PDF-1.7\ncreated-in-gap\n%%EOF";
        fs::write(&target, external).unwrap();

        let manager = AtomicWriteManager::new();
        let export = b"%PDF-1.7\nours\n%%EOF";
        let err = manager
            .begin_with_destination_state(
                &target,
                None,
                export.len() as u64,
                Some(&source),
                Some(&captured),
            )
            .expect_err("must reject destination created after selection");
        assert!(matches!(err, AtomicWriteError::Conflict(_)), "{err:?}");
        assert_eq!(fs::read(&target).unwrap(), external);
    }

    #[test]
    fn save_as_gap_existing_edited_or_replaced_before_begin_is_rejected() {
        let root = std::env::temp_dir().join(unique_token("veditor-gap-existing"));
        fs::create_dir(&root).unwrap();
        let sandbox = Sandbox(root);
        let source = sandbox.0.join("orig.pdf");
        let target = sandbox.0.join("copy.pdf");
        let backup = sandbox.0.join(".copy.pdf.veditor.bak");
        let before = b"%PDF-1.7\nbefore\n%%EOF";
        let prev_bak = b"%PDF-1.7\noldbak\n%%EOF";
        let export = b"%PDF-1.7\nexport\n%%EOF";
        let external = b"%PDF-1.7\nnewest\n%%EOF";
        assert_eq!(before.len(), external.len());

        fs::write(&source, before).unwrap();
        fs::write(&target, before).unwrap();
        fs::write(&backup, prev_bak).unwrap();
        let orig_mtime = fs::metadata(&target).unwrap().modified().unwrap();

        // Capture state immediately after user selects Save As target.
        let captured = capture_destination_state(&target).unwrap();
        assert!(captured.existed);

        // Case 1: Replaced with different file of identical size & mtime during preparation.
        let other = sandbox.0.join("replacement.pdf");
        fs::write(&other, external).unwrap();
        OpenOptions::new().write(true).open(&other).unwrap().set_modified(orig_mtime).unwrap();
        fs::remove_file(&target).unwrap();
        fs::rename(&other, &target).unwrap();

        let manager = AtomicWriteManager::new();
        let err = manager
            .begin_with_destination_state(
                &target,
                None,
                export.len() as u64,
                Some(&source),
                Some(&captured),
            )
            .expect_err("must reject replacement with same size & mtime");
        assert!(matches!(err, AtomicWriteError::Conflict(_)), "{err:?}");
        assert_eq!(fs::read(&target).unwrap(), external);
        assert_eq!(fs::read(&backup).unwrap(), prev_bak);

        // Case 2: Unchanged existing destination succeeds cleanly; in-place edit with reset
        // mtime is rejected against selection-time SHA-256 without overwriting backup.
        let target2 = sandbox.0.join("copy2.pdf");
        let backup2 = sandbox.0.join(".copy2.pdf.veditor.bak");
        fs::write(&target2, before).unwrap();
        fs::write(&backup2, prev_bak).unwrap();
        let mtime2 = fs::metadata(&target2).unwrap().modified().unwrap();
        let captured2 = capture_destination_state(&target2).unwrap();
        {
            let mut f = OpenOptions::new().write(true).open(&target2).unwrap();
            f.write_all(external).unwrap();
            f.set_modified(mtime2).unwrap();
            f.sync_all().unwrap();
        }
        let res2 = manager
            .begin_with_destination_state(
                &target2,
                None,
                export.len() as u64,
                Some(&source),
                Some(&captured2),
            )
            .and_then(|id| {
                manager.write_chunk(&id, export)?;
                manager.commit(&id)
            });
        assert!(matches!(res2, Err(AtomicWriteError::Conflict(_))), "{res2:?}");
        assert_eq!(fs::read(&target2).unwrap(), external);
        assert_eq!(fs::read(&backup2).unwrap(), prev_bak);

        // Case 3: Unchanged destination (existing and new) both succeed.
        let target3 = sandbox.0.join("copy3.pdf");
        let cap3 = capture_destination_state(&target3).unwrap();
        let id3 = manager
            .begin_with_destination_state(&target3, None, export.len() as u64, Some(&source), Some(&cap3))
            .unwrap();
        manager.write_chunk(&id3, export).unwrap();
        manager.commit(&id3).unwrap();
        assert_eq!(fs::read(&target3).unwrap(), export);

        let cap3_after = capture_destination_state(&target3).unwrap();
        let id4 = manager
            .begin_with_destination_state(&target3, None, external.len() as u64, Some(&source), Some(&cap3_after))
            .unwrap();
        manager.write_chunk(&id4, external).unwrap();
        manager.commit(&id4).unwrap();
        assert_eq!(fs::read(&target3).unwrap(), external);
    }

    #[cfg(unix)]
    #[test]
    fn capture_destination_state_rejects_readonly_destination() {
        use std::os::unix::fs::PermissionsExt;

        let root = std::env::temp_dir().join(unique_token("veditor-capture-readonly"));
        fs::create_dir(&root).unwrap();
        let sandbox = Sandbox(root);
        let target = sandbox.0.join("readonly.pdf");
        fs::write(&target, b"%PDF-1.7\nreadonly").unwrap();
        let orig_perms = fs::metadata(&target).unwrap().permissions();
        let mut ro_perms = orig_perms.clone();
        ro_perms.set_mode(0o444);
        fs::set_permissions(&target, ro_perms).unwrap();

        let err = capture_destination_state(&target).unwrap_err();
        assert!(matches!(err, AtomicWriteError::ReadOnly(_)), "{err:?}");

        // Restore writable permissions so cleanup and retry succeed.
        fs::set_permissions(&target, orig_perms).unwrap();
        let ok = capture_destination_state(&target).unwrap();
        assert!(ok.existed);
        assert!(ok.revision.is_some());
    }
}

#[cfg(test)]
mod tauri_audit_regressions {
    use super::*;
    use std::sync::atomic::AtomicBool;

    struct TempDir(PathBuf);
    impl TempDir {
        fn new(label: &str) -> Self {
            let path = std::env::temp_dir().join(unique_token(&format!("veditor-audit-{label}")));
            fs::create_dir_all(&path).unwrap();
            Self(path)
        }
    }
    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn tmp_entries(dir: &Path) -> Vec<String> {
        fs::read_dir(dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .filter(|n| n.ends_with(".tmp"))
            .collect()
    }

    #[cfg(unix)]
    #[test]
    fn symlink_repointed_between_begin_and_commit_rejects_and_preserves_both_targets() {
        use std::os::unix::fs::symlink;
        let dir = TempDir::new("symlink-begin-commit");
        let file1 = dir.0.join("first.pdf");
        let file2 = dir.0.join("second.pdf");
        let link = dir.0.join("selected.pdf");
        let bak1 = dir.0.join(".first.pdf.veditor.bak");
        fs::write(&file1, b"%PDF-1.7\nfirst\n%%EOF").unwrap();
        fs::write(&file2, b"%PDF-1.7\nsecond\n%%EOF").unwrap();
        fs::write(&bak1, b"%PDF-1.7\nprev-bak\n%%EOF").unwrap();
        symlink(&file1, &link).unwrap();

        let manager = AtomicWriteManager::new();
        let payload = b"%PDF-1.7\nupdated\n%%EOF";
        let rev1 = hash_file_sha256(&file1).unwrap();
        let id = manager
            .begin(&link, Some(rev1), payload.len() as u64)
            .unwrap();
        manager.write_chunk(&id, payload).unwrap();

        // Repoint selected symlink from first.pdf to second.pdf before commit.
        fs::remove_file(&link).unwrap();
        symlink(&file2, &link).unwrap();

        let err = manager
            .commit(&id)
            .expect_err("repointed symlink must conflict");
        assert!(matches!(err, AtomicWriteError::Conflict(_)), "{err:?}");
        assert_eq!(AtomicWriteResult::failure(err).code, Some("CONFLICT"));
        assert_eq!(fs::read(&file1).unwrap(), b"%PDF-1.7\nfirst\n%%EOF");
        assert_eq!(fs::read(&file2).unwrap(), b"%PDF-1.7\nsecond\n%%EOF");
        assert_eq!(fs::read(&bak1).unwrap(), b"%PDF-1.7\nprev-bak\n%%EOF");
        assert!(tmp_entries(&dir.0).is_empty());
    }

    #[cfg(unix)]
    #[test]
    fn symlink_repointed_between_picker_and_begin_rejects_including_hardlink_alias() {
        use std::os::unix::fs::symlink;
        let dir = TempDir::new("symlink-picker-begin");
        let file1 = dir.0.join("first.pdf");
        let file2 = dir.0.join("second.pdf");
        let hard_alias = dir.0.join("hard-alias.pdf");
        let link = dir.0.join("selected.pdf");
        fs::write(&file1, b"%PDF-1.7\nfirst\n%%EOF").unwrap();
        fs::write(&file2, b"%PDF-1.7\nsecond\n%%EOF").unwrap();
        fs::hard_link(&file1, &hard_alias).unwrap();
        symlink(&file1, &link).unwrap();

        let captured = capture_destination_state(&link).unwrap();
        assert!(captured.existed);
        assert!(captured.target.is_some());
        assert!(captured.parent.is_some());

        let manager = AtomicWriteManager::new();
        let payload = b"%PDF-1.7\nnew\n%%EOF";

        // Case 1: Repoint symlink to a different file.
        fs::remove_file(&link).unwrap();
        symlink(&file2, &link).unwrap();
        let err1 = manager
            .begin_with_destination_state(&link, None, payload.len() as u64, None, Some(&captured))
            .expect_err("repointed symlink to file2 must conflict");
        assert!(matches!(err1, AtomicWriteError::Conflict(_)), "{err1:?}");

        // Case 2: Repoint symlink to a hard link sharing file1's inode (different canonical path).
        fs::remove_file(&link).unwrap();
        symlink(&hard_alias, &link).unwrap();
        let err2 = manager
            .begin_with_destination_state(&link, None, payload.len() as u64, None, Some(&captured))
            .expect_err("repointed symlink to hard link must conflict");
        assert!(matches!(err2, AtomicWriteError::Conflict(_)), "{err2:?}");

        // Case 3: Repoint symlink to a dangling target.
        fs::remove_file(&link).unwrap();
        symlink(dir.0.join("missing.pdf"), &link).unwrap();
        let err3 = manager
            .begin_with_destination_state(&link, None, payload.len() as u64, None, Some(&captured))
            .expect_err("dangling symlink after selection must conflict");
        assert!(matches!(err3, AtomicWriteError::Conflict(_)), "{err3:?}");
        assert!(tmp_entries(&dir.0).is_empty());
    }

    #[cfg(unix)]
    #[test]
    fn symlink_repointed_in_late_commit_hook_rejects_without_overwriting_target() {
        use std::os::unix::fs::symlink;
        let dir = TempDir::new("symlink-late-hook");
        let file1 = dir.0.join("first.pdf");
        let file2 = dir.0.join("second.pdf");
        let link = dir.0.join("selected.pdf");
        fs::write(&file1, b"%PDF-1.7\nfirst\n%%EOF").unwrap();
        fs::write(&file2, b"%PDF-1.7\nsecond\n%%EOF").unwrap();
        symlink(&file1, &link).unwrap();

        let link_for_hook = link.clone();
        let file2_for_hook = file2.clone();
        let manager = AtomicWriteManager::with_hooks(TestHooks {
            on_before_commit_rename: Some(Box::new(move |_src, _dst| {
                fs::remove_file(&link_for_hook).unwrap();
                symlink(&file2_for_hook, &link_for_hook).unwrap();
                Ok(())
            })),
            ..Default::default()
        });
        let payload = b"%PDF-1.7\nlate\n%%EOF";
        let rev1 = hash_file_sha256(&file1).unwrap();
        let id = manager
            .begin(&link, Some(rev1), payload.len() as u64)
            .unwrap();
        manager.write_chunk(&id, payload).unwrap();
        let err = manager
            .commit(&id)
            .expect_err("late symlink repoint must conflict");
        assert!(matches!(err, AtomicWriteError::Conflict(_)), "{err:?}");
        assert_eq!(fs::read(&file1).unwrap(), b"%PDF-1.7\nfirst\n%%EOF");
        assert_eq!(fs::read(&file2).unwrap(), b"%PDF-1.7\nsecond\n%%EOF");
        assert!(tmp_entries(&dir.0).is_empty());
    }

    #[cfg(unix)]
    #[test]
    fn nonexistent_path_parent_symlink_repoint_and_dir_replace_reject_safely() {
        use std::os::unix::fs::symlink;
        let dir = TempDir::new("nonexistent-parent");
        let dir_a = dir.0.join("dir_a");
        let dir_b = dir.0.join("dir_b");
        let dir_link = dir.0.join("dir_link");
        fs::create_dir(&dir_a).unwrap();
        fs::create_dir(&dir_b).unwrap();
        symlink(&dir_a, &dir_link).unwrap();

        let selected_path = dir_link.join("brand-new.pdf");
        let payload = b"%PDF-1.7\nbrand-new\n%%EOF";
        let manager = AtomicWriteManager::new();

        // 1) Repoint parent symlink between picker and begin.
        let captured = capture_destination_state(&selected_path).unwrap();
        assert!(!captured.existed);
        assert!(captured.target.is_some());
        assert!(captured.parent.is_some());

        fs::remove_file(&dir_link).unwrap();
        symlink(&dir_b, &dir_link).unwrap();
        let err = manager
            .begin_with_destination_state(
                &selected_path,
                None,
                payload.len() as u64,
                None,
                Some(&captured),
            )
            .expect_err("repointed parent symlink between picker and begin must conflict");
        assert!(matches!(err, AtomicWriteError::Conflict(_)), "{err:?}");
        assert!(!dir_a.join("brand-new.pdf").exists());
        assert!(!dir_b.join("brand-new.pdf").exists());

        // Restore dir_link -> dir_a.
        fs::remove_file(&dir_link).unwrap();
        symlink(&dir_a, &dir_link).unwrap();

        // 2) Concurrent begin through symlinked parent and real parent share the same canonical lock.
        let id_lock = manager
            .begin(&selected_path, None, payload.len() as u64)
            .unwrap();
        let lock_err = manager
            .begin(&dir_a.join("brand-new.pdf"), None, payload.len() as u64)
            .expect_err("canonical parent lock must prevent concurrent write");
        assert!(
            matches!(lock_err, AtomicWriteError::ConcurrentWrite(_)),
            "{lock_err:?}"
        );
        assert!(manager.abort(&id_lock));

        // 3) Repoint parent symlink between begin and commit.
        let id = manager
            .begin(&selected_path, None, payload.len() as u64)
            .unwrap();
        manager.write_chunk(&id, payload).unwrap();
        fs::remove_file(&dir_link).unwrap();
        symlink(&dir_b, &dir_link).unwrap();
        let err = manager
            .commit(&id)
            .expect_err("repointed parent symlink before commit must conflict");
        assert!(matches!(err, AtomicWriteError::Conflict(_)), "{err:?}");
        assert!(!dir_a.join("brand-new.pdf").exists());
        assert!(!dir_b.join("brand-new.pdf").exists());
        assert!(tmp_entries(&dir_a).is_empty());
        assert!(tmp_entries(&dir_b).is_empty());

        // 4) Replace actual parent directory inode at the same path between begin and commit.
        let replaceable = dir.0.join("replaceable");
        let moved = dir.0.join("replaceable_old");
        fs::create_dir(&replaceable).unwrap();
        let new_in_replaceable = replaceable.join("fresh.pdf");
        let id2 = manager
            .begin(&new_in_replaceable, None, payload.len() as u64)
            .unwrap();
        manager.write_chunk(&id2, payload).unwrap();
        fs::rename(&replaceable, &moved).unwrap();
        fs::create_dir(&replaceable).unwrap();
        let err2 = manager
            .commit(&id2)
            .expect_err("replaced parent directory inode must conflict");
        assert!(matches!(err2, AtomicWriteError::Conflict(_)), "{err2:?}");
        assert!(!replaceable.join("fresh.pdf").exists());
        assert!(!moved.join("fresh.pdf").exists());
    }

    #[cfg(unix)]
    #[test]
    fn unix_snapshot_verifies_full_ctime_seconds_not_only_fractional_nanos() {
        let dir = TempDir::new("full-unix-ctime");
        let file = dir.0.join("ctime.pdf");
        fs::write(&file, b"%PDF-1.7\nctime\n%%EOF").unwrap();

        let snap_a = FileSnapshot {
            len: 20,
            modified: Some(UNIX_EPOCH + std::time::Duration::from_secs(1_700_000_000)),
            dev: 1,
            ino: 42,
            ctime: 1_700_000_000,
            ctime_nsec: 0,
        };
        let snap_b = FileSnapshot {
            ctime: 1_700_000_001,
            ..snap_a
        };
        assert!(
            !snap_a.matches_strict(&snap_b),
            "different ctime seconds with identical fractional nanos must not match"
        );

        let mut captured = capture_destination_state(&file).unwrap();
        assert!(captured.unix_ctime.is_some());
        assert!(captured.unix_ctime_nsec.is_some());
        let orig_ctime: i64 = captured.unix_ctime.as_deref().unwrap().parse().unwrap();
        // Shift whole seconds only while keeping unix_ctime_nsec, mtime, size, dev, ino, and revision identical.
        captured.unix_ctime = Some((orig_ctime - 1).to_string());

        let manager = AtomicWriteManager::new();
        let err = manager
            .begin_with_destination_state(&file, None, 20, None, Some(&captured))
            .expect_err("mismatched unix_ctime seconds must conflict");
        assert!(matches!(err, AtomicWriteError::Conflict(_)), "{err:?}");
    }

    #[test]
    fn autorecover_replace_preserves_good_snapshot_on_failure_and_uses_safe_perms() {
        let dir = TempDir::new("autorecover");
        let ar_dir = dir.0.join("autorecover");
        let key = "0123456789abcdef0123456789abcdef";
        let final_path = ar_dir.join(format!("{key}.snapshot.json"));

        write_autorecover_snapshot(&ar_dir, key, ".snapshot.json", ".veditor-ar-", b"{\"v\":1}")
            .unwrap();
        assert_eq!(fs::read(&final_path).unwrap(), b"{\"v\":1}");
        assert!(tmp_entries(&ar_dir).is_empty());

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let dir_mode = fs::metadata(&ar_dir).unwrap().permissions().mode() & 0o777;
            let file_mode = fs::metadata(&final_path).unwrap().permissions().mode() & 0o777;
            assert_eq!(dir_mode, 0o700, "autorecover dir must be owner-only 0o700");
            assert_eq!(
                file_mode, 0o600,
                "autorecover snapshot must be owner-only 0o600"
            );
        }

        // Simulate Windows rename/replace failure: existing good snapshot must never be deleted beforehand.
        let saw_active_temp = Arc::new(AtomicBool::new(false));
        let saw_clone = Arc::clone(&saw_active_temp);
        let err = write_autorecover_snapshot_with_replace(
            &ar_dir,
            key,
            ".snapshot.json",
            ".veditor-ar-",
            b"{\"v\":2}",
            move |temp, dst| {
                assert!(
                    dst.exists(),
                    "good snapshot must still exist when replace runs"
                );
                assert!(temp.exists(), "temp snapshot must exist before replace");
                assert!(is_active_autorecover_temp(temp));
                saw_clone.store(true, Ordering::SeqCst);
                Err(AtomicWriteError::Locked(
                    "simulated Windows lock".to_string(),
                ))
            },
        )
        .expect_err("simulated replace error must propagate");
        assert!(saw_active_temp.load(Ordering::SeqCst));
        assert!(matches!(err, AtomicWriteError::Locked(_)));
        assert_eq!(
            fs::read(&final_path).unwrap(),
            b"{\"v\":1}",
            "previous good snapshot must remain intact after failed replace"
        );
        assert!(
            tmp_entries(&ar_dir).is_empty(),
            "failed temp must be cleaned up"
        );

        // Concurrent snapshot writes for the same key use unique temps and never collide.
        let mut handles = Vec::new();
        for i in 0..8u32 {
            let dir_clone = ar_dir.clone();
            handles.push(std::thread::spawn(move || {
                let body = format!("{{\"v\":{i}}}");
                write_autorecover_snapshot(
                    &dir_clone,
                    key,
                    ".snapshot.json",
                    ".veditor-ar-",
                    body.as_bytes(),
                )
                .unwrap();
            }));
        }
        for h in handles {
            h.join().unwrap();
        }
        let final_text = fs::read_to_string(&final_path).unwrap();
        let parsed: serde_json::Value = serde_json::from_str(&final_text).unwrap();
        assert!(parsed["v"].is_u64());
        assert!(tmp_entries(&ar_dir).is_empty());
    }

    #[test]
    fn abort_owner_cleans_abandoned_streams_and_isolates_other_owners() {
        let dir = TempDir::new("abort-owner");
        let file_a = dir.0.join("a.pdf");
        let file_b = dir.0.join("b.pdf");
        fs::write(&file_a, b"%PDF-1.7\na\n%%EOF").unwrap();
        fs::write(&file_b, b"%PDF-1.7\nb\n%%EOF").unwrap();

        let manager = Arc::new(AtomicWriteManager::new());
        let payload = b"%PDF-1.7\nupdated\n%%EOF";

        let gen_main = manager.owner_generation("main");
        let gen_other = manager.owner_generation("other");
        let id_main = manager
            .begin_with_destination_state_for_owner(
                &file_a,
                None,
                payload.len() as u64,
                None,
                None,
                "main",
                gen_main,
            )
            .unwrap();
        let id_other = manager
            .begin_with_destination_state_for_owner(
                &file_b,
                None,
                payload.len() as u64,
                None,
                None,
                "other",
                gen_other,
            )
            .unwrap();
        manager
            .write_chunk_for_owner(&id_main, Some("main"), &payload[..8])
            .unwrap();
        manager
            .write_chunk_for_owner(&id_other, Some("other"), payload)
            .unwrap();

        // Cross-owner calls cannot write, commit, or abort another webview's session.
        assert!(manager
            .write_chunk_for_owner(&id_main, Some("other"), b"x")
            .is_err());
        assert!(manager
            .commit_with_timings_for_owner(&id_main, Some("other"))
            .is_err());
        assert!(!manager.abort_for_owner(&id_main, Some("other")));

        // While abandoned by main, another save to file_a is blocked with ConcurrentWrite.
        let busy = manager
            .begin(&file_a, None, payload.len() as u64)
            .expect_err("lock must be held before reload cleanup");
        assert!(matches!(busy, AtomicWriteError::ConcurrentWrite(_)));

        // Simulating main webview reload cleans main's session, temp, and lock without touching other.
        assert_eq!(manager.abort_owner("main"), 1);
        assert!(manager
            .write_chunk_for_owner(&id_main, Some("main"), &payload[8..])
            .is_err());
        assert!(manager
            .commit_with_timings_for_owner(&id_main, Some("main"))
            .is_err());

        // Main can immediately save file_a again with its new generation.
        let next_gen = manager.owner_generation("main");
        assert_ne!(next_gen, gen_main);
        let id_retry = manager
            .begin_with_destination_state_for_owner(
                &file_a,
                None,
                payload.len() as u64,
                None,
                None,
                "main",
                next_gen,
            )
            .unwrap();
        manager
            .write_chunk_for_owner(&id_retry, Some("main"), payload)
            .unwrap();
        manager
            .commit_with_timings_for_owner(&id_retry, Some("main"))
            .unwrap();
        assert_eq!(fs::read(&file_a).unwrap(), payload);

        // Other webview's session was unaffected and commits cleanly.
        manager
            .commit_with_timings_for_owner(&id_other, Some("other"))
            .unwrap();
        assert_eq!(fs::read(&file_b).unwrap(), payload);
        assert!(tmp_entries(&dir.0).is_empty());
        assert!(manager.active_targets.lock().unwrap().is_empty());
        assert!(manager.registry.lock().unwrap().sessions.is_empty());
    }

    #[test]
    fn reload_during_in_flight_begin_or_write_chunk_never_leaks_session_or_lock() {
        let dir = TempDir::new("reload-race");
        let file = dir.0.join("race.pdf");
        fs::write(&file, b"%PDF-1.7\norig\n%%EOF").unwrap();
        let payload = b"%PDF-1.7\nnext\n%%EOF";

        // 1) Reload occurs between capturing generation and begin finishing.
        let manager = AtomicWriteManager::new();
        let stale_gen = manager.owner_generation("main");
        assert_eq!(manager.abort_owner("main"), 0);
        let err = manager
            .begin_with_destination_state_for_owner(
                &file,
                None,
                payload.len() as u64,
                None,
                None,
                "main",
                stale_gen,
            )
            .expect_err("stale generation begin must fail");
        assert!(err.to_string().contains("reloaded"));
        assert!(tmp_entries(&dir.0).is_empty());
        assert!(manager.active_targets.lock().unwrap().is_empty());
        assert!(manager.registry.lock().unwrap().sessions.is_empty());

        // 2) Reload occurs while write_chunk has checked out the session.
        let mgr_slot: Arc<Mutex<Option<Arc<AtomicWriteManager>>>> = Arc::new(Mutex::new(None));
        let mgr_for_hook = Arc::clone(&mgr_slot);
        let mgr_with_hook = Arc::new(AtomicWriteManager::with_hooks(TestHooks {
            on_before_write_chunk: Some(Box::new(move || {
                if let Some(m) = mgr_for_hook.lock().unwrap().as_ref() {
                    let _ = m.abort_owner("main");
                }
                Ok(())
            })),
            ..Default::default()
        }));
        *mgr_slot.lock().unwrap() = Some(Arc::clone(&mgr_with_hook));

        let g0 = mgr_with_hook.owner_generation("main");
        let wid = mgr_with_hook
            .begin_with_destination_state_for_owner(
                &file,
                None,
                payload.len() as u64,
                None,
                None,
                "main",
                g0,
            )
            .unwrap();
        let chunk_err = mgr_with_hook
            .write_chunk_for_owner(&wid, Some("main"), payload)
            .expect_err("in-flight chunk during reload must cancel cleanly");
        assert!(chunk_err.to_string().contains("reloaded"));
        assert!(tmp_entries(&dir.0).is_empty());
        assert!(mgr_with_hook.active_targets.lock().unwrap().is_empty());
        assert!(mgr_with_hook.registry.lock().unwrap().sessions.is_empty());

        // Break Arc cycle cleanly before drop.
        *mgr_slot.lock().unwrap() = None;
    }

    #[test]
    fn commit_failure_preserves_structured_error_codes_in_json() {
        let cases = [
            (
                AtomicWriteError::Conflict("changed".into()),
                Some("CONFLICT"),
                Some(true),
            ),
            (
                AtomicWriteError::DiskFull("full".into()),
                Some("ENOSPC"),
                None,
            ),
            (AtomicWriteError::Locked("busy".into()), Some("EBUSY"), None),
            (
                AtomicWriteError::ConcurrentWrite("busy".into()),
                Some("EBUSY"),
                None,
            ),
            (AtomicWriteError::ReadOnly("ro".into()), Some("EROFS"), None),
            (
                AtomicWriteError::Unsupported("nosup".into()),
                Some("ENOTSUP"),
                None,
            ),
            (AtomicWriteError::Io("io".into()), None, None),
        ];
        for (err, expected_code, expected_conflict) in cases {
            let res = AtomicWriteResult::failure(err);
            assert_eq!(res.code, expected_code);
            let json = serde_json::to_value(&res).unwrap();
            assert_eq!(json["ok"], false);
            assert_eq!(json.get("code").and_then(|v| v.as_str()), expected_code);
            assert_eq!(
                json.get("conflict").and_then(|v| v.as_bool()),
                expected_conflict
            );
        }

        #[cfg(unix)]
        {
            let ebusy = io::Error::from_raw_os_error(libc::EBUSY);
            let classified = classify_io_error(&ebusy, "replace");
            assert!(matches!(classified, AtomicWriteError::Locked(_)));
            assert_eq!(classified.code(), Some("EBUSY"));
        }
    }
}
