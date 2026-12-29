//! Session-wide drawing preferences, matching src/core/guides-config.ts.
use super::Tool;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SmartSnapStrength {
    Off,
    Subtle,
    Balanced,
    Strong,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct GuidesSettings {
    pub enabled: bool,
    pub smart_page_center: bool,
    pub smart_object_edges: bool,
    pub smart_object_centers: bool,
    pub smart_equal_spacing: bool,
    pub smart_snap_strength: SmartSnapStrength,
    pub shape_alignment: bool,
    pub shape_symmetry: bool,
    pub shape_right_angles: bool,
    pub default_snap_angle_15: bool,
    pub default_connect_lines: bool,
    pub ruler_edge_snap: bool,
    pub ruler_angle_snap: bool,
}

impl Default for GuidesSettings {
    fn default() -> Self {
        Self {
            enabled: true,
            smart_page_center: true,
            smart_object_edges: true,
            smart_object_centers: true,
            smart_equal_spacing: true,
            smart_snap_strength: SmartSnapStrength::Balanced,
            shape_alignment: true,
            shape_symmetry: true,
            shape_right_angles: true,
            default_snap_angle_15: false,
            default_connect_lines: false,
            ruler_edge_snap: true,
            ruler_angle_snap: true,
        }
    }
}

impl GuidesSettings {
    pub fn toggle_ruler_angle_snap(&mut self) {
        // Toggle what the HUD displays, even if the master switch masked a saved detent.
        self.ruler_angle_snap = !(self.enabled && self.ruler_angle_snap);
        self.enabled = true;
    }
}

/// Per-tool interactive shape geometry preferences, kept separate from
/// [`crate::ink::ShapeStyle`] so rendering style and drawing constraints stay decoupled.
///
/// Mirrors `rectangleSquareMode`, `ellipseCircleMode`, `snapAngle15`, and `connectLines`
/// from `main:src/core/types.ts` and `main:src/core/store.ts`.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct ShapeGeometryPrefs {
    /// When `true`, `Tool::Rectangle` drags constrain to a 1:1 square.
    pub rectangle_square_mode: bool,
    /// When `true`, `Tool::Ellipse` drags constrain to a 1:1 circle.
    pub ellipse_circle_mode: bool,
    /// Per-tool 15° snap override (`None` inherits `GuidesSettings::default_snap_angle_15`).
    pub line_snap_angle_15: Option<bool>,
    pub arrow_snap_angle_15: Option<bool>,
    pub polygon_snap_angle_15: Option<bool>,
    pub freeform_snap_angle_15: Option<bool>,
    /// Per-tool endpoint connect override (`None` inherits `GuidesSettings::default_connect_lines`).
    pub line_connect_lines: Option<bool>,
    pub arrow_connect_lines: Option<bool>,
    pub polygon_connect_lines: Option<bool>,
    pub freeform_connect_lines: Option<bool>,
}

impl ShapeGeometryPrefs {
    /// Tools that draw multi-segment geometry and honor per-tool `snapAngle15` / `connectLines`
    /// (`SEGMENT_TOOLS` in `main:src/core/types.ts`).
    #[inline]
    pub const fn is_segment_tool(tool: Tool) -> bool {
        matches!(
            tool,
            Tool::Line | Tool::Arrow | Tool::Polygon | Tool::FreeformShape
        )
    }

    /// Returns `true` when `tool`'s own aspect-lock mode is active (`rectangleSquareMode`
    /// on `Rectangle`, `ellipseCircleMode` on `Ellipse`).
    #[inline]
    pub const fn aspect_constrain_for(self, tool: Tool) -> bool {
        match tool {
            Tool::Rectangle => self.rectangle_square_mode,
            Tool::Ellipse => self.ellipse_circle_mode,
            _ => false,
        }
    }

    #[inline]
    pub fn set_rectangle_square_mode(&mut self, square: bool) {
        self.rectangle_square_mode = square;
    }

    #[inline]
    pub fn set_ellipse_circle_mode(&mut self, circle: bool) {
        self.ellipse_circle_mode = circle;
    }

    #[inline]
    pub const fn snap_angle_15_override(self, tool: Tool) -> Option<bool> {
        match tool {
            Tool::Line => self.line_snap_angle_15,
            Tool::Arrow => self.arrow_snap_angle_15,
            Tool::Polygon => self.polygon_snap_angle_15,
            Tool::FreeformShape => self.freeform_snap_angle_15,
            _ => None,
        }
    }

