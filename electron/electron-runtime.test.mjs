import { test } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const afterPack = require('./after-pack.cjs');

test('afterPack accepts Windows and rejects unsupported package targets', async () => {
  await afterPack({ electronPlatformName: 'win32' });
  await assert.rejects(afterPack({ electronPlatformName: 'unsupported' }), /Linux and Windows only/);
});

test('afterPack wraps Linux executable and launches native Wayland + pinch flags when WAYLAND_DISPLAY is set', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'veditor-afterpack-'));
  try {
    const exePath = path.join(tmpDir, 'veditor-electron');
    // Fake binary prints its argv and ELECTRON_OZONE_PLATFORM_HINT so we can verify real shell execution
    fs.writeFileSync(
      exePath,
      '#!/bin/sh\nprintf "HINT=%s\\n" "$ELECTRON_OZONE_PLATFORM_HINT"\nfor a in "$@"; do printf "ARG=%s\\n" "$a"; done\n',
      { mode: 0o755 }
    );

    await afterPack({
      electronPlatformName: 'linux',
      appOutDir: tmpDir,
      packager: { executableName: 'veditor-electron' }
    });

    assert.equal(fs.existsSync(path.join(tmpDir, 'veditor-electron.bin')), true);
    assert.equal(fs.existsSync(exePath), true);

    // 1. Wayland session -> forces --ozone-platform=wayland + --enable-pinch + --enable-smooth-scrolling
    const waylandOut = execFileSync(exePath, ['/tmp/sample.pdf'], {
      env: { PATH: process.env.PATH || '/usr/bin:/bin', WAYLAND_DISPLAY: 'wayland-1', XDG_SESSION_TYPE: 'wayland' },
      encoding: 'utf8'
    });
    assert.match(waylandOut, /HINT=wayland/);
    assert.match(waylandOut, /ARG=--ozone-platform=wayland/);
    assert.match(waylandOut, /ARG=--enable-pinch/);
    assert.match(waylandOut, /ARG=--enable-smooth-scrolling/);
    assert.match(waylandOut, /ARG=\/tmp\/sample\.pdf/);

    // 2. Symlink invocation (like /usr/bin/veditor-electron -> /opt/veditor/veditor-electron in .deb)
    const symlinkDir = fs.mkdtempSync(path.join(os.tmpdir(), 'veditor-symlink-'));
    try {
      const linkPath = path.join(symlinkDir, 'veditor-electron');
      fs.symlinkSync(exePath, linkPath);
      const linkOut = execFileSync(linkPath, [], {
        env: { PATH: process.env.PATH || '/usr/bin:/bin', WAYLAND_DISPLAY: 'wayland-1' },
        encoding: 'utf8'
      });
      assert.match(linkOut, /ARG=--ozone-platform=wayland/);
    } finally {
      fs.rmSync(symlinkDir, { recursive: true, force: true });
    }

    // 3. Explicit --ozone-platform=x11 override is respected
    const overrideOut = execFileSync(exePath, ['--ozone-platform=x11'], {
      env: { PATH: process.env.PATH || '/usr/bin:/bin', WAYLAND_DISPLAY: 'wayland-1' },
      encoding: 'utf8'
    });
    assert.doesNotMatch(overrideOut, /ARG=--ozone-platform=wayland/);
    assert.match(overrideOut, /ARG=--ozone-platform=x11/);

    // 4. Non-Wayland X11 session falls back to --ozone-platform-hint=auto
    const x11Out = execFileSync(exePath, [], {
      env: { PATH: process.env.PATH || '/usr/bin:/bin', DISPLAY: ':0', XDG_SESSION_TYPE: 'x11' },
      encoding: 'utf8'
    });
    assert.match(x11Out, /HINT=auto/);
    assert.match(x11Out, /ARG=--ozone-platform-hint=auto/);
    assert.match(x11Out, /ARG=--enable-pinch/);
    assert.doesNotMatch(x11Out, /ARG=--no-sandbox/);

    // 5. AppImage launch without SUID chrome-sandbox injects --no-sandbox automatically
    //    so Linux file manager "Open With" never silently crashes.
    const appImageOut = execFileSync(exePath, ['file:///tmp/my%20doc.pdf'], {
      env: {
        PATH: process.env.PATH || '/usr/bin:/bin',
        WAYLAND_DISPLAY: 'wayland-1',
        APPIMAGE: '/home/user/Applications/veditor.AppImage'
      },
      encoding: 'utf8'
    });
    assert.match(appImageOut, /ARG=--no-sandbox/);
    assert.match(appImageOut, /ARG=file:\/\/\/tmp\/my%20doc\.pdf/);

    // 6. Explicit --no-sandbox is not duplicated
    const explicitNoSandboxOut = execFileSync(exePath, ['--no-sandbox', '/tmp/a.pdf'], {
      env: {
        PATH: process.env.PATH || '/usr/bin:/bin',
        APPIMAGE: '/home/user/Applications/veditor.AppImage'
      },
      encoding: 'utf8'
    });
    assert.equal((explicitNoSandboxOut.match(/ARG=--no-sandbox/g) || []).length, 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

function createPreloadHarness() {
  const preloadCode = fs.readFileSync(path.resolve(process.cwd(), 'electron/preload.cjs'), 'utf8');

  let nowMs = 1000;
  let nextTimerId = 1;
  let nextRafId = 1;
  const timers = new Map();
  const rafs = new Map();
  const windowListeners = new Map();
  const ipcListeners = new Map();
  let visualZoomLimits = null;

  class MockNode {}
  class MockElement extends MockNode {
    constructor(id) {
      super();
      this.id = id;
      this.isConnected = true;
      this.dataset = {};
      this.scrollTop = 0;
      this.scrollLeft = 0;
      this.scrollHeight = 50000;
      this.scrollWidth = 1200;
      this.clientHeight = 900;
      this.clientWidth = 1200;
      this.dispatched = [];
      this.children = [];
      this.listeners = new Map();
    }
    contains(node) {
      return node === this || this.children.includes(node);
    }
    closest() {
      return null;
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    removeEventListener(type, fn) {
      const list = this.listeners.get(type);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    }
    emitLocal(type, evt = {}) {
      for (const fn of [...(this.listeners.get(type) || [])]) fn(evt);
    }
    dispatchEvent(evt) {
      this.dispatched.push(evt);
      return true;
    }
  }

  class MockWheelEvent {
    constructor(type, init = {}) {
      this.type = type;
      this.isTrusted = false;
      Object.assign(this, init);
      this.defaultPrevented = false;
    }
    preventDefault() {
      this.defaultPrevented = true;
    }
  }

  class MockCustomEvent {
    constructor(type, init = {}) {
      this.type = type;
      this.detail = init.detail;
    }
  }

  const scroller = new MockElement('document-scroll-container');
  const pageNode = new MockElement('page-1');
  scroller.children.push(pageNode);
  const viewport = new MockElement('app-viewport-container');
  const gapNode = new MockElement('viewport-gap');
  viewport.children.push(scroller, gapNode);

  const mockWindow = {
    innerWidth: 1440,
    innerHeight: 900,
    addEventListener(type, fn) {
      if (!windowListeners.has(type)) windowListeners.set(type, []);
      windowListeners.get(type).push(fn);
    },
    setTimeout(fn, delay) {
      const id = nextTimerId++;
      timers.set(id, { fn, runAt: nowMs + delay });
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
    requestAnimationFrame(fn) {
      const id = nextRafId++;
      rafs.set(id, fn);
      return id;
    },
    cancelAnimationFrame(id) {
      rafs.delete(id);
    }
  };

  const mockDocument = {
    getElementById(id) {
      if (id === 'document-scroll-container') return scroller;
      if (id === 'app-viewport-container') return viewport;
      return null;
    }
  };

  const mockElectron = {
    contextBridge: { exposeInMainWorld() {} },
    ipcRenderer: {
      invoke: async () => null,
      send() {},
      on(ch, fn) {
        ipcListeners.set(ch, fn);
      },
      removeListener() {}
    },
    webFrame: {
      setVisualZoomLevelLimits(min, max) {
        visualZoomLimits = [min, max];
      },
      setZoomFactor() {}
    }
  };

  const sandbox = {
    require: (mod) => {
      if (mod === 'electron') return mockElectron;
      throw new Error(`Sandboxed preload must not require ${mod}`);
    },
    process: { platform: 'linux' },
    window: mockWindow,
    document: mockDocument,
    performance: { now: () => nowMs },
    Node: MockNode,
    Element: MockElement,
    WheelEvent: MockWheelEvent,
    CustomEvent: MockCustomEvent,
    console
  };

  vm.runInNewContext(preloadCode, sandbox);
  for (const fn of windowListeners.get('DOMContentLoaded') || []) fn();

  const fireWheel = (evt) => {
    for (const fn of windowListeners.get('wheel') || []) fn(evt);
  };

  const flushTimers = () => {
    for (const [id, t] of [...timers.entries()]) {
      if (nowMs >= t.runAt) {
        timers.delete(id);
        t.fn();
      }
    }
  };

  const stepRaf = (advanceMs) => {
    nowMs += advanceMs;
    const batch = [...rafs.entries()];
    rafs.clear();
    for (const [, fn] of batch) fn(nowMs);
  };

  return {
    get nowMs() { return nowMs; },
    advance(ms) { nowMs += ms; },
    rafs,
    timers,
    ipcListeners,
    visualZoomLimits,
    scroller,
    pageNode,
    gapNode,
    MockWheelEvent,
    fireWheel,
    flushTimers,
    stepRaf
  };
}

test('preload Linux fallback kinetic scroller glides on abrupt X11 flick, survives frame spikes, brakes on reverse, and forwards gap pinch', () => {
  const h = createPreloadHarness();
  assert.deepEqual(h.visualZoomLimits, [1, 3]);

  // 1. Brisk downward flick with constant speed (X11 style, no native compositor fling)
  for (let i = 0; i < 4; i++) {
    h.advance(10);
    h.fireWheel(new h.MockWheelEvent('wheel', { deltaX: 0, deltaY: 36, deltaMode: 0, target: h.pageNode }));
  }
  assert.equal(h.scroller.dataset.kineticScrolling, '1');

  // Snapshot rAF runs, native compositor does NOT advance scrollTop afterward
  h.stepRaf(8);
  h.advance(56);
  h.flushTimers();
  assert.equal(h.rafs.size, 1, 'fallback coast should start on X11 when no native fling moved scrollTop');

  const topBeforeCoast = h.scroller.scrollTop;
  h.stepRaf(400); // simulate huge main-thread spike
  assert.ok(h.scroller.scrollTop > topBeforeCoast);
  assert.equal(h.rafs.size, 1, 'coast must continue after frame spike');
  assert.equal(h.scroller.dataset.kineticScrolling, '1');

  // Opposite-direction wheel brakes immediately and emits veditor:kinetic-scroll-end
  h.fireWheel(new h.MockWheelEvent('wheel', { deltaX: 0, deltaY: -12, deltaMode: 0, target: h.pageNode }));
  // Cancel snapshot rAF or verify coast stopped (only nativeSnapRaf remains, not coastRaf)
  assert.equal(h.scroller.dataset.kineticScrolling, undefined);
  assert.ok(
    h.scroller.dispatched.some((e) => e.type === 'veditor:kinetic-scroll-end'),
    'must emit veditor:kinetic-scroll-end when braking'
  );

  // Pinch (ctrl+wheel) landing over viewport gap forwards synthetic ctrl+wheel to scroller
  h.scroller.dispatched = [];
  const gapPinch = new h.MockWheelEvent('wheel', {
    deltaX: 0,
    deltaY: -20,
    deltaMode: 0,
    ctrlKey: true,
    isTrusted: true,
    clientX: 500,
    clientY: 400,
    target: h.gapNode
  });
  h.fireWheel(gapPinch);
  assert.equal(gapPinch.defaultPrevented, true);
  assert.equal(h.scroller.dispatched.length, 1);
  assert.equal(h.scroller.dispatched[0].ctrlKey, true);
  assert.equal(h.scroller.dispatched[0].deltaY, -20);

  // Trusted ctrl+wheel suppresses native:pinch-zoom-fallback for 600ms
  h.scroller.dispatched = [];
  const fallbackHandler = h.ipcListeners.get('native:pinch-zoom-fallback');
  assert.ok(fallbackHandler);
  fallbackHandler({}, 'in');
  assert.equal(h.scroller.dispatched.length, 0, 'fallback zoom must be ignored right after real ctrl+wheel pinch');

  // After 650ms idle, fallback dispatches a gentle ±16 deltaY
  h.advance(650);
  fallbackHandler({}, 'in');
  assert.equal(h.scroller.dispatched.length, 1);
  assert.equal(h.scroller.dispatched[0].deltaY, -16);
});

test('preload detects native Wayland compositor fling and never launches duplicate JS coast', () => {
  const h = createPreloadHarness();

  // Brisk swipe
  for (let i = 0; i < 4; i++) {
    h.advance(10);
    h.scroller.scrollTop += 36;
    h.fireWheel(new h.MockWheelEvent('wheel', { deltaX: 0, deltaY: 36, deltaMode: 0, target: h.pageNode }));
  }
  assert.equal(h.scroller.dataset.kineticScrolling, '1');

  // Post-wheel snapshot captures scrollTop
  h.stepRaf(8);
  const snapTop = h.scroller.scrollTop;

  // Native Wayland compositor advances scrollTop on its own before LIFT_DETECT_MS
  h.scroller.scrollTop += 64;
  h.advance(56);
  h.flushTimers();

  // JS coast MUST NOT start (no rAF scheduled), while kineticScrolling stays active during native glide
  assert.equal(h.rafs.size, 0, 'JS coast must not start when native Wayland fling is already moving scrollTop');
  assert.equal(h.scroller.dataset.kineticScrolling, '1');
  assert.equal(h.scroller.scrollTop, snapTop + 64);

  // Native compositor continues sending passive scroll events for 100ms
  h.advance(40);
  h.scroller.scrollTop += 30;
  h.scroller.emitLocal('scroll');
  h.flushTimers();
  assert.equal(h.scroller.dataset.kineticScrolling, '1');

  // Once native fling goes idle for NATIVE_FLING_IDLE_MS (72ms), flag clears and settled event fires
  h.advance(80);
  h.flushTimers();
  assert.equal(h.scroller.dataset.kineticScrolling, undefined);
  assert.ok(h.scroller.dispatched.some((e) => e.type === 'veditor:kinetic-scroll-end'));
});

test('preload does not launch phantom JS coast after decelerating Wayland fling wheel tail finishes', () => {
  const h = createPreloadHarness();

  // Simulate Chromium FlingController emitting smoothly decelerating wheel events until momentum runs out
  const deltas = [48, 42, 36, 28, 20, 14, 9, 6, 3.5, 2];
  for (const dy of deltas) {
    h.advance(10);
    h.scroller.scrollTop += dy;
    h.fireWheel(new h.MockWheelEvent('wheel', { deltaX: 0, deltaY: dy, deltaMode: 0, target: h.pageNode }));
  }
  assert.equal(h.scroller.dataset.kineticScrolling, '1');

  const topAtEnd = h.scroller.scrollTop;
  h.stepRaf(8);
  h.advance(60);
  h.flushTimers();

  // Zero JS coast rAF, zero extra pixel drift, settled event fires immediately
  assert.equal(h.rafs.size, 0, 'must not start JS coast after a decelerating native fling tail');
  assert.equal(h.scroller.scrollTop, topAtEnd, 'scrollTop must not drift after momentum ends');
  assert.equal(h.scroller.dataset.kineticScrolling, undefined);
  assert.ok(h.scroller.dispatched.some((e) => e.type === 'veditor:kinetic-scroll-end'));
});

test('Electron Linux packaging generates a full NxN.png hicolor icon set, removes Electron from app metadata, and keeps electron only in release artifact names', async () => {
  const builderCfg = fs.readFileSync(path.resolve(process.cwd(), 'electron/electron-builder.yml'), 'utf8');
  assert.match(builderCfg, /executableName:\s*veditor\b/);
  assert.match(builderCfg, /icon:\s*build\/icons\b/);
  assert.match(builderCfg, /Icon:\s*veditor\b/);
  assert.match(builderCfg, /Name:\s*veditor\b/);
  assert.match(builderCfg, /StartupWMClass:\s*veditor\b/);
  assert.doesNotMatch(builderCfg, /Name:\s*veditor\s*\(Electron\)/i);
  assert.doesNotMatch(builderCfg, /Icon:\s*veditor-electron\b/);
  assert.match(builderCfg, /artifactName:\s*veditor-electron-\$\{version\}-linux-\$\{arch\}\.\$\{ext\}/);
  assert.doesNotMatch(builderCfg, /icon:\s*\.\.\/src-tauri\/icons\/icon\.png/);

  const electronPkg = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), 'electron/package.json'), 'utf8'));
  assert.equal(electronPkg.name, 'veditor');
  assert.doesNotMatch(electronPkg.description, /electron/i);

  const buildScript = fs.readFileSync(path.resolve(process.cwd(), 'electron/build-linux.mjs'), 'utf8');
  assert.match(buildScript, /ensureLinuxHicolorIcons/);

  const { ensureLinuxHicolorIcons, HICOLOR_SIZES, decodePngRgba } = await import('./generate-linux-icons.mjs');
  const tmpBuildDir = fs.mkdtempSync(path.join(os.tmpdir(), 'veditor-icons-'));
  const tmpIconsDir = path.join(tmpBuildDir, 'icons');
  try {
    ensureLinuxHicolorIcons({ iconsDir: tmpIconsDir, repoRoot: process.cwd() });

    // Root build/icon.png (512x512) must also exist for AppImage .DirIcon fallback
    assert.equal(fs.existsSync(path.join(tmpBuildDir, 'icon.png')), true);

    for (const size of HICOLOR_SIZES) {
      const filePath = path.join(tmpIconsDir, `${size}x${size}.png`);
      assert.equal(fs.existsSync(filePath), true, `Missing ${size}x${size}.png`);
      const buf = fs.readFileSync(filePath);
      // Verify PNG signature, exact IHDR dimensions, and decodable non-empty RGBA pixels
      assert.equal(buf.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
      assert.equal(buf.readUInt32BE(16), size, `Width mismatch for ${size}x${size}.png`);
      assert.equal(buf.readUInt32BE(20), size, `Height mismatch for ${size}x${size}.png`);
      assert.equal(buf[24], 8, `Bit depth mismatch for ${size}x${size}.png`);
      assert.equal(buf[25], 6, `Color type mismatch for ${size}x${size}.png`);

      const decoded = decodePngRgba(buf);
      assert.equal(decoded.width, size);
      assert.equal(decoded.height, size);
      let opaquePixels = 0;
      for (let i = 3; i < decoded.data.length; i += 4) {
        if (decoded.data[i] > 0) opaquePixels++;
      }
      assert.ok(opaquePixels > 0, `Generated ${size}x${size}.png should contain visible pixels`);
    }
  } finally {
    fs.rmSync(tmpBuildDir, { recursive: true, force: true });
  }
});

/**
 * Builds a minimal valid 64-bit little-endian ELF binary with a 1024-byte
 * `.upd_info` section and a trailing synthetic SquashFS payload so we can
 * verify in-place `.upd_info` embedding without external tools.
 */
function buildSyntheticAppImageElf(payloadBytes) {
  const shstrtab = Buffer.from('\0.shstrtab\0.upd_info\0', 'utf8');
  const shstrNameOff = 1;
  const updNameOff = '\0.shstrtab\0'.length;

  const shstrOffset = 64; // right after 64-byte ELF64 header
  const updOffset = Math.ceil((shstrOffset + shstrtab.length) / 16) * 16;
  const updSize = 1024;
  const shTableOffset = updOffset + updSize;
  const shentsize = 64;
  const shnum = 3; // [0] NULL, [1] .shstrtab, [2] .upd_info
  const elfSize = shTableOffset + shnum * shentsize;

  const buf = Buffer.alloc(elfSize + payloadBytes.length, 0);
  // ELF64 header
  buf.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1], 0); // Magic, ELFCLASS64, ELFDATA2LSB, EV_CURRENT
  buf.writeUInt16LE(2, 16); // ET_EXEC
  buf.writeUInt16LE(62, 18); // EM_X86_64
  buf.writeUInt32LE(1, 20); // EV_CURRENT
  buf.writeBigUInt64LE(BigInt(shTableOffset), 40); // e_shoff
  buf.writeUInt16LE(64, 52); // e_ehsize
  buf.writeUInt16LE(shentsize, 58); // e_shentsize
  buf.writeUInt16LE(shnum, 60); // e_shnum
  buf.writeUInt16LE(1, 62); // e_shstrndx = 1 (.shstrtab)

  // .shstrtab bytes
  shstrtab.copy(buf, shstrOffset);

  // Section header 1: .shstrtab
  const sh1 = shTableOffset + shentsize;
  buf.writeUInt32LE(shstrNameOff, sh1);
  buf.writeUInt32LE(3, sh1 + 4); // SHT_STRTAB
  buf.writeBigUInt64LE(BigInt(shstrOffset), sh1 + 24);
  buf.writeBigUInt64LE(BigInt(shstrtab.length), sh1 + 32);

  // Section header 2: .upd_info
  const sh2 = shTableOffset + 2 * shentsize;
  buf.writeUInt32LE(updNameOff, sh2);
  buf.writeUInt32LE(1, sh2 + 4); // SHT_PROGBITS
  buf.writeBigUInt64LE(BigInt(updOffset), sh2 + 24);
  buf.writeBigUInt64LE(BigInt(updSize), sh2 + 32);

  // Trailing SquashFS payload
  payloadBytes.copy(buf, elfSize);
  return { buf, elfSize, updOffset, updSize };
}

