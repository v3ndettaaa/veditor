/**
 * Thin wrapper around native desktop dialog/fs/app/window APIs (Tauri & Electron).
 * Every export is a safe no-op (returns null/false) outside the desktop
 * shell, so callers can use these unconditionally without duplicating
 * `isDesktop()` checks.
 */
import type { NativeWriteTimings, TauriSaveProfile } from './tauri-save-profile';
import {
  getElectronBridge,
  isDesktop,
  isTauri,
  registerDesktopCloseRequestHandler,
  type DefaultPdfOpenerResult
} from '../core/platform';
import { showAppConfirm } from '../ui/components/app-dialog';
import { consumePdfStream, tauriPdfStream } from './pdf-read-stream';
import { canonicalizeFilePath } from '../utils/path';

export interface FileNode {
  id: string;
  name: string;
  path: string;
  isDirectory: boolean;
  size?: number;
  children?: FileNode[];
}

export interface NativeDirEntry {
  name: string;
  path: string;
  isDirectory: boolean;
}

/** Prevents path traversal vulnerability against unauthorized scope escaping. */
export function sanitizePath(inputPath: string): string {
  const normalized = inputPath.replace(/\\/g, '/');
  const parts = normalized.split('/').filter(p => p !== '.' && p !== '');
  const safeParts: string[] = [];
  for (const part of parts) {
    if (part === '..') {
      safeParts.pop();
    } else {
      safeParts.push(part);
    }
  }
  return safeParts.join('/');
}

function toUint8Array(raw: unknown): Uint8Array | null {
  if (raw instanceof Uint8Array) return raw;
  if (raw instanceof ArrayBuffer) return new Uint8Array(raw);
  if (ArrayBuffer.isView(raw)) {
    return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
  }
  if (Array.isArray(raw)) return new Uint8Array(raw);
  return null;
}

export async function nativePickPdfPath(): Promise<string | null> {
  const electron = getElectronBridge();
  if (electron) return (await electron.openPdfDialog())?.path ?? null;
  if (!isDesktop()) return null;
  const { open } = await import('@tauri-apps/plugin-dialog');
  const path = await open({
    multiple: false,
    filters: [{ name: 'PDF Document', extensions: ['pdf'] }]
  });
  return typeof path === 'string' ? path : null;
}

export async function nativeOpenPdfDialog(): Promise<{ path: string; bytes: Uint8Array } | null> {
  const path = await nativePickPdfPath();
  if (!path) return null;
  const bytes = await nativeReadFile(path);
  if (!bytes) return null;
  return { path, bytes };
}

/**
 * Extracts a native disk path from a dropped `File` (Electron `webUtils.getPathForFile`
 * with legacy `.path` fallback). Returns `undefined` when unavailable.
 */
export function getNativePathForDroppedFile(file: File | null | undefined): string | undefined {
  if (!file) return undefined;
  const electron = getElectronBridge();
  if (typeof electron?.getPathForFile === 'function') {
    try {
      const p = electron.getPathForFile(file);
      if (typeof p === 'string' && p.trim().length > 0) return p;
    } catch {
      // Fall back to legacy File.path below
    }
  }
  const legacyPath = (file as File & { path?: unknown }).path;
  if (typeof legacyPath === 'string' && legacyPath.trim().length > 0) {
    return legacyPath;
  }
  return undefined;
}

