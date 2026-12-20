'use strict';

const { app, BrowserWindow, dialog, ipcMain, Menu, net, protocol, shell } = require('electron');
const crypto = require('node:crypto');
const { createPdfReader, readPreviewRange } = require('./pdf-reader.cjs');
const pdfReader = createPdfReader();
const { captureDestinationState, writeFailure, writePdfAtomically, createAtomicPdfWriteStream, writePdfIncrementally } = require('./atomic-write.cjs');
const { createAutoRecoverStore } = require('./autorecover-store.cjs');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const {
  extractPdfArg,
  parsePdfArg,
  registerDefaultPdfOpener
} = require('./desktop-integration.cjs');

// Ignore EPIPE when stdout/stderr is closed on detached GUI / AppImage launches.
for (const stream of [process.stdout, process.stderr]) {
  if (stream && typeof stream.on === 'function') {
    stream.on('error', (err) => {
      if (err && err.code === 'EPIPE') return;
    });
  }
}

app.setName('veditor');

// Raise GPU Canvas2D MSAA above Chromium's coarse 4x default so live scratchpad
// curves and diagonals have smooth multi-level anti-aliasing while keeping VRAM bounded.
app.commandLine.appendSwitch('canvas-msaa-sample-count', '8');
app.commandLine.appendSwitch('gpu-rasterization-msaa-sample-count', '8');

// Enable native Wayland (when active) and touchpad pinch / smooth scrolling on Linux.
if (process.platform === 'linux') {
  const hasExplicitOzone = process.argv.some((arg) => arg.startsWith('--ozone-platform'));
  const isWaylandSession = Boolean(
    process.env.WAYLAND_DISPLAY ||
      (process.env.XDG_SESSION_TYPE || '').toLowerCase() === 'wayland'
  );
  if (!hasExplicitOzone) {
    if (isWaylandSession) {
      app.commandLine.appendSwitch('ozone-platform', 'wayland');
    } else {
      app.commandLine.appendSwitch('ozone-platform-hint', 'auto');
    }
  }
  app.commandLine.appendSwitch('enable-pinch');
  app.commandLine.appendSwitch('enable-smooth-scrolling');
  app.commandLine.appendSwitch('enable-gpu-rasterization');
  app.commandLine.appendSwitch('ignore-gpu-blocklist');
  app.commandLine.appendSwitch(
    'enable-features',
    'UseOzonePlatform,TouchpadOverscrollHistoryNavigation,CanvasOopRasterization'
  );
}

// Register a stable privileged custom origin (`app://veditor`) BEFORE app is ready.
// This ensures IndexedDB & localStorage persist reliably across Linux AppImage launches
// (whose mount path `/tmp/.mount_*` changes every run) and allows ES modules & PDF.js
// web workers to load without `file://` CORS limitations.
protocol.registerSchemesAsPrivileged([
  {
    scheme: 'app',
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
      stream: true
    }
  }
]);

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.cjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.wasm': 'application/wasm',
  '.bcmap': 'application/octet-stream',
  '.pfb': 'application/octet-stream',
  '.icc': 'application/vnd.iccprofile',
  '.pdf': 'application/pdf'
};

function getWebRoot() {
  if (app.isPackaged) {
    return path.join(process.resourcesPath, 'web');
  }
  return path.resolve(__dirname, '..', 'dist', 'desktop');
}

function getPackagedIconsDir() {
  const candidates = app.isPackaged
    ? [path.join(process.resourcesPath, 'icons')]
    : [
        path.resolve(__dirname, 'build', 'icons'),
        path.resolve(__dirname, '..', 'src-tauri', 'icons')
      ];
  for (const dir of candidates) {
    if (fs.existsSync(dir)) return dir;
  }
  return '';
}

function getWindowIconPath() {
  const candidates = app.isPackaged
    ? [
        path.join(process.resourcesPath, 'icons', '256x256.png'),
        path.join(process.resourcesPath, 'icons', '512x512.png'),
        path.join(process.resourcesPath, 'web', 'icons', 'icon-128.png')
      ]
    : [
        path.resolve(__dirname, '..', 'src-tauri', 'icons', 'icon.png'),
        path.resolve(__dirname, '..', 'public', 'icons', 'icon-128.png')
      ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return undefined;
}

let mainWindow = null;
let rendererReady = false;
const pendingOpenFiles = [];
const initialPdf = extractPdfArg(process.argv, process.cwd(), app.isPackaged);
if (initialPdf) pendingOpenFiles.push(initialPdf);
let hasCloseGuard = false;
let forceClosing = false;

function dispatchOrQueueOpenFile(pdfPath) {
  if (!pdfPath) return;
  if (mainWindow && !mainWindow.isDestroyed() && rendererReady) {
    mainWindow.webContents.send('native:open-file-path', pdfPath);
  } else if (!pendingOpenFiles.includes(pdfPath)) {
    pendingOpenFiles.push(pdfPath);
  }
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', (_event, commandLine, workingDirectory) => {
    const pdfPath = extractPdfArg(commandLine, workingDirectory || process.cwd(), app.isPackaged);
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
    if (pdfPath) {
      dispatchOrQueueOpenFile(pdfPath);
    }
  });
}