    pub fn set_snap_angle_15_override(&mut self, tool: Tool, value: Option<bool>) {
        match tool {
            Tool::Line => self.line_snap_angle_15 = value,
            Tool::Arrow => self.arrow_snap_angle_15 = value,
            Tool::Polygon => self.polygon_snap_angle_15 = value,
            Tool::FreeformShape => self.freeform_snap_angle_15 = value,
            _ => {}
        }
    }

    #[inline]
    pub const fn connect_lines_override(self, tool: Tool) -> Option<bool> {
        match tool {
            Tool::Line => self.line_connect_lines,
            Tool::Arrow => self.arrow_connect_lines,
            Tool::Polygon => self.polygon_connect_lines,
            Tool::FreeformShape => self.freeform_connect_lines,
            _ => None,
        }
    }

    pub fn set_connect_lines_override(&mut self, tool: Tool, value: Option<bool>) {
        match tool {
            Tool::Line => self.line_connect_lines = value,
            Tool::Arrow => self.arrow_connect_lines = value,
            Tool::Polygon => self.polygon_connect_lines = value,
            Tool::FreeformShape => self.freeform_connect_lines = value,
            _ => {}
        }
    }

    /// Effective per-tool `snapAngle15` option matching `store.toolOption(tool, 'snapAngle15')`:
    /// always `false` when the master `guides.enabled` switch is off or `tool` is not a segment tool;
    /// otherwise uses the explicit per-tool override or falls back to `guides.default_snap_angle_15`.
    #[inline]
    pub const fn effective_snap_angle_15(self, tool: Tool, guides: GuidesSettings) -> bool {
        if !guides.enabled || !Self::is_segment_tool(tool) {
            return false;
        }
        match self.snap_angle_15_override(tool) {
            Some(v) => v,
            None => guides.default_snap_angle_15,
        }
    }

    /// Effective per-tool `connectLines` option matching `store.toolOption(tool, 'connectLines')`:
    /// always `false` when the master `guides.enabled` switch is off or `tool` is not a segment tool;
    /// otherwise uses the explicit per-tool override or falls back to `guides.default_connect_lines`.
    #[inline]
    pub const fn effective_connect_lines(self, tool: Tool, guides: GuidesSettings) -> bool {
        if !guides.enabled || !Self::is_segment_tool(tool) {
            return false;
        }
        match self.connect_lines_override(tool) {
            Some(v) => v,
            None => guides.default_connect_lines,
        }
    }

    /// Toggles `snapAngle15` for `tool` matching `main:src/ui/components/toolbar.ts`.
    pub fn toggle_snap_angle_15(&mut self, tool: Tool, guides: &mut GuidesSettings) {
        if !Self::is_segment_tool(tool) {
            return;
        }
        let next = !self.effective_snap_angle_15(tool, *guides);
        guides.enabled = true;
        self.set_snap_angle_15_override(tool, Some(next));
    }

    /// Toggles `connectLines` for `tool` matching `main:src/ui/components/toolbar.ts`.
    pub fn toggle_connect_lines(&mut self, tool: Tool, guides: &mut GuidesSettings) {
        if !Self::is_segment_tool(tool) {
            return;
        }
        let next = !self.effective_connect_lines(tool, *guides);
        guides.enabled = true;
        self.set_connect_lines_override(tool, Some(next));
    }

    /// Clears stale per-tool `snapAngle15` overrides when the global Guides default changes
    /// (`store.updateGuidesSettings` in `main:src/core/store.ts`).
    pub fn clear_snap_angle_15_overrides(&mut self) {
        self.line_snap_angle_15 = None;
        self.arrow_snap_angle_15 = None;
        self.polygon_snap_angle_15 = None;
        self.freeform_snap_angle_15 = None;
    }

