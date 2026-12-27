//! Memory-efficient, immutable source loading for Hayro PDFs.
//!
//! Files at or below [`LARGE_FILE_THRESHOLD`] (25 MiB) are read once into a
//! single pre-sized buffer (`Vec<u8>`) with zero duplicate copies.
//!
//! Regular files larger than 25 MiB are copied into a process-private,
//! disk-backed immutable snapshot before read-only memory mapping:
//! - On Linux, the snapshot is created in a verified local non-tmpfs directory
//!   using `tempfile::tempfile_in` (`O_TMPFILE` or immediate `unlink` with mode
//!   `0600`), filled via `std::io::copy` (enabling zero-copy kernel
//!   `copy_file_range` / Btrfs & XFS CoW reflinks when on the same filesystem),
//!   mapped `PROT_READ`, advised `MADV_RANDOM`, and its file descriptor is
//!   immediately closed so no writable descriptor or filesystem path remains.
//! - On Windows, the snapshot is created in a local directory using
//!   `tempfile::tempfile_in` (`CREATE_NEW`, exclusive `share_mode(0)`,
//!   `FILE_ATTRIBUTE_TEMPORARY | FILE_FLAG_DELETE_ON_CLOSE`), streamed without
//!   allocating a full-file heap buffer, and mapped strictly read-only via
//!   `MmapOptions::no_probe_handle().map(&snapshot)` (`PAGE_READONLY` /
//!   `FILE_MAP_READ`), which holds a duplicated exclusive handle until unmap.
//!
//! Because the original user file is never memory-mapped directly, external
//! edits, truncation, or deletion of the input file cannot cause UB or
//! `SIGBUS`/`STATUS_IN_PAGE_ERROR`. If creating the disk-backed snapshot fails
//! (e.g. read-only environment, insufficient free space, or tmpfs-only host),
//! loading falls back safely to a single `try_reserve_exact`-guarded heap read.

use std::fs::{File, Metadata};
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::Arc;

use anyhow::{Context, Result, anyhow};
use hayro::hayro_syntax::PdfData;
use memmap2::{Mmap, MmapOptions};

/// File-size threshold above which read-only disk-backed immutable snapshots are used.
pub(crate) const LARGE_FILE_THRESHOLD: u64 = 25 * 1024 * 1024;

/// Minimum free disk headroom required when copying a snapshot onto another filesystem.
#[cfg(target_os = "linux")]
const SNAPSHOT_FREE_HEADROOM: u128 = 64 * 1024 * 1024;
/// Minimum free disk headroom when source and snapshot share a CoW filesystem.
#[cfg(target_os = "linux")]
const SNAPSHOT_COW_HEADROOM: u128 = 16 * 1024 * 1024;

/// Storage backing selected for an opened PDF source.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Backing {
    /// Single contiguous in-memory buffer (`Vec<u8>`).
    Memory,
    /// Process-private, read-only, OS-paged disk snapshot (`Mmap`).
    FileSnapshot,
}

/// Loaded immutable PDF bytes ready for `hayro_syntax::Pdf`.
pub(crate) struct LoadedSource {
    pub data: PdfData,
    pub backing: Backing,
    #[allow(dead_code)]
    pub byte_len: usize,
}

/// Read-only memory-mapped wrapper backed by an immutable private snapshot.
struct SnapshotBytes(Mmap);

impl AsRef<[u8]> for SnapshotBytes {
    #[inline]
    fn as_ref(&self) -> &[u8] {
        &self.0
    }
}

/// Load a PDF file from disk into an immutable [`PdfData`] container.
pub(crate) fn load_pdf(path: &Path) -> Result<LoadedSource> {
    load_pdf_with_options(path, LARGE_FILE_THRESHOLD, None)
}

/// Load a PDF file with a configurable snapshot threshold and optional snapshot
/// directory override (used by tests to exercise snapshot and fallback paths).
pub(crate) fn load_pdf_with_options(
    path: &Path,
    large_threshold: u64,
    snapshot_dir_override: Option<&Path>,
) -> Result<LoadedSource> {
    let mut file = File::open(path)
        .with_context(|| format!("failed to read PDF file '{}'", path.display()))?;
    let meta = file
        .metadata()
        .with_context(|| format!("failed to read metadata for '{}'", path.display()))?;

    let expected_len = if meta.is_file() { meta.len() } else { 0 };
    if meta.is_file() && expected_len > large_threshold {
        if let Ok(source) = create_file_backed_snapshot(&mut file, &meta, snapshot_dir_override) {
            return Ok(source);
        }
        // Snapshot creation failed (e.g. tmpfs-only host, low disk space, or
        // permissions). Rewind cleanly and fall back to a single heap buffer.
        if file.seek(SeekFrom::Start(0)).is_err() {
            file = File::open(path)
                .with_context(|| format!("failed to reopen PDF file '{}'", path.display()))?;
        }
    }

    read_single_buffer(&mut file, expected_len)
        .with_context(|| format!("failed to read PDF file '{}'", path.display()))
}

