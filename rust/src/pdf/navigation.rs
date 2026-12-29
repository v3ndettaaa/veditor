//! PDF outline (bookmarks) and page link annotation extraction backed by Hayro syntax objects.

use std::collections::{HashMap, HashSet};
use std::net::Ipv6Addr;

use hayro::hayro_syntax::Pdf as SyntaxPdf;
use hayro::hayro_syntax::object::dict::keys::{
    A, ANNOTS, D, DEST, DESTS, F, FIRST, KIDS, LIMITS, NAMES, NEXT, OUTLINES, RECT, S, SUBTYPE,
    TITLE, URI,
};
use hayro::hayro_syntax::object::{
    Array, Dict, MaybeRef, Name, Object, ObjectIdentifier, Rect, String as PdfString,
};
use hayro::hayro_syntax::page::Page;
use hayro::hayro_syntax::xref::XRef;

/// Maximum number of outline entries emitted to bound malformed/cyclic documents.
const MAX_OUTLINE_ENTRIES: usize = 65_536;
/// Maximum zero-based nesting depth in the outline tree.
const MAX_OUTLINE_DEPTH: usize = 256;
/// Maximum name-tree nodes visited during a single named-destination lookup.
const MAX_NAME_TREE_NODES: usize = 16_384;
/// Maximum cumulative name-tree nodes visited across one outline/link extraction.
const MAX_NAME_TREE_TOTAL_NODES: usize = 262_144;
/// Maximum nesting depth in a name tree.
const MAX_NAME_TREE_DEPTH: usize = 128;
/// Maximum key-value pairs scanned in a single `/Names` leaf array.
const MAX_NAME_TREE_LEAF_ENTRIES: usize = 65_536;
/// Maximum cumulative name-tree entries cached across one outline/link extraction.
const MAX_NAME_TREE_CACHE_ENTRIES: usize = 131_072;
/// Maximum annotations inspected on a single page.
const MAX_ANNOTS_PER_PAGE: usize = 65_536;
/// Maximum indirection hops when resolving destinations.
const MAX_DEST_INDIRECTION: usize = 4;
/// Maximum allowed length in bytes for an external URI.
const MAX_URI_LEN: usize = 8_192;

/// Annotation flag bit 2 (Hidden): do not display or interact.
const ANNOT_FLAG_HIDDEN: i32 = 1 << 1;
/// Annotation flag bit 6 (NoView): do not display on screen or interact.
const ANNOT_FLAG_NO_VIEW: i32 = 1 << 5;

/// A single entry in a PDF document's outline (bookmarks) tree, flattened in pre-order.
#[derive(Clone, Debug, PartialEq)]
pub struct OutlineEntry {
    /// Decoded outline item title.
    pub title: String,
    /// Zero-based nesting depth in the outline hierarchy.
    pub depth: usize,
    /// Resolved navigation target, if present and supported.
    pub target: Option<Target>,
}

/// A clickable link annotation on a PDF page.
#[derive(Clone, Debug, PartialEq)]
pub struct Link {
    /// Bounding rectangle `(x, y, width, height)` in displayed PDF points after
    /// crop-box intersection and page rotation, with top-left origin.
    pub rect: (f32, f32, f32, f32),
    /// Resolved navigation target.
    pub target: Target,
}

/// A resolved navigation target from an outline entry or link annotation.
#[derive(Clone, Debug, PartialEq)]
pub enum Target {
    /// Internal document destination: 0-based page index and displayed vertical
    /// offset `y` in PDF points from the top of the page (`0.0` if absent).
    Internal { page: usize, y: f32 },
    /// Validated external URI (`http`, `https`, or `mailto`).
    External(String),
}

impl super::Pdf {
    /// Extract the document outline (bookmarks) in pre-order traversal.
    pub fn outline(&self) -> Vec<OutlineEntry> {
        let xref = self.inner.xref();
        let Some(catalog) = xref.get::<Dict<'_>>(xref.root_id()) else {
            return Vec::new();
        };
        let Some(outlines_raw) = catalog.get_raw::<Dict<'_>>(OUTLINES) else {
            return Vec::new();
        };

        let mut ctx = NavContext::new(&self.inner, Some(catalog));
        ctx.extract_outline(outlines_raw)
    }

    /// Extract clickable link annotations on `page` (0-based) in displayed top-left point coordinates.
    pub fn links(&self, page: usize) -> Vec<Link> {
        let Some(pdf_page) = self.inner.pages().get(page) else {
            return Vec::new();
        };
        let Some(annots) = pdf_page.raw().get::<Array<'_>>(ANNOTS) else {
            return Vec::new();
        };

        let xref = self.inner.xref();
        let catalog = xref.get::<Dict<'_>>(xref.root_id());
        let mut ctx = NavContext::new(&self.inner, catalog);
        ctx.extract_links(pdf_page, &annots)
    }
}

#[derive(Default)]
struct NameTreeCache<'a> {
    leaves: HashMap<ObjectIdentifier, HashMap<Vec<u8>, Object<'a>>>,
    flat: HashMap<Vec<u8>, Object<'a>>,
    fully_indexed: bool,
    cached_entries: usize,
    total_nodes_visited: usize,
}

struct NavContext<'a> {
    pdf: &'a SyntaxPdf,
    xref: &'a XRef,
    catalog: Option<Dict<'a>>,
    page_map: Option<HashMap<ObjectIdentifier, usize>>,
    name_tree: NameTreeCache<'a>,
}

impl<'a> NavContext<'a> {
    fn new(pdf: &'a SyntaxPdf, catalog: Option<Dict<'a>>) -> Self {
        Self {
            pdf,
            xref: pdf.xref(),
            catalog,
            page_map: None,
            name_tree: NameTreeCache::default(),
        }
    }

    fn page_index(&mut self, id: ObjectIdentifier) -> Option<usize> {
        let map = self.page_map.get_or_insert_with(|| {
            let pages = self.pdf.pages();
            let mut m = HashMap::with_capacity(pages.len());
            for (idx, page) in pages.iter().enumerate() {
                if let Some(page_id) = page.raw().obj_id() {
                    m.insert(page_id, idx);
                }
            }
            m
        });
        map.get(&id).copied()
    }

    fn extract_outline(&mut self, outlines_raw: MaybeRef<Dict<'a>>) -> Vec<OutlineEntry> {
        let mut visited = HashSet::new();
        let Some((root, root_id)) = resolve_dict(self.xref, outlines_raw) else {
            return Vec::new();
        };
        if let Some(id) = root_id {
            visited.insert(id);
        }

        let Some(first_raw) = root.get_raw::<Dict<'a>>(FIRST) else {
            return Vec::new();
        };

        let mut entries = Vec::new();
        let mut stack: Vec<(MaybeRef<Dict<'a>>, usize)> = vec![(first_raw, 0)];

        while let Some((node_raw, depth)) = stack.pop() {
            if entries.len() >= MAX_OUTLINE_ENTRIES {
                break;
            }

            if let MaybeRef::Ref(r) = &node_raw {
                let id = ObjectIdentifier::from(*r);
                if !visited.insert(id) {
                    continue;
                }
            }

            let Some((node, _)) = resolve_dict(self.xref, node_raw) else {
                continue;
            };

            let title = node
                .get::<PdfString<'a>>(TITLE)
                .map(|s| decode_pdf_text_string(s.as_bytes()))
                .unwrap_or_default();
            let target = self.resolve_entry_target(&node);

            entries.push(OutlineEntry {
                title,
                depth,
                target,
            });

            // Push next sibling first so children (pushed second) are popped first (pre-order DFS).
            if let Some(next_raw) = node.get_raw::<Dict<'a>>(NEXT) {
                let already_seen = matches!(
                    &next_raw,
                    MaybeRef::Ref(r) if visited.contains(&ObjectIdentifier::from(*r))
                );
                if !already_seen {
                    stack.push((next_raw, depth));
                }
            }

            if depth < MAX_OUTLINE_DEPTH
                && let Some(child_raw) = node.get_raw::<Dict<'a>>(FIRST)
            {
                let already_seen = matches!(
                    &child_raw,
                    MaybeRef::Ref(r) if visited.contains(&ObjectIdentifier::from(*r))
                );
                if !already_seen {
                    stack.push((child_raw, depth + 1));
                }
            }
        }

