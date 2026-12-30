/**
 * Lightweight pure-TypeScript ZIP archive builder (STORE / method 0 with IEEE 802.3 CRC-32)
 * with optional PKWARE Traditional ZipCrypto password encryption (flag 0x0001).
 * Used to bundle single or multi-page PNG/JPEG/XFDF exports into downloadable `.zip` files.
 */

export interface ZipEntryInput {
  name: string;
  data: Uint8Array;
  modifiedAt?: Date;
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

export const MAX_ZIP32_ENTRIES = 0xffff;
export const MAX_ZIP32_BYTES = 0xffffffff;

const ZIP_STREAM_CHUNK_BYTES = 256 * 1024;
const ZIP_ENCRYPT_BLOB_FLUSH_BYTES = 2 * 1024 * 1024;

export interface ZipBlobBuilderOptions {
  /** Optional explicit archive byte cap (defaults to the 4 GiB ZIP32 format limit). */
  maxTotalBytes?: number;
  now?: Date;
}

function crc32Update(crc: number, bytes: Uint8Array): number {
  let c = crc;
  for (let i = 0; i < bytes.length; i++) {
    c = CRC32_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  }
  return c;
}

export function crc32(bytes: Uint8Array): number {
  return (crc32Update(0xffffffff, bytes) ^ 0xffffffff) >>> 0;
}

function crc32Step(crc: number, byte: number): number {
  return (CRC32_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8)) >>> 0;
}

class ZipCryptoCipher {
  private k0 = 0x12345678;
  private k1 = 0x23456789;
  private k2 = 0x34567890;

  constructor(passwordBytes: Uint8Array) {
    for (let i = 0; i < passwordBytes.length; i++) {
      this.updateKeys(passwordBytes[i]);
    }
  }

  private updateKeys(byte: number): void {
    this.k0 = crc32Step(this.k0, byte);
    this.k1 = (this.k1 + (this.k0 & 0xff)) >>> 0;
    this.k1 = (Math.imul(this.k1, 134775813) + 1) >>> 0;
    this.k2 = crc32Step(this.k2, (this.k1 >>> 24) & 0xff);
  }

  private keystreamByte(): number {
    const temp = (this.k2 & 0xffff) | 2;
    return (((temp * (temp ^ 1)) >>> 8) & 0xff);
  }

  public encryptByte(plainByte: number): number {
    const out = plainByte ^ this.keystreamByte();
    this.updateKeys(plainByte);
    return out;
  }

  public decryptByte(cipherByte: number): number {
    const plain = cipherByte ^ this.keystreamByte();
    this.updateKeys(plain);
    return plain;
  }
}

function fillRandomBytes(target: Uint8Array): void {
  const gCrypto = typeof globalThis !== 'undefined' ? (globalThis as any).crypto : undefined;
  if (gCrypto && typeof gCrypto.getRandomValues === 'function') {
    gCrypto.getRandomValues(target);
    return;
  }
  for (let i = 0; i < target.length; i++) {
    target[i] = Math.floor(Math.random() * 256) & 0xff;
  }
}

/**
 * Encrypts one ZIP entry payload using PKWARE Traditional ZipCrypto (12-byte verification header + data).
 */
export function encryptZipCryptoPayload(data: Uint8Array, crc: number, password: string): Uint8Array {
  const pwdBytes = new TextEncoder().encode(password);
  const cipher = new ZipCryptoCipher(pwdBytes);
  const header = new Uint8Array(12);
  fillRandomBytes(header.subarray(0, 11));
  header[11] = (crc >>> 24) & 0xff;

  const out = new Uint8Array(12 + data.length);
  for (let i = 0; i < 12; i++) {
    out[i] = cipher.encryptByte(header[i]);
  }
  for (let i = 0; i < data.length; i++) {
    out[12 + i] = cipher.encryptByte(data[i]);
  }
  return out;
}

/**
 * Decrypts a ZipCrypto-encrypted STORE entry payload and verifies the header check byte + CRC-32.
 */
