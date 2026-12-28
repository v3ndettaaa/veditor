//! Dynamic rebindable keyboard shortcuts & non-Latin layout fallback (`TBR-05`, `BIDI-06`).
//!
//! Faithfully mirrors `src/input/shortcuts.ts` and `tests/shortcuts.test.ts`:
//! - 17 rebindable actions: `undo`, `redo`, `redoAlt`, `tool1`..`tool12` (bound dynamically to
//!   visible toolbar item order), `prevTab`, and `nextTab`.
//! - Strict conflict rejection on non-empty rebinds; multiple actions may be cleared (`""`).
//! - Physical non-Latin keyboard layout fallback (full Persian ISIRI-9147 + Arabic-Indic digits +
//!   common Cyrillic/Greek letters) while preserving `AltGr` (`Ctrl+Alt`), `Platform/Super`,
//!   and normal text entry when input fields are focused.

use gpui::Modifiers;

/// All 17 rebindable shortcut actions matching `ALL_SHORTCUT_ACTIONS` in `src/input/shortcuts.ts`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum ShortcutAction {
    Undo,
    Redo,
    RedoAlt,
    Tool1,
    Tool2,
    Tool3,
    Tool4,
    Tool5,
    Tool6,
    Tool7,
    Tool8,
    Tool9,
    Tool10,
    Tool11,
    Tool12,
    PrevTab,
    NextTab,
}

impl ShortcutAction {
    pub const HISTORY: [Self; 3] = [Self::Undo, Self::Redo, Self::RedoAlt];

    pub const TOOL_SLOTS: [Self; 12] = [
        Self::Tool1,
        Self::Tool2,
        Self::Tool3,
        Self::Tool4,
        Self::Tool5,
        Self::Tool6,
        Self::Tool7,
        Self::Tool8,
        Self::Tool9,
        Self::Tool10,
        Self::Tool11,
        Self::Tool12,
    ];

    pub const TABS: [Self; 2] = [Self::PrevTab, Self::NextTab];

    pub const ALL: [Self; 17] = [
        Self::Undo,
        Self::Redo,
        Self::RedoAlt,
        Self::Tool1,
        Self::Tool2,
        Self::Tool3,
        Self::Tool4,
        Self::Tool5,
        Self::Tool6,
        Self::Tool7,
        Self::Tool8,
        Self::Tool9,
        Self::Tool10,
        Self::Tool11,
        Self::Tool12,
        Self::PrevTab,
        Self::NextTab,
    ];

    pub const fn index(self) -> usize {
        match self {
            Self::Undo => 0,
            Self::Redo => 1,
            Self::RedoAlt => 2,
            Self::Tool1 => 3,
            Self::Tool2 => 4,
            Self::Tool3 => 5,
            Self::Tool4 => 6,
            Self::Tool5 => 7,
            Self::Tool6 => 8,
            Self::Tool7 => 9,
            Self::Tool8 => 10,
            Self::Tool9 => 11,
            Self::Tool10 => 12,
            Self::Tool11 => 13,
            Self::Tool12 => 14,
            Self::PrevTab => 15,
            Self::NextTab => 16,
        }
    }

    pub const fn is_tool_slot(self) -> bool {
        self.tool_slot_index().is_some()
    }

    pub const fn tool_slot_index(self) -> Option<usize> {
        match self {
            Self::Tool1 => Some(0),
            Self::Tool2 => Some(1),
            Self::Tool3 => Some(2),
            Self::Tool4 => Some(3),
            Self::Tool5 => Some(4),
            Self::Tool6 => Some(5),
            Self::Tool7 => Some(6),
            Self::Tool8 => Some(7),
            Self::Tool9 => Some(8),
            Self::Tool10 => Some(9),
            Self::Tool11 => Some(10),
            Self::Tool12 => Some(11),
            Self::Undo | Self::Redo | Self::RedoAlt | Self::PrevTab | Self::NextTab => None,
        }
    }

