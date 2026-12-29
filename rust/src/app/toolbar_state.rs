//! Toolbar customization, custom preset slots, stacking/grouping, and validated v1 JSON
//! Toolbar Profiles (`TBR-02`, `TBR-03`, `TBR-04`, `docs/toolbar-profiles.md`).
//!
//! Faithfully mirrors `src/core/toolbar-slots.ts`, `src/core/toolbar-groups.ts`, and
//! `src/core/toolbar-profiles.ts` with zero external JSON dependencies (`--locked` safe)
//! and **zero silent data loss** when importing valid v1 profiles that include tools or
//! presets not yet active in the current build.

use std::collections::{HashMap, HashSet};

use crate::app::{ShapeStyle, Tool};
use crate::ink::{
    EraserCursor, EraserMode, HighlighterBlendMode, HighlighterCursor, HighlighterTip, InkSettings,
    PenCursor, PenMode, PenModePreset, ShapeStrokeStyle, clamp_eraser_width,
    clamp_highlighter_opacity, clamp_highlighter_width, clamp_pen_opacity, clamp_pen_width,
};

pub const CUSTOM_SLOT_PREFIX: &str = "slot_";
pub const MAX_PROFILE_IMPORT_BYTES: usize = 1_000_000;
pub const MAX_PROFILE_NAME_CHARS: usize = 60;

/// Always-pinned navigation tools (`src/core/toolbar-profiles.ts`).
pub const PINNED_TOOLS: [&str; 2] = ["hand", "select"];

/// Selection variants anchored to the first toolbar group (`src/core/toolbar-groups.ts`).
pub const SELECTION_IDS: [&str; 3] = ["select", "lasso", "text-select"];

/// Full `v11.3.0` built-in toolbar ID catalog (`src/core/types.ts`).
pub const LEGACY_DEFAULT_TOOLBAR_ORDER: [&str; 22] = [
    "select",
    "lasso",
    "hand",
    "finger-draw",
    "pen",
    "highlighter",
    "eraser",
    "rectangle",
    "ellipse",
    "line",
    "arrow",
    "polygon",
    "text",
    "latex",
    "sticky-note",
    "link",
    "stamp",
    "measure-distance",
    "signature",
    "snapshot",
    "ruler",
    "scratchpad",
];

/// Full `v11.3.0` list of tools permitted to own `slot_*` custom presets (`src/core/toolbar-slots.ts`).
pub const LEGACY_CONFIGURABLE_CUSTOM_TOOLS: [&str; 12] = [
    "pen",
    "highlighter",
    "eraser",
    "rectangle",
    "ellipse",
    "line",
    "arrow",
    "polygon",
    "text",
    "sticky-note",
    "stamp",
    "measure-distance",
];

/// Built-in tools visible on the default toolbar (zero dead buttons for future tools).
pub const SUPPORTED_BUILTIN_TOOLS: [&str; 13] = [
    "hand",
    "select",
    "pen",
    "highlighter",
    "eraser",
    "rectangle",
    "ellipse",
    "line",
    "arrow",
    "polygon",
    "text",
    "sticky-note",
    "link",
];

/// Supported built-in tools hidden from the default toolbar (reachable via Tool Library `+`,
/// Command Palette, and Toolbar Profiles, matching `main`'s minimal default toolbar).
pub const DEFAULT_HIDDEN_SUPPORTED_BUILTIN_TOOLS: [&str; 1] = ["freeform-shape"];

/// Supported built-in favorites shown in the Tool Library (`+`).
pub const SUPPORTED_LIBRARY_TOOLS: [Tool; 12] = [
    Tool::Pen,
    Tool::Highlighter,
    Tool::Eraser,
    Tool::Rectangle,
    Tool::Ellipse,
    Tool::Line,
    Tool::Arrow,
    Tool::Polygon,
    Tool::FreeformShape,
    Tool::Text,
    Tool::StickyNote,
    Tool::Link,
];

/// Supported tools that allow unlimited independent custom preset slots in the current build.
pub const SUPPORTED_CONFIGURABLE_TOOLS: [Tool; 3] = [Tool::Pen, Tool::Highlighter, Tool::Eraser];

const PEN_COLOR_ROTATION: [u32; 7] = [
    0xef4444, 0x3b82f6, 0x10b981, 0xf59e0b, 0x8b5cf6, 0x000000, 0xec4899,
];
const HL_COLOR_ROTATION: [u32; 6] = [0xfef08a, 0x86efac, 0xf472b6, 0x7dd3fc, 0xfdba74, 0xd8b4fe];

pub fn tool_to_id(tool: Tool) -> &'static str {
    match tool {
        Tool::Hand => "hand",
        Tool::Select => "select",
        Tool::Lasso => "lasso",
        Tool::Pen => "pen",
        Tool::Highlighter => "highlighter",
        Tool::Eraser => "eraser",
        Tool::Rectangle => "rectangle",
        Tool::Ellipse => "ellipse",
        Tool::Line => "line",
        Tool::Arrow => "arrow",
        Tool::Polygon => "polygon",
        Tool::FreeformShape => "freeform-shape",
        Tool::Text => "text",
        Tool::StickyNote => "sticky-note",
        Tool::Link => "link",
    }
}

pub fn id_to_supported_tool(id: &str) -> Option<Tool> {
    match id {
        "hand" => Some(Tool::Hand),
        "select" => Some(Tool::Select),
        "lasso" => Some(Tool::Lasso),
        "pen" => Some(Tool::Pen),
        "highlighter" => Some(Tool::Highlighter),
        "eraser" => Some(Tool::Eraser),
        "rectangle" => Some(Tool::Rectangle),
        "ellipse" => Some(Tool::Ellipse),
        "line" => Some(Tool::Line),
        "arrow" => Some(Tool::Arrow),
        "polygon" => Some(Tool::Polygon),
        "freeform-shape" => Some(Tool::FreeformShape),
        "text" => Some(Tool::Text),
        "sticky-note" => Some(Tool::StickyNote),
        "link" => Some(Tool::Link),
        _ => None,
    }
}

pub fn tool_short_label(tool: Tool) -> &'static str {
    match tool {
        Tool::Hand => "Hand",
        Tool::Select => "Select",
        Tool::Lasso => "Lasso",
        Tool::Pen => "Pen",
        Tool::Highlighter => "Highlighter",
        Tool::Eraser => "Eraser",
        Tool::Rectangle => "Rectangle",
        Tool::Ellipse => "Ellipse",
        Tool::Line => "Line",
        Tool::Arrow => "Arrow",
        Tool::Polygon => "Polygon",
        Tool::FreeformShape => "Freeform Shape",
        Tool::Text => "Text",
        Tool::StickyNote => "Sticky Note",
        Tool::Link => "Link",
    }
}

pub fn tool_description(tool: Tool) -> &'static str {
    match tool {
        Tool::Hand => "Drag to pan the page",
        Tool::Select => {
            "Select & move annotations, drag marquee, Alt+drag lasso, or select PDF text"
        }
        Tool::Lasso => "Freehand lasso selection loop around annotations",
        Tool::Pen => "Freehand ink & calligraphy",
        Tool::Highlighter => "Translucent text emphasis",
        Tool::Eraser => "Stroke, object, or pixel erase",
        Tool::Rectangle => "Draw a rectangle",
        Tool::Ellipse => "Draw a ellipse",
        Tool::Line => "Draw a line",
        Tool::Arrow => "Draw a arrow",
        Tool::Polygon => "Draw a polygon",
        Tool::FreeformShape => "Freehand closed outline shape",
        Tool::Text => "Editable typed text box",
        Tool::StickyNote => "Expandable note",
        Tool::Link => "Link to a page or URL",
    }
}

pub fn is_valid_custom_slot_id(id: &str) -> bool {
    if !id.starts_with(CUSTOM_SLOT_PREFIX) {
        return false;
    }
    let rest = &id[CUSTOM_SLOT_PREFIX.len()..];
    !rest.is_empty()
        && rest
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

pub fn is_pinned_tool(id: &str) -> bool {
    PINNED_TOOLS.contains(&id)
}

pub fn is_selection_id(id: &str) -> bool {
    SELECTION_IDS.contains(&id)
}

/// Whether a toolbar item ID remains interactive on read-only tabs (`toolbar.ts`).
pub fn is_item_read_only_allowed(id: &str) -> bool {
    matches!(id, "hand" | "select" | "text-select")
}

pub fn is_supported_builtin(id: &str) -> bool {
    SUPPORTED_BUILTIN_TOOLS.contains(&id) || DEFAULT_HIDDEN_SUPPORTED_BUILTIN_TOOLS.contains(&id)
}

pub fn is_supported_configurable(tool: Tool) -> bool {
    SUPPORTED_CONFIGURABLE_TOOLS.contains(&tool)
}

pub fn is_legacy_builtin(id: &str) -> bool {
    LEGACY_DEFAULT_TOOLBAR_ORDER.contains(&id)
}

/// Validates and trims a toolbar profile name (`1..=60` characters, matching `profileName`).
pub fn validate_profile_name(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    let len = trimmed.chars().count();
    if trimmed.is_empty() || len > MAX_PROFILE_NAME_CHARS {
        return Err("Profile name must be 1 to 60 characters.".to_owned());
    }
    Ok(trimmed.to_owned())
}

/// Sanitizes a profile name into a safe export filename stem (`<name>.json`).
pub fn sanitize_profile_filename(name: &str) -> String {
    let stem: String = name
        .chars()
        .map(|c| {
            if c.is_alphanumeric() || c == '_' || c == '-' {
                c
            } else {
                '_'
            }
        })
        .collect();
    let trimmed = stem.trim_matches('_');
    if trimmed.is_empty() {
        "toolbar-profile.json".to_owned()
    } else {
        format!("{trimmed}.json")
    }
}

// ============================================================================
// Minimal, strict RFC 8259 JSON parser & pretty-printer (zero extra crates)
// ============================================================================

#[derive(Clone, Debug, PartialEq)]
pub enum JsonValue {
    Null,
    Bool(bool),
    Number(f64),
    String(String),
    Array(Vec<JsonValue>),
    Object(Vec<(String, JsonValue)>),
}

impl JsonValue {
    pub fn as_object(&self) -> Option<&[(String, JsonValue)]> {
        match self {
            Self::Object(entries) => Some(entries),
            _ => None,
        }
    }

    pub fn get(&self, key: &str) -> Option<&JsonValue> {
        self.as_object()?
            .iter()
            .rev()
            .find(|(k, _)| k == key)
            .map(|(_, v)| v)
    }

    pub fn as_str(&self) -> Option<&str> {
        match self {
            Self::String(s) => Some(s),
            _ => None,
        }
    }

    pub fn as_f64(&self) -> Option<f64> {
        match self {
            Self::Number(n) if n.is_finite() => Some(*n),
            _ => None,
        }
    }

    pub fn as_bool(&self) -> Option<bool> {
        match self {
            Self::Bool(b) => Some(*b),
            _ => None,
        }
    }

    pub fn as_array(&self) -> Option<&[JsonValue]> {
        match self {
            Self::Array(items) => Some(items),
            _ => None,
        }
    }
}

struct JsonParser<'a> {
    bytes: &'a [u8],
    pos: usize,
    depth: usize,
}

impl<'a> JsonParser<'a> {
    fn new(input: &'a str) -> Self {
        Self {
            bytes: input.as_bytes(),
            pos: 0,
            depth: 0,
        }
    }

    fn skip_ws(&mut self) {
        while self.pos < self.bytes.len()
            && matches!(self.bytes[self.pos], b' ' | b'\t' | b'\r' | b'\n')
        {
            self.pos += 1;
        }
    }

    fn peek(&self) -> Option<u8> {
        self.bytes.get(self.pos).copied()
    }

    fn parse_value(&mut self) -> Result<JsonValue, String> {
        self.skip_ws();
        let Some(b) = self.peek() else {
            return Err("Unexpected end of JSON".to_owned());
        };
        match b {
            b'n' => self.parse_literal(b"null", JsonValue::Null),
            b't' => self.parse_literal(b"true", JsonValue::Bool(true)),
            b'f' => self.parse_literal(b"false", JsonValue::Bool(false)),
            b'"' => self.parse_string().map(JsonValue::String),
            b'[' => self.parse_array(),
            b'{' => self.parse_object(),
            b'-' | b'0'..=b'9' => self.parse_number(),
            _ => Err("Unexpected token in JSON".to_owned()),
        }
    }

    fn parse_literal(&mut self, lit: &[u8], val: JsonValue) -> Result<JsonValue, String> {
        if self.bytes[self.pos..].starts_with(lit) {
            self.pos += lit.len();
            Ok(val)
        } else {
            Err("Invalid JSON literal".to_owned())
        }
    }

    fn parse_hex4(&mut self) -> Result<u16, String> {
        if self.pos + 4 > self.bytes.len() {
            return Err("Truncated unicode escape".to_owned());
        }
        let s = std::str::from_utf8(&self.bytes[self.pos..self.pos + 4])
            .map_err(|_| "Invalid unicode escape".to_owned())?;
        let val = u16::from_str_radix(s, 16).map_err(|_| "Invalid hex escape".to_owned())?;
        self.pos += 4;
        Ok(val)
    }

