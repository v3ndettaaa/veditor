import { CharCodes, PDFHexString, PDFObjectParser, PDFString } from 'pdf-lib';

const { fromHex } = Uint8Array as Uint8ArrayConstructor & { fromHex?: (hex: string) => Uint8Array };
const ascii = new TextDecoder('utf-8', { fatal: true });
const utf16be = new TextDecoder('utf-16be');
const utf16le = new TextDecoder('utf-16le');

// Hex nibble lookup table: 0..15 for valid hex digits, 254 for PDF whitespace, 255 for non-hex.
const HEX_TABLE = new Uint8Array(128).fill(255);
for (let c = 48; c <= 57; c++) HEX_TABLE[c] = c - 48;       // '0'-'9'
for (let c = 65; c <= 70; c++) HEX_TABLE[c] = c - 65 + 10;  // 'A'-'F'
for (let c = 97; c <= 102; c++) HEX_TABLE[c] = c - 97 + 10; // 'a'-'f'
for (const ws of [0, 9, 10, 12, 13, 32]) HEX_TABLE[ws] = 254;

const HEX_DIGITS = new Uint8Array([
  48, 49, 50, 51, 52, 53, 54, 55, 56, 57, // 0-9
  65, 66, 67, 68, 69, 70,                 // A-F
]);

// ISO 32000-1 Annex D.2 PDFDocEncoding table matching pdf-lib byte-for-byte,
// used only when a PDFDocEncoding string exceeds safe JS apply() argument counts.
const PDF_DOC_TO_UNICODE = new Uint16Array(256);
for (let i = 0; i < 256; i++) PDF_DOC_TO_UNICODE[i] = i;
PDF_DOC_TO_UNICODE[0x16] = 0x0017;
PDF_DOC_TO_UNICODE[0x18] = 0x02d8;
PDF_DOC_TO_UNICODE[0x19] = 0x02c7;
PDF_DOC_TO_UNICODE[0x1a] = 0x02c6;
PDF_DOC_TO_UNICODE[0x1b] = 0x02d9;
PDF_DOC_TO_UNICODE[0x1c] = 0x02dd;
PDF_DOC_TO_UNICODE[0x1d] = 0x02db;
PDF_DOC_TO_UNICODE[0x1e] = 0x02da;
PDF_DOC_TO_UNICODE[0x1f] = 0x02dc;
PDF_DOC_TO_UNICODE[0x7f] = 0xfffd;
PDF_DOC_TO_UNICODE[0x80] = 0x2022;
PDF_DOC_TO_UNICODE[0x81] = 0x2020;
PDF_DOC_TO_UNICODE[0x82] = 0x2021;
PDF_DOC_TO_UNICODE[0x83] = 0x2026;
PDF_DOC_TO_UNICODE[0x84] = 0x2014;
PDF_DOC_TO_UNICODE[0x85] = 0x2013;
PDF_DOC_TO_UNICODE[0x86] = 0x0192;
PDF_DOC_TO_UNICODE[0x87] = 0x2044;
PDF_DOC_TO_UNICODE[0x88] = 0x2039;
PDF_DOC_TO_UNICODE[0x89] = 0x203a;
PDF_DOC_TO_UNICODE[0x8a] = 0x2212;
PDF_DOC_TO_UNICODE[0x8b] = 0x2030;
PDF_DOC_TO_UNICODE[0x8c] = 0x201e;
PDF_DOC_TO_UNICODE[0x8d] = 0x201c;
PDF_DOC_TO_UNICODE[0x8e] = 0x201d;
PDF_DOC_TO_UNICODE[0x8f] = 0x2018;
PDF_DOC_TO_UNICODE[0x90] = 0x2019;
PDF_DOC_TO_UNICODE[0x91] = 0x201a;
PDF_DOC_TO_UNICODE[0x92] = 0x2122;
PDF_DOC_TO_UNICODE[0x93] = 0xfb01;
PDF_DOC_TO_UNICODE[0x94] = 0xfb02;
PDF_DOC_TO_UNICODE[0x95] = 0x0141;
PDF_DOC_TO_UNICODE[0x96] = 0x0152;
PDF_DOC_TO_UNICODE[0x97] = 0x0160;
PDF_DOC_TO_UNICODE[0x98] = 0x0178;
PDF_DOC_TO_UNICODE[0x99] = 0x017d;
PDF_DOC_TO_UNICODE[0x9a] = 0x0131;
PDF_DOC_TO_UNICODE[0x9b] = 0x0142;
PDF_DOC_TO_UNICODE[0x9c] = 0x0153;
PDF_DOC_TO_UNICODE[0x9d] = 0x0161;
PDF_DOC_TO_UNICODE[0x9e] = 0x017e;
PDF_DOC_TO_UNICODE[0x9f] = 0xfffd;
PDF_DOC_TO_UNICODE[0xa0] = 0x20ac;
PDF_DOC_TO_UNICODE[0xad] = 0xfffd;

