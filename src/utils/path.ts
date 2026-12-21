/**
 * Path canonicalization & Unicode normalization helpers.
 * Keeps library synchronization and recent-session matching idempotent across
 * Windows/Linux separators, redundant slashes, `.`/`..`, and NFC/NFD
 * Unicode forms (e.g. Persian/Arabic filenames).
 */

export type PathPlatform = 'win32' | 'linux';

function detectPlatform(rawPath: string): PathPlatform {
  if (/^[a-zA-Z]:[\\/]/.test(rawPath) || rawPath.startsWith('\\\\')) {
    return 'win32';
  }
  if (typeof process !== 'undefined' && process?.platform) {
    if (process.platform === 'win32') return 'win32';
    return 'linux';
  }
  if (typeof navigator !== 'undefined') {
    const plat = (navigator.platform || navigator.userAgent || '').toLowerCase();
    if (/\bwin(?:dows|32|64)/.test(plat)) return 'win32';
  }
  return 'linux';
}

export function canonicalizeFilePath(
  rawPath: string | null | undefined,
  platformOverride?: PathPlatform
): string {
  if (typeof rawPath !== 'string') return '';
  let p = rawPath.trim();
  if (!p) return '';

  // Normalize decomposed/composed Unicode (including Persian/Arabic filenames)
  try {
    p = p.normalize('NFC');
  } catch (_) {}

  const platform = platformOverride ?? detectPlatform(p);

  // Check for UNC path (//server/share or \\server\share)
  const isUnc = p.startsWith('\\\\') || p.startsWith('//');
  p = p.replace(/\\/g, '/');

  let prefix = '';
  if (isUnc) {
    prefix = '//';
    p = p.replace(/^\/+/, '');
  } else if (/^[a-zA-Z]:/.test(p)) {
    const drive = platform === 'win32' ? p[0].toLowerCase() : p[0];
    prefix = `${drive}:/`;
    p = p.slice(2).replace(/^\/+/, '');
  } else if (p.startsWith('/')) {
    prefix = '/';
    p = p.replace(/^\/+/, '');
  }

  const rawSegments = p.split('/');
  const resolved: string[] = [];
  for (const seg of rawSegments) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (resolved.length > 0 && resolved[resolved.length - 1] !== '..') {
        resolved.pop();
      } else if (!prefix) {
        resolved.push('..');
      }
      continue;
    }
    resolved.push(seg);
  }

  let out = prefix + resolved.join('/');
  if (!out && prefix) out = prefix;

  // Case-insensitive canonicalization on Windows
  if (platform === 'win32') {
    out = out.toLowerCase();
  }

  return out;
}

export function pathsEqual(
  a: string | null | undefined,
  b: string | null | undefined,
  platformOverride?: PathPlatform
): boolean {
  const ca = canonicalizeFilePath(a, platformOverride);
  const cb = canonicalizeFilePath(b, platformOverride);
  return Boolean(ca && cb && ca === cb);
}

export function isPathInsideRoot(
  candidatePath: string | null | undefined,
  rootPath: string | null | undefined,
  platformOverride?: PathPlatform
): boolean {
  const cand = canonicalizeFilePath(candidatePath, platformOverride);
  const root = canonicalizeFilePath(rootPath, platformOverride);
  if (!cand || !root) return false;
  if (cand === root) return true;
  const prefix = root.endsWith('/') ? root : `${root}/`;
  return cand.startsWith(prefix);
}

export function extractNormalizedFilename(rawPathOrName: string): string {
  const trimmed = (rawPathOrName || '').trim().normalize('NFC');
  const base = trimmed.split(/[\\/]/).pop() || trimmed;
  return base.replace(/\.pdf$/i, '').trim().toLowerCase();
}