        entries
    }

    fn extract_links(&mut self, page: &Page<'a>, annots: &Array<'a>) -> Vec<Link> {
        let mut links = Vec::new();
        let mut visited_annots = HashSet::new();

        for item in annots.raw_iter().take(MAX_ANNOTS_PER_PAGE) {
            let annot_dict = match item {
                MaybeRef::Ref(r) => {
                    let id = ObjectIdentifier::from(r);
                    if !visited_annots.insert(id) {
                        continue;
                    }
                    let Some(dict) = self.xref.get::<Dict<'a>>(id) else {
                        continue;
                    };
                    dict
                }
                MaybeRef::NotRef(Object::Dict(dict)) => dict,
                _ => continue,
            };

            if annot_dict.get::<Name<'a>>(SUBTYPE).as_deref() != Some(b"Link") {
                continue;
            }

            if annot_dict
                .get::<i32>(F)
                .is_some_and(|flags| (flags & (ANNOT_FLAG_HIDDEN | ANNOT_FLAG_NO_VIEW)) != 0)
            {
                continue;
            }

            let Some(pdf_rect) = annot_dict.get::<Rect>(RECT) else {
                continue;
            };
            let Some(rect) = transform_rect_to_display(page, pdf_rect) else {
                continue;
            };
            let Some(target) = self.resolve_entry_target(&annot_dict) else {
                continue;
            };

            links.push(Link { rect, target });
        }

        links
    }

    fn resolve_entry_target(&mut self, dict: &Dict<'a>) -> Option<Target> {
        if let Some(dest_obj) = dict.get::<Object<'a>>(DEST)
            && let Some(target) = self.resolve_dest_object(dest_obj, 0)
        {
            return Some(target);
        }
        if let Some(action) = dict.get::<Dict<'a>>(A) {
            return self.resolve_action(&action);
        }
        None
    }

    fn resolve_action(&mut self, action: &Dict<'a>) -> Option<Target> {
        let action_type = action.get::<Name<'a>>(S)?;
        match action_type.as_ref() {
            b"GoTo" => {
                let dest = action.get::<Object<'a>>(D)?;
                self.resolve_dest_object(dest, 0)
            }
            b"URI" => {
                let uri = action.get::<PdfString<'a>>(URI)?;
                let safe = sanitize_external_uri(uri.as_bytes())?;
                Some(Target::External(safe))
            }
            _ => None,
        }
    }

    fn resolve_dest_object(&mut self, obj: Object<'a>, depth: usize) -> Option<Target> {
        if depth >= MAX_DEST_INDIRECTION {
            return None;
        }
        match obj {
            Object::Array(arr) => self.resolve_explicit_dest(&arr),
            Object::Name(name) => self.resolve_named_dest(name.as_ref(), true, depth + 1),
            Object::String(s) => self.resolve_named_dest(s.as_bytes(), false, depth + 1),
            Object::Dict(dict) => {
                let inner = dict.get::<Object<'a>>(D)?;
                self.resolve_dest_object(inner, depth + 1)
            }
            _ => None,
        }
    }

    fn resolve_named_dest(
        &mut self,
        key: &[u8],
        prefer_dests_dict: bool,
        depth: usize,
    ) -> Option<Target> {
        self.catalog.as_ref()?;

        if prefer_dests_dict {
            if let Some(obj) = self.lookup_catalog_dests(key) {
                return self.resolve_dest_object(obj, depth);
            }
            if let Some(obj) = self.lookup_names_dests_tree(key) {
                return self.resolve_dest_object(obj, depth);
            }
        } else {
            if let Some(obj) = self.lookup_names_dests_tree(key) {
                return self.resolve_dest_object(obj, depth);
            }
            if let Some(obj) = self.lookup_catalog_dests(key) {
                return self.resolve_dest_object(obj, depth);
            }
        }

        None
    }

    fn lookup_catalog_dests(&self, key: &[u8]) -> Option<Object<'a>> {
        let dests = self.catalog.as_ref()?.get::<Dict<'a>>(DESTS)?;
        dests.get::<Object<'a>>(key)
    }

    fn lookup_names_dests_tree(&mut self, key: &[u8]) -> Option<Object<'a>> {
        if self.name_tree.fully_indexed {
            return self.name_tree.flat.get(key).cloned();
        }
        if let Some(obj) = self.name_tree.flat.get(key) {
            return Some(obj.clone());
        }
        if self.name_tree.total_nodes_visited >= MAX_NAME_TREE_TOTAL_NODES {
            return None;
        }

        let names_dict = self.catalog.as_ref()?.get::<Dict<'a>>(NAMES)?;
        let root_raw = names_dict.get_raw::<Dict<'a>>(DESTS)?;

        let mut visited = HashSet::new();
        let mut visited_nodes = 0usize;
        let mut pruned_any = false;
        let mut all_leaves_cached = true;
        let mut stack: Vec<(MaybeRef<Dict<'a>>, usize)> = vec![(root_raw, 0)];

        while let Some((node_raw, depth)) = stack.pop() {
            if visited_nodes >= MAX_NAME_TREE_NODES
                || self.name_tree.total_nodes_visited >= MAX_NAME_TREE_TOTAL_NODES
            {
                break;
            }

            if let MaybeRef::Ref(r) = &node_raw {
                let id = ObjectIdentifier::from(*r);
                if !visited.insert(id) {
                    continue;
                }
            }

            let Some((node, node_id)) = resolve_dict(self.xref, node_raw) else {
                continue;
            };
            visited_nodes += 1;
            self.name_tree.total_nodes_visited += 1;

            if let Some(limits) = node.get::<Array<'a>>(LIMITS) {
                let mut it = limits.raw_iter();
                let min_key = it
                    .next()
                    .and_then(|o| resolve_object(self.xref, o))
                    .and_then(Object::into_string);
                let max_key = it
                    .next()
                    .and_then(|o| resolve_object(self.xref, o))
                    .and_then(Object::into_string);
                if let (Some(min_k), Some(max_k)) = (min_key, max_key)
                    && min_k.as_bytes() <= max_k.as_bytes()
                    && (key < min_k.as_bytes() || key > max_k.as_bytes())
                {
                    pruned_any = true;
                    continue;
                }
            }

            if let Some(names_arr) = node.get::<Array<'a>>(NAMES) {
                if let Some(id) = node_id {
                    if let Some(leaf) = self.name_tree.leaves.get(&id) {
                        if let Some(obj) = leaf.get(key) {
                            return Some(obj.clone());
                        }
                    } else {
                        let (found, leaf_map, leaf_complete) =
                            self.scan_name_tree_leaf(&names_arr, key);
                        if leaf_complete {
                            self.name_tree.leaves.insert(id, leaf_map);
                        } else {
                            all_leaves_cached = false;
                        }
                        if found.is_some() {
                            return found;
                        }
                    }
                } else {
                    let (found, leaf_map, leaf_complete) =
                        self.scan_name_tree_leaf(&names_arr, key);
                    if leaf_complete {
                        for (k, v) in leaf_map {
                            self.name_tree.flat.entry(k).or_insert(v);
                        }
                    } else {
                        all_leaves_cached = false;
                    }
                    if found.is_some() {
                        if !pruned_any
                            && all_leaves_cached
                            && stack.is_empty()
                            && node.get::<Array<'a>>(KIDS).is_none()
                        {
                            self.name_tree.fully_indexed = true;
                        }
                        return found;
                    }
                }
            }

            if depth < MAX_NAME_TREE_DEPTH
                && let Some(kids) = node.get::<Array<'a>>(KIDS)
            {
                let mut children = Vec::new();
                for kid in kids.raw_iter().take(MAX_NAME_TREE_NODES) {
                    match kid {
                        MaybeRef::Ref(r) => {
                            if !visited.contains(&ObjectIdentifier::from(r)) {
                                children.push(MaybeRef::Ref(r));
                            }
                        }
                        MaybeRef::NotRef(Object::Dict(d)) => {
                            children.push(MaybeRef::NotRef(d));
                        }
                        _ => {}
                    }
                }
                for child in children.into_iter().rev() {
                    stack.push((child, depth + 1));
                }
            }
        }

        if !pruned_any && all_leaves_cached {
            for (_, leaf) in self.name_tree.leaves.drain() {
                for (k, v) in leaf {
                    self.name_tree.flat.entry(k).or_insert(v);
                }
            }
            self.name_tree.fully_indexed = true;
        }

        None
    }

    fn scan_name_tree_leaf(
        &mut self,
        names_arr: &Array<'a>,
        key: &[u8],
    ) -> (Option<Object<'a>>, HashMap<Vec<u8>, Object<'a>>, bool) {
        let mut found = None;
        let mut leaf_map = HashMap::new();
        let mut leaf_complete = true;
        let mut it = names_arr.raw_iter();

        for _ in 0..MAX_NAME_TREE_LEAF_ENTRIES {
            let Some(k_raw) = it.next() else {
                break;
            };
            let Some(v_raw) = it.next() else {
                break;
            };
            let Some(k_str) = resolve_object(self.xref, k_raw).and_then(Object::into_string) else {
                continue;
            };
            let Some(v_obj) = resolve_object(self.xref, v_raw) else {
                continue;
            };
            let k_bytes = k_str.as_bytes();
            if found.is_none() && k_bytes == key {
                found = Some(v_obj.clone());
            }
            if leaf_complete {
                if self.name_tree.cached_entries < MAX_NAME_TREE_CACHE_ENTRIES {
                    if !leaf_map.contains_key(k_bytes) {
                        leaf_map.insert(k_bytes.to_vec(), v_obj);
                        self.name_tree.cached_entries += 1;
                    }
                } else {
                    leaf_complete = false;
                    leaf_map.clear();
                    if found.is_some() {
                        break;
                    }
                }
            } else if found.is_some() {
                break;
            }
        }

        (found, leaf_map, leaf_complete)
    }

    fn resolve_explicit_dest(&mut self, arr: &Array<'a>) -> Option<Target> {
        let mut it = arr.raw_iter();
        let page_item = it.next()?;

        let page_idx = match page_item {
            MaybeRef::Ref(r) => self.page_index(ObjectIdentifier::from(r))?,
            MaybeRef::NotRef(Object::Dict(d)) => {
                let id = d.obj_id()?;
                self.page_index(id)?
            }
            _ => return None,
        };

        let pdf_page = self.pdf.pages().get(page_idx)?;

        let fit_type = it
            .next()
            .and_then(|item| resolve_object(self.xref, item))
            .and_then(Object::into_name);

        let mut next_opt_f64 = || -> Option<f64> {
            let item = it.next()?;
            let obj = resolve_object(self.xref, item)?;
            match obj {
                Object::Number(n) => {
                    let v = n.as_f64();
                    v.is_finite().then_some(v)
                }
                _ => None,
            }
        };

        let y = match fit_type.as_deref() {
            Some(b"XYZ") => {
                let left = next_opt_f64();
                let top = next_opt_f64();
                dest_point_to_display_y(pdf_page, left, top)
            }
            Some(b"FitH" | b"FitBH") => {
                let top = next_opt_f64();
                dest_point_to_display_y(pdf_page, None, top)
            }
            Some(b"FitV" | b"FitBV") => {
                let left = next_opt_f64();
                dest_point_to_display_y(pdf_page, left, None)
            }
            Some(b"FitR") => {
                let left = next_opt_f64();
                let bottom = next_opt_f64();
                let right = next_opt_f64();
                let top = next_opt_f64();
                match (left, bottom, right, top) {
                    (Some(l), Some(b), Some(r), Some(t)) => {
                        dest_rect_to_display_y(pdf_page, l, b, r, t)
                    }
                    _ => 0.0,
                }
            }
            _ => 0.0,
        };

        Some(Target::Internal { page: page_idx, y })
    }
}

