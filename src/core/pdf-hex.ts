import { CharCodes, PDFHexString, PDFObjectParser, PDFString } from 'pdf-lib';

const { fromHex } = Uint8Array as Uint8ArrayConstructor & { fromHex?: (hex: string) => Uint8Array };
const ascii = new TextDecoder('utf-8', { fatal: true });

// pdf-lib 1.17 builds a chain of one-character strings for each hex token.
// Handwritten notes can contain millions of digits. Fix the shared reader so
// incremental slices, full loads and compressed object streams all use the
// same bounded allocation. A truncated slice must throw before allocating.
type ParserStream = ConstructorParameters<typeof PDFObjectParser>[0];
Object.assign(PDFObjectParser.prototype, {
  parseHexString(this: { bytes: ParserStream }): PDFHexString {
    const { bytes } = this;
    bytes.assertNext(CharCodes.LessThan);
    const start = bytes.offset();
    const close = CharCodes.GreaterThan;
    while (!bytes.done() && bytes.peek() !== close) bytes.next();
    const end = bytes.offset();
    bytes.assertNext(CharCodes.GreaterThan);
    return PDFHexString.of(ascii.decode(bytes.slice(start, end)));
  }
});

// pdf-lib's UTF-16 decoder spreads the entire code point array into one
// function call, exceeding the JS argument limit on long annotation models.
export function decodePdfText(value: PDFHexString | PDFString): string {
  if (value instanceof PDFHexString) {
    // PDF hex tokens may include whitespace between any two digits.
    const hex = value.asString().replace(/[\x00\t\n\f\r ]+/g, '');
    const bom = hex.slice(0, 4).toUpperCase();
    if (bom === 'FEFF' || bom === 'FFFE') {
      const bytes = fromHex && hex.length % 2 === 0
        ? fromHex(hex) : PDFHexString.of(hex).asBytes();
      return new TextDecoder(bom === 'FEFF' ? 'utf-16be' : 'utf-16le').decode(bytes);
    }
    return PDFHexString.of(hex).decodeText();
  }
  return value.decodeText();
}

// Keep the existing UTF-16BE PDF representation without building a JS array
// of code points and a string fragment for every pen coordinate.
export function encodePdfText(text: string): PDFHexString {
  const digits = '0123456789ABCDEF';
  const hex = new Uint8Array(4 + text.length * 4);
  hex.set([70, 69, 70, 70]); // FEFF
  for (let i = 0, p = 4; i < text.length; i++) {
    const code = text.charCodeAt(i);
    hex[p++] = digits.charCodeAt(code >>> 12);
    hex[p++] = digits.charCodeAt((code >>> 8) & 15);
    hex[p++] = digits.charCodeAt((code >>> 4) & 15);
    hex[p++] = digits.charCodeAt(code & 15);
  }
  return PDFHexString.of(ascii.decode(hex));
}
