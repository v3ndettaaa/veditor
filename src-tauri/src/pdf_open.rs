use serde::Serialize;
use sha2::{Digest, Sha256};
use std::fs::File;
use std::io::{self, Read};
use std::path::Path;
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime};
use tauri::{ipc::Response, Manager, ResourceId, Webview};

// Bound the raw IPC response even when WebView2 makes temporary copies.
const CHUNK_SIZE: usize = 8 * 1024 * 1024;

fn stamp(file: &File) -> io::Result<(u64, SystemTime)> {
    let meta = file.metadata()?;
    if !meta.is_file() {
        return Err(io::Error::other("Expected a regular PDF file"));
    }
    Ok((meta.len(), meta.modified()?))
}

struct PdfReader {
    file: File,
    initial: (u64, SystemTime),
    offset: u64,
    hash: Sha256,
    chunk_size: usize,
    ahead: bool,
    pending: Option<io::Result<Vec<u8>>>,
    read_time: Duration,
    hash_time: Duration,
}

impl PdfReader {
    fn open(path: &Path) -> io::Result<Self> {
        let file = File::open(path)?;
        let initial = stamp(&file)?;
        Ok(Self {
            file,
            initial,
            offset: 0,
            hash: Sha256::new(),
            chunk_size: CHUNK_SIZE,
            ahead: false,
            pending: None,
            read_time: Duration::ZERO,
            hash_time: Duration::ZERO,
        })
    }

    fn next(&mut self, offset: u64) -> io::Result<Vec<u8>> {
        if offset != self.offset || offset >= self.initial.0 {
            return Err(io::Error::other("Unexpected PDF read offset"));
        }
        let bytes = match self.pending.take() {
            Some(result) => result?,
            None => self.read_chunk()?,
        };
        self.offset += bytes.len() as u64;
        Ok(bytes)
    }

    fn read_chunk(&mut self) -> io::Result<Vec<u8>> {
        let length = (self.initial.0 - self.offset).min(self.chunk_size as u64) as usize;
        let mut bytes = vec![0; length];
        let start = Instant::now();
        self.file.read_exact(&mut bytes)?;
        self.read_time += start.elapsed();
        let start = Instant::now();
        self.hash.update(&bytes);
        self.hash_time += start.elapsed();
        Ok(bytes)
    }

    // The consumer may already have advanced while this task was queued.
    // Only delivery advances offset, so a prefetched tail cannot finish a read.
    fn prepare(&mut self, expected: u64) {
        if self.offset == expected && expected < self.initial.0 && self.pending.is_none() {
            self.pending = Some(self.read_chunk());
        }
    }

    fn finish(&self) -> io::Result<String> {
        if self.offset != self.initial.0 || stamp(&self.file)? != self.initial {
            return Err(io::Error::other("PDF incomplete or changed during read"));
        }
        Ok(crate::atomic_write::sha256_finalize_hex(self.hash.clone()))
    }
}

// Keep the descriptor and hash private to the webview that opened the PDF.
struct PdfRead(Mutex<PdfReader>);
impl tauri::Resource for PdfRead {}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenInfo {
    rid: ResourceId,
    size: u64,
    chunk_size: usize,
}

async fn blocking<T: Send + 'static>(
    task: impl FnOnce() -> io::Result<T> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(task)
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn native_open_pdf(webview: Webview, path: String) -> Result<OpenInfo, String> {
    let reader = blocking(move || PdfReader::open(Path::new(&path))).await?;
    #[cfg(feature = "open-probe")]
    let reader = {
        let mut reader = reader;
        let mode = std::env::var("VEDITOR_OPEN_MODE").unwrap_or_default();
        let mib = match mode.as_str() {
            "ahead2" => 2,
            "ahead8" => 8,
            "ahead16" => 16,
            "serial8" | "" => 0,
            _ => return Err("Unknown PDF opening experiment".into()),
        };
        if mib > 0 {
            reader.chunk_size = mib * 1024 * 1024;
            reader.ahead = true;
        }
        reader
    };
    let size = reader.initial.0;
    let chunk_size = reader.chunk_size;
    let rid = webview.resources_table().add(PdfRead(Mutex::new(reader)));
    Ok(OpenInfo {
        rid,
        size,
        chunk_size,
    })
}

