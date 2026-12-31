import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { dataExporter } from '../src/io/export-data';
import { getXfdfPageMetrics } from '../src/io/export-xfdf';
import { store } from '../src/core/store';
import { history } from '../src/core/history';
import { SaveAsDialogComponent } from '../src/ui/components/save-as-dialog';
import * as storage from '../src/io/storage';
import * as toast from '../src/ui/components/toast';
import { promptImportAnnotationsJson } from '../src/io/save';
import type {
  DocumentSession,
  HighlighterAnnotation,
  Layer,
  LinkAnnotation,
  PageInfo,
  PenAnnotation,
  ShapeAnnotation,
  SignatureAnnotation,
  StickyNoteAnnotation,
  UserBookmarkItem,
} from '../src/core/types';

function makePage(pageIndex: number, width = 612, height = 792, rotation = 0): PageInfo {
  return {
    pageIndex,
    pageNumber: pageIndex + 1,
    width,
    height,
    originalWidth: width,
    originalHeight: height,
    rotation,
  };
}

function makePen(id: string, pageIndex = 0, updatedAt = 1000, color = '#ef4444'): PenAnnotation {
  return {
    id,
    pageIndex,
    layerId: 'layer-default',
    type: 'pen',
    box: { x: 10, y: 20, width: 40, height: 30 },
    points: [
      { x: 10, y: 20, pressure: 0.5 },
      { x: 50, y: 50, pressure: 0.7 },
    ],
    color,
    strokeWidth: 3,
    opacity: 1,
    createdAt: Math.min(1000, updatedAt),
    updatedAt,
  };
}

function makeLayer(id: string, name: string, order = 0, opacity = 1): Layer {
  return { id, name, visible: true, locked: false, opacity, order };
}

function makeBookmark(
  id: string,
  title: string,
  pageIndex = 0,
  updatedAt = 1000
): UserBookmarkItem {
  return { id, title, pageIndex, createdAt: Math.min(1000, updatedAt), updatedAt };
}

function makeDoc(id: string, name = 'sample.pdf', pageCount = 3): DocumentSession {
  const pages = Array.from({ length: pageCount }, (_, i) => makePage(i));
  return {
    id,
    name,
    pageCount,
    pages,
    bookmarks: [],
    userBookmarks: [],
    annotations: {},
    layers: {},
    formValues: {},
    activePageIndex: 0,
    createdAt: 1000,
    lastModifiedAt: 1000,
  };
}

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

