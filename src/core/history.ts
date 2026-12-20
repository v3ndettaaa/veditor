/**
 * Command-based Undo/Redo History Manager
 * Supports infinite/configurable history stack with visual history inspector.
 */

import { Annotation, DocumentSession } from './types';
import { store, type StoreChangeHint } from './store';
import { PageSnapshot, applyPageSnapshot, notifyPageStructureChanged } from './page-ops';
import {
  clearAllUndoSpill,
  createSpillId,
  DEFAULT_UNDO_RAM_BUDGET_BYTES,
  deleteUndoSpillForDoc,
  deleteUndoSpillIds,
  getUndoSpillBytes,
  putUndoSpillBytes
} from './undo-spill';

export interface Command {
  id: string;
  description: string;
  timestamp: number;
  execute(): void;
  undo(): void;
}

class HistoryManager {
  private _undoStack: Command[] = [];
  private _redoStack: Command[] = [];
  private _maxStackSize: number = 150;
  private _docHistories: Map<string, { undoStack: Command[]; redoStack: Command[] }> = new Map();
  private _currentDocId: string | null = null;
  private _changeListeners: Set<() => void> = new Set();
  private _ramBudgetBytes: number = DEFAULT_UNDO_RAM_BUDGET_BYTES;
  private _spillingRefs: WeakSet<Uint8Array> = new WeakSet();
  private _prefetchingSpills: Set<string> = new Set();
  private _enforcePromise: Promise<void> = Promise.resolve();

  public setRamBudgetBytes(bytes: number): void {
    this._ramBudgetBytes = Number.isFinite(bytes) ? Math.max(0, bytes) : DEFAULT_UNDO_RAM_BUDGET_BYTES;
  }

  public getRamBudgetBytes(): number {
    return this._ramBudgetBytes;
  }

  private collectActiveBytesRefs(): Set<Uint8Array> {
    const refs = new Set<Uint8Array>();
    for (const doc of store.openDocuments.values()) {
      if (doc.fileData) refs.add(doc.fileData);
    }
    if (store.activeDocument?.fileData) {
      refs.add(store.activeDocument.fileData);
    }
    return refs;
  }

  private collectAllLiveSpillIds(): Set<string> {
    const live = new Set<string>();
    const addCmd = (cmd: Command) => {
      if (cmd instanceof PageOpsCommand) {
        for (const snap of cmd.getSnapshots()) {
          if (snap.spillId) live.add(snap.spillId);
        }
      }
    };
    for (const cmd of this._undoStack) addCmd(cmd);
    for (const cmd of this._redoStack) addCmd(cmd);
    for (const [docId, entry] of this._docHistories) {
      if (docId === this._currentDocId) continue;
      for (const cmd of entry.undoStack) addCmd(cmd);
      for (const cmd of entry.redoStack) addCmd(cmd);
    }
    return live;
  }

  private pruneUnusedSpills(droppedCommands: readonly Command[]): void {
    if (droppedCommands.length === 0) return;
    const droppedSpills = new Set<string>();
    for (const cmd of droppedCommands) {
      if (cmd instanceof PageOpsCommand) {
        for (const snap of cmd.getSnapshots()) {
          if (snap.spillId) droppedSpills.add(snap.spillId);
        }
      }
    }
    if (droppedSpills.size === 0) return;
    const live = this.collectAllLiveSpillIds();
    const orphans: string[] = [];
    for (const id of droppedSpills) {
      if (!live.has(id)) orphans.push(id);
    }
    if (orphans.length > 0) {
      void deleteUndoSpillIds(orphans);
    }
  }

  private prefetchNearTop(): void {
    const candidates: PageSnapshot[] = [];
    const topUndo = this._undoStack[this._undoStack.length - 1];
    if (topUndo instanceof PageOpsCommand) {
      candidates.push(topUndo.getSnapshots()[0]);
    }
    const topRedo = this._redoStack[this._redoStack.length - 1];
    if (topRedo instanceof PageOpsCommand) {
      candidates.push(topRedo.getSnapshots()[1]);
    }
    for (const snap of candidates) {
      if (snap.bytes !== undefined || !snap.spillId) continue;
      const spillId = snap.spillId;
      if (this._prefetchingSpills.has(spillId)) continue;
      this._prefetchingSpills.add(spillId);
      void getUndoSpillBytes(spillId)
        .then((restored) => {
          if (restored && snap.bytes === undefined && snap.spillId === spillId) {
            snap.bytes = restored;
          }
        })
        .finally(() => {
          this._prefetchingSpills.delete(spillId);
        });
    }
  }

