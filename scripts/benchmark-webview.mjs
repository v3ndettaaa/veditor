// Inspect only the disposable WebView2 profile after a Windows smoke timeout.
import { chromium } from 'playwright';

const port = Number(process.argv[2]);
const browser = await chromium.connectOverCDP('http://127.0.0.1:' + port, { timeout: 5000 });
for (const page of browser.contexts().flatMap(context => context.pages())) {
  const state = await page.evaluate(() => ({
    origin: location.origin,
    state: document.readyState,
    visible: document.visibilityState,
    native: !!window.__TAURI_INTERNALS__,
    boot: window.benchmarkBoot,
    app: !!window.app,
    error: window.__appError?.slice(0, 120)
  }));
  console.log('::error::WebView2 ' + JSON.stringify(state));
}
await browser.close();
