use crate::app::{Action, SettingsTab, SidebarTab, State, Tool};
use crate::pdf::tint::Tint;
use crate::ui::{NeoPalette, NumberFont, ThemeMode, ToolIconStyle, ToolbarDock, UiDensity};
use crate::viewer::ViewMode;

/// One searchable action inside the Command Palette (`Ctrl+K`, `NAV-11`).
#[derive(Clone, Debug, PartialEq)]
pub struct CommandEntry {
    pub id: String,
    pub title: String,
    pub category: &'static str,
    pub shortcut: Option<String>,
    pub action: Action,
}

/// Builds the honest list of supported commands for the Command Palette,
/// dynamically reflecting active toolbar profiles, custom preset slots, and key bindings.
pub fn build_palette_commands(state: &State) -> Vec<CommandEntry> {
    let has_doc = state.pages > 0;
    let editable = has_doc && !state.read_only;
    let mut cmds = Vec::with_capacity(64);
    let profile = state.toolbar_profiles.active();
    let visible_ids = profile.visible_supported_flat_ids();
    let shortcut_for_id = |id: &str| -> Option<String> {
        let pos = visible_ids.iter().position(|x| x == id)?;
        state.shortcuts.slot_keycap(pos)
    };

    if has_doc && !state.show_shelf {
        use super::FileCommand::*;
        for (cmd, shortcut) in [
            (Save, Some("Ctrl+S")),
            (SaveAs, Some("Ctrl+Shift+S")),
            (Print, Some("Ctrl+P")),
            (Merge, None),
            (Extract, None),
            (Crop, None),
            (Append, None),
            (Rotate, None),
            (Duplicate, None),
        ] {
            if !editable && !matches!(cmd, Print | SaveAs | Extract) {
                continue;
            }
            cmds.push(CommandEntry {
                id: format!("file-{cmd:?}"),
                title: cmd.title().into(),
                category: "File",
                shortcut: shortcut.map(String::from),
                action: Action::File(cmd, state.page),
            });
        }
    }

    // Tools (only editable tools when a writable document is active)
    if has_doc && !state.show_shelf {
        cmds.push(CommandEntry {
            id: "edit-copy".into(),
            title: "Copy Selection (PDF Text or Annotations)".into(),
            category: "Edit",
            shortcut: Some("Ctrl+C".into()),
            action: Action::CopySelection,
        });
        if editable {
            cmds.push(CommandEntry {
                id: "edit-cut".into(),
                title: "Cut Selected Annotations".into(),
                category: "Edit",
                shortcut: Some("Ctrl+X".into()),
                action: Action::CutSelection,
            });
            cmds.push(CommandEntry {
                id: "edit-paste".into(),
                title: "Paste Annotations or Plain Text".into(),
                category: "Edit",
                shortcut: Some("Ctrl+V".into()),
                action: Action::PasteClipboard,
            });
            cmds.push(CommandEntry {
                id: "edit-duplicate".into(),
                title: "Duplicate Selected Annotations".into(),
                category: "Edit",
                shortcut: Some("Ctrl+D".into()),
                action: Action::DuplicateSelection,
            });
        }
    }
    if has_doc {
        cmds.push(CommandEntry {
            id: "tool-hand".into(),
            title: "Hand Tool (drag to pan)".into(),
            category: "Tools",
            shortcut: shortcut_for_id("hand").or_else(|| Some("H".into())),
            action: Action::Tool(Tool::Hand),
        });
        cmds.push(CommandEntry {
            id: "tool-select".into(),
            title: "Select Tool (annotations, lasso & PDF text)".into(),
            category: "Tools",
            shortcut: shortcut_for_id("select").or_else(|| Some("S".into())),
            action: Action::Tool(Tool::Select),
        });
        cmds.push(CommandEntry {
            id: "tool-text-select".into(),
            title: "Text Select Tool (PDF text only, ignores annotations)".into(),
            category: "Tools",
            shortcut: shortcut_for_id("text-select"),
            action: Action::TextSelect,
        });
        cmds.push(CommandEntry {
            id: "tool-ruler".into(),
            title: if state.ruler_open {
                "Hide Virtual Ruler".into()
            } else {
                "Show Virtual Ruler (magnetic edge snapping)".into()
            },
            category: "Tools",
            shortcut: Some("R".into()),
            action: Action::ToggleRuler,
        });
    }
    if editable {
        cmds.push(CommandEntry {
            id: "tool-lasso".into(),
            title: "Lasso Select Tool (freehand selection loop)".into(),
            category: "Tools",
            shortcut: shortcut_for_id("lasso").or_else(|| Some("Q".into())),
            action: Action::Tool(Tool::Lasso),
        });
        cmds.push(CommandEntry {
            id: "tool-pen".into(),
            title: "Freehand Pen Tool".into(),
            category: "Tools",
            shortcut: shortcut_for_id("pen").or_else(|| Some("P".into())),
            action: Action::Tool(Tool::Pen),
        });
        cmds.push(CommandEntry {
            id: "tool-highlighter".into(),
            title: "Highlighter Tool".into(),
            category: "Tools",
            shortcut: shortcut_for_id("highlighter").or_else(|| Some("M".into())),
            action: Action::Tool(Tool::Highlighter),
        });
        cmds.push(CommandEntry {
            id: "tool-eraser".into(),
            title: "Smart Eraser Tool".into(),
            category: "Tools",
            shortcut: shortcut_for_id("eraser").or_else(|| Some("E".into())),
            action: Action::Tool(Tool::Eraser),
        });
        cmds.push(CommandEntry {
            id: "tool-freeform".into(),
            title: "Freeform Shape Tool (freehand closed outline)".into(),
            category: "Tools",
            shortcut: shortcut_for_id("freeform-shape"),
            action: Action::Tool(Tool::FreeformShape),
        });
        cmds.push(CommandEntry {
            id: "tool-text".into(),
            title: "Text Box Tool".into(),
            category: "Tools",
            shortcut: shortcut_for_id("text").or_else(|| Some("T".into())),
            action: Action::Tool(Tool::Text),
        });
        for (id, title, tool) in [
            ("tool-sticky-note", "Sticky Note Tool", Tool::StickyNote),
            ("tool-link", "Link Tool", Tool::Link),
        ] {
            cmds.push(CommandEntry {
                id: id.into(),
                title: title.into(),
                category: "Tools",
                shortcut: None,
                action: Action::Tool(tool),
            });
        }
        for slot in &profile.custom_slots {
            if slot.is_supported() && !profile.is_hidden(&slot.id) {
                let name = slot.display_name(&profile.custom_slots);
                cmds.push(CommandEntry {
                    id: format!("slot-{}", slot.id),
                    title: format!("Custom Preset: {name} ({})", slot.summary()),
                    category: "Tools",
                    shortcut: shortcut_for_id(&slot.id),
                    action: Action::ActivateToolbarSlot(slot.id.clone()),
                });
            }
        }
    }

    // File & Workspace Navigation
    cmds.push(CommandEntry {
        id: "file-open".into(),
        title: "Open Local PDF…".into(),
        category: "Workspace",
        shortcut: Some("Ctrl+O".into()),
        action: Action::Open,
    });
    if !state.show_shelf {
        cmds.push(CommandEntry {
            id: "workspace-shelf".into(),
            title: "Go to Home Shelf".into(),
            category: "Workspace",
            shortcut: None,
            action: Action::OpenHomeShelf,
        });
    } else if has_doc {
        cmds.push(CommandEntry {
            id: "workspace-editor".into(),
            title: "Return to Active Document".into(),
            category: "Workspace",
            shortcut: None,
            action: Action::ReturnToEditor,
        });
    }

    // View, Reading Tints & Sidebar Panels
    if has_doc {
        cmds.extend([
            CommandEntry {
                id: "sidebar-pages".into(),
                title: "Sidebar: Page Thumbnails".into(),
                category: "View",
                shortcut: None,
                action: Action::SidebarTab(SidebarTab::Thumbnails),
            },
            CommandEntry {
                id: "sidebar-outline".into(),
                title: "Sidebar: Document Outline".into(),
                category: "View",
                shortcut: None,
                action: Action::SidebarTab(SidebarTab::Outline),
            },
            CommandEntry {
                id: "sidebar-annotations".into(),
                title: "Sidebar: Annotations Summary".into(),
                category: "View",
                shortcut: None,
                action: Action::SidebarTab(SidebarTab::Annotations),
            },
            CommandEntry {
                id: "sidebar-search".into(),
                title: "Find in Document".into(),
                category: "View",
                shortcut: Some("Ctrl+F".into()),
                action: Action::Search,
            },
            CommandEntry {
                id: "sidebar-history".into(),
                title: "Sidebar: Undo & Redo History".into(),
                category: "View",
                shortcut: None,
                action: Action::SidebarTab(SidebarTab::History),
            },
            CommandEntry {
                id: "view-fit-width".into(),
                title: "Zoom: Fit to Width".into(),
                category: "View",
                shortcut: Some("0".into()),
                action: Action::Fit,
            },
            CommandEntry {
                id: "view-fit-page".into(),
                title: "Zoom: Fit to Page".into(),
                category: "View",
                shortcut: None,
                action: Action::FitPage,
            },
            CommandEntry {
                id: "view-fit-height".into(),
                title: "Zoom: Fit to Height".into(),
                category: "View",
                shortcut: None,
                action: Action::FitHeight,
            },
            CommandEntry {
                id: "view-zoom-in".into(),
                title: "Zoom In".into(),
                category: "View",
                shortcut: Some("Ctrl++".into()),
                action: Action::ZoomIn,
            },
            CommandEntry {
                id: "view-zoom-out".into(),
                title: "Zoom Out".into(),
                category: "View",
                shortcut: Some("Ctrl+-".into()),
                action: Action::ZoomOut,
            },
            CommandEntry {
                id: "view-continuous".into(),
                title: "Page Layout: Continuous Vertical Scroll".into(),
                category: "View",
                shortcut: None,
                action: Action::Mode(ViewMode::Continuous),
            },
            CommandEntry {
                id: "view-single".into(),
                title: "Page Layout: Single Page".into(),
                category: "View",
                shortcut: None,
                action: Action::Mode(ViewMode::Single),
            },
            CommandEntry {
                id: "view-twopage".into(),
                title: "Page Layout: Two-Page Spread".into(),
                category: "View",
                shortcut: None,
                action: Action::Mode(ViewMode::TwoPage),
            },
            CommandEntry {
                id: "tint-normal".into(),
                title: "Reading Tint: Normal Paper".into(),
                category: "View",
                shortcut: None,
                action: Action::Tint(Tint::Normal),
            },
            CommandEntry {
                id: "tint-sepia".into(),
                title: "Reading Tint: Sepia (Warm)".into(),
                category: "View",
                shortcut: None,
                action: Action::Tint(Tint::Sepia),
            },
            CommandEntry {
                id: "tint-cream".into(),
                title: "Reading Tint: Soft Cream".into(),
                category: "View",
                shortcut: None,
                action: Action::Tint(Tint::Cream),
            },
            CommandEntry {
                id: "tint-soft-dark".into(),
                title: "Reading Tint: Soft Dark (Low Glare)".into(),
                category: "View",
                shortcut: None,
                action: Action::Tint(Tint::SoftDark),
            },
            CommandEntry {
                id: "tint-oled-dark".into(),
                title: "Reading Tint: OLED Inverted Dark".into(),
                category: "View",
                shortcut: None,
                action: Action::Tint(Tint::OledDark),
            },
            CommandEntry {
                id: "view-focus".into(),
                title: if state.ui.focus_mode {
                    "Exit Focus Mode".into()
                } else {
                    "Enter Focus Mode (hide chrome)".into()
                },
                category: "View",
                shortcut: Some("F".into()),
                action: Action::ToggleFocusMode,
            },
            CommandEntry {
                id: "view-flush".into(),
                title: "Flush PDF Render Cache".into(),
                category: "View",
                shortcut: None,
                action: Action::Flush,
            },
            CommandEntry {
                id: "nav-back".into(),
                title: "Jump Back to Previous View".into(),
                category: "Navigation",
                shortcut: Some("Alt+←".into()),
                action: Action::Back,
            },
            CommandEntry {
                id: "tab-readonly".into(),
                title: "Open Read-Only Copy of Current Tab".into(),
                category: "Tabs",
                shortcut: None,
                action: Action::DuplicateReadOnly(state.active),
            },
            CommandEntry {
                id: "tab-close".into(),
                title: "Close Current Tab".into(),
                category: "Tabs",
                shortcut: Some("Ctrl+W".into()),
                action: Action::CloseTab,
            },
        ]);
    }

    cmds.push(CommandEntry {
        id: "view-fullscreen".into(),
        title: "Toggle Fullscreen".into(),
        category: "View",
        shortcut: Some("F11".into()),
        action: Action::ToggleFullscreen,
    });

    // Appearance & Neo-Brutalist Palettes
    cmds.push(CommandEntry {
        id: "theme-toggle".into(),
        title: if state.dark {
            "Theme: Switch to Light Mode".into()
        } else {
            "Theme: Switch to Dark Mode".into()
        },
        category: "Appearance",
        shortcut: None,
        action: Action::Theme,
    });
    cmds.push(CommandEntry {
        id: "theme-system".into(),
        title: "Theme: Follow System Light/Dark".into(),
        category: "Appearance",
        shortcut: None,
        action: Action::ThemeMode(ThemeMode::System),
    });
    for pal in NeoPalette::ALL {
        cmds.push(CommandEntry {
            id: match pal {
                NeoPalette::Classic => "pal-classic",
                NeoPalette::Matcha => "pal-matcha",
                NeoPalette::Carbon => "pal-carbon",
                NeoPalette::Cobalt => "pal-cobalt",
                NeoPalette::Paper => "pal-paper",
                NeoPalette::Custom => "pal-custom",
            }
            .into(),
            title: format!("Palette: {}", pal.name()),
            category: "Appearance",
            shortcut: None,
            action: Action::Palette(pal),
        });
    }
    cmds.push(CommandEntry {
        id: "density-toggle".into(),
        title: match state.ui.density {
            UiDensity::Comfortable => "UI Density: Switch to Compact".into(),
            UiDensity::Compact => "UI Density: Switch to Comfortable".into(),
        },
        category: "Appearance",
        shortcut: None,
        action: Action::Density(match state.ui.density {
            UiDensity::Comfortable => UiDensity::Compact,
            UiDensity::Compact => UiDensity::Comfortable,
        }),
    });
    cmds.push(CommandEntry {
        id: "num-font-toggle".into(),
        title: match state.ui.number_font {
            NumberFont::Mono => "Number Font: Switch to App Font".into(),
            NumberFont::App => "Number Font: Switch to JetBrains Mono".into(),
        },
        category: "Appearance",
        shortcut: None,
        action: Action::NumberFont(match state.ui.number_font {
            NumberFont::Mono => NumberFont::App,
            NumberFont::App => NumberFont::Mono,
        }),
    });
    cmds.push(CommandEntry {
        id: "page-shadows-toggle".into(),
        title: if state.ui.show_page_shadows {
            "Hide PDF Page Drop Shadows".into()
        } else {
            "Show PDF Page Drop Shadows".into()
        },
        category: "Appearance",
        shortcut: None,
        action: Action::TogglePageShadows,
    });

    // Toolbar Library, Profiles, Docking & Icon Styles
    cmds.push(CommandEntry {
        id: "toolbar-library".into(),
        title: "Open Tool Library (Add Tools & Custom Presets)".into(),
        category: "Toolbar",
        shortcut: None,
        action: Action::ToggleToolLibrary,
    });
    if has_doc {
        cmds.push(CommandEntry {
            id: "toolbar-profiles".into(),
            title: format!("Toolbar Profiles (Active: {})", profile.name),
            category: "Toolbar",
            shortcut: None,
            action: Action::ToggleProfilesMenu,
        });
    }
    cmds.push(CommandEntry {
        id: "toolbar-import-json".into(),
        title: "Toolbar Profile: Import JSON…".into(),
        category: "Toolbar",
        shortcut: None,
        action: Action::OpenImportJsonDialog,
    });
    cmds.push(CommandEntry {
        id: "toolbar-export-file".into(),
        title: "Toolbar Profile: Export to File…".into(),
        category: "Toolbar",
        shortcut: None,
        action: Action::ExportToolbarProfileFile,
    });
    for dock in ToolbarDock::ALL {
        cmds.push(CommandEntry {
            id: match dock {
                ToolbarDock::Top => "dock-top",
                ToolbarDock::Bottom => "dock-bottom",
                ToolbarDock::Left => "dock-left",
                ToolbarDock::Right => "dock-right",
                ToolbarDock::Float => "dock-float",
            }
            .into(),
            title: format!("Toolbar Position: {}", dock.label()),
            category: "Toolbar",
            shortcut: None,
            action: Action::ToolbarDock(dock),
        });
    }
    cmds.push(CommandEntry {
        id: "toolbar-edge-bar".into(),
        title: if state.ui.toolbar_edge_bar {
            "Toolbar Style: Floating Capsule".into()
        } else {
            "Toolbar Style: Integrated Full-Edge Bar".into()
        },
        category: "Toolbar",
        shortcut: None,
        action: Action::ToggleToolbarEdgeBar,
    });
    for style in ToolIconStyle::ALL {
        cmds.push(CommandEntry {
            id: match style {
                ToolIconStyle::Colored => "icons-colored",
                ToolIconStyle::Legacy => "icons-legacy",
                ToolIconStyle::Lucide => "icons-lucide",
                ToolIconStyle::Phosphor => "icons-ph",
                ToolIconStyle::MaterialSymbols => "icons-material",
                ToolIconStyle::Tabler => "icons-tabler",
            }
            .into(),
            title: format!("Tool Icons: {}", style.label()),
            category: "Toolbar",
            shortcut: None,
            action: Action::ToolIconStyle(style),
        });
    }

    // Settings & Help
    cmds.push(CommandEntry {
        id: "open-settings".into(),
        title: "Open Appearance & Workspace Settings".into(),
        category: "Settings",
        shortcut: None,
        action: Action::OpenSettingsTab(SettingsTab::Appearance),
    });
    cmds.push(CommandEntry {
        id: "open-settings-toolbar".into(),
        title: "Open Toolbar Customization Settings".into(),
        category: "Settings",
        shortcut: None,
        action: Action::OpenSettingsTab(SettingsTab::Toolbar),
    });
    cmds.push(CommandEntry {
        id: "open-settings-guides".into(),
        title: "Guides & Snapping".into(),
        category: "Settings",
        shortcut: None,
        action: Action::OpenSettingsTab(SettingsTab::Guides),
    });
    cmds.push(CommandEntry {
        id: "open-settings-shortcuts".into(),
        title: "Customize Keyboard Shortcuts".into(),
        category: "Settings",
        shortcut: None,
        action: Action::OpenSettingsTab(SettingsTab::Shortcuts),
    });
    cmds.push(CommandEntry {
        id: "open-shortcuts".into(),
        title: "Keyboard Shortcuts Reference".into(),
        category: "Help",
        shortcut: Some("?".into()),
        action: Action::ToggleShortcutsModal,
    });

    cmds
}