  public scheduleMemoryEnforce(): void {
    this._enforcePromise = this._enforcePromise
      .catch(() => {})
      .then(() => this.enforceMemoryBudget());
  }

  public async enforceMemoryBudget(): Promise<void> {
    const activeRefs = this.collectActiveBytesRefs();
    const byBuffer = new Map<Uint8Array, { bytes: Uint8Array; docId: string; snapshots: PageSnapshot[] }>();

    const recordCommand = (cmd: Command, docId: string) => {
      if (!(cmd instanceof PageOpsCommand)) return;
      const [before, after] = cmd.getSnapshots();
      for (const snap of [after, before]) {
        const bytes = snap.bytes;
        if (!bytes || activeRefs.has(bytes)) continue;
        let entry = byBuffer.get(bytes);
        if (!entry) {
          entry = { bytes, docId, snapshots: [] };
          byBuffer.set(bytes, entry);
        }
        entry.snapshots.push(snap);
      }
    };

    const currentId = this._currentDocId || store.activeDocument?.id || 'doc';
    for (let i = this._undoStack.length - 1; i >= 0; i--) {
      recordCommand(this._undoStack[i], currentId);
    }
    for (let i = this._redoStack.length - 1; i >= 0; i--) {
      recordCommand(this._redoStack[i], currentId);
    }
    for (const [docId, entry] of this._docHistories) {
      if (docId === this._currentDocId) continue;
      for (let i = entry.undoStack.length - 1; i >= 0; i--) {
        recordCommand(entry.undoStack[i], docId);
      }
      for (let i = entry.redoStack.length - 1; i >= 0; i--) {
        recordCommand(entry.redoStack[i], docId);
      }
    }

    let runningBytes = 0;
    const toSpill: Array<{ bytes: Uint8Array; docId: string; snapshots: PageSnapshot[] }> = [];
    for (const entry of byBuffer.values()) {
      runningBytes += entry.bytes.byteLength;
      if (runningBytes > this._ramBudgetBytes) {
        toSpill.push(entry);
      }
    }

    // Spill oldest excess buffers first so newest ones stay warm in RAM.
    for (let i = toSpill.length - 1; i >= 0; i--) {
      const entry = toSpill[i];
      if (this._spillingRefs.has(entry.bytes)) continue;
      if (this.collectActiveBytesRefs().has(entry.bytes)) continue;

      this._spillingRefs.add(entry.bytes);
      try {
        const existingSpillId = entry.snapshots.find((s) => typeof s.spillId === 'string' && s.spillId)?.spillId;
        const spillId = existingSpillId || createSpillId(entry.docId);
        const ok = existingSpillId ? true : await putUndoSpillBytes(spillId, entry.docId, entry.bytes);
        if (!ok) continue;

        if (this.collectActiveBytesRefs().has(entry.bytes)) {
          continue;
        }
        const docStillTracked =
          this._docHistories.has(entry.docId) ||
          this._currentDocId === entry.docId ||
          store.activeDocument?.id === entry.docId;
        if (!docStillTracked) {
          void deleteUndoSpillIds([spillId]);
          continue;
        }

        for (const snap of entry.snapshots) {
          if (snap.bytes === entry.bytes) {
            snap.spillId = spillId;
            snap.byteLength = entry.bytes.byteLength;
            snap.bytes = undefined;
          }
        }
      } finally {
        this._spillingRefs.delete(entry.bytes);
      }
    }
  }

  public onChange(listener: () => void): () => void {
    this._changeListeners.add(listener);
    return () => this._changeListeners.delete(listener);
  }

  private notifyChanged(): void {
    for (const listener of this._changeListeners) {
      try {
        listener();
      } catch (e) {
        console.error('Error in history change listener:', e);
      }
    }
  }

  public switchDocument(docId: string | null) {
    // Idempotent: this is invoked from store listeners, so notifying when the
    // active document has not actually changed would recurse indefinitely.
    if (this._currentDocId === docId) return;

    if (this._currentDocId) {
      this._docHistories.set(this._currentDocId, {
        undoStack: [...this._undoStack],
        redoStack: [...this._redoStack]
      });
    }

    this._currentDocId = docId;
    if (docId && this._docHistories.has(docId)) {
      const saved = this._docHistories.get(docId)!;
      this._undoStack = [...saved.undoStack];
      this._redoStack = [...saved.redoStack];
    } else {
      this._undoStack = [];
      this._redoStack = [];
    }
    store.notify();
  }

