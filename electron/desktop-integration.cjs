'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { fileURLToPath } = require('node:url');

function runCommandSafe(cmd, args) {
  return new Promise((resolve) => {
    try {
      execFile(cmd, args, { timeout: 6000 }, (err) => {
        resolve(!err);
      });
    } catch {
      resolve(false);
    }
  });
}

/**
 * Parses a single CLI argument or file:// URI into a local filesystem path if it
 * points to an existing PDF file. Handles Linux file manager `%U` URIs
 * (e.g. `file:///home/user/My%20Book.pdf` and percent-encoded UTF-8 / Persian names),
 * stray surrounding quotes, and relative paths against `cwd`.
 */
function parsePdfArg(rawArg, cwd = process.cwd()) {
  if (typeof rawArg !== 'string') return null;
  let cleaned = rawArg.trim();
  if (!cleaned || cleaned.startsWith('-')) return null;

  if (
    (cleaned.startsWith('"') && cleaned.endsWith('"')) ||
    (cleaned.startsWith("'") && cleaned.endsWith("'"))
  ) {
    cleaned = cleaned.slice(1, -1).trim();
  }
  if (!cleaned) return null;

  let candidate = cleaned;
  if (/^file:\/\//i.test(candidate)) {
    try {
      candidate = fileURLToPath(candidate);
    } catch {
      try {
        candidate = decodeURIComponent(candidate.replace(/^file:\/\//i, ''));
      } catch {
        candidate = candidate.replace(/^file:\/\//i, '');
      }
    }
  }

  if (!candidate.toLowerCase().endsWith('.pdf')) return null;

  const baseDir = typeof cwd === 'string' && cwd.trim() ? cwd : process.cwd();
  const resolved = path.isAbsolute(candidate)
    ? path.normalize(candidate)
    : path.resolve(baseDir, candidate);

  try {
    const stat = fs.statSync(resolved);
    if (stat.isFile()) return resolved;
  } catch {
    return null;
  }
  return null;
}

/**
 * Scans an argv array (startup or Electron `second-instance`) and returns the
 * first existing PDF file path, skipping Electron/Chromium switches cleanly.
 */
function extractPdfArg(argv, cwd = process.cwd(), isPackaged = true) {
  if (!Array.isArray(argv)) return null;
  const startIdx = isPackaged ? 1 : 2;
  for (let i = startIdx; i < argv.length; i++) {
    const arg = argv[i];
    if (typeof arg !== 'string') continue;
    // Skip switch values like `--ozone-platform wayland`
    if (arg.startsWith('-')) continue;
    const parsed = parsePdfArg(arg, cwd);
    if (parsed) return parsed;
  }
  return null;
}

/**
 * Escapes an executable path for a FreeDesktop `.desktop` `Exec=` line.
 * Per the Desktop Entry Specification, `%` must be doubled and quotes/backslashes escaped.
 */
function escapeDesktopExecPath(execPath) {
  const escaped = String(execPath || '')
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\$/g, '\\$')
    .replace(/`/g, '\\`')
    .replace(/%/g, '%%');
  return `"${escaped}"`;
}

/**
 * Builds a clean FreeDesktop `.desktop` entry for veditor (no "Electron" branding).
 */
function buildLinuxDesktopEntry({ execPath, iconPath = 'veditor', version = '' }) {
  const lines = [
    '[Desktop Entry]',
    'Type=Application',
    'Name=veditor',
    'GenericName=PDF Editor',
    'Comment=PDF reader and annotation studio',
    `Exec=${escapeDesktopExecPath(execPath)} %U`,
    `Icon=${iconPath}`,
    'Terminal=false',
    'Categories=Office;Utility;Viewer;',
    'MimeType=application/pdf;',
    'StartupNotify=true',
    'StartupWMClass=veditor'
  ];
  if (version) {
    lines.push(`X-AppImage-Version=${version}`);
  }
  return `${lines.join('\n')}\n`;
}

/**
 * Pure helper that updates an XDG `mimeapps.list` file so `application/pdf`
 * points to `desktopFileName` under `[Default Applications]` and includes it
 * under `[Added Associations]` without disturbing unrelated associations.
 */
function updateMimeAppsList(existingContent, desktopFileName = 'veditor.desktop') {
  const text = typeof existingContent === 'string' ? existingContent : '';
  const lines = text ? text.replace(/\r\n/g, '\n').split('\n') : [];

  const sections = new Map();
  const sectionOrder = [];
  let currentSection = null;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    const secMatch = trimmed.match(/^\[([^\]]+)\]$/);
    if (secMatch) {
      currentSection = secMatch[1];
      if (!sections.has(currentSection)) {
        sections.set(currentSection, []);
        sectionOrder.push(currentSection);
      }
      continue;
    }
    if (!currentSection) {
      currentSection = 'Default Applications';
      if (!sections.has(currentSection)) {
        sections.set(currentSection, []);
        sectionOrder.push(currentSection);
      }
    }
    sections.get(currentSection).push(rawLine);
  }

  const ensureSection = (name) => {
    if (!sections.has(name)) {
      sections.set(name, []);
      sectionOrder.push(name);
    }
    return sections.get(name);
  };

  // [Default Applications] -> application/pdf=veditor.desktop
  const defaultSec = ensureSection('Default Applications');
  const filteredDefault = defaultSec.filter((l) => !/^\s*application\/pdf\s*=/.test(l));
  filteredDefault.push(`application/pdf=${desktopFileName}`);
  sections.set('Default Applications', filteredDefault);

  // [Added Associations] -> prepend desktopFileName to application/pdf=...
  const addedSec = ensureSection('Added Associations');
  let existingAddedValues = [];
  const filteredAdded = addedSec.filter((l) => {
    const match = l.match(/^\s*application\/pdf\s*=(.*)$/);
    if (match) {
      existingAddedValues = match[1]
        .split(';')
        .map((v) => v.trim())
        .filter(Boolean);
      return false;
    }
    return true;
  });
  const mergedAdded = [
    desktopFileName,
    ...existingAddedValues.filter((v) => v !== desktopFileName)
  ];
  filteredAdded.push(`application/pdf=${mergedAdded.join(';')};`);
  sections.set('Added Associations', filteredAdded);

  return `${sectionOrder
    .map((sec) => `[${sec}]\n${sections.get(sec).join('\n')}`)
    .join('\n\n')}\n`;
}

/**
 * Installs veditor hicolor PNG icons into `~/.local/share/icons/hicolor` so Linux
 * file managers ("Open With") and app launchers immediately resolve the app icon.
 */
async function installLinuxUserIcons({ iconSourceDir, fallbackIconPath, xdgDataHome }) {
  const hicolorBase = path.join(xdgDataHome, 'icons', 'hicolor');
  const sizes = [48, 128, 256, 512];
  let bestInstalledPath = null;

  for (const size of sizes) {
    const src = iconSourceDir ? path.join(iconSourceDir, `${size}x${size}.png`) : null;
    if (src && fs.existsSync(src)) {
      const dstDir = path.join(hicolorBase, `${size}x${size}`, 'apps');
      await fsp.mkdir(dstDir, { recursive: true });
      const dst = path.join(dstDir, 'veditor.png');
      await fsp.copyFile(src, dst);
      if (size === 256 || !bestInstalledPath) {
        bestInstalledPath = dst;
      }
    }
  }

  if (!bestInstalledPath && fallbackIconPath && fs.existsSync(fallbackIconPath)) {
    const dstDir = path.join(hicolorBase, '128x128', 'apps');
    await fsp.mkdir(dstDir, { recursive: true });
    const dst = path.join(dstDir, 'veditor.png');
    await fsp.copyFile(fallbackIconPath, dst);
    bestInstalledPath = dst;
  }

  // Also place a copy in ~/.local/share/pixmaps/veditor.png for older file managers
  if (bestInstalledPath && fs.existsSync(bestInstalledPath)) {
    try {
      const pixmapsDir = path.join(xdgDataHome, 'pixmaps');
      await fsp.mkdir(pixmapsDir, { recursive: true });
      await fsp.copyFile(bestInstalledPath, path.join(pixmapsDir, 'veditor.png'));
    } catch {
      // Best-effort
    }
  }

  return bestInstalledPath;
}

/**
 * Registers veditor as the OS default PDF opener across Linux, Windows, and macOS.
 */
async function registerDefaultPdfOpener({
  platform = process.platform,
  execPath = process.execPath,
  appImagePath = process.env.APPIMAGE || '',
  iconSourceDir = '',
  fallbackIconPath = '',
  version = '',
  homeDir = os.homedir(),
  openExternal = null
} = {}) {
  if (platform === 'linux') {
    const targetExec = (appImagePath && fs.existsSync(appImagePath)) ? appImagePath : execPath;
    if (!targetExec) {
      return { ok: false, os: 'linux', message: 'Could not locate veditor executable path.' };
    }

    const xdgDataHome = process.env.XDG_DATA_HOME || path.join(homeDir, '.local', 'share');
    const xdgConfigHome = process.env.XDG_CONFIG_HOME || path.join(homeDir, '.config');
    const appsDir = path.join(xdgDataHome, 'applications');
    const desktopFileName = 'veditor.desktop';
    const desktopPath = path.join(appsDir, desktopFileName);

    const installedIconPath = await installLinuxUserIcons({
      iconSourceDir,
      fallbackIconPath,
      xdgDataHome
    });

    await fsp.mkdir(appsDir, { recursive: true });
    const desktopContent = buildLinuxDesktopEntry({
      execPath: targetExec,
      iconPath: installedIconPath || 'veditor',
      version
    });
    await fsp.writeFile(desktopPath, desktopContent, 'utf8');
    try {
      await fsp.chmod(desktopPath, 0o755);
    } catch {
      // Non-fatal
    }

    // Update ~/.config/mimeapps.list directly so association works even if xdg-mime is missing
    await fsp.mkdir(xdgConfigHome, { recursive: true });
    const mimeAppsPath = path.join(xdgConfigHome, 'mimeapps.list');
    let existingMimeApps = '';
    try {
      existingMimeApps = await fsp.readFile(mimeAppsPath, 'utf8');
    } catch {
      existingMimeApps = '';
    }
    const updatedMimeApps = updateMimeAppsList(existingMimeApps, desktopFileName);
    await fsp.writeFile(mimeAppsPath, updatedMimeApps, 'utf8');

    // Run standard XDG utilities safely via execFile (no shell interpolation)
    await runCommandSafe('xdg-mime', ['default', desktopFileName, 'application/pdf']);
    await runCommandSafe('update-desktop-database', [appsDir]);
    await runCommandSafe('gtk-update-icon-cache', [
      '-f',
      '-t',
      path.join(xdgDataHome, 'icons', 'hicolor')
    ]);

    return {
      ok: true,
      os: 'linux',
      desktopPath,
      iconPath: installedIconPath || 'veditor'
    };
  }

  if (platform === 'win32') {
    const exe = execPath;
    if (!exe) {
      return { ok: false, os: 'windows', message: 'Could not locate veditor executable path.' };
    }
    const progId = 'veditor.PDF';
    const openCmd = `"${exe}" "%1"`;
    const iconVal = `"${exe}",0`;

    await runCommandSafe('reg', ['add', `HKCU\\Software\\Classes\\${progId}`, '/ve', '/d', 'PDF Document', '/f']);
    await runCommandSafe('reg', ['add', `HKCU\\Software\\Classes\\${progId}\\DefaultIcon`, '/ve', '/d', iconVal, '/f']);
    await runCommandSafe('reg', ['add', `HKCU\\Software\\Classes\\${progId}\\shell\\open\\command`, '/ve', '/d', openCmd, '/f']);
    await runCommandSafe('reg', ['add', 'HKCU\\Software\\Classes\\.pdf\\OpenWithProgids', '/v', progId, '/t', 'REG_NONE', '/d', '', '/f']);

    if (typeof openExternal === 'function') {
      try {
        await openExternal('ms-settings:defaultapps');
      } catch {
        // Ignore if Windows settings URI unavailable
      }
    }

    return {
      ok: true,
      os: 'windows',
      needsSystemConfirm: true
    };
  }

  if (platform === 'darwin') {
    const dutiOk = await runCommandSafe('duti', ['-s', 'com.v3ndettaaa.veditor', '.pdf', 'all']);
    return {
      ok: true,
      os: 'macos',
      needsSystemConfirm: !dutiOk
    };
  }

  return { ok: false, os: 'web' };
}

module.exports = {
  parsePdfArg,
  extractPdfArg,
  escapeDesktopExecPath,
  buildLinuxDesktopEntry,
  updateMimeAppsList,
  installLinuxUserIcons,
  registerDefaultPdfOpener
};