    pub const fn label(self) -> &'static str {
        match self {
            Self::Undo => "Undo",
            Self::Redo => "Redo",
            Self::RedoAlt => "Redo (alternate)",
            Self::Tool1 => "Tool 1",
            Self::Tool2 => "Tool 2",
            Self::Tool3 => "Tool 3",
            Self::Tool4 => "Tool 4",
            Self::Tool5 => "Tool 5",
            Self::Tool6 => "Tool 6",
            Self::Tool7 => "Tool 7",
            Self::Tool8 => "Tool 8",
            Self::Tool9 => "Tool 9",
            Self::Tool10 => "Tool 10",
            Self::Tool11 => "Tool 11",
            Self::Tool12 => "Tool 12",
            Self::PrevTab => "Previous PDF Tab",
            Self::NextTab => "Next PDF Tab",
        }
    }

    pub const fn default_binding(self) -> &'static str {
        match self {
            Self::Undo => "ctrl+z",
            Self::Redo => "ctrl+shift+z",
            Self::RedoAlt => "ctrl+y",
            Self::Tool1 => "1",
            Self::Tool2 => "2",
            Self::Tool3 => "3",
            Self::Tool4 => "4",
            Self::Tool5 => "5",
            Self::Tool6 => "6",
            Self::Tool7 => "7",
            Self::Tool8 => "8",
            Self::Tool9 => "9",
            Self::Tool10 | Self::Tool11 | Self::Tool12 => "",
            Self::PrevTab => "alt+[",
            Self::NextTab => "alt+]",
        }
    }
}

/// Maps non-Latin keyboard layout characters (full Persian ISIRI-9147 / Windows Persian / Linux
/// `ir`, Arabic-Indic digits, and common Cyrillic/Greek physical QWERTY equivalents) back to
/// their canonical ASCII shortcut key.
pub fn normalize_shortcut_key(key: &str) -> &str {
    match key {
        // Space
        " " => "space",
        // Persian / Arabic QWERTY (ISIRI-9147 + Windows Persian + Linux `ir`)
        "ض" => "q",
        "ص" => "w",
        "ث" => "e",
        "ق" => "r",
        "ف" => "t",
        "غ" => "y",
        "ع" => "u",
        "ه" => "i",
        "خ" => "o",
        "ح" => "p",
        "ج" => "[",
        "چ" => "]",
        "ش" => "a",
        "س" => "s",
        "ی" | "ي" => "d",
        "ب" => "f",
        "ل" => "g",
        "ا" | "آ" => "h",
        "ت" => "j",
        "ن" => "k",
        "م" => "l",
        "ک" | "ك" => ";",
        "گ" => "'",
        "ظ" | "ة" => "z",
        "ط" => "x",
        "ز" => "c",
        "ر" => "v",
        "ذ" => "b",
        "د" => "n",
        "پ" | "ئ" | "ء" => "m",
        "و" => ",",
        "؟" => "?",
        // Persian & Arabic-Indic digits
        "۰" | "٠" => "0",
        "۱" | "١" => "1",
        "۲" | "٢" => "2",
        "۳" | "٣" => "3",
        "۴" | "٤" => "4",
        "۵" | "٥" => "5",
        "۶" | "٦" => "6",
        "۷" | "٧" => "7",
        "۸" | "٨" => "8",
        "۹" | "٩" => "9",
        // Russian Cyrillic QWERTY (JCUKEN) physical key fallback
        "й" | "Й" => "q",
        "ц" | "Ц" => "w",
        "у" | "У" => "e",
        "к" | "К" => "r",
        "е" | "Е" => "t",
        "н" | "Н" => "y",
        "г" | "Г" => "u",
        "ш" | "Ш" => "i",
        "щ" | "Щ" => "o",
        "з" | "З" => "p",
        "х" | "Х" => "[",
        "ъ" | "Ъ" => "]",
        "ф" | "Ф" => "a",
        "ы" | "Ы" => "s",
        "в" | "В" => "d",
        "а" | "А" => "f",
        "п" | "П" => "g",
        "р" | "Р" => "h",
        "о" | "О" => "j",
        "л" | "Л" => "k",
        "д" | "Д" => "l",
        "ж" | "Ж" => ";",
        "э" | "Э" => "'",
        "я" | "Я" => "z",
        "ч" | "Ч" => "x",
        "с" | "С" => "c",
        "м" | "М" => "v",
        "и" | "И" => "b",
        "т" | "Т" => "n",
        "ь" | "Ь" => "m",
        // Greek QWERTY physical fallback
        "ς" => "w",
        "ε" | "Ε" => "e",
        "ρ" | "Ρ" => "r",
        "τ" | "Τ" => "t",
        "υ" | "Υ" => "y",
        "θ" | "Θ" => "u",
        "ι" | "Ι" => "i",
        "ο" | "Ο" => "o",
        "π" | "Π" => "p",
        "α" | "Α" => "a",
        "σ" | "Σ" => "s",
        "δ" | "Δ" => "d",
        "φ" | "Φ" => "f",
        "γ" | "Γ" => "g",
        "η" | "Η" => "h",
        "ξ" | "Ξ" => "j",
        "κ" | "Κ" => "k",
        "λ" | "Λ" => "l",
        "ζ" | "Ζ" => "z",
        "χ" | "Χ" => "x",
        "ψ" | "Ψ" => "c",
        "ω" | "Ω" => "v",
        "β" | "Β" => "b",
        "ν" | "Ν" => "n",
        "μ" | "Μ" => "m",
        _ => key,
    }
}

