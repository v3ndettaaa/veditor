// Prefer the native version and use Vite metadata in development and tests.
import { getElectronBridge, isDesktop } from './platform';

declare const __APP_VERSION__: string;

function buildTimeFallback(): string {
  try {
    return typeof __APP_VERSION__ === 'string' ? __APP_VERSION__ : '0.0.0';
  } catch {
    return '0.0.0';
  }
}

let cached: string | null = null;

export async function getAppVersion(): Promise<string> {
  if (cached) return cached;

  const electron = getElectronBridge();
  if (electron) {
    try {
      cached = await electron.getVersion();
      return cached;
    } catch (e) {
      console.warn('Could not read Electron app version:', e);
    }
  } else if (isDesktop()) {
    try {
      const { getVersion } = await import('@tauri-apps/api/app');
      cached = await getVersion();
      return cached;
    } catch (e) {
      console.warn('Could not read desktop app version:', e);
    }
  }

  cached = buildTimeFallback();
  return cached;
}
