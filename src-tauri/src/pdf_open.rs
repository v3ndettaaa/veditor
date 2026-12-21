use serde::Serialize;
use sha2::{Digest, Sha256};
use std::fs::File;
use std::io::{self, Read};
use std::path::Path;
use std::sync::Mutex;
use std::time::SystemTime;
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
        })
    }

    fn next(&mut self, offset: u64) -> io::Result<Vec<u8>> {
        if offset != self.offset || offset >= self.initial.0 {
            return Err(io::Error::other("Unexpected PDF read offset"));
        }
        let length = (self.initial.0 - offset).min(CHUNK_SIZE as u64) as usize;
        let mut bytes = vec![0; length];
        self.file.read_exact(&mut bytes)?;
        self.hash.update(&bytes);
        self.offset += length as u64;
        Ok(bytes)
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
    let size = reader.initial.0;
    let rid = webview.resources_table().add(PdfRead(Mutex::new(reader)));
    Ok(OpenInfo {
        rid,
        size,
        chunk_size: CHUNK_SIZE,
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
        read.0
            .lock()
            .map_err(|_| io::Error::other("PDF reader unavailable"))?
            .next(offset)
    })
    .await
    .map(Response::new)
}

#[tauri::command]
pub async fn native_close_pdf(
    webview: Webview,
    rid: ResourceId,
    complete: bool,
) -> Result<Option<String>, String> {
    let read = webview
        .resources_table()
        .take::<PdfRead>(rid)
        .map_err(|e| e.to_string())?;
    if !complete {
        return Ok(None);
    }
    blocking(move || {
        read.0
            .lock()
            .map_err(|_| io::Error::other("PDF reader unavailable"))?
            .finish()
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
