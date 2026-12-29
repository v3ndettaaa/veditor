//! Write independent PDF copies. Preserve original page streams and put edits
//! in a separate graphics state, using the same page coordinates as the canvas.
use crate::{
    document::Edit,
    ink::{
        FittedShape, HighlighterBlendMode, OutlineCmd, ShapeStrokeStyle, Vec2,
        resolve_highlighter_paint,
    },
};
use anyhow::{Context, Result, ensure};
use lopdf::{Dictionary, Document, Object, ObjectId, Stream, dictionary};
use std::{
    collections::HashMap,
    fmt::Write as _,
    path::{Path, PathBuf},
};

pub(crate) enum Operation {
    Copy,
    Merge(Vec<PathBuf>),
    Extract(Vec<usize>),
    Crop(Vec<usize>, f32),
    Append,
    Rotate(Vec<usize>),
    Duplicate(Vec<usize>),
}

pub(crate) struct Snapshot {
    pub path: PathBuf,
    pub sizes: Vec<(f32, f32)>,
    pub edits: Vec<Edit>,
    pub text: HashMap<u64, String>,
    pub modified: Option<std::time::SystemTime>,
}

pub(crate) fn pages(input: &str, count: usize) -> Result<Vec<usize>> {
    let number = |s: &str| -> Result<usize> {
        let n = s
            .trim()
            .parse::<usize>()
            .context("Use page numbers or ranges such as 1, 3-5")?;
        ensure!((1..=count).contains(&n), "Page {n} is outside the document");
        Ok(n - 1)
    };
    let mut out = std::collections::BTreeSet::new();
    for part in input.split(',') {
        let (a, b) = part.split_once('-').unwrap_or((part, part));
        let (a, b) = (number(a)?, number(b)?);
        ensure!(a <= b, "Page range must be ascending");
        out.extend(a..=b);
    }
    Ok(out.into_iter().collect())
}

fn inherited<'a>(doc: &'a Document, mut id: ObjectId, key: &[u8]) -> Result<Option<&'a Object>> {
    for _ in 0..128 {
        let dict = doc.get_dictionary(id)?;
        if let Ok(obj) = dict.get(key) {
            return Ok(Some(doc.dereference(obj)?.1));
        }
        let Ok(parent) = dict.get(b"Parent") else {
            return Ok(None);
        };
        id = parent.as_reference()?;
    }
    anyhow::bail!("Invalid PDF page tree")
}

fn page_box(doc: &Document, id: ObjectId) -> Result<[f32; 4]> {
    let read = |key: &[u8]| -> Result<Option<[f32; 4]>> {
        let Some(value) = inherited(doc, id, key)? else {
            return Ok(None);
        };
        let arr = value.as_array()?;
        ensure!(arr.len() == 4, "Invalid page bounds");
        let mut b = [0.; 4];
        for i in 0..4 {
            b[i] = doc.dereference(&arr[i])?.1.as_float()?;
        }
        Ok(Some(b))
    };
    let [mut l, mut b, mut r, mut t] = read(b"MediaBox")?.context("Missing MediaBox")?;
    if let Some([x, y, u, v]) = read(b"CropBox")? {
        l = l.max(x);
        b = b.max(y);
        r = r.min(u);
        t = t.min(v);
    }
    ensure!(l < r && b < t, "Empty page bounds");
    Ok([l, b, r, t])
}

fn rotation(doc: &Document, id: ObjectId) -> Result<i64> {
    Ok(inherited(doc, id, b"Rotate")?
        .map(Object::as_i64)
        .transpose()?
        .unwrap_or(0)
        .rem_euclid(360))
}

fn matrix([l, b, r, t]: [f32; 4], angle: i64, (w, h): (f32, f32)) -> Result<[f32; 6]> {
    ensure!(w > 0. && h > 0., "Invalid page size");
    let (dx, dy) = (r - l, t - b);
    Ok(match angle {
        0 => [dx / w, 0., 0., -dy / h, l, t],
        90 => [0., dy / w, dx / h, 0., l, b],
        180 => [-dx / w, 0., 0., dy / h, r, b],
        270 => [0., -dy / w, -dx / h, 0., r, t],
        _ => anyhow::bail!("Unsupported page rotation"),
    })
}

fn rgb_floats(color: u32) -> (f32, f32, f32) {
    (
        ((color >> 16) & 0xFF) as f32 / 255.0,
        ((color >> 8) & 0xFF) as f32 / 255.0,
        (color & 0xFF) as f32 / 255.0,
    )
}

fn write_outline_cmds(out: &mut String, cmds: &[OutlineCmd]) {
    for cmd in cmds {
        match cmd {
            OutlineCmd::MoveTo(p) => writeln!(out, "{:.4} {:.4} m", p.x, p.y).unwrap(),
            OutlineCmd::LineTo(p) => writeln!(out, "{:.4} {:.4} l", p.x, p.y).unwrap(),
            OutlineCmd::CubicTo {
                ctrl_a: p,
                ctrl_b: q,
                to: v,
            } => writeln!(
                out,
                "{:.4} {:.4} {:.4} {:.4} {:.4} {:.4} c",
                p.x, p.y, q.x, q.y, v.x, v.y
            )
            .unwrap(),
            OutlineCmd::Close => out.push_str("h\n"),
        }
    }
}

fn write_pdf_dash_op(out: &mut String, stroke_style: ShapeStrokeStyle, width: f32) {
    match stroke_style.dash_pattern_pt(width) {
        Some([on, off]) => writeln!(out, "[{on:.4} {off:.4}] 0 d").unwrap(),
        None => out.push_str("[] 0 d\n"),
    }
}

fn shape_arrow_head_path(out: &mut String, p0: Vec2, p1: Vec2, width: f32) {
    let (dx, dy) = (p0.x - p1.x, p0.y - p1.y);
    let len = (width * 4.5).clamp(10., (dx.hypot(dy) * 0.45).max(10.));
    let wing = 28_f32.to_radians();
    for turn in [-wing, wing] {
        let a = dy.atan2(dx) + turn;
        writeln!(
            out,
            "{} {} m {} {} l",
            p1.x,
            p1.y,
            p1.x + a.cos() * len,
            p1.y + a.sin() * len
        )
        .unwrap();
    }
}

fn shape_open_path(out: &mut String, shape: &FittedShape, width: f32) {
    let mut line = |a: Vec2, b: Vec2| {
        writeln!(out, "{} {} m {} {} l", a.x, a.y, b.x, b.y).unwrap();
    };
    match shape {
        FittedShape::Line { p0, p1 } => line(*p0, *p1),
        FittedShape::Polyline { points } if points.len() >= 2 => {
            writeln!(out, "{:.4} {:.4} m", points[0].x, points[0].y).unwrap();
            for p in &points[1..] {
                writeln!(out, "{:.4} {:.4} l", p.x, p.y).unwrap();
            }
        }
        FittedShape::Arrow { p0, p1 } => {
            line(*p0, *p1);
            shape_arrow_head_path(out, *p0, *p1, width);
        }
        _ => {}
    }
}

