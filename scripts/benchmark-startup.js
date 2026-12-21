// Loaded before the app in the temporary Tauri build. Keep diagnostics
// independent of the editor, its module imports and its PDF streaming API.
(() => {
  const root = document.currentScript.dataset.root;
  function mark(name, detail = '') {
    const bytes = Array.from(new TextEncoder().encode(JSON.stringify(detail.slice(0, 180))));
    return window.__TAURI_INTERNALS__.invoke('native_write_pdf_fast', {
      path: root + name + '.json', bytes, expectedRevision: null
    });
  }
  window.benchmarkBoot = 'loading';
  void mark('boot', document.visibilityState).then(
    () => { window.benchmarkBoot = 'ready'; },
    error => { window.benchmarkBoot = String(error).slice(0, 140); }
  );
  window.addEventListener('error', e => {
    if (e.message) void mark('exception', e.message);
  }, { once: true });
  window.addEventListener('unhandledrejection', e => {
    void mark('rejection', String(e.reason));
  }, { once: true });
  setTimeout(() => {
    const dialog = document.querySelector('[role="dialog"], .toast-label');
    void mark('startup', window.__appError || dialog?.textContent || document.visibilityState);
  }, 8000);
})();