fn read_single_buffer(file: &mut File, size_hint: u64) -> Result<LoadedSource> {
    let mut buf = Vec::new();
    if size_hint > 0 {
        let reserve_u64 = size_hint
            .checked_add(1)
            .ok_or_else(|| anyhow!("PDF size {size_hint} overflows addressable memory"))?;
        let reserve = usize::try_from(reserve_u64)
            .ok()
            .filter(|&n| isize::try_from(n).is_ok())
            .ok_or_else(|| anyhow!("PDF size {size_hint} exceeds addressable memory"))?;
        // Reserve `size_hint + 1` so `read_to_end`'s trailing EOF read never
        // triggers a 2x reallocation/copy of the whole file.
        buf.try_reserve_exact(reserve)
            .map_err(|_| anyhow!("not enough memory to load PDF ({size_hint} bytes)"))?;
    }
    file.read_to_end(&mut buf)?;
    let byte_len = buf.len();
    Ok(LoadedSource {
        data: PdfData::from(buf),
        backing: Backing::Memory,
        byte_len,
    })
}

fn create_file_backed_snapshot(
    src: &mut File,
    src_meta: &Metadata,
    snapshot_dir_override: Option<&Path>,
) -> std::io::Result<LoadedSource> {
    let expected_len = src_meta.len();
    let dir =
        select_snapshot_dir(src_meta, expected_len, snapshot_dir_override).ok_or_else(|| {
            std::io::Error::new(
                std::io::ErrorKind::Unsupported,
                "no suitable local disk directory for PDF snapshot",
            )
        })?;

    let mut snapshot = tempfile::tempfile_in(&dir)?;
    let written = std::io::copy(src, &mut snapshot)?;
    if written == 0 {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "empty PDF snapshot",
        ));
    }
    let len = usize::try_from(written)
        .ok()
        .filter(|&n| isize::try_from(n).is_ok())
        .ok_or_else(|| {
            std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                "snapshot length exceeds addressable memory",
            )
        })?;

    // Verify the snapshot file length matches the bytes written before mapping.
    if snapshot.metadata()?.len() != written {
        return Err(std::io::Error::other(
            "snapshot file length mismatch after copy",
        ));
    }

    // SAFETY:
    // - On Linux/Unix, `snapshot` was created via `tempfile::tempfile_in`
    //   (`O_TMPFILE` or `O_EXCL` + immediate `unlink` with mode `0600`) on a
    //   verified local non-tmpfs filesystem. It has no directory path, no other
    //   process holds a descriptor to it, we verified `file_len == len > 0`,
    //   and we immediately drop `snapshot` right after `map()` so zero writable
    //   descriptors remain anywhere.
    // - On Windows, `tempfile::tempfile_in` opens the file with `CREATE_NEW`,
    //   exclusive `share_mode(0)` (blocking all external readers/writers and
    //   truncation), and `FILE_FLAG_DELETE_ON_CLOSE`. `no_probe_handle().map()`
    //   creates a strict `PAGE_READONLY` / `FILE_MAP_READ` view and duplicates
    //   the exclusive handle inside `Mmap` (closed after `UnmapViewOfFile` on
    //   drop), and dropping `snapshot` removes our write handle immediately.
    // Therefore the mapped byte slice is strictly immutable and cannot be
    // truncated externally for the entire lifetime of `SnapshotBytes`.
    let mmap = unsafe {
        MmapOptions::new()
            .len(len)
            .no_probe_handle()
            .map(&snapshot)?
    };
    #[cfg(unix)]
    {
        // PDF access is random (xref near EOF, scattered pages/streams); avoid
        // aggressive kernel sequential readahead inflating RSS on large books.
        let _ = mmap.advise(memmap2::Advice::Random);
    }
    drop(snapshot);

    Ok(LoadedSource {
        data: PdfData::from(Arc::new(SnapshotBytes(mmap))),
        backing: Backing::FileSnapshot,
        byte_len: len,
    })
}

fn select_snapshot_dir(
    src_meta: &Metadata,
    expected_len: u64,
    override_dir: Option<&Path>,
) -> Option<PathBuf> {
    if let Some(dir) = override_dir {
        if ensure_dir(dir).is_ok() && is_safe_snapshot_dir(dir, src_meta, expected_len) {
            return Some(dir.to_path_buf());
        }
        return None;
    }

    candidate_snapshot_dirs().into_iter().find(|candidate| {
        ensure_dir(candidate).is_ok() && is_safe_snapshot_dir(candidate, src_meta, expected_len)
    })
}

fn ensure_dir(dir: &Path) -> std::io::Result<()> {
    if dir.is_dir() {
        return Ok(());
    }
    let mut builder = std::fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.create(dir)
}