fn resolve_object<'a>(xref: &'a XRef, item: MaybeRef<Object<'a>>) -> Option<Object<'a>> {
    match item {
        MaybeRef::Ref(r) => xref.get::<Object<'a>>(r.into()),
        MaybeRef::NotRef(obj) => Some(obj),
    }
}

fn resolve_dict<'a>(
    xref: &'a XRef,
    item: MaybeRef<Dict<'a>>,
) -> Option<(Dict<'a>, Option<ObjectIdentifier>)> {
    match item {
        MaybeRef::Ref(r) => {
            let id = ObjectIdentifier::from(r);
            xref.get::<Dict<'a>>(id).map(|dict| (dict, Some(id)))
        }
        MaybeRef::NotRef(dict) => {
            let id = dict.obj_id();
            Some((dict, id))
        }
    }
}

#[inline]
fn transform_point(coeffs: [f64; 6], x: f64, y: f64) -> (f64, f64) {
    (
        coeffs[0] * x + coeffs[2] * y + coeffs[4],
        coeffs[1] * x + coeffs[3] * y + coeffs[5],
    )
}

fn transform_rect_to_display(page: &Page<'_>, rect: Rect) -> Option<(f32, f32, f32, f32)> {
    if !rect.x0.is_finite() || !rect.y0.is_finite() || !rect.x1.is_finite() || !rect.y1.is_finite()
    {
        return None;
    }

    let coeffs = page.initial_transform(true).as_coeffs();
    let (page_w, page_h) = page.render_dimensions();
    if !page_w.is_finite() || !page_h.is_finite() || page_w <= 0.0 || page_h <= 0.0 {
        return None;
    }

    let corners = [
        transform_point(coeffs, rect.x0, rect.y0),
        transform_point(coeffs, rect.x1, rect.y0),
        transform_point(coeffs, rect.x1, rect.y1),
        transform_point(coeffs, rect.x0, rect.y1),
    ];

    let min_x = corners
        .iter()
        .map(|&(x, _)| x)
        .fold(f64::INFINITY, f64::min);
    let max_x = corners
        .iter()
        .map(|&(x, _)| x)
        .fold(f64::NEG_INFINITY, f64::max);
    let min_y = corners
        .iter()
        .map(|&(_, y)| y)
        .fold(f64::INFINITY, f64::min);
    let max_y = corners
        .iter()
        .map(|&(_, y)| y)
        .fold(f64::NEG_INFINITY, f64::max);

    if !min_x.is_finite() || !max_x.is_finite() || !min_y.is_finite() || !max_y.is_finite() {
        return None;
    }

    let x0 = (min_x as f32).clamp(0.0, page_w);
    let x1 = (max_x as f32).clamp(0.0, page_w);
    let y0 = (min_y as f32).clamp(0.0, page_h);
    let y1 = (max_y as f32).clamp(0.0, page_h);

    let width = x1 - x0;
    let height = y1 - y0;
    if width <= 0.0 || height <= 0.0 {
        return None;
    }

    Some((x0, y0, width, height))
}

fn dest_point_to_display_y(page: &Page<'_>, pdf_x: Option<f64>, pdf_y: Option<f64>) -> f32 {
    let [_, b, _, d, _, f] = page.initial_transform(true).as_coeffs();
    let (_, page_h) = page.render_dimensions();

    let raw_y = if b.abs() > d.abs() {
        // 90° or 270° rotated page: displayed Y depends on PDF X.
        match pdf_x {
            Some(x) => b * x + f,
            None => return 0.0,
        }
    } else {
        // 0° or 180° page: displayed Y depends on PDF Y.
        match pdf_y {
            Some(y) => d * y + f,
            None => return 0.0,
        }
    };

    clamp_display_y(raw_y, page_h)
}

fn dest_rect_to_display_y(page: &Page<'_>, left: f64, bottom: f64, right: f64, top: f64) -> f32 {
    let coeffs = page.initial_transform(true).as_coeffs();
    let (_, page_h) = page.render_dimensions();

    let corners = [
        transform_point(coeffs, left, bottom),
        transform_point(coeffs, right, bottom),
        transform_point(coeffs, right, top),
        transform_point(coeffs, left, top),
    ];

    let min_y = corners
        .iter()
        .map(|&(_, y)| y)
        .fold(f64::INFINITY, f64::min);

    clamp_display_y(min_y, page_h)
}

