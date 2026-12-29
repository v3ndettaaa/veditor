use super::*;
use renderer::MAX_HITS;

/// Maximum tiles coalesced per visible-page raster request (up to 2 MP cluster).
const MAX_VISIBLE_BATCH_TILES: usize = 6;
const MAX_VISIBLE_BATCH_PIXELS: usize = 2 * 1024 * 1024;
/// Maximum tiles coalesced per off-screen prefetch raster request (up to 1 MP cluster)
/// so new visible work preempts background prefetch quickly.
const MAX_BACKGROUND_BATCH_TILES: usize = 4;
const MAX_BACKGROUND_BATCH_PIXELS: usize = 1024 * 1024;

pub(super) struct Search {
    pub field: Entity<TextBox>,
    pub query: String,
    pub hits: Vec<(usize, Hit)>,
    pub current: usize,
    pub next: usize,
    pub skipped: usize,
    pub scroll: UniformListScrollHandle,
    ready: bool,
    _observer: Subscription,
}

pub(super) struct Selection {
    pub page: usize,
    pub start: (f32, f32),
    pub end: (f32, f32),
    pub dragging: bool,
    pub hit: Option<Hit>,
}

impl Editor {
    pub(super) fn reset_panel(&mut self) {
        self.search = None;
        self.search_epoch += 1;
        self.renderer.set_search_epoch(self.search_epoch);
        self.collapsed.clear();
        if self.state.sidebar_tab == SidebarTab::Search {
            self.state.sidebar_tab = SidebarTab::Thumbnails;
        }
    }

    pub(super) fn ensure_search_field(
        &mut self,
        focus: bool,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.tab.id == 0 {
            return;
        }
        if let Some(search) = &self.search {
            let dark = self.state.dark;
            search
                .field
                .update(cx, |field, cx| field.set_field_dark(dark, cx));
            if focus {
                search.field.read(cx).focus_handle(cx).focus(w, cx);
            }
            return;
        }
        let dark = self.state.dark;
        let field = cx.new(|cx| {
            let mut tb = TextBox::field("Find in PDF…", false, cx);
            tb.set_field_dark(dark, cx);
            tb
        });
        let observer = cx.observe(&field, |this, field, cx| {
            let query = field.read(cx).value().trim();
            let Some(s) = &mut this.search else {
                return;
            };
            if s.query == query {
                return;
            }
            s.query = query.to_owned();
            s.hits.clear();
            s.current = 0;
            s.next = 0;
            s.skipped = 0;
            s.ready = false;
            this.search_epoch += 1;
            let epoch = this.search_epoch;
            this.renderer.set_search_epoch(epoch);
            cx.notify();
            if s.query.is_empty() {
                return;
            }
            let delay = cx
                .background_executor()
                .timer(std::time::Duration::from_millis(180));
            cx.spawn(async move |this, cx| {
                delay.await;
                let _ = this.update(cx, |this, cx| {
                    if this.search_epoch == epoch
                        && let Some(search) = &mut this.search
                    {
                        search.ready = true;
                        cx.notify();
                    }
                });
            })
            .detach();
        });
        if focus {
            field.read(cx).focus_handle(cx).focus(w, cx);
        }
        self.search = Some(Search {
            field,
            query: String::new(),
            hits: vec![],
            current: 0,
            next: 0,
            skipped: 0,
            ready: false,
            scroll: UniformListScrollHandle::new(),
            _observer: observer,
        });
    }

    pub(super) fn clear_search_query(&mut self, cx: &mut Context<Self>) {
        if let Some(s) = &mut self.search {
            s.field.update(cx, |f, cx| f.clear(cx));
            s.query.clear();
            s.hits.clear();
            s.current = 0;
            s.next = 0;
            s.skipped = 0;
            s.ready = false;
            self.search_epoch += 1;
            self.renderer.set_search_epoch(self.search_epoch);
        }
    }

    pub(super) fn find(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        if self.tab.id == 0 {
            return;
        }
        self.state.show_shelf = false;
        self.state.sidebar = true;
        self.state.sidebar_tab = SidebarTab::Search;
        self.ensure_search_field(true, w, cx);
    }