  public removeDocument(docId: string) {
    this._docHistories.delete(docId);
    if (this._currentDocId === docId) {
      this._undoStack = [];
      this._redoStack = [];
      this._currentDocId = null;
    }
    void deleteUndoSpillForDoc(docId);
  }

  public execute(command: Command, hint?: StoreChangeHint) {
    command.execute();
    this.pushCommitted(command, hint);
  }

  /**
   * Records a command whose effects are ALREADY applied to the document
   * (e.g. a whole eraser drag applied live point-by-point for 60fps
   * feedback). Pushes a single undo step without re-executing and notifies
   * once — instead of one history entry + full app re-render per pointermove
   * frame, which piled up hundreds of entries and lagged the whole extension.
   */
  public pushCommitted(command: Command, hint?: StoreChangeHint) {
    const dropped: Command[] = [...this._redoStack];
    this._undoStack.push(command);
    this._redoStack = []; // Clear redo stack on new action
    if (this._undoStack.length > this._maxStackSize) {
      const shifted = this._undoStack.shift();
      if (shifted) dropped.push(shifted);
    }
    if (this._currentDocId) {
      this._docHistories.set(this._currentDocId, {
        undoStack: [...this._undoStack],
        redoStack: [...this._redoStack]
      });
    }
    this.pruneUnusedSpills(dropped);
    this.scheduleMemoryEnforce();
    this.notifyChanged();
    store.notify(hint);
  }

  public undo(): boolean {
    const cmd = this._undoStack.pop();
    if (!cmd) return false;
    cmd.undo();
    this._redoStack.push(cmd);
    if (this._currentDocId) {
      this._docHistories.set(this._currentDocId, {
        undoStack: [...this._undoStack],
        redoStack: [...this._redoStack]
      });
    }
    this.prefetchNearTop();
    this.scheduleMemoryEnforce();
    this.notifyChanged();
    store.notify();
    return true;
  }

  public redo(): boolean {
    const cmd = this._redoStack.pop();
    if (!cmd) return false;
    cmd.execute();
    this._undoStack.push(cmd);
    if (this._currentDocId) {
      this._docHistories.set(this._currentDocId, {
        undoStack: [...this._undoStack],
        redoStack: [...this._redoStack]
      });
    }
    this.prefetchNearTop();
    this.scheduleMemoryEnforce();
    this.notifyChanged();
    store.notify();
    return true;
  }

  get canUndo(): boolean {
    return this._undoStack.length > 0;
  }

  get canRedo(): boolean {
    return this._redoStack.length > 0;
  }

  get historyList(): Array<{ id: string; description: string; timestamp: number; isCurrent: boolean }> {
    return this._undoStack.map((cmd, index) => ({
      id: cmd.id,
      description: cmd.description,
      timestamp: cmd.timestamp,
      isCurrent: index === this._undoStack.length - 1
    }));
  }

  public clear() {
    this._undoStack = [];
    this._redoStack = [];
    this._docHistories.clear();
    this._currentDocId = null;
    this._prefetchingSpills.clear();
    void clearAllUndoSpill();
  }
}

export const history = new HistoryManager();

/**
 * Command Helpers for Annotation Operations
 */

export class AddAnnotationCommand implements Command {
  id: string = Math.random().toString(36).substring(2, 9);
  description: string;
  timestamp: number = Date.now();

  constructor(
    private pageIndex: number,
    private annotation: Annotation
  ) {
    this.description = `Add ${annotation.type} to page ${pageIndex + 1}`;
  }

  execute(): void {
    const doc = store.activeDocument;
    if (!doc) return;
    if (!doc.annotations[this.pageIndex]) {
      doc.annotations[this.pageIndex] = [];
    }
    doc.annotations[this.pageIndex].push(this.annotation);
    doc.lastModifiedAt = Date.now();
  }

  undo(): void {
    const doc = store.activeDocument;
    if (!doc || !doc.annotations[this.pageIndex]) return;
    doc.annotations[this.pageIndex] = doc.annotations[this.pageIndex].filter(
      a => a.id !== this.annotation.id
    );
    doc.lastModifiedAt = Date.now();
  }
}