    fn parse_string(&mut self) -> Result<String, String> {
        if self.peek() != Some(b'"') {
            return Err("Expected '\"'".to_owned());
        }
        self.pos += 1;
        let mut out = String::new();
        while self.pos < self.bytes.len() {
            let b = self.bytes[self.pos];
            if b == b'"' {
                self.pos += 1;
                return Ok(out);
            }
            if b == b'\\' {
                self.pos += 1;
                let Some(esc) = self.peek() else {
                    return Err("Unterminated escape".to_owned());
                };
                self.pos += 1;
                match esc {
                    b'"' => out.push('"'),
                    b'\\' => out.push('\\'),
                    b'/' => out.push('/'),
                    b'b' => out.push('\u{0008}'),
                    b'f' => out.push('\u{000c}'),
                    b'n' => out.push('\n'),
                    b'r' => out.push('\r'),
                    b't' => out.push('\t'),
                    b'u' => {
                        let code = self.parse_hex4()?;
                        if (0xD800..=0xDBFF).contains(&code) {
                            if !self.bytes[self.pos..].starts_with(b"\\u") {
                                return Err("Lone high surrogate".to_owned());
                            }
                            self.pos += 2;
                            let low = self.parse_hex4()?;
                            if !(0xDC00..=0xDFFF).contains(&low) {
                                return Err("Invalid low surrogate".to_owned());
                            }
                            let cp =
                                0x10000 + (((code as u32 - 0xD800) << 10) | (low as u32 - 0xDC00));
                            let ch = char::from_u32(cp)
                                .ok_or_else(|| "Invalid surrogate scalar".to_owned())?;
                            out.push(ch);
                        } else if (0xDC00..=0xDFFF).contains(&code) {
                            return Err("Lone low surrogate".to_owned());
                        } else {
                            let ch = char::from_u32(code as u32)
                                .ok_or_else(|| "Invalid unicode scalar".to_owned())?;
                            out.push(ch);
                        }
                    }
                    _ => return Err("Unknown JSON escape".to_owned()),
                }
            } else if b < 0x20 {
                return Err("Unescaped control char in JSON string".to_owned());
            } else {
                // Consume valid UTF-8 chunk up to next `"` or `\` or control byte.
                let start = self.pos;
                while self.pos < self.bytes.len()
                    && self.bytes[self.pos] >= 0x20
                    && self.bytes[self.pos] != b'"'
                    && self.bytes[self.pos] != b'\\'
                {
                    self.pos += 1;
                }
                let slice = std::str::from_utf8(&self.bytes[start..self.pos])
                    .map_err(|_| "Invalid UTF-8 in JSON string".to_owned())?;
                out.push_str(slice);
            }
        }
        Err("Unterminated JSON string".to_owned())
    }

    fn parse_number(&mut self) -> Result<JsonValue, String> {
        let start = self.pos;
        if self.peek() == Some(b'-') {
            self.pos += 1;
        }
        match self.peek() {
            Some(b'0') => self.pos += 1,
            Some(b'1'..=b'9') => {
                while self.peek().is_some_and(|b| b.is_ascii_digit()) {
                    self.pos += 1;
                }
            }
            _ => return Err("Invalid JSON number".to_owned()),
        }
        if self.peek() == Some(b'.') {
            self.pos += 1;
            if !self.peek().is_some_and(|b| b.is_ascii_digit()) {
                return Err("Invalid fractional JSON number".to_owned());
            }
            while self.peek().is_some_and(|b| b.is_ascii_digit()) {
                self.pos += 1;
            }
        }
        if matches!(self.peek(), Some(b'e' | b'E')) {
            self.pos += 1;
            if matches!(self.peek(), Some(b'+' | b'-')) {
                self.pos += 1;
            }
            if !self.peek().is_some_and(|b| b.is_ascii_digit()) {
                return Err("Invalid exponent in JSON number".to_owned());
            }
            while self.peek().is_some_and(|b| b.is_ascii_digit()) {
                self.pos += 1;
            }
        }
        let text = std::str::from_utf8(&self.bytes[start..self.pos])
            .map_err(|_| "Invalid number UTF-8".to_owned())?;
        let num: f64 = text.parse().map_err(|_| "Invalid f64".to_owned())?;
        if !num.is_finite() {
            return Err("Non-finite JSON number".to_owned());
        }
        Ok(JsonValue::Number(num))
    }

    fn parse_array(&mut self) -> Result<JsonValue, String> {
        self.depth += 1;
        if self.depth > 64 {
            return Err("JSON nesting depth exceeded".to_owned());
        }
        self.pos += 1; // '['
        let mut items = Vec::new();
        self.skip_ws();
        if self.peek() == Some(b']') {
            self.pos += 1;
            self.depth -= 1;
            return Ok(JsonValue::Array(items));
        }
        loop {
            items.push(self.parse_value()?);
            self.skip_ws();
            match self.peek() {
                Some(b',') => self.pos += 1,
                Some(b']') => {
                    self.pos += 1;
                    self.depth -= 1;
                    return Ok(JsonValue::Array(items));
                }
                _ => return Err("Expected ',' or ']' in JSON array".to_owned()),
            }
        }
    }

    fn parse_object(&mut self) -> Result<JsonValue, String> {
        self.depth += 1;
        if self.depth > 64 {
            return Err("JSON nesting depth exceeded".to_owned());
        }
        self.pos += 1; // '{'
        let mut entries = Vec::new();
        self.skip_ws();
        if self.peek() == Some(b'}') {
            self.pos += 1;
            self.depth -= 1;
            return Ok(JsonValue::Object(entries));
        }
        loop {
            self.skip_ws();
            let key = self.parse_string()?;
            self.skip_ws();
            if self.peek() != Some(b':') {
                return Err("Expected ':' in JSON object".to_owned());
            }
            self.pos += 1;
            let value = self.parse_value()?;
            entries.push((key, value));
            self.skip_ws();
            match self.peek() {
                Some(b',') => self.pos += 1,
                Some(b'}') => {
                    self.pos += 1;
                    self.depth -= 1;
                    return Ok(JsonValue::Object(entries));
                }
                _ => return Err("Expected ',' or '}' in JSON object".to_owned()),
            }
        }
    }
}

pub fn parse_json(input: &str) -> Result<JsonValue, String> {
    let mut parser = JsonParser::new(input);
    let val = parser.parse_value()?;
    parser.skip_ws();
    if parser.pos != parser.bytes.len() {
        return Err("Trailing characters after JSON value".to_owned());
    }
    Ok(val)
}

fn push_json_string(out: &mut String, s: &str) {
    out.push('"');
    for ch in s.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\u{0008}' => out.push_str("\\b"),
            '\u{000c}' => out.push_str("\\f"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => {
                out.push_str(&format!("\\u{:04x}", c as u32));
            }
            c => out.push(c),
        }
    }
    out.push('"');
}

fn push_json_number(out: &mut String, n: f64) {
    if !n.is_finite() {
        out.push('0');
    } else if (n - n.round()).abs() < 1e-9 && n.abs() < 1e15 {
        out.push_str(&format!("{}", n.round() as i64));
    } else {
        // Trim floating-point noise like 0.30000001192092896 -> 0.3
        let rounded = (n * 10_000.0).round() / 10_000.0;
        let s = format!("{rounded}");
        out.push_str(&s);
    }
}

fn write_json_pretty(out: &mut String, val: &JsonValue, indent: usize) {
    match val {
        JsonValue::Null => out.push_str("null"),
        JsonValue::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
        JsonValue::Number(n) => push_json_number(out, *n),
        JsonValue::String(s) => push_json_string(out, s),
        JsonValue::Array(items) => {
            if items.is_empty() {
                out.push_str("[]");
                return;
            }
            out.push_str("[\n");
            let next_indent = indent + 2;
            for (i, item) in items.iter().enumerate() {
                for _ in 0..next_indent {
                    out.push(' ');
                }
                write_json_pretty(out, item, next_indent);
                if i + 1 < items.len() {
                    out.push(',');
                }
                out.push('\n');
            }
            for _ in 0..indent {
                out.push(' ');
            }
            out.push(']');
        }
        JsonValue::Object(entries) => {
            if entries.is_empty() {
                out.push_str("{}");
                return;
            }
            out.push_str("{\n");
            let next_indent = indent + 2;
            for (i, (k, v)) in entries.iter().enumerate() {
                for _ in 0..next_indent {
                    out.push(' ');
                }
                push_json_string(out, k);
                out.push_str(": ");
                write_json_pretty(out, v, next_indent);
                if i + 1 < entries.len() {
                    out.push(',');
                }
                out.push('\n');
            }
            for _ in 0..indent {
                out.push(' ');
            }
            out.push('}');
        }
    }
}

pub fn stringify_json_pretty(val: &JsonValue) -> String {
    let mut out = String::new();
    write_json_pretty(&mut out, val, 0);
    out
}

// ============================================================================
// Color & legacy setting validation (`src/core/toolbar-profiles.ts`)
// ============================================================================

/// Validates CSS color strings matching `/^(?:#[\da-f]{3,8}|transparent|rgba?\([\d.,%\s]+\))$/i`.
pub fn is_valid_css_color(s: &str) -> bool {
    if s.eq_ignore_ascii_case("transparent") {
        return true;
    }
    if let Some(hex) = s.strip_prefix('#') {
        return (3..=8).contains(&hex.len()) && hex.bytes().all(|b| b.is_ascii_hexdigit());
    }
    let lower = s.to_ascii_lowercase();
    let inner = if let Some(rest) = lower.strip_prefix("rgb(") {
        rest.strip_suffix(')')
    } else if let Some(rest) = lower.strip_prefix("rgba(") {
        rest.strip_suffix(')')
    } else {
        None
    };
    if let Some(body) = inner {
        return !body.is_empty()
            && body
                .bytes()
                .all(|b| b.is_ascii_digit() || matches!(b, b'.' | b',' | b'%' | b' ' | b'\t'));
    }
    false
}

/// Parses hex (`#rgb`, `#rgba`, `#rrggbb`, `#rrggbbaa`) or `rgb(...)`/`rgba(...)` into `0xRRGGBB`.
pub fn parse_css_color_rgb(s: &str) -> Option<u32> {
    if let Some(hex) = s.strip_prefix('#') {
        return match hex.len() {
            3 | 4 => {
                let r = u8::from_str_radix(&hex[0..1], 16).ok()? * 17;
                let g = u8::from_str_radix(&hex[1..2], 16).ok()? * 17;
                let b = u8::from_str_radix(&hex[2..3], 16).ok()? * 17;
                Some(((r as u32) << 16) | ((g as u32) << 8) | (b as u32))
            }
            6 | 8 => u32::from_str_radix(&hex[0..6], 16).ok(),
            _ => None,
        };
    }
    let lower = s.to_ascii_lowercase();
    let body = lower
        .strip_prefix("rgba(")
        .or_else(|| lower.strip_prefix("rgb("))?
        .strip_suffix(')')?;
    let nums: Vec<f32> = body
        .split([',', ' '])
        .filter(|p| !p.is_empty())
        .take(3)
        .filter_map(|p| p.trim_end_matches('%').parse::<f32>().ok())
        .collect();
    if nums.len() == 3 {
        let r = nums[0].round().clamp(0.0, 255.0) as u32;
        let g = nums[1].round().clamp(0.0, 255.0) as u32;
        let b = nums[2].round().clamp(0.0, 255.0) as u32;
        Some((r << 16) | (g << 8) | b)
    } else {
        None
    }
}

pub fn format_hex_rgb(color: u32) -> String {
    format!("#{:06x}", color & 0x00ff_ffff)
}

/// Exact `getToolSettingKeys` from `src/core/toolbar-slots.ts`.
pub fn legacy_tool_setting_keys(tool: &str) -> &'static [&'static str] {
    match tool {
        "pen" => &[
            "penColor",
            "penWidth",
            "penOpacity",
            "penMode",
            "penPresets",
            "drawingCursor",
        ],
        "highlighter" => &[
            "highlighterColor",
            "highlighterWidth",
            "highlighterOpacity",
            "highlighterBlendMode",
            "highlighterStraightLine",
            "highlighterPressureEnabled",
            "highlighterTipShape",
            "highlighterCursor",
        ],
        "eraser" => &["eraserMode", "eraserWidth", "eraserCursor"],
        "rectangle" => &[
            "shapeColor",
            "shapeFillColor",
            "shapeFillOpacity",
            "shapeWidth",
            "shapeOutline",
            "shapeHighlightMode",
            "shapeStyle",
            "shapeCornerRadius",
            "rectangleSquareMode",
        ],
        "polygon" | "freeform-shape" => &[
            "shapeColor",
            "shapeFillColor",
            "shapeFillOpacity",
            "shapeWidth",
            "shapeOutline",
            "shapeHighlightMode",
            "shapeStyle",
            "shapeCornerRadius",
        ],
        "ellipse" => &[
            "shapeColor",
            "shapeFillColor",
            "shapeFillOpacity",
            "shapeWidth",
            "shapeOutline",
            "shapeHighlightMode",
            "shapeStyle",
            "ellipseCircleMode",
        ],
        "line" | "arrow" => &["shapeColor", "shapeWidth", "shapeStyle"],
        "text" => &[
            "textColor",
            "textBgColor",
            "fontSize",
            "fontFamily",
            "textAlign",
        ],
        "sticky-note" => &[
            "noteColor",
            "noteTextColor",
            "noteFontSize",
            "noteAuthor",
            "fontFamily",
        ],
        "link" => &["linkColor", "linkStyle"],
        "stamp" => &["stampPreset"],
        "measure-distance" | "measure-area" | "measure-angle" => {
            &["measureMode", "measureUnit", "measureScale"]
        }
        _ => &[],
    }
}

fn legacy_choice_values(key: &str) -> Option<&'static [&'static str]> {
    match key {
        "drawingCursor" => Some(&["pen", "dot", "circle", "crosshair"]),
        "highlighterCursor" => Some(&["rectangle", "chisel", "circle", "crosshair", "dot"]),
        "highlighterBlendMode" => Some(&["multiply", "source-over"]),
        "highlighterTipShape" => Some(&["round", "chisel", "rectangle"]),
        "eraserCursor" => Some(&["circle", "dot", "crosshair", "eraser"]),
        "eraserMode" => Some(&["stroke", "object", "pixel"]),
        "shapeStyle" => Some(&["solid", "dotted", "dashed"]),
        "textAlign" => Some(&["left", "center", "right"]),
        "penMode" => Some(&["basic", "pressure", "calligraphy"]),
        "measureUnit" => Some(&["mm", "cm", "m", "in", "ft", "pt", "px"]),
        "measureMode" => Some(&["measure-distance", "measure-area", "measure-angle"]),
        _ => None,
    }
}

