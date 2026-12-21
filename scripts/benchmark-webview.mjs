// Inspect only the disposable WebView2 profile after a Windows smoke timeout.
// WebView2 targets can have type "webview" and be hidden by page-only APIs.
const port = Number(process.argv[2]);
const origin = 'http://127.0.0.1:' + port;
const report = data => console.log('::error::WebView2 ' + JSON.stringify(data).slice(0, 320));
const timer = setTimeout(() => { report('Inspection timed out'); process.exit(1); }, 8000);

async function inspect(target) {
  const endpoint = new URL(target.webSocketDebuggerUrl);
  if (endpoint.host !== new URL(origin).host || endpoint.protocol !== 'ws:') throw new Error('Unexpected endpoint');
  const socket = new WebSocket(endpoint);
  try {
    await new Promise((resolve, reject) => {
      socket.onopen = resolve;
      socket.onerror = () => reject(new Error('Cannot connect to WebView2 target'));
    });
    const result = await new Promise((resolve, reject) => {
      socket.onclose = () => reject(new Error('Target closed'));
      socket.onmessage = event => {
        const message = JSON.parse(event.data);
        if (message.id === 1) resolve(message.result?.result?.value ?? message.error);
      };
      socket.send(JSON.stringify({
        id: 1, method: 'Runtime.evaluate',
        params: { returnByValue: true, expression: `({
          origin: location.origin, state: document.readyState, visible: document.visibilityState,
          native: !!window.__TAURI_INTERNALS__, boot: window.benchmarkBoot, app: !!window.app,
          scripts: document.scripts.length, error: window.__appError?.slice(0, 100),
          title: document.title.slice(0, 60)
        })` }
      }));
    });
    report(result);
  } finally {
    socket.close();
  }
}

try {
  const targets = await (await fetch(origin + '/json/list')).json();
  report(targets.map(({ type, url }) => [type, url.split(/[?#]/)[0].slice(0, 80)]));
  for (const target of targets.filter(t => ['webview', 'page'].includes(t.type))) await inspect(target);
} catch (error) {
  report(error.cause?.message || error.message);
} finally {
  clearTimeout(timer);
}