fn clamp_display_y(raw_y: f64, page_h: f32) -> f32 {
    if !raw_y.is_finite() || !page_h.is_finite() || page_h <= 0.0 {
        return 0.0;
    }
    (raw_y as f32).clamp(0.0, page_h)
}

/// Validate and return a safe external URI (`http`, `https`, or `mailto` only).
pub(crate) fn sanitize_external_uri(raw_bytes: &[u8]) -> Option<String> {
    if raw_bytes.is_empty() || raw_bytes.len() > MAX_URI_LEN {
        return None;
    }

    // Reject ASCII control characters (including NUL, CR, LF, TAB) and DEL.
    if raw_bytes.iter().any(|&b| b < 0x20 || b == 0x7F) {
        return None;
    }

    let raw = std::str::from_utf8(raw_bytes).ok()?;
    let trimmed = raw.trim_matches(' ');
    if trimmed.is_empty() || trimmed.len() > MAX_URI_LEN {
        return None;
    }

    // Reject control chars, any whitespace (ASCII or Unicode), bidi spoofing controls,
    // and RFC 3986 disallowed delimiters (`\`, `<`, `>`, `"`, `` ` ``).
    if trimmed.chars().any(|ch| {
        ch.is_control()
            || ch.is_whitespace()
            || is_bidi_format_char(ch)
            || matches!(ch, '\\' | '<' | '>' | '"' | '`')
    }) {
        return None;
    }

    let colon_idx = trimmed.find(':')?;
    let scheme = &trimmed[..colon_idx];
    let rest = &trimmed[colon_idx + 1..];

    if scheme.eq_ignore_ascii_case("http") || scheme.eq_ignore_ascii_case("https") {
        let after_slashes = rest.strip_prefix("//")?;
        let authority_end = after_slashes
            .find(['/', '?', '#'])
            .unwrap_or(after_slashes.len());
        let authority = &after_slashes[..authority_end];
        if !is_valid_http_authority(authority) {
            return None;
        }
        Some(trimmed.to_string())
    } else if scheme.eq_ignore_ascii_case("mailto") {
        if rest.is_empty() || rest.starts_with("//") {
            return None;
        }
        let addr_part = rest.split('?').next().unwrap_or("");
        if addr_part.is_empty() {
            return None;
        }
        let all_valid = addr_part.split(',').all(|rcpt| {
            let mut parts = rcpt.split('@');
            match (parts.next(), parts.next(), parts.next()) {
                (Some(local), Some(domain), None) => {
                    is_valid_mailto_local(local) && is_valid_host_name(domain, false)
                }
                _ => false,
            }
        });
        if !all_valid {
            return None;
        }
        Some(trimmed.to_string())
    } else {
        None
    }
}

fn is_bidi_format_char(ch: char) -> bool {
    matches!(
        ch,
        '\u{061C}' | '\u{200E}' | '\u{200F}' | '\u{202A}'..='\u{202E}' | '\u{2066}'..='\u{2069}'
    )
}

fn is_valid_mailto_local(local: &str) -> bool {
    !local.is_empty()
        && !local
            .bytes()
            .any(|b| matches!(b, b'/' | b'\\' | b'#' | b'?'))
}

fn is_valid_port(port: &str) -> bool {
    !port.is_empty()
        && port.bytes().all(|b| b.is_ascii_digit())
        && port.parse::<u16>().is_ok_and(|p| p > 0)
}

fn is_valid_http_userinfo(userinfo: &str) -> bool {
    !userinfo.is_empty()
        && userinfo.bytes().all(|b| {
            b.is_ascii_alphanumeric()
                || matches!(
                    b,
                    b'-' | b'.'
                        | b'_'
                        | b'~'
                        | b'%'
                        | b'!'
                        | b'$'
                        | b'&'
                        | b'\''
                        | b'('
                        | b')'
                        | b'*'
                        | b'+'
                        | b','
                        | b';'
                        | b'='
                        | b':'
                )
        })
}

fn is_valid_host_name(host: &str, allow_trailing_dot_and_pct: bool) -> bool {
    if host.is_empty() || host.starts_with('.') || host.contains("..") {
        return false;
    }
    if !allow_trailing_dot_and_pct && host.ends_with('.') {
        return false;
    }
    if !host.chars().any(char::is_alphanumeric) {
        return false;
    }
    host.bytes().all(|b| {
        b.is_ascii_alphanumeric()
            || matches!(b, b'-' | b'.')
            || (allow_trailing_dot_and_pct && matches!(b, b'_' | b'~' | b'%'))
            || !b.is_ascii()
    })
}

fn is_valid_http_authority(authority: &str) -> bool {
    if authority.is_empty() {
        return false;
    }

    let hostport = match authority.split_once('@') {
        Some((userinfo, hp)) => {
            if !is_valid_http_userinfo(userinfo) || hp.contains('@') {
                return false;
            }
            hp
        }
        None => authority,
    };
    if hostport.is_empty() {
        return false;
    }

    if let Some(after_open) = hostport.strip_prefix('[') {
        let Some((ipv6, rest)) = after_open.split_once(']') else {
            return false;
        };
        if ipv6.parse::<Ipv6Addr>().is_err() {
            return false;
        }
        if rest.is_empty() {
            return true;
        }
        let Some(port) = rest.strip_prefix(':') else {
            return false;
        };
        is_valid_port(port)
    } else {
        let (host, port) = match hostport.split_once(':') {
            Some((h, p)) => (h, Some(p)),
            None => (hostport, None),
        };
        if let Some(p) = port
            && !is_valid_port(p)
        {
            return false;
        }
        is_valid_host_name(host, true)
    }
}

/// Decode a PDF text string (UTF-16BE/LE BOM, UTF-8 BOM, or PDFDocEncoding).
fn decode_pdf_text_string(bytes: &[u8]) -> String {
    if let Some(rest) = bytes.strip_prefix(&[0xFE, 0xFF]) {
        let units = rest
            .as_chunks::<2>()
            .0
            .iter()
            .copied()
            .map(u16::from_be_bytes);
        return char::decode_utf16(units)
            .map(|res| res.unwrap_or(char::REPLACEMENT_CHARACTER))
            .collect();
    }

    if let Some(rest) = bytes.strip_prefix(&[0xFF, 0xFE]) {
        let units = rest
            .as_chunks::<2>()
            .0
            .iter()
            .copied()
            .map(u16::from_le_bytes);
        return char::decode_utf16(units)
            .map(|res| res.unwrap_or(char::REPLACEMENT_CHARACTER))
            .collect();
    }

    if let Some(rest) = bytes.strip_prefix(&[0xEF, 0xBB, 0xBF]) {
        return String::from_utf8_lossy(rest).into_owned();
    }

    bytes.iter().map(|&b| decode_pdf_doc_byte(b)).collect()
}

fn decode_pdf_doc_byte(b: u8) -> char {
    const AT_0X18: [char; 8] = [
        '\u{02D8}', '\u{02C7}', '\u{02C6}', '\u{02D9}', '\u{02DD}', '\u{02DB}', '\u{02DA}',
        '\u{02DC}',
    ];
    const AT_0X80: [char; 31] = [
        '\u{2022}', '\u{2020}', '\u{2021}', '\u{2026}', '\u{2014}', '\u{2013}', '\u{0192}',
        '\u{2044}', '\u{2039}', '\u{203A}', '\u{2212}', '\u{2030}', '\u{201E}', '\u{201C}',
        '\u{201D}', '\u{2018}', '\u{2019}', '\u{201A}', '\u{2122}', '\u{FB01}', '\u{FB02}',
        '\u{0141}', '\u{0152}', '\u{0160}', '\u{0178}', '\u{017D}', '\u{0131}', '\u{0142}',
        '\u{0153}', '\u{0161}', '\u{017E}',
    ];

    match b {
        0x18..=0x1F => AT_0X18[(b - 0x18) as usize],
        0x80..=0x9E => AT_0X80[(b - 0x80) as usize],
        0x9F | 0xAD => char::REPLACEMENT_CHARACTER,
        0xA0 => '\u{20AC}',
        _ => char::from(b),
    }
}

#[cfg(test)]
mod tests {
    use super::super::Pdf;
    use super::*;