function decodeLargePdfDocEncodingBytes(bytes: Uint8Array): string {
  const chunkSize = 16384;
  let out = '';
  const codes = new Uint16Array(Math.min(bytes.byteLength, chunkSize));
  for (let offset = 0; offset < bytes.byteLength; offset += chunkSize) {
    const end = Math.min(bytes.byteLength, offset + chunkSize);
    const len = end - offset;
    for (let i = 0; i < len; i++) {
      codes[i] = PDF_DOC_TO_UNICODE[bytes[offset + i]];
    }
    out += String.fromCharCode.apply(null, codes.subarray(0, len) as unknown as number[]);
  }
  return out;
}

function decodeHexToBytes(raw: string, maxBytes?: number): Uint8Array | null {
  const len = raw.length;
  // Native decoding validates the digits too. Only try it when the entire
  // unpadded token fits the caller's limit, before allocating any output.
  if (fromHex && len % 2 === 0 && (maxBytes === undefined || len / 2 <= maxBytes)) {
    try {
      return fromHex(raw);
    } catch (err) {
      if (!(err instanceof SyntaxError)) throw err;
      // PDF also permits embedded whitespace and odd digit counts.
    }
  }
  let digitCount = 0;
  for (let i = 0; i < len; i++) {
    const code = raw.charCodeAt(i);
    if (code >= 128) return null;
    const nibble = HEX_TABLE[code];
    if (nibble === 254) continue;
    if (nibble === 255) {
      return null;
    } else {
      digitCount++;
    }
  }
  const byteLen = (digitCount + 1) >>> 1;
  if (maxBytes !== undefined && byteLen > maxBytes) {
    throw new Error(`PDF hex string exceeds maximum decoded size (${maxBytes} bytes)`);
  }
  if (byteLen === 0) return new Uint8Array(0);
  const out = new Uint8Array(byteLen);
  let outPos = 0;
  let high = -1;
  for (let i = 0; i < len; i++) {
    const nibble = HEX_TABLE[raw.charCodeAt(i)];
    if (nibble === 254) continue;
    if (high < 0) {
      high = nibble;
    } else {
      out[outPos++] = (high << 4) | nibble;
      high = -1;
    }
  }
  if (high >= 0) {
    out[outPos++] = high << 4;
  }
  return out;
}

// pdf-lib 1.17 builds a chain of one-character strings for each hex token.
// Handwritten notes can contain millions of digits. Fix the shared reader so
// incremental slices, full loads and compressed object streams all use the
// same bounded, zero-copy slice allocation. A truncated slice must throw before allocating.
type ParserStream = ConstructorParameters<typeof PDFObjectParser>[0];
Object.assign(PDFObjectParser.prototype, {
  parseHexString(this: { bytes: ParserStream }): PDFHexString {
    const { bytes } = this;
    bytes.assertNext(CharCodes.LessThan);
    const start = bytes.offset();
    const close = CharCodes.GreaterThan;
    const backing = (bytes as unknown as { bytes?: Uint8Array }).bytes;
    if (backing instanceof Uint8Array) {
      // Incomplete incremental windows are retried. Scan each window in native
      // code rather than calling peek/next for every byte of a large note.
      const terminator = backing.indexOf(close, start);
      bytes.moveTo(terminator < 0 ? backing.length : terminator);
    } else {
      while (!bytes.done() && bytes.peek() !== close) bytes.next();
    }
    const end = bytes.offset();
    bytes.assertNext(close);
    const raw = backing instanceof Uint8Array
      ? backing.subarray(start, end)
      : bytes.slice(start, end);
    return PDFHexString.of(ascii.decode(raw));
  }
});