describe('JSON Backup Export & Safe Restore (Audit Section 9)', () => {
  beforeEach(() => {
    history.clear();
    store.openDocuments.clear();
    store.setActiveDocument(null);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('exports layers alongside annotations, bookmarks, and form values and round-trips them', () => {
    const doc = makeDoc('doc-layers');
    doc.annotations = { 0: [makePen('pen-1', 0, 1000)] };
    doc.layers = {
      0: [makeLayer('layer-default', 'Default', 0, 1), makeLayer('layer-notes', 'Notes', 1, 0.75)],
    };
    doc.userBookmarks = [makeBookmark('bm-1', 'Chapter 1', 0, 1000)];
    doc.formValues = { field_a: 'Alice', checked_b: true };
    store.setActiveDocument(doc);

    const json = dataExporter.exportToJSON();
    const parsed = JSON.parse(json);

    expect(parsed.version).toBe('11.7.1');
    expect(parsed.generator).toBe('veditor');
    expect(parsed.layers[0]).toHaveLength(2);
    expect(parsed.layers[0][1].name).toBe('Notes');
    expect(parsed.layers[0][1].opacity).toBe(0.75);

    const target = makeDoc('doc-target');
    store.setActiveDocument(target);
    const res = dataExporter.importFromJSONDetailed(json);

    expect(res.ok).toBe(true);
    expect(res.changed).toBe(true);
    expect(target.annotations[0]).toHaveLength(1);
    expect(target.layers[0]).toHaveLength(2);
    expect(target.layers[0][1].name).toBe('Notes');
    expect(target.userBookmarks).toHaveLength(1);
    expect(target.formValues).toEqual({ field_a: 'Alice', checked_b: true });
  });

  it('merges by ID without dropping newer annotations added after backup (Section 9 regression)', () => {
    const doc = makeDoc('doc-sec9');
    doc.annotations = { 0: [makePen('pen-1', 0, 1000, '#ef4444')] };
    store.setActiveDocument(doc);

    const backupJson = dataExporter.exportToJSON();

    // User draws a second line on the same page after taking the backup
    doc.annotations[0].push(makePen('pen-2', 0, 2000, '#2563eb'));
    expect(doc.annotations[0]).toHaveLength(2);

    const res = dataExporter.importFromJSONDetailed(backupJson);
    expect(res.ok).toBe(true);
    expect(res.changed).toBe(false);
    expect(res.skippedDuplicates.annotations).toBe(1);
    expect(doc.annotations[0].map((a) => a.id)).toEqual(['pen-1', 'pen-2']);
  });

  it('preserves newer annotations, bookmarks, layers, and form values on safe merge', () => {
    const doc = makeDoc('doc-merge-safe');
    doc.annotations = {
      0: [
        makePen('pen-shared', 0, 5000, '#111111'),
        makePen('pen-local-only', 0, 4000, '#222222'),
      ],
    };
    doc.layers = {
      0: [makeLayer('layer-shared', 'Local Layer Name', 0, 0.9), makeLayer('layer-local', 'Local', 1)],
    };
    doc.userBookmarks = [
      makeBookmark('bm-shared', 'Newer Title', 0, 5000),
      makeBookmark('bm-local', 'Local Only', 1, 4000),
    ];
    doc.formValues = { shared_field: 'Newer Local Value', local_field: 'Keep Me' };
    store.setActiveDocument(doc);

    const olderBackup = JSON.stringify({
      version: '11.4.0',
      generator: 'veditor',
      annotations: {
        0: [
          makePen('pen-shared', 0, 1000, '#ff0000'),
          makePen('pen-from-backup', 0, 1500, '#00ff00'),
        ],
      },
      layers: {
        0: [
          makeLayer('layer-shared', 'Old Backup Layer Name', 0, 0.5),
          makeLayer('layer-from-backup', 'Backup Layer', 2),
        ],
      },
      userBookmarks: [
        makeBookmark('bm-shared', 'Old Backup Title', 0, 1000),
        makeBookmark('bm-from-backup', 'Backup Bookmark', 2, 1200),
      ],
      formValues: {
        shared_field: 'Old Backup Value',
        backup_field: 'Added From Backup',
      },
    });

    const res = dataExporter.importFromJSONDetailed(olderBackup);
    expect(res.ok).toBe(true);
    expect(res.changed).toBe(true);
    expect(res.added).toEqual({ annotations: 1, layers: 1, bookmarks: 1, formValues: 1 });
    expect(res.keptExisting).toEqual({ annotations: 1, layers: 1, bookmarks: 1, formValues: 1 });
    expect(res.updated).toEqual({ annotations: 0, layers: 0, bookmarks: 0, formValues: 0 });

    // Newer / existing local items were NOT overwritten
    const sharedPen = doc.annotations[0].find((a) => a.id === 'pen-shared') as PenAnnotation;
    expect(sharedPen.color).toBe('#111111');
    expect(doc.annotations[0].map((a) => a.id)).toEqual([
      'pen-shared',
      'pen-local-only',
      'pen-from-backup',
    ]);

    expect(doc.layers[0].find((l) => l.id === 'layer-shared')?.name).toBe('Local Layer Name');
    expect(doc.layers[0].map((l) => l.id)).toEqual([
      'layer-shared',
      'layer-local',
      'layer-from-backup',
    ]);

    expect(doc.userBookmarks.find((b) => b.id === 'bm-shared')?.title).toBe('Newer Title');
    expect(doc.userBookmarks.map((b) => b.id)).toEqual([
      'bm-shared',
      'bm-local',
      'bm-from-backup',
    ]);

    expect(doc.formValues).toEqual({
      shared_field: 'Newer Local Value',
      local_field: 'Keep Me',
      backup_field: 'Added From Backup',
    });
  });

  it('avoids duplicate imports across repeated restores and within duplicate backup entries', () => {
    const doc = makeDoc('doc-dedupe');
    store.setActiveDocument(doc);

    const dupBackup = JSON.stringify({
      version: '11.4.0',
      generator: 'veditor',
      annotations: {
        0: [
          makePen('pen-dup', 0, 1000, '#aaaaaa'),
          makePen('pen-dup', 0, 2000, '#bbbbbb'),
        ],
      },
      layers: {
        0: [makeLayer('layer-dup', 'First', 0), makeLayer('layer-dup', 'Second', 0)],
      },
      userBookmarks: [
        makeBookmark('bm-dup', 'Old', 0, 1000),
        makeBookmark('bm-dup', 'Latest', 0, 2000),
      ],
      formValues: { k: 'v' },
    });

    const first = dataExporter.importFromJSONDetailed(dupBackup);
    expect(first.ok).toBe(true);
    expect(first.changed).toBe(true);
    expect(doc.annotations[0]).toHaveLength(1);
    expect((doc.annotations[0][0] as PenAnnotation).color).toBe('#bbbbbb');
    expect(doc.layers[0]).toHaveLength(1);
    expect(doc.layers[0][0].name).toBe('Second');
    expect(doc.userBookmarks).toHaveLength(1);
    expect(doc.userBookmarks![0].title).toBe('Latest');

    // Re-importing the exact same backup is a clean no-op with zero duplicates
    const second = dataExporter.importFromJSONDetailed(dupBackup);
    expect(second.ok).toBe(true);
    expect(second.changed).toBe(false);
    expect(second.skippedDuplicates).toEqual({
      annotations: 1,
      layers: 1,
      bookmarks: 1,
      formValues: 1,
    });
    expect(doc.annotations[0]).toHaveLength(1);
    expect(doc.layers[0]).toHaveLength(1);
    expect(doc.userBookmarks).toHaveLength(1);
  });

  it('validates backup structure atomically and leaves document untouched on any invalid section', () => {
    const doc = makeDoc('doc-atomic');
    const originalPen = makePen('orig-1', 0, 1000);
    doc.annotations = { 0: [originalPen] };
    doc.layers = { 0: [makeLayer('layer-orig', 'Original', 0)] };
    doc.userBookmarks = [makeBookmark('bm-orig', 'Orig', 0, 1000)];
    doc.formValues = { field: 'orig' };
    doc.lastModifiedAt = 12345;
    store.setActiveDocument(doc);

    const invalidPayloads = [
      '{not-json',
      'null',
      '[]',
      JSON.stringify({ version: '11.4.0', generator: 'veditor' }),
      JSON.stringify({ generator: 'other-tool', annotations: {} }),
      // Valid page 0, invalid annotation on page 1
      JSON.stringify({
        generator: 'veditor',
        annotations: {
          0: [makePen('new-valid', 0, 2000)],
          1: [{ id: 'bad-box', type: 'pen', box: { x: 0, y: 0, width: -5, height: 10 } }],
        },
      }),
      // Valid annotations, invalid layers section
      JSON.stringify({
        generator: 'veditor',
        annotations: { 0: [makePen('new-valid', 0, 2000)] },
        layers: { 0: [{ id: 'bad-layer', name: 123 }] },
      }),
      // Valid annotations, invalid userBookmarks
      JSON.stringify({
        generator: 'veditor',
        annotations: { 0: [makePen('new-valid', 0, 2000)] },
        userBookmarks: [{ id: '', title: 'bad', pageIndex: -1, createdAt: 1000 }],
      }),
      // Valid annotations, invalid formValues type & prototype key
      JSON.stringify({
        generator: 'veditor',
        annotations: { 0: [makePen('new-valid', 0, 2000)] },
        formValues: { nested: { bad: true } },
      }),
      '{"generator":"veditor","formValues":{"__proto__":"polluted"}}',
    ];

    for (const payload of invalidPayloads) {
      const res = dataExporter.importFromJSONDetailed(payload);
      expect(res.ok).toBe(false);
      expect(res.changed).toBe(false);
      expect(doc.annotations[0]).toEqual([originalPen]);
      expect(doc.annotations[1]).toBeUndefined();
      expect(doc.layers[0]).toHaveLength(1);
      expect(doc.userBookmarks).toHaveLength(1);
      expect(doc.formValues).toEqual({ field: 'orig' });
      expect(doc.lastModifiedAt).toBe(12345);
    }
  });

  it('supports Undo and Redo without cloning untouched pages', () => {
    const doc = makeDoc('doc-undo', 'notes.pdf', 3);
    const untouchedHeavyNote = makePen('heavy-page-2', 2, 1000);
    doc.annotations = { 0: [makePen('pen-1', 0, 1000)], 2: [untouchedHeavyNote] };
    doc.layers = { 0: [makeLayer('layer-1', 'Base', 0)] };
    doc.userBookmarks = [makeBookmark('bm-1', 'Start', 0, 1000)];
    doc.formValues = { name: 'Initial' };
    store.setActiveDocument(doc);
    history.switchDocument(doc.id);

    const backup = JSON.stringify({
      version: '11.4.0',
      generator: 'veditor',
      annotations: { 0: [makePen('pen-added', 0, 2000)] },
      layers: { 0: [makeLayer('layer-added', 'Imported', 1)] },
      userBookmarks: [makeBookmark('bm-added', 'Imported BM', 1, 2000)],
      formValues: { extra: true },
    });

    const res = dataExporter.importFromJSONDetailed(backup, { recordHistory: true });
    expect(res.ok).toBe(true);
    expect(res.changed).toBe(true);
    expect(doc.annotations[0].map((a) => a.id)).toEqual(['pen-1', 'pen-added']);
    // Untouched page keeps exact same object reference (structural sharing, no deep clone)
    expect(doc.annotations[2][0]).toBe(untouchedHeavyNote);
    expect(doc.layers[0]).toHaveLength(2);
    expect(doc.userBookmarks).toHaveLength(2);
    expect(doc.formValues).toEqual({ name: 'Initial', extra: true });

    expect(history.canUndo).toBe(true);
    expect(history.undo()).toBe(true);
    expect(doc.annotations[0].map((a) => a.id)).toEqual(['pen-1']);
    expect(doc.annotations[2][0]).toBe(untouchedHeavyNote);
    expect(doc.layers[0]).toHaveLength(1);
    expect(doc.userBookmarks).toHaveLength(1);
    expect(doc.formValues).toEqual({ name: 'Initial' });

    expect(history.canRedo).toBe(true);
    expect(history.redo()).toBe(true);
    expect(doc.annotations[0].map((a) => a.id)).toEqual(['pen-1', 'pen-added']);
    expect(doc.formValues).toEqual({ name: 'Initial', extra: true });
  });
});

describe('Async promptImportAnnotationsJson Binding, Confirmation & Undo', () => {
  let createdInputs: any[] = [];
  let prevDocument: any;

  beforeEach(() => {
    history.clear();
    store.openDocuments.clear();
    store.setActiveDocument(null);
    createdInputs = [];
    prevDocument = (globalThis as any).document;

    (globalThis as any).document = {
      body: {
        appendChild: vi.fn(),
      },
      createElement: vi.fn((tag: string) => {
        const listeners: Record<string, Array<() => any>> = {};
        const el: any = {
          tagName: tag.toUpperCase(),
          type: '',
          accept: '',
          style: {},
          files: [],
          removed: false,
          addEventListener: (ev: string, fn: () => any) => {
            if (!listeners[ev]) listeners[ev] = [];
            listeners[ev].push(fn);
          },
          trigger: async (ev: string) => {
            for (const fn of listeners[ev] || []) {
              await fn();
            }
          },
          remove: () => {
            el.removed = true;
          },
          click: vi.fn(),
        };
        createdInputs.push(el);
        return el;
      }),
    };

    vi.spyOn(storage, 'saveDocumentSession').mockResolvedValue(undefined);
    vi.spyOn(toast, 'showToast').mockImplementation(() => {});
  });

  afterEach(() => {
    (globalThis as any).document = prevDocument;
    vi.restoreAllMocks();
  });

  it('binds async import to the original document even if the user switches active tabs mid-import', async () => {
    const docA = makeDoc('doc-a', 'A.pdf', 2);
    const docB = makeDoc('doc-b', 'B.pdf', 2);
    docA.annotations = { 0: [makePen('a-orig', 0, 1000)] };
    docB.annotations = { 0: [makePen('b-orig', 0, 1000)] };

    store.openDocuments.set(docA.id, docA);
    store.openDocuments.set(docB.id, docB);
    store.setActiveDocument(docA);
    history.switchDocument(docA.id);

    promptImportAnnotationsJson();
    expect(createdInputs).toHaveLength(1);

    let resolveText!: (value: string) => void;
    const textPromise = new Promise<string>((resolve) => {
      resolveText = resolve;
    });
    createdInputs[0].files = [{ text: () => textPromise }];

    const changeDone = createdInputs[0].trigger('change');

    // User switches active tab to Doc B while file.text() is still pending
    store.setActiveDocument(docB);
    history.switchDocument(docB.id);

    resolveText(
      JSON.stringify({
        version: '11.4.0',
        generator: 'veditor',
        annotations: { 0: [makePen('a-imported', 0, 2000)] },
      })
    );
    await changeDone;
    await flushMicrotasks();

    // Doc A received the import; Doc B remained completely untouched
    expect(docA.annotations[0].map((a) => a.id)).toEqual(['a-orig', 'a-imported']);
    expect(docB.annotations[0].map((a) => a.id)).toEqual(['b-orig']);
    expect(storage.saveDocumentSession).toHaveBeenCalledWith(docA, { includeBytes: false });

    // Doc B's undo stack was not polluted; Doc A's undo stack can undo the import
    expect(history.canUndo).toBe(false);
    history.switchDocument(docA.id);
    expect(history.canUndo).toBe(true);
    history.undo();
    expect(docA.annotations[0].map((a) => a.id)).toEqual(['a-orig']);
  });

  it('aborts safely if the bound target document was closed before async file reading finished', async () => {
    const docA = makeDoc('doc-close-a', 'A.pdf', 2);
    const docB = makeDoc('doc-close-b', 'B.pdf', 2);
    store.setActiveDocument(docB);
    store.setActiveDocument(docA);

    promptImportAnnotationsJson();
    let resolveText!: (value: string) => void;
    const textPromise = new Promise<string>((resolve) => {
      resolveText = resolve;
    });
    createdInputs[0].files = [{ text: () => textPromise }];
    const changeDone = createdInputs[0].trigger('change');

    // Close Doc A (switching active tab to Doc B) before read resolves
    store.closeDocumentTab(docA.id);
    expect(store.openDocuments.has(docA.id)).toBe(false);
    expect(store.activeDocument?.id).toBe(docB.id);

    resolveText(
      JSON.stringify({
        version: '11.4.0',
        generator: 'veditor',
        annotations: { 0: [makePen('orphan-import', 0, 2000)] },
      })
    );
    await changeDone;

    expect(docA.annotations[0]).toBeUndefined();
    expect(docB.annotations[0]).toBeUndefined();
    expect(storage.saveDocumentSession).not.toHaveBeenCalled();
  });

  it('prompts for confirmation on destructive overwrite collisions and supports Undo when confirmed', async () => {
    const doc = makeDoc('doc-confirm', 'report.pdf', 2);
    doc.annotations = {
      0: [
        makePen('pen-collide', 0, 1000, '#111111'),
        makePen('pen-keep', 0, 1000, '#222222'),
      ],
    };
    store.openDocuments.set(doc.id, doc);
    store.setActiveDocument(doc);
    history.switchDocument(doc.id);

    const newerCollisionBackup = JSON.stringify({
      version: '11.4.0',
      generator: 'veditor',
      annotations: {
        0: [makePen('pen-collide', 0, 9000, '#ff0000')],
      },
    });

    // 1. User cancels confirmation -> nothing overwritten
    const confirmSpy = vi
      .spyOn(dataExporter, 'confirmJSONImportCollision')
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true);

    promptImportAnnotationsJson();
    createdInputs[0].files = [{ text: async () => newerCollisionBackup }];
    await createdInputs[0].trigger('change');

    expect(confirmSpy).toHaveBeenCalledTimes(1);
    expect((doc.annotations[0][0] as PenAnnotation).color).toBe('#111111');
    expect(storage.saveDocumentSession).not.toHaveBeenCalled();

    // 2. User confirms -> overwrites colliding item, keeps unrelated item, and supports Undo
    promptImportAnnotationsJson();
    createdInputs[1].files = [{ text: async () => newerCollisionBackup }];
    await createdInputs[1].trigger('change');

    expect(confirmSpy).toHaveBeenCalledTimes(2);
    expect((doc.annotations[0][0] as PenAnnotation).color).toBe('#ff0000');
    expect(doc.annotations[0].map((a) => a.id)).toEqual(['pen-collide', 'pen-keep']);
    expect(storage.saveDocumentSession).toHaveBeenCalledWith(doc, { includeBytes: false });

    expect(history.undo()).toBe(true);
    expect((doc.annotations[0][0] as PenAnnotation).color).toBe('#111111');
  });
});

describe('XFDF Export Fixes & Coordinate Space', () => {
  it('converts screen coordinates to PDF user space (Y-up) including rotated pages', () => {
    const doc = makeDoc('doc-xfdf-coords', 'coords.pdf', 2);
    doc.pages = [
      makePage(0, 600, 800, 0),
      // 90-degree rotated page: viewport is 800x600 -> underlying unrotated PDF box is 600x800
      makePage(1, 800, 600, 90),
    ];
    doc.annotations = {
      0: [makePen('pen-p0', 0, 1000, '#ef4444')],
      1: [
        {
          ...makePen('pen-p1', 1, 1000, '#2563eb'),
          box: { x: 100, y: 50, width: 20, height: 10 },
          points: [
            { x: 100, y: 50, pressure: 0.5 },
            { x: 120, y: 60, pressure: 0.5 },
          ],
        },
      ],
    };

    const m1 = getXfdfPageMetrics(doc, 1);
    expect(m1.width).toBe(600);
    expect(m1.height).toBe(800);

    const xfdf = dataExporter.exportToXFDF(doc);
    // Page 0 (H=800): screen box (10,20,40,30) -> PDF rect (10, 750, 50, 780), points (10,780);(50,750)
    expect(xfdf).toContain('rect="10.00,750.00,50.00,780.00"');
    expect(xfdf).toContain('<inklist>');
    expect(xfdf).toContain('<gesture>10.00,780.00;50.00,750.00</gesture>');
    // Page 1 (rot=90): screen (x,y) -> PDF (y,x): (100,50)->(50,100), (120,60)->(60,120)
    expect(xfdf).toContain('rect="50.00,100.00,60.00,120.00"');
    expect(xfdf).toContain('<gesture>50.00,100.00;60.00,120.00</gesture>');
  });

  it('exports handwritten-only sticky notes as XFDF <ink> without emitting empty <text> tags', () => {
    const doc = makeDoc('doc-handwritten-note', 'note.pdf', 1);
    doc.pages = [makePage(0, 612, 792, 0)];
    const handwrittenNote: StickyNoteAnnotation = {
      id: 'note-handwritten',
      pageIndex: 0,
      layerId: 'layer-default',
      type: 'sticky-note',
      box: { x: 100, y: 100, width: 200, height: 150 },
      color: '#fef08a',
      text: '',
      textColor: '#3b2f1e',
      fontSize: 16,
      fontFamily: 'sans-serif',
      textAlign: 'left',
      author: 'Reviewer',
      collapsed: false,
      opacity: 1,
      createdAt: 1000,
      updatedAt: 1000,
      strokes: [
        {
          id: 's1',
          tool: 'pen',
          color: '#1e3a8a',
          strokeWidth: 2.5,
          points: [
            { x: 120, y: 140, pressure: 0.5 },
            { x: 180, y: 160, pressure: 0.7 },
          ],
        },
        {
          id: 's2',
          tool: 'highlighter',
          color: 'rgba(250, 204, 21, 0.38)',
          strokeWidth: 10,
          points: [
            { x: 125, y: 180, pressure: 0.5 },
            { x: 190, y: 180, pressure: 0.5 },
          ],
        },
      ],
    };
    doc.annotations = { 0: [handwrittenNote] };

    const xfdf = dataExporter.exportToXFDF(doc);
    // Must NOT emit an empty <text> tag for handwritten-only note
    expect(xfdf).not.toContain('<text ');
    expect(xfdf).toContain('subject="Sticky Note Ink"');
    expect(xfdf).toContain('color="#1e3a8a"');
    expect(xfdf).toContain('<gesture>120.00,652.00;180.00,632.00</gesture>');
    expect(xfdf).toContain('subject="Sticky Note Highlight"');
    expect(xfdf).toContain('color="#facc15"');
    expect(xfdf).toContain('opacity="0.38"');
  });

  it('exports quadPoints highlights, freehand highlights, and highlight-mode shapes accurately', () => {
    const doc = makeDoc('doc-highlights', 'hl.pdf', 1);
    doc.pages = [makePage(0, 600, 800, 0)];

    const quadHl: HighlighterAnnotation = {
      id: 'hl-quad',
      pageIndex: 0,
      layerId: 'layer-default',
      type: 'highlighter',
      box: { x: 50, y: 100, width: 200, height: 20 },
      points: [],
      quadPoints: [
        [
          { x: 0, y: 0 },
          { x: 1, y: 0 },
          { x: 1, y: 1 },
          { x: 0, y: 1 },
        ],
      ],
      color: 'rgba(250, 204, 21, 0.38)',
      strokeWidth: 14,
      blendMode: 'multiply',
      opacity: 0.38,
      createdAt: 1000,
      updatedAt: 1000,
    };

    const freehandHl: HighlighterAnnotation = {
      id: 'hl-stroke',
      pageIndex: 0,
      layerId: 'layer-default',
      type: 'highlighter',
      box: { x: 50, y: 200, width: 100, height: 10 },
      points: [
        { x: 50, y: 205, pressure: 0.5 },
        { x: 150, y: 205, pressure: 0.5 },
      ],
      color: '#fde047',
      strokeWidth: 16,
      blendMode: 'multiply',
      opacity: 0.35,
      createdAt: 1000,
      updatedAt: 1000,
    };

    const highlightRect: ShapeAnnotation = {
      id: 'shape-hl',
      pageIndex: 0,
      layerId: 'layer-default',
      type: 'rectangle',
      box: { x: 60, y: 300, width: 100, height: 40 },
      strokeColor: '#ef4444',
      fillColor: '#fef08a',
      fillOpacity: 0.4,
      strokeWidth: 3,
      outline: false,
      highlightMode: true,
      strokeStyle: 'solid',
      opacity: 1,
      createdAt: 1000,
      updatedAt: 1000,
    };

    doc.annotations = { 0: [quadHl, freehandHl, highlightRect] };

    const xfdf = dataExporter.exportToXFDF(doc);
    // QuadPoints highlight -> <highlight> with PDF Y-up Z-order coords [TL, TR, BL, BR]
    // Screen y=100..120 on H=800 -> PDF y=700 (top), 680 (bottom)
    expect(xfdf).toContain(
      '<highlight page="0" rect="50.00,680.00,250.00,700.00" coords="50.00,700.00,250.00,700.00,50.00,680.00,250.00,680.00" color="#facc15" opacity="0.38" />'
    );
    // Freehand highlight -> <ink subject="Highlight">
    expect(xfdf).toContain('subject="Highlight"');
    expect(xfdf).toContain('<gesture>50.00,595.00;150.00,595.00</gesture>');
    // Borderless highlight-mode rectangle -> width="0" and interior-color="#fef08a"
    expect(xfdf).toContain(
      '<square page="0" rect="60.00,460.00,160.00,500.00" color="#fef08a" width="0" interior-color="#fef08a" subject="Highlight" opacity="0.40" />'
    );
  });

  it('exports internal page link destinations (<GoTo><Dest><XYZ / Fit>) and vector signatures', () => {
    const doc = makeDoc('doc-links', 'links.pdf', 3);
    doc.pages = [makePage(0, 612, 792), makePage(1, 612, 792), makePage(2, 612, 800)];

    const internalLink: LinkAnnotation = {
      id: 'link-internal',
      pageIndex: 0,
      layerId: 'layer-default',
      type: 'link',
      box: { x: 40, y: 50, width: 120, height: 24 },
      targetType: 'page',
      targetPageIndex: 2,
      targetOffsetYRatio: 0.25,
      label: 'Jump to Section 3',
      style: 'button',
      color: '#2563eb',
      fontSize: 12,
      opacity: 1,
      createdAt: 1000,
      updatedAt: 1000,
    };

    const urlLink: LinkAnnotation = {
      id: 'link-url',
      pageIndex: 0,
      layerId: 'layer-default',
      type: 'link',
      box: { x: 40, y: 90, width: 120, height: 24 },
      targetType: 'url',
      url: 'https://example.com/?a=1&b=2',
      label: 'Docs',
      style: 'button',
      color: '#2563eb',
      fontSize: 12,
      opacity: 1,
      createdAt: 1000,
      updatedAt: 1000,
    };

    const sig: SignatureAnnotation = {
      id: 'sig-1',
      pageIndex: 0,
      layerId: 'layer-default',
      type: 'signature',
      box: { x: 200, y: 600, width: 100, height: 40 },
      points: [[{ x: 200, y: 620, pressure: 0.5 }, { x: 280, y: 610, pressure: 0.5 }]],
      color: '#111827',
      opacity: 1,
      createdAt: 1000,
      updatedAt: 1000,
    };

    doc.annotations = { 0: [internalLink, urlLink, sig] };

    const xfdf = dataExporter.exportToXFDF(doc);
    // Target page 2 height=800, yRatio=0.25 -> Top = 800 * (1 - 0.25) = 600.00
    expect(xfdf).toContain('<contents>Jump to Section 3</contents>');
    expect(xfdf).toContain(
      '<OnActivation><Action><GoTo><Dest><XYZ Page="2" Left="0" Top="600.00" Zoom="0" /></Dest></GoTo></Action></OnActivation>'
    );
    expect(xfdf).toContain('<URI Name="https://example.com/?a=1&amp;b=2" />');
    expect(xfdf).toContain('subject="Signature"');

    // Without target page size metadata, falls back to standard <Fit Page="2" />
    doc.pages = [];
    const xfdfNoPages = dataExporter.exportToXFDF(doc);
    expect(xfdfNoPages).toContain(
      '<OnActivation><Action><GoTo><Dest><Fit Page="2" /></Dest></GoTo></Action></OnActivation>'
    );
  });
});

describe('SaveAsDialogComponent Format Descriptions & XFDF Limitations', () => {
  it('communicates XFDF limitations and lossless JSON backup details accurately', () => {
    const elements: Record<string, any> = {};
    const makeEl = (id: string, extra: Record<string, any> = {}) => {
      const el: any = {
        id,
        textContent: '',
        innerHTML: '',
        style: {},
        hidden: false,
        checked: false,
        value: '',
        classList: {
          _set: new Set<string>(),
          toggle(cls: string, force?: boolean) {
            if (force === undefined) {
              if (this._set.has(cls)) this._set.delete(cls);
              else this._set.add(cls);
            } else if (force) this._set.add(cls);
            else this._set.delete(cls);
          },
          add(cls: string) { this._set.add(cls); },
          remove(cls: string) { this._set.delete(cls); },
          contains(cls: string) { return this._set.has(cls); },
        },
        attrs: {} as Record<string, string>,
        getAttribute(name: string) { return this.attrs[name] ?? null; },
        setAttribute(name: string, val: string) { this.attrs[name] = val; },
        addEventListener(ev: string, fn: any) {
          this._listeners = this._listeners || {};
          (this._listeners[ev] ||= []).push(fn);
        },
        click() {
          for (const fn of this._listeners?.click || []) fn({});
        },
        ...extra,
      };
      elements[id] = el;
      return el;
    };

    const fmtButtons = (['pdf', 'png', 'jpeg', 'xfdf', 'json'] as const).map((fmt) =>
      makeEl(`fmt-${fmt}`, { attrs: { 'data-saveas-format': fmt } })
    );
    const liveSummary = makeEl('#saveas-live-summary');
    const hint = makeEl('#saveas-format-hint');
    makeEl('#saveas-ext-suffix');
    makeEl('#saveas-submit-label');

    const container: any = {
      innerHTML: '',
      querySelector: (sel: string) => elements[sel] ?? null,
      querySelectorAll: (sel: string) => (sel === '[data-saveas-format]' ? fmtButtons : []),
    };

    const prevWindow = (globalThis as any).window;
    const prevRaf = (globalThis as any).requestAnimationFrame;
    (globalThis as any).window = {
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      setTimeout: globalThis.setTimeout,
    };
    (globalThis as any).requestAnimationFrame = () => 0;

    try {
      const dialog = new SaveAsDialogComponent(container, {
        defaultFilename: 'notes.pdf',
        pageCount: 2,
        supportsPicker: false,
        onSubmit: vi.fn(),
      });
      dialog.render();

      // Switch to XFDF and verify honest limitations are shown
      fmtButtons.find((b) => b.getAttribute('data-saveas-format') === 'xfdf')!.click();
      expect(liveSummary.textContent).toContain('not a full backup');
      expect(hint.textContent).toContain('Not a full backup');
      expect(hint.textContent).toContain('sticky-note ink exports as separate strokes');
      expect(hint.textContent).toContain('layers, and bookmarks are omitted');
      expect(hint.textContent).toContain('JSON');

      // Switch to JSON and verify full backup + safe merge + Undo copy
      fmtButtons.find((b) => b.getAttribute('data-saveas-format') === 'json')!.click();
      expect(liveSummary.textContent).toContain('layers');
      expect(liveSummary.textContent).toContain('bookmarks');
      expect(hint.textContent).toContain('merges safely');
      expect(hint.textContent).toContain('Undo');

      dialog.destroy();
    } finally {
      (globalThis as any).window = prevWindow;
      (globalThis as any).requestAnimationFrame = prevRaf;
    }
  });
});
