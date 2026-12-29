//! Phase 5.1 canvas selection helpers kept separate from `objects.rs` and `clipboard.rs`:
//! - Select all annotations on a page (`Ctrl+A` in Select/Lasso and empty-canvas context menu)
//! - Sidebar Annotations item click -> revision-guarded navigate + select (including locked items for unlock)

use super::objects::{ObjectSelection, SelectGesture};
use super::*;
use crate::document::edit_bounds;

/// Counts annotations on `page` that can participate in bulk selection.
pub(super) fn count_selectable_annotations_on_page(edits: &[Edit], page: usize) -> usize {
    edits
        .iter()
        .filter(|e| e.page() == page && edit_bounds(e).is_some())
        .count()
}

/// Pure eligibility guard for `Ctrl+A` selecting all annotations on the
/// current page while preserving text-input, TextSelect, Text tool, thumbnail
/// multi-page selection, read-only, and active-gesture priorities.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct SelectAllShortcutContext {
    pub tool: Tool,
    pub text_only_selection: bool,
    pub read_only: bool,
    pub editor_focused: bool,
    pub has_overlay: bool,
    pub show_shelf: bool,
    pub loading: bool,
    pub page_count: usize,
    pub thumbnail_page_selection_active: bool,
    pub profile_form_open: bool,
    pub dragging_slider: bool,
    pub busy_gesture: bool,
}