/// Filters and ranks palette commands case-insensitively across title, category, id, and shortcut.
///
/// Exact title matches and title prefix matches rank ahead of substring and incidental multi-token
/// matches, preserving stable original order within each quality tier.
pub fn filter_palette_commands(all: &[CommandEntry], query: &str) -> Vec<CommandEntry> {
    let q = query.trim().to_lowercase();
    if q.is_empty() {
        return all.to_vec();
    }
    let tokens: Vec<&str> = q.split_whitespace().collect();
    let normalized = tokens.join(" ");

    let mut ranked: Vec<(u8, usize, &CommandEntry)> = all
        .iter()
        .enumerate()
        .filter_map(|(idx, cmd)| {
            let title = cmd.title.to_lowercase();
            let hay = format!(
                "{} {} {} {}",
                cmd.id.to_lowercase(),
                title,
                cmd.category.to_lowercase(),
                cmd.shortcut.as_deref().unwrap_or("").to_lowercase()
            );
            if !tokens.iter().all(|tok| hay.contains(tok)) {
                return None;
            }
            let tier = if title == normalized {
                0
            } else if title.starts_with(&normalized) {
                1
            } else if title.contains(&normalized) {
                2
            } else if tokens.iter().all(|tok| title.contains(tok)) {
                3
            } else {
                4
            };
            Some((tier, idx, cmd))
        })
        .collect();

    ranked.sort_by_key(|&(tier, idx, _)| (tier, idx));
    ranked.into_iter().map(|(_, _, cmd)| cmd.clone()).collect()
}