#[tauri::command]
pub async fn native_read_pdf_chunk(
    webview: Webview,
    rid: ResourceId,
    offset: u64,
) -> Result<Response, String> {
    let read = webview
        .resources_table()
        .get::<PdfRead>(rid)
        .map_err(|e| e.to_string())?;
    blocking(move || {
        let mut reader = read
            .0
            .lock()
            .map_err(|_| io::Error::other("PDF reader unavailable"))?;
        let bytes = reader.next(offset)?;
        if reader.ahead && reader.offset < reader.initial.0 {
            let expected = reader.offset;
            drop(reader);
            let weak = std::sync::Arc::downgrade(&read);
            tauri::async_runtime::spawn_blocking(move || {
                if let Some(read) = weak.upgrade() {
                    if let Ok(mut reader) = read.0.lock() {
                        reader.prepare(expected);
                    }
                }
            });
        }
        Ok(bytes)
    })
    .await
    .map(Response::new)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadSummary {
    revision: String,
    read_ms: f64,
    hash_ms: f64,
    chunk_size: usize,
    ahead: bool,
}

#[tauri::command]
pub async fn native_close_pdf(
    webview: Webview,
    rid: ResourceId,
    complete: bool,
) -> Result<Option<ReadSummary>, String> {
    let read = webview
        .resources_table()
        .take::<PdfRead>(rid)
        .map_err(|e| e.to_string())?;
    if !complete {
        return Ok(None);
    }
    blocking(move || {
        let reader = read
            .0
            .lock()
            .map_err(|_| io::Error::other("PDF reader unavailable"))?;
        Ok(ReadSummary {
            revision: reader.finish()?,
            read_ms: reader.read_time.as_secs_f64() * 1000.,
            hash_ms: reader.hash_time.as_secs_f64() * 1000.,
            chunk_size: reader.chunk_size,
            ahead: reader.ahead,
        })
    })
    .await
    .map(Some)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_bounded_chunks_in_order_and_hashes_the_delivered_bytes() {
        let path = std::env::temp_dir().join(format!("veditor-read-{}.pdf", std::process::id()));
        let mut data = vec![37; CHUNK_SIZE];
        data.extend_from_slice(b"end");
        let mut file = File::create_new(&path).unwrap();
        std::io::Write::write_all(&mut file, &data).unwrap();
        let mut reader = PdfReader::open(&path).unwrap();
        assert!(reader.next(1).is_err());
        assert_eq!(reader.next(0).unwrap(), &data[..CHUNK_SIZE]);
        assert!(reader.finish().is_err());
        assert!(reader.next(0).is_err());
        assert_eq!(reader.next(CHUNK_SIZE as u64).unwrap(), b"end");
        assert!(reader.next(data.len() as u64).is_err());
        assert_eq!(
            reader.finish().unwrap(),
            crate::atomic_write::hash_file_sha256(&path).unwrap()
        );

        file.set_len(1).unwrap();
        assert!(reader.finish().is_err());
        drop(reader);
        drop(file);
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn prefetch_keeps_delivery_order_and_hashes_each_chunk_once() {
        let path = Path::new(file!());
        let mut reader = PdfReader::open(path).unwrap();
        reader.chunk_size = 512;
        let mut data = reader.next(0).unwrap();
        while reader.offset < reader.initial.0 {
            let offset = reader.offset;
            reader.prepare(0);
            assert!(reader.pending.is_none());
            reader.prepare(offset);
            reader.prepare(offset);
            assert!(reader.finish().is_err());
            assert!(reader.next(offset + 1).is_err());
            data.extend(reader.next(offset).unwrap());
        }
        assert_eq!(data, std::fs::read(path).unwrap());
        assert_eq!(
            reader.finish().unwrap(),
            crate::atomic_write::hash_file_sha256(path).unwrap()
        );
    }

    #[test]
    fn rejects_a_same_size_edit_during_read() {
        use std::io::{Seek, Write};
        let path = std::env::temp_dir().join(format!("veditor-edited-{}.pdf", std::process::id()));
        let mut file = File::create_new(&path).unwrap();
        file.write_all(b"abc").unwrap();
        let mut reader = PdfReader::open(&path).unwrap();
        assert_eq!(reader.next(0).unwrap(), b"abc");
        file.rewind().unwrap();
        file.write_all(b"xyz").unwrap();
        // Force a distinct time even on a filesystem with coarse timestamps.
        file.set_modified(SystemTime::UNIX_EPOCH).unwrap();
        drop(file);
        assert!(reader.finish().is_err());
        drop(reader);
        std::fs::remove_file(path).unwrap();
    }
}