fn add_overlay(
    pages: &[ObjectId],
    doc: &mut Document,
    id: ObjectId,
    size: (f32, f32),
    edits: &[&Edit],
    text: &HashMap<u64, String>,
) -> Result<()> {
    let [a, b, c, d, x, y] = matrix(page_box(doc, id)?, rotation(doc, id)?, size)?;
    let mut state = Dictionary::new();
    let mut images = Dictionary::new();
    let mut commands = String::new();
    for (i, edit) in edits.iter().enumerate() {
        match edit {
            Edit::Ink(stroke) => {
                let alpha = stroke.opacity();
                let (r, g, blue) = rgb_floats(stroke.color());
                state.set(format!("S{i}"), dictionary! {"ca"=>alpha,"CA"=>alpha});
                writeln!(
                    commands,
                    "q /S{i} gs {r:.5} {g:.5} {blue:.5} rg {r:.5} {g:.5} {blue:.5} RG"
                )?;
                if stroke.rotation.is_finite() && stroke.rotation.abs() > 1e-6 {
                    let c = stroke.bounding_box().center();
                    let (s, co) = stroke.rotation.sin_cos();
                    let tx = c.x - c.x * co + c.y * s;
                    let ty = c.y - c.x * s - c.y * co;
                    writeln!(
                        commands,
                        "{co:.6} {s:.6} {:.6} {co:.6} {tx:.4} {ty:.4} cm",
                        -s
                    )?;
                }
                write_outline_cmds(&mut commands, stroke.outline_cmds());
                commands.push_str("f\nQ\n");
            }
            Edit::Shape(s) => {
                commands.push_str("q\n");
                if s.rotation.is_finite() && s.rotation.abs() > 1e-6 {
                    let c = s.bounding_box().center();
                    let (sin_r, cos_r) = s.rotation.sin_cos();
                    let tx = c.x - c.x * cos_r + c.y * sin_r;
                    let ty = c.y - c.x * sin_r - c.y * cos_r;
                    writeln!(
                        commands,
                        "{cos_r:.6} {sin_r:.6} {:.6} {cos_r:.6} {tx:.4} {ty:.4} cm",
                        -sin_r
                    )?;
                }
                let stroke_alpha = if s.opacity.is_finite() {
                    s.opacity.clamp(0.01, 1.0)
                } else {
                    1.0
                };
                if matches!(
                    s.shape,
                    FittedShape::Line { .. }
                        | FittedShape::Arrow { .. }
                        | FittedShape::Polyline { .. }
                ) {
                    let stroke_style = s.effective_stroke_style();
                    let (r, g, blue) = rgb_floats(s.color);
                    if let FittedShape::Arrow { p0, p1 } = s.shape
                        && stroke_style != ShapeStrokeStyle::Solid
                    {
                        // Dashed/dotted shaft with solid arrowhead wings (`main:pdf-flatten.ts`).
                        state.set(
                            format!("S{i}"),
                            dictionary! {"ca"=>stroke_alpha,"CA"=>stroke_alpha},
                        );
                        writeln!(
                            commands,
                            "/S{i} gs {r:.5} {g:.5} {blue:.5} RG {} w 1 J 1 j",
                            s.width
                        )?;
                        write_pdf_dash_op(&mut commands, stroke_style, s.width);
                        writeln!(commands, "{} {} m {} {} l\nS", p0.x, p0.y, p1.x, p1.y)?;
                        commands.push_str("[] 0 d\n");
                        shape_arrow_head_path(&mut commands, p0, p1, s.width);
                        commands.push_str("S\n");
                    } else {
                        let mut path_ops = String::new();
                        shape_open_path(&mut path_ops, &s.shape, s.width);
                        if !path_ops.is_empty() {
                            state.set(
                                format!("S{i}"),
                                dictionary! {"ca"=>stroke_alpha,"CA"=>stroke_alpha},
                            );
                            writeln!(
                                commands,
                                "/S{i} gs {r:.5} {g:.5} {blue:.5} RG {} w 1 J 1 j",
                                s.width
                            )?;
                            write_pdf_dash_op(&mut commands, stroke_style, s.width);
                            commands.push_str(&path_ops);
                            commands.push_str("S\n");
                        }
                    }
                } else {
                    let corner_r = s.effective_corner_radius();
                    let cmds = s.shape.build_closed_outline_cmds(corner_r);
                    if !cmds.is_empty() {
                        if s.is_highlight_mode() {
                            if s.shape.has_interior() {
                                let paint = resolve_highlighter_paint(
                                    s.resolved_highlight_base_color(),
                                    s.resolved_highlight_alpha(),
                                    false,
                                    HighlighterBlendMode::Multiply,
                                );
                                state.set(
                                    format!("S{i}"),
                                    dictionary! {
                                        "ca" => paint.alpha,
                                        "CA" => paint.alpha,
                                        "BM" => "Multiply",
                                    },
                                );
                                let (r, g, blue) = (
                                    f32::from(paint.r) / 255.0,
                                    f32::from(paint.g) / 255.0,
                                    f32::from(paint.b) / 255.0,
                                );
                                writeln!(commands, "/S{i} gs {r:.5} {g:.5} {blue:.5} rg")?;
                                write_outline_cmds(&mut commands, &cmds);
                                commands.push_str("f\n");
                            }
                        } else {
                            if s.has_fill()
                                && let Some(fill_rgb) = s.style.fill_color
                            {
                                let fill_op = if s.style.fill_opacity.is_finite() {
                                    s.style.fill_opacity.clamp(0.0, 1.0)
                                } else {
                                    1.0
                                };
                                let fill_alpha = (stroke_alpha * fill_op).clamp(0.01, 1.0);
                                let (fr, fg, fb) = rgb_floats(fill_rgb);
                                state.set(
                                    format!("S{i}F"),
                                    dictionary! {"ca"=>fill_alpha,"CA"=>fill_alpha},
                                );
                                writeln!(commands, "q /S{i}F gs {fr:.5} {fg:.5} {fb:.5} rg")?;
                                write_outline_cmds(&mut commands, &cmds);
                                commands.push_str("f\nQ\n");
                            }
                            if s.has_outline() {
                                let (sr, sg, sb) = rgb_floats(s.color);
                                state.set(
                                    format!("S{i}"),
                                    dictionary! {"ca"=>stroke_alpha,"CA"=>stroke_alpha},
                                );
                                let join = if s.shape.supports_corner_radius() && corner_r <= 1e-4 {
                                    "0 j 4 M"
                                } else {
                                    "1 j"
                                };
                                writeln!(
                                    commands,
                                    "q /S{i} gs {sr:.5} {sg:.5} {sb:.5} RG {} w 1 J {join}",
                                    s.width
                                )?;
                                write_pdf_dash_op(
                                    &mut commands,
                                    s.effective_stroke_style(),
                                    s.width,
                                );
                                write_outline_cmds(&mut commands, &cmds);
                                commands.push_str("S\nQ\n");
                            }
                        }
                    }
                }
                commands.push_str("Q\n");
            }
            Edit::Text {
                card: Some(card),
                x: left,
                y: top,
                ..
            } => {
                use crate::{
                    document::{Card, CardKind},
                    pdf::navigation::Target,
                };
                let (width, height) = Card::size(Some(card));
                if let CardKind::Link { target, .. } = &card.kind {
                    let (x1, y1) = (a * left + c * top + x, b * left + d * top + y);
                    let (x2, y2) = (x1 + a * width + c * height, y1 + b * width + d * height);
                    let mut annotation = dictionary! {
                        "Type"=>"Annot","Subtype"=>"Link","Border"=>vec![0.into(),0.into(),0.into()],
                        "Rect"=>vec![x1.min(x2).into(),y1.min(y2).into(),x1.max(x2).into(),y1.max(y2).into()]
                    };
                    match target {
                        Target::Internal { page, .. } => {
                            let dest = *pages
                                .get(*page)
                                .context("Link points outside this document")?;
                            annotation
                                .set("Dest", vec![dest.into(), Object::Name(b"Fit".to_vec())]);
                        }
                        Target::External(url) => {
                            let url = crate::pdf::navigation::sanitize_external_uri(url.as_bytes())
                                .context("Invalid link")?;
                            annotation.set(
                                "A",
                                dictionary! {"S"=>"URI","URI"=>Object::string_literal(url)},
                            );
                        }
                    }
                    let link = doc.add_object(annotation);
                    let page = doc.get_object(id)?.as_dict()?;
                    let mut annots = match page.get(b"Annots") {
                        Ok(v) => doc.dereference(v)?.1.as_array()?.clone(),
                        Err(_) => vec![],
                    };
                    annots.push(link.into());
                    doc.get_object_mut(id)?.as_dict_mut()?.set("Annots", annots);
                }
                if !matches!(card.kind, CardKind::Link { style: 5, .. }) {
                    let data = crate::text::engine::card_raster(card, 2., false).1;
                    let mut rgb = Vec::with_capacity(data.len() / 4 * 3);
                    let mut alpha = Vec::with_capacity(data.len() / 4);
                    for p in data.as_chunks::<4>().0 {
                        rgb.extend([p[2], p[1], p[0]]);
                        alpha.push(p[3]);
                    }
                    let mut dict = dictionary! {"Type"=>"XObject","Subtype"=>"Image","Width"=>(width*2.).round() as u32,"Height"=>(height*2.).round() as u32,"ColorSpace"=>"DeviceGray","BitsPerComponent"=>8};
                    let mask = doc.add_object(Stream::new(dict.clone(), alpha));
                    dict.set("ColorSpace", "DeviceRGB");
                    dict.set("SMask", mask);
                    images.set(format!("T{i}"), doc.add_object(Stream::new(dict, rgb)));
                    writeln!(
                        commands,
                        "q {width} 0 0 -{height} {left} {} cm /T{i} Do Q",
                        top + height
                    )?;
                    if !card.collapsed() && !card.ink.is_empty() {
                        writeln!(
                            commands,
                            "q 1 0 0 1 {left} {top} cm 0 0 {width} {height} re W n"
                        )?;
                        for (j, stroke) in card.ink.iter().enumerate() {
                            let (r, g, b) = rgb_floats(stroke.color());
                            state.set(format!("N{i}_{j}"), dictionary! {"ca"=>stroke.opacity()});
                            writeln!(commands, "/N{i}_{j} gs {r} {g} {b} rg")?;
                            write_outline_cmds(&mut commands, stroke.outline_cmds());
                            commands.push_str("f\n");
                        }
                        commands.push_str("Q\n");
                    }
                }
            }
            Edit::Text { id, x, y, .. } => {
                let (r, g, blue) = rgb_floats(0x111827);
                state.set(format!("S{i}"), dictionary! {"ca"=>1.0_f32,"CA"=>1.0_f32});
                writeln!(
                    commands,
                    "q /S{i} gs {r:.5} {g:.5} {blue:.5} rg {r:.5} {g:.5} {blue:.5} RG"
                )?;
                if let Some(value) = text.get(id).filter(|v| !v.is_empty()) {
                    let (w, h, mask) = crate::text::pdf_text_mask(value);
                    let common = dictionary! {"Type"=>"XObject","Subtype"=>"Image","Width"=>w,"Height"=>h,"ColorSpace"=>"DeviceGray","BitsPerComponent"=>8};
                    let mask = doc.add_object(Stream::new(common.clone(), mask));
                    let mut image = common;
                    image.set("SMask", mask);
                    image.set("ColorSpace", "DeviceRGB");
                    let rgb = [17, 24, 39].repeat((w * h) as usize);
                    images.set(format!("T{i}"), doc.add_object(Stream::new(image, rgb)));
                    writeln!(commands, "304 0 0 -28 {} {} cm /T{i} Do", x + 8., y + 33.)?;
                }
                commands.push_str("Q\n");
            }
        }
    }
    let form=doc.add_object(Stream::new(dictionary!{
        "Type"=>"XObject","Subtype"=>"Form","BBox"=>vec![0.into(),0.into(),size.0.into(),size.1.into()],
        "Resources"=>dictionary!{"ExtGState"=>state,"XObject"=>images}
    },commands.into_bytes()));
    let mut res = inherited(doc, id, b"Resources")?
        .map(Object::as_dict)
        .transpose()?
        .cloned()
        .unwrap_or_default();
    let mut xo = match res.get(b"XObject") {
        Ok(v) => doc.dereference(v)?.1.as_dict()?.clone(),
        Err(_) => Dictionary::new(),
    };
    let mut name = "Veditor".to_string();
    while xo.has(name.as_bytes()) {
        name.push('X');
    }
    xo.set(name.clone(), form);
    res.set("XObject", xo);
    let mut streams = doc
        .get_page_contents(id)
        .into_iter()
        .map(Object::Reference)
        .collect::<Vec<_>>();
    streams.insert(
        0,
        doc.add_object(Stream::new(dictionary! {}, b"q\n".to_vec()))
            .into(),
    );
    let page = doc.get_object_mut(id)?.as_dict_mut()?;
    page.set("Resources", res);
    page.set("Contents", streams);
    doc.add_page_contents(
        id,
        format!("\nQ q {a:.8} {b:.8} {c:.8} {d:.8} {x} {y} cm /{name} Do Q\n").into_bytes(),
    )?;
    Ok(())
}

