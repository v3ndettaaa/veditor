/**
 * Export input validation & error classification helpers.
 *
 * `pdf-lib` does not implement PDF decryption or authenticated modification of
 * encrypted input PDFs; loading an encrypted file with `ignoreEncryption: true`
 * mixes ciphertext and plaintext streams under the original `/Encrypt` trailer
 * (corrupting newly added streams) or silently strips protection on page copy.
 *
 * These helpers ensure password-protected/encrypted inputs fail safely BEFORE
 * any mutation or disk write while keeping legitimate password-protected
 * exports of unencrypted inputs fully functional.
 */

import { EncryptedPDFError, PDFDocument, PDFName, ParseSpeeds } from 'pdf-lib';
import { pdfBytesMayBeEncrypted } from './print-utils';

export const ENCRYPTED_INPUT_PDF_ERROR_CODE = 'ENCRYPTED_INPUT_PDF';
export const FORM_APPEARANCE_ERROR_CODE = 'FORM_APPEARANCE_ERROR';

export class EncryptedInputPdfError extends Error {
  public readonly code = ENCRYPTED_INPUT_PDF_ERROR_CODE;

  constructor(
    message = 'Saving or exporting edits to password-protected or encrypted PDFs is not supported because preserving encryption safely is unavailable. The original file was not modified.'
  ) {
    super(message);
    this.name = 'EncryptedInputPdfError';
  }
}

export class FormAppearanceError extends Error {
  public readonly code = FORM_APPEARANCE_ERROR_CODE;

  constructor(message: string) {
    super(message);
    this.name = 'FormAppearanceError';
  }
}

export function isEncryptedInputPdfError(err: unknown): err is EncryptedInputPdfError {
  if (err instanceof EncryptedInputPdfError) return true;
  if (!err || typeof err !== 'object') return false;
  const candidate = err as { name?: unknown; code?: unknown };
  return (
    candidate.code === ENCRYPTED_INPUT_PDF_ERROR_CODE ||
    candidate.name === 'EncryptedInputPdfError'
  );
}

export function isFormAppearanceError(err: unknown): err is FormAppearanceError {
  if (err instanceof FormAppearanceError) return true;
  if (!err || typeof err !== 'object') return false;
  const candidate = err as { name?: unknown; code?: unknown };
  return (
    candidate.code === FORM_APPEARANCE_ERROR_CODE ||
    candidate.name === 'FormAppearanceError'
  );
}

/**
 * Returns true when an error reported by the export worker is a deterministic
 * input or form validation failure that must be surfaced directly instead of
 * falling back to main-thread export.
 */
export function isNonRetryableExportError(err: unknown): boolean {
  return isEncryptedInputPdfError(err) || isFormAppearanceError(err);
}

/**
 * Loads a PDF for save/export using only authorized `pdf-lib` APIs
 * (`ignoreEncryption: false`). Any encrypted or password-protected input PDF
 * fails immediately with `EncryptedInputPdfError` before mutation or writing.
 */
export async function loadPdfDocumentForExport(
  bytes: Uint8Array,
  options?: { parseSpeed?: ParseSpeeds }
): Promise<PDFDocument> {
  let pdfDoc: PDFDocument;
  try {
    pdfDoc = await PDFDocument.load(bytes, {
      ignoreEncryption: false,
      updateMetadata: false,
      parseSpeed: options?.parseSpeed ?? ParseSpeeds.Fastest,
    });
  } catch (err) {
    if (
      err instanceof EncryptedPDFError ||
      (err instanceof Error && /encrypted/i.test(err.message))
    ) {
      throw new EncryptedInputPdfError();
    }
    throw err;
  }

  if (
    pdfDoc.isEncrypted ||
    Boolean(pdfDoc.context.trailerInfo.Encrypt) ||
    pdfDoc.catalog.has(PDFName.of('Encrypt'))
  ) {
    throw new EncryptedInputPdfError();
  }

  return pdfDoc;
}

/**
 * Fast pre-flight validation run before expensive canvas pre-rendering or
 * worker spawning. Uses `pdfBytesMayBeEncrypted` to keep unencrypted large
 * PDFs near-zero overhead on the main thread, and performs an authoritative
 * `loadPdfDocumentForExport` check whenever `/Encrypt` markers are detected.
 */
export async function assertExportInputSupported(parts: readonly Uint8Array[]): Promise<void> {
  let mightBeEncrypted = false;
  for (const part of parts) {
    if (pdfBytesMayBeEncrypted(part)) {
      mightBeEncrypted = true;
      break;
    }
  }
  if (!mightBeEncrypted) return;

  let merged: Uint8Array;
  if (parts.length === 1) {
    merged = parts[0];
  } else {
    const total = parts.reduce((sum, p) => sum + p.byteLength, 0);
    merged = new Uint8Array(total);
    let offset = 0;
    for (const part of parts) {
      merged.set(part, offset);
      offset += part.byteLength;
    }
  }

  await loadPdfDocumentForExport(merged);
}