    fn build_synthetic_pdf(objects: &[&str]) -> Pdf {
        let mut out = Vec::new();
        out.extend_from_slice(b"%PDF-1.4\n");
        let mut offsets = Vec::with_capacity(objects.len());

        for (idx, body) in objects.iter().enumerate() {
            offsets.push(out.len());
            let obj_num = idx + 1;
            out.extend_from_slice(format!("{obj_num} 0 obj\n{body}\nendobj\n").as_bytes());
        }

        let xref_offset = out.len();
        out.extend_from_slice(format!("xref\n0 {}\n", objects.len() + 1).as_bytes());
        out.extend_from_slice(b"0000000000 65535 f \n");
        for offset in offsets {
            out.extend_from_slice(format!("{offset:010} 00000 n \n").as_bytes());
        }
        out.extend_from_slice(
            format!(
                "trailer\n<< /Size {} /Root 1 0 R >>\nstartxref\n{xref_offset}\n%%EOF\n",
                objects.len() + 1
            )
            .as_bytes(),
        );

        Pdf::from_bytes(out).expect("synthetic PDF should parse")
    }

    fn assert_approx(actual: f32, expected: f32) {
        assert!(
            (actual - expected).abs() <= 1e-3,
            "expected {expected}, got {actual}"
        );
    }

    fn assert_rect_approx(actual: (f32, f32, f32, f32), expected: (f32, f32, f32, f32)) {
        assert_approx(actual.0, expected.0);
        assert_approx(actual.1, expected.1);
        assert_approx(actual.2, expected.2);
        assert_approx(actual.3, expected.3);
    }

    #[test]
    fn empty_outline_and_links_and_out_of_bounds_page() {
        let pdf = build_synthetic_pdf(&[
            "<< /Type /Catalog /Pages 2 0 R >>",
            "<< /Type /Pages /Kids [ 3 0 R ] /Count 1 >>",
            "<< /Type /Page /Parent 2 0 R /MediaBox [ 0 0 612 792 ] >>",
        ]);

        assert!(pdf.outline().is_empty());
        assert!(pdf.links(0).is_empty());
        assert!(pdf.links(1).is_empty());
        assert!(pdf.links(usize::MAX).is_empty());
    }

    #[test]
    fn outline_hierarchy_encodings_and_targets() {
        // UTF-16BE for "فصل ۱" (U+0641 U+0635 U+0644 U+0020 U+06F1):
        // FEFF 0641 0635 0644 0020 06F1
        // UTF-8 BOM for "UTF8–OK": EFBBBF 55544638 E28093 4F4B
        let pdf = build_synthetic_pdf(&[
            // 1: Catalog
            "<< /Type /Catalog /Pages 2 0 R /Outlines 5 0 R >>",
            // 2: Pages
            "<< /Type /Pages /Kids [ 3 0 R 4 0 R ] /Count 2 >>",
            // 3: Page 0 (612 x 792)
            "<< /Type /Page /Parent 2 0 R /MediaBox [ 0 0 612 792 ] >>",
            // 4: Page 1 (612 x 792)
            "<< /Type /Page /Parent 2 0 R /MediaBox [ 0 0 612 792 ] >>",
            // 5: Outlines root
            "<< /Type /Outlines /First 6 0 R /Last 10 0 R /Count 5 >>",
            // 6: Depth 0, closed parent (/Count -2), explicit XYZ dest on page 0 (y=792-700=92)
            "<< /Title (Intro \\204 \\240) /Parent 5 0 R /First 7 0 R /Last 8 0 R /Next 9 0 R /Count -2 /Dest [ 3 0 R /XYZ 0 700 0 ] >>",
            // 7: Depth 1, GoTo action to page 1 FitH 500 (y=792-500=292), has child 11
            "<< /Title <FEFF064106350644002006F1> /Parent 6 0 R /First 11 0 R /Last 11 0 R /Next 8 0 R /A << /S /GoTo /D [ 4 0 R /FitH 500 ] >> >>",
            // 8: Depth 1, section header without target
            "<< /Title <EFBBBF55544638E280934F4B> /Parent 6 0 R /Prev 7 0 R >>",
            // 9: Depth 0, safe external URI
            "<< /Title (Website) /Parent 5 0 R /Prev 6 0 R /Next 10 0 R /A << /S /URI /URI (https://example.com/docs) >> >>",
            // 10: Depth 0, unsafe javascript URI -> kept in outline with target: None
            "<< /Title (Unsafe) /Parent 5 0 R /Prev 9 0 R /A << /S /URI /URI (javascript:alert\\(1\\)) >> >>",
            // 11: Depth 2, Fit dest -> y = 0.0
            "<< /Title (Deep) /Parent 7 0 R /Dest [ 4 0 R /Fit ] >>",
        ]);

        let outline = pdf.outline();
        assert_eq!(outline.len(), 6);

        assert_eq!(outline[0].title, "Intro \u{2014} \u{20AC}");
        assert_eq!(outline[0].depth, 0);
        assert_eq!(
            outline[0].target,
            Some(Target::Internal { page: 0, y: 92.0 })
        );

        assert_eq!(outline[1].title, "فصل ۱");
        assert_eq!(outline[1].depth, 1);
        assert_eq!(
            outline[1].target,
            Some(Target::Internal { page: 1, y: 292.0 })
        );

        assert_eq!(outline[2].title, "Deep");
        assert_eq!(outline[2].depth, 2);
        assert_eq!(
            outline[2].target,
            Some(Target::Internal { page: 1, y: 0.0 })
        );

        assert_eq!(outline[3].title, "UTF8\u{2013}OK");
        assert_eq!(outline[3].depth, 1);
        assert_eq!(outline[3].target, None);

        assert_eq!(outline[4].title, "Website");
        assert_eq!(outline[4].depth, 0);
        assert_eq!(
            outline[4].target,
            Some(Target::External("https://example.com/docs".to_string()))
        );

        assert_eq!(outline[5].title, "Unsafe");
        assert_eq!(outline[5].depth, 0);
        assert_eq!(outline[5].target, None);
    }

    #[test]
    fn explicit_and_named_destinations_both_dests_dict_and_name_tree() {
        let pdf = build_synthetic_pdf(&[
            // 1: Catalog with both PDF 1.1 /Dests and PDF 1.2 /Names -> /Dests
            "<< /Type /Catalog /Pages 2 0 R /Outlines 9 0 R /Dests 5 0 R /Names << /Dests 6 0 R >> >>",
            // 2: Pages
            "<< /Type /Pages /Kids [ 3 0 R 4 0 R ] /Count 2 >>",
            // 3: Page 0 (400 x 600)
            "<< /Type /Page /Parent 2 0 R /MediaBox [ 0 0 400 600 ] >>",
            // 4: Page 1 (400 x 600)
            "<< /Type /Page /Parent 2 0 R /MediaBox [ 0 0 400 600 ] >>",
            // 5: PDF 1.1 /Dests dict (direct array + dict with /D)
            "<< /OldDirect [ 3 0 R /XYZ 10 450 0 ] /OldWrapped << /D [ 4 0 R /FitBH 300 ] >> >>",
            // 6: PDF 1.2 /Names/Dests root with 2 /Kids
            "<< /Kids [ 7 0 R 8 0 R ] >>",
            // 7: Left leaf
            "<< /Limits [ (alpha) (beta) ] /Names [ (alpha) [ 3 0 R /FitR 20 100 180 500 ] (beta) << /D [ 4 0 R /XYZ null null 0 ] >> ] >>",
            // 8: Right leaf
            "<< /Limits [ (gamma) (omega) ] /Names [ (gamma) [ 4 0 R /FitB ] (omega) [ 3 0 R /XYZ 0 900 0 ] ] >>",
            // 9: Outlines root
            "<< /Type /Outlines /First 10 0 R >>",
            // 10: Name lookup in /Dests direct
            "<< /Title (T1) /Next 11 0 R /Dest /OldDirect >>",
            // 11: Name lookup in /Dests wrapped
            "<< /Title (T2) /Next 12 0 R /A << /S /GoTo /D /OldWrapped >> >>",
            // 12: String lookup in Name Tree left leaf (FitR top=500 -> y=600-500=100)
            "<< /Title (T3) /Next 13 0 R /Dest (alpha) >>",
            // 13: String lookup in Name Tree wrapped with null top -> y=0
            "<< /Title (T4) /Next 14 0 R /A << /S /GoTo /D (beta) >> >>",
            // 14: String lookup in Name Tree right leaf (FitB -> y=0)
            "<< /Title (T5) /Next 15 0 R /Dest (gamma) >>",
            // 15: Clamped top=900 on 600pt page -> y=0.0
            "<< /Title (T6) /Next 16 0 R /Dest (omega) >>",
            // 16: Missing named dest -> None
            "<< /Title (T7) /Next 17 0 R /Dest (missing) >>",
            // 17: Invalid page reference (Catalog 1 0 R is not a Page) -> None
            "<< /Title (T8) /Dest [ 1 0 R /Fit ] >>",
        ]);

        let outline = pdf.outline();
        assert_eq!(outline.len(), 8);
        assert_eq!(
            outline[0].target,
            Some(Target::Internal { page: 0, y: 150.0 })
        );
        assert_eq!(
            outline[1].target,
            Some(Target::Internal { page: 1, y: 300.0 })
        );
        assert_eq!(
            outline[2].target,
            Some(Target::Internal { page: 0, y: 100.0 })
        );
        assert_eq!(
            outline[3].target,
            Some(Target::Internal { page: 1, y: 0.0 })
        );
        assert_eq!(
            outline[4].target,
            Some(Target::Internal { page: 1, y: 0.0 })
        );
        assert_eq!(
            outline[5].target,
            Some(Target::Internal { page: 0, y: 0.0 })
        );
        assert_eq!(outline[6].target, None);
        assert_eq!(outline[7].target, None);
    }