async function readTauriPdf(path: string, onProgress?: (loaded: number, total: number) => void) {
  const core = await import('@tauri-apps/api/core');
  const { invoke } = core;
  const profile = import.meta.env.MODE === 'save-benchmark';
  const started = profile ? performance.now() : 0;
  let copyMs = 0;
  let active: number | undefined;
  try {
    const { rid, size, chunkSize, streamWindow = 0 } = await invoke<{
      rid: number; size: number; chunkSize: number; streamWindow?: number
    }>('native_open_pdf', { path });
    active = rid;
    if (!Number.isSafeInteger(size) || size <= 0 || !Number.isSafeInteger(chunkSize) || chunkSize <= 0) {
      throw new Error('Invalid PDF read size');
    }
    let streamed = false;
    let bytes: Uint8Array | undefined;
    if (streamWindow) {
      if (!Number.isSafeInteger(streamWindow) || streamWindow < 1 || streamWindow > 4) {
        throw new Error('Invalid PDF stream window');
      }
      bytes = new Uint8Array(size);
      try {
        const source = tauriPdfStream(core, rid, size, chunkSize, streamWindow);
        const result = await consumePdfStream(source, bytes, 0, onProgress, profile);
        if (result.offset !== size) throw new Error('Incomplete PDF stream');
        copyMs = result.copyMs;
        streamed = true;
      } catch (error) {
        // Rewind only an unchanged source and overwrite every byte from zero.
        // Keep final revision checks outside the retry path.
        console.warn('PDF stream interrupted, retrying sequentially:', error);
        await invoke('native_restart_pdf', { rid });
      }
    }
    if (!streamed) {
      if (!bytes && size > chunkSize) bytes = new Uint8Array(size);
      for (let offset = 0; offset < size;) {
        const chunk = toUint8Array(await invoke('native_read_pdf_chunk', { rid, offset }));
        if (!chunk || chunk.length !== Math.min(size - offset, chunkSize)) {
          throw new Error('Incomplete PDF read');
        }
        if (bytes) {
          const start = profile ? performance.now() : 0;
          bytes.set(chunk, offset);
          if (profile) copyMs += performance.now() - start;
        } else bytes = chunk;
        offset += chunk.length;
        onProgress?.(offset, size);
      }
    }
    const { revision, readMs, hashMs, ahead } = await invoke<{
      revision: string; readMs: number; hashMs: number; ahead: boolean
    }>('native_close_pdf', { rid, complete: true });
    active = undefined;
    if (!bytes || !/^[0-9a-f]{64}$/.test(revision)) throw new Error('Missing PDF revision');
    if (profile) {
      performance.mark('veditor-pdf-read', {
        detail: { readMs, hashMs, copyMs, chunkSize, streamWindow: streamed ? streamWindow : 0, ahead: Number(ahead), transferMs: performance.now() - started }
      });
    }
    return { bytes, revision };
  } catch (error) {
    console.warn('Tauri PDF read failed:', error);
    return { bytes: null };
  } finally {
    if (active !== undefined) {
      await invoke('native_close_pdf', { rid: active, complete: false }).catch(() => {});
    }
  }
}

export async function readNativePdf(
  path: string, onProgress?: (loaded: number, total: number) => void
): Promise<{ bytes: Uint8Array | null; revision?: string }> {
  const electron = getElectronBridge();
  if (!electron && isTauri()) return readTauriPdf(path, onProgress);
  if (!electron?.readPdfChunk) return { bytes: await nativeReadFile(path) };
  let id: string | undefined;
  let offset = 0;
  let bytes: Uint8Array | undefined;
  try {
    while (true) {
      const part = await electron.readPdfChunk(path, id);
      id = part.id;
      bytes ??= part.size === part.chunk.length ? part.chunk : new Uint8Array(part.size);
      if (bytes !== part.chunk) bytes.set(part.chunk, offset);
      offset += part.chunk.length;
      onProgress?.(offset, bytes.length);
      if (id && part.stream && window.location.protocol === 'app:') {
        const response = await fetch('/_pdf/stream', {
          headers: { 'X-Veditor-Read': id }, cache: 'no-store', mode: 'same-origin'
        });
        if (!response.ok || !response.body) throw new Error('PDF stream unavailable');
        offset = (await consumePdfStream(response.body, bytes, offset, onProgress)).offset;
      }
      if (!id) {
        if (offset !== bytes.length || !part.revision) throw new Error('Incomplete PDF read');
        return { bytes, revision: part.revision };
      }
    }
  } catch (error) {
    console.warn('Electron PDF read failed:', error);
    return { bytes: null };
  } finally {
    if (id) await electron.closePdfRead?.(id).catch(() => {});
  }
}

export async function nativeReadFile(path: string, maxBytes?: number): Promise<Uint8Array | null> {
  const electron = getElectronBridge();
  if (electron) {
    try {
      const raw = await electron.readFile(path, maxBytes);
      return toUint8Array(raw);
    } catch (e) {
      console.warn('Electron read failed:', e);
      return null;
    }
  }
  if (!isDesktop()) return null;
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    const raw = await invoke<ArrayBuffer | Uint8Array | number[]>('native_read_pdf_fast', { path });
    const bytes = toUint8Array(raw);
    if (bytes) return bytes;
  } catch {
    // Fallback to plugin-fs below
  }
  try {
    const { readFile } = await import('@tauri-apps/plugin-fs');
    return await readFile(path);
  } catch (e) {
    console.warn('Native read failed:', e);
    return null;
  }
}

