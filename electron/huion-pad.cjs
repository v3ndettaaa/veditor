'use strict';

const fs = require('node:fs');
const { spawn } = require('node:child_process');

// Linux hid-uclogic exposes the frame as a keypad (protected by WebHID).
// Only open H610X Pad and Pen nodes. Forward switches only, never coordinates.
function matchesPad(name, vendor, product, pen = false) {
  return (
    vendor === '256c' &&
    ['0064', '006d', '006e', '006f'].includes(product) &&
    /(?:H610X|HUION[_ -]T(?:212|229))\b/i.test(name) &&
    (pen ? /\bpen$/i : /\bpad$/i).test(name)
  );
}

// Linux x86_64/arm64 input_event: timeval, type, code, signed value.
// The pipe may split records at any byte boundary.
function decodePad(send, pen = false) {
  let rest = Buffer.alloc(0);
  return (chunk) => {
    const data = rest.length ? Buffer.concat([rest, chunk]) : chunk;
    let i = 0;
    for (; i + 24 <= data.length; i += 24) {
      const type = data.readUInt16LE(i + 16);
      const code = data.readUInt16LE(i + 18);
      const value = data.readInt32LE(i + 20);
      if (type === 0 && code === 3) send(pen ? -3 : 0, false); // SYN_DROPPED
      // Negative keys distinguish pen switches from the eight frame keys.
      if (pen) {
        if (type === 1 && (code === 0x14b || code === 0x14c) && (value === 0 || value === 1))
          send(code === 0x14b ? -2 : -1, value === 1);
        continue;
      }
      if (type === 1 && code >= 0x100 && code <= 0x107 && (value === 0 || value === 1))
        send(code - 0xff, value === 1);
    }
    rest = data.subarray(i);
  };
}

async function findInputs() {
  const inputs = new Map();
  const base = '/sys/class/input';
  for (const entry of await fs.promises.readdir(base)) {
    if (!/^event\d+$/.test(entry)) continue;
    const read = async (file) =>
      (await fs.promises.readFile(base + '/' + entry + '/device/' + file, 'utf8')).trim();
    try {
      const name = await read('name');
      const pen = /\bpen$/i.test(name);
      if (!inputs.has(pen) && matchesPad(name, await read('id/vendor'), await read('id/product'), pen))
        inputs.set(pen, '/dev/input/' + entry);
    } catch {
      /* device removed */
    }
  }
  return inputs;
}

function registerPad(win, ipcMain) {
  if (process.platform !== 'linux' || !['x64', 'arm64'].includes(process.arch)) return;
  let enabled = false,
    readers = new Set(),
    watcher,
    timer,
    generation = 0;
  function stop() {
    generation++;
    clearTimeout(timer);
    watcher?.close();
    watcher = undefined;
    for (const reader of readers) reader.kill();
    readers.clear();
  }
  function send(key, down) {
    if (!win.isDestroyed() && win.isFocused() && win.webContents.getURL().startsWith('app://veditor/'))
      win.webContents.send('huion:pad', key, down);
  }
  async function connect() {
    stop();
    if (!enabled || !win.isFocused()) return;
    const current = generation;
    try {
      watcher = fs.watch('/dev/input', (event, file) => {
        if (event !== 'rename' || !file?.startsWith('event')) return;
        clearTimeout(timer);
        timer = setTimeout(connect, 250);
      });
      watcher.on('error', () => {});
    } catch {
      /* hotplug unavailable */
    }
    const inputs = await findInputs().catch(() => new Map());
    if (current !== generation) return;
    if (!inputs.has(false)) send(0, false);
    send(-3, false);
    for (const [pen, path] of inputs) openInput(path, pen, current);
  }
  function openInput(path, pen, current) {
    const status = pen ? -3 : 0;
    let reader;
    // A blocking evdev read in Node's worker pool cannot be interrupted on
    // blur. Use a cancellable pipe, with no shell, polling or elevated access.
    let fd;
    try {
      fd = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
      reader = spawn('/usr/bin/cat', [], { stdio: [fd, 'pipe', 'ignore'] });
    } catch {
      return send(status, false);
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
    readers.add(reader);
    const decode = decodePad(send, pen);
    reader.stdout.on('data', (data) => {
      if (current === generation) decode(data);
    });
    reader.on('error', () => {});
    reader.once('close', () => {
      if (current === generation) {
        readers.delete(reader);
        send(status, false);
      }
    });
    send(status, true);
  }
  function toggle(event, value) {
    if (
      event.sender !== win.webContents ||
      event.senderFrame !== win.webContents.mainFrame ||
      !event.senderFrame.url.startsWith('app://veditor/')
    )
      return;
    if (enabled === (value === true)) return;
    enabled = value === true;
    void connect();
  }
  ipcMain.on('huion:watch', toggle);
  win.on('focus', connect);
  win.on('blur', stop);
  win.webContents.on('did-start-navigation', (_e, details) => {
    if (details.isMainFrame && !details.isSameDocument) {
      enabled = false;
      stop();
    }
  });
  win.once('closed', () => {
    stop();
    ipcMain.off('huion:watch', toggle);
  });
}

module.exports = { registerPad, matchesPad, decodePad };