// Materialize inheritable attributes before reparenting, including indirect
// font dictionaries. Never assume two input files use disjoint object IDs.
fn rebuild(doc: &mut Document, ids: &[ObjectId]) -> Result<()> {
    ensure!(!ids.is_empty(), "Choose at least one page");
    let root = doc.new_object_id();
    for &id in ids {
        for key in ["Resources", "MediaBox", "CropBox", "Rotate"] {
            if !doc.get_dictionary(id)?.has(key.as_bytes())
                && let Some(value) = inherited(doc, id, key.as_bytes())?.cloned()
            {
                doc.get_object_mut(id)?.as_dict_mut()?.set(key, value);
            }
        }
        doc.get_object_mut(id)?.as_dict_mut()?.set("Parent", root);
    }
    let kids = ids
        .iter()
        .copied()
        .map(Object::Reference)
        .collect::<Vec<_>>();
    doc.set_object(
        root,
        dictionary! {"Type"=>"Pages","Count"=>ids.len() as i64,"Kids"=>kids},
    );
    doc.catalog_mut()?.set("Pages", root);
    doc.prune_objects();
    Ok(())
}

fn load(path: &Path) -> Result<Document> {
    let doc = Document::load(path)?;
    ensure!(!doc.is_encrypted(), "Encrypted PDF export is unavailable");
    ensure!(doc.max_id < 100_000_000, "Unsupported PDF object IDs");
    Ok(doc)
}
impl Snapshot {
    fn produce(&self, operation: Operation) -> Result<(Document, usize)> {
        ensure!(
            self.modified.is_some()
                && std::fs::metadata(&self.path)?.modified().ok() == self.modified,
            "Source file changed. Reopen it before exporting."
        );
        let mut doc = load(&self.path)?;
        let mut ids = doc.page_iter().collect::<Vec<_>>();
        ensure!(
            !ids.is_empty() && ids.len() == self.sizes.len(),
            "Source page count changed"
        );
        let mut groups = vec![vec![]; ids.len()];
        for e in &self.edits {
            groups
                .get_mut(e.page())
                .context("Missing page for annotation")?
                .push(e);
        }
        for (i, mut group) in groups
            .into_iter()
            .enumerate()
            .filter(|(_, g)| !g.is_empty())
        {
            group.sort_by_key(|e| match e {
                e if e.is_highlighter_layer() => 0,
                Edit::Text { .. } => 2,
                _ => 1,
            });
            add_overlay(&ids, &mut doc, ids[i], self.sizes[i], &group, &self.text)?;
        }
        match operation {
            Operation::Copy => {}
            Operation::Rotate(selected) => {
                for i in selected {
                    let id = *ids.get(i).context("Invalid page")?;
                    let angle = rotation(&doc, id)?;
                    doc.get_object_mut(id)?
                        .as_dict_mut()?
                        .set("Rotate", (angle + 90) % 360);
                }
            }
            Operation::Crop(selected, margin) => {
                for i in selected {
                    let id = *ids.get(i).context("Invalid page")?;
                    let [l, b, r, t] = page_box(&doc, id)?;
                    ensure!(
                        margin > 0. && margin * 2. < (r - l).min(t - b),
                        "Margin must be less than half the shorter edge"
                    );
                    doc.get_object_mut(id)?.as_dict_mut()?.set(
                        "CropBox",
                        vec![
                            (l + margin).into(),
                            (b + margin).into(),
                            (r - margin).into(),
                            (t - margin).into(),
                        ],
                    );
                }
            }
            Operation::Append => {
                let &(w, h) = self.sizes.last().context("Empty document")?;
                ids.push(doc.add_object(dictionary!{"Type"=>"Page","Resources"=>dictionary!{},"MediaBox"=>vec![0.into(),0.into(),w.into(),h.into()]}));
                rebuild(&mut doc, &ids)?;
            }
            Operation::Duplicate(selected) => {
                for i in selected.into_iter().rev() {
                    let src = *ids.get(i).context("Invalid page")?;
                    let copy = doc.add_object(doc.get_dictionary(src)?.clone());
                    ids.insert(i + 1, copy);
                }
                rebuild(&mut doc, &ids)?;
            }
            Operation::Extract(indices) => {
                let keep = indices
                    .into_iter()
                    .collect::<std::collections::BTreeSet<_>>();
                ensure!(
                    !keep.is_empty() && keep.iter().all(|&i| i < ids.len()),
                    "Invalid pages"
                );
                let remove = (0..ids.len())
                    .filter(|i| !keep.contains(i))
                    .map(|i| i as u32 + 1)
                    .collect::<Vec<_>>();
                doc.delete_pages(&remove);
                doc.prune_objects();
                ids.truncate(keep.len());
            }
            Operation::Merge(paths) => {
                for path in paths {
                    let mut other = load(&path)?;
                    other
                        .renumber_objects_with(doc.max_id.checked_add(1).context("PDF too large")?);
                    let more = other.page_iter().collect::<Vec<_>>();
                    ensure!(!more.is_empty(), "No pages in {}", path.display());
                    ids.extend(more);
                    doc.max_id = doc.max_id.max(other.max_id);
                    doc.objects.extend(other.objects);
                }
                rebuild(&mut doc, &ids)?;
            }
        }
        Ok((doc, ids.len()))
    }