/// Exact `validSetting` check from `src/core/toolbar-profiles.ts`.
pub fn is_valid_legacy_setting(key: &str, value: &JsonValue) -> bool {
    if key == "penPresets" {
        let Some(entries) = value.as_object() else {
            return false;
        };
        return entries.iter().all(|(mode, preset)| {
            if !matches!(mode.as_str(), "basic" | "pressure" | "calligraphy") {
                return false;
            }
            let Some(p_entries) = preset.as_object() else {
                return false;
            };
            if p_entries.len() != 2 {
                return false;
            }
            let Some(w) = preset.get("width") else {
                return false;
            };
            let Some(op) = preset.get("opacity") else {
                return false;
            };
            is_valid_legacy_setting("penWidth", w) && is_valid_legacy_setting("penOpacity", op)
        });
    }
    if let Some(allowed) = legacy_choice_values(key) {
        return value.as_str().is_some_and(|s| allowed.contains(&s));
    }
    if key.ends_with("Opacity") {
        let min = if key == "penOpacity" { 0.05 } else { 0.0 };
        return value.as_f64().is_some_and(|n| (min..=1.0).contains(&n));
    }
    if key.ends_with("Width")
        || key.ends_with("Size")
        || key == "shapeCornerRadius"
        || key == "measureScale"
    {
        return value.as_f64().is_some_and(|n| {
            let low_ok = if key == "shapeCornerRadius" {
                n >= 0.0
            } else {
                n > 0.0
            };
            let high_ok = key == "measureScale" || n <= 1000.0;
            low_ok && high_ok
        });
    }
    if key.ends_with("Color") {
        return value.as_str().is_some_and(is_valid_css_color);
    }
    if matches!(key, "noteAuthor" | "stampPreset" | "fontFamily") {
        return value.as_str().is_some_and(|s| {
            s.chars().count() <= 200
                && !s
                    .chars()
                    .any(|c| matches!(c, '<' | '>' | '"' | ';' | '&' | '\\'))
        });
    }
    value.as_bool().is_some()
}

// ============================================================================
// Custom Toolbar Slots (`TBR-02`, `src/core/toolbar-slots.ts`)
// ============================================================================

#[derive(Clone, Debug, PartialEq)]
pub struct PenSlotPreset {
    pub color: u32,
    pub width: f32,
    pub opacity: f32,
    pub mode: PenMode,
    pub cursor: PenCursor,
    pub preset_basic: Option<PenModePreset>,
    pub preset_pressure: Option<PenModePreset>,
    pub preset_calligraphy: Option<PenModePreset>,
}

impl PenSlotPreset {
    pub fn from_ink(ink: &InkSettings) -> Self {
        Self {
            color: ink.pen_color & 0x00ff_ffff,
            width: ink.pen_width,
            opacity: ink.pen_opacity,
            mode: ink.pen_mode,
            cursor: ink.pen_cursor,
            preset_basic: ink.pen_preset_basic,
            preset_pressure: ink.pen_preset_pressure,
            preset_calligraphy: ink.pen_preset_calligraphy,
        }
    }

    pub fn apply_to_ink(&self, base: &InkSettings) -> InkSettings {
        let mut out = base.clone();
        out.pen_color = self.color & 0x00ff_ffff;
        out.pen_width = clamp_pen_width(self.width);
        out.pen_opacity = clamp_pen_opacity(self.opacity);
        out.pen_mode = self.mode;
        out.pen_cursor = self.cursor;
        out.pen_preset_basic = self.preset_basic;
        out.pen_preset_pressure = self.preset_pressure;
        out.pen_preset_calligraphy = self.preset_calligraphy;
        out
    }

    pub fn set_mode(&mut self, next: PenMode) {
        let mut tmp = self.apply_to_ink(&InkSettings::default());
        tmp.set_pen_mode(next);
        *self = Self::from_ink(&tmp);
    }

    fn to_json_entries(&self) -> Vec<(String, JsonValue)> {
        let mut entries = vec![
            (
                "penColor".into(),
                JsonValue::String(format_hex_rgb(self.color)),
            ),
            ("penWidth".into(), JsonValue::Number(self.width as f64)),
            ("penOpacity".into(), JsonValue::Number(self.opacity as f64)),
            (
                "penMode".into(),
                JsonValue::String(pen_mode_to_str(self.mode).into()),
            ),
            (
                "drawingCursor".into(),
                JsonValue::String(pen_cursor_to_str(self.cursor).into()),
            ),
        ];
        let mut presets = Vec::new();
        if let Some(p) = self.preset_basic {
            presets.push((
                "basic".into(),
                JsonValue::Object(vec![
                    ("width".into(), JsonValue::Number(p.width as f64)),
                    ("opacity".into(), JsonValue::Number(p.opacity as f64)),
                ]),
            ));
        }
        if let Some(p) = self.preset_pressure {
            presets.push((
                "pressure".into(),
                JsonValue::Object(vec![
                    ("width".into(), JsonValue::Number(p.width as f64)),
                    ("opacity".into(), JsonValue::Number(p.opacity as f64)),
                ]),
            ));
        }
        if let Some(p) = self.preset_calligraphy {
            presets.push((
                "calligraphy".into(),
                JsonValue::Object(vec![
                    ("width".into(), JsonValue::Number(p.width as f64)),
                    ("opacity".into(), JsonValue::Number(p.opacity as f64)),
                ]),
            ));
        }
        if !presets.is_empty() {
            entries.push(("penPresets".into(), JsonValue::Object(presets)));
        }
        entries
    }