/// Pure toolbar magnetic edge-snap geometry ported from `src/ui/toolbar-dock.ts`.
pub const TOOLBAR_DRAG_THRESHOLD_PX: f32 = 5.0;
pub const TOOLBAR_EDGE_BAR_BAND_PX: f32 = 40.0;
pub const TOOLBAR_CAPSULE_BAND_PX: f32 = 104.0;
pub const TOOLBAR_VIEWPORT_MARGIN_PX: f32 = 12.0;

/// Resolves one of the 8 edge drop targets (`(dock, edge_bar)`) from viewport-local
/// pointer coordinates, or `None` when inside open workspace (free-floating).
pub fn detect_toolbar_drop_target(
    pointer_x: f32,
    pointer_y: f32,
    viewport_left: f32,
    viewport_top: f32,
    viewport_width: f32,
    viewport_height: f32,
) -> Option<(ToolbarDock, bool)> {
    let w = viewport_width.max(1.0);
    let h = viewport_height.max(1.0);
    let lx = pointer_x - viewport_left;
    let ly = pointer_y - viewport_top;

    let candidates = [
        (ToolbarDock::Top, ly),
        (ToolbarDock::Bottom, h - ly),
        (ToolbarDock::Left, lx),
        (ToolbarDock::Right, w - lx),
    ];

    let mut best_edge_bar: Option<(ToolbarDock, f32)> = None;
    let mut best_capsule: Option<(ToolbarDock, f32)> = None;

    for (edge, dist) in candidates {
        if dist <= TOOLBAR_EDGE_BAR_BAND_PX {
            if best_edge_bar.is_none_or(|(_, d)| dist < d) {
                best_edge_bar = Some((edge, dist));
            }
        } else if dist <= TOOLBAR_CAPSULE_BAND_PX && best_capsule.is_none_or(|(_, d)| dist < d) {
            best_capsule = Some((edge, dist));
        }
    }

    if let Some((edge, _)) = best_edge_bar {
        return Some((edge, true));
    }
    if let Some((edge, _)) = best_capsule {
        return Some((edge, false));
    }
    None
}