    pub fn write(&self, operation: Operation, path: &Path) -> Result<()> {
        self.save(operation, path, None)
    }

    pub fn save(
        &self,
        operation: Operation,
        path: &Path,
        previous: Option<std::time::SystemTime>,
    ) -> Result<()> {
        if previous.is_none() {
            ensure!(
                !path.try_exists()?,
                "Choose a new filename. Existing files are protected."
            );
        }
        let (mut doc, count) = self.produce(operation)?;
        let mut temp =
            tempfile::NamedTempFile::new_in(path.parent().context("Missing destination folder")?)?;
        doc.compress();
        doc.save_to(temp.as_file_mut())?;
        temp.as_file().sync_all()?;
        let check = crate::pdf::Pdf::open(temp.path())?;
        ensure!(check.sizes().len() == count, "Output validation failed");
        drop(check);
        if let Some(previous) = previous {
            // Only replace an export previously created by this tab, never the source.
            let meta = std::fs::symlink_metadata(path)?;
            ensure!(
                meta.is_file()
                    && meta.modified()? == previous
                    && path.canonicalize()? != self.path.canonicalize()?,
                "Output changed outside Veditor. Use Save As to choose another file."
            );
            temp.persist(path)?;
        } else {
            temp.persist_noclobber(path)?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        ink::{Ink, ShapeStroke},
        pdf::Pdf,
    };
    fn snapshot(path: impl AsRef<Path>) -> Snapshot {
        let path = path.as_ref();
        Snapshot {
            path: path.to_owned(),
            sizes: Pdf::open(path).unwrap().sizes().to_vec(),
            edits: vec![],
            text: HashMap::new(),
            modified: path.metadata().unwrap().modified().ok(),
        }
    }

    #[test]
    fn exported_links_reopen_at_canvas_coordinates_with_safe_targets() {
        use crate::document::{Card, CardKind};
        let dir = tempfile::tempdir().unwrap();
        let mut s = snapshot("reference/navigation.pdf");
        let expected = ["2", "https://example.org/veditor"];
        for (i, url) in expected.iter().enumerate() {
            let mut c = Card::link(0);
            c.body = "سلام Test".into();
            if let CardKind::Link { target, .. } = &mut c.kind {
                *target = Card::destination(url, s.sizes.len()).unwrap()
            }
            s.edits.push(Edit::Text {
                id: i as u64,
                page: 0,
                card: Some(c.into()),
                x: 30.,
                y: 50. + i as f32 * 60.,
                locked: false,
                rotation: 0.,
            });
        }
        let dest = dir.path().join("links.pdf");
        s.save(Operation::Copy, &dest, None).unwrap();
        let pdf = Pdf::open(&dest).unwrap();
        let links = pdf.links(0);
        for (i, url) in expected.iter().enumerate() {
            assert!(
                links.iter().any(|l| (l.rect.0 - 30.).abs() < 0.1
                    && (l.rect.1 - 50. - i as f32 * 60.).abs() < 0.1
                    && Some(l.target.clone()) == Card::destination(url, s.sizes.len())),
                "{links:?}"
            );
        }
    }

    #[test]
    fn ranges_are_checked_and_deduplicated() {
        assert_eq!(pages(" 3, 1-2,2", 3).unwrap(), vec![0, 1, 2]);
        for invalid in ["", "0", "2-1", "-3", "1,4", "2,", "3-100000000"] {
            assert!(pages(invalid, 3).is_err());
        }
    }

    #[test]
    fn page_operations_roundtrip_without_overwriting() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("result.pdf");
        let input = snapshot("reference/ink.pdf");
        let (w, h) = input.sizes[0];
        let other = snapshot("reference/mixed-text.pdf");
        let num = input.sizes.len();
        for (operation, count, first) in [
            (Operation::Append, num + 1, (w, h)),
            (Operation::Duplicate(vec![0]), num + 1, (w, h)),
            (Operation::Extract(vec![0]), 1, (w, h)),
            (Operation::Crop(vec![0], 10.), num, (w - 20., h - 20.)),
            (Operation::Rotate(vec![0]), num, (h, w)),
            (
                Operation::Merge(vec![other.path.clone()]),
                num + other.sizes.len(),
                (w, h),
            ),
        ] {
            input.write(operation, &path).unwrap();
            let result = Pdf::open(&path).unwrap();
            assert_eq!(result.sizes().len(), count);
            assert_eq!(result.sizes()[0], first);
            if count == num + other.sizes.len() && other.sizes.len() > 1 {
                let original = Pdf::open(&other.path).unwrap();
                assert_eq!(
                    result.tile(num, 1., 0, 0, 300, 300).unwrap(),
                    original.tile(0, 1., 0, 0, 300, 300).unwrap()
                );
            }
            drop(result);
            let before = std::fs::read(&path).unwrap();
            assert!(input.write(Operation::Copy, &path).is_err());
            assert_eq!(std::fs::read(&path).unwrap(), before);
            std::fs::remove_file(&path).unwrap();
        }
    }

    #[test]
    fn resaving_only_updates_an_unchanged_export() {
        let dir = tempfile::tempdir().unwrap();
        let src = dir.path().join("original.pdf");
        std::fs::copy("reference/ink.pdf", &src).unwrap();
        let input = snapshot(&src);
        let dest = dir.path().join("copy.pdf");
        input.write(Operation::Copy, &dest).unwrap();
        let stamp = dest.metadata().unwrap().modified().unwrap();
        input.save(Operation::Append, &dest, Some(stamp)).unwrap();
        assert_eq!(snapshot(&dest).sizes.len(), input.sizes.len() + 1);
        assert!(input.save(Operation::Copy, &src, input.modified).is_err());
        assert!(
            input
                .save(Operation::Copy, &dest, Some(std::time::UNIX_EPOCH))
                .is_err()
        );
        assert_eq!(snapshot(&src).sizes, input.sizes);
    }