    fn from_json_entries(entries: &[(String, JsonValue)], fallback: &InkSettings) -> Self {
        let mut out = Self::from_ink(fallback);
        for (k, v) in entries {
            match k.as_str() {
                "penColor" => {
                    if let Some(rgb) = v.as_str().and_then(parse_css_color_rgb) {
                        out.color = rgb;
                    }
                }
                "penWidth" => {
                    if let Some(n) = v.as_f64() {
                        out.width = clamp_pen_width(n as f32);
                    }
                }
                "penOpacity" => {
                    if let Some(n) = v.as_f64() {
                        out.opacity = clamp_pen_opacity(n as f32);
                    }
                }
                "penMode" => {
                    if let Some(m) = v.as_str().and_then(str_to_pen_mode) {
                        out.mode = m;
                    }
                }
                "drawingCursor" => {
                    if let Some(c) = v.as_str().and_then(str_to_pen_cursor) {
                        out.cursor = c;
                    }
                }
                "penPresets" => {
                    if let Some(p_entries) = v.as_object() {
                        for (mode_key, pv) in p_entries {
                            let Some(w) = pv.get("width").and_then(JsonValue::as_f64) else {
                                continue;
                            };
                            let Some(op) = pv.get("opacity").and_then(JsonValue::as_f64) else {
                                continue;
                            };
                            let preset = PenModePreset {
                                width: clamp_pen_width(w as f32),
                                opacity: clamp_pen_opacity(op as f32),
                            };
                            match mode_key.as_str() {
                                "basic" => out.preset_basic = Some(preset),
                                "pressure" => out.preset_pressure = Some(preset),
                                "calligraphy" => out.preset_calligraphy = Some(preset),
                                _ => {}
                            }
                        }
                    }
                }
                _ => {}
            }
        }
        out
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct HighlighterSlotPreset {
    pub color: u32,
    pub width: f32,
    pub opacity: f32,
    pub tip: HighlighterTip,
    pub blend_mode: HighlighterBlendMode,
    pub straight_line: bool,
    pub pressure_enabled: bool,
    pub cursor: HighlighterCursor,
}

impl HighlighterSlotPreset {
    pub fn from_ink(ink: &InkSettings) -> Self {
        Self {
            color: ink.highlighter_color & 0x00ff_ffff,
            width: ink.highlighter_width,
            opacity: ink.highlighter_opacity,
            tip: ink.highlighter_tip,
            blend_mode: ink.highlighter_blend_mode,
            straight_line: ink.highlighter_straight_line,
            pressure_enabled: ink.highlighter_pressure_enabled,
            cursor: ink.highlighter_cursor,
        }
    }

    pub fn apply_to_ink(&self, base: &InkSettings) -> InkSettings {
        let mut out = base.clone();
        out.highlighter_color = self.color & 0x00ff_ffff;
        out.highlighter_width = clamp_highlighter_width(self.width);
        out.highlighter_opacity = clamp_highlighter_opacity(self.opacity);
        out.highlighter_tip = self.tip;
        out.highlighter_blend_mode = self.blend_mode;
        out.highlighter_straight_line = self.straight_line;
        out.highlighter_pressure_enabled = self.pressure_enabled;
        out.highlighter_cursor = self.cursor;
        out
    }

    fn to_json_entries(&self) -> Vec<(String, JsonValue)> {
        vec![
            (
                "highlighterColor".into(),
                JsonValue::String(format_hex_rgb(self.color)),
            ),
            (
                "highlighterWidth".into(),
                JsonValue::Number(self.width as f64),
            ),
            (
                "highlighterOpacity".into(),
                JsonValue::Number(self.opacity as f64),
            ),
            (
                "highlighterBlendMode".into(),
                JsonValue::String(hl_blend_to_str(self.blend_mode).into()),
            ),
            (
                "highlighterStraightLine".into(),
                JsonValue::Bool(self.straight_line),
            ),
            (
                "highlighterPressureEnabled".into(),
                JsonValue::Bool(self.pressure_enabled),
            ),
            (
                "highlighterTipShape".into(),
                JsonValue::String(hl_tip_to_str(self.tip).into()),
            ),
            (
                "highlighterCursor".into(),
                JsonValue::String(hl_cursor_to_str(self.cursor).into()),
            ),
        ]
    }

    fn from_json_entries(entries: &[(String, JsonValue)], fallback: &InkSettings) -> Self {
        let mut out = Self::from_ink(fallback);
        for (k, v) in entries {
            match k.as_str() {
                "highlighterColor" => {
                    if let Some(rgb) = v.as_str().and_then(parse_css_color_rgb) {
                        out.color = rgb;
                    }
                }
                "highlighterWidth" => {
                    if let Some(n) = v.as_f64() {
                        out.width = clamp_highlighter_width(n as f32);
                    }
                }
                "highlighterOpacity" => {
                    if let Some(n) = v.as_f64() {
                        out.opacity = clamp_highlighter_opacity(n as f32);
                    }
                }
                "highlighterBlendMode" => {
                    if let Some(m) = v.as_str().and_then(str_to_hl_blend) {
                        out.blend_mode = m;
                    }
                }
                "highlighterStraightLine" => {
                    if let Some(b) = v.as_bool() {
                        out.straight_line = b;
                    }
                }
                "highlighterPressureEnabled" => {
                    if let Some(b) = v.as_bool() {
                        out.pressure_enabled = b;
                    }
                }
                "highlighterTipShape" => {
                    if let Some(t) = v.as_str().and_then(str_to_hl_tip) {
                        out.tip = t;
                    }
                }
                "highlighterCursor" => {
                    if let Some(c) = v.as_str().and_then(str_to_hl_cursor) {
                        out.cursor = c;
                    }
                }
                _ => {}
            }
        }
        out
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct EraserSlotPreset {
    pub mode: EraserMode,
    pub width: f32,
    pub cursor: EraserCursor,
}

impl EraserSlotPreset {
    pub fn from_ink(ink: &InkSettings) -> Self {
        Self {
            mode: ink.eraser_mode,
            width: ink.eraser_width,
            cursor: ink.eraser_cursor,
        }
    }

    pub fn apply_to_ink(&self, base: &InkSettings) -> InkSettings {
        let mut out = base.clone();
        out.eraser_mode = self.mode;
        out.eraser_width = clamp_eraser_width(self.width);
        out.eraser_cursor = self.cursor;
        out
    }

    fn to_json_entries(&self) -> Vec<(String, JsonValue)> {
        vec![
            (
                "eraserMode".into(),
                JsonValue::String(eraser_mode_to_str(self.mode).into()),
            ),
            ("eraserWidth".into(), JsonValue::Number(self.width as f64)),
            (
                "eraserCursor".into(),
                JsonValue::String(eraser_cursor_to_str(self.cursor).into()),
            ),
        ]
    }

    fn from_json_entries(entries: &[(String, JsonValue)], fallback: &InkSettings) -> Self {
        let mut out = Self::from_ink(fallback);
        for (k, v) in entries {
            match k.as_str() {
                "eraserMode" => {
                    if let Some(m) = v.as_str().and_then(str_to_eraser_mode) {
                        out.mode = m;
                    }
                }
                "eraserWidth" => {
                    if let Some(n) = v.as_f64() {
                        out.width = clamp_eraser_width(n as f32);
                    }
                }
                "eraserCursor" => {
                    if let Some(c) = v.as_str().and_then(str_to_eraser_cursor) {
                        out.cursor = c;
                    }
                }
                _ => {}
            }
        }
        out
    }
}

/// Parses validated legacy v1 shape custom-slot JSON settings (`shapeColor`,
/// `shapeFillColor`, `shapeFillOpacity`, `shapeWidth`, `shapeOutline`,
/// `shapeHighlightMode`, `shapeStyle`, `shapeCornerRadius`) into a sanitized
/// [`ShapeStyle`] scoped to `tool`.
pub fn parse_shape_style_from_slot_settings(
    tool: Tool,
    entries: &[(String, JsonValue)],
) -> ShapeStyle {
    let mut style = ShapeStyle::default();
    let mut explicit_outline: Option<bool> = None;
    let mut explicit_highlight: Option<bool> = None;
    let mut explicit_fill_opacity: Option<f32> = None;

    for (k, v) in entries {
        match k.as_str() {
            "shapeColor" => {
                if let Some(rgb) = v.as_str().and_then(parse_css_color_rgb) {
                    style.set_color(rgb);
                }
            }
            "shapeWidth" => {
                if let Some(n) = v.as_f64() {
                    style.set_width(n as f32);
                }
            }
            "shapeFillColor" => {
                if let Some(s) = v.as_str() {
                    if s.eq_ignore_ascii_case("transparent") {
                        style.paint.fill_color = None;
                    } else if let Some(rgb) = parse_css_color_rgb(s) {
                        style.paint.fill_color = Some(rgb);
                    }
                }
            }
            "shapeFillOpacity" => {
                if let Some(n) = v.as_f64() {
                    explicit_fill_opacity = Some((n as f32).clamp(0.0, 1.0));
                }
            }
            "shapeCornerRadius" => {
                if let Some(n) = v.as_f64() {
                    style.set_corner_radius(n as f32);
                }
            }
            "shapeStyle" => {
                if let Some(st) = v.as_str().and_then(ShapeStrokeStyle::parse_str) {
                    style.set_stroke_style(st);
                }
            }
            "shapeOutline" => {
                if let Some(b) = v.as_bool() {
                    explicit_outline = Some(b);
                }
            }
            "shapeHighlightMode" => {
                if let Some(b) = v.as_bool() {
                    explicit_highlight = Some(b);
                }
            }
            _ => {}
        }
    }

    if let Some(op) = explicit_fill_opacity {
        style.paint.fill_opacity = op;
    }
    if explicit_highlight == Some(true) {
        style.set_highlight_mode(true);
    } else if let Some(outline) = explicit_outline {
        style.paint.highlight_mode = false;
        style.paint.outline = outline;
    }

    style.sanitized_for_tool(tool)
}

#[derive(Clone, Debug, PartialEq)]
pub enum SlotPreset {
    Pen(PenSlotPreset),
    Highlighter(HighlighterSlotPreset),
    Eraser(EraserSlotPreset),
    /// Preserved validated legacy slot (`rectangle`, `ellipse`, `line`, `arrow`, `polygon`,
    /// `text`, `sticky-note`, `stamp`, `measure-distance`) kept losslessly for JSON round-trip.
    Preserved {
        settings: Vec<(String, JsonValue)>,
        options: Option<Vec<(String, bool)>>,
    },
}

impl SlotPreset {
    pub fn for_supported_tool(tool: Tool, ink: &InkSettings) -> Option<Self> {
        match tool {
            Tool::Pen => Some(Self::Pen(PenSlotPreset::from_ink(ink))),
            Tool::Highlighter => Some(Self::Highlighter(HighlighterSlotPreset::from_ink(ink))),
            Tool::Eraser => Some(Self::Eraser(EraserSlotPreset::from_ink(ink))),
            _ => None,
        }
    }

    pub fn apply_to_ink(&self, base: &InkSettings) -> InkSettings {
        match self {
            Self::Pen(p) => p.apply_to_ink(base),
            Self::Highlighter(h) => h.apply_to_ink(base),
            Self::Eraser(e) => e.apply_to_ink(base),
            Self::Preserved { .. } => base.clone(),
        }
    }

    pub fn update_from_ink(&mut self, ink: &InkSettings) {
        match self {
            Self::Pen(p) => *p = PenSlotPreset::from_ink(ink),
            Self::Highlighter(h) => *h = HighlighterSlotPreset::from_ink(ink),
            Self::Eraser(e) => *e = EraserSlotPreset::from_ink(ink),
            Self::Preserved { .. } => {}
        }
    }
}

/// An independent customizable toolbar preset slot (`slot_*`, `TBR-02`).
#[derive(Clone, Debug, PartialEq)]
pub struct CustomToolbarSlot {
    pub id: String,
    pub tool_id: String,
    pub label: String,
    pub preset: SlotPreset,
    pub created_at: u64,
}

impl CustomToolbarSlot {
    pub fn supported_tool(&self) -> Option<Tool> {
        match self.preset {
            SlotPreset::Pen(_) => Some(Tool::Pen),
            SlotPreset::Highlighter(_) => Some(Tool::Highlighter),
            SlotPreset::Eraser(_) => Some(Tool::Eraser),
            SlotPreset::Preserved { .. } => None,
        }
    }

    pub fn is_supported(&self) -> bool {
        self.supported_tool().is_some()
    }

    pub fn primary_color(&self) -> Option<u32> {
        match &self.preset {
            SlotPreset::Pen(p) => Some(p.color),
            SlotPreset::Highlighter(h) => Some(h.color),
            SlotPreset::Eraser(_) => None,
            SlotPreset::Preserved { settings, .. } => {
                if let Some(tool) = id_to_supported_tool(&self.tool_id).filter(|t| t.is_shape()) {
                    let style = parse_shape_style_from_slot_settings(tool, settings);
                    if !style.paint.outline || style.paint.highlight_mode {
                        return style.paint.fill_color.or(Some(style.color));
                    }
                    return Some(style.color);
                }
                settings
                    .iter()
                    .find(|(k, _)| matches!(k.as_str(), "textColor" | "noteColor" | "linkColor"))
                    .and_then(|(_, v)| v.as_str())
                    .and_then(parse_css_color_rgb)
            }
        }
    }

    pub fn micro_badge(&self) -> Option<String> {
        match &self.preset {
            SlotPreset::Pen(p) => Some(format_compact_num(p.width)),
            SlotPreset::Highlighter(h) => Some(format_compact_num(h.width)),
            SlotPreset::Eraser(e) => Some(format_compact_num(e.width)),
            SlotPreset::Preserved { .. } => None,
        }
    }

    pub fn summary(&self) -> String {
        match &self.preset {
            SlotPreset::Pen(p) => format!(
                "{} · {}px · {}",
                p.mode.label(),
                format_compact_num(p.width),
                format_hex_rgb(p.color).to_uppercase()
            ),
            SlotPreset::Highlighter(h) => format!(
                "{} · {}px · {}% · {}",
                h.tip.label(),
                format_compact_num(h.width),
                (h.opacity * 100.0).round() as u32,
                format_hex_rgb(h.color).to_uppercase()
            ),
            SlotPreset::Eraser(e) => {
                format!("{} · {}px", e.mode.label(), format_compact_num(e.width))
            }
            SlotPreset::Preserved { .. } => format!("Preserved ({})", self.tool_id),
        }
    }

    pub fn display_name(&self, all_slots: &[CustomToolbarSlot]) -> String {
        let trimmed = self.label.trim();
        if !trimmed.is_empty() {
            return trimmed.to_owned();
        }
        let base = self
            .supported_tool()
            .map(tool_short_label)
            .unwrap_or(&self.tool_id);
        let ordinal = all_slots
            .iter()
            .filter(|s| s.tool_id == self.tool_id)
            .position(|s| s.id == self.id)
            .map(|idx| idx + 2)
            .unwrap_or(2);
        format!("{base} {ordinal}")
    }

    fn to_json(&self) -> JsonValue {
        let (settings_entries, options_entries) = match &self.preset {
            SlotPreset::Pen(p) => (p.to_json_entries(), None),
            SlotPreset::Highlighter(h) => (h.to_json_entries(), None),
            SlotPreset::Eraser(e) => (e.to_json_entries(), None),
            SlotPreset::Preserved { settings, options } => (settings.clone(), options.clone()),
        };
        let mut obj = vec![
            ("id".into(), JsonValue::String(self.id.clone())),
            ("tool".into(), JsonValue::String(self.tool_id.clone())),
            ("label".into(), JsonValue::String(self.label.clone())),
            ("settings".into(), JsonValue::Object(settings_entries)),
        ];
        if let Some(opts) = options_entries {
            obj.push((
                "options".into(),
                JsonValue::Object(
                    opts.into_iter()
                        .map(|(k, v)| (k, JsonValue::Bool(v)))
                        .collect(),
                ),
            ));
        }
        obj.push((
            "createdAt".into(),
            JsonValue::Number(self.created_at as f64),
        ));
        JsonValue::Object(obj)
    }
}

fn format_compact_num(v: f32) -> String {
    let r = (v * 10.0).round() / 10.0;
    if r.fract().abs() < 0.05 {
        format!("{}", r.round() as i32)
    } else {
        format!("{r:.1}")
    }
}

/// Suggests the next distinct swatch color when creating another custom preset slot
/// (matching `suggestNextColorForTool` in `src/core/toolbar-slots.ts`).
pub fn suggest_next_color_for_tool(
    tool: Tool,
    existing_slots: &[CustomToolbarSlot],
    current_base_color: u32,
) -> Option<u32> {
    let palette: &[u32] = match tool {
        Tool::Pen => &PEN_COLOR_ROTATION,
        Tool::Highlighter => &HL_COLOR_ROTATION,
        _ => return None,
    };
    let mut used = HashSet::new();
    used.insert(current_base_color & 0x00ff_ffff);
    let tid = tool_to_id(tool);
    for slot in existing_slots {
        if slot.tool_id == tid
            && let Some(c) = slot.primary_color()
        {
            used.insert(c & 0x00ff_ffff);
        }
    }
    if let Some(&fresh) = palette.iter().find(|&&c| !used.contains(&c)) {
        return Some(fresh);
    }
    let count = existing_slots.iter().filter(|s| s.tool_id == tid).count();
    Some(palette[count % palette.len()])
}

fn pen_mode_to_str(m: PenMode) -> &'static str {
    match m {
        PenMode::Basic => "basic",
        PenMode::Pressure => "pressure",
        PenMode::Calligraphy => "calligraphy",
    }
}

fn str_to_pen_mode(s: &str) -> Option<PenMode> {
    match s {
        "basic" => Some(PenMode::Basic),
        "pressure" => Some(PenMode::Pressure),
        "calligraphy" => Some(PenMode::Calligraphy),
        _ => None,
    }
}

fn pen_cursor_to_str(c: PenCursor) -> &'static str {
    match c {
        PenCursor::Pen => "pen",
        PenCursor::Dot => "dot",
        PenCursor::Circle => "circle",
        PenCursor::Crosshair => "crosshair",
    }
}

fn str_to_pen_cursor(s: &str) -> Option<PenCursor> {
    match s {
        "pen" => Some(PenCursor::Pen),
        "dot" => Some(PenCursor::Dot),
        "circle" => Some(PenCursor::Circle),
        "crosshair" => Some(PenCursor::Crosshair),
        _ => None,
    }
}

fn hl_tip_to_str(t: HighlighterTip) -> &'static str {
    match t {
        HighlighterTip::Round => "round",
        HighlighterTip::Chisel => "chisel",
        HighlighterTip::Rectangle => "rectangle",
    }
}

fn str_to_hl_tip(s: &str) -> Option<HighlighterTip> {
    match s {
        "round" => Some(HighlighterTip::Round),
        "chisel" => Some(HighlighterTip::Chisel),
        "rectangle" => Some(HighlighterTip::Rectangle),
        _ => None,
    }
}

fn hl_blend_to_str(b: HighlighterBlendMode) -> &'static str {
    match b {
        HighlighterBlendMode::Multiply => "multiply",
        HighlighterBlendMode::SourceOver => "source-over",
    }
}

fn str_to_hl_blend(s: &str) -> Option<HighlighterBlendMode> {
    match s {
        "multiply" => Some(HighlighterBlendMode::Multiply),
        "source-over" => Some(HighlighterBlendMode::SourceOver),
        _ => None,
    }
}

fn hl_cursor_to_str(c: HighlighterCursor) -> &'static str {
    match c {
        HighlighterCursor::Rectangle => "rectangle",
        HighlighterCursor::Chisel => "chisel",
        HighlighterCursor::Circle => "circle",
        HighlighterCursor::Crosshair => "crosshair",
        HighlighterCursor::Dot => "dot",
    }
}

fn str_to_hl_cursor(s: &str) -> Option<HighlighterCursor> {
    match s {
        "rectangle" => Some(HighlighterCursor::Rectangle),
        "chisel" => Some(HighlighterCursor::Chisel),
        "circle" => Some(HighlighterCursor::Circle),
        "crosshair" => Some(HighlighterCursor::Crosshair),
        "dot" => Some(HighlighterCursor::Dot),
        _ => None,
    }
}

fn eraser_mode_to_str(m: EraserMode) -> &'static str {
    match m {
        EraserMode::Stroke => "stroke",
        EraserMode::Object => "object",
        EraserMode::Pixel => "pixel",
    }
}

fn str_to_eraser_mode(s: &str) -> Option<EraserMode> {
    match s {
        "stroke" => Some(EraserMode::Stroke),
        "object" => Some(EraserMode::Object),
        "pixel" => Some(EraserMode::Pixel),
        _ => None,
    }
}

fn eraser_cursor_to_str(c: EraserCursor) -> &'static str {
    match c {
        EraserCursor::Circle => "circle",
        EraserCursor::Dot => "dot",
        EraserCursor::Crosshair => "crosshair",
        EraserCursor::Eraser => "eraser",
    }
}

fn str_to_eraser_cursor(s: &str) -> Option<EraserCursor> {
    match s {
        "circle" => Some(EraserCursor::Circle),
        "dot" => Some(EraserCursor::Dot),
        "crosshair" => Some(EraserCursor::Crosshair),
        "eraser" => Some(EraserCursor::Eraser),
        _ => None,
    }
}

// ============================================================================
// Toolbar Grouping / Stacking (`TBR-03`, exact port of `src/core/toolbar-groups.ts`)
// ============================================================================

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum GroupMoveAction {
    Before,
    After,
    Join,
    End,
}

/// Normalizes (or strictly validates) toolbar stacks (`src/core/toolbar-groups.ts`).
///
/// The first group is always anchored at `"select"` with any unassigned selection variants.
/// `"hand"` never enters groups.
pub fn normalize_toolbar_groups(
    ids: &[String],
    raw: Option<&[Vec<String>]>,
    strict: bool,
) -> Result<Vec<Vec<String>>, String> {
    let mut remaining_order: Vec<String> = Vec::with_capacity(SELECTION_IDS.len() + ids.len());
    let mut remaining: HashSet<String> = HashSet::new();
    for &sel in &SELECTION_IDS {
        let s = sel.to_owned();
        if remaining.insert(s.clone()) {
            remaining_order.push(s);
        }
    }
    for id in ids {
        if id == "hand" {
            continue;
        }
        if remaining.insert(id.clone()) {
            remaining_order.push(id.clone());
        }
    }
    remaining.remove("hand");

    let default_raw = [SELECTION_IDS
        .iter()
        .map(|s| (*s).to_owned())
        .collect::<Vec<_>>()];
    let source_groups: &[Vec<String>] = raw.unwrap_or(&default_raw);
    let mut groups: Vec<Vec<String>> = Vec::new();
    for group in source_groups {
        if group.is_empty() {
            if strict {
                return Err("Invalid empty toolbar group".to_owned());
            }
            continue;
        }
        let mut valid = Vec::with_capacity(group.len());
        for id in group {
            if remaining.remove(id) {
                valid.push(id.clone());
            } else if strict {
                return Err(format!("Unknown or duplicate toolbar group member '{id}'"));
            }
        }
        if !valid.is_empty() {
            groups.push(valid);
        }
    }

    let select_idx = groups.iter().position(|g| g.iter().any(|x| x == "select"));
    let mut nav = match select_idx {
        Some(ix) => groups.remove(ix),
        None => vec!["select".to_owned()],
    };
    for &sel in &SELECTION_IDS {
        if !nav.iter().any(|x| x == sel) && remaining.remove(sel) {
            nav.push(sel.to_owned());
        }
    }
    for id in remaining_order {
        if !is_selection_id(&id) && remaining.remove(&id) {
            groups.push(vec![id]);
        }
    }

    let mut anchored_nav = Vec::with_capacity(nav.len());
    anchored_nav.push("select".to_owned());
    for id in nav {
        if id != "select" {
            anchored_nav.push(id);
        }
    }
    let mut result = Vec::with_capacity(groups.len() + 1);
    result.push(anchored_nav);
    result.extend(groups);
    Ok(result)
}