    /// Clears stale per-tool `connectLines` overrides when the global Guides default changes
    /// (`store.updateGuidesSettings` in `main:src/core/store.ts`).
    pub fn clear_connect_lines_overrides(&mut self) {
        self.line_connect_lines = None;
        self.arrow_connect_lines = None;
        self.polygon_connect_lines = None;
        self.freeform_connect_lines = None;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn first_click_enables_masked_snap_controls() {
        for stored in [false, true] {
            let mut guides = GuidesSettings {
                enabled: false,
                ruler_angle_snap: stored,
                default_snap_angle_15: stored,
                default_connect_lines: stored,
                ..Default::default()
            };
            guides.toggle_ruler_angle_snap();
            assert!(guides.enabled && guides.ruler_angle_snap);
            guides.toggle_ruler_angle_snap();
            assert!(!guides.ruler_angle_snap);
            let mut prefs = ShapeGeometryPrefs::default();
            guides.enabled = false;
            prefs.toggle_snap_angle_15(Tool::Line, &mut guides);
            assert!(prefs.effective_snap_angle_15(Tool::Line, guides));
            prefs.toggle_snap_angle_15(Tool::Line, &mut guides);
            assert!(!prefs.effective_snap_angle_15(Tool::Line, guides));
            guides.enabled = false;
            prefs.toggle_connect_lines(Tool::Arrow, &mut guides);
            assert!(prefs.effective_connect_lines(Tool::Arrow, guides));
            prefs.toggle_connect_lines(Tool::Arrow, &mut guides);
            assert!(!prefs.effective_connect_lines(Tool::Arrow, guides));
        }
    }

    #[test]
    fn shape_geometry_prefs_scope_overrides_and_honor_master_switch_and_defaults() {
        let mut guides = GuidesSettings::default();
        let mut prefs = ShapeGeometryPrefs::default();

        // Defaults: off everywhere.
        assert!(!prefs.aspect_constrain_for(Tool::Rectangle));
        assert!(!prefs.aspect_constrain_for(Tool::Ellipse));
        assert!(!prefs.effective_snap_angle_15(Tool::Line, guides));
        assert!(!prefs.effective_snap_angle_15(Tool::Arrow, guides));
        assert!(!prefs.effective_snap_angle_15(Tool::Polygon, guides));
        assert!(!prefs.effective_connect_lines(Tool::Line, guides));

        // Square / Circle modes are strictly scoped to Rectangle and Ellipse.
        prefs.set_rectangle_square_mode(true);
        assert!(prefs.aspect_constrain_for(Tool::Rectangle));
        assert!(!prefs.aspect_constrain_for(Tool::Ellipse));
        assert!(!prefs.aspect_constrain_for(Tool::Polygon));

        prefs.set_ellipse_circle_mode(true);
        assert!(prefs.aspect_constrain_for(Tool::Ellipse));

        // Per-tool segment overrides stay isolated across Line, Arrow, Polygon, FreeformShape.
        prefs.toggle_snap_angle_15(Tool::Line, &mut guides);
        assert!(prefs.effective_snap_angle_15(Tool::Line, guides));
        assert!(!prefs.effective_snap_angle_15(Tool::Arrow, guides));
        assert!(!prefs.effective_snap_angle_15(Tool::Polygon, guides));
        assert!(!prefs.effective_snap_angle_15(Tool::Rectangle, guides));

        prefs.toggle_connect_lines(Tool::Arrow, &mut guides);
        assert!(!prefs.effective_connect_lines(Tool::Line, guides));
        assert!(prefs.effective_connect_lines(Tool::Arrow, guides));
        assert!(!prefs.effective_connect_lines(Tool::Polygon, guides));

        // Non-segment tools ignore toggles.
        prefs.toggle_snap_angle_15(Tool::Rectangle, &mut guides);
        prefs.toggle_connect_lines(Tool::Ellipse, &mut guides);
        assert!(!prefs.effective_snap_angle_15(Tool::Rectangle, guides));
        assert!(!prefs.effective_connect_lines(Tool::Ellipse, guides));

        // Master guides switch disables all segment options without erasing stored overrides.
        guides.enabled = false;
        assert!(!prefs.effective_snap_angle_15(Tool::Line, guides));
        assert!(!prefs.effective_connect_lines(Tool::Arrow, guides));
        // Square/Circle shape modes are unaffected by the master guides toggle.
        assert!(prefs.aspect_constrain_for(Tool::Rectangle));
        assert!(prefs.aspect_constrain_for(Tool::Ellipse));

        // Re-enabling master guides restores stored overrides.
        guides.enabled = true;
        assert!(prefs.effective_snap_angle_15(Tool::Line, guides));
        assert!(prefs.effective_connect_lines(Tool::Arrow, guides));

        // Global defaults inherit when no override exists, and clearing overrides lets global win.
        guides.default_snap_angle_15 = true;
        assert!(prefs.effective_snap_angle_15(Tool::Polygon, guides));
        prefs.set_snap_angle_15_override(Tool::Arrow, Some(false));
        assert!(!prefs.effective_snap_angle_15(Tool::Arrow, guides));
        prefs.clear_snap_angle_15_overrides();
        assert!(prefs.effective_snap_angle_15(Tool::Arrow, guides));
    }
}