    #[test]
    fn links_respect_crop_and_all_rotations() {
        // MediaBox [0 0 400 600], CropBox [50 100 350 500] -> base 300 x 400.
        // PDF rect [50 100 100 150] (bottom-left 50x50 corner of crop box):
        //   Rot 0   (300x400): (0, 350, 50, 50)
        //   Rot 90  (400x300): (0, 0, 50, 50)
        //   Rot 180 (300x400): (250, 0, 50, 50)
        //   Rot 270 (400x300): (350, 250, 50, 50)
        let pdf = build_synthetic_pdf(&[
            // 1: Catalog
            "<< /Type /Catalog /Pages 2 0 R >>",
            // 2: Pages
            "<< /Type /Pages /Kids [ 3 0 R 4 0 R 5 0 R 6 0 R ] /Count 4 >>",
            // 3: Page 0 (Rot 0)
            "<< /Type /Page /Parent 2 0 R /MediaBox [ 0 0 400 600 ] /CropBox [ 50 100 350 500 ] /Rotate 0 /Annots [ 7 0 R 8 0 R 9 0 R 10 0 R 11 0 R 999 0 R 12 0 R ] >>",
            // 4: Page 1 (Rot 90)
            "<< /Type /Page /Parent 2 0 R /MediaBox [ 0 0 400 600 ] /CropBox [ 50 100 350 500 ] /Rotate 90 /Annots [ 13 0 R 14 0 R 15 0 R ] >>",
            // 5: Page 2 (Rot 180)
            "<< /Type /Page /Parent 2 0 R /MediaBox [ 0 0 400 600 ] /CropBox [ 50 100 350 500 ] /Rotate 180 /Annots [ 16 0 R ] >>",
            // 6: Page 3 (Rot 270)
            "<< /Type /Page /Parent 2 0 R /MediaBox [ 0 0 400 600 ] /CropBox [ 50 100 350 500 ] /Rotate 270 /Annots [ 17 0 R 18 0 R ] >>",
            // 7: Page 0 in-crop link -> GoTo Page 1 /XYZ 150 200 0 (Rot 90: y_disp = x_pdf - 50 = 100)
            "<< /Type /Annot /Subtype /Link /Rect [ 50 100 100 150 ] /F 4 /A << /S /GoTo /D [ 4 0 R /XYZ 150 200 0 ] >> >>",
            // 8: Page 0 outside-crop link -> skipped
            "<< /Type /Annot /Subtype /Link /Rect [ 0 0 40 40 ] /A << /S /URI /URI (https://example.com/outside) >> >>",
            // 9: Page 0 non-link annotation -> skipped
            "<< /Type /Annot /Subtype /Ink /Rect [ 60 110 120 170 ] >>",
            // 10: Page 0 hidden link -> skipped
            "<< /Type /Annot /Subtype /Link /Rect [ 60 110 120 170 ] /F 2 /A << /S /URI /URI (https://example.com/hidden) >> >>",
            // 11: Page 0 NoView link -> skipped
            "<< /Type /Annot /Subtype /Link /Rect [ 60 110 120 170 ] /F 32 /A << /S /URI /URI (https://example.com/noview) >> >>",
            // 12: Page 0 after broken 999 0 R, partially clipped to crop box [20 80 100 150] -> [0, 350, 50, 50]
            "<< /Type /Annot /Subtype /Link /Rect [ 20 80 100 150 ] /Dest [ 3 0 R /FitH 400 ] >>",
            // 13: Page 1 (Rot 90) link -> dest on Page 2 (Rot 180) /XYZ 100 180 0 (y_disp = 180 - 100 = 80)
            "<< /Type /Annot /Subtype /Link /Rect [ 50 100 100 150 ] /Dest [ 5 0 R /XYZ 100 180 0 ] >>",
            // 14: Page 1 (Rot 90) link -> dest on Page 1 /FitV 200 (y_disp = 200 - 50 = 150)
            "<< /Type /Annot /Subtype /Link /Rect [ 100 200 150 260 ] /Dest [ 4 0 R /FitV 200 ] >>",
            // 15: Page 1 (Rot 90) link -> dest on Page 1 /FitH 300 (no x_pdf -> y_disp = 0)
            "<< /Type /Annot /Subtype /Link /Rect [ 150 200 200 260 ] /Dest [ 4 0 R /FitH 300 ] >>",
            // 16: Page 2 (Rot 180) link -> dest on Page 3 (Rot 270) /XYZ 250 300 0 (y_disp = 350 - 250 = 100)
            "<< /Type /Annot /Subtype /Link /Rect [ 50 100 100 150 ] /Dest [ 6 0 R /XYZ 250 300 0 ] >>",
            // 17: Page 3 (Rot 270) link -> dest on Page 3 /XYZ null 300 0 (missing x_pdf -> y_disp = 0, not page_h)
            "<< /Type /Annot /Subtype /Link /Rect [ 50 100 100 150 ] /Dest [ 6 0 R /XYZ null 300 0 ] >>",
            // 18: Page 3 (Rot 270) link -> dest on Page 3 /FitR 100 150 200 300 (y_disp min = 350 - 200 = 150)
            "<< /Type /Annot /Subtype /Link /Rect [ 100 150 200 250 ] /Dest [ 6 0 R /FitR 100 150 200 300 ] >>",
        ]);

        let l0 = pdf.links(0);
        assert_eq!(l0.len(), 2);
        assert_rect_approx(l0[0].rect, (0.0, 350.0, 50.0, 50.0));
        assert_eq!(l0[0].target, Target::Internal { page: 1, y: 100.0 });
        assert_rect_approx(l0[1].rect, (0.0, 350.0, 50.0, 50.0));
        assert_eq!(l0[1].target, Target::Internal { page: 0, y: 100.0 });

        let l1 = pdf.links(1);
        assert_eq!(l1.len(), 3);
        assert_rect_approx(l1[0].rect, (0.0, 0.0, 50.0, 50.0));
        assert_eq!(l1[0].target, Target::Internal { page: 2, y: 80.0 });
        assert_rect_approx(l1[1].rect, (100.0, 50.0, 60.0, 50.0));
        assert_eq!(l1[1].target, Target::Internal { page: 1, y: 150.0 });
        assert_rect_approx(l1[2].rect, (100.0, 100.0, 60.0, 50.0));
        assert_eq!(l1[2].target, Target::Internal { page: 1, y: 0.0 });

        let l2 = pdf.links(2);
        assert_eq!(l2.len(), 1);
        assert_rect_approx(l2[0].rect, (250.0, 0.0, 50.0, 50.0));
        assert_eq!(l2[0].target, Target::Internal { page: 3, y: 100.0 });

        let l3 = pdf.links(3);
        assert_eq!(l3.len(), 2);
        assert_rect_approx(l3[0].rect, (350.0, 250.0, 50.0, 50.0));
        assert_eq!(l3[0].target, Target::Internal { page: 3, y: 0.0 });
        assert_rect_approx(l3[1].rect, (250.0, 150.0, 100.0, 100.0));
        assert_eq!(l3[1].target, Target::Internal { page: 3, y: 150.0 });
    }