    pub(super) fn search_snapshot(&self, cx: &mut Context<Self>) -> Option<SearchSidebarSnapshot> {
        let s = self.search.as_ref()?;
        let dark = self.state.dark;
        s.field.update(cx, |f, cx| f.set_field_dark(dark, cx));
        let count = s.hits.len();
        let status = if s.query.is_empty() {
            String::new()
        } else if count == renderer::MAX_HITS {
            format!("{} / {count}+", s.current + 1)
        } else if s.next < self.tab.sizes.len() {
            format!("Searching… {count}")
        } else if count == 0 {
            "No matches".into()
        } else {
            format!("{} / {count}", s.current + 1)
        };
        let hits = s
            .hits
            .iter()
            .enumerate()
            .map(|(i, (page, hit))| SearchMatchSummary {
                index: i,
                page: *page,
                snippet: bidi_isolate(&hit.text),
                active: i == s.current,
            })
            .collect();
        Some(SearchSidebarSnapshot {
            field: s.field.clone(),
            query: s.query.clone(),
            status,
            skipped: s.skipped,
            hits,
            scroll: s.scroll.clone(),
        })
    }

    pub(super) fn show_match(&mut self, index: usize) {
        let Some(s) = &mut self.search else {
            return;
        };
        let Some((page, hit)) = s.hits.get(index) else {
            return;
        };
        s.current = index;
        s.scroll.scroll_to_item(index, ScrollStrategy::Center);
        let (x, y, _, _) = hit.rects.first().copied().unwrap_or_default();
        let zoom = self.tab.view.zoom;
        self.tab.view.jump_to(*page, (y - 120. / zoom).max(0.));
        let (left, _, _, _) = self.tab.view.rect(*page);
        let target = left + x * zoom;
        if target < 20. || target > self.viewport_width - 60. {
            self.tab.view.scroll(target - self.viewport_width * 0.4, 0.);
        }
    }

    pub(super) fn step_match(&mut self, back: bool) {
        if let Some(s) = &self.search
            && !s.hits.is_empty()
        {
            let n = s.hits.len();
            self.show_match((s.current + if back { n - 1 } else { 1 }) % n);
        }
    }

    pub(super) fn schedule(&mut self, priority: usize) {
        let vis_end = priority.min(self.wanted.len());
        self.renderer.sync_wanted(&self.wanted, vis_end);

        if self.tab.id == 0 || self.renderer.loading || self.renderer.pending {
            return;
        }
        let visible = self.tab.view.visible();
        if !self.links.is_empty() {
            self.links.retain(|p, _| visible.contains(p));
        }
        if !self.text_pages.is_empty() {
            self.text_pages.retain(|p, _| {
                visible.contains(p) || self.selection.as_ref().is_some_and(|s| s.page == *p)
            });
        }
        let id = self.tab.id;
        if let Some(s) = &self.selection
            && !self.text_pages.contains_key(&s.page)
        {
            self.renderer.request(id, Request::Text(s.page));
            return;
        }
        let visible_batch = self.renderer.missing_batch(
            &self.wanted[..vis_end],
            MAX_VISIBLE_BATCH_TILES,
            MAX_VISIBLE_BATCH_PIXELS,
        );
        if !visible_batch.is_empty() {
            self.renderer.request_with_priority(
                id,
                Request::RasterBatch(visible_batch, self.state.tint),
                true,
            );
            return;
        }
        if let Some(&page) = visible.iter().find(|p| !self.links.contains_key(p)) {
            self.renderer.request(id, Request::Links(page));
            return;
        }
        if self.state.tool == Tool::Select
            && let Some(&page) = visible.iter().find(|p| !self.text_pages.contains_key(p))
        {
            self.renderer.request(id, Request::Text(page));
            return;
        }
        let bg_batch = self.renderer.missing_batch(
            &self.wanted[vis_end..],
            MAX_BACKGROUND_BATCH_TILES,
            MAX_BACKGROUND_BATCH_PIXELS,
        );
        if !bg_batch.is_empty() {
            self.renderer.request_with_priority(
                id,
                Request::RasterBatch(bg_batch, self.state.tint),
                false,
            );
            return;
        }
        if let Some(s) = &self.search
            && s.ready
            && s.next < self.tab.sizes.len()
            && s.hits.len() < MAX_HITS
        {
            self.renderer.request(
                id,
                Request::Search {
                    epoch: self.search_epoch,
                    start: s.next,
                    query: s.query.clone(),
                },
            );
        }
    }

