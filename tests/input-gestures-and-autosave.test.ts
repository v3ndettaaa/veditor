/**
 * Integration tests for:
 * 1. Real background disk auto-save (Electron nativeFilePath + File System Access handle)
 * 2. Mid-save concurrent edit detection & dirty state preservation
 * 3. Linux/Electron shape corner magnifier loupe availability regression check
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { PDFDocument } from 'pdf-lib';
import { store } from '../src/core/store';
import {
  setAutoSaveDiskWriter,
  triggerAutoSave,
  flushAutoSave,
  cancelPendingAutoSave,
  hasPendingAutoSave,
  reschedulePendingAutoSave
} from '../src/io/storage';
import {
  autoSaveDocumentToDisk,
  isDocumentDirty,
  rememberFileHandle,
  forgetFileHandle
} from '../src/io/save';
import type { DocumentSession, PenAnnotation } from '../src/core/types';

async function makeBlankPdfBytes(width = 612, height = 792): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  doc.addPage([width, height]);
  return await doc.save();
}

function makeDocSession(id: string, fileData: Uint8Array, extras: Partial<DocumentSession> = {}): DocumentSession {
  return {
    id,
    name: `${id}.pdf`,
    pageCount: 1,
    pages: [{
      pageIndex: 0,
      pageNumber: 1,
      width: 612,
      height: 792,
      originalWidth: 612,
      originalHeight: 792,
      rotation: 0
    }],
    bookmarks: [],
    annotations: {},
    layers: {},
    activePageIndex: 0,
    fileData,
    createdAt: 1000,
    lastModifiedAt: 2000,
    lastSavedAt: 1000,
    ...extras
  };
}

function makePenAnn(id: string): PenAnnotation {
  return {
    id,
    type: 'pen',
    pageIndex: 0,
    layerId: 'layer-default',
    box: { x: 40, y: 40, width: 120, height: 60 },
    points: [
      { x: 40, y: 40, pressure: 0.5 },
      { x: 160, y: 100, pressure: 0.6 }
    ],
    color: '#2563eb',
    strokeWidth: 3,
    opacity: 1,
    createdAt: 2000,
    updatedAt: 2000
  };
}

describe('Real Auto-Save to Disk (Desktop & File System Access)', () => {
  const hadWindow = typeof (globalThis as any).window !== 'undefined';
  const originalBridge = (globalThis as any).window?.__VEDITOR_ELECTRON__;

  beforeEach(() => {
    cancelPendingAutoSave();
    setAutoSaveDiskWriter(null);
  });

  afterEach(() => {
    cancelPendingAutoSave();
    setAutoSaveDiskWriter(null);
    if (hadWindow) {
      if (originalBridge === undefined) {
        delete (globalThis as any).window.__VEDITOR_ELECTRON__;
      } else {
        (globalThis as any).window.__VEDITOR_ELECTRON__ = originalBridge;
      }
    } else {
      delete (globalThis as any).window;
    }
  });

  it('writes valid updated PDF bytes silently to Electron nativeFilePath and clears dirty state', async () => {
    const baseBytes = await makeBlankPdfBytes();
    const writtenFiles: Array<{ filePath: string; bytes: Uint8Array }> = [];

    (globalThis as any).window = (globalThis as any).window || {};
    (globalThis as any).window.__VEDITOR_ELECTRON__ = {
      isElectron: true,
      platform: 'linux',
      readFile: async () => baseBytes,
      writeFile: vi.fn(async (filePath: string, bytes: Uint8Array) => {
        writtenFiles.push({ filePath, bytes: new Uint8Array(bytes) });
        return true;
      })
    };

    const doc = makeDocSession('doc-desktop-autosave', baseBytes, {
      nativeFilePath: '/home/user/notes/lecture.pdf',
      annotations: { 0: [makePenAnn('pen-desktop-1')] }
    });
    store.setActiveDocument(doc);
    expect(isDocumentDirty(doc.id)).toBe(true);

    setAutoSaveDiskWriter((d) => autoSaveDocumentToDisk(d));
    triggerAutoSave(doc.id);
    expect(hasPendingAutoSave(doc.id)).toBe(true);

    await flushAutoSave(doc.id);

    expect(writtenFiles.length).toBe(1);
    expect(writtenFiles[0].filePath).toBe('/home/user/notes/lecture.pdf');
    expect(writtenFiles[0].bytes.byteLength).toBeGreaterThan(baseBytes.byteLength);

    // Exported bytes must parse as a valid PDF
    const reloaded = await PDFDocument.load(writtenFiles[0].bytes);
    expect(reloaded.getPageCount()).toBe(1);

    // Dirty indicator is cleared because no edits occurred during save
    expect(isDocumentDirty(doc.id)).toBe(false);
    expect(doc.lastSavedAt).toBe(doc.lastModifiedAt);

    store.closeDocumentTab(doc.id);
  });

  it('writes silently to a granted FileSystemFileHandle, and NEVER prompts if permission is not granted', async () => {
    const baseBytes = await makeBlankPdfBytes();
    const writtenChunks: Uint8Array[] = [];
    const requestPermissionSpy = vi.fn(async () => 'granted');

    const grantedHandle = {
      name: 'granted.pdf',
      getFile: async () => new Blob([baseBytes as Uint8Array<ArrayBuffer>]),
      queryPermission: vi.fn(async () => 'granted'),
      requestPermission: requestPermissionSpy,
      createWritable: vi.fn(async () => ({
        write: vi.fn(async (data: Uint8Array) => { writtenChunks.push(new Uint8Array(data)); }),
        close: vi.fn(async () => {})
      }))
    };

    const docGranted = makeDocSession('doc-fsa-granted', baseBytes, {
      annotations: { 0: [makePenAnn('pen-fsa-1')] }
    });
    store.setActiveDocument(docGranted);
    rememberFileHandle(docGranted.id, grantedHandle);

    const saved = await autoSaveDocumentToDisk(docGranted);
    expect(saved).toBe(true);
    expect(writtenChunks.length).toBe(1);
    expect(requestPermissionSpy).not.toHaveBeenCalled();
    expect(isDocumentDirty(docGranted.id)).toBe(false);
    forgetFileHandle(docGranted.id);
    store.closeDocumentTab(docGranted.id);

    // Un-granted ('prompt') handle must NEVER call requestPermission during background auto-save
    const promptRequestSpy = vi.fn(async () => 'granted');
    const promptHandle = {
      name: 'prompt.pdf',
      queryPermission: vi.fn(async () => 'prompt'),
      requestPermission: promptRequestSpy,
      createWritable: vi.fn()
    };

    const docPrompt = makeDocSession('doc-fsa-prompt', baseBytes, {
      annotations: { 0: [makePenAnn('pen-fsa-2')] }
    });
    store.setActiveDocument(docPrompt);
    rememberFileHandle(docPrompt.id, promptHandle);

    const skipped = await autoSaveDocumentToDisk(docPrompt);
    expect(skipped).toBe(false);
    expect(promptRequestSpy).not.toHaveBeenCalled();
    expect(isDocumentDirty(docPrompt.id)).toBe(true);
    forgetFileHandle(docPrompt.id);
    store.closeDocumentTab(docPrompt.id);
  });

  it('keeps document dirty and preserves follow-up edits made while a disk auto-save is in-flight', async () => {
    const baseBytes = await makeBlankPdfBytes();
    let resolveWrite!: () => void;
    const writeStarted = new Promise<void>((r) => { resolveWrite = r; });
    let finishWrite!: (res: boolean) => void;
    const writeDeferred = new Promise<boolean>((r) => { finishWrite = r; });

    (globalThis as any).window = (globalThis as any).window || {};
    (globalThis as any).window.__VEDITOR_ELECTRON__ = {
      isElectron: true,
      platform: 'linux',
      readFile: async () => baseBytes,
      writeFile: vi.fn(async () => {
        resolveWrite();
        return await writeDeferred;
      })
    };

    const doc = makeDocSession('doc-concurrent-autosave', baseBytes, {
      nativeFilePath: '/home/user/concurrent.pdf',
      annotations: { 0: [makePenAnn('pen-c1')] },
      lastModifiedAt: 5000,
      lastSavedAt: 1000
    });
    store.setActiveDocument(doc);

    const savePromise = autoSaveDocumentToDisk(doc);
    await writeStarted;

    // User draws another stroke while disk write is still in flight
    doc.lastModifiedAt = 9000;
    finishWrite(true);
    const result = await savePromise;

    expect(result).toBe(true);
    expect(doc.lastSavedAt).toBe(5000);
    // Document MUST still be dirty because 9000 > 5000
    expect(isDocumentDirty(doc.id)).toBe(true);

    store.closeDocumentTab(doc.id);
  });

  it('reschedules pending auto-save timer cleanly when interval setting changes', () => {
    vi.useFakeTimers();
    try {
      const doc = makeDocSession('doc-reschedule', new Uint8Array());
      store.setActiveDocument(doc);
      triggerAutoSave(doc.id);
      expect(hasPendingAutoSave(doc.id)).toBe(true);

      store.updateAppSettings({ autoSaveIntervalMs: 15000 });
      reschedulePendingAutoSave();
      expect(hasPendingAutoSave(doc.id)).toBe(true);

      store.closeDocumentTab(doc.id);
    } finally {
      cancelPendingAutoSave();
      vi.useRealTimers();
    }
  });
});

describe('Linux/Electron Shape Corner Magnifier Loupe', () => {
  it('does not disable renderHandleLoupe under Electron/Linux during corner & vertex drags', () => {
    const pointerHandlerSrc = readFileSync(
      resolve(__dirname, '../src/input/pointer-handler.ts'),
      'utf8'
    );

    // Ensure renderHandleLoupe is NOT gated off by !isElectron() when starting or moving corner handles
    expect(pointerHandlerSrc).not.toMatch(/!isElectron\(\)[\s\S]{0,120}renderHandleLoupe/);
    expect(pointerHandlerSrc).toContain('this.renderHandleLoupe(c, scratchCanvas, pageIndex, targetPt, rs)');
  });
});