test('AppImage build injects dynamic X-AppImage-* desktop metadata, embeds ELF .upd_info cleanly, and wires .zsync in release workflow', async () => {
  const {
    APPIMAGE_VERSION_PLACEHOLDER,
    buildAppImageUpdateInfo,
    buildRuntimeBuilderConfigYaml,
    embedAppImageUpdateInfo,
    parseGitHubRepo,
    readAppImageUpdateInfo
  } = await import('./appimage-metadata.mjs');

  // 1. electron-builder.yml includes X-AppImage-* entries without hardcoding a version
  const templateYaml = fs.readFileSync(path.resolve(process.cwd(), 'electron/electron-builder.yml'), 'utf8');
  assert.match(templateYaml, /X-AppImage-Homepage:\s*https:\/\/github\.com\/v3ndettaaa\/veditor/);
  assert.match(templateYaml, /X-AppImage-Name:\s*veditor\b/);
  assert.match(templateYaml, /X-AppImage-Arch:\s*x86_64\b/);
  assert.match(templateYaml, /X-AppImage-UpdateURL:\s*https:\/\/github\.com\/v3ndettaaa\/veditor/);
  assert.ok(templateYaml.includes(APPIMAGE_VERSION_PLACEHOLDER));

  const runtimeYaml = buildRuntimeBuilderConfigYaml(templateYaml, '6.2.1');
  assert.doesNotMatch(runtimeYaml, new RegExp(APPIMAGE_VERSION_PLACEHOLDER));
  assert.match(runtimeYaml, /X-AppImage-Version:\s*"6\.2\.1"/);

  // 2. GitHub repo parsing & gh-releases-zsync pattern generation
  assert.deepEqual(
    parseGitHubRepo({ githubRepository: '', homepage: 'https://github.com/v3ndettaaa/veditor' }),
    { owner: 'v3ndettaaa', repo: 'veditor' }
  );
  assert.equal(
    buildAppImageUpdateInfo({
      owner: 'v3ndettaaa',
      repo: 'veditor',
      appImageFilename: 'veditor-electron-6.0.0-linux-x86_64.AppImage',
      version: '6.0.0'
    }),
    'gh-releases-zsync|v3ndettaaa|veditor|latest|veditor-electron-*-linux-x86_64.AppImage.zsync'
  );
  assert.equal(
    buildAppImageUpdateInfo({
      owner: 'v3ndettaaa',
      repo: 'veditor',
      appImageFilename: 'veditor-electron-6.0.0-linux-x64.AppImage',
      version: '6.0.0'
    }),
    'gh-releases-zsync|v3ndettaaa|veditor|latest|veditor-electron-*-linux-x64.AppImage.zsync'
  );

  // 3. In-place ELF64 .upd_info embedding preserves file size and SquashFS payload byte-for-byte
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'veditor-appimage-elf-'));
  try {
    const fakeSquashFs = Buffer.from('hsqs-FAKE-SQUASHFS-PAYLOAD-0123456789ABCDEF', 'utf8');
    const { buf, elfSize, updOffset, updSize } = buildSyntheticAppImageElf(fakeSquashFs);
    const appImagePath = path.join(tmpDir, 'veditor-electron-6.0.0-linux-x86_64.AppImage');
    fs.writeFileSync(appImagePath, buf);

    const upinfo = 'gh-releases-zsync|v3ndettaaa|veditor|latest|veditor-electron-*-linux-x86_64.AppImage.zsync';
    const embedded = embedAppImageUpdateInfo(appImagePath, upinfo);
    assert.equal(embedded, upinfo);
    assert.equal(readAppImageUpdateInfo(appImagePath), upinfo);

    const after = fs.readFileSync(appImagePath);
    assert.equal(after.length, buf.length, 'AppImage size must stay identical');
    assert.ok(after.subarray(elfSize).equals(fakeSquashFs), 'SquashFS payload must remain untouched');
    // Remainder of .upd_info section must be zero-padded
    const nulByte = after[updOffset + Buffer.byteLength(upinfo, 'utf8')];
    assert.equal(nulByte, 0);
    assert.equal(after[updOffset + updSize - 1], 0);

    // Oversized update info string must throw cleanly instead of corrupting adjacent sections
    assert.throws(() => embedAppImageUpdateInfo(appImagePath, 'x'.repeat(updSize)), /exceeds \.upd_info/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // 4. Release workflow installs zsync, verifies metadata, and uploads .AppImage.zsync
  const releaseYml = fs.readFileSync(path.resolve(process.cwd(), '.github/workflows/release.yml'), 'utf8');
  assert.match(releaseYml, /apt-get install -y zsync/);
  assert.match(releaseYml, /REQUIRE_ZSYNC:\s*"1"/);
  assert.match(releaseYml, /readelf -p \.upd_info/);
  assert.match(releaseYml, /dist\/electron\/\*electron\*\.AppImage\.zsync/);
});