app.on('open-file', (event, rawPath) => {
  event.preventDefault();
  const pdfPath = parsePdfArg(rawPath, process.cwd());
  if (pdfPath) {
    dispatchOrQueueOpenFile(pdfPath);
  }
});

function registerAppProtocol() {
  const webRoot = path.resolve(getWebRoot());

  protocol.handle('app', async (request) => {
    try {
      const url = new URL(request.url);
      // Only an opaque read ID issued over IPC can access the open descriptor.
      if (url.host === 'veditor' && url.pathname === '/_pdf/stream' && request.method === 'GET') {
        return pdfReader.stream(request.headers.get('X-Veditor-Read'));
      }
      let reqPath = decodeURIComponent(url.pathname || '/');
      if (reqPath === '/' || reqPath === '') {
        reqPath = '/index.html';
      }

      const resolved = path.resolve(webRoot, '.' + reqPath);
      if (resolved !== webRoot && !resolved.startsWith(webRoot + path.sep)) {
        return new Response('Forbidden', { status: 403 });
      }

      let targetPath = resolved;
      let stat;
      try {
        stat = await fsp.stat(targetPath);
        if (stat.isDirectory()) {
          targetPath = path.join(targetPath, 'index.html');
          stat = await fsp.stat(targetPath);
        }
      } catch {
        return new Response('Not Found', { status: 404 });
      }

      const data = await fsp.readFile(targetPath);
      const ext = path.extname(targetPath).toLowerCase();
      const contentType = MIME_TYPES[ext] || 'application/octet-stream';

      return new Response(data, {
        status: 200,
        headers: {
          'Content-Type': contentType,
          'Content-Length': String(stat.size)
        }
      });
    } catch (err) {
      console.error('app:// protocol error:', err);
      return new Response('Internal Server Error', { status: 500 });
    }
  });
}

const IGNORED_FS_DIR_NAMES = new Set(['node_modules']);

function isIgnoredFsEntry(name) {
  return !name || name.startsWith('.') || IGNORED_FS_DIR_NAMES.has(name);
}

async function buildFileTree(rootPath) {
  const normalizedRoot = path.resolve(rootPath);
  let rootStat;
  try {
    rootStat = await fsp.stat(normalizedRoot);
  } catch {
    return null;
  }
  if (!rootStat.isDirectory()) {
    return null;
  }

  async function crawl(dirPath) {
    let entries;
    try {
      entries = await fsp.readdir(dirPath, { withFileTypes: true });
    } catch {
      return [];
    }

    const nodes = [];
    for (const entry of entries) {
      if (isIgnoredFsEntry(entry.name)) continue;
      const fullPath = path.join(dirPath, entry.name);
      if (entry.isDirectory()) {
        const children = await crawl(fullPath);
        nodes.push({
          id: fullPath,
          name: entry.name,
          path: fullPath,
          isDirectory: true,
          children
        });
      } else if (entry.name.toLowerCase().endsWith('.pdf')) {
        let size;
        try {
          const fileStat = await fsp.stat(fullPath);
          if (fileStat.isDirectory()) continue;
          size = fileStat.size;
        } catch {
          continue;
        }
        nodes.push({
          id: fullPath,
          name: entry.name,
          path: fullPath,
          isDirectory: false,
          ...(typeof size === 'number' ? { size } : {})
        });
      }
    }

    nodes.sort((a, b) => {
      if (a.isDirectory && !b.isDirectory) return -1;
      if (!a.isDirectory && b.isDirectory) return 1;
      return a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true });
    });

    return nodes;
  }

  const rootName = path.basename(normalizedRoot) || normalizedRoot;
  const children = await crawl(normalizedRoot);

  return {
    id: normalizedRoot,
    name: rootName,
    path: normalizedRoot,
    isDirectory: true,
    children
  };
}

const libraryWatchers = new Map();
let libraryWatcherTimer = null;
let currentLibraryPaths = [];

function stopLibraryWatcher() {
  if (libraryWatcherTimer) {
    clearTimeout(libraryWatcherTimer);
    libraryWatcherTimer = null;
  }
  for (const prevWatcher of libraryWatchers.values()) {
    try {
      prevWatcher.close();
    } catch (_) {}
  }
  libraryWatchers.clear();
}