/// Clamps free-floating toolbar coordinates inside the workspace bounds (`toolbar-dock.ts`).
#[allow(clippy::too_many_arguments)]
pub fn clamp_toolbar_float_pos(
    x: f32,
    y: f32,
    bar_w: f32,
    bar_h: f32,
    viewport_left: f32,
    viewport_top: f32,
    viewport_w: f32,
    viewport_h: f32,
) -> (f32, f32) {
    let min_x = viewport_left + TOOLBAR_VIEWPORT_MARGIN_PX;
    let max_x =
        (viewport_left + viewport_w - bar_w.max(40.0) - TOOLBAR_VIEWPORT_MARGIN_PX).max(min_x);
    let min_y = viewport_top + 8.0;
    let max_y =
        (viewport_top + viewport_h - bar_h.max(36.0) - TOOLBAR_VIEWPORT_MARGIN_PX).max(min_y);
    (x.clamp(min_x, max_x).round(), y.clamp(min_y, max_y).round())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn toolbar_drop_target_distinguishes_edge_bar_capsule_and_float_zones() {
        // Near top edge -> Top Full-Edge Bar
        assert_eq!(
            detect_toolbar_drop_target(600.0, 68.0, 304.0, 48.0, 1062.0, 802.0),
            Some((ToolbarDock::Top, true))
        );
        // Slightly below top edge -> Top Floating Capsule
        assert_eq!(
            detect_toolbar_drop_target(600.0, 118.0, 304.0, 48.0, 1062.0, 802.0),
            Some((ToolbarDock::Top, false))
        );
        // Near left edge of viewport -> Left Full-Edge Bar
        assert_eq!(
            detect_toolbar_drop_target(324.0, 420.0, 304.0, 48.0, 1062.0, 802.0),
            Some((ToolbarDock::Left, true))
        );
        // Center of open workspace -> Free Float (None)
        assert_eq!(
            detect_toolbar_drop_target(800.0, 450.0, 304.0, 48.0, 1062.0, 802.0),
            None
        );
    }

    #[test]
    fn clamp_toolbar_float_keeps_bar_within_small_window_bounds() {
        let (x, y) = clamp_toolbar_float_pos(-50.0, 999.0, 320.0, 52.0, 304.0, 48.0, 496.0, 552.0);
        assert_eq!(x, 316.0);
        assert_eq!(y, 536.0);
    }

    #[test]
    fn palette_filter_matches_multi_token_queries_case_insensitively() {
        let sample = vec![
            CommandEntry {
                id: "a".into(),
                title: "Palette: Matcha Tangerine".into(),
                category: "Appearance",
                shortcut: None,
                action: Action::Palette(NeoPalette::Matcha),
            },
            CommandEntry {
                id: "b".into(),
                title: "Reading Tint: Sepia (Warm)".into(),
                category: "View",
                shortcut: None,
                action: Action::Tint(Tint::Sepia),
            },
        ];
        assert_eq!(filter_palette_commands(&sample, "").len(), 2);
        assert_eq!(filter_palette_commands(&sample, "   ").len(), 2);
        let hits = filter_palette_commands(&sample, "app matcha");
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].id, "a");
        assert!(filter_palette_commands(&sample, "nonexistent").is_empty());
    }

    #[test]
    fn palette_filter_ranks_text_select_and_lasso_ahead_of_incidental_matches() {
        let sample = vec![
            CommandEntry {
                id: "edit-copy".into(),
                title: "Copy Selection (PDF Text or Annotations)".into(),
                category: "Edit",
                shortcut: Some("Ctrl+C".into()),
                action: Action::CopySelection,
            },
            CommandEntry {
                id: "tool-select".into(),
                title: "Select Tool (annotations, lasso & PDF text)".into(),
                category: "Tools",
                shortcut: Some("S".into()),
                action: Action::Tool(Tool::Select),
            },
            CommandEntry {
                id: "tool-text-select".into(),
                title: "Text Select Tool (PDF text only, ignores annotations)".into(),
                category: "Tools",
                shortcut: None,
                action: Action::TextSelect,
            },
            CommandEntry {
                id: "tool-lasso".into(),
                title: "Lasso Select Tool (freehand selection loop)".into(),
                category: "Tools",
                shortcut: Some("Q".into()),
                action: Action::Tool(Tool::Lasso),
            },
        ];

        let text_select = filter_palette_commands(&sample, "Text Select");
        assert_eq!(text_select[0].id, "tool-text-select");
        assert_eq!(text_select[0].action, Action::TextSelect);
        assert_eq!(text_select[1].id, "edit-copy");

        let lasso = filter_palette_commands(&sample, "Lasso");
        assert_eq!(lasso[0].id, "tool-lasso");
        assert_eq!(lasso[0].action, Action::Tool(Tool::Lasso));
        assert_eq!(lasso[1].id, "tool-select");

        // Regular "Select" still puts Select Tool first.
        let select = filter_palette_commands(&sample, "Select");
        assert_eq!(select[0].id, "tool-select");
        assert_eq!(select[0].action, Action::Tool(Tool::Select));

        // Freeform Shape command matches "freeform" cleanly.
        let mut with_freeform = sample;
        with_freeform.push(CommandEntry {
            id: "tool-freeform".into(),
            title: "Freeform Shape Tool (freehand closed outline)".into(),
            category: "Tools",
            shortcut: None,
            action: Action::Tool(Tool::FreeformShape),
        });
        let ff = filter_palette_commands(&with_freeform, "freeform");
        assert_eq!(ff.len(), 1);
        assert_eq!(ff[0].id, "tool-freeform");
        assert_eq!(ff[0].action, Action::Tool(Tool::FreeformShape));
    }

    #[test]
    fn palette_filter_ranks_exact_then_prefix_then_substring_and_preserves_stable_order() {
        let sample = vec![
            CommandEntry {
                id: "fallback-cat".into(),
                title: "Other Action".into(),
                category: "Zoom",
                shortcut: None,
                action: Action::Fit,
            },
            CommandEntry {
                id: "multi-token".into(),
                title: "In Document Zoom".into(),
                category: "View",
                shortcut: None,
                action: Action::FitPage,
            },
            CommandEntry {
                id: "substr-1".into(),
                title: "View: Zoom In Faster".into(),
                category: "View",
                shortcut: None,
                action: Action::FitHeight,
            },
            CommandEntry {
                id: "prefix-1".into(),
                title: "Zoom In (Primary)".into(),
                category: "View",
                shortcut: None,
                action: Action::ZoomIn,
            },
            CommandEntry {
                id: "prefix-2".into(),
                title: "Zoom In (Secondary)".into(),
                category: "View",
                shortcut: None,
                action: Action::ZoomOut,
            },
            CommandEntry {
                id: "exact".into(),
                title: "Zoom In".into(),
                category: "View",
                shortcut: Some("Ctrl++".into()),
                action: Action::ZoomIn,
            },
        ];

        let hits = filter_palette_commands(&sample, "Zoom In");
        let ids: Vec<&str> = hits.iter().map(|c| c.id.as_str()).collect();
        assert_eq!(
            ids,
            vec!["exact", "prefix-1", "prefix-2", "substr-1", "multi-token"]
        );

        // Fallback category/shortcut matching still works and preserves order within tier.
        let zoom_hits = filter_palette_commands(&sample, "zoom");
        let zoom_ids: Vec<&str> = zoom_hits.iter().map(|c| c.id.as_str()).collect();
        assert_eq!(
            zoom_ids,
            vec![
                "prefix-1",
                "prefix-2",
                "exact",
                "multi-token",
                "substr-1",
                "fallback-cat"
            ]
        );
    }
}