    #[test]
    fn rotated_and_cropped_ink_shape_and_persian_text_render_in_place() {
        let dir = tempfile::tempdir().unwrap();
        for angle in [0, 90, 180, 270] {
            let mut source = load(Path::new("reference/ink.pdf")).unwrap();
            let id = source.get_pages()[&1];
            let page = source.get_object_mut(id).unwrap().as_dict_mut().unwrap();
            page.set("Rotate", angle);
            page.set(
                "CropBox",
                vec![10.into(), 20.into(), 510.into(), 620.into()],
            );
            page.remove(b"Contents");
            page.remove(b"Annots");
            let src = dir.path().join(format!("source{angle}.pdf"));
            source.save(&src).unwrap();
            let mut s = snapshot(src);
            let mut ink = Ink::default();
            ink.begin(0, 40., 50., 5., 0xff0000, None);
            ink.extend(160., 50., None);
            s.edits.push(Edit::Ink(ink.finish().unwrap()));
            s.edits.push(Edit::Shape(ShapeStroke {
                page: 0,
                width: 4.,
                color: 0x0000ff,
                opacity: 1.,
                style: crate::ink::ShapeStyle::default(),
                locked: false,
                rotation: 0.,
                shape: FittedShape::Line {
                    p0: Vec2::new(40., 110.),
                    p1: Vec2::new(160., 110.),
                },
            }));
            s.edits.push(Edit::Text {
                card: None,
                id: 1,
                page: 0,
                x: 30.,
                y: 160.,
                rotation: 0.,
                locked: false,
            });
            s.text.insert(1, "سلام دنیا".into());
            let path = dir.path().join(format!("export{angle}.pdf"));
            s.write(Operation::Copy, &path).unwrap();
            let pdf = Pdf::open(&path).unwrap();
            let red = pdf.tile(0, 1., 55, 47, 90, 6).unwrap();
            assert!(
                red.as_chunks::<4>()
                    .0
                    .iter()
                    .filter(|p| p[2] > 190 && p[0] < 80)
                    .count()
                    > 120,
                "red ink {angle}"
            );
            let blue = pdf.tile(0, 1., 55, 107, 90, 6).unwrap();
            assert!(
                blue.as_chunks::<4>()
                    .0
                    .iter()
                    .filter(|p| p[0] > 190 && p[2] < 80)
                    .count()
                    > 120,
                "blue line {angle}"
            );
            let text = pdf.tile(0, 1., 30, 160, 320, 38).unwrap();
            assert!(
                text.as_chunks::<4>()
                    .0
                    .iter()
                    .filter(|p| p[0] < 170)
                    .count()
                    > 40,
                "text {angle}"
            );
        }
    }

    #[test]
    fn rotated_ink_and_shape_annotations_export_rotated_pixels() {
        let dir = tempfile::tempdir().unwrap();
        let mut source = load(Path::new("reference/ink.pdf")).unwrap();
        let id = source.get_pages()[&1];
        let page = source.get_object_mut(id).unwrap().as_dict_mut().unwrap();
        page.remove(b"Contents");
        page.remove(b"Annots");
        let src = dir.path().join("src.pdf");
        source.save(&src).unwrap();
        let mut s = snapshot(&src);

        // Horizontal red ink stroke (60..140, y=100) rotated 90° around (100, 100) -> vertical (x=100, y=60..140).
        let mut ink = Ink::default();
        ink.begin(0, 60., 100., 6., 0xff0000, None);
        ink.extend(140., 100., None);
        let rotated_ink = ink
            .finish()
            .unwrap()
            .with_rotation(std::f32::consts::FRAC_PI_2);
        s.edits.push(Edit::Ink(rotated_ink));

        // Horizontal blue line (160..240, y=100) rotated 90° around (200, 100) -> vertical (x=200, y=60..140).
        s.edits.push(Edit::Shape(ShapeStroke {
            page: 0,
            width: 5.,
            color: 0x0000ff,
            opacity: 1.,
            style: crate::ink::ShapeStyle::default(),
            locked: false,
            rotation: std::f32::consts::FRAC_PI_2,
            shape: FittedShape::Line {
                p0: Vec2::new(160., 100.),
                p1: Vec2::new(240., 100.),
            },
        }));

        let out = dir.path().join("rotated_annotations.pdf");
        s.write(Operation::Copy, &out).unwrap();
        let pdf = Pdf::open(&out).unwrap();

        // Red pixels appear vertically around x=100, y=65..135 and NOT at the old horizontal end (x=65, y=100).
        let red_vert = pdf.tile(0, 1., 96, 65, 8, 70).unwrap();
        assert!(
            red_vert
                .as_chunks::<4>()
                .0
                .iter()
                .filter(|p| p[2] > 190 && p[0] < 80)
                .count()
                > 100,
            "expected rotated vertical red ink"
        );
        let red_old = pdf.tile(0, 1., 62, 96, 12, 8).unwrap();
        assert_eq!(
            red_old
                .as_chunks::<4>()
                .0
                .iter()
                .filter(|p| p[2] > 190 && p[0] < 80)
                .count(),
            0,
            "old unrotated red ink arm must be empty"
        );

        // Blue pixels appear vertically around x=200, y=65..135 and NOT at the old horizontal end (x=165, y=100).
        let blue_vert = pdf.tile(0, 1., 196, 65, 8, 70).unwrap();
        assert!(
            blue_vert
                .as_chunks::<4>()
                .0
                .iter()
                .filter(|p| p[0] > 190 && p[2] < 80)
                .count()
                > 100,
            "expected rotated vertical blue line"
        );
        let blue_old = pdf.tile(0, 1., 162, 96, 12, 8).unwrap();
        assert_eq!(
            blue_old
                .as_chunks::<4>()
                .0
                .iter()
                .filter(|p| p[0] > 190 && p[2] < 80)
                .count(),
            0,
            "old unrotated blue line arm must be empty"
        );
    }