export function decryptZipCryptoEntry(encryptedPayload: Uint8Array, expectedCrc: number, password: string): Uint8Array {
  if (encryptedPayload.length < 12) {
    throw new Error('Encrypted ZIP payload too short');
  }
  const pwdBytes = new TextEncoder().encode(password);
  const cipher = new ZipCryptoCipher(pwdBytes);
  let lastHeaderByte = 0;
  for (let i = 0; i < 12; i++) {
    lastHeaderByte = cipher.decryptByte(encryptedPayload[i]);
  }
  const expectedCheckByte = (expectedCrc >>> 24) & 0xff;
  if (lastHeaderByte !== expectedCheckByte) {
    throw new Error('Invalid ZIP password');
  }
  const plain = new Uint8Array(encryptedPayload.length - 12);
  for (let i = 0; i < plain.length; i++) {
    plain[i] = cipher.decryptByte(encryptedPayload[12 + i]);
  }
  if (crc32(plain) !== (expectedCrc >>> 0)) {
    throw new Error('ZIP CRC mismatch');
  }
  return plain;
}

function dosDateTime(date: Date): { dosTime: number; dosDate: number } {
  const year = Math.max(1980, date.getFullYear());
  const dosTime =
    ((date.getHours() & 0x1f) << 11) |
    ((date.getMinutes() & 0x3f) << 5) |
    ((date.getSeconds() >> 1) & 0x1f);
  const dosDate =
    (((year - 1980) & 0x7f) << 9) |
    (((date.getMonth() + 1) & 0x0f) << 5) |
    (date.getDate() & 0x1f);
  return { dosTime, dosDate };
}

function sanitizeZipEntryName(name: string, index: number): string {
  const cleaned = String(name || '')
    .replace(/^[/\\]+/, '')
    .replace(/\.\.(\/|\\|$)/g, '')
    .replace(/[\x00-\x1f]/g, '')
    .trim();
  return cleaned || `page-${index + 1}.bin`;
}

function createLocalHeader(
  nameBytes: Uint8Array,
  gpFlags: number,
  dosTime: number,
  dosDate: number,
  crc: number,
  compressedSize: number,
  uncompressedSize: number
): Uint8Array {
  const localHeader = new Uint8Array(30 + nameBytes.length);
  const ldv = new DataView(localHeader.buffer);
  ldv.setUint32(0, 0x04034b50, true); // Local file header signature
  ldv.setUint16(4, 20, true);         // Version needed (2.0)
  ldv.setUint16(6, gpFlags, true);    // UTF-8 filename flag (bit 11) + optional ZipCrypto flag (bit 0)
  ldv.setUint16(8, 0, true);          // Compression method: 0 = STORE
  ldv.setUint16(10, dosTime, true);
  ldv.setUint16(12, dosDate, true);
  ldv.setUint32(14, crc, true);
  ldv.setUint32(18, compressedSize, true);   // Compressed size (includes 12-byte ZipCrypto header when encrypted)
  ldv.setUint32(22, uncompressedSize, true); // Uncompressed size
  ldv.setUint16(26, nameBytes.length, true);
  ldv.setUint16(28, 0, true);         // Extra field length
  localHeader.set(nameBytes, 30);
  return localHeader;
}

function createCentralHeader(
  nameBytes: Uint8Array,
  gpFlags: number,
  dosTime: number,
  dosDate: number,
  crc: number,
  compressedSize: number,
  uncompressedSize: number,
  localHeaderOffset: number
): Uint8Array {
  const centralHeader = new Uint8Array(46 + nameBytes.length);
  const cdv = new DataView(centralHeader.buffer);
  cdv.setUint32(0, 0x02014b50, true); // Central directory signature
  cdv.setUint16(4, 20, true);         // Version made by
  cdv.setUint16(6, 20, true);         // Version needed
  cdv.setUint16(8, gpFlags, true);    // UTF-8 + optional ZipCrypto flag
  cdv.setUint16(10, 0, true);         // Compression method: 0 = STORE
  cdv.setUint16(12, dosTime, true);
  cdv.setUint16(14, dosDate, true);
  cdv.setUint32(16, crc, true);
  cdv.setUint32(20, compressedSize, true);
  cdv.setUint32(24, uncompressedSize, true);
  cdv.setUint16(28, nameBytes.length, true);
  cdv.setUint16(30, 0, true);         // Extra length
  cdv.setUint16(32, 0, true);         // File comment length
  cdv.setUint16(34, 0, true);         // Disk number start
  cdv.setUint16(36, 0, true);         // Internal file attributes
  cdv.setUint32(38, 0, true);         // External file attributes
  cdv.setUint32(42, localHeaderOffset, true); // Relative offset of local header
  centralHeader.set(nameBytes, 46);
  return centralHeader;
}