test('desktop-integration decodes Linux file:// URIs (spaces & Persian UTF-8), skips flags, and registers default PDF opener with hicolor icons', async () => {
  const {
    parsePdfArg,
    extractPdfArg,
    buildLinuxDesktopEntry,
    updateMimeAppsList,
    registerDefaultPdfOpener
  } = require('./desktop-integration.cjs');
  const { ensureLinuxHicolorIcons } = await import('./generate-linux-icons.mjs');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'veditor-desktop-int-'));
  try {
    // 1. file:// URI with spaces + Persian UTF-8 characters
    const spacePdf = path.join(tmpDir, 'My Lecture Notes.pdf');
    const persianPdf = path.join(tmpDir, 'جزوه ریاضی ۱.pdf');
    fs.writeFileSync(spacePdf, '%PDF-1.4\n');
    fs.writeFileSync(persianPdf, '%PDF-1.4\n');

    const spaceUri = `file://${encodeURI(spacePdf)}`;
    const persianUri = `file://${encodeURI(persianPdf)}`;

    assert.equal(parsePdfArg(spaceUri), spacePdf);
    assert.equal(parsePdfArg(persianUri), persianPdf);
    assert.equal(parsePdfArg(`"${spacePdf}"`), spacePdf);
    assert.equal(parsePdfArg('My Lecture Notes.pdf', tmpDir), spacePdf);
    assert.equal(parsePdfArg('--no-sandbox'), null);
    assert.equal(
      extractPdfArg(['/usr/bin/veditor', '--no-sandbox', '--ozone-platform=wayland', spaceUri], tmpDir, true),
      spacePdf
    );

    // 2. Desktop entry has clean veditor branding (zero "Electron")
    const entry = buildLinuxDesktopEntry({
      execPath: '/home/user/My Apps/veditor.AppImage',
      iconPath: '/home/user/.local/share/icons/hicolor/256x256/apps/veditor.png'
    });
    assert.match(entry, /^Name=veditor$/m);
    assert.match(entry, /^Exec="\/home\/user\/My Apps\/veditor\.AppImage" %U$/m);
    assert.match(entry, /^MimeType=application\/pdf;$/m);
    assert.doesNotMatch(entry, /electron/i);

    // 3. mimeapps.list updater sets Default Applications and preserves unrelated associations
    const updatedMime = updateMimeAppsList(
      '[Default Applications]\ntext/plain=kate.desktop\napplication/pdf=okular.desktop\n\n[Added Associations]\napplication/pdf=okular.desktop;\n',
      'veditor.desktop'
    );
    assert.match(updatedMime, /text\/plain=kate\.desktop/);
    assert.match(updatedMime, /\[Default Applications\][\s\S]*application\/pdf=veditor\.desktop/);
    assert.match(updatedMime, /\[Added Associations\][\s\S]*application\/pdf=veditor\.desktop;okular\.desktop;/);

    // 4. Full Linux registration into isolated fake HOME
    const fakeHome = path.join(tmpDir, 'home');
    const fakeIcons = path.join(tmpDir, 'pkg-icons');
    ensureLinuxHicolorIcons({ iconsDir: fakeIcons, repoRoot: process.cwd() });

    const prevXdgData = process.env.XDG_DATA_HOME;
    const prevXdgConfig = process.env.XDG_CONFIG_HOME;
    delete process.env.XDG_DATA_HOME;
    delete process.env.XDG_CONFIG_HOME;
    try {
      const res = await registerDefaultPdfOpener({
        platform: 'linux',
        execPath: spacePdf,
        iconSourceDir: fakeIcons,
        homeDir: fakeHome,
        version: '6.1.0'
      });
      assert.equal(res.ok, true);
      assert.equal(res.os, 'linux');
      assert.equal(fs.existsSync(path.join(fakeHome, '.local/share/applications/veditor.desktop')), true);
      assert.equal(fs.existsSync(path.join(fakeHome, '.local/share/icons/hicolor/256x256/apps/veditor.png')), true);
      assert.equal(fs.existsSync(path.join(fakeHome, '.local/share/pixmaps/veditor.png')), true);
      const mimeContent = fs.readFileSync(path.join(fakeHome, '.config/mimeapps.list'), 'utf8');
      assert.match(mimeContent, /application\/pdf=veditor\.desktop/);
    } finally {
      if (prevXdgData !== undefined) process.env.XDG_DATA_HOME = prevXdgData;
      if (prevXdgConfig !== undefined) process.env.XDG_CONFIG_HOME = prevXdgConfig;
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Desktop builds remove native window controls bar and expose custom minimize/maximize/close window controls', () => {
  const electronMain = fs.readFileSync(path.resolve(process.cwd(), 'electron/main.cjs'), 'utf8');
  assert.match(electronMain, /frame:\s*false/);
  assert.match(electronMain, /ipcMain\.handle\('window:minimize'/);
  assert.match(electronMain, /ipcMain\.handle\('window:toggle-maximize'/);
  assert.match(electronMain, /ipcMain\.handle\('window:is-maximized'/);
  assert.match(electronMain, /window:maximized-changed/);

  const electronPreload = fs.readFileSync(path.resolve(process.cwd(), 'electron/preload.cjs'), 'utf8');
  assert.match(electronPreload, /minimizeWindow:\s*\(\)\s*=>\s*ipcRenderer\.invoke\('window:minimize'\)/);
  assert.match(electronPreload, /toggleMaximizeWindow:\s*\(\)\s*=>\s*ipcRenderer\.invoke\('window:toggle-maximize'\)/);
  assert.match(electronPreload, /isMaximized:\s*\(\)\s*=>\s*ipcRenderer\.invoke\('window:is-maximized'\)/);
  assert.match(electronPreload, /onMaximizedChanged:/);

  const tauriConf = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), 'src-tauri/tauri.conf.json'), 'utf8'));
  assert.equal(tauriConf.app.windows[0].decorations, false);

  const tauriCaps = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), 'src-tauri/capabilities/default.json'), 'utf8'));
  assert.ok(tauriCaps.permissions.includes('core:window:allow-minimize'));
  assert.ok(tauriCaps.permissions.includes('core:window:allow-toggle-maximize'));
  assert.ok(tauriCaps.permissions.includes('core:window:allow-is-maximized'));
  assert.ok(tauriCaps.permissions.includes('core:window:allow-start-dragging'));
});