    #[test]
    fn shape_fill_opacity_corner_radius_and_highlight_mode_export_accurately() {
        use crate::ink::{PageRect, ShapeStyle};
        let dir = tempfile::tempdir().unwrap();
        let mut source = load(Path::new("reference/ink.pdf")).unwrap();
        let id = source.get_pages()[&1];
        let page = source.get_object_mut(id).unwrap().as_dict_mut().unwrap();
        page.remove(b"Contents");
        page.remove(b"Annots");
        let src = dir.path().join("blank.pdf");
        source.save(&src).unwrap();
        let mut s = snapshot(&src);

        // 1. Rounded filled rectangle with independent fill_opacity (0.35) and opaque red border.
        //    Box (40..140, 40..120), corner_radius = 20.
        s.edits.push(Edit::Shape(ShapeStroke {
            page: 0,
            shape: FittedShape::Rectangle {
                box_rect: PageRect {
                    x: 40.,
                    y: 40.,
                    width: 100.,
                    height: 80.,
                },
            },
            color: 0xff0000,
            width: 4.,
            opacity: 1.0,
            style: ShapeStyle {
                fill_color: Some(0x0000ff),
                fill_opacity: 0.35,
                corner_radius: 20.,
                highlight_mode: false,
                ..ShapeStyle::default()
            },
            locked: false,
            rotation: 0.,
        }));

        // 2. Transparent-fill sharp rectangle (170..250, 40..120): interior stays white.
        s.edits.push(Edit::Shape(ShapeStroke {
            page: 0,
            shape: FittedShape::Rectangle {
                box_rect: PageRect {
                    x: 170.,
                    y: 40.,
                    width: 80.,
                    height: 80.,
                },
            },
            color: 0x00aa00,
            width: 4.,
            opacity: 1.0,
            style: ShapeStyle::default(),
            locked: false,
            rotation: 0.,
        }));

        // 3. Rounded closed polygon (triangle at x=280..380, y=40..120) with green fill + corner_radius.
        s.edits.push(Edit::Shape(ShapeStroke {
            page: 0,
            shape: FittedShape::Polygon {
                points: vec![
                    Vec2::new(330., 40.),
                    Vec2::new(380., 120.),
                    Vec2::new(280., 120.),
                ],
            },
            color: 0x111827,
            width: 3.,
            opacity: 1.0,
            style: ShapeStyle {
                fill_color: Some(0x22c55e),
                fill_opacity: 0.8,
                corner_radius: 14.,
                highlight_mode: false,
                ..ShapeStyle::default()
            },
            locked: false,
            rotation: 0.,
        }));

        // 4. Black pen stroke crossing (40..160, y=200), followed in document order by a
        //    borderless yellow highlight-mode rectangle covering (60..140, 170..230).
        //    Highlight shape MUST sort to Layer 0 beneath the pen stroke with /BM /Multiply!
        let mut pen = Ink::default();
        pen.begin(0, 40., 200., 6., 0x000000, None);
        pen.extend(160., 200., None);
        s.edits.push(Edit::Ink(pen.finish().unwrap()));
        s.edits.push(Edit::Shape(ShapeStroke {
            page: 0,
            shape: FittedShape::Rectangle {
                box_rect: PageRect {
                    x: 60.,
                    y: 170.,
                    width: 80.,
                    height: 60.,
                },
            },
            color: 0xff0000, // border color must NOT be painted in highlight mode
            width: 6.,
            opacity: 1.0,
            style: ShapeStyle {
                fill_color: Some(0xfef08a),
                fill_opacity: 0.45,
                corner_radius: 8.,
                highlight_mode: true,
                ..ShapeStyle::default()
            },
            locked: false,
            rotation: 0.,
        }));

        // 5. Rotated highlight-mode rectangle (200..280, y=185..215) rotated 90° around (240, 200)
        //    -> vertical strip at x=225..255, y=160..240.
        s.edits.push(Edit::Shape(ShapeStroke {
            page: 0,
            shape: FittedShape::Rectangle {
                box_rect: PageRect {
                    x: 200.,
                    y: 185.,
                    width: 80.,
                    height: 30.,
                },
            },
            color: 0x0000ff,
            width: 4.,
            opacity: 1.0,
            style: ShapeStyle {
                fill_color: Some(0x38bdf8),
                fill_opacity: 0.4,
                corner_radius: 4.,
                highlight_mode: true,
                ..ShapeStyle::default()
            },
            locked: false,
            rotation: std::f32::consts::FRAC_PI_2,
        }));

        // 6. Line with fill/highlight/corner_radius set: must ignore all of them and render pure red stroke.
        s.edits.push(Edit::Shape(ShapeStroke {
            page: 0,
            shape: FittedShape::Line {
                p0: Vec2::new(40., 270.),
                p1: Vec2::new(140., 270.),
            },
            color: 0xff0000,
            width: 4.,
            opacity: 1.0,
            style: ShapeStyle {
                fill_color: Some(0x00ff00),
                fill_opacity: 0.5,
                corner_radius: 12.,
                highlight_mode: true,
                ..ShapeStyle::default()
            },
            locked: false,
            rotation: 0.,
        }));

        // Verify PDF structure directly: cubic Bézier 'c' and /BM /Multiply present in overlay Form XObject.
        let (doc, _) = s.produce(Operation::Copy).unwrap();
        let mut saw_multiply = false;
        let mut saw_cubic = false;
        for obj in doc.objects.values() {
            if let Ok(stream) = obj.as_stream() {
                if let Ok(res) = stream.dict.get(b"Resources").and_then(Object::as_dict)
                    && let Ok(gs_dict) = res.get(b"ExtGState").and_then(Object::as_dict)
                {
                    for (_, gs_val) in gs_dict.iter() {
                        if let Ok(d) = gs_val.as_dict()
                            && d.get(b"BM").and_then(Object::as_name).ok()
                                == Some(b"Multiply".as_slice())
                        {
                            saw_multiply = true;
                        }
                    }
                }
                if let Ok(text) = std::str::from_utf8(&stream.content)
                    && text.contains(" c\n")
                {
                    saw_cubic = true;
                }
            }
        }
        assert!(
            saw_multiply,
            "expected /BM /Multiply ExtGState for highlight shape"
        );
        assert!(
            saw_cubic,
            "expected cubic Bezier 'c' operators for rounded corners"
        );

        // Export and rasterize actual pixels.
        let out = dir.path().join("styled_shapes.pdf");
        s.write(Operation::Copy, &out).unwrap();
        let pdf = Pdf::open(&out).unwrap();

        // 1a. Rounded rect interior (80..100, 70..90): semi-transparent blue (B > 220, R in 120..210).
        let rect_fill = pdf.tile(0, 1., 80, 70, 20, 20).unwrap();
        let (avg_b, avg_r) = {
            let chunks = rect_fill.as_chunks::<4>().0;
            let n = chunks.len() as u32;
            (
                chunks.iter().map(|p| u32::from(p[0])).sum::<u32>() / n,
                chunks.iter().map(|p| u32::from(p[2])).sum::<u32>() / n,
            )
        };
        assert!(
            avg_b > 220 && (110..220).contains(&avg_r),
            "expected translucent blue fill (0.35 opacity), got avg B={avg_b}, R={avg_r}"
        );
        // 1b. Rounded rect opaque red top border (80..100, 38..42): full red (R > 210, B < 60).
        let rect_border = pdf.tile(0, 1., 80, 39, 20, 3).unwrap();
        assert!(
            rect_border
                .as_chunks::<4>()
                .0
                .iter()
                .filter(|p| p[2] > 210 && p[0] < 60)
                .count()
                > 25,
            "expected opaque red stroke border"
        );
        // 1c. Clipped outer corner (41..44, 41..44) outside the 20pt radius fillet stays paper white!
        let rect_corner = pdf.tile(0, 1., 41, 41, 3, 3).unwrap();
        assert!(
            rect_corner
                .as_chunks::<4>()
                .0
                .iter()
                .all(|p| p[0] > 240 && p[1] > 240 && p[2] > 240),
            "expected rounded rectangle corner exterior to stay paper white"
        );

        // 2. Transparent-fill rect interior (200..220, 70..90) stays pure paper white.
        let trans_interior = pdf.tile(0, 1., 200, 70, 20, 20).unwrap();
        assert!(
            trans_interior
                .as_chunks::<4>()
                .0
                .iter()
                .all(|p| p[0] > 250 && p[1] > 250 && p[2] > 250),
            "transparent fill rectangle interior must remain white"
        );

        // 3. Rounded triangle interior (325..335, 95..105) is filled green; clipped apex (329..331, 41..43) is white.
        let tri_fill = pdf.tile(0, 1., 325, 95, 10, 10).unwrap();
        assert!(
            tri_fill
                .as_chunks::<4>()
                .0
                .iter()
                .filter(|p| p[1] > 180 && p[2] < 140)
                .count()
                > 80,
            "expected green filled rounded triangle interior"
        );
        let tri_apex = pdf.tile(0, 1., 329, 41, 3, 2).unwrap();
        assert!(
            tri_apex
                .as_chunks::<4>()
                .0
                .iter()
                .all(|p| p[0] > 235 && p[1] > 235 && p[2] > 235),
            "expected rounded triangle apex outside fillet to stay white"
        );

        // 4a. Highlight shape interior (90..110, 178..188): warm yellow tint (R > 220, G > 210, B < R - 30).
        let hl_interior = pdf.tile(0, 1., 90, 178, 20, 10).unwrap();
        assert!(
            hl_interior
                .as_chunks::<4>()
                .0
                .iter()
                .filter(|p| p[2] > 220 && p[1] > 210 && p[0] + 30 < p[2])
                .count()
                > 150,
            "expected yellow highlight fill in interior"
        );
        // 4b. Highlight shape border (90..110, 168..171): NO red outline stroke!
        let hl_edge = pdf.tile(0, 1., 90, 168, 20, 4).unwrap();
        assert_eq!(
            hl_edge
                .as_chunks::<4>()
                .0
                .iter()
                .filter(|p| p[2] > 180 && p[1] < 80 && p[0] < 80)
                .count(),
            0,
            "highlight-mode shape must be borderless (no red stroke)"
        );
        // 4c. Crossing black pen stroke (90..110, 198..202) remains crisp dark black on top!
        let hl_cross = pdf.tile(0, 1., 90, 198, 20, 4).unwrap();
        assert!(
            hl_cross
                .as_chunks::<4>()
                .0
                .iter()
                .filter(|p| p[0] < 40 && p[1] < 40 && p[2] < 40)
                .count()
                > 50,
            "black pen stroke must stay sharp dark over highlight-mode shape"
        );

        // 5. Rotated highlight-mode rectangle: cyan pixels in rotated vertical arm (235..245, 166..176),
        //    white in old unrotated horizontal arm (204..214, 195..205).
        let rot_hl_hit = pdf.tile(0, 1., 235, 166, 10, 10).unwrap();
        assert!(
            rot_hl_hit
                .as_chunks::<4>()
                .0
                .iter()
                .filter(|p| p[0] > p[2] + 20)
                .count()
                > 70,
            "expected rotated sky-blue highlight pixels in vertical arm"
        );
        let rot_hl_old = pdf.tile(0, 1., 204, 195, 10, 10).unwrap();
        assert!(
            rot_hl_old
                .as_chunks::<4>()
                .0
                .iter()
                .all(|p| p[0] > 245 && p[1] > 245 && p[2] > 245),
            "old unrotated highlight arm must remain white"
        );

        // 6. Line with highlight_mode=true still renders as pure opaque red stroke (not suppressed!).
        let line_px = pdf.tile(0, 1., 60, 268, 60, 4).unwrap();
        assert!(
            line_px
                .as_chunks::<4>()
                .0
                .iter()
                .filter(|p| p[2] > 200 && p[1] < 60 && p[0] < 60)
                .count()
                > 100,
            "line must ignore highlight_mode and render solid red stroke"
        );
    }