    #[test]
    fn external_uri_filtering_allows_only_safe_http_https_mailto() {
        let pdf = build_synthetic_pdf(&[
            "<< /Type /Catalog /Pages 2 0 R >>",
            "<< /Type /Pages /Kids [ 3 0 R ] /Count 1 >>",
            "<< /Type /Page /Parent 2 0 R /MediaBox [ 0 0 200 200 ] /Annots [ 4 0 R 5 0 R 6 0 R 7 0 R 8 0 R 9 0 R 10 0 R 11 0 R 12 0 R 13 0 R 14 0 R 15 0 R 16 0 R ] >>",
            // 4: valid https
            "<< /Type /Annot /Subtype /Link /Rect [ 0 0 20 20 ] /A << /S /URI /URI (https://example.com/path?a=1#frag) >> >>",
            // 5: valid http with IPv6 + port
            "<< /Type /Annot /Subtype /Link /Rect [ 0 0 20 20 ] /A << /S /URI /URI (http://[::1]:8080/test) >> >>",
            // 6: valid mailto
            "<< /Type /Annot /Subtype /Link /Rect [ 0 0 20 20 ] /A << /S /URI /URI (mailto:alice@example.com?subject=Hello) >> >>",
            // 7: valid uppercase scheme with outer spaces
            "<< /Type /Annot /Subtype /Link /Rect [ 0 0 20 20 ] /A << /S /URI /URI (  HTTPS://Example.Org/  ) >> >>",
            // 8: javascript rejected
            "<< /Type /Annot /Subtype /Link /Rect [ 0 0 20 20 ] /A << /S /URI /URI (javascript:alert\\(1\\)) >> >>",
            // 9: file rejected
            "<< /Type /Annot /Subtype /Link /Rect [ 0 0 20 20 ] /A << /S /URI /URI (file:///etc/passwd) >> >>",
            // 10: data rejected
            "<< /Type /Annot /Subtype /Link /Rect [ 0 0 20 20 ] /A << /S /URI /URI (data:text/html,hi) >> >>",
            // 11: ftp rejected
            "<< /Type /Annot /Subtype /Link /Rect [ 0 0 20 20 ] /A << /S /URI /URI (ftp://example.com/a) >> >>",
            // 12: control char (LF) rejected
            "<< /Type /Annot /Subtype /Link /Rect [ 0 0 20 20 ] /A << /S /URI /URI (https://example.com\\nEvil) >> >>",
            // 13: empty authority rejected
            "<< /Type /Annot /Subtype /Link /Rect [ 0 0 20 20 ] /A << /S /URI /URI (https://) >> >>",
            // 14: invalid mailto rejected
            "<< /Type /Annot /Subtype /Link /Rect [ 0 0 20 20 ] /A << /S /URI /URI (mailto:not-an-email) >> >>",
            // 15: /Launch action rejected
            "<< /Type /Annot /Subtype /Link /Rect [ 0 0 20 20 ] /A << /S /Launch /F (/bin/sh) >> >>",
            // 16: /JavaScript action rejected
            "<< /Type /Annot /Subtype /Link /Rect [ 0 0 20 20 ] /A << /S /JavaScript /JS (app.alert\\(1\\)) >> >>",
        ]);

        let links = pdf.links(0);
        let urls: Vec<&str> = links
            .iter()
            .filter_map(|l| match &l.target {
                Target::External(u) => Some(u.as_str()),
                _ => None,
            })
            .collect();

        assert_eq!(
            urls,
            vec![
                "https://example.com/path?a=1#frag",
                "http://[::1]:8080/test",
                "mailto:alice@example.com?subject=Hello",
                "HTTPS://Example.Org/",
            ]
        );
    }

    #[test]
    fn bounded_cycle_handling_in_outlines_name_tree_and_dests() {
        let pdf = build_synthetic_pdf(&[
            // 1: Catalog
            "<< /Type /Catalog /Pages 2 0 R /Outlines 4 0 R /Dests 8 0 R /Names << /Dests 9 0 R >> >>",
            // 2: Pages
            "<< /Type /Pages /Kids [ 3 0 R ] /Count 1 >>",
            // 3: Page 0
            "<< /Type /Page /Parent 2 0 R /MediaBox [ 0 0 612 792 ] >>",
            // 4: Outlines root
            "<< /Type /Outlines /First 5 0 R >>",
            // 5: A -> First = B, Next = B (self/cross cycle) + cyclic named dest /LoopA
            "<< /Title (A) /First 6 0 R /Next 7 0 R /Dest /LoopA >>",
            // 6: B -> First = A (parent cycle), Next = 4 0 R (root cycle) + cyclic name tree lookup
            "<< /Title (B) /First 5 0 R /Next 4 0 R /Dest (tree_missing) >>",
            // 7: C -> Next = C (self sibling cycle), valid dest
            "<< /Title (C) /Next 7 0 R /Dest [ 3 0 R /Fit ] >>",
            // 8: /Dests with mutually recursive named destinations
            "<< /LoopA /LoopB /LoopB /LoopA >>",
            // 9: Cyclic Name Tree root -> Kids [ 10 0 R ]
            "<< /Kids [ 10 0 R ] >>",
            // 10: Cyclic Name Tree child -> Kids [ 9 0 R 10 0 R ]
            "<< /Kids [ 9 0 R 10 0 R ] >>",
        ]);

        let outline = pdf.outline();
        assert_eq!(outline.len(), 3);
        assert_eq!(outline[0].title, "A");
        assert_eq!(outline[0].depth, 0);
        assert_eq!(outline[0].target, None);

        assert_eq!(outline[1].title, "B");
        assert_eq!(outline[1].depth, 1);
        assert_eq!(outline[1].target, None);

        assert_eq!(outline[2].title, "C");
        assert_eq!(outline[2].depth, 0);
        assert_eq!(
            outline[2].target,
            Some(Target::Internal { page: 0, y: 0.0 })
        );
    }

