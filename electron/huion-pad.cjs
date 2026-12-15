'use strict';

const fs = require('node:fs');
const { spawn } = require('node:child_process');

// Linux tablet drivers expose the frame as a keypad (protected by WebHID).
// Match tablet Pad and Pen nodes across major tablet vendors; forward switches only, never coordinates.
const TABLET_VENDORS = new Set(['256c', '28bd', '056a', '2d1f', '5543', '2179']);
function matchesPad(name, vendor, _product, pen = false) {
  const v = String(vendor || '').toLowerCase().padStart(4, '0');
  name = String(name || '').replace(/_/g, ' ');
  if (!TABLET_VENDORS.has(v)) return false;
  if (/\b(?:keyboard|mouse|touchpad|consumer|system)\b/i.test(name)) return false;
  // Strip brand name "XP-Pen" so "XP-Pen ... Pad" isn't mistaken for a Pen node.
  const cleanName = String(name || '').replace(/\bxp[-_ ]?pen\b/gi, '');
  if (pen) return /\b(?:pen|stylus)\b/i.test(cleanName) && !/\bpad\b/i.test(cleanName);
  return /\b(?:pad|expresskeys?)\b/i.test(cleanName);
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
      // Negative keys distinguish pen switches from frame keys.
      if (pen) {
        if (type === 1 && (code === 0x14b || code === 0x14c) && (value === 0 || value === 1))
          send(code === 0x14b ? -2 : -1, value === 1);
        continue;
      }
      if (type === 1 && (value === 0 || value === 1)) {
        // KEY_MACRO1..24 and BTN_TRIGGER_HAPPY1..24 on programmable pads.
        if (code >= 0x290 && code < 0x290 + 24) send(code - 0x290 + 1, value === 1);
        else if (code >= 0x2c0 && code < 0x2c0 + 24) send(code - 0x2c0 + 1, value === 1);
        else if (code >= 0x100 && code <= 0x10f) send(code - 0xff, value === 1);
        else if (code >= 0x130 && code <= 0x135) send(code - 0x130 + 11, value === 1);
      }
    }
    rest = data.subarray(i);
  };
}

// systemd-udev can identify tablet frames even when the vendor or device
// name is unfamiliar. Never use a generic keyboard or mouse as a fallback.
function isTabletFrame(properties) {
  return /^E:ID_INPUT_TABLET_PAD=1$/m.test(properties) &&
    !/^E:ID_INPUT_(?:KEYBOARD|MOUSE|TOUCHPAD|TOUCHSCREEN)=1$/m.test(properties);
}

async function findInputs() {
  const pads = [];
  const pens = [];
  const base = '/sys/class/input';
  for (const entry of await fs.promises.readdir(base)) {
    if (!/^event\d+$/.test(entry)) continue;
    const read = async (file) =>
      (await fs.promises.readFile(base + '/' + entry + '/device/' + file, 'utf8')).trim();
    try {
      const name = await read('name');
      const vendor = await read('id/vendor');
      const product = await read('id/product');
      const devPath = '/dev/input/' + entry;
      if (matchesPad(name, vendor, product, true)) pens.push(devPath);
      else if (matchesPad(name, vendor, product, false)) pads.push(devPath);
      else if (!/keyboard|mouse|touchpad|consumer|system/i.test(name)) {
        const dev = (await fs.promises.readFile(base + '/' + entry + '/dev', 'utf8')).trim();
        if (!/^\d+:\d+$/.test(dev)) continue;
        const properties = await fs.promises.readFile('/run/udev/data/c' + dev, 'utf8');
        if (isTabletFrame(properties)) pads.push(devPath);
      }
    } catch {
      /* device removed */
    }
  }
  return { pads, pens };
}

function registerPad(win, ipcMain) {
  if (process.platform !== 'linux' || !['x64', 'arm64'].includes(process.arch)) return;
  let enabled = false,
    readers = new Map(),
    watcher,
    timer,
    generation = 0;
  function stop() {
    generation++;
    clearTimeout(timer);
    watcher?.close();
    watcher = undefined;
    for (const reader of readers.keys()) reader.kill();
    readers.clear();
  }
  function send(key, down, reason) {
    if (!win.isDestroyed() && win.isFocused() && win.webContents.getURL().startsWith('app://veditor/'))
      win.webContents.send('huion:pad', key, down, reason);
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
    const { pads, pens } = await findInputs().catch(() => ({ pads: [], pens: [] }));
    if (current !== generation) return;
    for (const [paths, pen] of [[pads, false], [pens, true]]) {
      const results = paths.map(path => openInput(path, pen, current));
      const ready = results.includes('open');
      const reason = ready ? undefined : results.includes('denied') ? 'denied' : paths.length ? 'unavailable' : 'missing';
      send(pen ? -3 : 0, ready, reason);
    }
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
    } catch (error) {
      return error.code === 'EACCES' || error.code === 'EPERM' ? 'denied' : 'unavailable';
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
    readers.set(reader, pen);
    const decode = decodePad(send, pen);
    reader.stdout.on('data', (data) => {
      if (current === generation) decode(data);
    });
    reader.on('error', () => {});
    reader.once('close', () => {
      if (current === generation) {
        readers.delete(reader);
        const stillOpen = Array.from(readers.values()).some((isPen) => isPen === pen);
        if (!stillOpen) send(status, false);
      }
    });
    return 'open';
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

module.exports = { registerPad, matchesPad, decodePad, isTabletFrame };
