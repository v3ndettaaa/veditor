/// <reference types="vite/client" />
import { isTauri } from '../core/platform';

type Operation = 'save' | 'saveAs';
type Phase = 'delta' | 'incrementalBegin' | 'destination' | 'prepare' | 'export' | 'beforeWrite' | 'begin' | 'stream' | 'commit' | 'finish';

export interface NativeWriteTimings {
  seedMs?: number;
  writeAndHashMs: number;
  syncMs: number;
  backupAndVerifyMs: number | null;
  publishMs: number;
}

// One instance per operation. The first phase starts after any native picker.
// Only numeric diagnostics leave this module, never document data or paths.
export function createSaveProfile(operation: Operation) {
  if (import.meta.env?.VITE_TAURI_SAVE_PROFILE !== '1' || !isTauri()) return undefined;
  return new TauriSaveProfile(operation);
}

export class TauriSaveProfile {
  private phaseName?: Phase;
  private started = 0;
  private changed = 0;
  private lastFrame = 0;
  private frameId?: number;
  private maxFrameGapMs: number | null = null;
  private readonly phasesMs: Partial<Record<Phase, number>> = {};
  private payloadBytes = 0;
  private chunks = 0;
  existing?: boolean;
  native?: NativeWriteTimings;

  constructor(private readonly operation: Operation) {}

  private readonly frame = () => {
    const now = performance.now();
    this.maxFrameGapMs = Math.max(this.maxFrameGapMs ?? 0, now - this.lastFrame);
    this.lastFrame = now;
    this.frameId = window.requestAnimationFrame(this.frame);
  };

  phase(next: Phase) {
    const now = performance.now();
    if (this.phaseName) {
      this.phasesMs[this.phaseName] = now - this.changed;
    } else {
      this.started = this.lastFrame = now;
      this.frameId = window.requestAnimationFrame?.(this.frame);
    }
    this.phaseName = next;
    this.changed = now;
  }

  acknowledged(bytes: number) {
    this.payloadBytes += bytes;
    this.chunks++;
  }

  finish(ok: boolean) {
    if (!this.phaseName) return;
    const now = performance.now();
    this.phasesMs[this.phaseName] = now - this.changed;
    this.phaseName = undefined;
    if (this.frameId !== undefined) {
      window.cancelAnimationFrame(this.frameId);
      this.maxFrameGapMs = Math.max(this.maxFrameGapMs ?? 0, now - this.lastFrame);
    }
    const { operation, existing, phasesMs, payloadBytes, chunks, maxFrameGapMs, native } = this;
    try {
      console.info('[veditor:tauri-save]', JSON.stringify({
        operation, existing, ok, totalMs: now - this.started, phasesMs,
        payloadBytes, chunks, maxFrameGapMs, native
      }));
    } catch {
      // A diagnostic sink must never change the outcome of a disk write.
    }
  }
}