    #[test]
    fn malformed_and_cyclic_outline_targets_and_deep_nesting() {
        // 1) Broken /Outlines target returns empty without panicking.
        let broken_root = build_synthetic_pdf(&[
            "<< /Type /Catalog /Pages 2 0 R /Outlines 999 0 R >>",
            "<< /Type /Pages /Kids [ 3 0 R ] /Count 1 >>",
            "<< /Type /Page /Parent 2 0 R /MediaBox [ 0 0 612 792 ] >>",
        ]);
        assert!(broken_root.outline().is_empty());

        // 2) Self-cyclic /D dict with fallback /A, over-indirected /D chain, truncated dest,
        // malformed XYZ coordinates, reversed /Limits in name tree, and broken /First.
        let pdf = build_synthetic_pdf(&[
            // 1: Catalog
            "<< /Type /Catalog /Pages 2 0 R /Outlines 4 0 R /Names << /Dests 15 0 R >> >>",
            // 2: Pages
            "<< /Type /Pages /Kids [ 3 0 R ] /Count 1 >>",
            // 3: Page 0 (612 x 792)
            "<< /Type /Page /Parent 2 0 R /MediaBox [ 0 0 612 792 ] >>",
            // 4: Outlines root
            "<< /Type /Outlines /First 5 0 R >>",
            // 5: Cyclic /D dict (10 0 R) falls back to valid /A GoTo; broken /First skipped.
            "<< /Title (Fallback) /First 999 0 R /Next 6 0 R /Dest 10 0 R /A << /S /GoTo /D [ 3 0 R /FitH 500 ] >> >>",
            // 6: Over-indirected /D chain (11 -> 12 -> 13 -> 14 -> explicit) exceeds MAX_DEST_INDIRECTION.
            "<< /Title (TooDeepDest) /Next 7 0 R /Dest 11 0 R >>",
            // 7: Truncated explicit dest (missing fit name) -> defaults cleanly to y = 0.0.
            "<< /Title (Truncated) /Next 8 0 R /Dest [ 3 0 R ] >>",
            // 8: Malformed XYZ params (non-numeric left, valid top=500 -> y=292).
            "<< /Title (BadLeftXYZ) /Next 9 0 R /Dest [ 3 0 R /XYZ /Bad 500 0 ] >>",
            // 9: Lookup in name tree with reversed /Limits [(z) (a)] still resolves (middle).
            "<< /Title (ReversedLimits) /Dest (middle) >>",
            // 10: Self-referential /D dict cycle.
            "<< /D 10 0 R >>",
            // 11..14: Deep /D indirection chain.
            "<< /D 12 0 R >>",
            "<< /D 13 0 R >>",
            "<< /D 14 0 R >>",
            "<< /D [ 3 0 R /Fit ] >>",
            // 15: Name tree leaf with reversed /Limits and huge out-of-range coordinate.
            "<< /Limits [ (z) (a) ] /Names [ (middle) [ 3 0 R /XYZ 0 99999999.0 0 ] ] >>",
        ]);

        let outline = pdf.outline();
        assert_eq!(outline.len(), 5);
        assert_eq!(outline[0].title, "Fallback");
        assert_eq!(
            outline[0].target,
            Some(Target::Internal { page: 0, y: 292.0 })
        );
        assert_eq!(outline[1].title, "TooDeepDest");
        assert_eq!(outline[1].target, None);
        assert_eq!(outline[2].title, "Truncated");
        assert_eq!(
            outline[2].target,
            Some(Target::Internal { page: 0, y: 0.0 })
        );
        assert_eq!(outline[3].title, "BadLeftXYZ");
        assert_eq!(
            outline[3].target,
            Some(Target::Internal { page: 0, y: 292.0 })
        );
        assert_eq!(outline[4].title, "ReversedLimits");
        assert_eq!(
            outline[4].target,
            Some(Target::Internal { page: 0, y: 0.0 })
        );

        // 3) Nesting deeper than MAX_OUTLINE_DEPTH is cleanly capped.
        let deep_levels = MAX_OUTLINE_DEPTH + 16;
        let mut objects = vec![
            "<< /Type /Catalog /Pages 2 0 R /Outlines 4 0 R >>".to_string(),
            "<< /Type /Pages /Kids [ 3 0 R ] /Count 1 >>".to_string(),
            "<< /Type /Page /Parent 2 0 R /MediaBox [ 0 0 612 792 ] >>".to_string(),
            "<< /Type /Outlines /First 5 0 R >>".to_string(),
        ];
        for i in 0..deep_levels {
            let obj_num = 5 + i;
            let first = if i + 1 < deep_levels {
                format!(" /First {} 0 R", obj_num + 1)
            } else {
                String::new()
            };
            objects.push(format!("<< /Title (L{i}){first} >>"));
        }
        let refs: Vec<&str> = objects.iter().map(String::as_str).collect();
        let deep_pdf = build_synthetic_pdf(&refs);
        let deep_outline = deep_pdf.outline();
        assert_eq!(deep_outline.len(), MAX_OUTLINE_DEPTH + 1);
        assert_eq!(deep_outline.last().unwrap().depth, MAX_OUTLINE_DEPTH);
    }

    #[test]
    fn large_flat_name_tree_outline_and_reference_fixture() {
        // 400 named destinations in a single flat /Names leaf + 400 outline entries (plus missing keys)
        // exercises O(N + Q) cached leaf indexing instead of O(N * Q) rescanning.
        let count = 400usize;
        let mut names_entries = String::new();
        for i in 0..count {
            let y_pdf = 792 - (i % 700);
            names_entries.push_str(&format!(" (d{i:04}) [ 3 0 R /FitH {y_pdf} ]"));
        }

        let mut objects = vec![
            "<< /Type /Catalog /Pages 2 0 R /Outlines 4 0 R /Names << /Dests 5 0 R >> >>"
                .to_string(),
            "<< /Type /Pages /Kids [ 3 0 R ] /Count 1 >>".to_string(),
            "<< /Type /Page /Parent 2 0 R /MediaBox [ 0 0 612 792 ] >>".to_string(),
            "<< /Type /Outlines /First 6 0 R >>".to_string(),
            format!("<< /Names [{names_entries} ] >>"),
        ];

        for i in 0..=count {
            let next = if i < count {
                format!(" /Next {} 0 R", 6 + i + 1)
            } else {
                String::new()
            };
            let dest = if i < count {
                format!("(d{i:04})")
            } else {
                "(missing_key)".to_string()
            };
            objects.push(format!("<< /Title (Item {i}){next} /Dest {dest} >>"));
        }

        let refs: Vec<&str> = objects.iter().map(String::as_str).collect();
        let pdf = build_synthetic_pdf(&refs);
        let outline = pdf.outline();
        assert_eq!(outline.len(), count + 1);
        for (i, entry) in outline.iter().take(count).enumerate() {
            let expected_y = (i % 700) as f32;
            assert_eq!(
                entry.target,
                Some(Target::Internal {
                    page: 0,
                    y: expected_y
                })
            );
        }
        assert_eq!(outline[count].target, None);

        // Also validate the real reference/navigation.pdf fixture.
        let nav_pdf = Pdf::from_bytes(include_bytes!("../../reference/navigation.pdf").to_vec())
            .expect("reference/navigation.pdf should parse");
        let nav_outline = nav_pdf.outline();
        assert_eq!(nav_outline.len(), 2);
        assert_eq!(nav_outline[0].title, "One");
        assert_eq!(
            nav_outline[0].target,
            Some(Target::Internal { page: 0, y: 0.0 })
        );
        assert_eq!(nav_outline[1].title, "Two");
        assert_eq!(
            nav_outline[1].target,
            Some(Target::Internal { page: 1, y: 0.0 })
        );
        let p0_links = nav_pdf.links(0);
        assert_eq!(p0_links.len(), 1);
        assert_eq!(p0_links[0].target, Target::Internal { page: 1, y: 0.0 });
    }

    #[test]
    fn external_uri_filtering_blocks_unicode_spoofing_and_malformed_authorities() {
        let rejected = [
            "https://example.com/\u{00A0}space",
            "https://example.com/\u{2028}line",
            "https://example.com/\u{3000}wide",
            "https://example.com/\u{202E}moc.evil",
            "https://example.com/\u{2066}isolate",
            "https://example.com:0/path",
            "https://example.com:99999/path",
            "http://[::1]:0/test",
            "http://[:::]/test",
            "http://[not-ipv6]/test",
            "https://./path",
            "https://../path",
            "https://-/path",
            "https://example..com/path",
            "https://@example.com/path",
            "https://a@b@example.com/path",
            "https://a<b>@example.com/path",
            "https://example.com/<script>",
            "https://example.com/a\"b",
            "https://example.com/a`b",
            "https://example.com/a\\b",
            "mailto:a@/etc/passwd",
            "mailto:a@..",
            "mailto:a@example.com#frag",
            "mailto:a/b@example.com",
            "mailto:a@example.com.",
        ];
        for uri in rejected {
            assert_eq!(
                sanitize_external_uri(uri.as_bytes()),
                None,
                "URI must be rejected: {uri:?}"
            );
        }

        // Overlong URI exceeding MAX_URI_LEN must be rejected.
        let overlong = format!("https://example.com/{}", "a".repeat(MAX_URI_LEN));
        assert_eq!(sanitize_external_uri(overlong.as_bytes()), None);

        // Valid edge cases remain accepted.
        let accepted = [
            "https://user:pass@example.com:443/a?b=1#c",
            "http://[::1]:8080/",
            "https://example.com./",
            "mailto:a@example.com,b@sub.example.org?subject=Hi",
        ];
        for uri in accepted {
            assert_eq!(
                sanitize_external_uri(uri.as_bytes()).as_deref(),
                Some(uri),
                "URI should be accepted: {uri:?}"
            );
        }
    }
}