const NATIVE_WRITE_CHUNK_BYTES = 2 * 1024 * 1024;

export interface NativeWriteResult {
  code?: string;
  ok: boolean;
  revision?: string;
  conflict?: boolean;
  recoveryPath?: string;
  error?: string;
}

export interface NativeDestinationState {
  existed: boolean;
  revision?: string;
  size?: string;
  // Electron serializes filesystem identities and nanosecond times as strings.
  target?: string;
  parent?: string;
  id?: string;
  mtime?: string;
  ctime?: string;
  mode?: number;
  gid?: number;
  modifiedSecs?: string;
  modifiedNanos?: number;
  unixDev?: string;
  unixIno?: string;
  unixCtime?: string;
  unixCtimeNsec?: string;
  winVolumeSerial?: number;
  winFileIndexHigh?: number;
  winFileIndexLow?: number;
  winCreationTimeLow?: number;
  winCreationTimeHigh?: number;
  winLastWriteTimeLow?: number;
  winLastWriteTimeHigh?: number;
}

export interface NativeWriteOptions {
  disallowSameFileAs?: string;
  destinationState?: NativeDestinationState;
}

export class DestinationCaptureError extends Error {
  constructor(message: string, readonly code?: string) {
    super(message);
    this.name = 'DestinationCaptureError';
  }
}

function isValidNativeDestinationState(value: unknown): value is NativeDestinationState {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  if (typeof candidate.existed !== 'boolean') return false;
  if (!candidate.existed) return true;
  return (
    typeof candidate.revision === 'string' &&
    candidate.revision.trim().length > 0 &&
    typeof candidate.size === 'string' &&
    /^\d+$/.test(candidate.size)
  );
}

/**
 * Captures the destination's existence, identity, metadata, and (if existing)
 * SHA-256 right after a Save As target is selected on Tauri. Returns
 * `undefined` on Electron/browser. Fails closed on Tauri by throwing
 * `DestinationCaptureError` if IPC fails or returns invalid state.
 */
export async function nativeCaptureDestinationState(
  path: string | undefined
): Promise<NativeDestinationState | undefined> {
  if (!path || !isTauri()) return undefined;
  let state: unknown;
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    state = await invoke<unknown>('native_capture_destination_state', { path });
  } catch (e) {
    console.warn('Could not capture Tauri destination state:', e);
    throw new DestinationCaptureError(e instanceof Error ? e.message : String(e));
  }
  if (!isValidNativeDestinationState(state)) {
    throw new DestinationCaptureError('Invalid destination state returned by native backend');
  }
  return state;
}

/**
 * Tauri checks filesystem identity here. Electron does this inside its picker
 * and writer in the main process. The lexical fallback cannot resolve links.
 */
export async function nativePathsReferToSameFile(
  pathA: string | undefined,
  pathB: string | undefined
): Promise<boolean> {
  if (!pathA || !pathB) return false;
  if (isTauri()) {
    try {
      const { invoke } = await import('@tauri-apps/api/core');
      return await invoke<boolean>('native_paths_refer_to_same_file', { pathA, pathB });
    } catch {
      // Fall back to lexical comparison if an older native shell lacks this command.
    }
  }
  return canonicalizeFilePath(pathA) === canonicalizeFilePath(pathB);
}

/**
 * Streams large writes over Electron/Tauri IPC in bounded 2 MiB chunks so heavy
 * PDFs never exceed IPC message size limits or duplicate full buffers across
 * processes, writing atomically with backup and SHA-256 verification.
 * Never falls back to unsafe direct file truncation on failure.
 */
