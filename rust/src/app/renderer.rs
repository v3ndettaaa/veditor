//! One worker owns the entire PDF and renders a single requested tile at a time.
//! The UI chooses the next tile *after* each response, so a zoom gesture cannot
//! leave a queue of obsolete requests ahead of the current viewport.
use crate::{pdf::Pdf, viewer::Tile};
use async_channel::{Receiver, Sender};
use gpui::{RenderImage, Window};
use image::{Frame, RgbaImage};
use std::{
    collections::{HashMap, HashSet},
    path::PathBuf,
    sync::Arc,
};

enum Job {
    Open(PathBuf),
    Raster(Tile),
}
pub(super) enum Reply {
    Opened(PathBuf, Result<Vec<(f32, f32)>, String>),
    Image(Tile, Result<Arc<RenderImage>, String>),
}
pub(super) struct Renderer {
    tx: Sender<Job>,
    pub pending: bool,
    pub loading: bool,
    cache: HashMap<Tile, (Arc<RenderImage>, u64)>,
    failed: HashSet<Tile>,
    tick: u64,
    bytes: usize,
}
const LIMIT: usize = 256 * 1024 * 1024;
fn cost(t: Tile) -> usize {
    t.w as usize * t.h as usize * 4
}
fn raster(pdf: &Pdf, t: Tile) -> anyhow::Result<Arc<RenderImage>> {
    let raw = pdf.tile(t.page, t.scale as f32 / 1024., t.x, t.y, t.w, t.h)?;
    let image =
        RgbaImage::from_raw(t.w, t.h, raw).ok_or_else(|| anyhow::anyhow!("Invalid tile size"))?;
    Ok(Arc::new(RenderImage::new([Frame::new(image)])))
}

impl Renderer {
    pub fn start() -> (Self, Receiver<Reply>) {
        let (tx, rx) = async_channel::bounded(2);
        let (results, stream) = async_channel::bounded(1);
        std::thread::spawn(move || {
            let mut doc = None;
            while let Ok(job) = rx.recv_blocking() {
                let reply = match job {
                    Job::Open(path) => {
                        let res = std::panic::catch_unwind(|| Pdf::open(&path))
                            .map_err(|_| "PDF parser failed".to_string())
                            .and_then(|r| r.map_err(|e| format!("{e:#}")))
                            .and_then(|pdf| {
                                let sizes = pdf.sizes().to_vec();
                                if sizes.is_empty() {
                                    return Err("No pages found".into());
                                }
                                doc = Some(pdf);
                                Ok(sizes)
                            });
                        Reply::Opened(path, res)
                    }
                    Job::Raster(t) => {
                        let Some(pdf) = doc.as_ref() else { continue };
                        let res = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                            raster(pdf, t)
                        }))
                        .map_err(|_| "PDF renderer failed".to_string())
                        .and_then(|r| r.map_err(|e| format!("{e:#}")));
                        Reply::Image(t, res)
                    }
                };
                if results.send_blocking(reply).is_err() {
                    break;
                }
            }
        });
        (
            Self {
                tx,
                pending: false,
                loading: false,
                cache: HashMap::new(),
                failed: HashSet::new(),
                tick: 0,
                bytes: 0,
            },
            stream,
        )
    }

    pub fn open(&mut self, path: PathBuf) {
        if !self.loading {
            self.loading = self.tx.try_send(Job::Open(path)).is_ok();
        }
    }
    pub fn request(&mut self, tiles: &[Tile]) {
        if self.loading || self.pending {
            return;
        }
        if let Some(&t) = tiles
            .iter()
            .find(|t| !self.cache.contains_key(t) && !self.failed.contains(t))
        {
            self.pending = self.tx.try_send(Job::Raster(t)).is_ok();
        }
    }
    pub fn clear(&mut self, window: &mut Window) {
        for (_, (image, _)) in self.cache.drain() {
            let _ = window.drop_image(image);
        }
        self.failed.clear();
        self.bytes = 0;
    }
    pub fn fail(&mut self, t: Tile) {
        self.failed.insert(t);
    }
    pub fn put(&mut self, t: Tile, img: Arc<RenderImage>, window: &mut Window) {
        while self.bytes + cost(t) > LIMIT {
            let Some(key) = self
                .cache
                .iter()
                .min_by_key(|(_, (_, age))| age)
                .map(|(k, _)| *k)
            else {
                return;
            };
            if let Some((image, _)) = self.cache.remove(&key) {
                let _ = window.drop_image(image);
                self.bytes -= cost(key);
            }
        }
        self.tick += 1;
        self.bytes += cost(t);
        self.cache.insert(t, (img, self.tick));
    }
    pub fn get(&mut self, t: Tile) -> Option<Arc<RenderImage>> {
        let (image, age) = self.cache.get_mut(&t)?;
        self.tick += 1;
        *age = self.tick;
        Some(image.clone())
    }
    // A single prior scale underneath the requested tiles avoids blanking the
    // page during zoom. Keep active-scale tiles on top as they arrive.
    pub fn previous(&self, page: usize, scale: u32) -> Vec<(Tile, Arc<RenderImage>)> {
        let old = self
            .cache
            .keys()
            .filter(|t| t.page == page && t.scale != scale)
            .min_by_key(|t| t.scale.abs_diff(scale))
            .map(|t| t.scale);
        self.cache
            .iter()
            .filter(|(t, _)| t.page == page && Some(t.scale) == old)
            .map(|(&key, (image, _))| (key, image.clone()))
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn failed_open_keeps_active_source_and_serializes_requests() {
        let (mut worker, replies) = Renderer::start();
        worker.open(PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("reference/ink.pdf"));
        assert!(
            matches!(replies.recv_blocking().unwrap(),Reply::Opened(_,Ok(pages)) if pages.len()==3)
        );
        worker.loading = false;
        worker.open(PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("Cargo.toml"));
        assert!(matches!(
            replies.recv_blocking().unwrap(),
            Reply::Opened(_, Err(_))
        ));
        worker.loading = false;
        let tile = Tile {
            page: 0,
            scale: 1024,
            x: 0,
            y: 0,
            w: 256,
            h: 256,
        };
        worker.request(&[tile]);
        worker.request(&[tile]);
        assert!(matches!(replies.recv_blocking().unwrap(),Reply::Image(t,Ok(_)) if t==tile));
        assert!(worker.pending && replies.is_empty());
    }
}