#[inline]
pub(super) const fn can_select_all_via_shortcut(ctx: SelectAllShortcutContext) -> bool {
    !ctx.read_only
        && ctx.editor_focused
        && !ctx.has_overlay
        && !ctx.show_shelf
        && !ctx.loading
        && ctx.page_count > 0
        && !ctx.thumbnail_page_selection_active
        && !ctx.profile_form_open
        && !ctx.dragging_slider
        && !ctx.busy_gesture
        && ctx.tool.is_selection_tool()
        && !ctx.text_only_selection
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum SelectAllPageOutcome {
    Rejected,
    Empty,
    Selected { count: usize },
}

/// Pure state transition for selecting all annotations on `page`.
///
/// Strictly enforces read-only, bounds, optional revision match, active gesture,
/// and page guards. As in main, locks prevent editing, not selection.
#[allow(clippy::too_many_arguments)]
pub(super) fn select_all_on_page_state(
    object: &mut Option<ObjectSelection>,
    select_gesture: &mut Option<SelectGesture>,
    edits: &[Edit],
    revision: u64,
    expected_revision: Option<u64>,
    read_only: bool,
    page: usize,
    page_count: usize,
    is_erasing: bool,
) -> SelectAllPageOutcome {
    if read_only || is_erasing || page >= page_count {
        return SelectAllPageOutcome::Rejected;
    }
    if expected_revision.is_some_and(|exp| exp != revision) {
        return SelectAllPageOutcome::Rejected;
    }
    if select_gesture.is_some() {
        return SelectAllPageOutcome::Rejected;
    }
    if object.as_ref().is_some_and(ObjectSelection::is_dragging) {
        return SelectAllPageOutcome::Rejected;
    }

    let Some(sel) = ObjectSelection::from_any_indices(edits, revision, page, 0..edits.len()) else {
        return SelectAllPageOutcome::Empty;
    };
    let count = sel.len();
    *select_gesture = None;
    *object = Some(sel);
    SelectAllPageOutcome::Selected { count }
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) enum SidebarSelectOutcome {
    Ignored,
    NavigateOnly {
        page: usize,
        target_y: f32,
    },
    NavigateAndSelect {
        page: usize,
        target_y: f32,
        locked: bool,
    },
}

/// Pure state transition for clicking an entry in the Sidebar Annotations list
/// (matching `main:src/ui/components/side-panels.ts:1157-1169` plus revision and
/// read-only guards):
/// - Rejects stale `expected_revision`, out-of-bounds `index`, page mismatch,
///   and invalid `page >= page_count`.
/// - On read-only tabs, allows navigating to the annotation without creating an
///   editable `ObjectSelection`.
/// - On writable tabs, navigates AND selects the annotation (including locked
///   annotations via `ObjectSelection::from_any_indices` so the user can unlock
///   them via the floating bar while keeping them non-editable and non-draggable).
#[allow(clippy::too_many_arguments)]
pub(super) fn select_sidebar_annotation_state(
    object: &mut Option<ObjectSelection>,
    select_gesture: &mut Option<SelectGesture>,
    edits: &[Edit],
    revision: u64,
    read_only: bool,
    index: usize,
    expected_page: usize,
    expected_revision: u64,
    page_count: usize,
) -> SidebarSelectOutcome {
    if revision != expected_revision || expected_page >= page_count {
        return SidebarSelectOutcome::Ignored;
    }
    let Some(edit) = edits.get(index) else {
        return SidebarSelectOutcome::Ignored;
    };
    if edit.page() != expected_page {
        return SidebarSelectOutcome::Ignored;
    }
    let target_y = edit_bounds(edit)
        .map(|b| (b.y - 48.0).max(0.0))
        .filter(|y| y.is_finite())
        .unwrap_or(0.0);

    if read_only {
        *select_gesture = None;
        *object = None;
        return SidebarSelectOutcome::NavigateOnly {
            page: expected_page,
            target_y,
        };
    }

    *select_gesture = None;
    *object = ObjectSelection::from_any_indices(edits, revision, expected_page, [index]);
    if object.is_some() {
        SidebarSelectOutcome::NavigateAndSelect {
            page: expected_page,
            target_y,
            locked: edit.is_locked(),
        }
    } else {
        SidebarSelectOutcome::NavigateOnly {
            page: expected_page,
            target_y,
        }
    }
}

impl Editor {
    fn ensure_canvas_select_tool(&mut self) {
        if !self.state.tool.is_selection_tool() || self.state.text_only_selection {
            if self.state.active_slot_id.take().is_some() {
                self.state.ink = self.tab.builtin_ink.clone();
            }
            self.prev_non_hand_tool = Some(Tool::Select);
            self.prev_non_hand_text_only = false;
            self.space_hold_active = false;
            self.state.tool = Tool::Select;
            self.state.text_only_selection = false;
        }
    }

    /// Handles `Ctrl+A` on canvas when Select (non-text-only) or Lasso is active.
    pub(super) fn select_all_annotations_on_current_page(
        &mut self,
        cx: &mut Context<Self>,
    ) -> bool {
        let ctx = SelectAllShortcutContext {
            tool: self.state.tool,
            text_only_selection: self.state.text_only_selection,
            read_only: self.tab.read_only,
            // Caller (`resolve_key_shortcut_with_bindings`) already requires `editor_focused`.
            editor_focused: true,
            has_overlay: self.has_menu_or_modal_overlay(),
            show_shelf: self.state.show_shelf,
            loading: self.renderer.loading,
            page_count: self.tab.sizes.len(),
            thumbnail_page_selection_active: self.state.page_selection.is_some()
                && self.state.sidebar
                && self.state.sidebar_tab == SidebarTab::Thumbnails,
            profile_form_open: self.state.profile_form_mode.is_some(),
            dragging_slider: self.dragging_slider.is_some(),
            busy_gesture: self.tab.history.is_erasing()
                || self.moving_object()
                || self.has_active_select_gesture()
                || self.ink.is_active()
                || self.shape_drag.is_some()
                || self.freeform_draw.is_some()
                || self.selection.as_ref().is_some_and(|s| s.dragging),
        };
        if !can_select_all_via_shortcut(ctx) {
            return false;
        }
        let page = self.tab.view.current();
        self.apply_select_all_on_page(page, None, false, cx)
    }

    /// Handles the empty-canvas context menu's "Select all on page" action.
    pub(super) fn select_all_annotations_on_page_from_menu(
        &mut self,
        tab_uid: u64,
        page: usize,
        expected_revision: u64,
        cx: &mut Context<Self>,
    ) -> bool {
        if self.tab.uid != tab_uid
            || self.tab.read_only
            || self.state.show_shelf
            || self.renderer.loading
            || self.tab.sizes.is_empty()
            || self.has_menu_or_modal_overlay()
        {
            return false;
        }
        self.apply_select_all_on_page(page, Some(expected_revision), true, cx)
    }

    fn apply_select_all_on_page(
        &mut self,
        page: usize,
        expected_revision: Option<u64>,
        allow_tool_switch: bool,
        cx: &mut Context<Self>,
    ) -> bool {
        let outcome = select_all_on_page_state(
            &mut self.object,
            &mut self.select_gesture,
            &self.tab.history.edits,
            self.tab.history.revision,
            expected_revision,
            self.tab.read_only,
            page,
            self.tab.sizes.len(),
            self.tab.history.is_erasing(),
        );
        match outcome {
            SelectAllPageOutcome::Selected { .. } => {
                if allow_tool_switch {
                    self.ensure_canvas_select_tool();
                }
                self.selection = None;
                self.state.page_selection = None;
                cx.notify();
                true
            }
            SelectAllPageOutcome::Empty | SelectAllPageOutcome::Rejected => false,
        }
    }

    /// Handles clicking an annotation item in the Sidebar Annotations panel:
    /// navigates to the annotation's page (recording jump history) and selects
    /// it on writable tabs (including locked annotations so the floating bar
    /// exposes `Unlock`), strictly guarded by `expected_revision`.
    pub(super) fn select_annotation_from_sidebar(
        &mut self,
        index: usize,
        page: usize,
        expected_revision: u64,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> bool {
        if self.state.show_shelf
            || self.renderer.loading
            || self.tab.sizes.is_empty()
            || self.has_modal_overlay()
            || self.tab.history.is_erasing()
            || self.ink.is_active()
            || self.shape_drag.is_some()
            || self.freeform_draw.is_some()
        {
            return false;
        }
        let outcome = select_sidebar_annotation_state(
            &mut self.object,
            &mut self.select_gesture,
            &self.tab.history.edits,
            self.tab.history.revision,
            self.tab.read_only,
            index,
            page,
            expected_revision,
            self.tab.sizes.len(),
        );
        match outcome {
            SidebarSelectOutcome::Ignored => false,
            SidebarSelectOutcome::NavigateOnly { page, target_y } => {
                self.navigate_to_annotation_if_needed(page, index, target_y, window);
                self.selection = None;
                cx.notify();
                true
            }
            SidebarSelectOutcome::NavigateAndSelect { page, target_y, .. } => {
                self.ensure_canvas_select_tool();
                self.state.page_selection = None;
                self.selection = None;
                self.navigate_to_annotation_if_needed(page, index, target_y, window);
                cx.notify();
                true
            }
        }
    }

    fn navigate_to_annotation_if_needed(
        &mut self,
        page: usize,
        index: usize,
        target_y: f32,
        window: &Window,
    ) {
        if self.tab.view.current() != page {
            self.tab.jump(page, target_y);
            return;
        }
        let (_, vp_h) = self.dimensions(window);
        let (_, py_vp, _, ph_vp) = self.tab.view.rect(page);
        let zoom = self.tab.view.zoom;
        let already_visible = ph_vp > 0.0
            && zoom.is_finite()
            && zoom > 0.0
            && self
                .tab
                .history
                .edits
                .get(index)
                .and_then(edit_bounds)
                .is_some_and(|b| {
                    let top = py_vp + b.y * zoom;
                    let bottom = py_vp + (b.y + b.height) * zoom;
                    top >= 12.0 && bottom <= (vp_h - 60.0).max(24.0)
                });
        if !already_visible {
            self.tab.jump(page, target_y);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{
        SelectAllPageOutcome, SelectAllShortcutContext, SidebarSelectOutcome,
        can_select_all_via_shortcut, count_selectable_annotations_on_page,
        select_all_on_page_state, select_sidebar_annotation_state,
    };
    use crate::app::objects::SelectGesture;
    use crate::app::{KeyCommand, Tool, resolve_key_shortcut};
    use crate::document::Edit;
    use crate::ink::{FittedShape, PageRect, ShapeStroke, Vec2};
    use gpui::Modifiers;

    fn make_rect(page: usize, x: f32, y: f32, locked: bool) -> Edit {
        Edit::Shape(ShapeStroke {
            page,
            shape: FittedShape::Rectangle {
                box_rect: PageRect {
                    x,
                    y,
                    width: 80.0,
                    height: 50.0,
                },
            },
            color: 0xef4444,
            width: 2.0,
            opacity: 1.0,
            style: Default::default(),
            locked,
            rotation: 0.0,
        })
    }

    fn make_text(id: u64, page: usize, x: f32, y: f32, locked: bool) -> Edit {
        Edit::Text {
            card: None,
            id,
            page,
            x,
            y,
            locked,
            rotation: 0.0,
        }
    }

    fn base_shortcut_ctx() -> SelectAllShortcutContext {
        SelectAllShortcutContext {
            tool: Tool::Select,
            text_only_selection: false,
            read_only: false,
            editor_focused: true,
            has_overlay: false,
            show_shelf: false,
            loading: false,
            page_count: 3,
            thumbnail_page_selection_active: false,
            profile_form_open: false,
            dragging_slider: false,
            busy_gesture: false,
        }
    }

    #[test]
    fn select_all_shortcut_guard_allows_select_and_lasso_and_preserves_text_input_thumbnail_and_readonly_priority()
     {
        let mut ctx = base_shortcut_ctx();
        assert!(can_select_all_via_shortcut(ctx));

        ctx.tool = Tool::Lasso;
        assert!(can_select_all_via_shortcut(ctx));

        // TextSelect (`Select` + `text_only_selection`) and `Text` / non-selection tools must not steal Ctrl+A.
        ctx.tool = Tool::Select;
        ctx.text_only_selection = true;
        assert!(!can_select_all_via_shortcut(ctx));
        ctx.text_only_selection = false;

        for tool in [
            Tool::Hand,
            Tool::Pen,
            Tool::Highlighter,
            Tool::Eraser,
            Tool::Text,
            Tool::Rectangle,
            Tool::Ellipse,
            Tool::Line,
            Tool::Arrow,
            Tool::Polygon,
            Tool::FreeformShape,
        ] {
            ctx.tool = tool;
            assert!(
                !can_select_all_via_shortcut(ctx),
                "{tool:?} must not trigger canvas SelectAll"
            );
        }

        // Focused text/input field (`editor_focused == false`) preserves TextBox Ctrl+A.
        let mut unfocused = base_shortcut_ctx();
        unfocused.editor_focused = false;
        assert!(!can_select_all_via_shortcut(unfocused));

        // Thumbnail multi-page selection preserves Thumbnail Ctrl+A (`Action::AllPages`).
        let mut thumbs = base_shortcut_ctx();
        thumbs.thumbnail_page_selection_active = true;
        assert!(!can_select_all_via_shortcut(thumbs));

        // Read-only, overlay, shelf, loading, empty doc, and active gesture are rejected.
        let mut ro = base_shortcut_ctx();
        ro.read_only = true;
        assert!(!can_select_all_via_shortcut(ro));

        let mut overlay = base_shortcut_ctx();
        overlay.has_overlay = true;
        assert!(!can_select_all_via_shortcut(overlay));

        let mut busy = base_shortcut_ctx();
        busy.busy_gesture = true;
        assert!(!can_select_all_via_shortcut(busy));
    }

    #[test]
    fn select_all_on_page_includes_locked_annotations_on_target_page_and_respects_guards() {
        let edits = vec![
            make_rect(0, 20.0, 20.0, false),     // idx 0: page 0 unlocked
            make_rect(0, 140.0, 20.0, true),     // idx 1: page 0 locked
            make_text(1, 0, 20.0, 120.0, false), // idx 2: page 0 unlocked
            make_rect(1, 40.0, 40.0, false),     // idx 3: page 1 unlocked
            make_rect(2, 40.0, 40.0, true),      // idx 4: page 2 locked only
        ];
        assert_eq!(count_selectable_annotations_on_page(&edits, 0), 3);
        assert_eq!(count_selectable_annotations_on_page(&edits, 1), 1);
        assert_eq!(count_selectable_annotations_on_page(&edits, 2), 1);

        let mut obj = None;
        let mut gesture = None;

        // Read-only rejects cleanly.
        assert_eq!(
            select_all_on_page_state(
                &mut obj,
                &mut gesture,
                &edits,
                7,
                Some(7),
                true,
                0,
                3,
                false
            ),
            SelectAllPageOutcome::Rejected
        );
        assert!(obj.is_none());

        // Stale revision rejects cleanly.
        assert_eq!(
            select_all_on_page_state(
                &mut obj,
                &mut gesture,
                &edits,
                7,
                Some(6),
                false,
                0,
                3,
                false
            ),
            SelectAllPageOutcome::Rejected
        );
        assert!(obj.is_none());

        // Active select gesture rejects cleanly.
        gesture = Some(SelectGesture::Marquee {
            page: 0,
            start: Vec2::new(0.0, 0.0),
            current: Vec2::new(50.0, 50.0),
            additive: false,
        });
        assert_eq!(
            select_all_on_page_state(&mut obj, &mut gesture, &edits, 7, None, false, 0, 3, false),
            SelectAllPageOutcome::Rejected
        );
        gesture = None;

        // Include locked items, excluding other pages.
        assert_eq!(
            select_all_on_page_state(
                &mut obj,
                &mut gesture,
                &edits,
                7,
                Some(7),
                false,
                0,
                3,
                false
            ),
            SelectAllPageOutcome::Selected { count: 3 }
        );
        let sel = obj.as_ref().expect("selection created");
        assert_eq!(sel.page, 0);
        assert_eq!(sel.revision, 7);
        assert_eq!(sel.indices, vec![0, 1, 2]);
        assert!(sel.has_locked(&edits));

        // An entirely locked page can still be selected for unlocking.
        let mut obj_p2 = None;
        assert_eq!(
            select_all_on_page_state(
                &mut obj_p2,
                &mut gesture,
                &edits,
                7,
                None,
                false,
                2,
                3,
                false
            ),
            SelectAllPageOutcome::Selected { count: 1 }
        );
        assert!(obj_p2.as_ref().unwrap().all_locked(&edits));

        // Out-of-bounds page rejects.
        assert_eq!(
            select_all_on_page_state(
                &mut obj_p2,
                &mut gesture,
                &edits,
                7,
                None,
                false,
                9,
                3,
                false
            ),
            SelectAllPageOutcome::Rejected
        );
    }

    #[test]
    fn sidebar_annotation_click_navigates_and_selects_with_revision_readonly_and_locked_support() {
        let edits = vec![
            make_rect(0, 30.0, 120.0, false), // idx 0: unlocked
            make_rect(1, 50.0, 220.0, true),  // idx 1: locked
        ];
        let mut obj = None;
        let mut gesture = None;

        // Stale revision must be ignored without mutating selection.
        assert_eq!(
            select_sidebar_annotation_state(&mut obj, &mut gesture, &edits, 5, false, 0, 0, 4, 2,),
            SidebarSelectOutcome::Ignored
        );
        assert!(obj.is_none());

        // Page mismatch or out-of-bounds index must be ignored.
        assert_eq!(
            select_sidebar_annotation_state(&mut obj, &mut gesture, &edits, 5, false, 0, 1, 5, 2,),
            SidebarSelectOutcome::Ignored
        );
        assert_eq!(
            select_sidebar_annotation_state(&mut obj, &mut gesture, &edits, 5, false, 9, 0, 5, 2,),
            SidebarSelectOutcome::Ignored
        );

        // Unlocked item on writable tab navigates AND selects.
        let unlocked_res =
            select_sidebar_annotation_state(&mut obj, &mut gesture, &edits, 5, false, 0, 0, 5, 2);
        let expected_y0 = (crate::document::edit_bounds(&edits[0]).unwrap().y - 48.0).max(0.0);
        let expected_y1 = (crate::document::edit_bounds(&edits[1]).unwrap().y - 48.0).max(0.0);
        assert_eq!(
            unlocked_res,
            SidebarSelectOutcome::NavigateAndSelect {
                page: 0,
                target_y: expected_y0,
                locked: false,
            }
        );
        let sel0 = obj.as_ref().expect("unlocked selected");
        assert_eq!(sel0.page, 0);
        assert_eq!(sel0.indices, vec![0]);
        assert!(!sel0.all_locked(&edits));

        // Locked item on writable tab ALSO navigates AND selects (so user can Unlock).
        let locked_res =
            select_sidebar_annotation_state(&mut obj, &mut gesture, &edits, 5, false, 1, 1, 5, 2);
        assert_eq!(
            locked_res,
            SidebarSelectOutcome::NavigateAndSelect {
                page: 1,
                target_y: expected_y1,
                locked: true,
            }
        );
        let sel1 = obj.as_ref().expect("locked selected for unlock");
        assert_eq!(sel1.page, 1);
        assert_eq!(sel1.indices, vec![1]);
        assert!(sel1.all_locked(&edits));
        assert!(!sel1.is_dragging());

        // Read-only tab navigates without creating an editable ObjectSelection.
        let ro_res =
            select_sidebar_annotation_state(&mut obj, &mut gesture, &edits, 5, true, 1, 1, 5, 2);
        assert_eq!(
            ro_res,
            SidebarSelectOutcome::NavigateOnly {
                page: 1,
                target_y: expected_y1,
            }
        );
        assert!(obj.is_none());
    }

    #[test]
    fn ctrl_a_shortcut_resolution_respects_focus_shift_altgr_and_persian_layout() {
        let ctrl = Modifiers {
            control: true,
            ..Default::default()
        };
        let ctrl_shift = Modifiers {
            control: true,
            shift: true,
            ..Default::default()
        };
        let altgr = Modifiers {
            control: true,
            alt: true,
            ..Default::default()
        };
        let platform = Modifiers {
            platform: true,
            ..Default::default()
        };

        // Focused canvas resolves Ctrl+A (and Persian Ctrl+ش) to SelectAllOnPage.
        assert_eq!(
            resolve_key_shortcut("a", Some("a"), ctrl, true, 0, 3, 1),
            Some(KeyCommand::SelectAllOnPage)
        );
        assert_eq!(
            resolve_key_shortcut("ش", Some("ش"), ctrl, true, 0, 3, 1),
            Some(KeyCommand::SelectAllOnPage)
        );

        // Unfocused (e.g. TextBox / Search / Properties / Palette input focused) NEVER hijacks Ctrl+A.
        assert_eq!(
            resolve_key_shortcut("a", Some("a"), ctrl, false, 0, 3, 1),
            None
        );
        assert_eq!(
            resolve_key_shortcut("ش", Some("ش"), ctrl, false, 0, 3, 1),
            None
        );

        // Shift+Ctrl+A, AltGr+A, and Platform+A do not fire canvas SelectAllOnPage.
        assert_eq!(
            resolve_key_shortcut("a", Some("a"), ctrl_shift, true, 0, 3, 1),
            None
        );
        assert_eq!(
            resolve_key_shortcut("a", Some("a"), altgr, true, 0, 3, 1),
            None
        );
        assert_eq!(
            resolve_key_shortcut("a", Some("a"), platform, true, 0, 3, 1),
            None
        );
    }
}
