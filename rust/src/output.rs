//! Write independent PDF copies. Preserve original page streams and put edits
//! in a separate graphics state, using the same page coordinates as the canvas.
use crate::{
    document::Edit,
    ink::{FittedShape, OutlineCmd, Vec2},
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

fn shape_path(out: &mut String, shape: &FittedShape, width: f32) {
    let mut line = |a: Vec2, b: Vec2| {
        writeln!(out, "{} {} m {} {} l", a.x, a.y, b.x, b.y).unwrap();
    };
    match shape {
        FittedShape::Line { p0, p1 } => line(*p0, *p1),
        FittedShape::Arrow { p0, p1 } => {
            line(*p0, *p1);
            let (dx, dy) = (p0.x - p1.x, p0.y - p1.y);
            let len = (width * 4.5).clamp(10., (dx.hypot(dy) * 0.45).max(10.));
            let wing = 28_f32.to_radians();
            for turn in [-wing, wing] {
                let a = dy.atan2(dx) + turn;
                line(*p1, Vec2::new(p1.x + a.cos() * len, p1.y + a.sin() * len));
            }
        }
        FittedShape::Rectangle { box_rect: b } => {
            writeln!(out, "{} {} {} {} re", b.x, b.y, b.width, b.height).unwrap()
        }
        FittedShape::Ellipse { cx, cy, rx, ry } => {
            let (a, b) = (rx * 0.5522848, ry * 0.5522848);
            let (l, r, t, d) = (cx - rx, cx + rx, cy - ry, cy + ry);
            writeln!(out,"{r} {cy} m {r} {} {} {d} {cx} {d} c {} {d} {l} {} {l} {cy} c {l} {} {} {t} {cx} {t} c {} {t} {r} {} {r} {cy} c h",cy+b,cx+a,cx-a,cy+b,cy-b,cx-a,cx+a,cy-b).unwrap();
        }
        FittedShape::Polygon { points } => {
            for (i, p) in points.iter().enumerate() {
                writeln!(out, "{} {} {}", p.x, p.y, if i == 0 { "m" } else { "l" }).unwrap();
            }
            out.push_str("h\n");
        }
    }
}

fn add_overlay(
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
        let (color, alpha) = match edit {
            Edit::Ink(s) => (s.color(), s.opacity()),
            Edit::Shape(s) => (s.color, s.opacity),
            Edit::Text { .. } => (0x111827, 1.),
        };
        let (r, g, blue) = (
            (color >> 16 & 255) as f32 / 255.,
            (color >> 8 & 255) as f32 / 255.,
            (color & 255) as f32 / 255.,
        );
        state.set(format!("S{i}"), dictionary! {"ca"=>alpha,"CA"=>alpha});
        writeln!(
            commands,
            "q /S{i} gs {r:.5} {g:.5} {blue:.5} rg {r:.5} {g:.5} {blue:.5} RG"
        )?;
        match edit {
            Edit::Ink(stroke) => {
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
                for cmd in stroke.outline_cmds() {
                    match cmd {
                        OutlineCmd::MoveTo(p) => writeln!(commands, "{:.4} {:.4} m", p.x, p.y)?,
                        OutlineCmd::LineTo(p) => writeln!(commands, "{:.4} {:.4} l", p.x, p.y)?,
                        OutlineCmd::CubicTo {
                            ctrl_a: p,
                            ctrl_b: q,
                            to: v,
                        } => writeln!(
                            commands,
                            "{:.4} {:.4} {:.4} {:.4} {:.4} {:.4} c",
                            p.x, p.y, q.x, q.y, v.x, v.y
                        )?,
                        OutlineCmd::Close => commands.push_str("h\n"),
                    }
                }
                commands.push_str("f\n");
            }
            Edit::Shape(s) => {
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
                writeln!(commands, "{} w 1 J 1 j", s.width)?;
                shape_path(&mut commands, &s.shape, s.width);
                commands.push_str("S\n");
            }
            Edit::Text { id, x, y, .. } => {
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
            }
        }
        commands.push_str("Q\n");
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
                Edit::Ink(s) if s.is_highlighter() => 0,
                Edit::Text { .. } => 2,
                _ => 1,
            });
            add_overlay(&mut doc, ids[i], self.sizes[i], &group, &self.text)?;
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
                locked: false,
                rotation: 0.,
                shape: FittedShape::Line {
                    p0: Vec2::new(40., 110.),
                    p1: Vec2::new(160., 110.),
                },
            }));
            s.edits.push(Edit::Text {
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
}