    #[test]
    fn open_polyline_exports_as_open_pdf_vector_path_without_closing_edge_or_fill() {
        let dir = tempfile::tempdir().unwrap();
        let mut source = load(Path::new("reference/ink.pdf")).unwrap();
        let id = source.get_pages()[&1];
        let page = source.get_object_mut(id).unwrap().as_dict_mut().unwrap();
        page.remove(b"Contents");
        page.remove(b"Annots");
        let src = dir.path().join("blank_poly.pdf");
        source.save(&src).unwrap();
        let mut s = snapshot(&src);

        // L-shaped open polyline: (40, 40) -> (140, 40) -> (140, 140), even with fill_color set.
        s.edits.push(Edit::Shape(ShapeStroke {
            page: 0,
            shape: FittedShape::Polyline {
                points: vec![
                    Vec2::new(40.0, 40.0),
                    Vec2::new(140.0, 40.0),
                    Vec2::new(140.0, 140.0),
                ],
            },
            color: 0xef4444,
            width: 4.0,
            opacity: 1.0,
            style: crate::ink::ShapeStyle {
                fill_color: Some(0x22c55e),
                fill_opacity: 0.7,
                corner_radius: 12.0,
                highlight_mode: false,
                ..crate::ink::ShapeStyle::default()
            },
            locked: false,
            rotation: 0.0,
        }));

        // 1. Inspect generated PDF vector path directly: m + l + l + S, NO `h` closepath, NO `f` fill.
        let mut path_ops = String::new();
        shape_open_path(
            &mut path_ops,
            &FittedShape::Polyline {
                points: vec![
                    Vec2::new(40.0, 40.0),
                    Vec2::new(140.0, 40.0),
                    Vec2::new(140.0, 140.0),
                ],
            },
            4.0,
        );
        assert_eq!(path_ops.matches(" m\n").count(), 1);
        assert_eq!(path_ops.matches(" l\n").count(), 2);
        assert!(!path_ops.contains("h\n"));

        // 2. Render exported PDF via PDFium and verify pixel accuracy.
        let out = dir.path().join("open_polyline.pdf");
        s.write(Operation::Copy, &out).unwrap();
        let pdf = Pdf::open(&out).unwrap();

        // Top horizontal leg (70..110, 38..42): red stroke pixels.
        let leg1 = pdf.tile(0, 1., 70, 38, 40, 5).unwrap();
        assert!(
            leg1.as_chunks::<4>()
                .0
                .iter()
                .filter(|p| p[2] > 200 && p[1] < 90 && p[0] < 90)
                .count()
                > 80,
            "expected red pixels on horizontal polyline leg"
        );
        // Right vertical leg (138..142, 70..110): red stroke pixels.
        let leg2 = pdf.tile(0, 1., 138, 70, 5, 40).unwrap();
        assert!(
            leg2.as_chunks::<4>()
                .0
                .iter()
                .filter(|p| p[2] > 200 && p[1] < 90 && p[0] < 90)
                .count()
                > 80,
            "expected red pixels on vertical polyline leg"
        );
        // Phantom closing diagonal midpoint (86..94, 86..94) & triangle interior (105..115, 65..75): pure white!
        let closing_diag = pdf.tile(0, 1., 86, 86, 8, 8).unwrap();
        assert!(
            closing_diag
                .as_chunks::<4>()
                .0
                .iter()
                .all(|p| p[0] > 245 && p[1] > 245 && p[2] > 245),
            "open polyline must NOT draw a closing edge in PDF output"
        );
        let interior = pdf.tile(0, 1., 105, 65, 10, 10).unwrap();
        assert!(
            interior
                .as_chunks::<4>()
                .0
                .iter()
                .all(|p| p[0] > 245 && p[1] > 245 && p[2] > 245),
            "open polyline must NOT fill interior in PDF output"
        );
    }

