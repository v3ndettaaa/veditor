import { extensionApi } from '../utils/browser-compat';

export function resolveAssetUrl(path: string): string {
  try {
    const extUrl = extensionApi.runtime.getURL(path);
    if (extUrl && extUrl !== path) {
      return extUrl;
    }
  } catch (_) {
    // ignore
  }
  if (typeof window !== 'undefined' && window.location?.href) {
    try {
      return new URL(path || './', window.location.href).href;
    } catch (_) {
      // ignore
    }
  }
  return path ? `./${path.replace(/^\.?\//, '')}` : './';
}

// Every PDF.js worker needs the same offline resources, including the
// JPEG 2000 and JBIG2 decoders used by scanned books and their thumbnails.
export function pdfResourceOptions() {
  const base = resolveAssetUrl('');
  return {
    cMapUrl: `${base}cmaps/`,
    cMapPacked: true,
    standardFontDataUrl: `${base}standard_fonts/`,
    wasmUrl: `${base}wasm/`
  };
}
