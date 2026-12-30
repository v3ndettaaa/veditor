/**
 * Command-based Undo/Redo History Manager
 * Supports infinite/configurable history stack with visual history inspector.
 */

import { Annotation, DocumentSession, PageInfo, StickyNoteAnnotation, normalizePageRotations } from './types';
import { store, type StoreChangeHint } from './store';
import { PageSnapshot, applyPageSnapshot, capturePageSnapshot, notifyPageStructureChanged } from './page-ops';
import { showToast } from '../ui/components/toast';
import {
  clearAllUndoSpill,
  createSpillId,
  DEFAULT_UNDO_RAM_BUDGET_BYTES,
  deleteUndoSpillForDoc,
  deleteUndoSpillIds,
  getUndoSpillBytes,
  putUndoSpillBytes
} from './undo-spill';
import {
  annotationShallowEqual,
  applyAnnotationFieldDelta,
  applyStickyNoteDelta,
  buildAnnotationFieldDelta,
  buildStickyNoteDelta,
  estimateAnnotationBytes,
  estimateAnnotationFieldDeltaBytes,
  estimateStickyNoteDeltaBytes,
  estimateStoredStrokeBytes,
  isPackedAnnotation,
  packAnnotationIfLarge,
  plainValueEqual,
  unpackAnnotation,
  type AnnotationFieldDelta,
  type PackedAnnotation,
  type StickyNoteDelta
} from './sticky-note-history';

export interface Command {
  id: string;
  description: string;
  timestamp: number;
  execute(): void;
  undo(): void;
}

export interface HistoryMemoryStats {
  trackedDocCount: number;
  activeUndoCount: number;
  activeRedoCount: number;
  totalCommands: number;
  pageBytesInRam: number;
  pageBytesSpilled: number;
  spilledBlobCount: number;
  estimatedAnnotationBytes: number;
}

interface MeasurableCommand extends Command {
  estimateRetainedBytes?(liveAnnotationRefs: ReadonlySet<Annotation>): number;
  compactDetached?(liveAnnotationRefs: ReadonlySet<Annotation>): void;
}

function collectLiveAnnotationRefs(): Set<Annotation> {
  const refs = new Set<Annotation>();
  const addDoc = (doc: DocumentSession | null | undefined) => {
    if (!doc?.annotations) return;
    for (const list of Object.values(doc.annotations)) {
      if (!Array.isArray(list)) continue;
      for (let i = 0; i < list.length; i++) {
        refs.add(list[i]);
      }
    }
  };
  for (const doc of store.openDocuments.values()) {
    addDoc(doc);
  }
  addDoc(store.activeDocument);
  return refs;
}

function estimateCommandBytes(cmd: Command, liveAnnotationRefs: ReadonlySet<Annotation>): number {
  const measurable = cmd as MeasurableCommand;
  if (typeof measurable.estimateRetainedBytes === 'function') {
    return measurable.estimateRetainedBytes(liveAnnotationRefs);
  }
  return 128;
}

