use super::*;
use crate::pdf::navigation::OutlineEntry;
use std::path::Path;

pub(super) struct Tab {
    pub uid: u64,
    pub id: usize,
    pub path: PathBuf,
    pub modified: Option<std::time::SystemTime>,
    pub saved: Option<files::SavedCopy>,
    pub bookmarks: std::collections::BTreeSet<usize>,
    pub view: Viewer,
    pub sizes: Vec<(f32, f32)>,
    pub history: History,
    pub boxes: HashMap<u64, Entity<TextBox>>,
    pub readonly_text: HashMap<u64, String>,
    pub outline: Vec<OutlineEntry>,
    pub jumps: VecDeque<Viewer>,
    pub read_only: bool,
    tool: Tool,
    text_only_selection: bool,
    prev_non_hand_tool: Option<Tool>,
    prev_non_hand_text_only: bool,
    active_slot_id: Option<String>,
    pub(super) builtin_ink: InkSettings,
    tint: Tint,
    scroll: UniformListScrollHandle,
}

impl Tab {
    pub fn empty() -> Self {
        Self {
            uid: 0,
            id: 0,
            path: PathBuf::new(),
            modified: None,
            saved: None,
            bookmarks: Default::default(),
            view: Viewer::new(vec![], 1., 1.),
            sizes: vec![],
            history: History::default(),
            boxes: HashMap::new(),
            readonly_text: HashMap::new(),
            outline: vec![],
            jumps: VecDeque::new(),
            read_only: false,
            tool: Tool::Hand,
            text_only_selection: false,
            prev_non_hand_tool: None,
            prev_non_hand_text_only: false,
            active_slot_id: None,
            builtin_ink: InkSettings::default(),
            tint: Tint::Normal,
            scroll: UniformListScrollHandle::new(),
        }
    }

    pub fn dirty(&self) -> bool {
        !self.read_only
            && self.saved.as_ref().map_or_else(
                || self.history.is_dirty(),
                |saved| saved.revision != self.history.revision,
            )
    }

    pub(super) fn title(&self) -> String {
        self.saved
            .as_ref()
            .map_or(&self.path, |s| &s.path)
            .file_name()
            .map(|name| name.to_string_lossy().into_owned())
            .unwrap_or_else(|| "No document".into())
    }

    pub(super) fn display_title(&self) -> String {
        if self.read_only && self.id != 0 {
            format!("{} (Read-Only)", bidi_isolate(&self.title()))
        } else {
            self.title()
        }
    }

    fn summary(&self) -> TabSummary {
        TabSummary {
            path: self.path().to_owned(),
            uid: self.uid,
            title: self.title(),
            dirty: self.dirty(),
            read_only: self.read_only,
            pages: self.sizes.len(),
            has_path: !self.path.as_os_str().is_empty(),
        }
    }

    pub fn jump(&mut self, page: usize, y: f32) {
        if page >= self.sizes.len() {
            return;
        }
        if self.jumps.len() == 32 {
            self.jumps.pop_front();
        }
        self.jumps.push_back(self.view.clone());
        self.view.jump_to(page, y);
    }
}

/// Decides whether the header should collapse inline tab pills into the dropdown switcher.
pub fn use_tab_dropdown(tab_count: usize, mode: TabDisplayMode, window_width: f32) -> bool {
    if tab_count == 0 {
        return false;
    }
    match mode {
        TabDisplayMode::Dropdown => true,
        TabDisplayMode::Auto => {
            let max_inline = if window_width >= 1360.0 { 4 } else { 3 };
            tab_count > max_inline || (window_width < 880.0 && tab_count > 1)
        }
    }
}

pub(super) fn canonical_path(path: PathBuf) -> PathBuf {
    path.canonicalize().unwrap_or(path)
}

pub(super) trait TabSlot {
    fn uid(&self) -> u64;
    fn source_id(&self) -> usize;
    fn path(&self) -> &Path;
    fn read_only(&self) -> bool;
    fn dirty(&self) -> bool;
    fn empty() -> Self;
}

impl TabSlot for Tab {
    fn uid(&self) -> u64 {
        self.uid
    }
    fn source_id(&self) -> usize {
        self.id
    }
    fn path(&self) -> &Path {
        self.saved.as_ref().map_or(&self.path, |s| &s.path)
    }
    fn read_only(&self) -> bool {
        self.read_only
    }
    fn dirty(&self) -> bool {
        self.dirty()
    }
    fn empty() -> Self {
        Self::empty()
    }
}

#[derive(Debug, Default, PartialEq, Eq)]
pub(super) struct CloseResult {
    pub closed: bool,
    pub active_changed: bool,
    pub release_sources: Vec<usize>,
}

// The active tab is stored separately, so positions after it shift left.
fn inactive_index(index: usize, active: usize) -> usize {
    index - usize::from(index > active)
}

pub(super) fn slot_count<T: TabSlot>(tab: &T, others: &[T]) -> usize {
    if tab.source_id() == 0 {
        0
    } else {
        others.len() + 1
    }
}