function createEocd(entryCount: number, centralSize: number, centralOffset: number): Uint8Array {
  const eocd = new Uint8Array(22);
  const edv = new DataView(eocd.buffer);
  edv.setUint32(0, 0x06054b50, true);
  edv.setUint16(4, 0, true);
  edv.setUint16(6, 0, true);
  edv.setUint16(8, entryCount, true);
  edv.setUint16(10, entryCount, true);
  edv.setUint32(12, centralSize, true);
  edv.setUint32(16, centralOffset, true);
  edv.setUint16(20, 0, true);
  return eocd;
}

async function readBlobChunks(
  blob: Blob,
  onChunk: (chunk: Uint8Array) => void
): Promise<number> {
  const totalSize = blob.size;
  if (totalSize === 0) return 0;

  let totalRead = 0;
  if (typeof blob.slice === 'function') {
    for (let offset = 0; offset < totalSize; offset += ZIP_STREAM_CHUNK_BYTES) {
      const slice = blob.slice(offset, Math.min(totalSize, offset + ZIP_STREAM_CHUNK_BYTES));
      const buf = new Uint8Array(await slice.arrayBuffer());
      if (buf.byteLength > 0) {
        totalRead += buf.byteLength;
        onChunk(buf);
      }
    }
    return totalRead;
  }

  const full = new Uint8Array(await blob.arrayBuffer());
  if (full.byteLength > 0) {
    totalRead += full.byteLength;
    onChunk(full);
  }
  return totalRead;
}

async function encryptZipCryptoBlob(
  blob: Blob,
  crc: number,
  passwordBytes: Uint8Array,
  expectedSize: number
): Promise<Blob> {
  const cipher = new ZipCryptoCipher(passwordBytes);
  const header = new Uint8Array(12);
  fillRandomBytes(header.subarray(0, 11));
  header[11] = (crc >>> 24) & 0xff;
  for (let i = 0; i < 12; i++) {
    header[i] = cipher.encryptByte(header[i]);
  }

  const encryptedBlobs: Blob[] = [];
  let pendingChunks: BlobPart[] = [header as BlobPart];
  let pendingBytes = header.byteLength;

  const bytesRead = await readBlobChunks(blob, (chunk) => {
    for (let i = 0; i < chunk.length; i++) {
      chunk[i] = cipher.encryptByte(chunk[i]);
    }
    pendingChunks.push(chunk as BlobPart);
    pendingBytes += chunk.byteLength;
    if (pendingBytes >= ZIP_ENCRYPT_BLOB_FLUSH_BYTES) {
      encryptedBlobs.push(new Blob(pendingChunks));
      pendingChunks = [];
      pendingBytes = 0;
    }
  });

  if (bytesRead !== expectedSize) {
    throw new Error('ZIP entry size changed while encrypting');
  }

  if (pendingChunks.length > 0) {
    encryptedBlobs.push(new Blob(pendingChunks));
  }

  return encryptedBlobs.length === 1 ? encryptedBlobs[0] : new Blob(encryptedBlobs);
}

/**
 * Incrementally assembles a STORE ZIP archive directly from Blob/Uint8Array parts
 * without allocating a single contiguous Uint8Array copy of the whole archive.
 */
export class ZipBlobBuilder {
  private readonly _encoder = new TextEncoder();
  private readonly _now: Date;
  private readonly _hasPassword: boolean;
  private readonly _password?: string;
  private readonly _passwordBytes?: Uint8Array;
  private readonly _gpFlags: number;
  private readonly _maxTotalBytes: number;
  private _localParts: BlobPart[] = [];
  private _centralParts: Uint8Array[] = [];
  private _offset = 0;
  private _centralSize = 0;
  private _entryCount = 0;
  private _finalized = false;

  constructor(password?: string, options?: ZipBlobBuilderOptions) {
    this._now = options?.now ?? new Date();
    this._hasPassword = typeof password === 'string' && password.length > 0;
    this._password = this._hasPassword ? password : undefined;
    this._passwordBytes = this._hasPassword ? this._encoder.encode(password!) : undefined;
    this._gpFlags = this._hasPassword ? (0x0800 | 0x0001) : 0x0800;
    const requestedMax = options?.maxTotalBytes;
    this._maxTotalBytes =
      typeof requestedMax === 'number' && Number.isFinite(requestedMax) && requestedMax > 0
        ? Math.min(Math.floor(requestedMax), MAX_ZIP32_BYTES)
        : MAX_ZIP32_BYTES;
  }

