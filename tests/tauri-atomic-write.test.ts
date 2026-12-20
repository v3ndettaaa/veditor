import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const invokeMock = vi.fn();
const pluginWriteFileMock = vi.fn();
const dialogSaveMock = vi.fn();

vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...args: unknown[]) => invokeMock(...args)
}));

vi.mock('@tauri-apps/plugin-dialog', () => ({
  save: (...args: unknown[]) => dialogSaveMock(...args),
  open: vi.fn()
}));

vi.mock('@tauri-apps/plugin-fs', () => ({
  writeFile: (...args: unknown[]) => pluginWriteFileMock(...args),
  readFile: vi.fn(),
  readDir: vi.fn(),
  rename: vi.fn(),
  remove: vi.fn()
}));

import {
  DestinationCaptureError,
  nativeCaptureDestinationState,
  nativePathsReferToSameFile,
  nativeWriteFile,
  nativeWriteFileWithRevision
} from '../src/io/native-fs';
import { store } from '../src/core/store';
import { revealDocument, saveActiveDocument } from '../src/io/save';
import { pageActions } from '../src/core/page-actions';
import { pdfExporter } from '../src/io/export-pdf';
import * as storage from '../src/io/storage';
import * as toast from '../src/ui/components/toast';
import type { DocumentSession } from '../src/core/types';

function makePdf(size: number, fill = 0x20): Uint8Array {
  const bytes = new Uint8Array(size);
  bytes.fill(fill);
  bytes.set([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37]);
  return bytes;
}