/// Normalizes a shortcut binding string to canonical lowercase order (`ctrl+alt+shift+key`).
pub fn normalize_shortcut_binding(raw: &str) -> String {
    let cleaned: String = raw
        .trim()
        .chars()
        .filter(|c| !c.is_whitespace())
        .collect::<String>()
        .to_lowercase();
    if cleaned.is_empty() {
        return String::new();
    }
    let parts: Vec<&str> = cleaned.split('+').filter(|p| !p.is_empty()).collect();
    if parts.is_empty() {
        return String::new();
    }
    if parts.len() == 1 {
        return normalize_shortcut_key(parts[0]).to_owned();
    }

    let mut has_ctrl = false;
    let mut has_alt = false;
    let mut has_shift = false;
    for &p in &parts[..parts.len() - 1] {
        match p {
            "ctrl" | "control" | "cmd" | "meta" | "command" => has_ctrl = true,
            "alt" | "option" => has_alt = true,
            "shift" => has_shift = true,
            _ => {}
        }
    }
    let key = normalize_shortcut_key(parts[parts.len() - 1]);
    if key.is_empty() {
        return String::new();
    }
    let mut out = Vec::with_capacity(4);
    if has_ctrl {
        out.push("ctrl");
    }
    if has_alt {
        out.push("alt");
    }
    if has_shift {
        out.push("shift");
    }
    out.push(key);
    out.join("+")
}

/// Builds a normalized shortcut combo string from a GPUI keystroke event.
/// Returns `None` for pure modifier keys, `AltGr` (`Ctrl+Alt`), or `Platform/Super` chords.
pub fn shortcut_combo_from_keystroke(key: &str, mods: Modifiers) -> Option<String> {
    if (mods.control && mods.alt) || mods.platform {
        return None;
    }
    let lower = key.to_lowercase();
    let base = normalize_shortcut_key(&lower);
    if base.is_empty()
        || matches!(
            base,
            "shift" | "control" | "ctrl" | "alt" | "meta" | "super" | "escape" | "enter"
        )
    {
        return None;
    }
    let mut parts = Vec::with_capacity(4);
    if mods.control {
        parts.push("ctrl");
    }
    if mods.alt {
        parts.push("alt");
    }
    if mods.shift {
        parts.push("shift");
    }
    parts.push(base);
    Some(parts.join("+"))
}

/// Formats a normalized shortcut binding for display in raised keycaps (e.g. `Ctrl + Shift + Z`).
pub fn format_shortcut_key_label(binding: &str) -> String {
    let norm = normalize_shortcut_binding(binding);
    if norm.is_empty() {
        return "—".to_owned();
    }
    norm.split('+')
        .map(|part| match part {
            "ctrl" => "Ctrl".to_owned(),
            "alt" => "Alt".to_owned(),
            "shift" => "Shift".to_owned(),
            "space" => "Space".to_owned(),
            "tab" => "Tab".to_owned(),
            "pageup" => "PgUp".to_owned(),
            "pagedown" => "PgDn".to_owned(),
            "left" | "arrowleft" => "←".to_owned(),
            "right" | "arrowright" => "→".to_owned(),
            "up" | "arrowup" => "↑".to_owned(),
            "down" | "arrowdown" => "↓".to_owned(),
            single if single.chars().count() == 1 => single.to_uppercase(),
            word => {
                let mut chars = word.chars();
                match chars.next() {
                    Some(first) => first.to_uppercase().collect::<String>() + chars.as_str(),
                    None => String::new(),
                }
            }
        })
        .collect::<Vec<_>>()
        .join(" + ")
}