/// Exact port of `moveGroup` in `src/core/toolbar-groups.ts`.
pub fn move_toolbar_group(
    groups: &[Vec<String>],
    id: &str,
    target: &str,
    action: GroupMoveAction,
    single: bool,
) -> Vec<Vec<String>> {
    let source_idx = groups.iter().position(|g| g.iter().any(|x| x == id));
    let dest_idx = groups.iter().position(|g| g.iter().any(|x| x == target));
    let Some(s_idx) = source_idx else {
        return groups.to_vec();
    };
    if id == "select"
        || (dest_idx.is_none() && action != GroupMoveAction::End)
        || (dest_idx == Some(s_idx) && !single)
        || id == target
    {
        return groups.to_vec();
    }
    let source = &groups[s_idx];
    let moving: Vec<String> = if single || source.iter().any(|x| x == "select") {
        vec![id.to_owned()]
    } else {
        source.clone()
    };
    let moving_set: HashSet<&str> = moving.iter().map(String::as_str).collect();
    let mut next: Vec<Vec<String>> = groups
        .iter()
        .map(|g| {
            g.iter()
                .filter(|t| !moving_set.contains(t.as_str()))
                .cloned()
                .collect::<Vec<_>>()
        })
        .filter(|g| !g.is_empty())
        .collect();

    if action == GroupMoveAction::End {
        next.push(moving);
        return next;
    }

    let Some(index) = next.iter().position(|g| g.iter().any(|x| x == target)) else {
        return groups.to_vec();
    };
    match action {
        GroupMoveAction::Join => next[index].extend(moving),
        GroupMoveAction::Before => {
            let pos = index.max(1);
            next.insert(pos, moving);
        }
        GroupMoveAction::After => {
            let pos = (index + 1).max(1);
            next.insert(pos, moving);
        }
        GroupMoveAction::End => unreachable!(),
    }
    next
}

// ============================================================================
// Toolbar Profile & Manager (`TBR-04`, `src/core/toolbar-profiles.ts`)
// ============================================================================

#[derive(Clone, Debug, PartialEq)]
pub struct ToolbarProfile {
    pub name: String,
    pub order: Vec<String>,
    pub hidden: Vec<String>,
    pub custom_slots: Vec<CustomToolbarSlot>,
    pub groups: Option<Vec<Vec<String>>>,
}

impl ToolbarProfile {
    /// Default profile exposing core built-in tools cleanly with zero dead buttons.
    /// Library-only tools such as `"freeform-shape"` stay hidden until added from Tool Library.
    pub fn default_profile() -> Self {
        let mut order: Vec<String> = SUPPORTED_BUILTIN_TOOLS
            .iter()
            .map(|&s| s.to_owned())
            .collect();
        let mut hidden = Vec::new();
        for &extra_id in &DEFAULT_HIDDEN_SUPPORTED_BUILTIN_TOOLS {
            if !SUPPORTED_BUILTIN_TOOLS.contains(&extra_id) {
                order.push(extra_id.to_owned());
                hidden.push(extra_id.to_owned());
            }
        }
        for &legacy_id in &LEGACY_DEFAULT_TOOLBAR_ORDER {
            if !SUPPORTED_BUILTIN_TOOLS.contains(&legacy_id)
                && !DEFAULT_HIDDEN_SUPPORTED_BUILTIN_TOOLS.contains(&legacy_id)
            {
                order.push(legacy_id.to_owned());
                hidden.push(legacy_id.to_owned());
            }
        }
        Self {
            name: "Default".to_owned(),
            order,
            hidden,
            custom_slots: Vec::new(),
            groups: None,
        }
    }

    pub fn is_hidden(&self, id: &str) -> bool {
        !is_pinned_tool(id) && self.hidden.iter().any(|h| h == id)
    }

    pub fn slot(&self, id: &str) -> Option<&CustomToolbarSlot> {
        self.custom_slots.iter().find(|s| s.id == id)
    }

    pub fn slot_mut(&mut self, id: &str) -> Option<&mut CustomToolbarSlot> {
        self.custom_slots.iter_mut().find(|s| s.id == id)
    }

    /// Returns whether `id` is interactively supported in the current build.
    pub fn is_item_supported(&self, id: &str) -> bool {
        if is_supported_builtin(id) || is_selection_id(id) {
            return true;
        }
        self.slot(id).is_some_and(CustomToolbarSlot::is_supported)
    }

    /// Anchored selection stack (`["select", "lasso", "text-select"]` by default,
    /// shrinking as selection variants are detached onto the favorites bar).
    pub fn selection_group(&self) -> Vec<String> {
        let groups = self.normalized_groups();
        let mut nav = groups
            .into_iter()
            .next()
            .unwrap_or_else(|| vec!["select".to_owned()]);
        nav.retain(|id| self.is_item_supported(id));
        if !nav.iter().any(|id| id == "select") {
            nav.insert(0, "select".to_owned());
        }
        nav
    }

    /// Visible order across ALL tools (including preserved unsupported legacy tools for export).
    pub fn visible_all_order(&self) -> Vec<String> {
        self.order
            .iter()
            .filter(|id| !self.is_hidden(id))
            .cloned()
            .collect()
    }

    /// Canonical normalized toolbar groups (including preserved unsupported items for export).
    pub fn normalized_groups(&self) -> Vec<Vec<String>> {
        let visible = self.visible_all_order();
        normalize_toolbar_groups(&visible, self.groups.as_deref(), false)
            .unwrap_or_else(|_| vec![vec!["select".to_owned()]])
    }

    /// Visible, interactively supported favorite groups rendered on the toolbar (after `Hand` & `Select`).
    /// Never contains dead future-phase tools.
    pub fn visible_supported_favorite_groups(&self) -> Vec<Vec<String>> {
        let groups = self.normalized_groups();
        groups
            .into_iter()
            .skip(1)
            .map(|g| {
                g.into_iter()
                    .filter(|id| self.is_item_supported(id))
                    .collect::<Vec<_>>()
            })
            .filter(|g| !g.is_empty())
            .collect()
    }

    /// Flat visible supported toolbar item IDs in display order (`["hand", "select", ...favorites]`)
    /// used for dynamic positional keyboard shortcuts (`Tool1`..`Tool12`).
    pub fn visible_supported_flat_ids(&self) -> Vec<String> {
        let mut out = vec!["hand".to_owned(), "select".to_owned()];
        for group in self.visible_supported_favorite_groups() {
            for id in group {
                if !out.contains(&id) {
                    out.push(id);
                }
            }
        }
        out
    }

    /// Supported custom slots that are currently hidden (can be restored or permanently deleted).
    pub fn hidden_supported_slots(&self) -> Vec<&CustomToolbarSlot> {
        self.custom_slots
            .iter()
            .filter(|s| s.is_supported() && self.is_hidden(&s.id))
            .collect()
    }

    /// Counts visible unsupported legacy built-in tools and custom slots preserved in this profile.
    pub fn preserved_unsupported_counts(&self) -> (usize, usize) {
        let mut tools = 0usize;
        let mut slots = 0usize;
        for id in self.visible_all_order() {
            if self.is_item_supported(&id) || is_selection_id(&id) {
                continue;
            }
            if let Some(slot) = self.slot(&id) {
                if !slot.is_supported() {
                    slots += 1;
                }
            } else {
                tools += 1;
            }
        }
        (tools, slots)
    }

    /// Human-readable display name for any built-in, selection variant, or custom slot ID.
    pub fn item_label(&self, id: &str) -> String {
        if id == "text-select" {
            return "Text Select".to_owned();
        }
        if let Some(slot) = self.slot(id) {
            return slot.display_name(&self.custom_slots);
        }
        if let Some(tool) = id_to_supported_tool(id) {
            return tool_short_label(tool).to_owned();
        }
        id.to_owned()
    }

    /// Resolves the underlying supported `Tool` for a built-in, selection variant, or custom slot ID.
    pub fn resolve_supported_tool(&self, id: &str) -> Option<Tool> {
        if id == "text-select" {
            return Some(Tool::Select);
        }
        if let Some(slot) = self.slot(id) {
            slot.supported_tool()
        } else {
            id_to_supported_tool(id)
        }
    }

    /// Exports this profile to formatted version 1 JSON matching `exportProfile` in
    /// `src/core/toolbar-profiles.ts` (visible order, groups, and visible custom slots only;
    /// hidden presets and other profiles omitted; preserved unsupported items exported losslessly).
    pub fn export_json(&self) -> String {
        let visible_tools = self.visible_all_order();
        let groups = self.normalized_groups();
        let groups_json = JsonValue::Array(
            groups
                .into_iter()
                .map(|g| JsonValue::Array(g.into_iter().map(JsonValue::String).collect()))
                .collect(),
        );
        let custom_slots_json = {
            let visible_set: HashSet<&str> = visible_tools.iter().map(String::as_str).collect();
            JsonValue::Array(
                self.custom_slots
                    .iter()
                    .filter(|s| visible_set.contains(s.id.as_str()))
                    .map(CustomToolbarSlot::to_json)
                    .collect(),
            )
        };
        let tools_json =
            JsonValue::Array(visible_tools.into_iter().map(JsonValue::String).collect());

        let root = JsonValue::Object(vec![
            ("version".into(), JsonValue::Number(1.0)),
            ("groups".into(), groups_json),
            ("name".into(), JsonValue::String(self.name.clone())),
            ("tools".into(), tools_json),
            ("customSlots".into(), custom_slots_json),
        ]);
        stringify_json_pretty(&root)
    }