    pub(super) fn accept(&mut self, output: Output, w: &mut Window) {
        let current_gen = self.renderer.generation();
        match output {
            Output::Stale => {}
            Output::Image(clear_gen, tile, tint, result) => {
                if clear_gen != current_gen
                    || tint != self.state.tint
                    || !self.wanted.contains(&tile)
                {
                    return;
                }
                match result {
                    Ok(image) => self.renderer.put(tile, image, w),
                    Err(error) => {
                        self.renderer.fail(tile);
                        self.show_toast(
                            format!("Page {}: {error}", tile.page + 1),
                            ToastKind::Error,
                        );
                    }
                }
            }
            Output::Images {
                clear_gen,
                tint,
                items,
            } => {
                if clear_gen != current_gen || tint != self.state.tint {
                    return;
                }
                for (tile, result) in items {
                    if !self.wanted.contains(&tile) {
                        continue;
                    }
                    match result {
                        Ok(image) => self.renderer.put(tile, image, w),
                        Err(error) => {
                            self.renderer.fail(tile);
                            self.show_toast(
                                format!("Page {}: {error}", tile.page + 1),
                                ToastKind::Error,
                            );
                        }
                    }
                }
            }
            Output::Text(clear_gen, p, text) => {
                if clear_gen != current_gen {
                    return;
                }
                let needed = self.tab.view.visible().contains(&p)
                    || self.selection.as_ref().is_some_and(|s| s.page == p);
                if needed {
                    self.text_pages.insert(p, text);
                    self.update_selection();
                }
            }
            Output::Links(clear_gen, p, links) => {
                if clear_gen != current_gen {
                    return;
                }
                if self.tab.view.visible().contains(&p) {
                    self.links.insert(p, links);
                }
            }
            Output::Matches {
                clear_gen,
                epoch,
                next,
                hits,
                skipped,
            } => {
                if clear_gen != current_gen || epoch != self.search_epoch {
                    return;
                }
                if let Some(s) = &mut self.search {
                    let first = s.hits.is_empty() && !hits.is_empty();
                    s.next = next;
                    s.skipped += skipped;
                    s.hits
                        .extend(hits.into_iter().take(MAX_HITS - s.hits.len()));
                    if first {
                        self.show_match(0);
                    }
                }
            }
        }
    }

    pub(super) fn update_selection(&mut self) {
        if let Some(s) = &mut self.selection
            && let Some(text) = self.text_pages.get(&s.page)
        {
            s.hit = text.select(s.start, s.end);
        }
    }

    pub(super) fn copy_selection(&self, cx: &mut Context<Self>) -> bool {
        if let Some(hit) = self
            .selection
            .as_ref()
            .and_then(|s| s.hit.as_ref())
            .filter(|h| !h.text.is_empty())
        {
            cx.write_to_clipboard(ClipboardItem::new_string(hit.text.clone()));
            true
        } else {
            false
        }
    }

    pub(super) fn highlights(&self, page: usize, origin: Point<Pixels>, zoom: f32, w: &mut Window) {
        let mut paint = |hit: &Hit, color| {
            for &(x, y, width, height) in &hit.rects {
                let rect = Bounds::new(
                    point(origin.x + px(x * zoom), origin.y + px(y * zoom)),
                    size(px(width * zoom), px(height * zoom)),
                );
                w.paint_quad(fill(rect, rgba(color)));
            }
        };
        if let Some(s) = &self.search {
            let first = s.hits.partition_point(|(p, _)| *p < page);
            for (i, (_, hit)) in s
                .hits
                .iter()
                .enumerate()
                .skip(first)
                .take_while(|(_, (p, _))| *p == page)
            {
                paint(
                    hit,
                    if i == s.current {
                        0xff8020b0
                    } else {
                        0xffe10085
                    },
                );
            }
        }
        if let Some(s) = &self.selection
            && s.page == page
            && let Some(hit) = &s.hit
        {
            paint(hit, 0x3785fc72);
        }
    }

    pub(super) fn link_at(&self, page: usize, x: f32, y: f32) -> Option<Target> {
        if let Some(edit) = self
            .tab
            .history
            .edits
            .iter()
            .rev()
            .find(|e| e.contains(page, x, y))
        {
            return match edit {
                Edit::Text { card: Some(c), .. }
                    if let crate::document::CardKind::Link { target, .. } = &c.kind =>
                {
                    Some(target.clone())
                }
                _ => None,
            };
        }
        let link = self.links.get(&page)?.iter().find(|link| {
            let (l, t, w, h) = link.rect;
            x >= l && x <= l + w && y >= t && y <= t + h
        })?;
        Some(link.target.clone())
    }

    pub(super) fn navigate(&mut self, target: Target, _w: &mut Window, cx: &mut Context<Self>) {
        match target {
            Target::Internal { page, y } => self.tab.jump(page, y),
            Target::External(url) => {
                self.open_confirm_dialog(ConfirmDialogState {
                    title: "Open external link?".to_owned(),
                    detail: url.clone(),
                    confirm_label: "Open Link",
                    danger: false,
                    kind: ConfirmKind::OpenExternalUrl(url),
                });
            }
        }
        cx.notify();
    }
}