    #[test]
    fn shape_outline_and_dashed_dotted_stroke_styles_export_to_pdf_accurately() {
        use crate::ink::{PageRect, ShapeStrokeStyle, ShapeStyle};

        let dir = tempfile::tempdir().unwrap();
        let mut source = Document::with_version("1.5");
        let pages_id = source.new_object_id();
        let page_id = source.add_object(dictionary! {
            "Type" => "Page",
            "Parent" => pages_id,
            "MediaBox" => vec![0.into(), 0.into(), 400.into(), 320.into()],
        });
        source.set_object(
            pages_id,
            dictionary! {"Type" => "Pages", "Kids" => vec![page_id.into()], "Count" => 1},
        );
        let catalog_id = source.add_object(dictionary! {"Type" => "Catalog", "Pages" => pages_id});
        source.trailer.set("Root", catalog_id);
        let src = dir.path().join("blank_outline_dash.pdf");
        source.save(&src).unwrap();
        let mut s = snapshot(&src);

        // 1. Borderless filled rectangle (outline=false): blue fill (40..120, 30..90), red stroke suppressed.
        s.edits.push(Edit::Shape(ShapeStroke {
            page: 0,
            shape: FittedShape::Rectangle {
                box_rect: PageRect {
                    x: 40.0,
                    y: 30.0,
                    width: 80.0,
                    height: 60.0,
                },
            },
            color: 0xff0000,
            width: 8.0,
            opacity: 1.0,
            style: ShapeStyle::default()
                .with_fill_color(Some(0x2563eb))
                .with_fill_opacity(1.0)
                .with_outline(false),
            locked: false,
            rotation: 0.0,
        }));

        // 2. Dashed horizontal line at y=130 from x=40..180, width=2 -> [8.0000 6.0000] 0 d.
        s.edits.push(Edit::Shape(ShapeStroke {
            page: 0,
            shape: FittedShape::Line {
                p0: Vec2::new(40.0, 130.0),
                p1: Vec2::new(180.0, 130.0),
            },
            color: 0xef4444,
            width: 2.0,
            opacity: 1.0,
            style: ShapeStyle::default().with_stroke_style(ShapeStrokeStyle::Dashed),
            locked: false,
            rotation: 0.0,
        }));

        // 3. Dotted open polyline (40, 170) -> (160, 170) -> (160, 230), width=2 -> [0.1000 5.0000] 0 d.
        s.edits.push(Edit::Shape(ShapeStroke {
            page: 0,
            shape: FittedShape::Polyline {
                points: vec![
                    Vec2::new(40.0, 170.0),
                    Vec2::new(160.0, 170.0),
                    Vec2::new(160.0, 230.0),
                ],
            },
            color: 0x10b981,
            width: 2.0,
            opacity: 1.0,
            style: ShapeStyle::default().with_stroke_style(ShapeStrokeStyle::Dotted),
            locked: false,
            rotation: 0.0,
        }));

        // 4. Dashed arrow at y=270 from x=40..180: dashed shaft + solid arrowhead (`[] 0 d`).
        s.edits.push(Edit::Shape(ShapeStroke {
            page: 0,
            shape: FittedShape::Arrow {
                p0: Vec2::new(40.0, 270.0),
                p1: Vec2::new(180.0, 270.0),
            },
            color: 0x111827,
            width: 2.0,
            opacity: 1.0,
            style: ShapeStyle::default().with_stroke_style(ShapeStrokeStyle::Dashed),
            locked: false,
            rotation: 0.0,
        }));

        // 5. Safety guard: closed rectangle with outline=false and transparent fill MUST STILL emit stroke.
        s.edits.push(Edit::Shape(ShapeStroke {
            page: 0,
            shape: FittedShape::Rectangle {
                box_rect: PageRect {
                    x: 240.0,
                    y: 30.0,
                    width: 80.0,
                    height: 60.0,
                },
            },
            color: 0xef4444,
            width: 4.0,
            opacity: 1.0,
            style: ShapeStyle::default().with_outline(false),
            locked: false,
            rotation: 0.0,
        }));

        // 6. Rotated dashed rectangle (220..340, 175..205) rotated 90° around (280, 190)
        //    -> vertical box x=265..295, y=130..250 with dashed vertical edges!
        s.edits.push(Edit::Shape(ShapeStroke {
            page: 0,
            shape: FittedShape::Rectangle {
                box_rect: PageRect {
                    x: 220.0,
                    y: 175.0,
                    width: 120.0,
                    height: 30.0,
                },
            },
            color: 0x7c3aed,
            width: 2.0,
            opacity: 1.0,
            style: ShapeStyle::default().with_stroke_style(ShapeStrokeStyle::Dashed),
            locked: false,
            rotation: std::f32::consts::FRAC_PI_2,
        }));

        // Verify generated PDF dash operators directly in overlay Form XObject.
        let (doc, _) = s.produce(Operation::Copy).unwrap();
        let mut saw_dashed = false;
        let mut saw_dotted = false;
        let mut saw_solid_reset = false;
        for obj in doc.objects.values() {
            if let Ok(stream) = obj.as_stream()
                && let Ok(text) = std::str::from_utf8(&stream.content)
            {
                if text.contains("[8.0000 6.0000] 0 d") {
                    saw_dashed = true;
                }
                if text.contains("[0.1000 5.0000] 0 d") {
                    saw_dotted = true;
                }
                if text.contains("[] 0 d") {
                    saw_solid_reset = true;
                }
            }
        }
        assert!(
            saw_dashed,
            "expected PDF dashed operator [8.0000 6.0000] 0 d"
        );
        assert!(
            saw_dotted,
            "expected PDF dotted operator [0.1000 5.0000] 0 d"
        );
        assert!(
            saw_solid_reset,
            "expected PDF solid reset [] 0 d for solid strokes / arrow head"
        );

        // Rasterize exported PDF via PDFium and verify pixel accuracy.
        let out = dir.path().join("outline_dash_shapes.pdf");
        s.write(Operation::Copy, &out).unwrap();
        let pdf = Pdf::open(&out).unwrap();

        // 1a. Borderless rect interior (60..100, 50..70): blue fill.
        let inside = pdf.tile(0, 1., 60, 50, 40, 20).unwrap();
        assert!(
            inside
                .as_chunks::<4>()
                .0
                .iter()
                .all(|p| p[0] > 200 && p[2] < 80),
            "expected blue interior in borderless rect"
        );
        // 1b. Just outside borderless rect top edge (60..100, 26..29): pure white (NO 8pt red outline bleed!).
        let outside = pdf.tile(0, 1., 60, 26, 40, 3).unwrap();
        assert!(
            outside
                .as_chunks::<4>()
                .0
                .iter()
                .all(|p| p[0] > 240 && p[1] > 240 && p[2] > 240),
            "borderless rect must NOT emit outline stroke in PDF"
        );

        // 2. Dashed line across x=40..180 at y=130: contains BOTH red dash pixels AND white gap pixels!
        let dashed_row = pdf.tile(0, 1., 42, 129, 130, 3).unwrap();
        let red_px = dashed_row
            .as_chunks::<4>()
            .0
            .iter()
            .filter(|p| p[2] > 180 && p[1] < 120)
            .count();
        let white_px = dashed_row
            .as_chunks::<4>()
            .0
            .iter()
            .filter(|p| p[0] > 240 && p[1] > 240 && p[2] > 240)
            .count();
        assert!(red_px > 40, "expected red dash pixels, got {red_px}");
        assert!(
            white_px > 40,
            "expected white gap pixels in dashed line, got {white_px}"
        );

        // 3. Dotted polyline horizontal leg across x=42..158 at y=170: contains BOTH green dot pixels AND white gaps!
        let dotted_row = pdf.tile(0, 1., 42, 169, 110, 3).unwrap();
        let green_px = dotted_row
            .as_chunks::<4>()
            .0
            .iter()
            .filter(|p| p[1] > 140 && p[2] < 120)
            .count();
        let dot_white_px = dotted_row
            .as_chunks::<4>()
            .0
            .iter()
            .filter(|p| p[0] > 240 && p[1] > 240 && p[2] > 240)
            .count();
        assert!(
            green_px > 20,
            "expected green dot pixels on dotted polyline, got {green_px}"
        );
        assert!(
            dot_white_px > 60,
            "expected white gaps on dotted polyline, got {dot_white_px}"
        );

        // 5. Safety guard rectangle at (240..320, 30..90): top edge MUST have visible red stroke pixels!
        let guard_edge = pdf.tile(0, 1., 260, 28, 40, 5).unwrap();
        let guard_red = guard_edge
            .as_chunks::<4>()
            .0
            .iter()
            .filter(|p| p[2] > 180 && p[1] < 120)
            .count();
        assert!(
            guard_red > 50,
            "transparent closed rect with outline=false must fall back to visible stroke in PDF"
        );

        // 6. Rotated dashed rectangle: vertical left edge at x=265, y=135..245 has both purple dashes and white gaps!
        let rot_edge = pdf.tile(0, 1., 264, 135, 3, 105).unwrap();
        let rot_purple = rot_edge
            .as_chunks::<4>()
            .0
            .iter()
            .filter(|p| p[0] > 170 && p[2] > 90 && p[1] < 130)
            .count();
        let rot_white = rot_edge
            .as_chunks::<4>()
            .0
            .iter()
            .filter(|p| p[0] > 240 && p[1] > 240 && p[2] > 240)
            .count();
        assert!(
            rot_purple > 30,
            "expected purple dashes on rotated rect edge, got {rot_purple}"
        );
        assert!(
            rot_white > 30,
            "expected white gaps on rotated dashed rect edge, got {rot_white}"
        );
    }
}