// pdf-lib's UTF-16 decoder spreads the entire code point array into one
// function call, exceeding the JS argument limit on long annotation models.
// Keep PDFDocEncoding behavior identical to pdf-lib for normal strings while
// decoding large UTF-16 and large PDFDocEncoding payloads safely with optional
// caller-supplied length bounds.
export function decodePdfText(value: PDFHexString | PDFString, maxChars?: number): string {
  if (value instanceof PDFHexString) {
    const raw = value.asString();
    const maxBytes = maxChars !== undefined ? 2 + maxChars * 2 : undefined;
    const bytes = decodeHexToBytes(raw, maxBytes);
    if (bytes !== null) {
      if (bytes.byteLength >= 2) {
        const b0 = bytes[0];
        const b1 = bytes[1];
        if ((b0 === 0xfe && b1 === 0xff) || (b0 === 0xff && b1 === 0xfe)) {
          const charCount = (bytes.byteLength - 2) >>> 1;
          if (maxChars !== undefined && charCount > maxChars) {
            throw new Error(`Decoded PDF text exceeds maximum length (${maxChars} chars)`);
          }
          return (b0 === 0xfe ? utf16be : utf16le).decode(bytes);
        }
      }
      if (maxChars !== undefined && bytes.byteLength > maxChars) {
        throw new Error(`Decoded PDF text exceeds maximum length (${maxChars} chars)`);
      }
      if (bytes.byteLength > 32768) {
        return decodeLargePdfDocEncodingBytes(bytes);
      }
    }
    // Preserve exact pdf-lib behavior for small PDFDocEncoding and unusual hex tokens.
    const hex = raw.replace(/[\x00\t\n\f\r ]+/g, '');
    if (maxChars !== undefined) {
      const approxBytes = (hex.length + 1) >>> 1;
      if (approxBytes > 2 + maxChars * 2) {
        throw new Error(`Decoded PDF text exceeds maximum length (${maxChars} chars)`);
      }
    }
    const decoded = PDFHexString.of(hex).decodeText();
    if (maxChars !== undefined && decoded.length > maxChars) {
      throw new Error(`Decoded PDF text exceeds maximum length (${maxChars} chars)`);
    }
    return decoded;
  }

  const bytes = value.asBytes();
  if (bytes.byteLength >= 2) {
    const b0 = bytes[0];
    const b1 = bytes[1];
    if ((b0 === 0xfe && b1 === 0xff) || (b0 === 0xff && b1 === 0xfe)) {
      const charCount = (bytes.byteLength - 2) >>> 1;
      if (maxChars !== undefined && charCount > maxChars) {
        throw new Error(`Decoded PDF text exceeds maximum length (${maxChars} chars)`);
      }
      return (b0 === 0xfe ? utf16be : utf16le).decode(bytes);
    }
  }
  if (maxChars !== undefined && bytes.byteLength > maxChars) {
    throw new Error(`Decoded PDF text exceeds maximum length (${maxChars} chars)`);
  }
  if (bytes.byteLength > 32768) {
    return decodeLargePdfDocEncodingBytes(bytes);
  }
  return value.decodeText();
}

// Keep the existing UTF-16BE PDF representation without building a JS array
// of code points and a string fragment for every pen coordinate.
export function encodePdfText(text: string): PDFHexString {
  const hex = new Uint8Array(4 + text.length * 4);
  hex[0] = 70; // F
  hex[1] = 69; // E
  hex[2] = 70; // F
  hex[3] = 70; // F
  for (let i = 0, p = 4; i < text.length; i++) {
    const code = text.charCodeAt(i);
    hex[p++] = HEX_DIGITS[code >>> 12];
    hex[p++] = HEX_DIGITS[(code >>> 8) & 15];
    hex[p++] = HEX_DIGITS[(code >>> 4) & 15];
    hex[p++] = HEX_DIGITS[code & 15];
  }
  return PDFHexString.of(ascii.decode(hex));
}