export async function nativeWriteFileWithRevision(
  path: string,
  bytes: Uint8Array,
  expectedRevision?: string,
  onProgress?: (fraction: number) => void,
  options?: NativeWriteOptions,
  profile?: TauriSaveProfile
): Promise<NativeWriteResult> {
  if (bytes.byteLength === 0) {
    return { ok: false, error: 'Refusing to write an empty PDF' };
  }
  const electron = getElectronBridge();
  if (
    electron &&
    typeof electron.writeFileBegin === 'function' &&
    typeof electron.writeFileChunk === 'function' &&
    typeof electron.writeFileCommit === 'function' &&
    typeof electron.writeFileAbort === 'function'
  ) {
    let writeId: string | undefined;
    try {
      const started = await electron.writeFileBegin(path, expectedRevision, options, bytes.byteLength);
      if (!started?.ok || !started.writeId) {
        return { ...started, ok: false };
      }
      writeId = started.writeId;
      const total = bytes.byteLength;
      for (let offset = 0; offset < total; offset += NATIVE_WRITE_CHUNK_BYTES) {
        const end = Math.min(total, offset + NATIVE_WRITE_CHUNK_BYTES);
        // Electron clones the backing ArrayBuffer, even for a small view.
        // Give each message its own bounded buffer (also for Node Buffers).
        const chunk = new Uint8Array(bytes.subarray(offset, end));
        const wroteChunk = await electron.writeFileChunk(writeId, chunk);
        if (wroteChunk !== true) {
          await electron.writeFileAbort(writeId).catch(() => {});
          return { ...(wroteChunk || {}), ok: false };
        }
        onProgress?.(end / total);
      }
      const committed = await electron.writeFileCommit(writeId);
      writeId = undefined;
      if (!committed?.ok) {
        return { ...committed, ok: false };
      }
      return { ok: true, revision: committed.revision };
    } catch (e) {
      if (writeId) {
        await electron.writeFileAbort(writeId).catch(() => {});
      }
      console.warn('Electron streaming write failed:', e);
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  }
  if (isTauri()) {
    if (
      options?.destinationState !== undefined &&
      !isValidNativeDestinationState(options.destinationState)
    ) {
      return { ok: false, error: 'Invalid destination state' };
    }
    return streamTauriWrite({
      path,
      expectedRevision: expectedRevision ?? null,
      expectedSize: bytes.byteLength,
      disallowSameFileAs: options?.disallowSameFileAs ?? null,
      destinationState: options?.destinationState ?? null
    }, bytes, profile, onProgress);
  }
  const ok = await nativeWriteFile(path, bytes, expectedRevision, options);
  if (ok) onProgress?.(1);
  return { ok };
}

type TauriWriteRequest = {
  path: string;
  expectedRevision: string | null;
  expectedSize: number;
  disallowSameFileAs: string | null;
  destinationState: NativeDestinationState | null;
} | {
  path: string;
  target: { kind: 'original' } | { kind: 'copy'; sourcePath: string; destinationState: NativeDestinationState };
  sourceRevision: string;
  baseSize: number;
  deltaSize: number;
};

// Only begin differs. Both paths use the same chunk limits, abort and atomic commit.
async function streamTauriWrite(
  request: TauriWriteRequest,
  bytes: Uint8Array,
  profile?: TauriSaveProfile,
  onProgress?: (fraction: number) => void
): Promise<NativeWriteResult> {
  let writeId: string | undefined;
  let invokeFn: typeof import('@tauri-apps/api/core')['invoke'] | undefined;
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    invokeFn = invoke;
    const incremental = 'target' in request;
    profile?.phase(incremental ? 'incrementalBegin' : 'begin');
    const started = await invoke<NativeWriteResult & { writeId?: string }>(
      incremental ? 'native_write_pdf_begin_incremental' : 'native_write_pdf_begin',
      request
    );
    if (incremental && request.target.kind === 'original' && bytes.byteLength === 0 &&
        started?.ok && !started.writeId && started.revision === request.sourceRevision) {
      profile?.phase('finish');
      return { ok: true, revision: started.revision };
    }
    if (!started?.ok || !started.writeId) {
      return {
        ok: false,
        conflict: Boolean(started?.conflict),
        code: started?.ok === false && !started.writeId ? started.code : undefined,
        recoveryPath: started?.recoveryPath,
        error: started?.error
      };
    }
    writeId = started.writeId;
    profile?.phase('stream');
    const total = bytes.byteLength;
    for (let offset = 0; offset < total; offset += NATIVE_WRITE_CHUNK_BYTES) {
      const end = Math.min(total, offset + NATIVE_WRITE_CHUNK_BYTES);
      const chunk = new Uint8Array(bytes.subarray(offset, end));
      const wroteChunk = await invoke<boolean>('native_write_pdf_chunk', chunk, {
        headers: { 'x-veditor-write-id': writeId }
      });
      if (wroteChunk !== true) {
        await invoke('native_write_pdf_abort', { writeId }).catch(() => {});
        writeId = undefined;
        return { ok: false };
      }
      profile?.acknowledged(end - offset);
      onProgress?.(end / total);
    }
    profile?.phase('commit');
    const committed = await invoke<NativeWriteResult & { timings?: NativeWriteTimings }>(
      'native_write_pdf_commit', { writeId }
    );
    writeId = undefined;
    profile?.phase('finish');
    if (profile) profile.native = committed?.timings;
    if (!committed?.ok) {
      return {
        ok: false,
        conflict: Boolean(committed?.conflict),
        ...(typeof committed?.code === 'string' && committed.code.length > 0 ? { code: committed.code } : {}),
        recoveryPath: committed?.recoveryPath,
        error: committed?.error
      };
    }
    return { ok: true, revision: committed.revision };
  } catch (e) {
    if (writeId && invokeFn) {
      await invokeFn('native_write_pdf_abort', { writeId }).catch(() => {});
    }
    console.warn('Tauri atomic write failed:', e);
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

export function supportsNativeIncrementalSave(): boolean {
  const electron = getElectronBridge();
  if (electron) {
    return typeof electron.writeFileIncrementalBegin === 'function' ||
      typeof electron.writeFileIncremental === 'function';
  }
  return isTauri() && import.meta.env?.VITE_TAURI_INCREMENTAL_SAVE !== '0';
}

interface IncrementalWrite {
  sourcePath: string;
  sourceRevision: string;
  baseSize: number;
  deltaBytes: Uint8Array;
  copy?: { path: string; destinationState: NativeDestinationState };
}

export async function nativeWriteFileIncremental(
  { sourcePath, sourceRevision, baseSize, deltaBytes, copy }: IncrementalWrite,
  profile?: TauriSaveProfile
): Promise<NativeWriteResult> {
  const electron = getElectronBridge();
  if (
    electron &&
    typeof electron.writeFileIncrementalBegin === 'function' &&
    typeof electron.writeFileChunk === 'function' &&
    typeof electron.writeFileCommit === 'function' &&
    typeof electron.writeFileAbort === 'function'
  ) {
    const destPath = copy?.path ?? sourcePath;
    const expectedRevision = copy ? undefined : sourceRevision;
    const copySourceRevision = copy ? sourceRevision : undefined;
    const options = copy
      ? { destinationState: copy.destinationState, disallowSameFileAs: sourcePath }
      : undefined;
    let writeId: string | undefined;
    try {
      const started = await electron.writeFileIncrementalBegin(
        sourcePath,
        destPath,
        expectedRevision,
        copySourceRevision,
        options,
        deltaBytes.byteLength
      );
      if (!started?.ok) {
        return { ...started, ok: false };
      }
      if (!started.writeId) {
        if (!copy && deltaBytes.byteLength === 0 && started.revision === sourceRevision) {
          return { ok: true, revision: started.revision };
        }
        return { ...started, ok: false, error: started.error || 'Missing incremental write session' };
      }
      writeId = started.writeId;
      const total = deltaBytes.byteLength;
      for (let offset = 0; offset < total; offset += NATIVE_WRITE_CHUNK_BYTES) {
        const end = Math.min(total, offset + NATIVE_WRITE_CHUNK_BYTES);
        // Electron clones the backing ArrayBuffer, even for a small view.
        // Give each message its own bounded buffer.
        const chunk = new Uint8Array(deltaBytes.subarray(offset, end));
        const wroteChunk = await electron.writeFileChunk(writeId, chunk);
        if (wroteChunk !== true) {
          await electron.writeFileAbort(writeId).catch(() => {});
          writeId = undefined;
          return { ...(wroteChunk || {}), ok: false };
        }
      }
      const committed = await electron.writeFileCommit(writeId);
      writeId = undefined;
      if (!committed?.ok) {
        return { ...committed, ok: false };
      }
      return { ok: true, revision: committed.revision };
    } catch (e) {
      if (writeId) {
        await electron.writeFileAbort(writeId).catch(() => {});
      }
      console.warn('Electron streaming incremental write failed:', e);
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  }
  if (electron?.writeFileIncremental) {
    try {
      const boundedDelta =
        deltaBytes.byteOffset === 0 && deltaBytes.byteLength === deltaBytes.buffer.byteLength
          ? deltaBytes
          : new Uint8Array(deltaBytes);
      const res = await electron.writeFileIncremental(
        sourcePath, copy?.path ?? sourcePath, boundedDelta,
        copy ? undefined : sourceRevision, copy ? sourceRevision : undefined,
        copy ? { destinationState: copy.destinationState, disallowSameFileAs: sourcePath } : undefined
      );
      return res && typeof res.ok === 'boolean' ? res : { ok: false };
    } catch (e) {
      console.warn('Electron incremental write failed:', e);
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  }
  if (!isTauri() || !sourceRevision || !sourcePath || !Number.isSafeInteger(baseSize) || baseSize <= 0 ||
      (copy && !isValidNativeDestinationState(copy.destinationState))) {
    return { ok: false, error: 'Invalid incremental PDF write' };
  }
  return streamTauriWrite({
    path: copy?.path ?? sourcePath,
    target: copy ? { kind: 'copy', sourcePath, destinationState: copy.destinationState } : { kind: 'original' },
    sourceRevision,
    baseSize,
    deltaSize: deltaBytes.byteLength
  }, deltaBytes, profile);
}

export async function nativeWriteFile(
  path: string,
  bytes: Uint8Array,
  expectedRevision?: string,
  options?: NativeWriteOptions
): Promise<boolean> {
  const electron = getElectronBridge();
  if (electron) {
    if (
      bytes.byteLength > NATIVE_WRITE_CHUNK_BYTES &&
      typeof electron.writeFileBegin === 'function' &&
      typeof electron.writeFileChunk === 'function' &&
      typeof electron.writeFileCommit === 'function' &&
      typeof electron.writeFileAbort === 'function'
    ) {
      const res = await nativeWriteFileWithRevision(path, bytes, expectedRevision, undefined, options);
      return res.ok;
    }
    try {
      if (options) return await electron.writeFile(path, bytes, expectedRevision, options);
      return expectedRevision ? await electron.writeFile(path, bytes, expectedRevision) : await electron.writeFile(path, bytes);
    } catch (e) {
      console.warn('Electron write failed:', e);
      return false;
    }
  }
  if (!isDesktop()) return false;
  if (isTauri()) {
    const res = await nativeWriteFileWithRevision(path, bytes, expectedRevision, undefined, options);
    return res.ok;
  }
  return false;
}

export async function nativeRevealPath(path: string): Promise<boolean> {
  const electron = getElectronBridge();
  if (electron) return electron.revealPath(path);
  if (!isDesktop()) return false;
  const { invoke } = await import('@tauri-apps/api/core');
  return invoke<boolean>('native_reveal_path', { path });
}

export async function nativeSaveAsDialog(
  suggestedName: string,
  sourcePath?: string,
  profile?: TauriSaveProfile
): Promise<{ path: string; destinationState?: NativeDestinationState } | null> {
  const electron = getElectronBridge();
  if (electron) {
    const picked = await electron.savePdfDialog(suggestedName, sourcePath).catch(error => {
      throw new DestinationCaptureError(String(error));
    });
    if (picked === null) return null;
    if (!picked || typeof picked !== 'object') throw new DestinationCaptureError('Invalid picker response');
    if ('error' in picked) throw new DestinationCaptureError(picked.error, picked.code);
    if (!picked.path || !isValidNativeDestinationState(picked.destinationState)) {
      throw new DestinationCaptureError('Missing destination state');
    }
    return picked;
  }
  if (!isDesktop()) return null;
  const { save } = await import('@tauri-apps/plugin-dialog');
  const path = await save({
    defaultPath: suggestedName,
    filters: [{ name: 'PDF Document', extensions: ['pdf'] }]
  });
  if (!path) return null;
  profile?.phase('destination');
  if (await nativePathsReferToSameFile(path, sourcePath)) {
    throw new DestinationCaptureError('Source and destination match', 'SAME_FILE');
  }
  return { path, destinationState: await nativeCaptureDestinationState(path) };
}

export async function nativeConfirm(
  message: string,
  title = 'veditor',
  options?: { confirmLabel?: string; cancelLabel?: string; danger?: boolean; tone?: 'warning' | 'danger' | 'info' }
): Promise<boolean> {
  if (typeof document !== 'undefined' && document.body) {
    return await showAppConfirm({
      title,
      message,
      confirmLabel: options?.confirmLabel,
      cancelLabel: options?.cancelLabel,
      danger: options?.danger,
      tone: options?.tone
    });
  }
  return false;
}

export async function nativePickDirectory(): Promise<string | null> {
  const electron = getElectronBridge();
  if (electron) {
    return await electron.pickDirectory();
  }
  if (!isDesktop()) return null;
  const { open } = await import('@tauri-apps/plugin-dialog');
  const path = await open({ directory: true, multiple: false });
  if (!path || Array.isArray(path)) return null;
  return path;
}

export async function nativeReadDir(path: string): Promise<NativeDirEntry[]> {
  const electron = getElectronBridge();
  if (electron) {
    try {
      return await electron.readDir(path);
    } catch (e) {
      console.warn('Electron readDir failed:', e);
      return [];
    }
  }
  if (!isDesktop()) return [];
  try {
    const { readDir } = await import('@tauri-apps/plugin-fs');
    const { join } = await import('@tauri-apps/api/path');
    const entries = await readDir(path);
    return Promise.all(entries.map(async (e: any) => ({
      name: e.name,
      path: await join(path, e.name),
      isDirectory: !!e.isDirectory
    })));
  } catch (e) {
    console.warn('Native readDir failed:', e);
    return [];
  }
}

/**
 * PIPE_5: Recursive crawl of directory tree filtering .pdf files.
 * Uses single-pass native command when available, with JS fallback.
 * Sorted [dirs_first: true, alpha: asc].
 */
export async function nativeBuildFileTree(rootPath: string): Promise<FileNode | null> {
  const electron = getElectronBridge();
  if (electron) {
    try {
      return await electron.buildFileTree(rootPath);
    } catch (e) {
      console.warn('Electron buildFileTree failed:', e);
      return null;
    }
  }
  if (!isDesktop()) return null;
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    const tree = await invoke<FileNode | null>('native_build_file_tree', { rootPath });
    if (tree) return tree;
  } catch {
    // Fallback to JS recursive crawl
  }
  const safeRoot = sanitizePath(rootPath);

  async function crawl(dirPath: string): Promise<FileNode[]> {
    const entries = await nativeReadDir(dirPath);
    const nodes: FileNode[] = [];

    for (const entry of entries) {
      if (!entry.name || entry.name.startsWith('.') || entry.name === 'node_modules') continue;
      if (entry.isDirectory) {
        const children = await crawl(entry.path);
        nodes.push({
          id: entry.path,
          name: entry.name,
          path: entry.path,
          isDirectory: true,
          children
        });
      } else if (entry.name.toLowerCase().endsWith('.pdf')) {
        nodes.push({
          id: entry.path,
          name: entry.name,
          path: entry.path,
          isDirectory: false
        });
      }
    }

    nodes.sort((a, b) => {
      if (a.isDirectory && !b.isDirectory) return -1;
      if (!a.isDirectory && b.isDirectory) return 1;
      return a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true });
    });

    return nodes;
  }

  const rootName = safeRoot.split(/[\\/]/).pop() || safeRoot;
  const children = await crawl(rootPath);
  return {
    id: rootPath,
    name: rootName,
    path: rootPath,
    isDirectory: true,
    children
  };
}

export async function nativeRenameFile(oldPath: string, newPath: string): Promise<boolean> {
  const electron = getElectronBridge();
  if (electron) {
    try {
      return await electron.renameFile(oldPath, newPath);
    } catch (e) {
      console.warn('Electron rename failed:', e);
      return false;
    }
  }
  if (!isDesktop()) return false;
  try {
    const { rename } = await import('@tauri-apps/plugin-fs');
    await rename(oldPath, newPath);
    return true;
  } catch (e) {
    console.warn('Native rename failed:', e);
    return false;
  }
}

export async function nativeRemoveFile(path: string): Promise<boolean> {
  const electron = getElectronBridge();
  if (electron) {
    try {
      return await electron.removeFile(path);
    } catch (e) {
      console.warn('Electron remove failed:', e);
      return false;
    }
  }
  if (!isDesktop()) return false;
  try {
    const { remove } = await import('@tauri-apps/plugin-fs');
    await remove(path);
    return true;
  } catch (e) {
    console.warn('Native remove failed:', e);
    return false;
  }
}

export async function takeStartupFilePath(): Promise<string | null> {
  const electron = getElectronBridge();
  if (electron) {
    try {
      return await electron.takeStartupFile();
    } catch {
      return null;
    }
  }
  if (!isDesktop()) return null;
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    return await invoke<string | null>('take_startup_file');
  } catch {
    return null;
  }
}

