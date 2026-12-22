import { isTauri } from '../src/core/platform';
import { store } from '../src/core/store';
import { nativeReadFile, nativeWriteFileWithRevision } from '../src/io/native-fs';
import { flushPendingSessionSave, saveActiveDocument, saveActiveDocumentAs } from '../src/io/save';
import { saveMetrics } from './save-benchmark-metrics';

const dir = __SAVE_BENCH_DIR__;
const incremental = import.meta.env.VITE_TAURI_INCREMENTAL_SAVE !== '0';
const frame = () => new Promise<number>(resolve => requestAnimationFrame(resolve));
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

async function signal(name: string, data: object = {}) {
  const bytes = new TextEncoder().encode(JSON.stringify(data));
  if (isTauri()) {
    const { invoke } = await import('@tauri-apps/api/core');
    await invoke('native_write_pdf_fast', {
      path: dir + name + '.json', bytes: Array.from(bytes), expectedRevision: null
    });
    return;
  }
  const result = await nativeWriteFileWithRevision(dir + name + '.json', bytes);
  if (!result.ok) throw new Error('Benchmark signal failed');
}

async function measure(copy: boolean) {
  await frame();
  let last = performance.now();
  let maxFrameGapMs = 0;
  let handle = 0;
  function tick() {
    const now = performance.now();
    maxFrameGapMs = Math.max(maxFrameGapMs, now - last);
    last = now;
    handle = requestAnimationFrame(tick);
  }
  handle = requestAnimationFrame(tick);
  let profile: string | undefined;
  const info = console.info;
  const warn = console.warn;
  let writeError = '';
  if (isTauri()) {
    console.warn = (tag, reason) => {
      if (tag === 'Tauri atomic write failed:' || tag === 'Native write rejected:') {
        writeError = String(reason);
      }
      warn(tag, reason);
    };
    console.info = (tag, json) => {
      if (tag === '[veditor:tauri-save]') profile = json;
    };
  }
  try {
    const start = performance.now();
    const pending = copy ? saveActiveDocumentAs() : saveActiveDocument();
    if (copy) document.querySelector<HTMLButtonElement>('#saveas-submit')!.click();
    if (!await pending) throw new Error(writeError || document.querySelector('.toast.is-error .toast-label')?.textContent || 'Save failed');
    const saveMs = performance.now() - start;
    maxFrameGapMs = Math.max(maxFrameGapMs, performance.now() - last);
    const metrics = isTauri() ? saveMetrics(profile, copy, incremental) : {};
    return { saveMs, maxFrameGapMs, ...metrics };
  } finally {
    console.info = info;
    console.warn = warn;
    cancelAnimationFrame(handle);
  }
}

function addStroke() {
  const doc = store.activeDocument;
  if (!doc || doc.annotations[0]?.length) throw new Error('Expected a clean fixture');
  doc.annotations[0] = [{
    id: 'benchmark-ink', pageIndex: 0, type: 'pen', layerId: 'default',
    points: [{ x: 10, y: 10, pressure: 0.5 }, { x: 20, y: 20, pressure: 0.5 }],
    box: { x: 10, y: 10, width: 10, height: 10 }, color: '#000000', strokeWidth: 3,
    opacity: 1, createdAt: 1, updatedAt: 1
  }];
  doc.lastModifiedAt = Math.max(Date.now(), (doc.lastSavedAt ?? 0) + 1);
  store.notify();
}

async function waitForPage(id: string, start: number) {
  const overlay = document.querySelector('#pdf-loading-overlay')!;
  let pageMs: number | undefined;
  while (true) {
    await frame();
    const elapsed = performance.now() - start;
    if (elapsed > 45000) throw new Error('First page timeout');
    if (!overlay.classList.contains('is-hidden')) continue;
    const page = document.querySelector('.pdf-page-container.is-page-rendered[data-page-index="0"]');
    if (!page || page.querySelector<HTMLCanvasElement>('.pdf-page-canvas')?.dataset.docId !== id) continue;
    pageMs ??= elapsed;
    const canvas = page.querySelector('.scratchpad-canvas');
    if (!canvas) continue;
    const box = canvas.getBoundingClientRect();
    const x = box.left + box.width / 2;
    const y = (Math.max(box.top, 0) + Math.min(box.bottom, innerHeight)) / 2;
    if (document.elementFromPoint(x, y) === canvas) break;
  }
  const inputReadyMs = performance.now() - start;
  return { pageMs, inputReadyMs };
}

type OpenFile = (path: string) => Promise<string | null>;
type ReadOnlyView = (id: string) => Promise<void>;