function setLibraryWatcherPaths(inputPaths) {
  stopLibraryWatcher();
  const rawList = Array.isArray(inputPaths)
    ? inputPaths
    : (typeof inputPaths === 'string' && inputPaths ? [inputPaths] : []);
  const uniquePaths = [];
  const seen = new Set();
  for (const p of rawList) {
    if (typeof p !== 'string' || !p.trim()) continue;
    const normalized = path.resolve(p);
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    uniquePaths.push(p);
  }
  currentLibraryPaths = uniquePaths;
  if (uniquePaths.length === 0) {
    return { ok: true, paths: [] };
  }

  const IGNORED_PATH_RE = /(^|[\\/])(\.|node_modules|\.git)([\\/]|$)/;
  const emitDebouncedEvent = (eventType, filePath) => {
    if (libraryWatcherTimer) clearTimeout(libraryWatcherTimer);
    libraryWatcherTimer = setTimeout(() => {
      libraryWatcherTimer = null;
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('library:fs-event', { eventType, filePath });
      }
    }, 250);
  };

  let watchedCount = 0;
  let lastError = null;
  for (const folderPath of uniquePaths) {
    try {
      if (!fs.statSync(folderPath).isDirectory()) {
        lastError = 'Path is not a directory';
        continue;
      }
    } catch {
      lastError = 'Directory does not exist';
      continue;
    }
    try {
      const onFsWatchEvent = (eventType, filename) => {
        const rel = typeof filename === 'string' ? filename : '';
        if (rel && IGNORED_PATH_RE.test(rel)) return;
        const ext = rel ? path.extname(rel).toLowerCase() : '';
        // Ignore non-PDF files; keep extensionless names (directories) and null filenames.
        if (ext && ext !== '.pdf') return;
        const fullPath = rel ? path.join(folderPath, rel) : folderPath;
        emitDebouncedEvent(eventType, fullPath);
      };

      let watcher;
      try {
        watcher = fs.watch(folderPath, { recursive: true }, onFsWatchEvent);
      } catch (_recursiveErr) {
        watcher = fs.watch(folderPath, onFsWatchEvent);
      }
      watcher.on('error', () => {
        // Ignore transient watch errors if the folder is unmounted/removed.
      });
      libraryWatchers.set(folderPath, watcher);
      watchedCount++;
    } catch (err) {
      lastError = err && err.message ? err.message : String(err);
    }
  }

  if (watchedCount === 0 && lastError) {
    return { ok: false, error: lastError };
  }
  return { ok: true, paths: [...currentLibraryPaths] };
}