pub(super) fn slot_at<'a, T: TabSlot>(
    tab: &'a T,
    others: &'a [T],
    active: usize,
    index: usize,
) -> Option<&'a T> {
    let count = slot_count(tab, others);
    if index >= count {
        return None;
    }
    if index == active {
        Some(tab)
    } else {
        others.get(inactive_index(index, active))
    }
}

pub(super) fn slot_source_refs<T: TabSlot>(tab: &T, others: &[T], source_id: usize) -> usize {
    if source_id == 0 {
        return 0;
    }
    usize::from(tab.source_id() == source_id)
        + others.iter().filter(|t| t.source_id() == source_id).count()
}

pub(super) fn slot_find_editable_by_path<T: TabSlot>(
    tab: &T,
    others: &[T],
    active: usize,
    path: &Path,
) -> Option<usize> {
    if tab.source_id() != 0 && !tab.read_only() && tab.path() == path {
        return Some(active);
    }
    others
        .iter()
        .position(|t| t.source_id() != 0 && !t.read_only() && t.path() == path)
        .map(|pos| pos + usize::from(pos >= active))
}

pub(super) fn slot_dirty_count_except<T: TabSlot>(tab: &T, others: &[T], keep_uid: u64) -> usize {
    usize::from(tab.source_id() != 0 && tab.uid() != keep_uid && tab.dirty())
        + others
            .iter()
            .filter(|t| t.source_id() != 0 && t.uid() != keep_uid && t.dirty())
            .count()
}

pub(super) fn slot_move<T: TabSlot>(
    tab: &T,
    others: &mut Vec<T>,
    active: &mut usize,
    from: usize,
    to: usize,
) -> bool {
    let count = slot_count(tab, others);
    if count <= 1 || from == to || from >= count || to >= count {
        return false;
    }
    let old_active = *active;
    if from == old_active {
        // `others` already holds all non-active tabs in relative order.
        *active = to;
        return true;
    }
    let new_active = if from < old_active && to >= old_active {
        old_active - 1
    } else if from > old_active && to <= old_active {
        old_active + 1
    } else {
        old_active
    };
    let moved = others.remove(inactive_index(from, old_active));
    others.insert(inactive_index(to, new_active), moved);
    *active = new_active;
    true
}

pub(super) fn slot_insert_active<T: TabSlot>(
    tab: &mut T,
    others: &mut Vec<T>,
    active: &mut usize,
    next: T,
    insert_index: usize,
) {
    let old_active = *active;
    let previous = std::mem::replace(tab, next);
    if previous.source_id() != 0 {
        others.insert(old_active.min(others.len()), previous);
    }
    *active = insert_index.min(others.len());
}

pub(super) fn slot_switch<T: TabSlot>(
    tab: &mut T,
    others: &mut Vec<T>,
    active: &mut usize,
    target: usize,
) -> bool {
    let count = slot_count(tab, others);
    if count == 0 || target == *active || target >= count {
        return false;
    }
    let old_active = *active;
    let next = others.remove(inactive_index(target, old_active));
    let previous = std::mem::replace(tab, next);
    others.insert(inactive_index(old_active, target), previous);
    *active = target;
    true
}

fn push_unique_released<T: TabSlot>(
    release: &mut Vec<usize>,
    candidate: usize,
    tab: &T,
    others: &[T],
) {
    if candidate != 0
        && slot_source_refs(tab, others, candidate) == 0
        && !release.contains(&candidate)
    {
        release.push(candidate);
    }
}

pub(super) fn slot_close_uid<T: TabSlot>(
    tab: &mut T,
    others: &mut Vec<T>,
    active: &mut usize,
    uid: u64,
) -> CloseResult {
    if tab.source_id() == 0 {
        return CloseResult::default();
    }
    if tab.uid() == uid {
        let prev_id = tab.source_id();
        let next_active = (*active).min(others.len().saturating_sub(1));
        let next = if others.is_empty() {
            T::empty()
        } else {
            others.remove(next_active)
        };
        *tab = next;
        *active = next_active;
        let mut release_sources = Vec::new();
        push_unique_released(&mut release_sources, prev_id, tab, others);
        return CloseResult {
            closed: true,
            active_changed: true,
            release_sources,
        };
    }
    if let Some(pos) = others.iter().position(|t| t.uid() == uid) {
        let closed_visual = pos + usize::from(pos >= *active);
        let removed = others.remove(pos);
        if closed_visual < *active {
            *active -= 1;
        }
        let mut release_sources = Vec::new();
        push_unique_released(&mut release_sources, removed.source_id(), tab, others);
        return CloseResult {
            closed: true,
            active_changed: false,
            release_sources,
        };
    }
    CloseResult::default()
}

pub(super) fn slot_close_others_uid<T: TabSlot>(
    tab: &mut T,
    others: &mut Vec<T>,
    active: &mut usize,
    keep_uid: u64,
) -> CloseResult {
    if tab.source_id() == 0 || others.is_empty() {
        return CloseResult::default();
    }
    let mut candidate_ids = Vec::new();
    let active_changed = if tab.uid() == keep_uid {
        for removed in others.drain(..) {
            candidate_ids.push(removed.source_id());
        }
        *active = 0;
        false
    } else if let Some(pos) = others.iter().position(|t| t.uid() == keep_uid) {
        let kept = others.remove(pos);
        let old_active = std::mem::replace(tab, kept);
        candidate_ids.push(old_active.source_id());
        for removed in others.drain(..) {
            candidate_ids.push(removed.source_id());
        }
        *active = 0;
        true
    } else {
        return CloseResult::default();
    };
    let mut release_sources = Vec::new();
    for id in candidate_ids {
        push_unique_released(&mut release_sources, id, tab, others);
    }
    CloseResult {
        closed: true,
        active_changed,
        release_sources,
    }
}

