use sha2::{Digest, Sha256};
use std::fs::File;
use std::io::{self, Read};
use std::path::Path;
use std::time::UNIX_EPOCH;
use tauri::ipc::{Channel, Response};

fn stamp(file: &File) -> io::Result<(u64, u64)> {
    let meta = file.metadata()?;
    if !meta.is_file() {
        return Err(io::Error::other("Expected a regular PDF file"));
    }
    let modified = meta
        .modified()?
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default();
    Ok((meta.len(), modified.as_micros() as u64))
}

fn read_pdf(path: &Path, notify: impl FnOnce(String)) -> io::Result<Vec<u8>> {
    let mut file = File::open(path)?;
    let (size, modified) = stamp(&file)?;
    let length = usize::try_from(size).map_err(io::Error::other)?;
    let mut bytes = Vec::new();
    bytes.try_reserve_exact(length).map_err(io::Error::other)?;
    let mut hash = Sha256::new();
    while bytes.len() < length {
        let start = bytes.len();
        bytes.resize((length - start).min(1024 * 1024) + start, 0);
        file.read_exact(&mut bytes[start..])?;
        hash.update(&bytes[start..]);
    }
    if stamp(&file)? != (size, modified) {
        return Err(io::Error::other("PDF changed during read"));
    }
    notify(crate::atomic_write::sha256_finalize_hex(hash));
    Ok(bytes)
}

#[tauri::command]
pub async fn native_open_pdf(path: String, events: Channel<String>) -> Result<Response, String> {
    tauri::async_runtime::spawn_blocking(move || {
        read_pdf(Path::new(&path), |event| {
            let _ = events.send(event);
        })
    })
    .await
    .map_err(|e| e.to_string())?
    .map(Response::new)
    .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn digest_matches_delivered_bytes() {
        let path = Path::new(file!());
        let mut revision = String::new();
        let bytes = read_pdf(path, |hex| revision = hex).unwrap();
        assert_eq!(bytes, std::fs::read(path).unwrap());
        assert_eq!(
            revision,
            crate::atomic_write::hash_file_sha256(path).unwrap()
        );
    }
}