function registerIpcHandlers() {
  const autoRecoverStore = createAutoRecoverStore(path.join(app.getPath('userData'), 'autorecover'));

  ipcMain.handle('autorecover:write', async (_event, docId, jsonText) => {
    try {
      await autoRecoverStore.writeSnapshot(docId, jsonText);
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  ipcMain.handle('autorecover:list', async () => {
    try {
      return await autoRecoverStore.listSnapshots();
    } catch (err) {
      console.warn('autorecover:list failed:', err);
      return [];
    }
  });

  ipcMain.handle('autorecover:delete', async (_event, docId) => {
    try {
      return await autoRecoverStore.deleteSnapshot(docId);
    } catch (err) {
      console.warn('autorecover:delete failed:', err);
      return false;
    }
  });

  ipcMain.handle('autorecover:clear-all', async () => {
    try {
      return await autoRecoverStore.clearAll();
    } catch (err) {
      console.warn('autorecover:clear-all failed:', err);
      return false;
    }
  });

  ipcMain.handle('library:set-path', async (_event, folderPath) => {
    stopLibraryWatcher();
    currentLibraryPaths = folderPath ? [folderPath] : [];
    if (!folderPath) {
      return { ok: true };
    }
    return setLibraryWatcherPaths([folderPath]);
  });
  ipcMain.handle('library:set-paths', async (_event, folderPaths) =>
    setLibraryWatcherPaths(folderPaths)
  );
  ipcMain.handle('library:get-path', () => currentLibraryPaths[0] || null);
  ipcMain.handle('library:get-paths', () => [...currentLibraryPaths]);

  ipcMain.handle('app:get-version', () => app.getVersion());

  ipcMain.handle('app:take-startup-file', () => {
    rendererReady = true;
    const first = pendingOpenFiles.shift() || null;
    if (pendingOpenFiles.length > 0 && mainWindow && !mainWindow.isDestroyed()) {
      const rest = pendingOpenFiles.splice(0, pendingOpenFiles.length);
      setTimeout(() => {
        if (!mainWindow || mainWindow.isDestroyed()) return;
        for (const p of rest) {
          mainWindow.webContents.send('native:open-file-path', p);
        }
      }, 250);
    }
    return first;
  });

  ipcMain.handle('system:is-tiling-wm', () => {
    if (process.platform !== 'linux') return false;
    const env = process.env;
    if (
      env.HYPRLAND_INSTANCE_SIGNATURE ||
      env.SWAYSOCK ||
      env.I3SOCK ||
      env.NIRI_SOCKET ||
      env.RIVER_SOCKET ||
      env.BSPWM_SOCKET
    ) {
      return true;
    }
    const rawDesktop = [
      env.XDG_CURRENT_DESKTOP,
      env.XDG_SESSION_DESKTOP,
      env.DESKTOP_SESSION,
      env.GDMSESSION,
      env.WINDOWMANAGER
    ]
      .filter(Boolean)
      .join(':')
      .toLowerCase();
    const tilingKeywords = [
      'hyprland',
      'sway',
      'i3',
      'niri',
      'river',
      'bspwm',
      'awesome',
      'dwm',
      'qtile',
      'xmonad',
      'herbstluftwm',
      'leftwm',
      'wayfire',
      'labwc',
      'spectrwm',
      'stumpwm',
      'ratpoison',
      'dwl',
      'mango'
    ];
    return tilingKeywords.some((kw) => rawDesktop.split(/[:\s/,-]+/).includes(kw));
  });

  ipcMain.handle('system:set-default-pdf-opener', async () => {
    try {
      return await registerDefaultPdfOpener({
        platform: process.platform,
        execPath: process.execPath,
        appImagePath: process.env.APPIMAGE || '',
        iconSourceDir: getPackagedIconsDir(),
        fallbackIconPath: getWindowIconPath() || '',
        version: app.getVersion(),
        openExternal: (url) => shell.openExternal(url)
      });
    } catch (err) {
      return {
        ok: false,
        os: process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'macos' : 'linux',
        message: err instanceof Error ? err.message : String(err)
      };
    }
  });

  ipcMain.handle('dialog:open-pdf', async () => {
    const win = BrowserWindow.getFocusedWindow() || mainWindow;
    const result = await dialog.showOpenDialog(win || undefined, {
      properties: ['openFile'],
      filters: [{ name: 'PDF Document', extensions: ['pdf'] }]
    });
    if (result.canceled || !result.filePaths.length) return null;
    return { path: result.filePaths[0] };
  });

  ipcMain.handle('fs:preview-range', (_event, path, offset, length, mtime) =>
    readPreviewRange(path, offset, length, mtime));
  ipcMain.handle('fs:read-pdf', (_event, path, id) => pdfReader.read(path, id));
  ipcMain.handle('fs:close-pdf', (_event, id) => pdfReader.close(id));

  ipcMain.handle('dialog:save-pdf', async (_event, suggestedName, sourcePath) => {
    const win = BrowserWindow.getFocusedWindow() || mainWindow;
    const result = await dialog.showSaveDialog(win || undefined, {
      defaultPath: typeof suggestedName === 'string' && suggestedName ? suggestedName : 'document.pdf',
      filters: [{ name: 'PDF Document', extensions: ['pdf'] }]
    });
    if (result.canceled || !result.filePath) return null;
    try {
      const destinationState = await captureDestinationState(result.filePath, sourcePath);
      return { path: result.filePath, destinationState };
    } catch (error) {
      return writeFailure(error);
    }
  });

  ipcMain.handle('dialog:confirm', async (_event, message, title) => {
    const win = BrowserWindow.getFocusedWindow() || mainWindow;
    const result = await dialog.showMessageBox(win || undefined, {
      type: 'question',
      buttons: ['Cancel', 'OK'],
      defaultId: 1,
      cancelId: 0,
      title: typeof title === 'string' && title ? title : 'veditor',
      message: typeof message === 'string' ? message : ''
    });
    return result.response === 1;
  });

  ipcMain.handle('dialog:pick-directory', async () => {
    const win = BrowserWindow.getFocusedWindow() || mainWindow;
    const result = await dialog.showOpenDialog(win || undefined, {
      properties: ['openDirectory']
    });
    if (result.canceled || !result.filePaths.length) return null;
    return result.filePaths[0];
  });

  ipcMain.handle('fs:read-file', async (_event, filePath, maxBytes) => {
    if (typeof filePath !== 'string' || !filePath) return null;
    try {
      if (maxBytes && (await fsp.stat(filePath)).size > maxBytes) return null;
      const buf = await fsp.readFile(filePath);
      return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    } catch (err) {
      console.warn('fs:read-file failed:', err);
      return null;
    }
  });

  const activeWriteStreams = new Map();

  ipcMain.handle('fs:write-file', async (_event, filePath, bytes, expectedRevision, options) => {
    if (typeof filePath !== 'string' || !filePath || !bytes) return false;
    try {
      const buffer =
        bytes instanceof Uint8Array
          ? Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
          : Buffer.from(new Uint8Array(bytes));
      await writePdfAtomically(filePath, buffer, expectedRevision, options);
      return true;
    } catch (err) {
      console.warn('fs:write-file failed:', err);
      return false;
    }
  });

  ipcMain.handle('fs:write-begin', async ({ sender }, filePath, expectedRevision, options, expectedSize) => {
    if (typeof filePath !== 'string' || !filePath) return { ok: false, error: 'Invalid path' };
    try {
      const stream = await createAtomicPdfWriteStream(filePath, expectedRevision, options, expectedSize);
      const writeId = crypto.randomUUID();
      // A crashed renderer cannot send write-abort. Release its temporary
      // file and target lock before the window is reloaded.
      const detach = () => {
        activeWriteStreams.delete(writeId);
        sender.off('destroyed', abandon);
        sender.off('render-process-gone', abandon);
      };
      const abandon = () => {
        detach();
        void stream.abort().catch(error => console.warn('PDF write cleanup failed:', error));
      };
      if (sender.isDestroyed() || sender.isCrashed()) {
        await stream.abort();
        return { ok: false, error: 'Renderer unavailable' };
      }
      activeWriteStreams.set(writeId, { stream, detach });
      sender.once('destroyed', abandon);
      sender.once('render-process-gone', abandon);
      return { ok: true, writeId };
    } catch (err) {
      console.warn('fs:write-begin failed:', err);
      return writeFailure(err);
    }
  });

  ipcMain.handle('fs:write-chunk', async (_event, writeId, chunk) => {
    const entry = activeWriteStreams.get(writeId);
    if (!entry) return false;
    try {
      await entry.stream.writeChunk(chunk);
      return true;
    } catch (err) {
      console.warn('fs:write-chunk failed:', err);
      entry.detach();
      await entry.stream.abort().catch(() => {});
      return writeFailure(err);
    }
  });

  ipcMain.handle('fs:write-commit', async (_event, writeId) => {
    const entry = activeWriteStreams.get(writeId);
    if (!entry) return { ok: false, error: 'Unknown write session' };
    entry.detach();
    try {
      return await entry.stream.commit();
    } catch (err) {
      console.warn('fs:write-commit failed:', err);
      return writeFailure(err);
    }
  });

  ipcMain.handle('fs:write-abort', async (_event, writeId) => {
    const entry = activeWriteStreams.get(writeId);
    if (!entry) return true;
    entry.detach();
    await entry.stream.abort().catch(() => {});
    return true;
  });

  ipcMain.handle('fs:write-incremental', async (_event, sourcePath, destPath, deltaBytes, expectedRevision, sourceRevision, options) => {
    if (typeof sourcePath !== 'string' || !sourcePath || typeof destPath !== 'string' || !destPath) {
      return { ok: false, error: 'Invalid path' };
    }
    try {
      return await writePdfIncrementally(sourcePath, destPath, deltaBytes, expectedRevision, sourceRevision, options);
    } catch (err) {
      console.warn('fs:write-incremental failed:', err);
      return writeFailure(err);
    }
  });

  ipcMain.handle('fs:read-dir', async (_event, dirPath) => {
    if (typeof dirPath !== 'string' || !dirPath) return [];
    try {
      const entries = await fsp.readdir(dirPath, { withFileTypes: true });
      return entries.map((e) => ({
        name: e.name,
        path: path.join(dirPath, e.name),
        isDirectory: e.isDirectory()
      }));
    } catch (err) {
      console.warn('fs:read-dir failed:', err);
      return [];
    }
  });

  ipcMain.handle('fs:build-file-tree', async (_event, rootPath) => {
    if (typeof rootPath !== 'string' || !rootPath) return null;
    try {
      return await buildFileTree(rootPath);
    } catch (err) {
      console.warn('fs:build-file-tree failed:', err);
      return null;
    }
  });

  ipcMain.handle('fs:rename', async (_event, oldPath, newPath) => {
    if (typeof oldPath !== 'string' || typeof newPath !== 'string' || !oldPath || !newPath) return false;
    try {
      await fsp.rename(oldPath, newPath);
      return true;
    } catch (err) {
      console.warn('fs:rename failed:', err);
      return false;
    }
  });

  ipcMain.handle('fs:remove', async (_event, targetPath) => {
    if (typeof targetPath !== 'string' || !targetPath) return false;
    try {
      await fsp.rm(targetPath, { recursive: true, force: false });
      return true;
    } catch (err) {
      console.warn('fs:remove failed:', err);
      return false;
    }
  });

  ipcMain.handle('shell:reveal-path', async (_event, targetPath) => {
    if (typeof targetPath !== 'string' || !targetPath) return false;
    try {
      await fsp.access(targetPath);
      shell.showItemInFolder(targetPath);
      return true;
    } catch (err) {
      console.warn('shell:reveal-path failed:', err);
      return false;
    }
  });

  ipcMain.handle('window:is-fullscreen', () => {
    const win = BrowserWindow.getFocusedWindow() || mainWindow;
    return win ? win.isFullScreen() : false;
  });

  ipcMain.handle('window:set-fullscreen', (_event, active) => {
    const win = BrowserWindow.getFocusedWindow() || mainWindow;
    if (!win) return false;
    win.setFullScreen(Boolean(active));
    return win.isFullScreen();
  });

  ipcMain.handle('window:minimize', () => {
    const win = BrowserWindow.getFocusedWindow() || mainWindow;
    if (win && !win.isDestroyed()) win.minimize();
  });

  ipcMain.handle('window:is-maximized', () => {
    const win = BrowserWindow.getFocusedWindow() || mainWindow;
    return win && !win.isDestroyed() ? win.isMaximized() : false;
  });

  ipcMain.handle('window:toggle-maximize', () => {
    const win = BrowserWindow.getFocusedWindow() || mainWindow;
    if (!win || win.isDestroyed()) return false;
    if (win.isMaximized()) {
      win.unmaximize();
    } else {
      win.maximize();
    }
    return win.isMaximized();
  });

  ipcMain.on('window:register-close-guard', () => {
    hasCloseGuard = true;
  });

  ipcMain.handle('window:close', () => {
    const win = BrowserWindow.getFocusedWindow() || mainWindow;
    if (win) win.close();
  });

  ipcMain.handle('window:force-close', () => {
    const win = BrowserWindow.getFocusedWindow() || mainWindow;
    if (win) {
      forceClosing = true;
      win.close();
    }
  });

  const TRUSTED_GITHUB_HOSTS = [
    'github.com',
    'api.github.com',
    'objects.githubusercontent.com',
    'release-assets.githubusercontent.com'
  ];

  const isTrustedGitHubUrl = (rawUrl) => {
    try {
      const parsed = new URL(String(rawUrl || ''));
      if (parsed.protocol !== 'https:') return false;
      const host = parsed.hostname.toLowerCase();
      return TRUSTED_GITHUB_HOSTS.some((d) => host === d || host.endsWith(`.${d}`));
    } catch {
      return false;
    }
  };

  const emitUpdaterProgress = (payload) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('updater:progress', payload);
    }
  };

  ipcMain.handle('updater:check-latest', async (_event, rawTimeoutMs) => {
    const timeoutMs = Math.max(1500, Math.min(15000, Number(rawTimeoutMs) || 5000));
    const userAgent = `veditor/${app.getVersion()}`;

    // Primary: GitHub Releases JSON API
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const res = await net.fetch('https://api.github.com/repos/v3ndettaaa/veditor/releases/latest', {
          headers: { Accept: 'application/vnd.github+json', 'User-Agent': userAgent },
          signal: controller.signal
        });
        if (res.ok) {
          const data = await res.json();
          if (data && typeof data.tag_name === 'string' && data.tag_name) {
            return {
              tagName: data.tag_name,
              body: typeof data.body === 'string' ? data.body : undefined,
              name: typeof data.name === 'string' ? data.name : data.tag_name,
              htmlUrl: typeof data.html_url === 'string' ? data.html_url : undefined,
              publishedAt: typeof data.published_at === 'string' ? data.published_at : undefined,
              assets: Array.isArray(data.assets)
                ? data.assets
                    .filter((a) => a && typeof a.name === 'string' && typeof a.browser_download_url === 'string')
                    .map((a) => ({
                      name: a.name,
                      browserDownloadUrl: a.browser_download_url,
                      size: Number(a.size) || 0,
                      contentType: typeof a.content_type === 'string' ? a.content_type : undefined
                    }))
                : []
            };
          }
        }
      } finally {
        clearTimeout(timer);
      }
    } catch {
      // Fall through to redirect check
    }

    // Fallback: github.com/releases/latest redirect (bypasses API rate limits)
    const fallbackController = new AbortController();
    const fallbackTimer = setTimeout(() => fallbackController.abort(), timeoutMs);
    try {
      const res = await net.fetch('https://github.com/v3ndettaaa/veditor/releases/latest', {
        method: 'HEAD',
        redirect: 'manual',
        headers: { 'User-Agent': userAgent },
        signal: fallbackController.signal
      });
      const loc = res.headers.get('location') || '';
      const match = loc.match(/\/releases\/tag\/([^/?#]+)/);
      if (match && match[1]) {
        const tag = decodeURIComponent(match[1]);
        return {
          tagName: tag,
          name: `veditor ${tag}`,
          htmlUrl: `https://github.com/v3ndettaaa/veditor/releases/tag/${tag}`,
          assets: []
        };
      }
      throw new Error(`Could not resolve latest GitHub release (HTTP ${res.status})`);
    } catch (err) {
      throw new Error(err instanceof Error ? err.message : 'Could not connect to GitHub servers');
    } finally {
      clearTimeout(fallbackTimer);
    }
  });

  ipcMain.handle('updater:download-and-apply', async (_event, rawPayload) => {
    const payload = typeof rawPayload === 'string' ? { releaseUrl: rawPayload } : (rawPayload || {});
    const assetUrl = String(payload.assetUrl || '');
    const assetName = path.basename(String(payload.assetName || 'veditor-update.bin')).replace(/[^a-zA-Z0-9._-]/g, '_');
    const connectTimeoutMs = Math.max(2500, Math.min(20000, Number(payload.timeoutMs) || 7000));
    const expectedSha256 = typeof payload.sha256 === 'string' ? payload.sha256.trim().toLowerCase() : null;

    if (!assetUrl || !isTrustedGitHubUrl(assetUrl)) {
      return { ok: false, error: 'No downloadable release package URL was available.' };
    }

    const tempDir = path.join(os.tmpdir(), 'veditor-updates');
    await fsp.mkdir(tempDir, { recursive: true });
    const destPath = path.join(tempDir, assetName || 'veditor-update.bin');
    try {
      await fsp.unlink(destPath);
    } catch {
      // Ignore if absent
    }

    const controller = new AbortController();
    let connectTimer = setTimeout(() => controller.abort(new Error('Could not connect to GitHub servers (timed out).')), connectTimeoutMs);

    try {
      emitUpdaterProgress({
        state: 'downloading',
        percent: 5,
        bytesReceived: 0,
        totalBytes: 0,
        statusText: 'Connecting to GitHub servers…'
      });

      const res = await net.fetch(assetUrl, {
        headers: { 'User-Agent': `veditor/${app.getVersion()}` },
        signal: controller.signal
      });
      clearTimeout(connectTimer);
      connectTimer = null;

      if (!res.ok || !res.body) {
        throw new Error(`GitHub returned HTTP ${res.status}`);
      }
      if (res.url && !isTrustedGitHubUrl(res.url)) {
        throw new Error('Redirected to untrusted download host');
      }

      const totalBytes = Number(res.headers.get('content-length')) || 0;
      const hash = crypto.createHash('sha256');
      const fileStream = fs.createWriteStream(destPath);
      const reader = res.body.getReader();
      let bytesReceived = 0;
      let lastEmitAt = 0;

      const resetStallTimer = () => {
        if (connectTimer) clearTimeout(connectTimer);
        connectTimer = setTimeout(() => controller.abort(new Error('Download from GitHub stalled.')), 12000);
      };
      resetStallTimer();

      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          resetStallTimer();
          if (value && value.byteLength > 0) {
            bytesReceived += value.byteLength;
            hash.update(value);
            await new Promise((resolve, reject) => {
              fileStream.write(value, (err) => (err ? reject(err) : resolve()));
            });
            const now = Date.now();
            if (now - lastEmitAt >= 150) {
              lastEmitAt = now;
              const pct = totalBytes > 0 ? Math.min(95, Math.max(8, Math.round((bytesReceived / totalBytes) * 90) + 5)) : 50;
              emitUpdaterProgress({
                state: 'downloading',
                percent: pct,
                bytesReceived,
                totalBytes,
                statusText: 'Downloading update package…'
              });
            }
          }
        }
      } finally {
        if (connectTimer) {
          clearTimeout(connectTimer);
          connectTimer = null;
        }
        await new Promise((resolve) => fileStream.end(resolve));
      }

      if (bytesReceived < 1024) {
        throw new Error('Downloaded update package was empty or invalid.');
      }

      if (expectedSha256 && /^[0-9a-f]{64}$/.test(expectedSha256)) {
        emitUpdaterProgress({
          state: 'verifying',
          percent: 96,
          bytesReceived,
          totalBytes: bytesReceived,
          statusText: 'Verifying update integrity…'
        });
        const actual = hash.digest('hex').toLowerCase();
        if (actual !== expectedSha256) {
          throw new Error('Update package SHA-256 checksum mismatch.');
        }
      }

      emitUpdaterProgress({
        state: 'applying',
        percent: 98,
        bytesReceived,
        totalBytes: bytesReceived,
        statusText: 'Launching update…'
      });

      const appImagePath = process.env.APPIMAGE;
      if (process.platform === 'linux' && appImagePath && assetName.toLowerCase().endsWith('.appimage')) {
        await fsp.chmod(destPath, 0o755);
        await fsp.copyFile(destPath, appImagePath);
        app.relaunch();
        setTimeout(() => app.exit(0), 250);
        return { ok: true, action: 'relaunched' };
      }

      if (process.platform === 'linux' && assetName.toLowerCase().endsWith('.appimage')) {
        await fsp.chmod(destPath, 0o755);
      }

      if (process.platform === 'win32' && assetName.toLowerCase().endsWith('.exe')) {
        const child = spawn(destPath, [], { detached: true, stdio: 'ignore' });
        child.unref();
      } else {
        const openErr = await shell.openPath(destPath);
        if (openErr) {
          throw new Error(openErr);
        }
      }

      return { ok: true, action: 'installer_launched' };
    } catch (err) {
      if (connectTimer) clearTimeout(connectTimer);
      try {
        await fsp.unlink(destPath);
      } catch {
        // Ignore cleanup failure
      }
      const msg = err instanceof Error ? err.message : String(err);
      return { ok: false, error: msg || 'Could not connect to GitHub servers.' };
    }
  });
}

