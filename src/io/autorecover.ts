/**
 * Lightweight, atomic, annotation-only AutoRecover service.
 * Periodically captures unsaved annotations/bookmarks/forms/rotations to crash-safe
 * storage without ever touching or serializing heavy PDF binary buffers (`fileData`).
 */

import type {
  Annotation,
  DocumentSession,
  Layer,
  UserBookmarkItem
} from '../core/types';
import { getElectronBridge, isTauri } from '../core/platform';
import { clampAutoRecoverIntervalMinutes } from '../core/store';
import {
  idbClearAutoRecoverSnapshots,
  idbDeleteAutoRecoverSnapshot,
  idbListAutoRecoverSnapshots,
  idbWriteAutoRecoverSnapshot
} from './storage';

export interface AutoRecoverSnapshot {
  version: 1;
  docId: string;
  docName: string;
  nativeFilePath?: string;
  diskRevision?: string;
  savedAt: number;
  lastModifiedAt: number;
  annotationCount: number;
  activePageIndex: number;
  annotations: Record<number, Annotation[]>;
  userBookmarks?: UserBookmarkItem[];
  formValues?: Record<string, string | boolean>;
  layers?: Record<number, Layer[]>;
  pageRotations?: Record<number, number>;
}

export interface AutoRecoverBackend {
  write(docId: string, jsonText: string, savedAt: number): Promise<void>;
  list(): Promise<unknown[]>;
  delete(docId: string): Promise<void>;
  clearAll(): Promise<void>;
}

const DEFER_RETRY_MS = 1500;
const ERROR_THROTTLE_MS = 60_000;

export function countSnapshotAnnotations(
  annotations: Record<number | string, Annotation[] | undefined> | undefined
): number {
  if (!annotations || typeof annotations !== 'object') return 0;
  let total = 0;
  for (const list of Object.values(annotations)) {
    if (Array.isArray(list)) {
      total += list.length;
    }
  }
  return total;
}

