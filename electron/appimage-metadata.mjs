import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const ELF_MAGIC = Buffer.from([0x7f, 0x45, 0x4c, 0x46]); // \x7fELF
const ELFCLASS64 = 2;
const ELFDATA2LSB = 1;

export const APPIMAGE_VERSION_PLACEHOLDER = '__APPIMAGE_VERSION__';

/**
 * Extracts `{ owner, repo }` from a GitHub URL (e.g. package.json homepage)
 * or `GITHUB_REPOSITORY` (`owner/repo`), falling back to defaults.
 */
export function parseGitHubRepo({
  githubRepository = process.env.GITHUB_REPOSITORY,
  homepage = '',
  fallbackOwner = 'v3ndettaaa',
  fallbackRepo = 'veditor'
} = {}) {
  if (typeof githubRepository === 'string' && /^[^/\s]+\/[^/\s]+$/.test(githubRepository.trim())) {
    const [owner, repo] = githubRepository.trim().split('/');
    return { owner, repo };
  }
  if (typeof homepage === 'string') {
    const match = homepage.match(/github\.com\/([^/\s#?]+)\/([^/\s#?]+)/i);
    if (match) {
      return { owner: match[1], repo: match[2].replace(/\.git$/i, '') };
    }
  }
  return { owner: fallbackOwner, repo: fallbackRepo };
}

/**
 * Produces a runtime electron-builder YAML string with `X-AppImage-Version`
 * populated dynamically from the build version rather than hardcoded.
 */
export function buildRuntimeBuilderConfigYaml(templateYaml, version) {
  if (!version || typeof version !== 'string') {
    throw new Error('buildRuntimeBuilderConfigYaml: version must be a non-empty string');
  }
  const safeVersion = version.trim();
  if (!templateYaml.includes(APPIMAGE_VERSION_PLACEHOLDER)) {
    throw new Error(
      `electron-builder.yml is missing ${APPIMAGE_VERSION_PLACEHOLDER} placeholder for X-AppImage-Version`
    );
  }
  return templateYaml.replaceAll(APPIMAGE_VERSION_PLACEHOLDER, `"${safeVersion}"`);
}

/**
 * Builds an AppImage Type 2 `gh-releases-zsync` update information string
 * matching the exact built AppImage filename (replacing the version segment
 * with `*` so future versions match seamlessly).
 */
export function buildAppImageUpdateInfo({
  owner,
  repo,
  appImageFilename,
  version,
  tag = 'latest'
}) {
  if (!owner || !repo) {
    throw new Error('buildAppImageUpdateInfo: owner and repo are required');
  }
  const basename = path.basename(appImageFilename);
  if (!basename.endsWith('.AppImage')) {
    throw new Error(`Expected .AppImage filename, got: ${basename}`);
  }
  if (!version || !basename.includes(version)) {
    throw new Error(`AppImage filename "${basename}" does not contain version "${version}"`);
  }
  const zsyncPattern = `${basename.replace(version, '*')}.zsync`;
  return `gh-releases-zsync|${owner}|${repo}|${tag}|${zsyncPattern}`;
}

/**
 * Locates a named section inside a 64-bit little-endian ELF binary (such as an
 * x86_64/arm64 Type 2 AppImage runtime) without loading the entire file into RAM.
 */
export function findElfSection(fd, sectionName) {
  const header = Buffer.alloc(64);
  const headerBytes = fs.readSync(fd, header, 0, 64, 0);
  if (headerBytes < 64 || !header.subarray(0, 4).equals(ELF_MAGIC)) {
    throw new Error('File is not a valid ELF binary');
  }
  if (header[4] !== ELFCLASS64 || header[5] !== ELFDATA2LSB) {
    throw new Error(`Unsupported ELF format (class=${header[4]}, data=${header[5]})`);
  }

  const shoff = Number(header.readBigUInt64LE(40));
  const shentsize = header.readUInt16LE(58);
  const shnum = header.readUInt16LE(60);
  const shstrndx = header.readUInt16LE(62);

  if (shoff <= 0 || shentsize < 64 || shnum === 0 || shstrndx >= shnum) {
    throw new Error('ELF binary does not contain a valid section header table');
  }

  const shTableSize = shnum * shentsize;
  const shTable = Buffer.alloc(shTableSize);
  const shBytes = fs.readSync(fd, shTable, 0, shTableSize, shoff);
  if (shBytes < shTableSize) {
    throw new Error('Truncated ELF section header table');
  }

  const strHeaderOffset = shstrndx * shentsize;
  const shstrOffset = Number(shTable.readBigUInt64LE(strHeaderOffset + 24));
  const shstrSize = Number(shTable.readBigUInt64LE(strHeaderOffset + 32));
  const shstrtab = Buffer.alloc(shstrSize);
  const strBytes = fs.readSync(fd, shstrtab, 0, shstrSize, shstrOffset);
  if (strBytes < shstrSize) {
    throw new Error('Truncated ELF .shstrtab section');
  }

  for (let i = 0; i < shnum; i++) {
    const entryOffset = i * shentsize;
    const nameOffset = shTable.readUInt32LE(entryOffset);
    if (nameOffset >= shstrSize) continue;
    let end = shstrtab.indexOf(0, nameOffset);
    if (end === -1) end = shstrSize;
    const name = shstrtab.toString('utf8', nameOffset, end);
    if (name === sectionName) {
      const offset = Number(shTable.readBigUInt64LE(entryOffset + 24));
      const size = Number(shTable.readBigUInt64LE(entryOffset + 32));
      return { offset, size };
    }
  }

  return null;
}

/**
 * Reads the NUL-terminated UTF-8 update information string from an AppImage's
 * `.upd_info` ELF section.
 */
export function readAppImageUpdateInfo(appImagePath) {
  const fd = fs.openSync(appImagePath, 'r');
  try {
    const section = findElfSection(fd, '.upd_info');
    if (!section) {
      throw new Error(`No .upd_info ELF section found in ${appImagePath}`);
    }
    const buf = Buffer.alloc(section.size);
    fs.readSync(fd, buf, 0, section.size, section.offset);
    const nulIdx = buf.indexOf(0);
    return buf.toString('utf8', 0, nulIdx === -1 ? section.size : nulIdx);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Embeds the AppImage Type 2 update information string into the `.upd_info`
 * ELF section in-place (zero-padded to section size without shifting a single
 * byte of the appended SquashFS payload).
 */
export function embedAppImageUpdateInfo(appImagePath, updateInfo) {
  if (!updateInfo || typeof updateInfo !== 'string') {
    throw new Error('embedAppImageUpdateInfo: updateInfo must be a non-empty string');
  }
  const encoded = Buffer.from(updateInfo, 'utf8');
  const fd = fs.openSync(appImagePath, 'r+');
  try {
    const section = findElfSection(fd, '.upd_info');
    if (!section || section.size <= 0) {
      throw new Error(`No writable .upd_info ELF section found in ${appImagePath}`);
    }
    if (encoded.length >= section.size) {
      throw new Error(
        `Update info string (${encoded.length} bytes) exceeds .upd_info section capacity (${section.size - 1} bytes)`
      );
    }

    const padded = Buffer.alloc(section.size, 0);
    encoded.copy(padded, 0);
    const written = fs.writeSync(fd, padded, 0, padded.length, section.offset);
    if (written !== padded.length) {
      throw new Error(`Short write to .upd_info section (${written}/${padded.length} bytes)`);
    }
  } finally {
    fs.closeSync(fd);
  }

  const verified = readAppImageUpdateInfo(appImagePath);
  if (verified !== updateInfo) {
    throw new Error(`Failed to verify embedded .upd_info (expected "${updateInfo}", got "${verified}")`);
  }
  return verified;
}

/**
 * Generates `<appImagePath>.zsync` alongside the AppImage using `zsyncmake`,
 * setting `URL:` to the exact AppImage basename so delta updates resolve
 * cleanly on GitHub Releases.
 */
export function generateZsyncFile(
  appImagePath,
  { zsyncmakeBin = 'zsyncmake', required = Boolean(process.env.CI || process.env.REQUIRE_ZSYNC === '1') } = {}
) {
  const dir = path.dirname(appImagePath);
  const basename = path.basename(appImagePath);
  const zsyncFilename = `${basename}.zsync`;
  const zsyncPath = path.join(dir, zsyncFilename);

  try {
    execFileSync(zsyncmakeBin, ['-u', basename, '-o', zsyncFilename, basename], {
      cwd: dir,
      stdio: 'inherit'
    });
  } catch (err) {
    if (err && err.code === 'ENOENT' && !required) {
      console.warn(
        `[build-linux] Skipping ${zsyncFilename}: "${zsyncmakeBin}" not found. Install zsync (e.g. apt install zsync) or run in CI to generate delta update metadata.`
      );
      return null;
    }
    throw err;
  }

  if (!fs.existsSync(zsyncPath)) {
    throw new Error(`zsyncmake finished without creating ${zsyncPath}`);
  }

  // Verify the zsync header references the exact AppImage basename (no local directory prefix)
  const headBuf = Buffer.alloc(1024);
  const fd = fs.openSync(zsyncPath, 'r');
  let headerText = '';
  try {
    const bytesRead = fs.readSync(fd, headBuf, 0, headBuf.length, 0);
    headerText = headBuf.toString('utf8', 0, bytesRead);
  } finally {
    fs.closeSync(fd);
  }
  if (!headerText.includes(`URL: ${basename}`)) {
    throw new Error(`Generated ${zsyncFilename} does not contain expected "URL: ${basename}" header`);
  }

  return zsyncPath;
}