function notifyRestoreFeedback(message: string, variant: 'info' | 'error'): void {
  try {
    showToast(message, variant, variant === 'error' ? 4000 : 2500);
  } catch {
    // Headless/Node environments without a DOM document.
  }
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
  private _enforceRunning: boolean = false;
  private _enforcePending: boolean = false;

  constructor() {
    store.onTabClosed((tabId, closedDoc) => {
      this.removeDocument(tabId, closedDoc);
    });
  }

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

  private forEachLiveCommand(fn: (cmd: Command, docId: string) => void): void {
    const currentId = this._currentDocId || store.activeDocument?.id || 'doc';
    for (let i = this._undoStack.length - 1; i >= 0; i--) {
      fn(this._undoStack[i], currentId);
    }
    for (let i = this._redoStack.length - 1; i >= 0; i--) {
      fn(this._redoStack[i], currentId);
    }
    for (const [docId, entry] of this._docHistories) {
      if (docId === this._currentDocId) continue;
      for (let i = entry.undoStack.length - 1; i >= 0; i--) {
        fn(entry.undoStack[i], docId);
      }
      for (let i = entry.redoStack.length - 1; i >= 0; i--) {
        fn(entry.redoStack[i], docId);
      }
    }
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
    this.forEachLiveCommand((cmd) => addCmd(cmd));
    PageOpsCommand.forEachBaselineCommand((cmd) => addCmd(cmd));
    return live;
  }

  private collectAllLiveSnapshots(): Set<PageSnapshot> {
    const live = new Set<PageSnapshot>();
    const addCmd = (cmd: Command) => {
      if (cmd instanceof PageOpsCommand) {
        for (const snap of cmd.getSnapshots()) {
          live.add(snap);
        }
      }
    };
    this.forEachLiveCommand((cmd) => addCmd(cmd));
    PageOpsCommand.forEachBaselineCommand((cmd) => addCmd(cmd));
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

  private syncCurrentDocHistory(): void {
    if (!this._currentDocId) return;
    if (this._undoStack.length === 0 && this._redoStack.length === 0) {
      this._docHistories.delete(this._currentDocId);
      return;
    }
    this._docHistories.set(this._currentDocId, {
      undoStack: [...this._undoStack],
      redoStack: [...this._redoStack]
    });
  }

  private bindCurrentDocIfUnbound(): void {
    if (this._currentDocId === null && store.activeDocument?.id) {
      this._currentDocId = store.activeDocument.id;
    }
  }

  private isNearTopSnapshot(snap: PageSnapshot): boolean {
    const topUndo = this._undoStack[this._undoStack.length - 1];
    if (topUndo instanceof PageOpsCommand && topUndo.getSnapshots()[0] === snap) {
      return true;
    }
    const topRedo = this._redoStack[this._redoStack.length - 1];
    if (topRedo instanceof PageOpsCommand && topRedo.getSnapshots()[1] === snap) {
      return true;
    }
    return false;
  }

  private prefetchNearTop(): void {
    if (this._ramBudgetBytes <= 0) return;
    const candidates: PageSnapshot[] = [];
    const topUndo = this._undoStack[this._undoStack.length - 1];
    if (topUndo instanceof PageOpsCommand) {
      candidates.push(topUndo.getSnapshots()[0]);
    }
    const topRedo = this._redoStack[this._redoStack.length - 1];
    if (topRedo instanceof PageOpsCommand) {
      candidates.push(topRedo.getSnapshots()[1]);
    }
    const targetDocId = this._currentDocId;
    for (const snap of candidates) {
      if (snap.bytes !== undefined || !snap.spillId) continue;
      if (typeof snap.byteLength === 'number' && snap.byteLength > this._ramBudgetBytes) {
        continue;
      }
      const spillId = snap.spillId;
      if (this._prefetchingSpills.has(spillId)) continue;
      this._prefetchingSpills.add(spillId);
      let fetchPromise: Promise<Uint8Array | null>;
      try {
        fetchPromise = Promise.resolve(getUndoSpillBytes(spillId));
      } catch {
        this._prefetchingSpills.delete(spillId);
        continue;
      }
      void fetchPromise
        .then((restored) => {
          if (
            restored &&
            this._ramBudgetBytes > 0 &&
            restored.byteLength <= this._ramBudgetBytes &&
            this._currentDocId === targetDocId &&
            snap.bytes === undefined &&
            snap.spillId === spillId &&
            this.isNearTopSnapshot(snap)
          ) {
            snap.bytes = restored;
            this.scheduleMemoryEnforce();
          }
        })
        .catch(() => {})
        .finally(() => {
          this._prefetchingSpills.delete(spillId);
        });
    }
  }

  public scheduleMemoryEnforce(): void {
    this._enforcePending = true;
    if (this._enforceRunning) return;
    this._enforceRunning = true;
    this._enforcePromise = this._enforcePromise
      .catch(() => {})
      .then(async () => {
        try {
          while (this._enforcePending) {
            this._enforcePending = false;
            await this.runMemoryEnforcePass();
          }
        } finally {
          this._enforceRunning = false;
        }
      });
  }

  public enforceMemoryBudget(): Promise<void> {
    this.scheduleMemoryEnforce();
    return this._enforcePromise;
  }

  private async runMemoryEnforcePass(): Promise<void> {
    const activeRefs = this.collectActiveBytesRefs();
    const liveAnnotationRefs = collectLiveAnnotationRefs();
    // Scope spill ownership strictly per (docId, Uint8Array) so closing one tab
    // (`deleteUndoSpillForDoc(docId)`) never deletes a spill blob needed by
    // another live tab that happened to share the same Uint8Array instance.
    interface SpillGroup {
      bytes: Uint8Array;
      docId: string;
      snapshots: PageSnapshot[];
    }
    const groups: SpillGroup[] = [];
    const byDocAndBuffer = new Map<string, Map<Uint8Array, SpillGroup>>();
    let detachedAnnotationBytes = 0;

    this.forEachLiveCommand((cmd, docId) => {
      if (cmd instanceof PageOpsCommand) {
        const [before, after] = cmd.getSnapshots();
        for (const snap of [after, before]) {
          const bytes = snap.bytes;
          if (!bytes || activeRefs.has(bytes)) continue;
          let docMap = byDocAndBuffer.get(docId);
          if (!docMap) {
            docMap = new Map();
            byDocAndBuffer.set(docId, docMap);
          }
          let entry = docMap.get(bytes);
          if (!entry) {
            entry = { bytes, docId, snapshots: [] };
            docMap.set(bytes, entry);
            groups.push(entry);
          }
          entry.snapshots.push(snap);
        }
      } else {
        const measurable = cmd as MeasurableCommand;
        if (typeof measurable.compactDetached === 'function') {
          measurable.compactDetached(liveAnnotationRefs);
        }
        detachedAnnotationBytes += estimateCommandBytes(cmd, liveAnnotationRefs);
      }
    });

    if (groups.length === 0) return;

    // Count each physical Uint8Array once against the RAM budget. If a physical
    // buffer exceeds the budget, spill every document's group referencing it so
    // the underlying ArrayBuffer can actually be freed, with each document
    // owning its own spill blob.
    let runningBytes = detachedAnnotationBytes;
    const countedBuffers = new Set<Uint8Array>();
    const keptBuffers = new Set<Uint8Array>();
    const toSpill: SpillGroup[] = [];
    for (const entry of groups) {
      if (keptBuffers.has(entry.bytes)) continue;
      if (!countedBuffers.has(entry.bytes)) {
        countedBuffers.add(entry.bytes);
        runningBytes += entry.bytes.byteLength;
        if (runningBytes <= this._ramBudgetBytes) {
          keptBuffers.add(entry.bytes);
          continue;
        }
      }
      toSpill.push(entry);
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

        const liveSnapshots = this.collectAllLiveSnapshots();
        const surviving = entry.snapshots.filter((s) => liveSnapshots.has(s));
        if (surviving.length === 0) {
          // Commands owning these snapshots were dropped (abandoned redo, stack
          // eviction, document close, or clear) while spilling was in flight.
          if (!this.collectAllLiveSpillIds().has(spillId)) {
            void deleteUndoSpillIds([spillId]);
          }
          continue;
        }

        if (this.collectActiveBytesRefs().has(entry.bytes)) {
          // Buffer became active again while spilling: keep bytes warm in RAM
          // and record spillId so the stored blob is tracked and pruned on drop.
          for (const snap of surviving) {
            if (snap.bytes === entry.bytes) {
              snap.spillId = spillId;
              snap.byteLength = entry.bytes.byteLength;
            }
          }
          continue;
        }

        for (const snap of surviving) {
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

  public getMemoryStats(): HistoryMemoryStats {
    const activeRefs = this.collectActiveBytesRefs();
    const liveAnnotationRefs = collectLiveAnnotationRefs();
    const seenRamBuffers = new Set<Uint8Array>();
    const seenSpillIds = new Set<string>();
    const trackedDocs = new Set<string>(this._docHistories.keys());
    if (this._currentDocId && (this._undoStack.length > 0 || this._redoStack.length > 0)) {
      trackedDocs.add(this._currentDocId);
    }

    let totalCommands = 0;
    let pageBytesInRam = 0;
    let pageBytesSpilled = 0;
    let estimatedAnnotationBytes = 0;

    this.forEachLiveCommand((cmd) => {
      totalCommands += 1;
      if (cmd instanceof PageOpsCommand) {
        for (const snap of cmd.getSnapshots()) {
          if (snap.bytes && !activeRefs.has(snap.bytes) && !seenRamBuffers.has(snap.bytes)) {
            seenRamBuffers.add(snap.bytes);
            pageBytesInRam += snap.bytes.byteLength;
          } else if (snap.bytes === undefined && snap.spillId && !seenSpillIds.has(snap.spillId)) {
            seenSpillIds.add(snap.spillId);
            pageBytesSpilled += snap.byteLength ?? 0;
          }
        }
        estimatedAnnotationBytes += cmd.estimateRetainedBytes(liveAnnotationRefs);
      } else {
        estimatedAnnotationBytes += estimateCommandBytes(cmd, liveAnnotationRefs);
      }
    });

    return {
      trackedDocCount: trackedDocs.size,
      activeUndoCount: this._undoStack.length,
      activeRedoCount: this._redoStack.length,
      totalCommands,
      pageBytesInRam,
      pageBytesSpilled,
      spilledBlobCount: seenSpillIds.size,
      estimatedAnnotationBytes
    };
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
      this.syncCurrentDocHistory();
    } else if (this._undoStack.length > 0 || this._redoStack.length > 0) {
      const orphaned = [...this._undoStack, ...this._redoStack];
      this._undoStack = [];
      this._redoStack = [];
      this.pruneUnusedSpills(orphaned);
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
    this.scheduleMemoryEnforce();
    store.notify();
  }

  public removeDocument(docId: string, closedDoc?: DocumentSession) {
    this._docHistories.delete(docId);
    const matchesCurrent =
      this._currentDocId === docId ||
      (this._currentDocId === null && store.activeDocument?.id === docId);
    if (matchesCurrent) {
      this._undoStack = [];
      this._redoStack = [];
      this._currentDocId = null;
    }
    PageOpsCommand.cancelRestoreForDoc(docId, closedDoc);
    void deleteUndoSpillForDoc(docId);
    if (this._docHistories.size > 0 || this._undoStack.length > 0 || this._redoStack.length > 0) {
      this.scheduleMemoryEnforce();
    }
  }

  /** @internal */
  public restoreHistoryBaseline(snapshot: RestoreHistorySnapshot): void {
    const { docId, undoStack, redoStack } = snapshot;
    let discarded: Command[] = [];
    if (this._currentDocId === docId) {
      discarded = [...this._undoStack, ...this._redoStack];
      this._undoStack = [...undoStack];
      this._redoStack = [...redoStack];
      this.syncCurrentDocHistory();
    } else {
      const existing = this._docHistories.get(docId);
      if (existing) {
        discarded = [...existing.undoStack, ...existing.redoStack];
      }
      if (undoStack.length === 0 && redoStack.length === 0) {
        this._docHistories.delete(docId);
      } else {
        this._docHistories.set(docId, {
          undoStack: [...undoStack],
          redoStack: [...redoStack]
        });
      }
    }
    if (discarded.length > 0) {
      this.pruneUnusedSpills(discarded);
    }
  }

  /** @internal */
  public notifyHistoryChanged(): void {
    this.notifyChanged();
  }

  /** @internal */
  public pruneBaselineSpills(snapshot: RestoreHistorySnapshot): void {
    const commands = [...snapshot.undoStack, ...snapshot.redoStack];
    if (commands.length > 0) {
      this.pruneUnusedSpills(commands);
    }
  }

  public isRestoringPages(doc: DocumentSession | null = store.activeDocument): boolean {
    return Boolean(doc && PageOpsCommand.pendingRestore(doc));
  }

  private commitCommand(
    command: Command,
    hint?: StoreChangeHint,
    cancelledBaselineHistory?: RestoreHistorySnapshot | null
  ): void {
    this.bindCurrentDocIfUnbound();
    const dropped: Command[] = [...this._redoStack];
    if (cancelledBaselineHistory) {
      dropped.push(
        ...cancelledBaselineHistory.undoStack,
        ...cancelledBaselineHistory.redoStack
      );
    }
    this._undoStack.push(command);
    this._redoStack = []; // Clear redo stack on new action
    if (this._undoStack.length > this._maxStackSize) {
      const shifted = this._undoStack.shift();
      if (shifted) dropped.push(shifted);
    }
    this.syncCurrentDocHistory();
    this.pruneUnusedSpills(dropped);
    this.scheduleMemoryEnforce();
    this.notifyChanged();
    store.notify(hint);
  }

  public execute(command: Command, hint?: StoreChangeHint): boolean {
    const doc = store.activeDocument;
    if (doc && PageOpsCommand.pendingRestore(doc)) {
      notifyRestoreFeedback(
        'Restoring document pages. Wait a moment before editing.',
        'info'
      );
      return false;
    }
    command.execute();
    this.commitCommand(command, hint);
    return true;
  }

  /**
   * Records a command whose effects are ALREADY applied to the document
   * (e.g. a whole eraser drag applied live point-by-point for 60fps
   * feedback). Pushes a single undo step without re-executing and notifies
   * once — instead of one history entry + full app re-render per pointermove
   * frame, which piled up hundreds of entries and lagged the whole editor.
   */
  public pushCommitted(command: Command, hint?: StoreChangeHint): boolean {
    const doc = store.activeDocument;
    let cancelledBaselineHistory: RestoreHistorySnapshot | null = null;
    if (doc && PageOpsCommand.pendingRestore(doc)) {
      if (command instanceof PageOpsCommand && command.hasCommittedBytesFor(doc)) {
        // The caller already replaced `doc.fileData` with fresh coherent bytes,
        // superseding the in-flight spilled restore.
        cancelledBaselineHistory = PageOpsCommand.cancelRestoreForDoc(doc.id, doc);
      } else {
        // An in-flight spilled page restore may still fail and roll the
        // document back to its pre-undo structure, so edits committed against
        // the speculative snapshot cannot be safely preserved. Revert the
        // already-applied mutation so it cannot vanish silently on rollback.
        command.undo();
        notifyRestoreFeedback(
          'Restoring document pages. Wait a moment before editing.',
          'info'
        );
        store.notify();
        return false;
      }
    }
    this.commitCommand(command, hint, cancelledBaselineHistory);
    return true;
  }

  public undo(): boolean {
    this.bindCurrentDocIfUnbound();
    const cmd = this._undoStack[this._undoStack.length - 1];
    if (!cmd) return false;
    const doc = store.activeDocument;
    const docId = this._currentDocId || doc?.id || null;
    if (doc && docId) {
      if (cmd instanceof PageOpsCommand && cmd.needsSpillRestore('undo')) {
        PageOpsCommand.prepareHistoryBaseline(doc, {
          docId,
          undoStack: [...this._undoStack],
          redoStack: [...this._redoStack]
        });
      } else {
        PageOpsCommand.attachHistoryBaselineIfMissing(doc, {
          docId,
          undoStack: [...this._undoStack],
          redoStack: [...this._redoStack]
        });
      }
    }
    this._undoStack.pop();
    try {
      cmd.undo();
    } finally {
      PageOpsCommand.clearStagedHistoryBaseline();
    }
    this._redoStack.push(cmd);
    this.syncCurrentDocHistory();
    this.prefetchNearTop();
    this.scheduleMemoryEnforce();
    this.notifyChanged();
    store.notify();
    return true;
  }

  public redo(): boolean {
    this.bindCurrentDocIfUnbound();
    const cmd = this._redoStack[this._redoStack.length - 1];
    if (!cmd) return false;
    const doc = store.activeDocument;
    const docId = this._currentDocId || doc?.id || null;
    if (doc && docId) {
      if (cmd instanceof PageOpsCommand && cmd.needsSpillRestore('redo')) {
        PageOpsCommand.prepareHistoryBaseline(doc, {
          docId,
          undoStack: [...this._undoStack],
          redoStack: [...this._redoStack]
        });
      } else {
        PageOpsCommand.attachHistoryBaselineIfMissing(doc, {
          docId,
          undoStack: [...this._undoStack],
          redoStack: [...this._redoStack]
        });
      }
    }
    this._redoStack.pop();
    try {
      cmd.execute();
    } finally {
      PageOpsCommand.clearStagedHistoryBaseline();
    }
    this._undoStack.push(cmd);
    this.syncCurrentDocHistory();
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
    PageOpsCommand.cancelAllRestores();
    void clearAllUndoSpill();
  }
}

export const history = new HistoryManager();

/**
 * Command Helpers for Annotation Operations
 */

export class AddAnnotationCommand implements MeasurableCommand {
  id: string = Math.random().toString(36).substring(2, 9);
  description: string;
  timestamp: number = Date.now();
  private annotationId: string;
  private liveAnnotation: Annotation | null;
  private packedAnnotation: PackedAnnotation | null = null;

  constructor(
    private pageIndex: number,
    annotation: Annotation
  ) {
    this.annotationId = annotation.id;
    this.liveAnnotation = annotation;
    this.description = `Add ${annotation.type} to page ${pageIndex + 1}`;
  }

  execute(): void {
    const doc = store.activeDocument;
    if (!doc) return;
    if (!doc.annotations[this.pageIndex]) {
      doc.annotations[this.pageIndex] = [];
    }
    if (!this.liveAnnotation && this.packedAnnotation) {
      this.liveAnnotation = unpackAnnotation(this.packedAnnotation);
      this.packedAnnotation = null;
    }
    if (this.liveAnnotation) {
      doc.annotations[this.pageIndex].push(this.liveAnnotation);
    }
    doc.lastModifiedAt = Date.now();
  }

  undo(): void {
    const doc = store.activeDocument;
    if (!doc || !doc.annotations[this.pageIndex]) return;
    doc.annotations[this.pageIndex] = doc.annotations[this.pageIndex].filter(
      a => a.id !== this.annotationId
    );
    if (this.liveAnnotation) {
      const packed = packAnnotationIfLarge(this.liveAnnotation);
      if (isPackedAnnotation(packed)) {
        this.packedAnnotation = packed;
        this.liveAnnotation = null;
      }
    }
    doc.lastModifiedAt = Date.now();
  }

  compactDetached(liveAnnotationRefs: ReadonlySet<Annotation>): void {
    if (this.liveAnnotation && !liveAnnotationRefs.has(this.liveAnnotation)) {
      const packed = packAnnotationIfLarge(this.liveAnnotation);
      if (isPackedAnnotation(packed)) {
        this.packedAnnotation = packed;
        this.liveAnnotation = null;
      }
    }
  }

  estimateRetainedBytes(liveAnnotationRefs: ReadonlySet<Annotation>): number {
    if (this.packedAnnotation) return estimateAnnotationBytes(this.packedAnnotation);
    if (!this.liveAnnotation || liveAnnotationRefs.has(this.liveAnnotation)) return 64;
    return estimateAnnotationBytes(this.liveAnnotation);
  }
}

export class DeleteAnnotationsCommand implements MeasurableCommand {
  id: string = Math.random().toString(36).substring(2, 9);
  description: string;
  timestamp: number = Date.now();
  private deletedIds: string[];
  private storedAnnotations: Array<PackedAnnotation | Annotation>;

  constructor(
    private pageIndex: number,
    deletedAnnotations: Annotation[]
  ) {
    this.deletedIds = deletedAnnotations.map(a => a.id);
    this.storedAnnotations = deletedAnnotations.map(a => {
      const packed = packAnnotationIfLarge(a);
      return isPackedAnnotation(packed) ? packed : a;
    });
    this.description = `Delete ${deletedAnnotations.length} annotation(s) on page ${pageIndex + 1}`;
  }

  execute(): void {
    const doc = store.activeDocument;
    if (!doc || !doc.annotations[this.pageIndex]) return;
    const deletedSet = new Set(this.deletedIds);
    doc.annotations[this.pageIndex] = doc.annotations[this.pageIndex].filter(
      a => !deletedSet.has(a.id)
    );
    // Re-pack any annotations that were unpacked during a prior undo.
    for (let i = 0; i < this.storedAnnotations.length; i++) {
      const entry = this.storedAnnotations[i];
      if (!isPackedAnnotation(entry)) {
        const packed = packAnnotationIfLarge(entry);
        if (isPackedAnnotation(packed)) {
          this.storedAnnotations[i] = packed;
        }
      }
    }
    doc.lastModifiedAt = Date.now();
  }

  undo(): void {
    const doc = store.activeDocument;
    if (!doc) return;
    if (!doc.annotations[this.pageIndex]) {
      doc.annotations[this.pageIndex] = [];
    }
    for (let i = 0; i < this.storedAnnotations.length; i++) {
      const entry = this.storedAnnotations[i];
      const restored = isPackedAnnotation(entry) ? unpackAnnotation(entry) : entry;
      this.storedAnnotations[i] = restored;
      doc.annotations[this.pageIndex].push(restored);
    }
    doc.lastModifiedAt = Date.now();
  }

  compactDetached(liveAnnotationRefs: ReadonlySet<Annotation>): void {
    for (let i = 0; i < this.storedAnnotations.length; i++) {
      const entry = this.storedAnnotations[i];
      if (!isPackedAnnotation(entry) && !liveAnnotationRefs.has(entry)) {
        const packed = packAnnotationIfLarge(entry);
        if (isPackedAnnotation(packed)) {
          this.storedAnnotations[i] = packed;
        }
      }
    }
  }

  estimateRetainedBytes(liveAnnotationRefs: ReadonlySet<Annotation>): number {
    let bytes = 64 + this.deletedIds.length * 24;
    for (const entry of this.storedAnnotations) {
      if (!isPackedAnnotation(entry) && liveAnnotationRefs.has(entry)) continue;
      bytes += estimateAnnotationBytes(entry);
    }
    return bytes;
  }
}

export class ReplaceAnnotationsCommand implements MeasurableCommand {
  id: string = Math.random().toString(36).substring(2, 9);
  description: string = 'Pixel/Segment Erase';
  timestamp: number = Date.now();
  private removeIds: string[];
  private addIds: string[];
  private storedRemoved: Array<PackedAnnotation | Annotation>;
  private storedAdded: Array<PackedAnnotation | Annotation>;

  constructor(
    private pageIndex: number,
    toRemove: Annotation[],
    toAdd: Annotation[]
  ) {
    this.removeIds = toRemove.map(a => a.id);
    this.addIds = toAdd.map(a => a.id);
    this.storedRemoved = toRemove.map(a => {
      const packed = packAnnotationIfLarge(a);
      return isPackedAnnotation(packed) ? packed : a;
    });
    this.storedAdded = toAdd.slice();
  }

  execute(): void {
    const doc = store.activeDocument;
    if (!doc) return;
    if (!doc.annotations[this.pageIndex]) doc.annotations[this.pageIndex] = [];
    const removeSet = new Set(this.removeIds);
    const restoredAdded: Annotation[] = [];
    for (let i = 0; i < this.storedAdded.length; i++) {
      const entry = this.storedAdded[i];
      const ann = isPackedAnnotation(entry) ? unpackAnnotation(entry) : entry;
      this.storedAdded[i] = ann;
      restoredAdded.push(ann);
    }
    doc.annotations[this.pageIndex] = doc.annotations[this.pageIndex]
      .filter(a => !removeSet.has(a.id))
      .concat(restoredAdded);
    for (let i = 0; i < this.storedRemoved.length; i++) {
      const entry = this.storedRemoved[i];
      if (!isPackedAnnotation(entry)) {
        const packed = packAnnotationIfLarge(entry);
        if (isPackedAnnotation(packed)) this.storedRemoved[i] = packed;
      }
    }
    doc.lastModifiedAt = Date.now();
  }

  undo(): void {
    const doc = store.activeDocument;
    if (!doc || !doc.annotations[this.pageIndex]) return;
    const addedSet = new Set(this.addIds);
    const restoredRemoved: Annotation[] = [];
    for (let i = 0; i < this.storedRemoved.length; i++) {
      const entry = this.storedRemoved[i];
      const ann = isPackedAnnotation(entry) ? unpackAnnotation(entry) : entry;
      this.storedRemoved[i] = ann;
      restoredRemoved.push(ann);
    }
    doc.annotations[this.pageIndex] = doc.annotations[this.pageIndex]
      .filter(a => !addedSet.has(a.id))
      .concat(restoredRemoved);
    for (let i = 0; i < this.storedAdded.length; i++) {
      const entry = this.storedAdded[i];
      if (!isPackedAnnotation(entry)) {
        const packed = packAnnotationIfLarge(entry);
        if (isPackedAnnotation(packed)) this.storedAdded[i] = packed;
      }
    }
    doc.lastModifiedAt = Date.now();
  }

  compactDetached(liveAnnotationRefs: ReadonlySet<Annotation>): void {
    for (const list of [this.storedRemoved, this.storedAdded]) {
      for (let i = 0; i < list.length; i++) {
        const entry = list[i];
        if (!isPackedAnnotation(entry) && !liveAnnotationRefs.has(entry)) {
          const packed = packAnnotationIfLarge(entry);
          if (isPackedAnnotation(packed)) {
            list[i] = packed;
          }
        }
      }
    }
  }

  estimateRetainedBytes(liveAnnotationRefs: ReadonlySet<Annotation>): number {
    let bytes = 96 + (this.removeIds.length + this.addIds.length) * 24;
    for (const entry of this.storedRemoved) {
      if (!isPackedAnnotation(entry) && liveAnnotationRefs.has(entry)) continue;
      bytes += estimateAnnotationBytes(entry);
    }
    for (const entry of this.storedAdded) {
      if (!isPackedAnnotation(entry) && liveAnnotationRefs.has(entry)) continue;
      bytes += estimateAnnotationBytes(entry);
    }
    return bytes;
  }
}

type CompactModifyEntry =
  | { readonly kind: 'sticky'; readonly id: string; readonly delta: StickyNoteDelta }
  | { readonly kind: 'fields'; readonly id: string; readonly delta: AnnotationFieldDelta }
  | {
      readonly kind: 'full';
      readonly id: string;
      readonly prev: PackedAnnotation | Annotation;
      readonly next: PackedAnnotation | Annotation;
    };

function buildCompactModifyEntry(prev: Annotation, next: Annotation): CompactModifyEntry {
  if (prev.id === next.id && prev.type === next.type) {
    if (prev.type === 'sticky-note' && next.type === 'sticky-note') {
      return {
        kind: 'sticky',
        id: next.id,
        delta: buildStickyNoteDelta(prev, next)
      };
    }
    return {
      kind: 'fields',
      id: next.id,
      delta: buildAnnotationFieldDelta(prev, next)
    };
  }
  const packedPrev = packAnnotationIfLarge(prev);
  const packedNext = packAnnotationIfLarge(next);
  return {
    kind: 'full',
    id: next.id,
    prev: isPackedAnnotation(packedPrev) ? packedPrev : prev,
    next: isPackedAnnotation(packedNext) ? packedNext : next
  };
}

function applyCompactModifyEntry(
  current: Annotation,
  entry: CompactModifyEntry,
  direction: 'forward' | 'backward'
): Annotation {
  if (entry.kind === 'sticky') {
    if (current.type === 'sticky-note') {
      return applyStickyNoteDelta(current as StickyNoteAnnotation, entry.delta, direction);
    }
    return current;
  }
  if (entry.kind === 'fields') {
    return applyAnnotationFieldDelta(current, entry.delta, direction);
  }
  const target = direction === 'forward' ? entry.next : entry.prev;
  const restored = isPackedAnnotation(target) ? unpackAnnotation(target) : target;
  return { ...restored, updatedAt: Date.now() };
}

function estimateCompactModifyEntryBytes(
  entry: CompactModifyEntry,
  liveAnnotationRefs: ReadonlySet<Annotation>
): number {
  if (entry.kind === 'sticky') return estimateStickyNoteDeltaBytes(entry.delta);
  if (entry.kind === 'fields') return estimateAnnotationFieldDeltaBytes(entry.delta);
  let bytes = 64;
  if (isPackedAnnotation(entry.prev) || !liveAnnotationRefs.has(entry.prev)) {
    bytes += estimateAnnotationBytes(entry.prev);
  }
  if (isPackedAnnotation(entry.next) || !liveAnnotationRefs.has(entry.next)) {
    bytes += estimateAnnotationBytes(entry.next);
  }
  return bytes;
}

/**
 * Multi-annotation variant: one undo step for drag-move / handle-resize of a
 * whole selection (per-annotation commands would need one undo per element).
 */
export class BulkModifyCommand implements MeasurableCommand {
  id: string = Math.random().toString(36).substring(2, 9);
  description: string;
  timestamp: number = Date.now();
  private entries: CompactModifyEntry[];

  constructor(
    private pageIndex: number,
    pairs: Array<{ prev: Annotation; next: Annotation }>
  ) {
    this.entries = pairs.map((p) => buildCompactModifyEntry(p.prev, p.next));
    this.description = `Transform ${pairs.length} annotation(s) on page ${pageIndex + 1}`;
  }

  execute(): void {
    this.applyDirection('forward');
  }

  undo(): void {
    this.applyDirection('backward');
  }

  private applyDirection(direction: 'forward' | 'backward'): void {
    const doc = store.activeDocument;
    if (!doc || !doc.annotations[this.pageIndex]) return;
    const byId = new Map<string, CompactModifyEntry>();
    for (const entry of this.entries) {
      byId.set(entry.id, entry);
    }
    doc.annotations[this.pageIndex] = doc.annotations[this.pageIndex].map((a) => {
      const entry = byId.get(a.id);
      return entry ? applyCompactModifyEntry(a, entry, direction) : a;
    });
    doc.lastModifiedAt = Date.now();
  }

  estimateRetainedBytes(liveAnnotationRefs: ReadonlySet<Annotation>): number {
    let bytes = 64;
    for (const entry of this.entries) {
      bytes += estimateCompactModifyEntryBytes(entry, liveAnnotationRefs);
    }
    return bytes;
  }
}

export class BulkAddAnnotationsCommand implements MeasurableCommand {
  id: string = Math.random().toString(36).substring(2, 9);
  timestamp: number = Date.now();
  description: string;
  private addedIds: string[];
  private storedAnnotations: Array<PackedAnnotation | Annotation>;

  constructor(
    private pageIndex: number,
    annotations: Annotation[],
    description?: string
  ) {
    this.addedIds = annotations.map(a => a.id);
    this.storedAnnotations = annotations.slice();
    this.description = description ?? `Paste ${annotations.length} annotation(s) on page ${pageIndex + 1}`;
  }

  execute(): void {
    const doc = store.activeDocument;
    if (!doc) return;
    if (!doc.annotations[this.pageIndex]) {
      doc.annotations[this.pageIndex] = [];
    }
    for (let i = 0; i < this.storedAnnotations.length; i++) {
      const entry = this.storedAnnotations[i];
      const ann = isPackedAnnotation(entry) ? unpackAnnotation(entry) : entry;
      this.storedAnnotations[i] = ann;
      doc.annotations[this.pageIndex].push(ann);
    }
    doc.lastModifiedAt = Date.now();
  }

  undo(): void {
    const doc = store.activeDocument;
    if (!doc || !doc.annotations[this.pageIndex]) return;
    const addedSet = new Set(this.addedIds);
    doc.annotations[this.pageIndex] = doc.annotations[this.pageIndex].filter(
      a => !addedSet.has(a.id)
    );
    for (let i = 0; i < this.storedAnnotations.length; i++) {
      const entry = this.storedAnnotations[i];
      if (!isPackedAnnotation(entry)) {
        const packed = packAnnotationIfLarge(entry);
        if (isPackedAnnotation(packed)) {
          this.storedAnnotations[i] = packed;
        }
      }
    }
    doc.lastModifiedAt = Date.now();
  }

  compactDetached(liveAnnotationRefs: ReadonlySet<Annotation>): void {
    for (let i = 0; i < this.storedAnnotations.length; i++) {
      const entry = this.storedAnnotations[i];
      if (!isPackedAnnotation(entry) && !liveAnnotationRefs.has(entry)) {
        const packed = packAnnotationIfLarge(entry);
        if (isPackedAnnotation(packed)) {
          this.storedAnnotations[i] = packed;
        }
      }
    }
  }

  estimateRetainedBytes(liveAnnotationRefs: ReadonlySet<Annotation>): number {
    let bytes = 64 + this.addedIds.length * 24;
    for (const entry of this.storedAnnotations) {
      if (!isPackedAnnotation(entry) && liveAnnotationRefs.has(entry)) continue;
      bytes += estimateAnnotationBytes(entry);
    }
    return bytes;
  }
}

export class ReorderAnnotationsCommand implements MeasurableCommand {
  id: string = Math.random().toString(36).substring(2, 9);
  timestamp: number = Date.now();
  description: string;
  private beforeIds: string[] | null = null;
  private afterIds: string[] | null = null;
  private fallbackBefore: Annotation[] | null = null;
  private fallbackAfter: Annotation[] | null = null;

  constructor(
    private pageIndex: number,
    before: Annotation[],
    after: Annotation[],
    description?: string
  ) {
    this.description = description ?? `Reorder ${after.length} annotation(s) on page ${pageIndex + 1}`;
    if (this.isCleanIdPermutation(before, after)) {
      this.beforeIds = before.map(a => a.id);
      this.afterIds = after.map(a => a.id);
    } else {
      this.fallbackBefore = before.slice();
      this.fallbackAfter = after.slice();
    }
  }

  private isCleanIdPermutation(before: Annotation[], after: Annotation[]): boolean {
    if (before.length !== after.length) return false;
    const seen = new Set<string>();
    for (let i = 0; i < before.length; i++) {
      const id = before[i]?.id;
      if (!id || seen.has(id)) return false;
      seen.add(id);
    }
    for (let i = 0; i < after.length; i++) {
      const id = after[i]?.id;
      if (!id || !seen.delete(id)) return false;
    }
    return seen.size === 0;
  }

  private applyIds(orderIds: string[]): void {
    const doc = store.activeDocument;
    if (!doc) return;
    const live = doc.annotations[this.pageIndex] || [];
    const byId = new Map<string, Annotation>();
    for (let i = 0; i < live.length; i++) {
      byId.set(live[i].id, live[i]);
    }
    const reordered: Annotation[] = [];
    const placed = new Set<string>();
    for (let i = 0; i < orderIds.length; i++) {
      const ann = byId.get(orderIds[i]);
      if (ann && !placed.has(ann.id)) {
        reordered.push({ ...ann });
        placed.add(ann.id);
      }
    }
    for (let i = 0; i < live.length; i++) {
      if (!placed.has(live[i].id)) {
        reordered.push({ ...live[i] });
      }
    }
    doc.annotations[this.pageIndex] = reordered;
    doc.lastModifiedAt = Date.now();
  }

  private applyFallback(order: Annotation[]): void {
    const doc = store.activeDocument;
    if (!doc) return;
    doc.annotations[this.pageIndex] = order.map(a => ({ ...a }));
    doc.lastModifiedAt = Date.now();
  }

  execute(): void {
    if (this.afterIds) this.applyIds(this.afterIds);
    else if (this.fallbackAfter) this.applyFallback(this.fallbackAfter);
  }

  undo(): void {
    if (this.beforeIds) this.applyIds(this.beforeIds);
    else if (this.fallbackBefore) this.applyFallback(this.fallbackBefore);
  }

  estimateRetainedBytes(liveAnnotationRefs: ReadonlySet<Annotation>): number {
    if (this.beforeIds && this.afterIds) {
      return 64 + (this.beforeIds.length + this.afterIds.length) * 32;
    }
    let bytes = 64;
    for (const list of [this.fallbackBefore, this.fallbackAfter]) {
      if (!list) continue;
      for (const ann of list) {
        if (!liveAnnotationRefs.has(ann)) bytes += estimateAnnotationBytes(ann);
      }
    }
    return bytes;
  }
}

export class ModifyAnnotationCommand implements MeasurableCommand {
  id: string = Math.random().toString(36).substring(2, 9);
  description: string;
  timestamp: number = Date.now();
  private entry: CompactModifyEntry;

  constructor(
    private pageIndex: number,
    previousState: Annotation,
    newState: Annotation
  ) {
    this.description = `Modify ${newState.type}`;
    this.entry = buildCompactModifyEntry(previousState, newState);
  }

  execute(): void {
    this.applyDirection('forward');
  }

  undo(): void {
    this.applyDirection('backward');
  }

  private applyDirection(direction: 'forward' | 'backward'): void {
    const doc = store.activeDocument;
    if (!doc || !doc.annotations[this.pageIndex]) return;
    const idx = doc.annotations[this.pageIndex].findIndex(a => a.id === this.entry.id);
    if (idx !== -1) {
      doc.annotations[this.pageIndex][idx] = applyCompactModifyEntry(
        doc.annotations[this.pageIndex][idx],
        this.entry,
        direction
      );
      doc.lastModifiedAt = Date.now();
    }
  }

  estimateRetainedBytes(liveAnnotationRefs: ReadonlySet<Annotation>): number {
    return estimateCompactModifyEntryBytes(this.entry, liveAnnotationRefs);
  }
}

function pagesEqual(a: readonly PageInfo[], b: readonly PageInfo[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const pa = a[i];
    const pb = b[i];
    if (
      pa.pageIndex !== pb.pageIndex ||
      pa.pageNumber !== pb.pageNumber ||
      pa.width !== pb.width ||
      pa.height !== pb.height ||
      pa.originalWidth !== pb.originalWidth ||
      pa.originalHeight !== pb.originalHeight ||
      pa.rotation !== pb.rotation
    ) {
      return false;
    }
  }
  return true;
}

function annotationMapsEqualShallow(
  a: Record<number, Annotation[]>,
  b: Record<number, Annotation[]>
): boolean {
  if (a === b) return true;
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  for (let i = 0; i < keysA.length; i++) {
    const k = Number(keysA[i]);
    const listA = a[k];
    const listB = b[k];
    if (!listB || listA.length !== listB.length) return false;
    for (let j = 0; j < listA.length; j++) {
      if (!annotationShallowEqual(listA[j], listB[j])) return false;
    }
  }
  return true;
}

function isRotationOnlyPair(before: PageSnapshot, after: PageSnapshot): boolean {
  if (before.bytes !== undefined || before.spillId !== undefined) return false;
  if (after.bytes !== undefined || after.spillId !== undefined) return false;
  if (before.pageCount !== after.pageCount) return false;
  if (!pagesEqual(before.pages, after.pages)) return false;
  if (!annotationMapsEqualShallow(before.annotations, after.annotations)) return false;
  if (!plainValueEqual(before.layers, after.layers)) return false;
  if (!plainValueEqual(before.bookmarks, after.bookmarks)) return false;
  if (!plainValueEqual(before.userBookmarks, after.userBookmarks)) return false;
  return true;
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
interface RestoreHistorySnapshot {
  docId: string;
  undoStack: Command[];
  redoStack: Command[];
}

interface RestoreBaseline {
  doc: DocumentSession;
  docId: string;
  fileData: Uint8Array | undefined;
  incrementalDeltas: Uint8Array[] | undefined;
  snapshot: PageSnapshot;
  selectedPageIndices: number[];
  lastModifiedAt: number;
  history: RestoreHistorySnapshot | null;
}

export class PageOpsCommand implements MeasurableCommand {
  // Page records are restored synchronously, but large PDF buffers can
  // still be in IndexedDB. Never export the previous bytes with new records.
  private static restores = new WeakMap<DocumentSession, Promise<boolean>>();
  // Global monotonic generation counter + per-docId active generation to
  // invalidate superseded or cancelled restores without ID-reuse collisions.
  private static nextRestoreGen = 0;
  private static restoreGenByDocId = new Map<string, number>();
  // Coherent pre-restore baseline held only while a spilled restore is in flight.
  private static rollbackBaselinesByDocId = new Map<string, RestoreBaseline>();
  // Transient history snapshot staged synchronously by HistoryManager right
  // before invoking a command that starts a spilled restore.
  private static stagedHistoryBaseline: { doc: DocumentSession; history: RestoreHistorySnapshot } | null = null;

  static pendingRestore(doc: DocumentSession): Promise<boolean> | undefined {
    return this.restores.get(doc);
  }

  /** @internal */
  static prepareHistoryBaseline(doc: DocumentSession, historySnapshot: RestoreHistorySnapshot): void {
    const existing = this.rollbackBaselinesByDocId.get(doc.id);
    if (existing && existing.doc === doc) {
      if (!existing.history) {
        existing.history = historySnapshot;
      }
      return;
    }
    this.stagedHistoryBaseline = { doc, history: historySnapshot };
  }

  /** @internal */
  static attachHistoryBaselineIfMissing(doc: DocumentSession, historySnapshot: RestoreHistorySnapshot): void {
    const existing = this.rollbackBaselinesByDocId.get(doc.id);
    if (existing && existing.doc === doc && !existing.history) {
      existing.history = historySnapshot;
    }
  }

  /** @internal */
  static clearStagedHistoryBaseline(): void {
    this.stagedHistoryBaseline = null;
  }

  /** @internal */
  static forEachBaselineCommand(fn: (cmd: Command, docId: string) => void): void {
    for (const baseline of this.rollbackBaselinesByDocId.values()) {
      const h = baseline.history;
      if (!h) continue;
      for (let i = h.undoStack.length - 1; i >= 0; i--) {
        fn(h.undoStack[i], h.docId);
      }
      for (let i = h.redoStack.length - 1; i >= 0; i--) {
        fn(h.redoStack[i], h.docId);
      }
    }
  }

  static cancelRestoreForDoc(docId: string, doc?: DocumentSession): RestoreHistorySnapshot | null {
    this.restoreGenByDocId.delete(docId);
    const baseline = this.rollbackBaselinesByDocId.get(docId);
    let baselineHistory: RestoreHistorySnapshot | null = null;
    if (baseline) {
      baselineHistory = baseline.history;
      this.restores.delete(baseline.doc);
      this.rollbackBaselinesByDocId.delete(docId);
    }
    if (doc) this.restores.delete(doc);
    const active = store.activeDocument;
    if (active && active.id === docId) {
      this.restores.delete(active);
    }
    if (this.stagedHistoryBaseline?.history.docId === docId) {
      this.stagedHistoryBaseline = null;
    }
    return baselineHistory;
  }

  static cancelAllRestores(): void {
    this.restoreGenByDocId.clear();
    for (const baseline of this.rollbackBaselinesByDocId.values()) {
      this.restores.delete(baseline.doc);
    }
    this.rollbackBaselinesByDocId.clear();
    this.stagedHistoryBaseline = null;
    for (const doc of store.openDocuments.values()) {
      this.restores.delete(doc);
    }
    if (store.activeDocument) {
      this.restores.delete(store.activeDocument);
    }
  }

  id: string = Math.random().toString(36).substring(2, 9);
  description: string;
  timestamp: number = Date.now();
  private _before: PageSnapshot;
  private _after: PageSnapshot;
  private _rotationOnly: boolean;

  /** End indices that should stay selected after the operation, per direction. */
  constructor(
    description: string,
    before: PageSnapshot,
    after: PageSnapshot
  ) {
    this.description = description;
    this._rotationOnly = isRotationOnlyPair(before, after);
    if (this._rotationOnly) {
      // Rotation-only page ops never alter pages, annotations, layers, or
      // bookmarks; drop those redundant snapshot maps so rotations never pin
      // deleted annotations or duplicate records across undo history.
      this._before = {
        bytes: undefined,
        pages: [],
        pageCount: before.pageCount,
        annotations: {},
        layers: {},
        rotations: { ...before.rotations },
        bookmarks: [],
        activePageIndex: before.activePageIndex
      };
      this._after = {
        bytes: undefined,
        pages: [],
        pageCount: after.pageCount,
        annotations: {},
        layers: {},
        rotations: { ...after.rotations },
        bookmarks: [],
        activePageIndex: after.activePageIndex
      };
    } else {
      this._before = before;
      this._after = after;
    }
  }

  public getSnapshots(): [PageSnapshot, PageSnapshot] {
    return [this._before, this._after];
  }

  /** @internal */
  public needsSpillRestore(direction: 'undo' | 'redo'): boolean {
    if (this._rotationOnly) return false;
    const snap = direction === 'undo' ? this._before : this._after;
    return snap.bytes === undefined && Boolean(snap.spillId);
  }

  /** @internal */
  public hasCommittedBytesFor(doc: DocumentSession): boolean {
    return !this._rotationOnly && this._after.bytes !== undefined && doc.fileData === this._after.bytes;
  }

  execute(): void {
    this.apply(this._after);
  }

  undo(): void {
    this.apply(this._before);
  }

  estimateRetainedBytes(liveAnnotationRefs: ReadonlySet<Annotation>): number {
    if (this._rotationOnly) return 128;
    const liveHeavyRefs = new Set<unknown>();
    for (const liveAnn of liveAnnotationRefs) {
      if (liveAnn.type === 'sticky-note' && Array.isArray(liveAnn.strokes)) {
        for (const s of liveAnn.strokes) liveHeavyRefs.add(s);
      } else {
        const pts = (liveAnn as { points?: unknown }).points;
        if (pts) liveHeavyRefs.add(pts);
      }
    }
    const seenAnns = new Set<Annotation>();
    const seenHeavy = new Set<unknown>();
    let bytes = 256;
    for (const snap of [this._before, this._after]) {
      for (const list of Object.values(snap.annotations)) {
        if (!Array.isArray(list)) continue;
        for (let i = 0; i < list.length; i++) {
          const ann = list[i];
          if (liveAnnotationRefs.has(ann) || seenAnns.has(ann)) continue;
          seenAnns.add(ann);
          if (ann.type === 'sticky-note') {
            bytes += 160;
            if (Array.isArray(ann.strokes)) {
              for (const s of ann.strokes) {
                if (liveHeavyRefs.has(s) || seenHeavy.has(s)) continue;
                seenHeavy.add(s);
                bytes += estimateStoredStrokeBytes(s);
              }
            }
            if (Array.isArray(ann.items)) {
              for (const it of ann.items) {
                if (!liveAnnotationRefs.has(it) && !seenAnns.has(it)) {
                  seenAnns.add(it);
                  bytes += estimateAnnotationBytes(it);
                }
              }
            }
          } else {
            const pts = (ann as { points?: unknown }).points;
            if (pts && (liveHeavyRefs.has(pts) || seenHeavy.has(pts))) {
              bytes += 160;
            } else {
              if (pts) seenHeavy.add(pts);
              bytes += estimateAnnotationBytes(ann);
            }
          }
        }
      }
    }
    return bytes;
  }

  private apply(snapshot: PageSnapshot): void {
    const doc = store.activeDocument;
    if (!doc) return;

    if (this._rotationOnly) {
      const rotations = store.pageRotations;
      for (const key of Object.keys(rotations)) delete rotations[Number(key)];
      for (const key of Object.keys(snapshot.rotations)) {
        rotations[Number(key)] = snapshot.rotations[Number(key)];
      }
      doc.activePageIndex = Math.max(0, Math.min(doc.pageCount - 1, snapshot.activePageIndex));
      doc.lastModifiedAt = Date.now();
      store.setActivePageIndex(doc.activePageIndex);
      store.setSelectedPageIndices(
        [...store.selectedPageIndices].filter(i => i < doc.pageCount)
      );
      if (!PageOpsCommand.pendingRestore(doc)) notifyPageStructureChanged(doc);
      return;
    }

    // Rotation-only snapshots still depend on the previous page restore.
    if (snapshot.bytes !== undefined) {
      const prevBaseline = PageOpsCommand.rollbackBaselinesByDocId.get(doc.id);
      PageOpsCommand.restores.delete(doc);
      PageOpsCommand.restoreGenByDocId.delete(doc.id);
      if (prevBaseline && prevBaseline.doc === doc) {
        PageOpsCommand.rollbackBaselinesByDocId.delete(doc.id);
        if (prevBaseline.history) {
          history.pruneBaselineSpills(prevBaseline.history);
        }
      }
    } else if (snapshot.spillId) {
      // Capture the last coherent document state before the first speculative
      // spilled restore mutates page metadata. Rapid consecutive undos/redos
      // keep that original baseline so failure rolls all the way back to the
      // last valid coherent state.
      const existingBaseline = PageOpsCommand.rollbackBaselinesByDocId.get(doc.id);
      const staged =
        PageOpsCommand.stagedHistoryBaseline?.doc === doc
          ? PageOpsCommand.stagedHistoryBaseline.history
          : null;
      PageOpsCommand.stagedHistoryBaseline = null;

      if (!existingBaseline || existingBaseline.doc !== doc) {
        PageOpsCommand.rollbackBaselinesByDocId.set(doc.id, {
          doc,
          docId: doc.id,
          fileData: doc.fileData,
          incrementalDeltas: doc.incrementalDeltas ? doc.incrementalDeltas.slice() : undefined,
          snapshot: capturePageSnapshot(doc, store.pageRotations, { omitBytes: true }),
          selectedPageIndices: [...store.selectedPageIndices],
          lastModifiedAt: doc.lastModifiedAt,
          history: staged
        });
      } else if (!existingBaseline.history && staged) {
        existingBaseline.history = staged;
      }

      const gen = ++PageOpsCommand.nextRestoreGen;
      PageOpsCommand.restoreGenByDocId.set(doc.id, gen);

      const isStillCurrent = (): boolean =>
        PageOpsCommand.pendingRestore(doc) === restore &&
        PageOpsCommand.restoreGenByDocId.get(doc.id) === gen;

      const isDocLive = (): boolean =>
        store.activeDocument === doc || store.openDocuments.get(doc.id) === doc;

      const clearRestoreState = (): RestoreBaseline | undefined => {
        PageOpsCommand.restores.delete(doc);
        if (PageOpsCommand.restoreGenByDocId.get(doc.id) === gen) {
          PageOpsCommand.restoreGenByDocId.delete(doc.id);
        }
        const baseline = PageOpsCommand.rollbackBaselinesByDocId.get(doc.id);
        if (baseline && baseline.doc === doc) {
          PageOpsCommand.rollbackBaselinesByDocId.delete(doc.id);
          return baseline;
        }
        return undefined;
      };

      const rollbackOnFailure = (): false => {
        if (!isStillCurrent()) return false;
        const baseline = clearRestoreState();
        if (!isDocLive()) {
          if (baseline?.history) history.pruneBaselineSpills(baseline.history);
          return false;
        }
        if (baseline && doc.fileData === baseline.fileData) {
          const isActive = store.activeDocument === doc;
          if (isActive) {
            applyPageSnapshot(doc, store.pageRotations, baseline.snapshot);
            const normalized = normalizePageRotations(store.pageRotations);
            if (normalized) doc.pageRotations = { ...normalized };
            else delete doc.pageRotations;
          } else {
            const bgRotations: Record<number, number> = {};
            applyPageSnapshot(doc, bgRotations, baseline.snapshot);
            store.setPageRotationsForDoc(doc.id, bgRotations);
          }
          doc.fileData = baseline.fileData;
          doc.incrementalDeltas = baseline.incrementalDeltas
            ? baseline.incrementalDeltas.slice()
            : undefined;
          doc.lastModifiedAt = baseline.lastModifiedAt;

          if (baseline.history) {
            history.restoreHistoryBaseline(baseline.history);
          }
          if (isActive) {
            store.setActivePageIndex(doc.activePageIndex);
            store.setSelectedPageIndices(
              baseline.selectedPageIndices.filter(i => i < doc.pageCount)
            );
          }
          notifyPageStructureChanged(doc);
          if (baseline.history) {
            history.notifyHistoryChanged();
          }
          notifyRestoreFeedback(
            'Could not restore page history. Reverted to the last valid state.',
            'error'
          );
          store.notify();
        } else if (baseline?.history) {
          history.pruneBaselineSpills(baseline.history);
        }
        return false;
      };

      let fetchPromise: Promise<Uint8Array | null>;
      try {
        fetchPromise = Promise.resolve(getUndoSpillBytes(snapshot.spillId));
      } catch (err) {
        fetchPromise = Promise.reject(err);
      }

      const restore: Promise<boolean> = fetchPromise.then(
        (bytes) => {
          if (!isStillCurrent()) return false;
          if (!bytes?.length) return rollbackOnFailure();
          if (!isDocLive()) {
            const baseline = clearRestoreState();
            if (baseline?.history) history.pruneBaselineSpills(baseline.history);
            return false;
          }
          const baseline = clearRestoreState();
          if (baseline && doc.fileData !== baseline.fileData) {
            if (baseline.history) history.pruneBaselineSpills(baseline.history);
            return false;
          }
          snapshot.bytes = bytes;
          doc.fileData = bytes;
          doc.incrementalDeltas = undefined;
          if (baseline?.history) {
            history.pruneBaselineSpills(baseline.history);
          }
          notifyPageStructureChanged(doc);
          store.notify();
          history.scheduleMemoryEnforce();
          return true;
        },
        () => rollbackOnFailure()
      );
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