export class DeleteAnnotationsCommand implements Command {
  id: string = Math.random().toString(36).substring(2, 9);
  description: string;
  timestamp: number = Date.now();

  constructor(
    private pageIndex: number,
    private deletedAnnotations: Annotation[]
  ) {
    this.description = `Delete ${deletedAnnotations.length} annotation(s) on page ${pageIndex + 1}`;
  }

  execute(): void {
    const doc = store.activeDocument;
    if (!doc || !doc.annotations[this.pageIndex]) return;
    const deletedIds = new Set(this.deletedAnnotations.map(a => a.id));
    doc.annotations[this.pageIndex] = doc.annotations[this.pageIndex].filter(
      a => !deletedIds.has(a.id)
    );
    doc.lastModifiedAt = Date.now();
  }

  undo(): void {
    const doc = store.activeDocument;
    if (!doc) return;
    if (!doc.annotations[this.pageIndex]) {
      doc.annotations[this.pageIndex] = [];
    }
    doc.annotations[this.pageIndex].push(...this.deletedAnnotations);
    doc.lastModifiedAt = Date.now();
  }
}

export class ReplaceAnnotationsCommand implements Command {
  id: string = Math.random().toString(36).substring(2, 9);
  description: string = 'Pixel/Segment Erase';
  timestamp: number = Date.now();

  constructor(
    private pageIndex: number,
    private toRemove: Annotation[],
    private toAdd: Annotation[]
  ) {}

  execute(): void {
    const doc = store.activeDocument;
    if (!doc) return;
    if (!doc.annotations[this.pageIndex]) doc.annotations[this.pageIndex] = [];
    const removeIds = new Set(this.toRemove.map(a => a.id));
    doc.annotations[this.pageIndex] = doc.annotations[this.pageIndex]
      .filter(a => !removeIds.has(a.id))
      .concat(this.toAdd);
    doc.lastModifiedAt = Date.now();
  }

  undo(): void {
    const doc = store.activeDocument;
    if (!doc || !doc.annotations[this.pageIndex]) return;
    const addedIds = new Set(this.toAdd.map(a => a.id));
    doc.annotations[this.pageIndex] = doc.annotations[this.pageIndex]
      .filter(a => !addedIds.has(a.id))
      .concat(this.toRemove);
    doc.lastModifiedAt = Date.now();
  }
}

/**
 * Multi-annotation variant: one undo step for drag-move / handle-resize of a
 * whole selection (per-annotation commands would need one undo per element).
 */
export class BulkModifyCommand implements Command {
  id: string = Math.random().toString(36).substring(2, 9);
  description: string;
  timestamp: number = Date.now();

  constructor(
    private pageIndex: number,
    private pairs: Array<{ prev: Annotation; next: Annotation }>
  ) {
    this.description = `Transform ${pairs.length} annotation(s) on page ${pageIndex + 1}`;
  }

  execute(): void {
    this.applyAll(this.pairs.map(p => p.next));
  }

  undo(): void {
    this.applyAll(this.pairs.map(p => p.prev));
  }

  private applyAll(states: Annotation[]) {
    const doc = store.activeDocument;
    if (!doc || !doc.annotations[this.pageIndex]) return;
    const byId = new Map(states.map(s => [s.id, s]));
    doc.annotations[this.pageIndex] = doc.annotations[this.pageIndex].map(
      a => (byId.has(a.id) ? { ...byId.get(a.id)!, updatedAt: Date.now() } : a)
    );
    doc.lastModifiedAt = Date.now();
  }
}

export class BulkAddAnnotationsCommand implements Command {
  id: string = Math.random().toString(36).substring(2, 9);
  timestamp: number = Date.now();
  description: string;

  constructor(
    private pageIndex: number,
    private annotations: Annotation[],
    description?: string
  ) {
    this.description = description ?? `Paste ${annotations.length} annotation(s) on page ${pageIndex + 1}`;
  }

  execute(): void {
    const doc = store.activeDocument;
    if (!doc) return;
    if (!doc.annotations[this.pageIndex]) {
      doc.annotations[this.pageIndex] = [];
    }
    doc.annotations[this.pageIndex].push(...this.annotations);
    doc.lastModifiedAt = Date.now();
  }

  undo(): void {
    const doc = store.activeDocument;
    if (!doc || !doc.annotations[this.pageIndex]) return;
    const addedIds = new Set(this.annotations.map(a => a.id));
    doc.annotations[this.pageIndex] = doc.annotations[this.pageIndex].filter(
      a => !addedIds.has(a.id)
    );
    doc.lastModifiedAt = Date.now();
  }
}