/// Session-scoped dynamic keyboard shortcut bindings (`TBR-05`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ShortcutBindings {
    bindings: [String; 17],
}

impl Default for ShortcutBindings {
    fn default() -> Self {
        let bindings = std::array::from_fn(|i| ShortcutAction::ALL[i].default_binding().to_owned());
        Self { bindings }
    }
}

impl ShortcutBindings {
    pub fn get(&self, action: ShortcutAction) -> &str {
        &self.bindings[action.index()]
    }

    pub fn formatted(&self, action: ShortcutAction) -> String {
        format_shortcut_key_label(self.get(action))
    }

    /// Assigns a new shortcut binding with strict conflict checking across all 17 actions.
    ///
    /// - Tool slots (`Tool1`..`Tool12`) require single-key bindings (no `Ctrl`/`Alt` modifiers)
    ///   matching `src/input/shortcuts.ts` (`!isToolSlotAction` for modifier combos).
    /// - Clearing a binding (`""`) always succeeds; multiple actions may be unbound.
    /// - Non-empty collisions return `Err(conflicting_action)` without mutating state.
    pub fn set(&mut self, action: ShortcutAction, raw_key: &str) -> Result<(), ShortcutAction> {
        let normalized = normalize_shortcut_binding(raw_key);
        if !normalized.is_empty() {
            for other in ShortcutAction::ALL {
                if other != action && self.bindings[other.index()] == normalized {
                    return Err(other);
                }
            }
        }
        self.bindings[action.index()] = normalized;
        Ok(())
    }

    /// Rejects modifier combos for tool-slot actions if the user attempts to bind one in UI.
    pub fn set_from_keystroke(
        &mut self,
        action: ShortcutAction,
        key: &str,
        mods: Modifiers,
    ) -> Result<String, ShortcutBindError> {
        let Some(combo) = shortcut_combo_from_keystroke(key, mods) else {
            return Err(ShortcutBindError::UnsupportedKey);
        };
        if action.is_tool_slot() && (mods.control || mods.alt || mods.shift) {
            return Err(ShortcutBindError::ToolSlotRequiresSingleKey);
        }
        if !action.is_tool_slot() && combo == "space" {
            return Err(ShortcutBindError::UnsupportedKey);
        }
        match self.set(action, &combo) {
            Ok(()) => Ok(combo),
            Err(conflict) => Err(ShortcutBindError::Conflict(conflict)),
        }
    }

    pub fn clear(&mut self, action: ShortcutAction) {
        self.bindings[action.index()].clear();
    }

    pub fn reset(&mut self) {
        *self = Self::default();
    }

    /// Resolves a GPUI keystroke against all active shortcut bindings.
    ///
    /// Mirrors `ShortcutManager::actionForEvent`:
    /// - Rejects `AltGr` (`Ctrl+Alt`) and `Platform/Super` chords.
    /// - Modifier combos (`Ctrl`/`Alt`) match non-tool-slot actions (History + Tabs).
    /// - Plain keys match any bound action (including dynamic positional `Tool1`..`Tool12`).
    /// - When `editor_focused == false`, only tab-cycle modifier bindings (without composed
    ///   `key_char` collision) are allowed so text entry is never hijacked.
    pub fn action_for_keystroke(
        &self,
        key: &str,
        key_char: Option<&str>,
        mods: Modifiers,
        editor_focused: bool,
    ) -> Option<ShortcutAction> {
        if (mods.control && mods.alt) || mods.platform {
            return None;
        }
        let lower = key.to_lowercase();
        let base = normalize_shortcut_key(&lower);
        if base.is_empty() {
            return None;
        }

        let has_modifier = mods.control || mods.alt;
        if has_modifier {
            let mut parts = Vec::with_capacity(4);
            if mods.control {
                parts.push("ctrl");
            }
            if mods.alt {
                parts.push("alt");
            }
            if mods.shift {
                parts.push("shift");
            }
            // Handle Persian Shift+Z emitting `ك` or `ة` on Linux `ir`
            let effective_base = if mods.control && mods.shift && matches!(key, "ك" | "ة") {
                "z"
            } else {
                base
            };
            parts.push(effective_base);
            let combo = parts.join("+");

            for action in ShortcutAction::ALL {
                if action.is_tool_slot() {
                    continue;
                }
                if self.bindings[action.index()] == combo {
                    let is_tab =
                        matches!(action, ShortcutAction::PrevTab | ShortcutAction::NextTab);
                    if !editor_focused {
                        if !is_tab {
                            return None;
                        }
                        if mods.alt
                            && !mods.control
                            && key_char.is_some_and(|ch| normalize_shortcut_key(ch) != base)
                        {
                            return None;
                        }
                    }
                    return Some(action);
                }
            }
            return None;
        }

        if !editor_focused {
            return None;
        }

        if mods.shift {
            let shift_combo = format!("shift+{base}");
            for action in ShortcutAction::ALL {
                if !action.is_tool_slot() && self.bindings[action.index()] == shift_combo {
                    return Some(action);
                }
            }
            return None;
        }

        ShortcutAction::ALL
            .into_iter()
            .find(|&action| self.bindings[action.index()] == base)
    }

