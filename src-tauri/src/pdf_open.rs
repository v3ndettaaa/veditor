use serde::Serialize;
use sha2::{Digest, Sha256};
use std::fs::File;
use std::io::{self, Read, Seek};
use std::path::Path;
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime};
use tauri::{ipc::Response, Manager, ResourceId, Webview};

// Bound the raw IPC response even when WebView2 makes temporary copies.
const CHUNK_SIZE: usize = 8 * 1024 * 1024;
const STREAM_THRESHOLD: u64 = 16 * 1024 * 1024;
const STREAM_WINDOW: usize = 4;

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
    stream: bool,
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
            stream: initial.0 >= STREAM_THRESHOLD,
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

    // One pull grants a fixed number of sends. Do not queue the whole PDF
    // when Chromium is slow to consume binary channel messages.
    fn send_window(
        &mut self,
        offset: u64,
        mut send: impl FnMut(Vec<u8>) -> io::Result<()>,
    ) -> io::Result<()> {
        if !self.stream || self.offset != offset || offset >= self.initial.0 {
            return Err(io::Error::other("Unexpected PDF stream request"));
        }
        for _ in 0..STREAM_WINDOW {
            send(self.next(self.offset)?)?;
            if self.offset == self.initial.0 {
                break;
            }
        }
        Ok(())
    }

    // Reuse the original descriptor so a rename cannot switch the source.
    // A failed channel may already have advanced the file and hash by a full window.
    fn restart_serial(&mut self) -> io::Result<()> {
        if !self.stream || stamp(&self.file)? != self.initial {
            return Err(io::Error::other("Cannot restart this PDF read"));
        }
        self.file.rewind()?;
        self.stream = false;
        self.offset = 0;
        self.hash = Sha256::new();
        Ok(())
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
    stream_window: usize,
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
            "stream4" => 4,
            "stream8" => 8,
            "ahead2" => 2,
            "ahead8" => 8,
            "ahead16" => 16,
            "serial8" => 8,
            "" => 0,
            _ => return Err("Unknown PDF opening experiment".into()),
        };
        if mib > 0 {
            reader.chunk_size = mib * 1024 * 1024;
            reader.stream = mode.starts_with("stream");
            reader.ahead = mode.starts_with("ahead");
        }
        reader
    };
    let size = reader.initial.0;
    let chunk_size = reader.chunk_size;
    let stream_window = if reader.stream { STREAM_WINDOW } else { 0 };
    let rid = webview.resources_table().add(PdfRead(Mutex::new(reader)));
    Ok(OpenInfo {
        rid,
        size,
        chunk_size,
        stream_window,
    })
}

#[tauri::command]
pub async fn native_stream_pdf(
    webview: Webview,
    rid: ResourceId,
    offset: u64,
    chunks: tauri::ipc::Channel<tauri::ipc::InvokeResponseBody>,
) -> Result<(), String> {
    let read = webview
        .resources_table()
        .get::<PdfRead>(rid)
        .map_err(|e| e.to_string())?;
    blocking(move || {
        let mut reader = read
            .0
            .lock()
            .map_err(|_| io::Error::other("PDF reader unavailable"))?;
        reader.send_window(offset, |bytes| {
            chunks
                .send(tauri::ipc::InvokeResponseBody::Raw(bytes))
                .map_err(|e| io::Error::other(e.to_string()))
        })
    })
    .await
}

#[tauri::command]
pub async fn native_restart_pdf(webview: Webview, rid: ResourceId) -> Result<(), String> {
    let read = webview
        .resources_table()
        .get::<PdfRead>(rid)
        .map_err(|e| e.to_string())?;
    blocking(move || {
        read.0
            .lock()
            .map_err(|_| io::Error::other("PDF reader unavailable"))?
            .restart_serial()
    })
    .await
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
    fn stream_limits_each_pull_and_checks_the_tail_and_revision() {
        let path = Path::new(file!());
        let mut reader = PdfReader::open(path).unwrap();
        reader.chunk_size = 127;
        assert!(reader.send_window(0, |_| Ok(())).is_err());
        reader.stream = true;
        let mut data = Vec::new();
        while reader.offset < reader.initial.0 {
            let start = reader.offset;
            let mut count = 0;
            reader
                .send_window(start, |bytes| {
                    count += 1;
                    data.extend(bytes);
                    Ok(())
                })
                .unwrap();
            assert!(count <= STREAM_WINDOW);
            assert!(reader.send_window(start, |_| Ok(())).is_err());
            if reader.offset < reader.initial.0 {
                assert_eq!(count, STREAM_WINDOW);
                assert!(reader.finish().is_err());
            }
        }
        assert_eq!(data, std::fs::read(path).unwrap());
        assert_eq!(
            reader.finish().unwrap(),
            crate::atomic_write::hash_file_sha256(path).unwrap()
        );
    }

    #[test]
    fn interrupted_stream_restarts_once_without_hashing_the_prefix_twice() {
        let path = Path::new(file!());
        let mut reader = PdfReader::open(path).unwrap();
        assert!(!reader.stream);
        reader.chunk_size = 128;
        reader.stream = true;
        assert!(reader
            .send_window(0, |_| Err(io::Error::other("disconnected")))
            .is_err());
        assert_eq!(reader.offset, 128);
        reader.restart_serial().unwrap();
        assert!(!reader.stream);
        assert!(reader.restart_serial().is_err());
        assert!(reader.send_window(0, |_| Ok(())).is_err());
        let mut bytes = Vec::new();
        while reader.offset < reader.initial.0 {
            bytes.extend(reader.next(reader.offset).unwrap());
        }
        assert_eq!(bytes, std::fs::read(path).unwrap());
        assert_eq!(
            reader.finish().unwrap(),
            crate::atomic_write::hash_file_sha256(path).unwrap()
        );
    }

    #[test]
    fn stream_threshold_and_restart_rejects_a_changed_source() {
        let path =
            std::env::temp_dir().join(format!("veditor-threshold-{}.pdf", std::process::id()));
        let file = File::create_new(&path).unwrap();
        file.set_len(STREAM_THRESHOLD - 1).unwrap();
        assert!(!PdfReader::open(&path).unwrap().stream);
        file.set_len(STREAM_THRESHOLD).unwrap();
        let mut reader = PdfReader::open(&path).unwrap();
        assert!(reader.stream);
        file.set_len(123).unwrap();
        assert!(reader.restart_serial().is_err());
        drop(reader);
        drop(file);
        std::fs::remove_file(path).unwrap();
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