enum ClosePromptKind {
    Single(u64),
    Others(u64),
    Window,
}

impl Editor {
    pub(super) fn tab_count(&self) -> usize {
        slot_count(&self.tab, &self.others)
    }

    pub(super) fn source_ref_count(&self, source_id: usize) -> usize {
        slot_source_refs(&self.tab, &self.others, source_id)
    }

    pub(super) fn find_editable_by_path(&self, path: &Path) -> Option<usize> {
        slot_find_editable_by_path(&self.tab, &self.others, self.state.active, path)
    }

    pub(super) fn sync_tabs(&mut self) {
        self.state.tabs = self.others.iter().map(|t| (t.title(), t.dirty())).collect();
        self.state.tab_items = self.others.iter().map(Tab::summary).collect();
        if self.tab.id != 0 {
            let active = self.state.active.min(self.others.len());
            self.state.active = active;
            self.state
                .tabs
                .insert(active, (self.tab.title(), self.tab.dirty()));
            self.state.tab_items.insert(active, self.tab.summary());
            self.state.title = self.tab.display_title();
        } else {
            self.state.active = 0;
            self.state.title = "No document".into();
        }
        self.state.read_only = self.tab.read_only;
        let count = self.state.tab_items.len();
        if count == 0 {
            self.state.tab_dropdown = false;
            self.state.tab_menu = None;
            self.state.annotation_menu = None;
        } else {
            if let Some(menu) = self.state.tab_menu
                && menu.index >= count
            {
                self.state.tab_menu = None;
            }
            if self
                .state
                .annotation_menu
                .as_ref()
                .is_some_and(|m| m.tab_uid != self.tab.uid || self.tab.read_only)
            {
                self.state.annotation_menu = None;
            }
        }
    }

    fn save_active_tab_state(&mut self) {
        if self.space_hold_active {
            self.release_space_hold();
        }
        if self.tab.id != 0 {
            self.tab.tool = self.state.tool;
            self.tab.text_only_selection =
                self.state.text_only_selection && self.state.tool == Tool::Select;
            self.tab.prev_non_hand_tool = self.prev_non_hand_tool;
            self.tab.prev_non_hand_text_only = self.prev_non_hand_text_only;
            self.tab.active_slot_id = self.state.active_slot_id.clone();
            if self.state.active_slot_id.is_none() {
                self.tab.builtin_ink = self.state.ink.clone();
            }
            self.tab.tint = self.state.tint;
        }
    }

    pub(super) fn reset_all_tabs_for_profile_change(&mut self) {
        self.save_active_tab_state();
        self.tab.active_slot_id = None;
        self.tab.tool = Tool::Hand;
        self.tab.text_only_selection = false;
        self.tab.prev_non_hand_tool = None;
        self.tab.prev_non_hand_text_only = false;
        for other in &mut self.others {
            other.active_slot_id = None;
            other.tool = Tool::Hand;
            other.text_only_selection = false;
            other.prev_non_hand_tool = None;
            other.prev_non_hand_text_only = false;
        }
        self.state.active_slot_id = None;
        self.state.tool = Tool::Hand;
        self.state.text_only_selection = false;
        self.prev_non_hand_tool = None;
        self.prev_non_hand_text_only = false;
        self.state.ink = self.tab.builtin_ink.clone();
        self.revert_and_clear_color_picker();
        self.cancel_selection_style_preview();
        self.clear_properties_inspector_state();
        self.state.panel = false;
        self.state.open_group_menu = None;
        self.selection = None;
        self.clear_object_selection();
    }