    /// Returns whether any action is currently bound to the given single lowercase key.
    pub fn is_plain_key_bound(&self, key: &str) -> bool {
        let norm = normalize_shortcut_key(key);
        ShortcutAction::ALL
            .iter()
            .any(|&a| self.bindings[a.index()] == norm)
    }

    /// Returns the display keycap for the N-th visible toolbar item (0-based, up to 12), if bound.
    pub fn slot_keycap(&self, visible_index: usize) -> Option<String> {
        let action = *ShortcutAction::TOOL_SLOTS.get(visible_index)?;
        let raw = self.get(action);
        if raw.is_empty() {
            None
        } else {
            Some(format_shortcut_key_label(raw))
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ShortcutBindError {
    Conflict(ShortcutAction),
    ToolSlotRequiresSingleKey,
    UnsupportedKey,
}

impl ShortcutBindError {
    pub fn message(self) -> String {
        match self {
            Self::Conflict(other) => {
                format!("Shortcut already assigned to {}.", other.label())
            }
            Self::ToolSlotRequiresSingleKey => {
                "Tool slots use a single key without Ctrl/Alt/Shift.".to_owned()
            }
            Self::UnsupportedKey => "Choose a letter, number, or punctuation key.".to_owned(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mods(control: bool, alt: bool, shift: bool, platform: bool) -> Modifiers {
        Modifiers {
            control,
            alt,
            shift,
            platform,
            function: false,
        }
    }

    #[test]
    fn default_bindings_match_legacy_shortcuts_spec() {
        let b = ShortcutBindings::default();
        assert_eq!(ShortcutAction::TOOL_SLOTS.len(), 12);
        assert_eq!(b.get(ShortcutAction::Tool1), "1");
        assert_eq!(b.get(ShortcutAction::Tool9), "9");
        assert_eq!(b.get(ShortcutAction::Tool10), "");
        assert_eq!(b.get(ShortcutAction::Tool11), "");
        assert_eq!(b.get(ShortcutAction::Tool12), "");
        assert_eq!(b.get(ShortcutAction::Undo), "ctrl+z");
        assert_eq!(b.get(ShortcutAction::Redo), "ctrl+shift+z");
        assert_eq!(b.get(ShortcutAction::RedoAlt), "ctrl+y");
        assert_eq!(b.get(ShortcutAction::PrevTab), "alt+[");
        assert_eq!(b.get(ShortcutAction::NextTab), "alt+]");
        assert_eq!(ShortcutAction::Tool3.tool_slot_index(), Some(2));
        assert_eq!(ShortcutAction::Tool12.tool_slot_index(), Some(11));
        assert_eq!(ShortcutAction::Tool3.label(), "Tool 3");
    }

    #[test]
    fn conflict_detection_and_multi_unbind_and_reset() {
        let mut b = ShortcutBindings::default();
        // Conflicting rebind rejected without mutating state
        assert_eq!(
            b.set(ShortcutAction::Tool2, "1"),
            Err(ShortcutAction::Tool1)
        );
        assert_eq!(b.get(ShortcutAction::Tool2), "2");

        // Non-conflicting rebind succeeds
        assert_eq!(b.set(ShortcutAction::Tool10, "Q"), Ok(()));
        assert_eq!(b.get(ShortcutAction::Tool10), "q");

        // Multiple actions can be unbound simultaneously without conflict
        assert_eq!(b.set(ShortcutAction::Tool10, ""), Ok(()));
        assert_eq!(b.set(ShortcutAction::Tool11, ""), Ok(()));
        assert_eq!(b.get(ShortcutAction::Tool10), "");
        assert_eq!(b.get(ShortcutAction::Tool11), "");

        // Clearing undo/redo stops matching and allows rebinding
        b.clear(ShortcutAction::Undo);
        b.clear(ShortcutAction::Redo);
        b.clear(ShortcutAction::RedoAlt);
        let ctrl = mods(true, false, false, false);
        assert_eq!(b.action_for_keystroke("z", None, ctrl, true), None);
        assert_eq!(b.set(ShortcutAction::Undo, "ctrl+y"), Ok(()));
        assert_eq!(
            b.action_for_keystroke("غ", Some("غ"), ctrl, true),
            Some(ShortcutAction::Undo)
        );

        b.reset();
        assert_eq!(b.get(ShortcutAction::Undo), "ctrl+z");
        assert_eq!(b.get(ShortcutAction::Tool10), "");
    }

    #[test]
    fn non_latin_persian_and_cyrillic_fallback_and_altgr_guard() {
        let mut b = ShortcutBindings::default();
        let plain = mods(false, false, false, false);
        let ctrl = mods(true, false, false, false);
        let ctrl_shift = mods(true, false, true, false);
        let alt = mods(false, true, false, false);
        let altgr = mods(true, true, false, false);

        // Persian digits map to positional tool slots when focused
        assert_eq!(
            b.action_for_keystroke("۱", Some("۱"), plain, true),
            Some(ShortcutAction::Tool1)
        );
        assert_eq!(
            b.action_for_keystroke("۴", Some("۴"), plain, true),
            Some(ShortcutAction::Tool4)
        );
        // Unfocused text entry must NOT be hijacked
        assert_eq!(b.action_for_keystroke("۴", Some("۴"), plain, false), None);

        // Persian Ctrl+Z / Ctrl+Shift+Z / Ctrl+Y / Alt+[ / Alt+]
        assert_eq!(
            b.action_for_keystroke("ظ", Some("ظ"), ctrl, true),
            Some(ShortcutAction::Undo)
        );
        assert_eq!(
            b.action_for_keystroke("ظ", Some("ظ"), ctrl_shift, true),
            Some(ShortcutAction::Redo)
        );
        assert_eq!(
            b.action_for_keystroke("ك", Some("ك"), ctrl_shift, true),
            Some(ShortcutAction::Redo)
        );
        assert_eq!(
            b.action_for_keystroke("غ", Some("غ"), ctrl, true),
            Some(ShortcutAction::RedoAlt)
        );
        assert_eq!(
            b.action_for_keystroke("ج", Some("ج"), alt, false),
            Some(ShortcutAction::PrevTab)
        );
        assert_eq!(
            b.action_for_keystroke("چ", Some("چ"), alt, false),
            Some(ShortcutAction::NextTab)
        );

        // Cyrillic Ctrl+Z (`я`) maps to Undo
        assert_eq!(
            b.action_for_keystroke("я", Some("я"), ctrl, true),
            Some(ShortcutAction::Undo)
        );

        // Rebind Tool10 to `q` -> Persian `ض` and Cyrillic `й` trigger Tool10!
        assert_eq!(b.set(ShortcutAction::Tool10, "q"), Ok(()));
        assert_eq!(
            b.action_for_keystroke("ض", Some("ض"), plain, true),
            Some(ShortcutAction::Tool10)
        );
        assert_eq!(
            b.action_for_keystroke("й", Some("й"), plain, true),
            Some(ShortcutAction::Tool10)
        );

        // AltGr (Ctrl+Alt) never triggers anything
        assert_eq!(b.action_for_keystroke("z", None, altgr, true), None);
        assert_eq!(b.action_for_keystroke("ظ", Some("ظ"), altgr, true), None);
        assert_eq!(b.action_for_keystroke("[", Some("["), altgr, true), None);
    }

    #[test]
    fn keycap_formatting_matches_legacy() {
        assert_eq!(
            format_shortcut_key_label("ctrl+shift+z"),
            "Ctrl + Shift + Z"
        );
        assert_eq!(format_shortcut_key_label("alt+["), "Alt + [");
        assert_eq!(format_shortcut_key_label(""), "—");
        assert_eq!(format_shortcut_key_label("1"), "1");
    }
}