export function onNativeOpenFilePath(handler: (path: string) => void): void {
  const electron = getElectronBridge();
  if (electron) {
    electron.onOpenFilePath(handler);
    return;
  }
  if (!isDesktop()) return;
  void import('@tauri-apps/api/event').then(({ listen }) => {
    void listen<string>('open-file-path', (event) => handler(event.payload));
  });
}

async function forceCloseTauriWindow(): Promise<void> {
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    await invoke('force_close_window');
    return;
  } catch {
    // Fallback if running against an older Tauri binary without force_close_window
  }
  try {
    const { getCurrentWindow } = await import('@tauri-apps/api/window');
    await getCurrentWindow().destroy();
  } catch (e) {
    console.warn('Could not destroy Tauri window:', e);
  }
}

export async function onWindowCloseRequested(handler: () => Promise<boolean>): Promise<void> {
  const electron = getElectronBridge();

  // Route our custom header Close button directly through the app close handler
  // so it always displays our custom themed modal with zero OS fallback.
  registerDesktopCloseRequestHandler(async () => {
    const canClose = await handler();
    if (!canClose) return;
    if (electron) {
      await electron.forceCloseWindow();
    } else {
      await forceCloseTauriWindow();
    }
  });

  if (electron) {
    electron.onCloseRequested(handler);
    return;
  }
  if (!isDesktop()) return;

  // Listen to Rust's synchronous WindowEvent::CloseRequested interception
  // (catches Alt+F4, taskbar close, and OS-level close requests on Windows & Linux).
  try {
    const { listen } = await import('@tauri-apps/api/event');
    await listen('veditor://close-requested', async () => {
      const canClose = await handler();
      if (canClose) {
        await forceCloseTauriWindow();
      }
    });
  } catch (e) {
    console.warn('Failed to attach Tauri close listener:', e);
  }
}