export class ReorderAnnotationsCommand implements Command {
  id: string = Math.random().toString(36).substring(2, 9);
  timestamp: number = Date.now();
  description: string;

  constructor(
    private pageIndex: number,
    private before: Annotation[],
    private after: Annotation[],
    description?: string
  ) {
    this.description = description ?? `Reorder ${after.length} annotation(s) on page ${pageIndex + 1}`;
  }

  private apply(order: Annotation[]): void {
    const doc = store.activeDocument;
    if (!doc) return;
    doc.annotations[this.pageIndex] = order.map(a => ({ ...a }));
    doc.lastModifiedAt = Date.now();
  }

  execute(): void {
    this.apply(this.after);
  }

  undo(): void {
    this.apply(this.before);
  }
}

export class ModifyAnnotationCommand implements Command {
  id: string = Math.random().toString(36).substring(2, 9);
  description: string;
  timestamp: number = Date.now();

  constructor(
    private pageIndex: number,
    private previousState: Annotation,
    private newState: Annotation
  ) {
    this.description = `Modify ${newState.type}`;
  }

  execute(): void {
    this.applyState(this.newState);
  }

  undo(): void {
    this.applyState(this.previousState);
  }

  private applyState(state: Annotation) {
    const doc = store.activeDocument;
    if (!doc || !doc.annotations[this.pageIndex]) return;
    const idx = doc.annotations[this.pageIndex].findIndex(a => a.id === state.id);
    if (idx !== -1) {
      doc.annotations[this.pageIndex][idx] = { ...state, updatedAt: Date.now() };
      doc.lastModifiedAt = Date.now();
    }
  }
}

/**
 * Page structure changes (insert, duplicate, delete, reorder, rotate).
 *
 * Restores whole before/after snapshots rather than inverting each splice:
 * a page op rewrites the bytes, the page geometry and three index-keyed record
 * maps at once, so an inverse operation would have to be written and kept in
 * sync five times over. One snapshot pair gives undo and redo for all of them,
 * and `applyPageSnapshot` is the single place that knows how to install one.
 */
export class PageOpsCommand implements Command {
  // Page records are restored synchronously, but large PDF buffers can
  // still be in IndexedDB. Never export the previous bytes with new records.
  private static restores = new WeakMap<DocumentSession, Promise<boolean>>();

  static pendingRestore(doc: DocumentSession): Promise<boolean> | undefined {
    return this.restores.get(doc);
  }

  id: string = Math.random().toString(36).substring(2, 9);
  description: string;
  timestamp: number = Date.now();

  /** End indices that should stay selected after the operation, per direction. */
  constructor(
    description: string,
    private _before: PageSnapshot,
    private _after: PageSnapshot
  ) {
    this.description = description;
  }

  public getSnapshots(): [PageSnapshot, PageSnapshot] {
    return [this._before, this._after];
  }

  execute(): void {
    this.apply(this._after);
  }

  undo(): void {
    this.apply(this._before);
  }

  private apply(snapshot: PageSnapshot): void {
    const doc = store.activeDocument;
    if (!doc) return;
    // Rotation-only snapshots still depend on the previous page restore.
    if (snapshot.bytes !== undefined) {
      PageOpsCommand.restores.delete(doc);
    } else if (snapshot.spillId) {
      const restore = getUndoSpillBytes(snapshot.spillId).then(bytes => {
        if (!bytes?.length) return false;
        snapshot.bytes = bytes;
        if (PageOpsCommand.pendingRestore(doc) !== restore) return false;
        doc.fileData = bytes;
        doc.incrementalDeltas = undefined;
        PageOpsCommand.restores.delete(doc);
        notifyPageStructureChanged(doc);
        store.notify();
        history.scheduleMemoryEnforce();
        return true;
      }).catch(() => false);
      PageOpsCommand.restores.set(doc, restore);
    }
    applyPageSnapshot(doc, store.pageRotations, snapshot);
    store.setActivePageIndex(doc.activePageIndex);
    // Page indices are document-scoped: an index selected before the op may
    // point at a different page (or none) afterwards.
    store.setSelectedPageIndices(
      [...store.selectedPageIndices].filter(i => i < doc.pageCount)
    );
    if (!PageOpsCommand.pendingRestore(doc)) notifyPageStructureChanged(doc);
  }
}