    fn on_active_tab_changed(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.cancel();
        self.color_picker_surface.drop_cached_in_app(cx);
        self.clear_object_selection();
        self.hover_pos = None;
        self.state.page_selection = None;
        self.state.file_dialog = None;
        self.renderer.clear(window);
        self.reset_panel();
        self.selection = None;
        self.links.clear();
        self.text_pages.clear();
        self.wanted.clear();
        self.toast = None;
        self.space_hold_active = false;
        if self.tab.id != 0 {
            self.state.show_shelf = false;
            self.state.tab_scroll.scroll_to_item(self.state.active);
        } else {
            self.state.show_shelf = true;
        }
        self.state.read_only = self.tab.read_only;
        self.state.title = self.tab.display_title();
        self.state.pages = self.tab.sizes.len();
        self.state.page = self.tab.view.current();
        self.state.sidebar_scroll = self.tab.scroll.clone();
        self.state.panel = false;
        self.state.panel_scroll = ScrollHandle::new();
        self.state.view_menu = false;
        self.state.fullscreen_menu = false;
        self.state.tab_dropdown = false;
        self.state.tab_menu = None;
        self.state.annotation_menu = None;
        self.state.profiles_menu_open = false;
        self.state.open_group_menu = None;
        self.state.thumbnails.clear();
        if self.tab.read_only {
            self.state.active_slot_id = None;
            self.state.tool = self.tab.tool.sanitize_for_read_only(true);
            self.state.text_only_selection =
                self.tab.text_only_selection && self.state.tool == Tool::Select;
            self.state.ink = self.tab.builtin_ink.clone();
        } else if let Some(slot_id) = self.tab.active_slot_id.clone()
            && let Some(slot) = self.state.toolbar_profiles.active().slot(&slot_id).cloned()
            && let Some(tool) = slot.supported_tool()
        {
            self.state.active_slot_id = Some(slot_id);
            self.state.tool = tool;
            self.state.text_only_selection = false;
            self.state.ink = slot.preset.apply_to_ink(&self.tab.builtin_ink);
        } else {
            self.state.active_slot_id = None;
            self.state.tool = self.tab.tool.sanitize_for_read_only(false);
            self.state.text_only_selection =
                self.tab.text_only_selection && self.state.tool == Tool::Select;
            self.state.ink = self.tab.builtin_ink.clone();
        }
        self.prev_non_hand_tool = self.tab.prev_non_hand_tool;
        self.prev_non_hand_text_only = self.tab.prev_non_hand_text_only;
        self.state.tint = self.tab.tint;
        self.focus.focus(window, cx);
        cx.notify();
    }

    pub(super) fn insert_tab(
        &mut self,
        next: Tab,
        insert_index: usize,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.save_active_tab_state();
        slot_insert_active(
            &mut self.tab,
            &mut self.others,
            &mut self.state.active,
            next,
            insert_index,
        );
        self.on_active_tab_changed(window, cx);
    }

    pub(super) fn switch_to(&mut self, index: usize, window: &mut Window, cx: &mut Context<Self>) {
        if index == self.state.active || index >= self.tab_count() {
            return;
        }
        self.save_active_tab_state();
        if slot_switch(
            &mut self.tab,
            &mut self.others,
            &mut self.state.active,
            index,
        ) {
            self.on_active_tab_changed(window, cx);
        }
    }

    pub(super) fn move_tab(&mut self, from: usize, to: usize, cx: &mut Context<Self>) {
        if slot_move(
            &self.tab,
            &mut self.others,
            &mut self.state.active,
            from,
            to,
        ) {
            self.state.tab_menu = None;
            self.state.annotation_menu = None;
            if self.tab.id != 0 {
                self.state.tab_scroll.scroll_to_item(self.state.active);
            }
            cx.notify();
        }
    }

    pub(super) fn duplicate_read_only(
        &mut self,
        index: usize,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.save_active_tab_state();
        let Some(source) = slot_at(&self.tab, &self.others, self.state.active, index) else {
            return;
        };
        if source.id == 0 {
            return;
        }
        let mut history = History::default();
        history.edits = source.history.edits.clone();
        let readonly_text = if source.read_only {
            source.readonly_text.clone()
        } else {
            source
                .history
                .edits
                .iter()
                .filter_map(|edit| match edit {
                    Edit::Text { id, .. } => source
                        .boxes
                        .get(id)
                        .map(|entity| (*id, entity.read(cx).value().to_owned())),
                    Edit::Ink(_) | Edit::Shape(_) => None,
                })
                .collect()
        };
        let mut copy = Tab {
            uid: 0,
            id: source.id,
            path: source.path.clone(),
            modified: source.modified,
            saved: None,
            bookmarks: source.bookmarks.clone(),
            view: source.view.clone(),
            sizes: source.sizes.clone(),
            history,
            boxes: HashMap::new(),
            readonly_text,
            outline: source.outline.clone(),
            jumps: VecDeque::new(),
            read_only: true,
            tool: source.tool.sanitize_for_read_only(true),
            text_only_selection: source.text_only_selection
                && source.tool.sanitize_for_read_only(true) == Tool::Select,
            prev_non_hand_tool: None,
            prev_non_hand_text_only: false,
            active_slot_id: None,
            builtin_ink: source.builtin_ink.clone(),
            tint: source.tint,
            scroll: UniformListScrollHandle::new(),
        };
        copy.uid = self.alloc_tab_uid();
        self.insert_tab(copy, index + 1, window, cx);
    }

    pub(super) fn reveal_tab(&mut self, index: usize, cx: &mut Context<Self>) {
        let Some(target) = slot_at(&self.tab, &self.others, self.state.active, index) else {
            return;
        };
        if target.path().as_os_str().is_empty() {
            self.show_toast("This tab has no file on disk.", ToastKind::Error);
            cx.notify();
            return;
        }
        if !target.path().exists() {
            self.show_toast(
                format!(
                    "Could not reveal file on disk: {}",
                    bidi_isolate(&target.path().display().to_string())
                ),
                ToastKind::Error,
            );
            cx.notify();
            return;
        }
        cx.reveal_path(target.path());
    }