  public get entryCount(): number {
    return this._entryCount;
  }

  public get totalBytes(): number {
    return this._offset + this._centralSize + 22;
  }

  private assertCanAppend(
    nameBytesLength: number,
    plainSize: number,
    payloadSize: number
  ): void {
    if (this._finalized) {
      throw new Error('ZIP archive has already been finalized');
    }
    if (this._entryCount >= MAX_ZIP32_ENTRIES) {
      throw new Error(`ZIP archive exceeds maximum entry count (${MAX_ZIP32_ENTRIES})`);
    }
    if (
      !Number.isSafeInteger(plainSize) ||
      plainSize < 0 ||
      plainSize > MAX_ZIP32_BYTES ||
      payloadSize > MAX_ZIP32_BYTES ||
      this._offset > MAX_ZIP32_BYTES
    ) {
      throw new Error('ZIP entry exceeds 4 GiB ZIP32 limit');
    }
    const localHeaderSize = 30 + nameBytesLength;
    const centralHeaderSize = 46 + nameBytesLength;
    const nextOffset = this._offset + localHeaderSize + payloadSize;
    const nextCentralSize = this._centralSize + centralHeaderSize;
    const projectedTotal = nextOffset + nextCentralSize + 22;
    if (nextOffset > MAX_ZIP32_BYTES || projectedTotal > MAX_ZIP32_BYTES) {
      throw new Error('ZIP archive exceeds 4 GiB ZIP32 limit');
    }
    if (projectedTotal > this._maxTotalBytes) {
      const limitLabel =
        this._maxTotalBytes >= 1024 * 1024
          ? `${Math.round(this._maxTotalBytes / (1024 * 1024))} MiB`
          : `${this._maxTotalBytes} bytes`;
      throw new Error(
        `ZIP export exceeds maximum size limit (${limitLabel}). Try lower DPI, JPEG format, or fewer pages.`
      );
    }
  }

  public addEntry(entry: ZipEntryInput): void {
    const fileName = sanitizeZipEntryName(entry.name, this._entryCount);
    const nameBytes = this._encoder.encode(fileName);
    const plainData = entry.data;
    const plainSize = plainData.byteLength;
    const payloadSize = this._hasPassword ? plainSize + 12 : plainSize;

    this.assertCanAppend(nameBytes.length, plainSize, payloadSize);

    const crc = crc32(plainData);
    const { dosTime, dosDate } = dosDateTime(entry.modifiedAt ?? this._now);
    const localHeader = createLocalHeader(
      nameBytes,
      this._gpFlags,
      dosTime,
      dosDate,
      crc,
      payloadSize,
      plainSize
    );
    const centralHeader = createCentralHeader(
      nameBytes,
      this._gpFlags,
      dosTime,
      dosDate,
      crc,
      payloadSize,
      plainSize,
      this._offset
    );

    const payloadPart: BlobPart = this._hasPassword
      ? new Blob([encryptZipCryptoPayload(plainData, crc, this._password!) as BlobPart])
      : (plainData as BlobPart);

    this._localParts.push(localHeader as BlobPart, payloadPart);
    this._centralParts.push(centralHeader);
    this._centralSize += centralHeader.length;
    this._offset += localHeader.length + payloadSize;
    this._entryCount += 1;
  }