test('Electron main and preload expose chunked incremental writes and reload-safe write session registry', () => {
  const electronMain = fs.readFileSync(path.resolve(process.cwd(), 'electron/main.cjs'), 'utf8');
  assert.match(electronMain, /createAtomicWriteSessionRegistry/);
  assert.match(electronMain, /ipcMain\.handle\(\s*'fs:write-incremental-begin'/);
  assert.match(electronMain, /writeSessions\.abortAll\(\)/);

  const electronPreload = fs.readFileSync(path.resolve(process.cwd(), 'electron/preload.cjs'), 'utf8');
  assert.match(electronPreload, /writeFileIncrementalBegin:/);
  assert.match(electronPreload, /ipcRenderer\.invoke\('fs:write-incremental-begin'/);
});

test('Electron main process avoids unpackaged chokidar, guards stdio EPIPE, and closes watcher synchronously on disconnect', () => {
  const electronMain = fs.readFileSync(path.resolve(process.cwd(), 'electron/main.cjs'), 'utf8');
  assert.doesNotMatch(electronMain, /require\(['"]chokidar['"]\)/);
  assert.match(electronMain, /err\.code === 'EPIPE'/);
  assert.match(electronMain, /fs\.watch\(folderPath/);
  assert.match(electronMain, /function stopLibraryWatcher\(/);
  assert.match(electronMain, /if\s*\(!folderPath\)\s*\{\s*return\s*\{\s*ok:\s*true\s*\};\s*\}/);
});

test('Electron recovers from renderer crashes and respects GPU driver restrictions', () => {
  const electronMain = fs.readFileSync(path.resolve(process.cwd(), 'electron/main.cjs'), 'utf8');
  assert.doesNotMatch(electronMain, /ignore-gpu-blocklist|msaa-sample-count|enable-gpu-rasterization/);
  assert.match(electronMain, /on\('render-process-gone'/);
  assert.match(electronMain, /on\('child-process-gone'/);
  assert.match(electronMain, /loadURL\('app:\/\/veditor\/index\.html'\)/);
});

test('electron-builder.yml packages every local Electron runtime module required by main.cjs and preload.cjs', () => {
  const electronDir = path.resolve(process.cwd(), 'electron');
  const builderYml = fs.readFileSync(path.join(electronDir, 'electron-builder.yml'), 'utf8');
  const filesSection = builderYml.match(/^files:\s*\n((?:\s+-\s+.+\n?)+)/m);
  assert.ok(filesSection, 'electron-builder.yml must declare a files: list');

  const packagedFiles = new Set(
    filesSection[1]
      .split(/\r?\n/)
      .map((line) => line.replace(/^\s*-\s*/, '').trim())
      .filter(Boolean)
  );

  const visited = new Set();
  const queue = ['main.cjs', 'preload.cjs'];
  while (queue.length > 0) {
    const relFile = queue.shift();
    if (!relFile || visited.has(relFile)) continue;
    visited.add(relFile);

    const absFile = path.join(electronDir, relFile);
    assert.equal(fs.existsSync(absFile), true, `Missing Electron runtime file: ${relFile}`);
    assert.equal(
      packagedFiles.has(relFile),
      true,
      `${relFile} is required at runtime in Electron but missing from electron-builder.yml files:`
    );

    const source = fs.readFileSync(absFile, 'utf8');
    const localRequireRe = /\brequire\(\s*['"](\.\/[^'"]+)['"]\s*\)/g;
    let match;
    while ((match = localRequireRe.exec(source)) !== null) {
      let target = match[1].replace(/^\.\//, '');
      if (!path.extname(target)) {
        if (fs.existsSync(path.join(electronDir, `${target}.cjs`))) target = `${target}.cjs`;
        else if (fs.existsSync(path.join(electronDir, `${target}.js`))) target = `${target}.js`;
      }
      if (!visited.has(target)) queue.push(target);
    }
  }
});






test('native PDF reader bounds IPC payloads and hashes the exact file, including a short tail', async () => {
  const { createPdfReader } = require('./pdf-reader.cjs');
  const { createHash } = require('node:crypto');
  const reader = createPdfReader();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'veditor-read-'));
  const file = path.join(tmp, 'book.pdf');
  try {
    const source = Buffer.alloc(8 * 1024 * 1024 + 5, 7);
    source.write('%%EOF', source.length - 5);
    fs.writeFileSync(file, source);
    const parts = [];
    let part;
    do {
      part = await reader.read(file, part?.id);
      assert.ok(part.chunk.length <= 4 * 1024 * 1024);
      assert.equal(part.size, source.length);
      parts.push(part.chunk);
    } while (part.id);
    assert.deepEqual(Buffer.concat(parts), source);
    assert.equal(part.revision, createHash('sha256').update(source).digest('hex'));
    const abandoned = await reader.read(file);
    await reader.close(abandoned.id);
    await assert.rejects(reader.read(file, abandoned.id), /Expired/);
    const changed = await reader.read(file);
    fs.truncateSync(file, 1);
    await assert.rejects(reader.read(file, changed.id), /Unexpected end/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('preview reads are bounded, clamp at EOF and reject changes between ranges', async () => {
  const { readPreviewRange } = require('./pdf-reader.cjs');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'veditor-preview-'));
  const file = path.join(tmp, 'preview.pdf');
  try {
    fs.writeFileSync(file, '0123456789');
    const start = await readPreviewRange(file, 0, 3);
    assert.equal(start.size, 10);
    const end = await readPreviewRange(file, 8, 32, start.mtimeMs);
    assert.equal(Buffer.from(end.bytes).toString(), '89');
    await assert.rejects(readPreviewRange(file, -1, 1), /Invalid/);
    await assert.rejects(readPreviewRange(file, 0, 1024 * 1024), /Invalid/);
    await assert.rejects(readPreviewRange(file, 0, 1, start.mtimeMs + 5), /changed/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('large PDF streams preserve byte order, the final revision and exclusive read ownership', async () => {
  const { createPdfReader } = require('./pdf-reader.cjs');
  const { createHash, randomBytes } = require('node:crypto');
  const reader = createPdfReader();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'veditor-stream-'));
  const file = path.join(tmp, 'book.pdf');
  try {
    const source = randomBytes(16 * 1024 * 1024 + 17);
    fs.writeFileSync(file, source);
    const first = await reader.read(file);
    assert.equal(first.stream, true);
    assert.ok(first.chunk.length <= 64 * 1024);
    assert.equal(reader.stream(file).status, 404);
    const response = reader.stream(first.id);
    assert.equal(response.status, 200);
    assert.equal(reader.stream(first.id).status, 404);
    await assert.rejects(reader.read(file, first.id), /Expired/);
    const parts = [first.chunk];
    for await (const part of response.body) {
      assert.ok(part.length <= 1024 * 1024);
      parts.push(part);
    }
    const last = await reader.read(file, first.id);
    assert.ok(last.chunk.length <= 64 * 1024);
    assert.equal(Number(response.headers.get('content-length')), source.length - first.chunk.length - last.chunk.length);
    assert.equal(last.revision, createHash('sha256').update(source).digest('hex'));
    assert.deepEqual(Buffer.concat([...parts, last.chunk]), source);
    assert.equal(reader.stream(first.id).status, 404);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('cancelled, interrupted or modified PDF streams cannot return a valid revision', async () => {
  const { createPdfReader } = require('./pdf-reader.cjs');
  const reader = createPdfReader();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'veditor-stream-'));
  const file = path.join(tmp, 'book.pdf');
  try {
    fs.writeFileSync(file, Buffer.alloc(16 * 1024 * 1024));
    const cancelled = await reader.read(file);
    const stream = reader.stream(cancelled.id).body.getReader();
    await stream.read();
    await stream.cancel();
    await assert.rejects(reader.read(file, cancelled.id), /Expired/);

    const modified = await reader.read(file);
    await reader.stream(modified.id).arrayBuffer();
    fs.utimesSync(file, 1, 1);
    await assert.rejects(reader.read(file, modified.id), /changed/);

    const interrupted = await reader.read(file);
    fs.truncateSync(file, 1);
    await assert.rejects(reader.stream(interrupted.id).arrayBuffer(), /Unexpected end/);
    await assert.rejects(reader.read(file, interrupted.id), /Expired/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