    fn apply_close_result(
        &mut self,
        result: CloseResult,
        close_dropdown: bool,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if !result.closed {
            return;
        }
        for source_id in result.release_sources {
            self.renderer.close(source_id);
        }
        self.state.tab_menu = None;
        self.state.annotation_menu = None;
        if close_dropdown
            || self.tab_count() == 0
            || !use_tab_dropdown(
                self.tab_count(),
                self.state.tab_display,
                self.state.window_width,
            )
        {
            self.state.tab_dropdown = false;
        }
        if result.active_changed {
            self.on_active_tab_changed(window, cx);
        } else {
            if self.tab.id != 0 {
                self.state.tab_scroll.scroll_to_item(self.state.active);
            }
            cx.notify();
        }
    }

    pub(super) fn execute_close_uid(
        &mut self,
        uid: u64,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let result = slot_close_uid(&mut self.tab, &mut self.others, &mut self.state.active, uid);
        self.apply_close_result(result, false, window, cx);
    }

    pub(super) fn execute_close_others_uid(
        &mut self,
        keep_uid: u64,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let result = slot_close_others_uid(
            &mut self.tab,
            &mut self.others,
            &mut self.state.active,
            keep_uid,
        );
        self.apply_close_result(result, true, window, cx);
    }

    fn prompt_close(
        &mut self,
        kind: ClosePromptKind,
        message: String,
        _window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let confirm_kind = match kind {
            ClosePromptKind::Single(uid) => ConfirmKind::CloseTab(uid),
            ClosePromptKind::Others(keep_uid) => ConfirmKind::CloseOtherTabs(keep_uid),
            ClosePromptKind::Window => ConfirmKind::CloseWindow,
        };
        self.open_confirm_dialog(ConfirmDialogState {
            title: message,
            detail: "Edits stay in memory only and cannot be recovered after closing.".to_owned(),
            confirm_label: "Discard",
            danger: true,
            kind: confirm_kind,
        });
        cx.notify();
    }

    pub(super) fn request_close_tab_at(
        &mut self,
        index: usize,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.confirm_dialog.is_some() {
            return;
        }
        let Some(target) = slot_at(&self.tab, &self.others, self.state.active, index) else {
            return;
        };
        let uid = target.uid;
        if !target.dirty() {
            self.execute_close_uid(uid, window, cx);
            return;
        }
        let title = bidi_isolate(&target.title());
        self.prompt_close(
            ClosePromptKind::Single(uid),
            format!("Discard edits in {title}?"),
            window,
            cx,
        );
    }

    pub(super) fn request_close_other_tabs(
        &mut self,
        keep_index: usize,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.confirm_dialog.is_some() || self.tab_count() <= 1 {
            return;
        }
        let Some(kept) = slot_at(&self.tab, &self.others, self.state.active, keep_index) else {
            return;
        };
        let keep_uid = kept.uid;
        let dirty_others = slot_dirty_count_except(&self.tab, &self.others, keep_uid);
        if dirty_others == 0 {
            self.execute_close_others_uid(keep_uid, window, cx);
            return;
        }
        let message = if dirty_others == 1 {
            "Discard edits in 1 other tab?".to_owned()
        } else {
            format!("Discard edits in {dirty_others} other tabs?")
        };
        self.prompt_close(ClosePromptKind::Others(keep_uid), message, window, cx);
    }

    pub(super) fn confirm_close_window(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.prompt_close(
            ClosePromptKind::Window,
            "Discard edits in all tabs?".to_owned(),
            window,
            cx,
        );
    }