  public async addBlobEntry(name: string, blob: Blob, modifiedAt?: Date): Promise<void> {
    const fileName = sanitizeZipEntryName(name, this._entryCount);
    const nameBytes = this._encoder.encode(fileName);
    const plainSize = blob.size;
    const payloadSize = this._hasPassword ? plainSize + 12 : plainSize;

    this.assertCanAppend(nameBytes.length, plainSize, payloadSize);

    let crcState = 0xffffffff;
    const bytesRead = await readBlobChunks(blob, (chunk) => {
      crcState = crc32Update(crcState, chunk);
    });
    if (bytesRead !== plainSize) {
      throw new Error('ZIP entry size changed while computing CRC-32');
    }
    const crc = (crcState ^ 0xffffffff) >>> 0;

    // Re-check finalized state in case clear()/finalize() ran while awaiting blob reads
    this.assertCanAppend(nameBytes.length, plainSize, payloadSize);

    const { dosTime, dosDate } = dosDateTime(modifiedAt ?? this._now);
    const localHeader = createLocalHeader(
      nameBytes,
      this._gpFlags,
      dosTime,
      dosDate,
      crc,
      payloadSize,
      plainSize
    );
    const centralHeader = createCentralHeader(
      nameBytes,
      this._gpFlags,
      dosTime,
      dosDate,
      crc,
      payloadSize,
      plainSize,
      this._offset
    );

    const payloadPart: BlobPart = this._hasPassword
      ? await encryptZipCryptoBlob(blob, crc, this._passwordBytes!, plainSize)
      : blob;

    // Re-check finalized state after async encryption before mutating builder state
    this.assertCanAppend(nameBytes.length, plainSize, payloadSize);

    this._localParts.push(localHeader as BlobPart, payloadPart);
    this._centralParts.push(centralHeader);
    this._centralSize += centralHeader.length;
    this._offset += localHeader.length + payloadSize;
    this._entryCount += 1;
  }

  public finalize(): Blob {
    if (this._finalized) {
      throw new Error('ZIP archive has already been finalized');
    }
    const eocd = createEocd(this._entryCount, this._centralSize, this._offset);
    const parts: BlobPart[] = [
      ...this._localParts,
      ...(this._centralParts as BlobPart[]),
      eocd as BlobPart
    ];
    this._finalized = true;
    this._localParts = [];
    this._centralParts = [];
    return new Blob(parts, { type: 'application/zip' });
  }

  public clear(): void {
    this._localParts = [];
    this._centralParts = [];
    this._offset = 0;
    this._centralSize = 0;
    this._entryCount = 0;
    this._finalized = true;
  }
}

/**
 * Builds an uncompressed (STORE) ZIP archive byte buffer with UTF-8 filename flags
 * and optional ZipCrypto password encryption.
 */
export function buildZipArchive(entries: ZipEntryInput[], password?: string): Uint8Array {
  if (entries.length > MAX_ZIP32_ENTRIES) {
    throw new Error(`ZIP archive exceeds maximum entry count (${MAX_ZIP32_ENTRIES})`);
  }
  const encoder = new TextEncoder();
  const now = new Date();
  const localParts: Uint8Array[] = [];
  const centralParts: Uint8Array[] = [];
  const hasPassword = typeof password === 'string' && password.length > 0;
  const gpFlags = hasPassword ? (0x0800 | 0x0001) : 0x0800;
  let offset = 0;
  let centralSize = 0;

  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    const fileName = sanitizeZipEntryName(entry.name, i);
    const nameBytes = encoder.encode(fileName);
    const plainData = entry.data;
    const crc = crc32(plainData);
    const payload = hasPassword ? encryptZipCryptoPayload(plainData, crc, password!) : plainData;
    const { dosTime, dosDate } = dosDateTime(entry.modifiedAt ?? now);

    const localHeader = createLocalHeader(
      nameBytes,
      gpFlags,
      dosTime,
      dosDate,
      crc,
      payload.length,
      plainData.length
    );
    const centralHeader = createCentralHeader(
      nameBytes,
      gpFlags,
      dosTime,
      dosDate,
      crc,
      payload.length,
      plainData.length,
      offset
    );

    if (offset + localHeader.length + payload.length > MAX_ZIP32_BYTES) {
      throw new Error('ZIP archive exceeds 4 GiB ZIP32 limit');
    }

    localParts.push(localHeader, payload);
    centralParts.push(centralHeader);
    centralSize += centralHeader.length;
    offset += localHeader.length + payload.length;
  }

  const eocd = createEocd(entries.length, centralSize, offset);
  const totalLength = offset + centralSize + eocd.length;
  if (totalLength > MAX_ZIP32_BYTES) {
    throw new Error('ZIP archive exceeds 4 GiB ZIP32 limit');
  }
  const out = new Uint8Array(totalLength);
  let cursor = 0;
  for (const part of localParts) {
    out.set(part, cursor);
    cursor += part.length;
  }
  for (const part of centralParts) {
    out.set(part, cursor);
    cursor += part.length;
  }
  out.set(eocd, cursor);
  return out;
}

export function buildZipBlob(entries: ZipEntryInput[], password?: string): Blob {
  const builder = new ZipBlobBuilder(password);
  for (const entry of entries) {
    builder.addEntry(entry);
  }
  return builder.finalize();
}
