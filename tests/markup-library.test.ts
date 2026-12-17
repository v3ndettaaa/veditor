import 'fake-indexeddb/auto';
import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { PDFDocument } from 'pdf-lib';
import { canSaveMarkup, instantiateMarkup, markupBounds } from '../src/annotations/markup';
import { studyMarkers } from '../src/annotations/study-markers';
import { importNativeAnnotations, syncNativeAnnotations } from '../src/core/native-annotations';
import { BulkAddAnnotationsCommand, history } from '../src/core/history';
import { store } from '../src/core/store';
import type { Annotation, PenAnnotation, StickyNoteAnnotation, TextAnnotation } from '../src/core/types';
import { deleteMarkup, listMarkups, readMarkup, saveMarkup, updateMarkup } from '../src/io/markup-library';

function selection(): [PenAnnotation, TextAnnotation] {
  const base = { pageIndex: 4, layerId: 'source-layer', opacity: 0.7, createdAt: 2, updatedAt: 3 };
  return [
    { ...base, id: 'ink', type: 'pen', color: '#126abe', strokeWidth: 2, box: { x: 5, y: 10, width: 20, height: 10 },
      points: [{ x: 5, y: 10, pressure: 0.4 }, { x: 25, y: 20, pressure: 0.7 }] },
    { ...base, id: 'text', type: 'text', text: 'Review', fontSize: 14, fontFamily: 'Manrope',
      color: '#293644', textAlign: 'center', box: { x: 30, y: 10, width: 75, height: 20 } },
  ];
}

describe('Markup library', () => {
  it('keeps independent ink, style, order and geometry across documents and repeated placement', () => {
    const original = selection();
    const saved = instantiateMarkup(original, 0, { x: 0, y: 0 });
    original[0].points[0].pressure = 0;
    original[1].text = 'Changed';
    const first = instantiateMarkup(saved, 7, { x: 140, y: 90 });
    const second = instantiateMarkup(saved, 1, { x: 70, y: 25 });
    expect(new Set([...original, ...saved, ...first, ...second].map(a => a.id)).size).toBe(8);
    expect(first[0]).toMatchObject({ pageIndex: 7, opacity: 0.7, strokeWidth: 2, layerId: 'layer-default' });
    expect(first[1]).toMatchObject({ text: 'Review', fontSize: 14, fontFamily: 'Manrope', box: { x: 115, y: 80 } });
    (first[0] as PenAnnotation).points[0].pressure = 1;
    expect((second[0] as PenAnnotation).points[0]).toEqual({ x: 20, y: 15, pressure: 0.4 });
    expect((saved[0] as PenAnnotation).points[0].pressure).toBe(0.4);
  });

  it('fits an oversized selection onto a smaller page without resizing its source', () => {
    const original = selection();
    const placed = instantiateMarkup(original, 1, { x: 48, y: 25 }, { width: 50, height: 80 });
    expect(markupBounds(placed)).toEqual({ x: 0, y: 20, width: 50, height: 10 });
    expect(placed[1].box.x - placed[0].box.x).toBe(12.5);
    expect(original[1].fontSize).toBe(14);
    expect(placed[1]).toMatchObject({ fontSize: 7 });
  });

  it('moves note anchors, embedded geometry and identities together', () => {
    const [pen, text] = selection();
    const note: StickyNoteAnnotation = { ...text, type: 'sticky-note', collapsed: false, author: '',
      textColor: '#111111', anchorX: 30, anchorY: 10, expandedBox: { ...text.box },
      strokes: [{ id: pen.id, points: pen.points, color: pen.color, strokeWidth: pen.strokeWidth }], items: [{ ...text, id: 'nested' }] };
    const [copy] = instantiateMarkup([note], 8, { x: 100, y: 100 }) as StickyNoteAnnotation[];
    expect(copy.expandedBox).toEqual(copy.box);
    expect(copy.anchorX).toEqual(copy.box.x);
    expect(copy.items![0].id).not.toBe('nested');
    expect(copy.items![0].pageIndex).toBe(8);
    expect(copy.strokes[0].id).not.toBe(pen.id);
    expect(copy.strokes[0].points[0].x).toBe(copy.box.x - 25);
  });

  it('clamps rotated bounds inside the page and rejects nonportable selections', () => {
    const [pen, text] = selection();
    text.rotation = Math.PI / 2;
    const [copy] = instantiateMarkup([text], 0, { x: 0, y: 200 }, { width: 200, height: 200 });
    const b = markupBounds([copy]);
    expect(b.x).toBeCloseTo(0);
    expect(b.y + b.height).toBeCloseTo(200);
    expect(canSaveMarkup([pen, { ...text, pageIndex: 2 }])).toBe(false);
    expect(canSaveMarkup([{ ...text, type: 'link', targetType: 'page', style: 'pill', label: 'Next', fontWeight: 'bold' }])).toBe(false);
    expect(canSaveMarkup([{ ...text, type: 'stamp', stampType: 'custom', imageUrl: 'blob:temporary' }])).toBe(false);
  });

  it('stores the full selection separately from the preview and updates metadata atomically', async () => {
    const entry = { id: 'sample', name: 'First', created: 1, category: '', preview: 'preview' };
    const items: Annotation[] = selection();
    await saveMarkup(entry, items);
    await expect(saveMarkup(entry, [])).rejects.toThrow();
    items.pop();
    expect(await readMarkup(entry.id)).toHaveLength(2);
    await updateMarkup(entry.id, 'دوم', 'درس');
    expect(await listMarkups()).toEqual([{ ...entry, name: 'دوم', category: 'درس' }]);
    await deleteMarkup(entry.id);
    expect(await listMarkups()).toEqual([]);
    expect(await readMarkup(entry.id)).toBeUndefined();
    await expect(updateMarkup(entry.id, 'Missing', '')).rejects.toThrow();
  });

  it('undoes and redoes a mixed placement in one step', () => {
    store.setActiveDocument({ id: 'test', name: 'Test', pageCount: 1, activePageIndex: 0, createdAt: 1,
      lastModifiedAt: 1, pages: [], annotations: {}, bookmarks: [], userBookmarks: [], layers: {} });
    try {
      const copies = instantiateMarkup(selection(), 0, { x: 110, y: 110 });
      history.execute(new BulkAddAnnotationsCommand(0, copies));
      expect(store.activeDocument!.annotations[0]).toHaveLength(2);
      expect(history.undo()).toBe(true);
      expect(store.activeDocument!.annotations[0]).toEqual([]);
      expect(history.redo()).toBe(true);
      expect(store.activeDocument!.annotations[0]).toEqual(copies);
    } finally {
      history.clear();
      store.setActiveDocument(null);
    }
  });

  it.each([false, true])('round-trips the vector markers and stamps as native PDF annotations (fa=%s)', async fa => {
    const doc = await PDFDocument.create();
    doc.addPage([600, 800]);
    const items = studyMarkers(fa).flatMap((m, i) =>
      instantiateMarkup(m.items, 0, { x: 200, y: 50 + i * 25 }));
    await syncNativeAnnotations(doc, { 0: items }, async () => new Uint8Array(await readFile(
      new URL('../node_modules/@fontsource/vazirmatn/files/vazirmatn-arabic-400-normal.woff', import.meta.url)
    )));
    const imported = importNativeAnnotations(await PDFDocument.load(await doc.save()));
    expect(imported.map(i => i.annotation.id).sort()).toEqual(items.map(a => a.id).sort());
    expect(studyMarkers(true).find(m => m.id === 'REVIEW')!.items[0]).toMatchObject({ presetKey: 'REVIEW_FA' });
  });
});