    pub(super) fn open_next(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        if self.confirm_dialog.is_some() || self.renderer.loading || self.password.is_some() {
            return;
        }
        while let Some(path) = self.queue.pop_front() {
            let path = canonical_path(path);
            if let Some(existing) = self.find_editable_by_path(&path) {
                self.state.show_shelf = false;
                self.switch_to(existing, w, cx);
                continue;
            }
            self.renderer.open(path, String::new());
            cx.notify();
            break;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{
        CloseResult, TabSlot, canonical_path, inactive_index, slot_close_others_uid,
        slot_close_uid, slot_count, slot_dirty_count_except, slot_find_editable_by_path,
        slot_insert_active, slot_move, slot_source_refs, slot_switch, use_tab_dropdown,
    };
    use crate::app::{
        TabDisplayMode,
        renderer::{Output, Renderer, Reply, Request},
    };
    use crate::pdf::tint::Tint;
    use crate::viewer::{Tile, ViewMode, Viewer};
    use std::path::{Path, PathBuf};

    #[derive(Clone, Debug, PartialEq, Eq)]
    struct MockTab {
        uid: u64,
        source_id: usize,
        path: PathBuf,
        read_only: bool,
        dirty: bool,
        page: usize,
    }

    impl MockTab {
        fn new(uid: u64, source_id: usize, path: &str, read_only: bool, dirty: bool) -> Self {
            Self {
                uid,
                source_id,
                path: PathBuf::from(path),
                read_only,
                dirty,
                page: 0,
            }
        }
    }

    impl TabSlot for MockTab {
        fn uid(&self) -> u64 {
            self.uid
        }
        fn source_id(&self) -> usize {
            self.source_id
        }
        fn path(&self) -> &Path {
            &self.path
        }
        fn read_only(&self) -> bool {
            self.read_only
        }
        fn dirty(&self) -> bool {
            !self.read_only && self.dirty
        }
        fn empty() -> Self {
            Self {
                uid: 0,
                source_id: 0,
                path: PathBuf::new(),
                read_only: false,
                dirty: false,
                page: 0,
            }
        }
    }

    fn ordered_uids(tab: &MockTab, others: &[MockTab], active: usize) -> Vec<u64> {
        if tab.source_id == 0 {
            return vec![];
        }
        let mut out: Vec<u64> = others.iter().map(|t| t.uid).collect();
        out.insert(active, tab.uid);
        out
    }

    #[test]
    fn cycling_tabs_in_both_directions_preserves_order() {
        for count in 2..=8 {
            for active in 0..count {
                for target in 0..count {
                    if target == active {
                        continue;
                    }
                    let original: Vec<_> = (0..count).collect();
                    let mut inactive = original.clone();
                    let old = inactive.remove(active);
                    let next = inactive.remove(inactive_index(target, active));
                    assert_eq!(next, target);
                    inactive.insert(inactive_index(active, target), old);
                    inactive.insert(target, next);
                    assert_eq!(inactive, original);
                }
            }
        }
    }

    #[test]
    fn drag_reorder_matches_flat_move_and_preserves_active_tab() {
        for count in 1..=7 {
            for init_active in 0..count {
                for from in 0..count {
                    for to in 0..count {
                        let mut flat: Vec<MockTab> = (0..count)
                            .map(|i| {
                                MockTab::new(
                                    (i + 1) as u64,
                                    i + 1,
                                    &format!("/tmp/doc-{i}.pdf"),
                                    false,
                                    false,
                                )
                            })
                            .collect();
                        let active_uid = flat[init_active].uid;

                        let mut others = flat.clone();
                        let mut tab = others.remove(init_active);
                        let mut active = init_active;

                        let moved = slot_move(&tab, &mut others, &mut active, from, to);
                        assert_eq!(moved, count > 1 && from != to);

                        let item = flat.remove(from);
                        flat.insert(to, item);
                        let expected_uids: Vec<u64> = flat.iter().map(|t| t.uid).collect();
                        let expected_active =
                            expected_uids.iter().position(|&u| u == active_uid).unwrap();

                        assert_eq!(ordered_uids(&tab, &others, active), expected_uids);
                        assert_eq!(active, expected_active);
                        assert_eq!(tab.uid, active_uid);

                        // Switching after reorder lands on the exact target tab.
                        if count > 1 {
                            let target = (active + 1) % count;
                            let target_uid = expected_uids[target];
                            assert!(slot_switch(&mut tab, &mut others, &mut active, target));
                            assert_eq!(tab.uid, target_uid);
                            assert_eq!(active, target);
                            assert_eq!(ordered_uids(&tab, &others, active), expected_uids);
                        }
                    }
                }
            }
        }
    }

    #[test]
    fn insert_after_inactive_tab_preserves_existing_order() {
        let mut tab = MockTab::new(3, 3, "/tmp/c.pdf", false, false);
        let mut others = vec![
            MockTab::new(1, 1, "/tmp/a.pdf", false, false),
            MockTab::new(2, 2, "/tmp/b.pdf", false, false),
        ];
        let mut active = 2; // [1, 2, 3*]

        // Duplicate inactive tab 1 -> insert at index 1 => [1, 4*, 2, 3]
        let ro_copy = MockTab::new(4, 1, "/tmp/a.pdf", true, false);
        slot_insert_active(&mut tab, &mut others, &mut active, ro_copy, 1);

        assert_eq!(active, 1);
        assert_eq!(tab.uid, 4);
        assert_eq!(ordered_uids(&tab, &others, active), vec![1, 4, 2, 3]);
    }

    #[test]
    fn read_only_copies_share_source_id_and_release_only_on_last_reference() {
        let mut tab = MockTab::new(1, 10, "/tmp/book.pdf", false, true);
        let mut others = vec![];
        let mut active = 0;

        // Open two read-only copies sharing source_id = 10, with independent page positions.
        let mut ro1 = MockTab::new(2, 10, "/tmp/book.pdf", true, true);
        ro1.page = 5;
        slot_insert_active(&mut tab, &mut others, &mut active, ro1, 1);
        let mut ro2 = MockTab::new(3, 10, "/tmp/book.pdf", true, false);
        ro2.page = 12;
        slot_insert_active(&mut tab, &mut others, &mut active, ro2, 2);

        // Read-only copies never report dirty even if constructed with dirty=true.
        assert!(!tab.dirty());
        assert_eq!(slot_source_refs(&tab, &others, 10), 3);
        assert_eq!(ordered_uids(&tab, &others, active), vec![1, 2, 3]);

        // Closing the original editable tab must NOT release source_id 10 while copies exist.
        let r1 = slot_close_uid(&mut tab, &mut others, &mut active, 1);
        assert!(r1.closed && !r1.active_changed);
        assert!(r1.release_sources.is_empty());
        assert_eq!(active, 1);
        assert_eq!(tab.uid, 3);
        assert_eq!(tab.page, 12);
        assert_eq!(slot_source_refs(&tab, &others, 10), 2);

        // Closing one read-only copy still keeps source_id 10 alive.
        let r2 = slot_close_uid(&mut tab, &mut others, &mut active, 2);
        assert!(r2.closed && !r2.active_changed);
        assert!(r2.release_sources.is_empty());
        assert_eq!(active, 0);
        assert_eq!(slot_source_refs(&tab, &others, 10), 1);

        // Closing the final referencing tab releases source_id 10 exactly once.
        let r3 = slot_close_uid(&mut tab, &mut others, &mut active, 3);
        assert!(r3.closed && r3.active_changed);
        assert_eq!(r3.release_sources, vec![10]);
        assert_eq!(slot_count(&tab, &others), 0);
    }

    #[test]
    fn close_others_counts_dirty_safely_and_preserves_shared_and_kept_sources() {
        // Tabs: [A(id=1, dirty), A_ro(id=1, ro), B(id=2, dirty), B_ro(id=2, ro), C(id=3, clean)]
        let mut tab = MockTab::new(1, 1, "/tmp/a.pdf", false, true);
        let mut others = vec![
            MockTab::new(2, 1, "/tmp/a.pdf", true, false),
            MockTab::new(3, 2, "/tmp/b.pdf", false, true),
            MockTab::new(4, 2, "/tmp/b.pdf", true, false),
            MockTab::new(5, 3, "/tmp/c.pdf", false, false),
        ];
        let mut active = 0;

        // Keeping A (dirty): only B is dirty among others (1 dirty other).
        assert_eq!(slot_dirty_count_except(&tab, &others, 1), 1);
        // Keeping C (clean): both A and B are dirty among others (2 dirty others).
        assert_eq!(slot_dirty_count_except(&tab, &others, 5), 2);
        // Keeping A_ro (read-only): A and B are dirty among others (2 dirty others).
        assert_eq!(slot_dirty_count_except(&tab, &others, 2), 2);

        // Execute Close Others keeping inactive A_ro (uid=2, source_id=1).
        let res = slot_close_others_uid(&mut tab, &mut others, &mut active, 2);
        assert!(res.closed);
        assert!(res.active_changed);
        assert_eq!(active, 0);
        assert_eq!(tab.uid, 2);
        assert_eq!(tab.source_id, 1);
        assert!(others.is_empty());
        // Source 1 is still referenced by A_ro, so ONLY 2 and 3 are released, once each.
        assert_eq!(res.release_sources, vec![2, 3]);
    }

    #[test]
    fn canonical_dedup_finds_editable_tab_even_when_read_only_copy_exists() {
        // Order: [doc.pdf (RO), doc.pdf (editable), other.pdf*]
        let mut tab = MockTab::new(3, 2, "/tmp/other.pdf", false, false);
        let mut others = vec![
            MockTab::new(1, 1, "/tmp/doc.pdf", true, false),
            MockTab::new(2, 1, "/tmp/doc.pdf", false, false),
        ];
        let mut active = 2;

        // Even though RO copy sits at index 0, dedup finds editable tab at index 1.
        assert_eq!(
            slot_find_editable_by_path(&tab, &others, active, Path::new("/tmp/doc.pdf")),
            Some(1)
        );

        // Even when RO copy is the active tab, dedup still resolves to the editable tab.
        assert!(slot_switch(&mut tab, &mut others, &mut active, 0));
        assert!(tab.read_only);
        assert_eq!(
            slot_find_editable_by_path(&tab, &others, active, Path::new("/tmp/doc.pdf")),
            Some(1)
        );

        // Once the editable tab closes, only the RO copy remains so ordinary open can open editable.
        let closed = slot_close_uid(&mut tab, &mut others, &mut active, 2);
        assert!(closed.closed && closed.release_sources.is_empty());
        assert_eq!(
            slot_find_editable_by_path(&tab, &others, active, Path::new("/tmp/doc.pdf")),
            None
        );
    }

    #[test]
    fn dropdown_threshold_handles_auto_and_always_dropdown_modes() {
        assert!(!use_tab_dropdown(0, TabDisplayMode::Auto, 1366.0));
        assert!(!use_tab_dropdown(0, TabDisplayMode::Dropdown, 1366.0));
        assert!(use_tab_dropdown(1, TabDisplayMode::Dropdown, 1366.0));

        // Wide window (>= 1360px): up to 4 inline tabs, crowded at 5+.
        assert!(!use_tab_dropdown(4, TabDisplayMode::Auto, 1366.0));
        assert!(use_tab_dropdown(5, TabDisplayMode::Auto, 1366.0));

        // Medium window (880..1360px): up to 3 inline tabs, crowded at 4+.
        assert!(!use_tab_dropdown(3, TabDisplayMode::Auto, 1024.0));
        assert!(use_tab_dropdown(4, TabDisplayMode::Auto, 1024.0));

        // Narrow window (< 880px): 1 inline tab, crowded at 2+.
        assert!(!use_tab_dropdown(1, TabDisplayMode::Auto, 800.0));
        assert!(use_tab_dropdown(2, TabDisplayMode::Auto, 800.0));
    }

    #[test]
    fn worker_source_stays_usable_across_shared_read_only_lifecycle() {
        let (mut worker, replies) = Renderer::start();
        let fixture = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("reference/ink.pdf");
        worker.open(fixture.clone(), String::new());
        let opened_id = match replies.recv_blocking().unwrap() {
            Reply::Opened(id, _, Ok(_)) => id,
            _ => panic!("expected ink.pdf to open"),
        };
        worker.loading = false;

        let mut tab = MockTab::new(1, opened_id, &fixture.to_string_lossy(), false, false);
        let mut others = vec![];
        let mut active = 0;
        let ro = MockTab::new(2, opened_id, &fixture.to_string_lossy(), true, false);
        slot_insert_active(&mut tab, &mut others, &mut active, ro, 1);

        // Close original editable tab; worker must NOT be closed because RO copy still references it.
        let r1 = slot_close_uid(&mut tab, &mut others, &mut active, 1);
        assert!(r1.release_sources.is_empty());

        let tile = Tile {
            page: 0,
            scale: 1024,
            x: 0,
            y: 0,
            w: 16,
            h: 16,
        };
        worker.request(tab.source_id, Request::Raster(tile, Tint::Normal));
        assert!(matches!(
            replies.recv_blocking().unwrap(),
            Reply::Done(id, Output::Image(_, t, Tint::Normal, Ok(_))) if id == opened_id && t == tile
        ));
        worker.pending = false;

        // Close last referencing tab -> releases worker source cleanly.
        let r2 = slot_close_uid(&mut tab, &mut others, &mut active, 2);
        assert_eq!(r2.release_sources, vec![opened_id]);
        for id in r2.release_sources {
            worker.close(id);
        }
    }

    #[test]
    fn canonical_path_dedup_matches_relative_dotdot_path_with_read_only_copy_present() {
        let base = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("reference/ink.pdf");
        let aliased = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("reference")
            .join("..")
            .join("reference")
            .join("ink.pdf");
        let canon_base = canonical_path(base);
        let canon_aliased = canonical_path(aliased);
        assert_eq!(canon_base, canon_aliased);

        // Active tab is a read-only copy; inactive tab at index 0 is editable.
        let tab = MockTab::new(2, 1, &canon_base.to_string_lossy(), true, false);
        let others = vec![MockTab::new(
            1,
            1,
            &canon_base.to_string_lossy(),
            false,
            true,
        )];
        let active = 1;

        assert_eq!(
            slot_find_editable_by_path(&tab, &others, active, &canon_aliased),
            Some(0)
        );
    }

    #[test]
    fn read_only_copy_has_independent_viewer_position_zoom_and_mode() {
        let sizes = vec![(612.0, 792.0); 6];
        let mut original = Viewer::new(sizes, 1000.0, 800.0);
        original.jump(1);
        original.zoom_at(1.4, 500.0, 400.0);

        let mut ro_copy = original.clone();
        ro_copy.set_mode(ViewMode::TwoPage);
        ro_copy.jump(4);
        ro_copy.zoom_at(2.2, 500.0, 400.0);

        assert_eq!(original.mode(), ViewMode::Continuous);
        assert_eq!(original.current(), 1);
        assert!((original.zoom - 1.4).abs() < 1e-4);

        assert_eq!(ro_copy.mode(), ViewMode::TwoPage);
        assert_eq!(ro_copy.current(), 4);
        assert!((ro_copy.zoom - 2.2).abs() < 1e-4);
    }

    #[test]
    fn closing_inactive_tabs_left_and_right_preserves_active_tab_and_adjusts_index() {
        // [1, 2, 3*, 4] -> active = 2 (uid=3)
        let mut tab = MockTab::new(3, 3, "/tmp/3.pdf", false, true);
        let mut others = vec![
            MockTab::new(1, 1, "/tmp/1.pdf", false, false),
            MockTab::new(2, 2, "/tmp/2.pdf", false, false),
            MockTab::new(4, 4, "/tmp/4.pdf", false, false),
        ];
        let mut active = 2;

        // Close inactive tab to the left of active (uid=1): active shifts 2 -> 1, active unchanged.
        let r_left = slot_close_uid(&mut tab, &mut others, &mut active, 1);
        assert_eq!(
            r_left,
            CloseResult {
                closed: true,
                active_changed: false,
                release_sources: vec![1],
            }
        );
        assert_eq!(active, 1);
        assert_eq!(tab.uid, 3);
        assert!(tab.dirty());
        assert_eq!(ordered_uids(&tab, &others, active), vec![2, 3, 4]);

        // Close inactive tab to the right of active (uid=4): active stays 1.
        let r_right = slot_close_uid(&mut tab, &mut others, &mut active, 4);
        assert_eq!(
            r_right,
            CloseResult {
                closed: true,
                active_changed: false,
                release_sources: vec![4],
            }
        );
        assert_eq!(active, 1);
        assert_eq!(tab.uid, 3);
        assert_eq!(ordered_uids(&tab, &others, active), vec![2, 3]);

        // Close active tab at the end (uid=3): active clamps to 0 (uid=2).
        let r_active = slot_close_uid(&mut tab, &mut others, &mut active, 3);
        assert_eq!(
            r_active,
            CloseResult {
                closed: true,
                active_changed: true,
                release_sources: vec![3],
            }
        );
        assert_eq!(active, 0);
        assert_eq!(tab.uid, 2);
        assert_eq!(ordered_uids(&tab, &others, active), vec![2]);
    }
}