export async function nativeCloseWindow(): Promise<void> {
  const electron = getElectronBridge();
  if (electron) {
    try {
      await electron.closeWindow();
    } catch (e) {
      console.warn('Could not close window via Electron API:', e);
    }
    return;
  }
  if (!isDesktop()) return;
  try {
    const { getCurrentWindow } = await import('@tauri-apps/api/window');
    await getCurrentWindow().close();
  } catch (e) {
    console.warn('Could not close window via Tauri window API:', e);
  }
}

export async function nativeSetDefaultPdfOpener(): Promise<DefaultPdfOpenerResult> {
  const electron = getElectronBridge();
  if (electron && typeof electron.setDefaultPdfOpener === 'function') {
    try {
      return await electron.setDefaultPdfOpener();
    } catch (err) {
      return {
        ok: false,
        os: electron.platform === 'win32' ? 'windows' : electron.platform === 'linux' ? 'linux' : 'web',
        message: err instanceof Error ? err.message : String(err)
      };
    }
  }
  if (!isDesktop()) {
    return { ok: false, os: 'web' };
  }
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    return await invoke<DefaultPdfOpenerResult>('set_default_pdf_opener');
  } catch (err) {
    return {
      ok: false,
      os: 'linux',
      message: err instanceof Error ? err.message : String(err)
    };
  }
}

export async function nativeSetLibraryWatcherPaths(paths: string[]): Promise<boolean> {
  const electron = getElectronBridge();
  if (electron && typeof electron.setLibraryPaths === 'function') {
    try {
      const res = await electron.setLibraryPaths(paths);
      return res?.ok ?? false;
    } catch {
      return false;
    }
  }
  if (electron && typeof electron.setLibraryPath === 'function') {
    try {
      const res = await electron.setLibraryPath(paths[0] ?? null);
      return res?.ok ?? false;
    } catch {
      return false;
    }
  }
  return false;
}

export async function nativeSetLibraryWatcherPath(path: string | null): Promise<boolean> {
  return await nativeSetLibraryWatcherPaths(path ? [path] : []);
}

export function onNativeLibraryFsEvent(callback: (payload: { eventType: string; filePath: string }) => void): () => void {
  const electron = getElectronBridge();
  if (electron && typeof electron.onLibraryFsEvent === 'function') {
    return electron.onLibraryFsEvent(callback);
  }
  return () => {};
}