async function exerciseTabs(first: string, open: OpenFile, readOnly: ReadOnlyView) {
  const checkpoint = async (name: string) => {
    await pause(1500);
    await signal(name);
  };
  await checkpoint('oneTab');
  const second = await open(dir + 'second.pdf');
  if (!second || second === first) throw new Error('Expected a second PDF');
  await waitForPage(second, performance.now());
  await checkpoint('twoTabs');

  const start = performance.now();
  await readOnly(first);
  const view = store.activeDocument;
  const original = store.openDocuments.get(first);
  if (!view?.readOnly || view.sourceDocId !== first || !original?.fileData ||
      view.fileData?.byteLength !== original.fileData.byteLength || store.openDocuments.size !== 3) {
    throw new Error('Expected three tabs with matching PDF sizes');
  }
  const viewMs = (await waitForPage(view.id, start)).inputReadyMs;
  const ink = original.annotations[0][0];
  const snapshot = view.annotations[0]?.[0];
  if (snapshot?.type !== 'pen' || ink.type !== 'pen' || snapshot.id !== ink.id ||
      snapshot === ink || snapshot.points === ink.points) {
    throw new Error('Read-only ink snapshot is missing or shared');
  }
  await checkpoint('threeTabs');
  const times: Record<string, number> = { viewMs, sharedBase: Number(view.fileData.buffer === original.fileData.buffer) };
  let index = 0;
  for (const id of [first, second, view.id, first, second, view.id]) {
    const before = performance.now();
    store.switchDocumentTab(id);
    times['switch' + index++ + 'Ms'] = (await waitForPage(id, before)).inputReadyMs;
    await pause(300);
  }
  await checkpoint('switched');
  store.closeDocumentTab(view.id);
  store.closeDocumentTab(second);
  await waitForPage(first, performance.now());
  if (store.activeDocument !== original || original.annotations[0]?.[0]?.id !== 'benchmark-ink') {
    throw new Error('Lost the original tab or its unsaved stroke');
  }
  await checkpoint('backToOne');
  return times;
}

// The baseline predates the tab benchmark callback. Use its existing tab
// handlers without changing any application code in that checkout.
function setupBaselineTabs(): ReadOnlyView {
  const app = window.app!;
  store.subscribe(() => { void app['handleStoreUpdate'](); });
  return id => app['openDocumentReadOnly'](id);
}

export async function runSaveBenchmark(open: OpenFile, setupTabs = setupBaselineTabs) {
  let stage = 'config';
  try {
    const config = await nativeReadFile(dir + 'case.json');
    if (!config) throw new Error();
    const { copy, index, verifyOpen, tabs } = JSON.parse(new TextDecoder().decode(config));
    if (!Number.isSafeInteger(index) || typeof copy !== 'boolean') throw new Error();
    const readOnly = tabs ? setupTabs() : undefined;
    stage = 'open';
    await pause(3500); // Separate file-open timing from cold window startup.
    await signal('started');
    const start = performance.now();
    const id = await open(dir + index + '.pdf');
    if (!id || store.activeDocument?.id !== id) throw new Error();
    const openMs = performance.now() - start;
    const { pageMs, inputReadyMs } = await waitForPage(id, start);
    const read = performance.getEntriesByName('veditor-pdf-read', 'mark')[0] as PerformanceMark | undefined;
    await signal('opened', { openMs, pageMs, inputReadyMs, ...read?.detail });
    if (verifyOpen) {
      // Verify the assembled bytes after the measured opening interval.
      stage = 'verify-open';
      const { fileData, diskRevision } = store.activeDocument;
      if (!fileData || !diskRevision) throw new Error('Missing benchmark PDF or revision');
      const digest = await crypto.subtle.digest('SHA-256', fileData as Uint8Array<ArrayBuffer>);
      const hex = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
      if (hex !== diskRevision) throw new Error('Received PDF differs from the native read');
    }
    addStroke();
    stage = 'tabs';
    const tabMetrics = readOnly ? await exerciseTabs(id, open, readOnly) : {};
    await pause(500);
    await flushPendingSessionSave();
    stage = 'save';
    await frame();
    await signal('ready', { incremental });
    await signal('result', { ...tabMetrics, ...await measure(copy) });
    stage = 'close';
    await flushPendingSessionSave();
    store.closeDocumentTab(id);
    if (store.openDocuments.size) throw new Error();
    await pause(tabs ? 10000 : 2000);
    await signal('closed');
  } catch (error) {
    await signal('failed', { stage, reason: String(error).slice(0, 150) });
  }
}