export function validateAutoRecoverSnapshot(raw: unknown): AutoRecoverSnapshot | null {
  let obj: unknown = raw;
  if (typeof raw === 'string') {
    try {
      obj = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (!obj || typeof obj !== 'object') return null;
  const candidate = obj as Record<string, unknown>;
  if (candidate.version !== 1) return null;
  if (typeof candidate.docId !== 'string' || candidate.docId.length === 0) return null;
  if (typeof candidate.savedAt !== 'number' || !Number.isFinite(candidate.savedAt)) return null;
  if (!candidate.annotations || typeof candidate.annotations !== 'object' || Array.isArray(candidate.annotations)) {
    return null;
  }

  const annotations = candidate.annotations as Record<number, Annotation[]>;
  const activePageIndex =
    typeof candidate.activePageIndex === 'number' && Number.isFinite(candidate.activePageIndex)
      ? Math.max(0, Math.floor(candidate.activePageIndex))
      : 0;
  const lastModifiedAt =
    typeof candidate.lastModifiedAt === 'number' && Number.isFinite(candidate.lastModifiedAt)
      ? candidate.lastModifiedAt
      : candidate.savedAt;
  const docName =
    typeof candidate.docName === 'string' && candidate.docName.trim().length > 0
      ? candidate.docName
      : 'Document.pdf';
  const annotationCount =
    typeof candidate.annotationCount === 'number' && Number.isFinite(candidate.annotationCount)
      ? Math.max(0, Math.floor(candidate.annotationCount))
      : countSnapshotAnnotations(annotations);

  return {
    version: 1,
    docId: candidate.docId,
    docName,
    ...(typeof candidate.nativeFilePath === 'string' && candidate.nativeFilePath
      ? { nativeFilePath: candidate.nativeFilePath }
      : {}),
    ...(typeof candidate.diskRevision === 'string' && candidate.diskRevision
      ? { diskRevision: candidate.diskRevision }
      : {}),
    savedAt: candidate.savedAt,
    lastModifiedAt,
    annotationCount,
    activePageIndex,
    annotations,
    ...(Array.isArray(candidate.userBookmarks)
      ? { userBookmarks: candidate.userBookmarks as UserBookmarkItem[] }
      : {}),
    ...(candidate.formValues && typeof candidate.formValues === 'object' && !Array.isArray(candidate.formValues)
      ? { formValues: candidate.formValues as Record<string, string | boolean> }
      : {}),
    ...(candidate.layers && typeof candidate.layers === 'object' && !Array.isArray(candidate.layers)
      ? { layers: candidate.layers as Record<number, Layer[]> }
      : {}),
    ...(candidate.pageRotations &&
    typeof candidate.pageRotations === 'object' &&
    !Array.isArray(candidate.pageRotations)
      ? { pageRotations: candidate.pageRotations as Record<number, number> }
      : {})
  };
}

function clonePlain<T>(value: T): T {
  try {
    return structuredClone(value);
  } catch {
    return JSON.parse(JSON.stringify(value));
  }
}

function buildAutoRecoverSnapshotPayload(
  doc: DocumentSession,
  pageRotations?: Record<number, number>,
  now: number = Date.now(),
  clone: boolean = true
): AutoRecoverSnapshot {
  const maybeClone = <T>(v: T): T => (clone ? clonePlain(v) : v);
  const annotations = maybeClone(doc.annotations || {});
  const userBookmarks = doc.userBookmarks?.length ? maybeClone(doc.userBookmarks) : undefined;
  const formValues =
    doc.formValues && Object.keys(doc.formValues).length > 0 ? maybeClone(doc.formValues) : undefined;
  const layers = doc.layers && Object.keys(doc.layers).length > 0 ? maybeClone(doc.layers) : undefined;
  const rotations =
    pageRotations && Object.keys(pageRotations).length > 0 ? maybeClone(pageRotations) : undefined;

  return {
    version: 1,
    docId: doc.id,
    docName: doc.name || 'Document.pdf',
    ...(doc.nativeFilePath ? { nativeFilePath: doc.nativeFilePath } : {}),
    ...(doc.diskRevision ? { diskRevision: doc.diskRevision } : {}),
    savedAt: now,
    lastModifiedAt: doc.lastModifiedAt ?? now,
    annotationCount: countSnapshotAnnotations(annotations),
    activePageIndex: Math.max(0, Math.floor(doc.activePageIndex || 0)),
    annotations,
    ...(userBookmarks ? { userBookmarks } : {}),
    ...(formValues ? { formValues } : {}),
    ...(layers ? { layers } : {}),
    ...(rotations ? { pageRotations: rotations } : {})
  };
}

export function buildAutoRecoverSnapshot(
  doc: DocumentSession,
  pageRotations?: Record<number, number>,
  now: number = Date.now()
): AutoRecoverSnapshot {
  return buildAutoRecoverSnapshotPayload(doc, pageRotations, now, true);
}

export function computeSnapshotSignature(
  doc: DocumentSession,
  pageRotations?: Record<number, number>
): string {
  // Include lastModifiedAt plus annotation/bookmark/form/rotation state so unchanged edits skip disk I/O.
  const rotKeys = pageRotations ? Object.keys(pageRotations).sort() : [];
  const rotNorm: Record<string, number> = {};
  for (const k of rotKeys) {
    const val = pageRotations?.[Number(k)] || 0;
    if (val !== 0) rotNorm[k] = val;
  }
  const bookmarkCount = doc.userBookmarks?.length ?? 0;
  const formKeys = doc.formValues ? Object.keys(doc.formValues).sort() : [];
  const annPages = Object.keys(doc.annotations || {}).sort((a, b) => Number(a) - Number(b));
  const annCounts = annPages.map((p) => {
    const list = doc.annotations[Number(p)] || [];
    const lastUpdated = list.reduce((max, a) => Math.max(max, a.updatedAt || a.createdAt || 0), 0);
    return `${p}:${list.length}:${lastUpdated}`;
  });
  return JSON.stringify([
    doc.id,
    doc.lastModifiedAt ?? 0,
    annCounts,
    bookmarkCount,
    formKeys.map((k) => [k, doc.formValues?.[k]]),
    rotNorm
  ]);
}

function createDefaultBackend(): AutoRecoverBackend {
  return {
    async write(docId: string, jsonText: string, savedAt: number): Promise<void> {
      const electron = getElectronBridge();
      if (electron?.autoRecoverWrite) {
        const res = await electron.autoRecoverWrite(docId, jsonText);
        if (!res?.ok) {
          throw new Error(res?.error || 'Electron AutoRecover write failed');
        }
        return;
      }
      if (isTauri()) {
        const { invoke } = await import('@tauri-apps/api/core');
        await invoke('autorecover_write_snapshot', { docId, jsonText });
        return;
      }
      await idbWriteAutoRecoverSnapshot(docId, jsonText, savedAt);
    },

    async list(): Promise<unknown[]> {
      const electron = getElectronBridge();
      if (electron?.autoRecoverList) {
        const items = await electron.autoRecoverList();
        return Array.isArray(items) ? items : [];
      }
      if (isTauri()) {
        const { invoke } = await import('@tauri-apps/api/core');
        const items = await invoke<string[]>('autorecover_list_snapshots');
        return Array.isArray(items) ? items : [];
      }
      return await idbListAutoRecoverSnapshots();
    },

    async delete(docId: string): Promise<void> {
      const electron = getElectronBridge();
      if (electron?.autoRecoverDelete) {
        await electron.autoRecoverDelete(docId);
        return;
      }
      if (isTauri()) {
        const { invoke } = await import('@tauri-apps/api/core');
        await invoke('autorecover_delete_snapshot', { docId });
        return;
      }
      await idbDeleteAutoRecoverSnapshot(docId);
    },

    async clearAll(): Promise<void> {
      const electron = getElectronBridge();
      if (electron?.autoRecoverClearAll) {
        await electron.autoRecoverClearAll();
        return;
      }
      if (isTauri()) {
        const { invoke } = await import('@tauri-apps/api/core');
        await invoke('autorecover_clear_all');
        return;
      }
      await idbClearAutoRecoverSnapshots();
    }
  };
}

export class AutoRecoverManager {
  private readonly _backend: AutoRecoverBackend;
  private _enabled = false;
  private _intervalMinutes = 5;
  private _timer: ReturnType<typeof setInterval> | null = null;
  private _deferTimer: ReturnType<typeof setTimeout> | null = null;
  private _busyPredicate: () => boolean = () => false;
  private _documentsProvider: () => Iterable<DocumentSession> = () => [];
  private _rotationsProvider: (docId: string) => Record<number, number> = () => ({});
  private _dirtyPredicate: (docId: string) => boolean = () => false;
  private _errorHandler: ((err: unknown) => void) | null = null;
  private _lastErrorAt = 0;
  private _inFlightOps = new Map<string, { cancelled: boolean; done: Promise<void> }>();
  private _lastSignatureByDocId = new Map<string, string>();
  private _cyclePromise: Promise<void> | null = null;

  constructor(backend: AutoRecoverBackend = createDefaultBackend()) {
    this._backend = backend;
  }

  public setBusyPredicate(fn: () => boolean): void {
    this._busyPredicate = fn;
  }

  public setDocumentsProvider(fn: () => Iterable<DocumentSession>): void {
    this._documentsProvider = fn;
  }

  public setRotationsProvider(fn: (docId: string) => Record<number, number>): void {
    this._rotationsProvider = fn;
  }

  public setDirtyPredicate(fn: (docId: string) => boolean): void {
    this._dirtyPredicate = fn;
  }

  public setErrorHandler(fn: ((err: unknown) => void) | null): void {
    this._errorHandler = fn;
  }

  public configure(opts: { enabled: boolean; intervalMinutes: number }): void {
    const nextEnabled = Boolean(opts.enabled);
    const nextMinutes = clampAutoRecoverIntervalMinutes(opts.intervalMinutes);

    this.clearTimers();
    this._enabled = nextEnabled;
    this._intervalMinutes = nextMinutes;

    if (!this._enabled) return;

    const periodMs = this._intervalMinutes * 60_000;
    this._timer = setInterval(() => {
      void this.runSnapshotCycle();
    }, periodMs);
  }

  public stop(): void {
    this._enabled = false;
    this.clearTimers();
  }

  private clearTimers(): void {
    if (this._timer !== null) {
      clearInterval(this._timer);
      this._timer = null;
    }
    if (this._deferTimer !== null) {
      clearTimeout(this._deferTimer);
      this._deferTimer = null;
    }
  }

  private scheduleDeferredRetry(): void {
    if (!this._enabled || this._deferTimer !== null) return;
    this._deferTimer = setTimeout(() => {
      this._deferTimer = null;
      if (this._enabled) {
        void this.runSnapshotCycle();
      }
    }, DEFER_RETRY_MS);
  }

  private notifyFailure(err: unknown): void {
    console.warn('AutoRecover snapshot write failed:', err);
    const now = Date.now();
    if (this._errorHandler && now - this._lastErrorAt >= ERROR_THROTTLE_MS) {
      this._lastErrorAt = now;
      try {
        this._errorHandler(err);
      } catch {
        // Ignore error handler failures
      }
    }
  }

  public markSnapshotSignature(docId: string, signature: string): void {
    if (docId) {
      this._lastSignatureByDocId.set(docId, signature);
    }
  }

  public getTrackedSignatureCount(): number {
    return this._lastSignatureByDocId.size;
  }

  public async runSnapshotCycle(): Promise<void> {
    if (this._cyclePromise) {
      return this._cyclePromise;
    }

    const cycle = (async () => {
      if (this._busyPredicate()) {
        this.scheduleDeferredRetry();
        return;
      }

      const docs = Array.from(this._documentsProvider());
      const liveIds = new Set<string>();
      for (const d of docs) {
        if (d && !d.readOnly) liveIds.add(d.id);
      }
      for (const trackedId of Array.from(this._lastSignatureByDocId.keys())) {
        if (!liveIds.has(trackedId) && !this._inFlightOps.has(trackedId)) {
          this._lastSignatureByDocId.delete(trackedId);
        }
      }

      for (const doc of docs) {
        if (!doc || doc.readOnly) continue;
        if (!this._dirtyPredicate(doc.id)) continue;
        if (this._inFlightOps.has(doc.id)) continue;

        const rotations = this._rotationsProvider(doc.id);
        const sig = computeSnapshotSignature(doc, rotations);
        if (this._lastSignatureByDocId.get(doc.id) === sig) {
          continue;
        }

        // Re-check busy state right before building/serializing so a sudden stroke never stalls.
        if (this._busyPredicate()) {
          this.scheduleDeferredRetry();
          return;
        }

        let resolveDone!: () => void;
        const op = {
          cancelled: false,
          done: new Promise<void>((resolve) => {
            resolveDone = resolve;
          })
        };
        this._inFlightOps.set(doc.id, op);
        try {
          const snapshot = buildAutoRecoverSnapshotPayload(doc, rotations, Date.now(), false);
          const payload = JSON.stringify(snapshot);
          await this._backend.write(doc.id, payload, snapshot.savedAt);
          if (!op.cancelled) {
            this._lastSignatureByDocId.set(doc.id, sig);
          }
        } catch (err) {
          if (!op.cancelled) {
            this.notifyFailure(err);
          }
        } finally {
          if (this._inFlightOps.get(doc.id) === op) {
            this._inFlightOps.delete(doc.id);
          }
          resolveDone();
        }
      }
    })();

    this._cyclePromise = cycle;
    try {
      await cycle;
    } finally {
      if (this._cyclePromise === cycle) {
        this._cyclePromise = null;
      }
    }
  }

  public async listRecoverableSnapshots(): Promise<AutoRecoverSnapshot[]> {
    try {
      const rawItems = await this._backend.list();
      const valid: AutoRecoverSnapshot[] = [];
      const seenDocIds = new Set<string>();
      for (const item of rawItems) {
        const parsed = validateAutoRecoverSnapshot(item);
        if (!parsed) continue;
        if (seenDocIds.has(parsed.docId)) continue;
        seenDocIds.add(parsed.docId);
        valid.push(parsed);
      }
      valid.sort((a, b) => b.savedAt - a.savedAt);
      return valid;
    } catch (err) {
      console.warn('Could not list AutoRecover snapshots:', err);
      return [];
    }
  }

  public async deleteSnapshot(docId: string): Promise<void> {
    if (!docId) return;
    this._lastSignatureByDocId.delete(docId);
    const inFlight = this._inFlightOps.get(docId);
    if (inFlight) {
      inFlight.cancelled = true;
      await inFlight.done;
      this._lastSignatureByDocId.delete(docId);
    }
    try {
      await this._backend.delete(docId);
    } catch (err) {
      console.warn('Could not delete AutoRecover snapshot:', err);
    }
  }

  public async clearAllSnapshots(): Promise<void> {
    this._lastSignatureByDocId.clear();
    const inFlightOps = Array.from(this._inFlightOps.values());
    for (const op of inFlightOps) {
      op.cancelled = true;
    }
    if (inFlightOps.length > 0) {
      await Promise.all(inFlightOps.map((op) => op.done));
      this._lastSignatureByDocId.clear();
    }
    try {
      await this._backend.clearAll();
    } catch (err) {
      console.warn('Could not clear AutoRecover snapshots:', err);
    }
  }
}

export const autoRecover = new AutoRecoverManager();