fn candidate_snapshot_dirs() -> Vec<PathBuf> {
    let mut dirs = Vec::new();

    #[cfg(target_os = "linux")]
    {
        if let Some(xdg) = std::env::var_os("XDG_CACHE_HOME").filter(|v| !v.is_empty()) {
            let p = PathBuf::from(xdg);
            if p.is_absolute() {
                dirs.push(p.join("veditor").join("snapshots"));
            }
        } else if let Some(home) = std::env::var_os("HOME").filter(|v| !v.is_empty()) {
            let p = PathBuf::from(home);
            if p.is_absolute() {
                dirs.push(p.join(".cache").join("veditor").join("snapshots"));
            }
        }
        dirs.push(PathBuf::from("/var/tmp"));
        dirs.push(std::env::temp_dir());
    }

    #[cfg(windows)]
    {
        if let Some(local) = std::env::var_os("LOCALAPPDATA").filter(|v| !v.is_empty()) {
            dirs.push(PathBuf::from(local).join("veditor").join("snapshots"));
        }
        dirs.push(std::env::temp_dir());
    }

    #[cfg(not(any(target_os = "linux", windows)))]
    {
        dirs.push(std::env::temp_dir());
    }

    dirs
}

#[cfg(target_os = "linux")]
fn is_safe_snapshot_dir(dir: &Path, src_meta: &Metadata, expected_len: u64) -> bool {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;
    use std::os::unix::fs::MetadataExt;

    // Known RAM-backed, network, or FUSE filesystem magics to reject so we
    // never waste RAM in tmpfs or risk network/FUSE page-fault crashes.
    const TMPFS_MAGIC: u64 = 0x0102_1994;
    const RAMFS_MAGIC: u64 = 0x8584_58f6;
    const NFS_SUPER_MAGIC: u64 = 0x6969;
    const SMB_SUPER_MAGIC: u64 = 0x517b;
    const SMB2_MAGIC_NUMBER: u64 = 0xfe53_4d42;
    const CIFS_MAGIC_NUMBER: u64 = 0xff53_4d42;
    const FUSE_SUPER_MAGIC: u64 = 0x6573_5546;
    const V9FS_MAGIC: u64 = 0x0102_1997;
    const AFS_SUPER_MAGIC: u64 = 0x5346_414f;
    const CEPH_SUPER_MAGIC: u64 = 0x00c3_6400;
    const PROC_SUPER_MAGIC: u64 = 0x9fa0;
    const SYSFS_MAGIC: u64 = 0x6265_6572;

    const BTRFS_SUPER_MAGIC: u64 = 0x9123_683e;
    const XFS_SUPER_MAGIC: u64 = 0x5846_5342;
    const BCACHEFS_SUPER_MAGIC: u64 = 0xca45_1a4e;

    let Ok(dir_meta) = std::fs::metadata(dir) else {
        return false;
    };
    if !dir_meta.is_dir() {
        return false;
    }

    let Ok(c_path) = CString::new(dir.as_os_str().as_bytes()) else {
        return false;
    };
    let mut stat = std::mem::MaybeUninit::<libc::statfs>::zeroed();
    // SAFETY: `c_path` is a valid NUL-terminated path and `stat` is writable.
    let rc = unsafe { libc::statfs(c_path.as_ptr(), stat.as_mut_ptr()) };
    if rc != 0 {
        return false;
    }
    // SAFETY: `statfs` succeeded and initialized `stat`.
    let stat = unsafe { stat.assume_init() };
    let fs_type = stat.f_type as u64;

    if matches!(
        fs_type,
        TMPFS_MAGIC
            | RAMFS_MAGIC
            | NFS_SUPER_MAGIC
            | SMB_SUPER_MAGIC
            | SMB2_MAGIC_NUMBER
            | CIFS_MAGIC_NUMBER
            | FUSE_SUPER_MAGIC
            | V9FS_MAGIC
            | AFS_SUPER_MAGIC
            | CEPH_SUPER_MAGIC
            | PROC_SUPER_MAGIC
            | SYSFS_MAGIC
    ) {
        return false;
    }

    let block_size = u128::try_from(stat.f_bsize).unwrap_or(0);
    let blocks_avail = u128::from(stat.f_bavail);
    let free_bytes = block_size.saturating_mul(blocks_avail);

    let same_fs_cow = src_meta.dev() == dir_meta.dev()
        && matches!(
            fs_type,
            BTRFS_SUPER_MAGIC | XFS_SUPER_MAGIC | BCACHEFS_SUPER_MAGIC
        );
    let required = if same_fs_cow {
        SNAPSHOT_COW_HEADROOM
    } else {
        u128::from(expected_len).saturating_add(SNAPSHOT_FREE_HEADROOM)
    };
    free_bytes >= required
}

#[cfg(not(target_os = "linux"))]
fn is_safe_snapshot_dir(dir: &Path, _src_meta: &Metadata, _expected_len: u64) -> bool {
    dir.is_dir()
}
