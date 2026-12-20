/**
 * Scans the leading bytes of a fetched buffer (up to 1024 bytes per PDF spec §7.5.2)
 * for the `%PDF-` signature. Returns the byte offset if found, or -1 otherwise.
 */
export function findPdfHeaderOffset(bytes: Uint8Array): number {
  if (!bytes || bytes.length < 5) return -1;
  const limit = Math.min(bytes.length - 5, 1024);
  for (let i = 0; i <= limit; i++) {
    if (
      bytes[i] === 0x25 && // %
      bytes[i + 1] === 0x50 && // P
      bytes[i + 2] === 0x44 && // D
      bytes[i + 3] === 0x46 && // F
      bytes[i + 4] === 0x2d // -
    ) {
      return i;
    }
  }
  return -1;
}

/**
 * Normalizes a fetched PDF byte array by stripping any leading garbage/BOM bytes
 * before `%PDF-`. Returns `null` if no valid PDF header exists in the first 1024 bytes.
 */
export function normalizePdfBytes(bytes: Uint8Array): Uint8Array | null {
  const offset = findPdfHeaderOffset(bytes);
  if (offset < 0) return null;
  return offset === 0 ? bytes : bytes.subarray(offset);
}