describe('Tauri atomic PDF writing bridge', () => {
  const g = globalThis as unknown as {
    window?: Record<string, unknown>;
    document?: Record<string, unknown>;
  };
  let prevWindow: Record<string, unknown> | undefined;
  let prevDocument: Record<string, unknown> | undefined;

  beforeEach(() => {
    prevWindow = g.window;
    prevDocument = g.document;
    g.window = { __TAURI_INTERNALS__: {} };
    g.document = { getElementById: () => null };
    invokeMock.mockReset();
    pluginWriteFileMock.mockReset();
  });

  afterEach(() => {
    if (prevWindow === undefined) delete g.window;
    else g.window = prevWindow;
    if (prevDocument === undefined) delete g.document;
    else g.document = prevDocument;
    vi.restoreAllMocks();
  });

  it('streams chunks <= 2 MiB with x-veditor-write-id and Persian paths without touching plugin-fs writeFile', async () => {
    const persianPath = 'C:\\Users\\کتاب‌ها\\جزوه فارسی ۱.pdf';
    const payload = makePdf(5 * 1024 * 1024 + 123, 0x41); // 3 chunks
    const progress: number[] = [];

    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'native_write_pdf_begin') return { ok: true, writeId: 'w-test-1' };
      if (cmd === 'native_write_pdf_chunk') return true;
      if (cmd === 'native_write_pdf_commit') {
        return { ok: true, revision: 'a'.repeat(64) };
      }
      throw new Error(`Unexpected command: ${cmd}`);
    });

    const res = await nativeWriteFileWithRevision(
      persianPath,
      payload,
      'b'.repeat(64),
      (f) => progress.push(f)
    );

    expect(res).toEqual({ ok: true, revision: 'a'.repeat(64) });
    expect(pluginWriteFileMock).not.toHaveBeenCalled();

    const calls = invokeMock.mock.calls;
    expect(calls.map((c) => c[0])).toEqual([
      'native_write_pdf_begin',
      'native_write_pdf_chunk',
      'native_write_pdf_chunk',
      'native_write_pdf_chunk',
      'native_write_pdf_commit'
    ]);
    expect(calls[0][1]).toEqual({
      path: persianPath,
      expectedRevision: 'b'.repeat(64),
      expectedSize: payload.byteLength,
      disallowSameFileAs: null,
      destinationState: null
    });

    const chunkCalls = calls.slice(1, 4);
    let receivedLen = 0;
    for (const [, chunk, opts] of chunkCalls) {
      expect(chunk).toBeInstanceOf(Uint8Array);
      expect((chunk as Uint8Array).byteLength).toBeLessThanOrEqual(2 * 1024 * 1024);
      expect(opts).toEqual({ headers: { 'x-veditor-write-id': 'w-test-1' } });
      receivedLen += (chunk as Uint8Array).byteLength;
    }
    expect(receivedLen).toBe(payload.byteLength);
    expect(progress.at(-1)).toBe(1);
  });

  it('routes nativeWriteFile through atomic streaming and never falls back to plugin-fs writeFile or native_write_pdf_fast', async () => {
    const payload = makePdf(1024, 0x33);
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'native_write_pdf_begin') return { ok: true, writeId: 'w-2' };
      if (cmd === 'native_write_pdf_chunk') return true;
      if (cmd === 'native_write_pdf_commit') return { ok: true, revision: 'c'.repeat(64) };
      throw new Error(`Unexpected command: ${cmd}`);
    });

    expect(await nativeWriteFile('/tmp/out.pdf', payload)).toBe(true);
    expect(pluginWriteFileMock).not.toHaveBeenCalled();
    expect(invokeMock.mock.calls.some((c) => c[0] === 'native_write_pdf_fast')).toBe(false);
  });

  it('aborts staged write on chunk failure and never falls back to unsafe direct write', async () => {
    const payload = makePdf(3 * 1024 * 1024, 0x55);
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'native_write_pdf_begin') return { ok: true, writeId: 'w-abort-1' };
      if (cmd === 'native_write_pdf_chunk') return false;
      if (cmd === 'native_write_pdf_abort') return true;
      throw new Error(`Unexpected command: ${cmd}`);
    });

    const ok = await nativeWriteFile('/tmp/fail.pdf', payload);
    expect(ok).toBe(false);
    expect(invokeMock.mock.calls.map((c) => c[0])).toEqual([
      'native_write_pdf_begin',
      'native_write_pdf_chunk',
      'native_write_pdf_abort'
    ]);
    expect(pluginWriteFileMock).not.toHaveBeenCalled();
  });

  it('surfaces conflict and never falls back when commit fails with disk error or conflict', async () => {
    const payload = makePdf(64, 0x44);
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'native_write_pdf_begin') return { ok: true, writeId: 'w-conflict' };
      if (cmd === 'native_write_pdf_chunk') return true;
      if (cmd === 'native_write_pdf_commit') {
        return { ok: false, conflict: true, error: 'PDF changed since opening' };
      }
      throw new Error(`Unexpected command: ${cmd}`);
    });

    const res = await nativeWriteFileWithRevision('/tmp/c.pdf', payload, 'd'.repeat(64));
    expect(res).toEqual({ ok: false, conflict: true, error: 'PDF changed since opening' });
    expect(pluginWriteFileMock).not.toHaveBeenCalled();
  });

  it('stops saveActiveDocument safely on Tauri conflict without overwriting disk', async () => {
    const doc: DocumentSession = {
      id: 'tauri-conflict-doc',
      name: 'conflict.pdf',
      nativeFilePath: '/tmp/conflict.pdf',
      diskRevision: 'e'.repeat(64),
      fileData: makePdf(128, 0x11),
      pageCount: 1,
      pages: [{ pageIndex: 0, pageNumber: 1, width: 612, height: 792, originalWidth: 612, originalHeight: 792, rotation: 0 }],
      bookmarks: [],
      annotations: {},
      annotationsInitialized: true,
      layers: {},
      activePageIndex: 0,
      createdAt: 1000,
      lastSavedAt: 1000,
      lastModifiedAt: 2000
    };
    store.setActiveDocument(doc);
    vi.spyOn(pdfExporter, 'exportPDF').mockResolvedValue(makePdf(128, 0x22));
    vi.spyOn(storage, 'saveDocumentSession').mockResolvedValue(undefined);
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'native_write_pdf_begin') return { ok: true, writeId: 'w-save-conflict' };
      if (cmd === 'native_write_pdf_chunk') return true;
      if (cmd === 'native_write_pdf_commit') {
        return { ok: false, conflict: true, error: 'PDF changed since opening' };
      }
      throw new Error(`Unexpected command: ${cmd}`);
    });

    const saved = await saveActiveDocument();
    expect(saved).toBe(false);
    expect(doc.lastSavedAt).toBe(1000);
    expect(pluginWriteFileMock).not.toHaveBeenCalled();
    expect(invokeMock.mock.calls.map((c) => c[0])).toEqual([
      'native_write_pdf_begin',
      'native_write_pdf_chunk',
      'native_write_pdf_commit'
    ]);
  });

  it('never reports success when begin, chunk, or commit rejects across read-only, locked, or disk-full errors', async () => {
    const payload = makePdf(2 * 1024 * 1024 + 16, 0x66);

    // begin failure (e.g., read-only or locked file)
    invokeMock.mockImplementationOnce(async () => ({
      ok: false,
      error: 'Target PDF is read-only and cannot be overwritten'
    }));
    const beginFail = await nativeWriteFileWithRevision('/tmp/ro.pdf', payload, 'f'.repeat(64));
    expect(beginFail.ok).toBe(false);
    expect(beginFail.conflict).toBe(false);
    expect(beginFail.error).toContain('read-only');

    // chunk IPC rejection (e.g., ENOSPC / disk full) aborts staged session
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'native_write_pdf_begin') return { ok: true, writeId: 'w-enospc' };
      if (cmd === 'native_write_pdf_chunk') throw new Error('no space left on device');
      if (cmd === 'native_write_pdf_abort') return true;
      throw new Error(`Unexpected command: ${cmd}`);
    });
    const chunkFail = await nativeWriteFileWithRevision('/tmp/full.pdf', payload, 'f'.repeat(64));
    expect(chunkFail.ok).toBe(false);
    expect(chunkFail.error).toContain('no space left on device');
    expect(invokeMock.mock.calls.some((c) => c[0] === 'native_write_pdf_abort')).toBe(true);

    // commit IPC rejection never turns into ok: true
    invokeMock.mockReset();
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'native_write_pdf_begin') return { ok: true, writeId: 'w-commit-throw' };
      if (cmd === 'native_write_pdf_chunk') return true;
      if (cmd === 'native_write_pdf_commit') throw new Error('sharing violation');
      if (cmd === 'native_write_pdf_abort') return true;
      throw new Error(`Unexpected command: ${cmd}`);
    });
    expect(await nativeWriteFile('/tmp/locked.pdf', payload)).toBe(false);
    expect(pluginWriteFileMock).not.toHaveBeenCalled();
  });

  it('rejects empty 0-byte writes before invoking Tauri IPC and forwards disallowSameFileAs', async () => {
    const emptyRes = await nativeWriteFileWithRevision('/tmp/empty.pdf', new Uint8Array(0));
    expect(emptyRes.ok).toBe(false);
    expect(invokeMock).not.toHaveBeenCalled();

    const payload = makePdf(1024, 0x77);
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'native_write_pdf_begin') return { ok: true, writeId: 'w-saveas' };
      if (cmd === 'native_write_pdf_chunk') return true;
      if (cmd === 'native_write_pdf_commit') return { ok: true, revision: '9'.repeat(64) };
      throw new Error(`Unexpected command: ${cmd}`);
    });
    const res = await nativeWriteFileWithRevision(
      '/tmp/alias.pdf',
      payload,
      undefined,
      undefined,
      { disallowSameFileAs: '/tmp/original.pdf' }
    );
    expect(res.ok).toBe(true);
    expect(invokeMock.mock.calls[0][1]).toEqual({
      path: '/tmp/alias.pdf',
      expectedRevision: null,
      expectedSize: payload.byteLength,
      disallowSameFileAs: '/tmp/original.pdf',
      destinationState: null
    });
  });

  it('captures and forwards destinationState on Tauri Save As writes', async () => {
    const destState = { existed: false };
    const payload = makePdf(512, 0x33);
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'native_capture_destination_state') return destState;
      if (cmd === 'native_write_pdf_begin') return { ok: true, writeId: 'w-state' };
      if (cmd === 'native_write_pdf_chunk') return true;
      if (cmd === 'native_write_pdf_commit') return { ok: true, revision: 'a'.repeat(64) };
      throw new Error(`Unexpected command: ${cmd}`);
    });

    const captured = await nativeCaptureDestinationState('/tmp/new-copy.pdf');
    expect(captured).toEqual(destState);
    const res = await nativeWriteFileWithRevision(
      '/tmp/new-copy.pdf',
      payload,
      undefined,
      undefined,
      { disallowSameFileAs: '/tmp/orig.pdf', destinationState: captured }
    );
    expect(res.ok).toBe(true);
    expect(invokeMock.mock.calls[1][1]).toEqual({
      path: '/tmp/new-copy.pdf',
      expectedRevision: null,
      expectedSize: payload.byteLength,
      disallowSameFileAs: '/tmp/orig.pdf',
      destinationState: destState
    });
  });

  it('surfaces persistent recovery dialog from revealDocument and extractPagesToFile on Windows 1177 failure', async () => {
    const recoveryPath = 'C:\\Users\\test\\.veditor-rpl-reveal.tmp';
    const prevWindowObj = g.window;
    const prevRaf = (globalThis as any).requestAnimationFrame;
    const prevHtmlInput = (globalThis as any).HTMLInputElement;

    const mountFakeRecoveryDom = () => {
      let overlay: any = null;
      const confirmClicks: Array<() => void> = [];
      const confirmBtn = {
        tagName: 'BUTTON',
        addEventListener: (ev: string, fn: () => void) => {
          if (ev === 'click') confirmClicks.push(fn);
        },
        focus: vi.fn(),
        click: () => confirmClicks.forEach((fn) => fn())
      };
      const noopBtn = { tagName: 'BUTTON', addEventListener: vi.fn(), focus: vi.fn() };
      g.window = {
        __TAURI_INTERNALS__: {},
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        setTimeout: (fn: () => void) => { fn(); return 1; },
        clearTimeout: vi.fn()
      };
      (globalThis as any).requestAnimationFrame = (fn: () => void) => fn();
      (globalThis as any).HTMLInputElement = class {};
      g.document = {
        activeElement: null,
        body: {
          appendChild: (node: any) => { overlay = node; node.isConnected = true; }
        },
        getElementById: () => null,
        createElement: () => {
          const node: any = {
            className: '',
            innerHTML: '',
            isConnected: false,
            classList: { add: () => {}, remove: () => {} },
            addEventListener: vi.fn(),
            querySelector: (sel: string) => {
              if (sel.includes('confirm')) return confirmBtn;
              if (sel.includes('show-file') || sel.includes('copy-path')) return noopBtn;
              return null;
            },
            querySelectorAll: () => [noopBtn, confirmBtn],
            contains: () => true,
            remove: () => { node.isConnected = false; }
          };
          return node;
        }
      };
      return { getOverlay: () => overlay, confirmBtn };
    };

    try {
      const doc: DocumentSession = {
        id: 'notebook-reveal-1177',
        name: 'notes.pdf',
        notebook: { paper: 'ruled', orientation: 'portrait', pageSize: 'a4' } as any,
        fileData: makePdf(128, 0x11),
        pageCount: 1,
        pages: [{ pageIndex: 0, pageNumber: 1, width: 612, height: 792, originalWidth: 612, originalHeight: 792, rotation: 0 }],
        bookmarks: [],
        annotations: {},
        annotationsInitialized: true,
        layers: {},
        activePageIndex: 0,
        createdAt: 1000,
        lastSavedAt: 1000,
        lastModifiedAt: 1000
      };
      store.setActiveDocument(doc);
      vi.spyOn(pdfExporter, 'exportPDF').mockResolvedValue(makePdf(128, 0x22));
      dialogSaveMock.mockResolvedValue('C:\\Users\\test\\export.pdf');
      invokeMock.mockImplementation(async (cmd: string) => {
        if (cmd === 'native_capture_destination_state') return { existed: true, revision: 'a'.repeat(64), size: '128' };
        if (cmd === 'native_paths_refer_to_same_file') return false;
        if (cmd === 'native_write_pdf_begin') return { ok: true, writeId: 'w-1177' };
        if (cmd === 'native_write_pdf_chunk') return true;
        if (cmd === 'native_write_pdf_commit') {
          return { ok: false, recoveryPath, error: 'ReplaceFileW failed (1177)' };
        }
        throw new Error(`Unexpected command: ${cmd}`);
      });

      // 1) revealDocument -> exportNotebookCopy -> writeDesktopCopy
      const env1 = mountFakeRecoveryDom();
      const revealPromise = revealDocument(doc.id);
      for (let i = 0; i < 15 && !env1.getOverlay(); i++) {
        await new Promise((r) => setTimeout(r, 5));
      }
      expect(env1.getOverlay()?.innerHTML).toContain(recoveryPath);
      expect(env1.getOverlay()?.innerHTML).toContain('is-recovery');
      env1.confirmBtn.click();
      await revealPromise;

      // 2) pageActions.extractPagesToFile
      const env2 = mountFakeRecoveryDom();
      const extractPromise = pageActions.extractPagesToFile([0]);
      for (let i = 0; i < 15 && !env2.getOverlay(); i++) {
        await new Promise((r) => setTimeout(r, 5));
      }
      expect(env2.getOverlay()?.innerHTML).toContain(recoveryPath);
      expect(env2.getOverlay()?.innerHTML).toContain('is-recovery');
      env2.confirmBtn.click();
      expect(await extractPromise).toBe(false);
    } finally {
      g.window = prevWindowObj;
      if (prevRaf === undefined) delete (globalThis as any).requestAnimationFrame;
      else (globalThis as any).requestAnimationFrame = prevRaf;
      if (prevHtmlInput === undefined) delete (globalThis as any).HTMLInputElement;
      else (globalThis as any).HTMLInputElement = prevHtmlInput;
    }
  });

  it('delegates same-file identity checks to native Tauri command for symlink/hardlink detection', async () => {
    invokeMock.mockResolvedValueOnce(true);
    const same = await nativePathsReferToSameFile('/tmp/alias-link.pdf', '/tmp/original.pdf');
    expect(same).toBe(true);
    expect(invokeMock).toHaveBeenCalledWith('native_paths_refer_to_same_file', {
      pathA: '/tmp/alias-link.pdf',
      pathB: '/tmp/original.pdf'
    });
  });

  it('opens a persistent recovery dialog (EN and FA) with Show File and Copy Path on Windows 1177 rollback failure', async () => {
    const recoveryPath = 'C:\\Users\\test\\.veditor-rpl-99.tmp';
    const prevLanguage = store.appSettings.language;
    const prevWindowObj = g.window;
    const prevNavigator = (globalThis as any).navigator;
    const prevRaf = (globalThis as any).requestAnimationFrame;
    const prevHtmlInput = (globalThis as any).HTMLInputElement;

    const createMockDialogEnv = () => {
      const listeners = new Map<string, Array<(e: any) => void>>();
      const overlayListeners = new Map<string, Array<(e: any) => void>>();
      const buttonListeners = new Map<string, Array<(e: any) => void>>();
      const bodyChildren: any[] = [];
      let overlay: any = null;
      let copiedText = '';

      const makeButton = (action: string) => {
        let html = '';
        return {
          tagName: 'BUTTON',
          get innerHTML() { return html; },
          set innerHTML(val: string) { html = val; },
          addEventListener: (ev: string, fn: (e: any) => void) => {
            const arr = buttonListeners.get(`${action}:${ev}`) ?? [];
            arr.push(fn);
            buttonListeners.set(`${action}:${ev}`, arr);
          },
          focus: vi.fn(),
          click: () => {
            for (const fn of buttonListeners.get(`${action}:click`) ?? []) fn({});
          }
        };
      };

      const buttons = {
        'show-file': makeButton('show-file'),
        'copy-path': makeButton('copy-path'),
        confirm: makeButton('confirm')
      };
      const pathInput = {
        tagName: 'INPUT',
        value: recoveryPath,
        select: vi.fn(),
        focus: vi.fn(),
        addEventListener: vi.fn()
      };

      g.window = {
        __TAURI_INTERNALS__: {},
        addEventListener: (ev: string, fn: (e: any) => void) => {
          const arr = listeners.get(ev) ?? [];
          arr.push(fn);
          listeners.set(ev, arr);
        },
        removeEventListener: (ev: string, fn: (e: any) => void) => {
          const arr = listeners.get(ev) ?? [];
          listeners.set(ev, arr.filter((f) => f !== fn));
        },
        setTimeout: (fn: () => void) => { fn(); return 1; },
        clearTimeout: () => {}
      };
      Object.defineProperty(globalThis, 'navigator', {
        configurable: true,
        value: {
          clipboard: {
            writeText: vi.fn(async (text: string) => { copiedText = text; })
          }
        }
      });
      (globalThis as any).requestAnimationFrame = (fn: () => void) => fn();
      (globalThis as any).HTMLInputElement = class {};

      g.document = {
        activeElement: null,
        body: {
          appendChild: (node: any) => {
            overlay = node;
            bodyChildren.push(node);
            node.isConnected = true;
          }
        },
        getElementById: () => null,
        createElement: () => {
          let html = '';
          const node: any = {
            className: '',
            isConnected: false,
            get innerHTML() { return html; },
            set innerHTML(val: string) { html = val; },
            classList: {
              add: (c: string) => { node.className = `${node.className} ${c}`.trim(); },
              remove: () => {}
            },
            addEventListener: (ev: string, fn: (e: any) => void) => {
              const arr = overlayListeners.get(ev) ?? [];
              arr.push(fn);
              overlayListeners.set(ev, arr);
            },
            querySelector: (sel: string) => {
              if (sel === '#app-dialog-recovery-path') return pathInput;
              const match = sel.match(/\[data-dialog-action="([^"]+)"\]/);
              if (match && match[1] in buttons) return (buttons as any)[match[1]];
              return null;
            },
            querySelectorAll: (sel: string) => {
              if (sel.includes('button')) return Object.values(buttons);
              return [];
            },
            contains: () => true,
            remove: () => {
              node.isConnected = false;
              const idx = bodyChildren.indexOf(node);
              if (idx >= 0) bodyChildren.splice(idx, 1);
            }
          };
          return node;
        }
      };

      return {
        getOverlay: () => overlay,
        getCopiedText: () => copiedText,
        buttons,
        pressEscape: () => {
          for (const fn of listeners.get('keydown') ?? []) {
            fn({ key: 'Escape', preventDefault: vi.fn(), stopPropagation: vi.fn() });
          }
        },
        clickBackdrop: () => {
          for (const fn of overlayListeners.get('pointerdown') ?? []) {
            fn({ target: overlay });
          }
        }
      };
    };

    try {
      for (const lang of ['en', 'fa'] as const) {
        store.appSettings.language = lang;
        const env = createMockDialogEnv();
        const doc: DocumentSession = {
          id: `tauri-recovery-doc-${lang}`,
          name: 'recovery.pdf',
          nativeFilePath: 'C:\\Users\\test\\recovery.pdf',
          diskRevision: '1'.repeat(64),
          fileData: makePdf(128, 0x11),
          pageCount: 1,
          pages: [{ pageIndex: 0, pageNumber: 1, width: 612, height: 792, originalWidth: 612, originalHeight: 792, rotation: 0 }],
          bookmarks: [],
          annotations: {},
          annotationsInitialized: true,
          layers: {},
          activePageIndex: 0,
          createdAt: 1000,
          lastSavedAt: 1000,
          lastModifiedAt: 2000
        };
        store.setActiveDocument(doc);
        vi.spyOn(pdfExporter, 'exportPDF').mockResolvedValue(makePdf(128, 0x22));
        vi.spyOn(storage, 'saveDocumentSession').mockResolvedValue(undefined);
        invokeMock.mockReset();
        invokeMock.mockImplementation(async (cmd: string) => {
          if (cmd === 'native_write_pdf_begin') return { ok: true, writeId: `w-rpl-${lang}` };
          if (cmd === 'native_write_pdf_chunk') return true;
          if (cmd === 'native_write_pdf_commit') {
            return {
              ok: false,
              recoveryPath,
              error: `ReplaceFileW failed (1177); original preserved at ${recoveryPath}`
            };
          }
          if (cmd === 'native_reveal_path') return true;
          throw new Error(`Unexpected command: ${cmd}`);
        });

        let settled = false;
        const savePromise = saveActiveDocument().then((val) => {
          settled = true;
          return val;
        });

        for (let i = 0; i < 10 && !env.getOverlay(); i++) {
          await new Promise((r) => setTimeout(r, 5));
        }

        const overlay = env.getOverlay();
        expect(overlay).toBeTruthy();
        expect(overlay.innerHTML).toContain('role="alertdialog"');
        expect(overlay.innerHTML).toContain('is-recovery');
        expect(overlay.innerHTML).toContain(recoveryPath);
        expect(overlay.innerHTML).not.toContain('app-dialog-close');
        if (lang === 'fa') {
          expect(overlay.innerHTML).toContain('نیاز به بازیابی فایل اصلی');
          expect(overlay.innerHTML).toContain('نمایش فایل');
          expect(overlay.innerHTML).toContain('کپی مسیر');
          expect(overlay.innerHTML).toContain('متوجه شدم');
        } else {
          expect(overlay.innerHTML).toContain('Original File Recovery Required');
          expect(overlay.innerHTML).toContain('Show File');
          expect(overlay.innerHTML).toContain('Copy Path');
          expect(overlay.innerHTML).toContain('I Understand');
        }

        // Escape and backdrop click MUST NOT dismiss the critical recovery dialog.
        env.pressEscape();
        env.clickBackdrop();
        await new Promise((r) => setTimeout(r, 10));
        expect(settled).toBe(false);
        expect(overlay.isConnected).toBe(true);

        // Copy Path keeps dialog open and writes exact path to clipboard.
        env.buttons['copy-path'].click();
        await new Promise((r) => setTimeout(r, 10));
        expect(env.getCopiedText()).toBe(recoveryPath);
        expect(settled).toBe(false);
        expect(overlay.isConnected).toBe(true);

        // Show File calls native_reveal_path and keeps dialog open.
        env.buttons['show-file'].click();
        await new Promise((r) => setTimeout(r, 10));
        expect(invokeMock).toHaveBeenCalledWith('native_reveal_path', { path: recoveryPath });
        expect(settled).toBe(false);
        expect(overlay.isConnected).toBe(true);

        // Explicit confirm dismisses dialog and resolves saveActiveDocument to false.
        env.buttons.confirm.click();
        const saved = await savePromise;
        expect(saved).toBe(false);
        expect(doc.lastSavedAt).toBe(1000);
        expect(overlay.isConnected).toBe(false);
      }
    } finally {
      store.appSettings.language = prevLanguage;
      g.window = prevWindowObj;
      if (prevNavigator === undefined) delete (globalThis as any).navigator;
      else Object.defineProperty(globalThis, 'navigator', { configurable: true, value: prevNavigator });
      if (prevRaf === undefined) delete (globalThis as any).requestAnimationFrame;
      else (globalThis as any).requestAnimationFrame = prevRaf;
      if (prevHtmlInput === undefined) delete (globalThis as any).HTMLInputElement;
      else (globalThis as any).HTMLInputElement = prevHtmlInput;
    }
  });

  it('fails closed in nativeCaptureDestinationState on IPC rejection, unavailable command, lock error, and invalid responses', async () => {
    invokeMock.mockRejectedValueOnce(new Error('Command native_capture_destination_state not found'));
    await expect(nativeCaptureDestinationState('/tmp/out.pdf')).rejects.toBeInstanceOf(
      DestinationCaptureError
    );

    invokeMock.mockRejectedValueOnce(new Error('Target PDF is not writable: file is locked by another process'));
    await expect(nativeCaptureDestinationState('/tmp/locked.pdf')).rejects.toBeInstanceOf(
      DestinationCaptureError
    );

    const invalidResponses: unknown[] = [
      null,
      undefined,
      {},
      [],
      { existed: 'true' },
      { existed: true },
      { existed: true, revision: '', size: '128' },
      { existed: true, revision: 'a'.repeat(64), size: 'abc' },
      { existed: true, revision: 'a'.repeat(64), size: '-5' }
    ];
    for (const bad of invalidResponses) {
      invokeMock.mockResolvedValueOnce(bad);
      await expect(nativeCaptureDestinationState('/tmp/bad.pdf')).rejects.toBeInstanceOf(
        DestinationCaptureError
      );
    }

    // Valid responses pass through.
    invokeMock.mockResolvedValueOnce({ existed: false });
    expect(await nativeCaptureDestinationState('/tmp/new.pdf')).toEqual({ existed: false });
    const validExisting = { existed: true, revision: 'a'.repeat(64), size: '2048' };
    invokeMock.mockResolvedValueOnce(validExisting);
    expect(await nativeCaptureDestinationState('/tmp/existing.pdf')).toEqual(validExisting);
  });

  it('returns undefined from nativeCaptureDestinationState outside Tauri (Electron and browser) without calling invoke', async () => {
    g.window = { veditorDesktop: { savePdfDialog: vi.fn() } };
    expect(await nativeCaptureDestinationState('/tmp/electron.pdf')).toBeUndefined();
    expect(invokeMock).not.toHaveBeenCalled();

    g.window = {};
    expect(await nativeCaptureDestinationState('/tmp/browser.pdf')).toBeUndefined();
    expect(invokeMock).not.toHaveBeenCalled();
  });

  it('rejects invalid destinationState in nativeWriteFileWithRevision before calling native_write_pdf_begin', async () => {
    const res = await nativeWriteFileWithRevision(
      '/tmp/out.pdf',
      makePdf(64, 0x21),
      undefined,
      undefined,
      { destinationState: { existed: true, revision: '', size: 'nope' } as any }
    );
    expect(res).toEqual({ ok: false, error: 'Invalid destination state' });
    expect(invokeMock).not.toHaveBeenCalled();
  });

  it('aborts Tauri picker writes on destination capture failure, shows localized error, never begins write, and allows retry', async () => {
    const prevLanguage = store.appSettings.language;
    const toastSpy = vi.spyOn(toast, 'showToast').mockImplementation(() => {});
    vi.spyOn(pdfExporter, 'exportPDF').mockResolvedValue(makePdf(128, 0x22));
    vi.spyOn(storage, 'saveDocumentSession').mockResolvedValue(undefined);
    vi.spyOn(storage, 'getPersistedFileHandle').mockResolvedValue(undefined);
    vi.spyOn(storage, 'getDocumentSessionMetadata').mockResolvedValue(undefined);
    dialogSaveMock.mockResolvedValue('C:\\Users\\test\\picked.pdf');

    const untitledDoc: DocumentSession = {
      id: 'tauri-untitled-capture-fail',
      name: 'untitled.pdf',
      fileData: makePdf(128, 0x11),
      pageCount: 1,
      pages: [{ pageIndex: 0, pageNumber: 1, width: 612, height: 792, originalWidth: 612, originalHeight: 792, rotation: 0 }],
      bookmarks: [],
      annotations: {},
      annotationsInitialized: true,
      layers: {},
      activePageIndex: 0,
      createdAt: 1000,
      lastSavedAt: 1000,
      lastModifiedAt: 2000
    };

    try {
      // 1) Untitled Save As on Tauri (EN) with temporary file lock -> aborted, no begin, localized toast.
      store.appSettings.language = 'en';
      store.setActiveDocument(untitledDoc);
      invokeMock.mockImplementation(async (cmd: string) => {
        if (cmd === 'native_capture_destination_state') {
          throw new Error('Target PDF is not writable: sharing violation');
        }
        throw new Error(`Unexpected command: ${cmd}`);
      });
      expect(await saveActiveDocument()).toBe(false);
      expect(invokeMock.mock.calls.some((c) => c[0] === 'native_write_pdf_begin')).toBe(false);
      expect(toastSpy).toHaveBeenCalledWith(
        expect.stringContaining('Could not verify the selected destination file'),
        'error'
      );

      // Retry once lock clears -> succeeds and passes captured destinationState to native_write_pdf_begin.
      invokeMock.mockReset();
      const capturedState = { existed: true, revision: 'f'.repeat(64), size: '128' };
      invokeMock.mockImplementation(async (cmd: string) => {
        if (cmd === 'native_capture_destination_state') return capturedState;
        if (cmd === 'native_write_pdf_begin') return { ok: true, writeId: 'w-retry-ok' };
        if (cmd === 'native_write_pdf_chunk') return true;
        if (cmd === 'native_write_pdf_commit') return { ok: true, revision: 'e'.repeat(64) };
        throw new Error(`Unexpected command: ${cmd}`);
      });
      expect(await saveActiveDocument()).toBe(true);
      expect(invokeMock).toHaveBeenCalledWith(
        'native_write_pdf_begin',
        expect.objectContaining({ destinationState: capturedState })
      );

      // 2) revealDocument (FA) with invalid IPC response -> aborted, no begin, Persian toast.
      store.appSettings.language = 'fa';
      toastSpy.mockClear();
      invokeMock.mockReset();
      const notebookDoc: DocumentSession = {
        ...untitledDoc,
        id: 'tauri-notebook-capture-fail',
        nativeFilePath: undefined,
        notebook: { paper: 'ruled', orientation: 'portrait', pageSize: 'a4' } as any
      };
      store.setActiveDocument(notebookDoc);
      invokeMock.mockImplementation(async (cmd: string) => {
        if (cmd === 'native_capture_destination_state') return { existed: true };
        throw new Error(`Unexpected command: ${cmd}`);
      });
      await revealDocument(notebookDoc.id);
      expect(invokeMock.mock.calls.some((c) => c[0] === 'native_write_pdf_begin')).toBe(false);
      expect(toastSpy).toHaveBeenCalledWith(
        expect.stringContaining('امکان بررسی فایل مقصد انتخاب‌شده نبود'),
        'error'
      );

      // 3) pageActions.extractPagesToFile (EN) with unavailable IPC -> aborted, no begin, error toast.
      store.appSettings.language = 'en';
      toastSpy.mockClear();
      invokeMock.mockReset();
      invokeMock.mockImplementation(async (cmd: string) => {
        if (cmd === 'native_paths_refer_to_same_file') return false;
        if (cmd === 'native_capture_destination_state') {
          throw new Error('IPC unavailable');
        }
        throw new Error(`Unexpected command: ${cmd}`);
      });
      expect(await pageActions.extractPagesToFile([0])).toBe(false);
      expect(invokeMock.mock.calls.some((c) => c[0] === 'native_write_pdf_begin')).toBe(false);
      expect(toastSpy).toHaveBeenCalledWith(
        expect.stringContaining('Could not verify the selected destination file'),
        'error'
      );
    } finally {
      store.appSettings.language = prevLanguage;
    }
  });
});