function createMainWindow() {
  hasCloseGuard = false;
  forceClosing = false;

  const win = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 800,
    minHeight: 600,
    center: true,
    frame: false,
    title: 'veditor',
    backgroundColor: '#050507',
    autoHideMenuBar: true,
    icon: getWindowIconPath(),
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false
    }
  });

  mainWindow = win;
  require('./huion-pad.cjs').registerPad(win, ipcMain);

  // Electron has no built-in WebHID picker. Only the app's own main frame
  // can initiate a selection, and cancel is always the default response.
  const session = win.webContents.session;
  const chooseHidDevice = async (event, { frame, deviceList }, callback) => {
    event.preventDefault();
    if (!frame || win.isDestroyed() || frame !== win.webContents.mainFrame ||
        !frame.url.startsWith('app://veditor/')) return callback();
    const fa = app.getLocale().startsWith('fa');
    const devices = [...new Map(deviceList.map(d => [d.deviceId, d])).values()];
    const labels = devices.map(d => {
      const id = [d.vendorId, d.productId].map(n => n.toString(16).padStart(4, '0')).join(':');
      return (d.name || 'HID').slice(0, 64).replace(/[\r\n]/g, ' ') + ' (' + id + ')';
    });
    let choice;
    try {
      const { response } = await dialog.showMessageBox(win, {
        type: 'question',
        title: 'VEditor',
        message: devices.length
          ? (fa ? 'کدام دستگاه اجازهٔ ارسال ورودی به برنامه را دارد؟' : 'Which device can send input to VEditor?')
          : (fa ? 'دستگاه سازگاری پیدا نشد.' : 'No compatible device found.'),
        buttons: [fa ? 'لغو' : 'Cancel', ...labels],
        defaultId: 0,
        cancelId: 0,
        noLink: true
      });
      if (!win.isDestroyed() && frame === win.webContents.mainFrame) choice = devices[response - 1]?.deviceId;
    } catch { /* Closing the window also cancels the request. */ }
    if (!win.isDestroyed()) win.focus();
    callback(choice);
  };
  session.on('select-hid-device', chooseHidDevice);
  win.once('closed', () => session.off('select-hid-device', chooseHidDevice));

  // Allow Chromium visual zoom limits > 1 (like Chrome) so Wayland/touchpad pinch
  // gestures are synthesized into ctrl+wheel events for veditor's PDF canvas.
  // Preload prevents non-PDF UI chrome from zooming on unhandled ctrl+wheel events.
  const applyVisualZoomLimits = () => {
    if (win.isDestroyed()) return;
    win.webContents.setVisualZoomLevelLimits(1, 3).catch(() => {});
    win.webContents.setZoomFactor(1);
  };
  applyVisualZoomLimits();
  win.webContents.on('dom-ready', applyVisualZoomLimits);
  win.webContents.on('did-finish-load', applyVisualZoomLimits);

  // Fallback: if Chromium routes a pinch/zoom gesture through WebContents zoom-changed
  // instead of a cancelable wheel event, keep the app chrome at 1:1 and forward it to
  // the PDF viewport in preload.
  win.webContents.on('zoom-changed', (_event, zoomDirection) => {
    if (win.isDestroyed()) return;
    win.webContents.setZoomFactor(1);
    win.webContents.send('native:pinch-zoom-fallback', zoomDirection);
  });

  // Route external links (`target="_blank"`, `window.open`) safely to the OS browser.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (typeof url === 'string' && (url.startsWith('https://') || url.startsWith('http://'))) {
      void shell.openExternal(url);
    }
    return { action: 'deny' };
  });

  // Block top-level navigation away from the local app origin.
  win.webContents.on('will-navigate', (event, url) => {
    if (!url.startsWith('app://veditor/')) {
      event.preventDefault();
      if (url.startsWith('https://') || url.startsWith('http://')) {
        void shell.openExternal(url);
      }
    }
  });

  win.on('maximize', () => {
    if (!win.isDestroyed()) {
      win.webContents.send('window:maximized-changed', true);
    }
  });

  win.on('focus', () => {
    if (!win.isDestroyed()) {
      win.webContents.send('window:focused');
    }
  });

  win.on('unmaximize', () => {
    if (!win.isDestroyed()) {
      win.webContents.send('window:maximized-changed', false);
    }
  });

  win.on('enter-full-screen', () => {
    if (!win.isDestroyed()) {
      win.webContents.send('window:fullscreen-changed', true);
    }
  });

  win.on('leave-full-screen', () => {
    if (!win.isDestroyed()) {
      win.webContents.send('window:fullscreen-changed', false);
    }
  });

  win.on('close', (event) => {
    if (forceClosing || !hasCloseGuard || win.isDestroyed()) return;
    event.preventDefault();
    win.webContents.send('window:close-requested');
  });

  win.on('closed', () => {
    if (mainWindow === win) {
      mainWindow = null;
      rendererReady = false;
    }
  });

  // Recover automatically if the Chromium renderer process crashes (e.g. OOM on a huge PDF)
  // instead of leaving an empty black window shell on screen.
  const recentRendererCrashes = [];
  win.webContents.on('render-process-gone', async (_event, details) => {
    if (win.isDestroyed() || details.reason === 'clean-exit') return;
    console.error('Renderer process exited unexpectedly:', details.reason, 'exitCode=', details.exitCode);
    rendererReady = false;

    const now = Date.now();
    while (recentRendererCrashes.length > 0 && now - recentRendererCrashes[0] > 30_000) {
      recentRendererCrashes.shift();
    }
    recentRendererCrashes.push(now);

    if (recentRendererCrashes.length <= 2) {
      void win.loadURL('app://veditor/index.html');
      return;
    }

    const fa = app.getLocale().startsWith('fa');
    try {
      const { response } = await dialog.showMessageBox(win, {
        type: 'error',
        title: 'veditor',
        message: fa ? 'صفحه برنامه به‌طور غیرمنتظره بسته شد.' : 'The editor process stopped unexpectedly.',
        detail: fa
          ? 'احتمالاً به دلیل مصرف بالای حافظه (RAM/VRAM) رخ داده است. می‌توانید برنامه را دوباره بارگذاری کنید.'
          : `Reason: ${details.reason || 'unknown'}. You can reload the editor to continue.`,
        buttons: [fa ? 'بارگذاری مجدد' : 'Reload', fa ? 'بستن' : 'Close'],
        defaultId: 0,
        cancelId: 1,
        noLink: true
      });
      if (win.isDestroyed()) return;
      if (response === 0) {
        recentRendererCrashes.length = 0;
        void win.loadURL('app://veditor/index.html');
      } else {
        forceClosing = true;
        win.close();
      }
    } catch {
      // Window may already be closing
    }
  });

  void win.loadURL('app://veditor/index.html');
}

app.on('child-process-gone', (_event, details) => {
  if (details.reason === 'clean-exit') return;
  console.warn('Child process exited unexpectedly:', details.type, details.reason, 'exitCode=', details.exitCode);
});

app.whenReady().then(() => {
  Menu.setApplicationMenu(null);
  registerAppProtocol();
  registerIpcHandlers();
  createMainWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createMainWindow();
    }
  });
});

app.on('before-quit', () => {
  stopLibraryWatcher();
});

app.on('window-all-closed', () => {
  stopLibraryWatcher();
  if (process.platform !== 'darwin') {
    app.quit();
  }
});