    /// Strictly parses and validates a version 1 toolbar profile JSON string matching
    /// `importProfile` in `src/core/toolbar-profiles.ts`.
    pub fn import_json(raw: &str) -> Result<Self, String> {
        if raw.len() > MAX_PROFILE_IMPORT_BYTES {
            return Err("Profile file exceeds the 1,000,000 byte size limit.".to_owned());
        }
        let data = parse_json(raw).map_err(|_| "Malformed JSON in toolbar profile.".to_owned())?;
        if data.as_object().is_none() {
            return Err("Toolbar profile root must be a JSON object.".to_owned());
        }

        // version: omitted or exact integer 1
        if let Some(ver) = data.get("version") {
            match ver.as_f64() {
                Some(n) if (n - 1.0).abs() < 1e-12 => {}
                _ => {
                    return Err(
                        "Unsupported toolbar profile version (expected version 1).".to_owned()
                    );
                }
            }
        }

        // name: required non-empty string <= 60 chars
        let name = match data.get("name").and_then(JsonValue::as_str) {
            Some(raw_name) => validate_profile_name(raw_name)?,
            None => return Err("Missing or invalid toolbar profile name.".to_owned()),
        };

        // tools: required array of unique strings
        let Some(raw_tools) = data.get("tools").and_then(JsonValue::as_array) else {
            return Err("Missing or invalid 'tools' list.".to_owned());
        };
        let mut raw_tool_set = HashSet::new();
        let mut mapped_order = Vec::with_capacity(raw_tools.len());
        let mut mapped_set = HashSet::new();
        for item in raw_tools {
            let Some(id_str) = item.as_str() else {
                return Err("Every entry in 'tools' must be a string.".to_owned());
            };
            if !raw_tool_set.insert(id_str) {
                return Err(format!("Duplicate tool ID '{id_str}' in profile."));
            }
            let normalized = if id_str == "pan" { "hand" } else { id_str };
            if !mapped_set.insert(normalized.to_owned()) {
                return Err(format!(
                    "Duplicate tool ID '{normalized}' after 'pan' alias."
                ));
            }
            mapped_order.push(normalized.to_owned());
        }

        // customSlots: optional array (reject non-array if present)
        let raw_slots: &[JsonValue] = match data.get("customSlots") {
            None => &[],
            Some(v) => v
                .as_array()
                .ok_or_else(|| "Field 'customSlots' must be an array.".to_owned())?,
        };

        let default_ink = InkSettings::default();
        let mut custom_slots = Vec::with_capacity(raw_slots.len());
        let mut seen_slot_ids = HashSet::new();
        for raw_slot in raw_slots {
            if raw_slot.as_object().is_none() {
                return Err("Each custom slot must be a JSON object.".to_owned());
            }
            let Some(slot_id) = raw_slot.get("id").and_then(JsonValue::as_str) else {
                return Err("Custom slot is missing a string 'id'.".to_owned());
            };
            if !is_valid_custom_slot_id(slot_id) {
                return Err(format!("Invalid custom slot ID '{slot_id}'."));
            }
            if !seen_slot_ids.insert(slot_id.to_owned()) {
                return Err(format!("Duplicate custom slot ID '{slot_id}'."));
            }
            if !mapped_set.contains(slot_id) {
                return Err(format!(
                    "Custom slot '{slot_id}' is not referenced in 'tools'."
                ));
            }
            let Some(tool_id) = raw_slot.get("tool").and_then(JsonValue::as_str) else {
                return Err(format!("Custom slot '{slot_id}' is missing 'tool'."));
            };
            if !LEGACY_CONFIGURABLE_CUSTOM_TOOLS.contains(&tool_id) {
                return Err(format!(
                    "Custom slot '{slot_id}' uses unsupported configurable tool '{tool_id}'."
                ));
            }
            let Some(settings_entries) = raw_slot.get("settings").and_then(JsonValue::as_object)
            else {
                return Err(format!(
                    "Custom slot '{slot_id}' must have a 'settings' object."
                ));
            };
            let allowed_keys = legacy_tool_setting_keys(tool_id);
            for (k, v) in settings_entries {
                if !allowed_keys.contains(&k.as_str()) {
                    return Err(format!(
                        "Unknown setting '{k}' for custom slot '{slot_id}' ({tool_id})."
                    ));
                }
                if !is_valid_legacy_setting(k, v) {
                    return Err(format!(
                        "Invalid value for setting '{k}' in custom slot '{slot_id}'."
                    ));
                }
            }
            let options = match raw_slot.get("options") {
                None => None,
                Some(opt_val) => {
                    let Some(opt_entries) = opt_val.as_object() else {
                        return Err(format!("Custom slot '{slot_id}' has invalid 'options'."));
                    };
                    let mut parsed_opts = Vec::with_capacity(opt_entries.len());
                    for (k, v) in opt_entries {
                        if !matches!(k.as_str(), "snapAngle15" | "connectLines") {
                            return Err(format!(
                                "Unknown option '{k}' in custom slot '{slot_id}'."
                            ));
                        }
                        let Some(b) = v.as_bool() else {
                            return Err(format!(
                                "Option '{k}' in custom slot '{slot_id}' must be boolean."
                            ));
                        };
                        parsed_opts.push((k.clone(), b));
                    }
                    Some(parsed_opts)
                }
            };
            let label = match raw_slot.get("label") {
                None => String::new(),
                Some(v) => v
                    .as_str()
                    .ok_or_else(|| format!("Custom slot '{slot_id}' label must be a string."))?
                    .trim()
                    .to_owned(),
            };
            let created_at = raw_slot
                .get("createdAt")
                .and_then(JsonValue::as_f64)
                .filter(|n| *n >= 0.0)
                .map(|n| n as u64)
                .unwrap_or(0);

            let preset = match tool_id {
                "pen" => SlotPreset::Pen(PenSlotPreset::from_json_entries(
                    settings_entries,
                    &default_ink,
                )),
                "highlighter" => SlotPreset::Highlighter(HighlighterSlotPreset::from_json_entries(
                    settings_entries,
                    &default_ink,
                )),
                "eraser" => SlotPreset::Eraser(EraserSlotPreset::from_json_entries(
                    settings_entries,
                    &default_ink,
                )),
                _ => SlotPreset::Preserved {
                    settings: settings_entries.to_vec(),
                    options,
                },
            };

            custom_slots.push(CustomToolbarSlot {
                id: slot_id.to_owned(),
                tool_id: tool_id.to_owned(),
                label,
                preset,
                created_at,
            });
        }

        // Verify every tool ID in `tools` is a known built-in or defined custom slot
        for id in &mapped_order {
            if !is_legacy_builtin(id) && !is_supported_builtin(id) && !seen_slot_ids.contains(id) {
                return Err(format!("Unknown tool ID '{id}' in toolbar profile."));
            }
        }

        // Strict groups validation matching `toolbarGroups(order, data.groups, true)`
        let parsed_raw_groups = match data.get("groups") {
            None => None,
            Some(val) => {
                let Some(arr) = val.as_array() else {
                    return Err("Field 'groups' must be an array.".to_owned());
                };
                let mut out = Vec::with_capacity(arr.len());
                for g in arr {
                    let Some(members) = g.as_array() else {
                        return Err("Each toolbar group must be an array.".to_owned());
                    };
                    let mut m_vec = Vec::with_capacity(members.len());
                    for m in members {
                        let Some(s) = m.as_str() else {
                            return Err("Every group member must be a string.".to_owned());
                        };
                        m_vec.push(s.to_owned());
                    }
                    out.push(m_vec);
                }
                Some(out)
            }
        };
        let validated_groups =
            normalize_toolbar_groups(&mapped_order, parsed_raw_groups.as_deref(), true)?;

        // Build complete normalized order (visible order first, then remaining defaults hidden)
        let mut full_order = mapped_order;
        let mut hidden = Vec::new();
        for &builtin_id in LEGACY_DEFAULT_TOOLBAR_ORDER
            .iter()
            .chain(DEFAULT_HIDDEN_SUPPORTED_BUILTIN_TOOLS.iter())
        {
            if !mapped_set.contains(builtin_id) {
                full_order.push(builtin_id.to_owned());
                if !is_pinned_tool(builtin_id) {
                    hidden.push(builtin_id.to_owned());
                }
            }
        }

        Ok(Self {
            name,
            order: full_order,
            hidden,
            custom_slots,
            groups: Some(validated_groups),
        })
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ImportedProfileOutcome {
    pub profile_name: String,
    pub preserved_unsupported_tools: usize,
    pub preserved_unsupported_slots: usize,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct UndoHiddenItem {
    pub profile_name: String,
    pub item_id: String,
}

/// Manages active + other named toolbar profiles across the workspace (`TBR-02..04`).
#[derive(Clone, Debug)]
pub struct ToolbarProfileManager {
    active: ToolbarProfile,
    others: Vec<ToolbarProfile>,
    next_slot_seq: u64,
    undo_hidden: Option<UndoHiddenItem>,
}

impl Default for ToolbarProfileManager {
    fn default() -> Self {
        Self {
            active: ToolbarProfile::default_profile(),
            others: Vec::new(),
            next_slot_seq: 1,
            undo_hidden: None,
        }
    }
}

impl ToolbarProfileManager {
    pub fn active(&self) -> &ToolbarProfile {
        &self.active
    }

    pub fn active_name(&self) -> &str {
        &self.active.name
    }

    pub fn profile_names(&self) -> Vec<String> {
        let mut names = Vec::with_capacity(1 + self.others.len());
        names.push(self.active.name.clone());
        for p in &self.others {
            names.push(p.name.clone());
        }
        names
    }

    pub fn profile_count(&self) -> usize {
        1 + self.others.len()
    }

    pub fn undo_hidden_item(&self) -> Option<&UndoHiddenItem> {
        self.undo_hidden
            .as_ref()
            .filter(|u| u.profile_name == self.active.name)
    }

    fn unique_name(&self, raw: &str) -> Result<String, String> {
        let name = validate_profile_name(raw)?;
        if self
            .profile_names()
            .iter()
            .any(|existing| existing == &name)
        {
            return Err("A profile with that name already exists.".to_owned());
        }
        Ok(name)
    }

    /// Clones the active profile under a new unique name and activates the clone.
    pub fn clone_profile(&mut self, raw_name: &str) -> Result<String, String> {
        let next_name = self.unique_name(raw_name)?;
        self.others.push(self.active.clone());
        self.active.name = next_name.clone();
        self.undo_hidden = None;
        Ok(next_name)
    }

    /// Renames the active profile (no-op if trimmed name equals current name).
    pub fn rename_profile(&mut self, raw_name: &str) -> Result<String, String> {
        let trimmed = raw_name.trim();
        if trimmed == self.active.name {
            return Ok(self.active.name.clone());
        }
        let next_name = self.unique_name(raw_name)?;
        if let Some(u) = &mut self.undo_hidden
            && u.profile_name == self.active.name
        {
            u.profile_name = next_name.clone();
        }
        self.active.name = next_name.clone();
        Ok(next_name)
    }

    /// Switches active profile by name; if `remove_current` is true, deletes the outgoing profile
    /// (last remaining profile can never be deleted).
    pub fn switch_profile(&mut self, name: &str, remove_current: bool) -> Result<(), String> {
        let Some(idx) = self.others.iter().position(|p| p.name == name) else {
            return Err(format!("Toolbar profile '{name}' not found."));
        };
        let next = self.others.remove(idx);
        let prev = std::mem::replace(&mut self.active, next);
        if !remove_current {
            self.others.push(prev);
        }
        self.undo_hidden = None;
        Ok(())
    }

    /// Deletes the active profile and switches to the next available profile.
    pub fn delete_active_profile(&mut self) -> Result<String, String> {
        if self.others.is_empty() {
            return Err("The last toolbar profile cannot be deleted.".to_owned());
        }
        let next_name = self.others[0].name.clone();
        self.switch_profile(&next_name, true)?;
        Ok(next_name)
    }

    pub fn export_active_json(&self) -> String {
        self.active.export_json()
    }

    /// Imports a strictly validated v1 profile JSON, auto-suffixing name collisions (`Name (2)`),
    /// and switches to it cleanly without mutating the current profile on any error.
    pub fn import_profile_json(&mut self, raw: &str) -> Result<ImportedProfileOutcome, String> {
        let mut parsed = ToolbarProfile::import_json(raw)?;
        let existing = self.profile_names();
        let base: String = parsed.name.chars().take(52).collect();
        let mut suffix = 2usize;
        while existing.iter().any(|n| n == &parsed.name) {
            parsed.name = format!("{base} ({suffix})");
            suffix += 1;
        }
        let (preserved_tools, preserved_slots) = parsed.preserved_unsupported_counts();
        let final_name = parsed.name.clone();
        self.others.push(parsed);
        self.switch_profile(&final_name, false)?;
        Ok(ImportedProfileOutcome {
            profile_name: final_name,
            preserved_unsupported_tools: preserved_tools,
            preserved_unsupported_slots: preserved_slots,
        })
    }

    /// Shows a built-in tool or custom slot and appends it to the end of the visible toolbar.
    pub fn append_tool(&mut self, id: &str) -> bool {
        if is_pinned_tool(id) || !self.active.order.iter().any(|x| x == id) {
            return false;
        }
        self.active.order.retain(|t| t != id);
        self.active.order.push(id.to_owned());
        self.active.hidden.retain(|h| h != id);
        let groups = self.active.normalized_groups();
        self.active.groups = Some(groups);
        true
    }

    /// Hides a non-pinned tool or custom slot from the toolbar and records an undo token.
    /// Detached selection variants (`"lasso"`, `"text-select"`) return to the pinned
    /// `"select"` group instead of hiding (`src/ui/components/tool-library.ts`).
    pub fn hide_tool(&mut self, id: &str) -> bool {
        if is_selection_id(id) {
            if id == "select" {
                return false;
            }
            let current = self.active.normalized_groups();
            if current
                .first()
                .is_some_and(|nav| nav.iter().any(|m| m == id))
            {
                return false;
            }
            return self.apply_group_move(id, "select", GroupMoveAction::Join, true);
        }
        if is_pinned_tool(id) || self.active.is_hidden(id) {
            return false;
        }
        if !self.active.order.iter().any(|x| x == id) {
            return false;
        }
        self.active.hidden.push(id.to_owned());
        if let Some(groups) = &mut self.active.groups {
            for g in groups.iter_mut() {
                g.retain(|m| m != id);
            }
            groups.retain(|g| !g.is_empty());
        }
        self.undo_hidden = Some(UndoHiddenItem {
            profile_name: self.active.name.clone(),
            item_id: id.to_owned(),
        });
        true
    }

    /// Restores the last hidden item in the active profile (within the undo toast window).
    pub fn undo_last_hide(&mut self) -> Option<String> {
        let token = self.undo_hidden.take()?;
        if token.profile_name != self.active.name {
            return None;
        }
        self.active.hidden.retain(|h| h != &token.item_id);
        let groups = self.active.normalized_groups();
        self.active.groups = Some(groups);
        Some(token.item_id)
    }

    /// Restores a hidden custom slot back onto the visible toolbar.
    pub fn restore_slot(&mut self, slot_id: &str) -> bool {
        if self.active.slot(slot_id).is_none() {
            return false;
        }
        self.active.hidden.retain(|h| h != slot_id);
        let groups = self.active.normalized_groups();
        self.active.groups = Some(groups);
        true
    }

    /// Creates a new custom preset slot, inserts it cleanly into the active profile, and returns it.
    pub fn add_custom_slot(
        &mut self,
        tool: Tool,
        label: String,
        preset: SlotPreset,
    ) -> CustomToolbarSlot {
        let tool_id = tool_to_id(tool);
        let used: HashSet<&str> = self
            .active
            .custom_slots
            .iter()
            .map(|s| s.id.as_str())
            .collect();
        let mut seq = self.next_slot_seq;
        let id = loop {
            let candidate = format!("{CUSTOM_SLOT_PREFIX}{tool_id}_{seq}");
            seq += 1;
            if !used.contains(candidate.as_str()) {
                break candidate;
            }
        };
        self.next_slot_seq = seq;

        let slot = CustomToolbarSlot {
            id: id.clone(),
            tool_id: tool_id.to_owned(),
            label: label.trim().to_owned(),
            preset,
            created_at: seq,
        };
        self.active.custom_slots.push(slot.clone());

        // Insert right after the last existing slot of the same tool (or the built-in tool)
        let mut insert_after = None;
        let slot_tool_map: HashMap<&str, &str> = self
            .active
            .custom_slots
            .iter()
            .map(|s| (s.id.as_str(), s.tool_id.as_str()))
            .collect();
        for (i, item_id) in self.active.order.iter().enumerate() {
            if item_id == tool_id || slot_tool_map.get(item_id.as_str()) == Some(&tool_id) {
                insert_after = Some(i);
            }
        }
        if let Some(idx) = insert_after {
            self.active.order.insert(idx + 1, id.clone());
        } else {
            self.active.order.push(id.clone());
        }
        let groups = self.active.normalized_groups();
        self.active.groups = Some(groups);
        slot
    }

    pub fn update_custom_slot(&mut self, slot_id: &str, label: String, preset: SlotPreset) -> bool {
        let Some(slot) = self.active.slot_mut(slot_id) else {
            return false;
        };
        slot.label = label.trim().to_owned();
        slot.preset = preset;
        true
    }

    /// Updates a custom slot's ink preset in place when the user tweaks it live from the tool popover.
    pub fn update_slot_from_ink(&mut self, slot_id: &str, ink: &InkSettings) -> bool {
        let Some(slot) = self.active.slot_mut(slot_id) else {
            return false;
        };
        slot.preset.update_from_ink(ink);
        true
    }

    /// Permanently removes a custom slot from the active profile.
    pub fn delete_custom_slot(&mut self, slot_id: &str) -> bool {
        let before = self.active.custom_slots.len();
        self.active.custom_slots.retain(|s| s.id != slot_id);
        if self.active.custom_slots.len() == before {
            return false;
        }
        self.active.order.retain(|id| id != slot_id);
        self.active.hidden.retain(|id| id != slot_id);
        if let Some(groups) = &mut self.active.groups {
            for g in groups.iter_mut() {
                g.retain(|m| m != slot_id);
            }
            groups.retain(|g| !g.is_empty());
        }
        if self
            .undo_hidden
            .as_ref()
            .is_some_and(|u| u.item_id == slot_id)
        {
            self.undo_hidden = None;
        }
        true
    }

    /// Applies a `move_toolbar_group` operation and synchronizes `order` to match group order.
    pub fn apply_group_move(
        &mut self,
        id: &str,
        target: &str,
        action: GroupMoveAction,
        single: bool,
    ) -> bool {
        let current = self.active.normalized_groups();
        let next = move_toolbar_group(&current, id, target, action, single);
        if next == current {
            return false;
        }
        self.set_groups(next)
    }

    pub fn set_groups(&mut self, next_groups: Vec<Vec<String>>) -> bool {
        let visible = self.active.visible_all_order();
        let Ok(normalized) = normalize_toolbar_groups(&visible, Some(&next_groups), true) else {
            return false;
        };
        // Reorder visible non-selection IDs inside `order` while keeping hidden/pinned slots intact
        let flat_moved: Vec<String> = normalized
            .iter()
            .flat_map(|g| g.iter())
            .filter(|id| !is_selection_id(id))
            .cloned()
            .collect();
        let moved_set: HashSet<&str> = flat_moved.iter().map(String::as_str).collect();
        let mut cursor = 0usize;
        for slot in &mut self.active.order {
            if moved_set.contains(slot.as_str())
                && let Some(replacement) = flat_moved.get(cursor)
            {
                *slot = replacement.clone();
                cursor += 1;
            }
        }
        self.active.groups = Some(normalized);
        true
    }

    /// Moves a visible supported favorite group up (`delta = -1`) or down (`delta = 1`).
    pub fn shift_supported_group(&mut self, fav_group_idx: usize, delta: i32) -> bool {
        let visible_favs = self.active.visible_supported_favorite_groups();
        if fav_group_idx >= visible_favs.len() {
            return false;
        }
        let target_idx = fav_group_idx as i32 + delta;
        if target_idx < 0 || target_idx as usize >= visible_favs.len() {
            return false;
        }
        let source_lead = visible_favs[fav_group_idx][0].clone();
        let target_lead = visible_favs[target_idx as usize][0].clone();
        let action = if delta < 0 {
            GroupMoveAction::Before
        } else {
            GroupMoveAction::After
        };
        self.apply_group_move(&source_lead, &target_lead, action, false)
    }

    /// Resets the active profile to pinned navigation (`Hand`, `Select`) and clears custom presets
    /// (matching `docs/toolbar-profiles.md` & `store.resetToolbarLayout`).
    pub fn reset_active_profile_minimal(&mut self) {
        let name = self.active.name.clone();
        let order: Vec<String> = LEGACY_DEFAULT_TOOLBAR_ORDER
            .iter()
            .chain(DEFAULT_HIDDEN_SUPPORTED_BUILTIN_TOOLS.iter())
            .map(|&s| s.to_owned())
            .collect();
        let hidden: Vec<String> = LEGACY_DEFAULT_TOOLBAR_ORDER
            .iter()
            .chain(DEFAULT_HIDDEN_SUPPORTED_BUILTIN_TOOLS.iter())
            .filter(|&&id| !is_pinned_tool(id))
            .map(|&s| s.to_owned())
            .collect();
        self.active = ToolbarProfile {
            name,
            order,
            hidden,
            custom_slots: Vec::new(),
            groups: None,
        };
        self.undo_hidden = None;
    }

    /// Restores the default Phase 1–4 toolset (`Hand`, `Select`, `Pen`, `Highlighter`, `Eraser`, `Text`)
    /// inside the active profile, clearing custom slots & stacks.
    pub fn reset_active_profile_defaults(&mut self) {
        let name = self.active.name.clone();
        let mut p = ToolbarProfile::default_profile();
        p.name = name;
        self.active = p;
        self.undo_hidden = None;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn profile_crud_clone_rename_switch_and_delete_last_guard() {
        let mut mgr = ToolbarProfileManager::default();
        assert_eq!(mgr.active_name(), "Default");
        assert_eq!(mgr.profile_names(), vec!["Default"]);
        // Cannot delete the last profile
        assert!(mgr.delete_active_profile().is_err());

        // Clone into "Study"
        assert_eq!(mgr.clone_profile("  Study  ").unwrap(), "Study");
        assert_eq!(mgr.active_name(), "Study");
        assert_eq!(mgr.profile_names(), vec!["Study", "Default"]);

        // Duplicate name rejected
        assert!(mgr.clone_profile("Default").is_err());
        assert!(mgr.clone_profile("   ").is_err());
        assert!(mgr.clone_profile(&"x".repeat(61)).is_err());

        // Add a custom Calligraphy pen slot only in "Study"
        let mut pen = PenSlotPreset::from_ink(&InkSettings::default());
        pen.mode = PenMode::Calligraphy;
        pen.width = 11.0;
        pen.color = 0xef4444;
        let slot = mgr.add_custom_slot(Tool::Pen, "Red Ink".into(), SlotPreset::Pen(pen));
        assert!(mgr.active().slot(&slot.id).is_some());

        // Rename "Study" -> "Notes"
        assert_eq!(mgr.rename_profile("Notes").unwrap(), "Notes");
        assert_eq!(mgr.active_name(), "Notes");

        // Switch back to "Default": custom slot does NOT leak into Default!
        mgr.switch_profile("Default", false).unwrap();
        assert_eq!(mgr.active_name(), "Default");
        assert!(mgr.active().slot(&slot.id).is_none());

        // Switch to "Notes" and export -> reimport gets suffixed name "Notes (2)"
        mgr.switch_profile("Notes", false).unwrap();
        let exported = mgr.export_active_json();
        let outcome = mgr.import_profile_json(&exported).unwrap();
        assert_eq!(outcome.profile_name, "Notes (2)");
        assert_eq!(outcome.preserved_unsupported_tools, 0);
        assert_eq!(outcome.preserved_unsupported_slots, 0);
        let imported_slot = mgr.active().slot(&slot.id).unwrap();
        assert_eq!(imported_slot.label, "Red Ink");
        match &imported_slot.preset {
            SlotPreset::Pen(p) => {
                assert_eq!(p.mode, PenMode::Calligraphy);
                assert!((p.width - 11.0).abs() < 1e-4);
                assert_eq!(p.color, 0xef4444);
            }
            _ => panic!("expected pen slot"),
        }

        // Delete "Notes (2)" and "Notes" -> returns cleanly to "Default"
        mgr.delete_active_profile().unwrap();
        mgr.switch_profile("Notes", false).unwrap();
        mgr.delete_active_profile().unwrap();
        assert_eq!(mgr.profile_names(), vec!["Default"]);
        assert!(mgr.delete_active_profile().is_err());
    }

    #[test]
    fn import_validates_pan_alias_minimal_json_and_preserves_unsupported_features_losslessly() {
        // Minimal import from docs/toolbar-profiles.md with `pan` alias
        let minimal =
            r#"{"version":1,"name":"Study","tools":["pan","select","highlighter","pen"]}"#;
        let parsed = ToolbarProfile::import_json(minimal).unwrap();
        assert_eq!(parsed.name, "Study");
        assert_eq!(
            parsed.visible_all_order(),
            vec!["hand", "select", "highlighter", "pen"]
        );

        // Full legacy v1 profile mixing supported tools AND unsupported Phase 5 tools/custom slots/groups
        let mixed = r##"{
          "version": 1,
          "name": "Legacy Mixed",
          "tools": ["hand", "select", "pen", "rectangle", "slot_rect_1", "slot_pen_fa", "highlighter"],
          "customSlots": [
            {
              "id": "slot_rect_1",
              "tool": "rectangle",
              "label": "Red Box",
              "settings": {
                "shapeColor": "#ef4444",
                "shapeFillColor": "transparent",
                "shapeFillOpacity": 0.25,
                "shapeWidth": 3,
                "shapeOutline": true,
                "shapeStyle": "dashed",
                "shapeCornerRadius": 6,
                "rectangleSquareMode": true
              },
              "options": { "snapAngle15": true, "connectLines": false },
              "createdAt": 1700000000
            },
            {
              "id": "slot_pen_fa",
              "tool": "pen",
              "label": "آبی",
              "settings": {
                "penColor": "#2020ff",
                "penWidth": 5,
                "penOpacity": 0.75,
                "penMode": "pressure",
                "penPresets": {
                  "basic": { "width": 2, "opacity": 1 },
                  "calligraphy": { "width": 12, "opacity": 0.8 }
                },
                "drawingCursor": "circle"
              },
              "createdAt": 1700000001
            }
          ],
          "groups": [
            ["select", "lasso", "text-select"],
            ["pen", "rectangle"],
            ["slot_rect_1"],
            ["slot_pen_fa", "highlighter"]
          ]
        }"##;

        let mut mgr = ToolbarProfileManager::default();
        let outcome = mgr.import_profile_json(mixed).unwrap();
        assert_eq!(outcome.profile_name, "Legacy Mixed");
        assert_eq!(outcome.preserved_unsupported_tools, 0);
        assert_eq!(outcome.preserved_unsupported_slots, 1);

        // Built-in rectangle is available. Its custom preset remains losslessly stored.
        assert_eq!(
            mgr.active().visible_supported_favorite_groups(),
            vec![
                vec!["pen".to_owned(), "rectangle".to_owned()],
                vec!["slot_pen_fa".to_owned(), "highlighter".to_owned()],
            ]
        );
        // Dynamic positional shortcut slots only reference supported visible tools
        assert_eq!(
            mgr.active().visible_supported_flat_ids(),
            vec![
                "hand",
                "select",
                "pen",
                "rectangle",
                "slot_pen_fa",
                "highlighter"
            ]
        );

        // Exporting round-trips ALL unsupported tools, customSlots, options, and groups with ZERO data loss!
        let re_exported = mgr.export_active_json();
        let reparsed = ToolbarProfile::import_json(&re_exported).unwrap();
        assert_eq!(
            reparsed.visible_all_order(),
            vec![
                "hand",
                "select",
                "pen",
                "rectangle",
                "slot_rect_1",
                "slot_pen_fa",
                "highlighter"
            ]
        );
        let preserved_rect = reparsed.slot("slot_rect_1").unwrap();
        assert_eq!(preserved_rect.label, "Red Box");
        assert_eq!(preserved_rect.tool_id, "rectangle");
        match &preserved_rect.preset {
            SlotPreset::Preserved { settings, options } => {
                assert_eq!(settings.len(), 8);
                assert_eq!(
                    options.as_deref(),
                    Some(
                        &[
                            ("snapAngle15".to_owned(), true),
                            ("connectLines".to_owned(), false)
                        ][..]
                    )
                );
            }
            _ => panic!("expected preserved legacy slot"),
        }
        assert_eq!(
            reparsed.normalized_groups(),
            vec![
                vec!["select", "lasso", "text-select"],
                vec!["pen", "rectangle"],
                vec!["slot_rect_1"],
                vec!["slot_pen_fa", "highlighter"],
            ]
        );
    }

    #[test]
    fn import_rejects_oversized_malformed_unknown_and_invalid_settings_without_mutating_state() {
        let mut mgr = ToolbarProfileManager::default();
        let snapshot = mgr.active().clone();

        // > 1,000,000 bytes rejected immediately
        let oversized = format!(
            "{{\"version\":1,\"name\":\"Big\",\"tools\":[\"hand\"],\"pad\":\"{}\"}}",
            "a".repeat(MAX_PROFILE_IMPORT_BYTES)
        );
        assert!(mgr.import_profile_json(&oversized).is_err());

        let bad_cases = [
            // Malformed JSON / wrong root
            "{not json",
            "[]",
            "null",
            // Wrong version
            r#"{"version":2,"name":"V2","tools":["hand"]}"#,
            r#"{"version":"1","name":"V1","tools":["hand"]}"#,
            // Missing / empty / over-60-char name
            r#"{"tools":["pen"]}"#,
            r#"{"name":"   ","tools":["pen"]}"#,
            &format!(r#"{{"name":"{}","tools":["pen"]}}"#, "a".repeat(61)),
            // Unknown tool & duplicates (including pan+hand collision)
            r#"{"name":"A","tools":["bogus"]}"#,
            r#"{"name":"A","tools":["pen","pen"]}"#,
            r#"{"name":"A","tools":["pan","hand"]}"#,
            // Invalid custom slot structure / id / tool / orphan
            r#"{"name":"A","tools":["slot_1"],"customSlots":[{"id":"bad_id","tool":"pen","settings":{}}]}"#,
            r#"{"name":"A","tools":["pen"],"customSlots":[{"id":"slot_1","tool":"pen","settings":{}}]}"#,
            r#"{"name":"A","tools":["slot_1"],"customSlots":[{"id":"slot_1","tool":"hand","settings":{}}]}"#,
            r#"{"name":"A","tools":["slot_1"],"customSlots":[{"id":"slot_1","tool":"pen","settings":null}]}"#,
            r#"{"name":"A","tools":["slot_1"],"customSlots":[{"id":"slot_1","tool":"pen","settings":[]}]}"#,
            // Invalid setting types/values/ranges
            r#"{"name":"A","tools":["slot_1"],"customSlots":[{"id":"slot_1","tool":"pen","settings":{"penColor":3}}]}"#,
            r#"{"name":"A","tools":["slot_1"],"customSlots":[{"id":"slot_1","tool":"pen","settings":{"penColor":"not-a-color"}}]}"#,
            r#"{"name":"A","tools":["slot_1"],"customSlots":[{"id":"slot_1","tool":"pen","settings":{"penWidth":"3"}}]}"#,
            r#"{"name":"A","tools":["slot_1"],"customSlots":[{"id":"slot_1","tool":"pen","settings":{"penWidth":0}}]}"#,
            r#"{"name":"A","tools":["slot_1"],"customSlots":[{"id":"slot_1","tool":"pen","settings":{"penWidth":1001}}]}"#,
            r#"{"name":"A","tools":["slot_1"],"customSlots":[{"id":"slot_1","tool":"pen","settings":{"penOpacity":0.01}}]}"#,
            r#"{"name":"A","tools":["slot_1"],"customSlots":[{"id":"slot_1","tool":"pen","settings":{"penOpacity":1.5}}]}"#,
            r#"{"name":"A","tools":["slot_1"],"customSlots":[{"id":"slot_1","tool":"pen","settings":{"penMode":"invalid"}}]}"#,
            r#"{"name":"A","tools":["slot_1"],"customSlots":[{"id":"slot_1","tool":"pen","settings":{"penPresets":{"basic":{"width":5,"opacity":2}}}}]}"#,
            r#"{"name":"A","tools":["slot_1"],"customSlots":[{"id":"slot_1","tool":"pen","settings":{"penPresets":{"basic":{"width":5}}}}]}"#,
            r#"{"name":"A","tools":["slot_1"],"customSlots":[{"id":"slot_1","tool":"pen","settings":{"unknownKey":true}}]}"#,
            r#"{"name":"A","tools":["slot_1"],"customSlots":[{"id":"slot_1","tool":"text","settings":{"fontFamily":"<script>"}}]}"#,
            r#"{"name":"A","tools":["slot_1"],"customSlots":[{"id":"slot_1","tool":"line","settings":{},"options":{"badOpt":true}}]}"#,
            // Invalid groups
            r#"{"name":"A","tools":["hand","select","pen"],"groups":[["pen"],["pen"]]}"#,
            r#"{"name":"A","tools":["hand","select","pen"],"groups":[["unknown"]]}"#,
            r#"{"name":"A","tools":["hand","select","pen"],"groups":[[]]}"#,
            r#"{"name":"A","tools":["hand","select","pen"],"groups":[null]}"#,
        ];

        for bad in bad_cases {
            assert!(
                mgr.import_profile_json(bad).is_err(),
                "expected invalid profile to be rejected: {bad}"
            );
        }
        // Current profile must remain completely untouched after every failed import
        assert_eq!(mgr.active(), &snapshot);
        assert_eq!(mgr.profile_count(), 1);
    }

    #[test]
    fn grouping_moves_stacks_joins_and_detaches_members_matching_legacy() {
        let tools: Vec<String> = ["hand", "select", "pen", "highlighter", "eraser"]
            .into_iter()
            .map(String::from)
            .collect();
        let initial = normalize_toolbar_groups(&tools, None, false).unwrap();
        assert_eq!(
            initial,
            vec![
                vec!["select", "lasso", "text-select"],
                vec!["pen"],
                vec!["highlighter"],
                vec!["eraser"],
            ]
        );

        let paired =
            move_toolbar_group(&initial, "highlighter", "pen", GroupMoveAction::Join, false);
        assert_eq!(paired[1], vec!["pen", "highlighter"]);

        let moved = move_toolbar_group(
            &paired,
            "highlighter",
            "eraser",
            GroupMoveAction::After,
            false,
        );
        assert_eq!(moved[1], vec!["eraser"]);
        assert_eq!(moved[2], vec!["pen", "highlighter"]);

        // Single-member detach from menu pulls only `pen` to the end
        let detached = move_toolbar_group(&moved, "pen", "", GroupMoveAction::End, true);
        assert_eq!(
            detached[1..],
            [vec!["eraser"], vec!["highlighter"], vec!["pen"]]
        );
    }

    #[test]
    fn hide_and_undo_hide_and_slot_color_rotation() {
        let mut mgr = ToolbarProfileManager::default();
        assert!(mgr.hide_tool("eraser"));
        assert!(mgr.active().is_hidden("eraser"));
        assert!(!mgr.hide_tool("hand")); // pinned cannot be hidden
        assert!(!mgr.hide_tool("select")); // pinned cannot be hidden

        // Undo restores eraser inside the active profile
        assert_eq!(mgr.undo_last_hide().as_deref(), Some("eraser"));
        assert!(!mgr.active().is_hidden("eraser"));

        // Color rotation avoids base and existing slot colors
        let next = suggest_next_color_for_tool(Tool::Pen, &[], 0xef4444).unwrap();
        assert_eq!(next, 0x3b82f6);
    }

    #[test]
    fn selection_group_detach_return_profiles_and_read_only_rules_match_main() {
        let mut mgr = ToolbarProfileManager::default();
        assert_eq!(
            mgr.active().selection_group(),
            vec!["select", "lasso", "text-select"]
        );
        assert_eq!(mgr.active().item_label("lasso"), "Lasso");
        assert_eq!(mgr.active().item_label("text-select"), "Text Select");
        assert!(is_item_read_only_allowed("hand"));
        assert!(is_item_read_only_allowed("select"));
        assert!(is_item_read_only_allowed("text-select"));
        assert!(!is_item_read_only_allowed("lasso"));
        assert!(!is_item_read_only_allowed("pen"));

        // Default flat IDs keep positional shortcuts unchanged when lasso & text-select are grouped.
        let initial_flat = mgr.active().visible_supported_flat_ids();
        assert_eq!(initial_flat[0], "hand");
        assert_eq!(initial_flat[1], "select");
        assert!(!initial_flat.contains(&"lasso".to_owned()));
        assert!(!initial_flat.contains(&"text-select".to_owned()));

        // Hiding while already in the Select group is a no-op.
        assert!(!mgr.hide_tool("select"));
        assert!(!mgr.hide_tool("lasso"));
        assert!(!mgr.hide_tool("text-select"));

        // Detach Lasso and Text Select onto the main toolbar.
        assert!(mgr.apply_group_move("lasso", "", GroupMoveAction::End, true));
        assert!(mgr.apply_group_move("text-select", "", GroupMoveAction::End, true));
        assert_eq!(mgr.active().selection_group(), vec!["select"]);
        let favs = mgr.active().visible_supported_favorite_groups();
        assert!(favs.contains(&vec!["lasso".to_owned()]));
        assert!(favs.contains(&vec!["text-select".to_owned()]));
        let detached_flat = mgr.active().visible_supported_flat_ids();
        assert!(detached_flat.contains(&"lasso".to_owned()));
        assert!(detached_flat.contains(&"text-select".to_owned()));

        // Profile JSON export/import preserves detached selection variants losslessly.
        let json = mgr.export_active_json();
        let reparsed = ToolbarProfile::import_json(&json).unwrap();
        assert_eq!(reparsed.selection_group(), vec!["select"]);
        assert!(
            reparsed
                .visible_supported_favorite_groups()
                .contains(&vec!["lasso".to_owned()])
        );
        assert!(
            reparsed
                .visible_supported_favorite_groups()
                .contains(&vec!["text-select".to_owned()])
        );

        // Removing detached Lasso / Text Select returns them to the Select group (never hides them).
        assert!(mgr.hide_tool("lasso"));
        assert!(mgr.hide_tool("text-select"));
        assert_eq!(
            mgr.active().selection_group(),
            vec!["select", "lasso", "text-select"]
        );
        assert!(
            !mgr.active()
                .visible_supported_favorite_groups()
                .iter()
                .flatten()
                .any(|id| id == "lasso" || id == "text-select")
        );
    }

    #[test]
    fn freeform_shape_is_hidden_by_default_reachable_from_library_and_roundtrips_in_profiles() {
        let mut mgr = ToolbarProfileManager::default();
        // Minimal disruption: default toolbar stays unchanged and hides freeform-shape initially.
        assert!(mgr.active().is_hidden("freeform-shape"));
        assert!(
            !mgr.active()
                .visible_supported_flat_ids()
                .contains(&"freeform-shape".to_owned())
        );
        assert!(SUPPORTED_LIBRARY_TOOLS.contains(&Tool::FreeformShape));
        assert_eq!(
            id_to_supported_tool("freeform-shape"),
            Some(Tool::FreeformShape)
        );
        assert_eq!(tool_to_id(Tool::FreeformShape), "freeform-shape");
        assert_eq!(tool_short_label(Tool::FreeformShape), "Freeform Shape");
        assert!(is_supported_builtin("freeform-shape"));

        // Adding via Tool Library appends freeform-shape onto the toolbar.
        assert!(mgr.append_tool("freeform-shape"));
        assert!(!mgr.active().is_hidden("freeform-shape"));
        assert!(
            mgr.active()
                .visible_supported_flat_ids()
                .contains(&"freeform-shape".to_owned())
        );

        // Exporting and importing preserves freeform-shape losslessly.
        let json = mgr.export_active_json();
        let reparsed = ToolbarProfile::import_json(&json).unwrap();
        assert!(!reparsed.is_hidden("freeform-shape"));
        assert!(
            reparsed
                .visible_supported_flat_ids()
                .contains(&"freeform-shape".to_owned())
        );

        // Hiding and undoing hide both work cleanly.
        assert!(mgr.hide_tool("freeform-shape"));
        assert!(mgr.active().is_hidden("freeform-shape"));
        assert_eq!(mgr.undo_last_hide().as_deref(), Some("freeform-shape"));
        assert!(!mgr.active().is_hidden("freeform-shape"));

        // Minimal reset keeps freeform-shape in order/hidden so it remains addable again.
        mgr.reset_active_profile_minimal();
        assert!(mgr.active().is_hidden("freeform-shape"));
        assert!(mgr.append_tool("freeform-shape"));
        assert!(!mgr.active().is_hidden("freeform-shape"));

        // Importing a profile that omits freeform-shape still allows adding it afterward.
        let minimal = r#"{"version":1,"name":"No Freeform","tools":["hand","select","pen"]}"#;
        mgr.import_profile_json(minimal).unwrap();
        assert!(mgr.active().is_hidden("freeform-shape"));
        assert!(mgr.append_tool("freeform-shape"));
        assert!(!mgr.active().is_hidden("freeform-shape"));
    }

    #[test]
    fn shape_custom_slot_import_validates_and_parses_outline_and_stroke_styles() {
        let profile_json = r##"{
          "version": 1,
          "name": "Shape Styles",
          "tools": ["hand", "select", "slot_rect_borderless", "slot_arrow_dotted", "slot_rect_invisible"],
          "customSlots": [
            {
              "id": "slot_rect_borderless",
              "tool": "rectangle",
              "label": "Fill Only",
              "settings": {
                "shapeColor": "#ef4444",
                "shapeFillColor": "#3b82f6",
                "shapeFillOpacity": 0.6,
                "shapeWidth": 4,
                "shapeOutline": false,
                "shapeHighlightMode": false,
                "shapeStyle": "dashed",
                "shapeCornerRadius": 8
              }
            },
            {
              "id": "slot_arrow_dotted",
              "tool": "arrow",
              "label": "Dotted Arrow",
              "settings": {
                "shapeColor": "#10b981",
                "shapeWidth": 3,
                "shapeStyle": "dotted"
              }
            },
            {
              "id": "slot_rect_invisible",
              "tool": "rectangle",
              "label": "Safe Fallback",
              "settings": {
                "shapeColor": "#111827",
                "shapeFillColor": "transparent",
                "shapeOutline": false,
                "shapeStyle": "solid"
              }
            }
          ]
        }"##;

        let parsed = ToolbarProfile::import_json(profile_json).unwrap();
        let SlotPreset::Preserved {
            settings: rect_settings,
            ..
        } = &parsed.slot("slot_rect_borderless").unwrap().preset
        else {
            panic!("expected preserved rectangle slot");
        };
        let rect_style = parse_shape_style_from_slot_settings(Tool::Rectangle, rect_settings);
        assert_eq!(
            parsed.slot("slot_rect_borderless").unwrap().primary_color(),
            Some(0x3b82f6)
        );
        assert_eq!(rect_style.color, 0xef4444);
        assert_eq!(rect_style.paint.fill_color, Some(0x3b82f6));
        assert!((rect_style.paint.fill_opacity - 0.6).abs() < 1e-4);
        assert!(!rect_style.paint.outline);
        assert!(!rect_style.paint.highlight_mode);
        assert_eq!(rect_style.paint.stroke_style, ShapeStrokeStyle::Dashed);
        assert!((rect_style.paint.corner_radius - 8.0).abs() < 1e-4);

        let SlotPreset::Preserved {
            settings: arrow_settings,
            ..
        } = &parsed.slot("slot_arrow_dotted").unwrap().preset
        else {
            panic!("expected preserved arrow slot");
        };
        let arrow_style = parse_shape_style_from_slot_settings(Tool::Arrow, arrow_settings);
        assert_eq!(arrow_style.color, 0x10b981);
        assert!((arrow_style.width - 3.0).abs() < 1e-4);
        assert!(arrow_style.paint.outline);
        assert_eq!(arrow_style.paint.stroke_style, ShapeStrokeStyle::Dotted);

        // Safety guard: imported transparent + shapeOutline:false falls back to outlined!
        let SlotPreset::Preserved {
            settings: inv_settings,
            ..
        } = &parsed.slot("slot_rect_invisible").unwrap().preset
        else {
            panic!("expected preserved fallback slot");
        };
        let safe_style = parse_shape_style_from_slot_settings(Tool::Rectangle, inv_settings);
        assert!(
            safe_style.paint.outline,
            "imported transparent shape with shapeOutline=false must restore outline=true"
        );

        // Invalid stroke styles, non-boolean shapeOutline, and shapeOutline on line/arrow are rejected.
        for bad in [
            r#"{"version":1,"name":"Bad1","tools":["slot_1"],"customSlots":[{"id":"slot_1","tool":"rectangle","settings":{"shapeStyle":"wavy"}}]}"#,
            r#"{"version":1,"name":"Bad2","tools":["slot_1"],"customSlots":[{"id":"slot_1","tool":"rectangle","settings":{"shapeOutline":"no"}}]}"#,
            r#"{"version":1,"name":"Bad3","tools":["slot_1"],"customSlots":[{"id":"slot_1","tool":"line","settings":{"shapeOutline":false}}]}"#,
        ] {
            assert!(
                ToolbarProfile::import_json(bad).is_err(),
                "expected invalid shape slot to be rejected: {bad}"
            );
        }
    }
}
