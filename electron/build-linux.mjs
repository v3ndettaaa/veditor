import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

import { ensureLinuxHicolorIcons, HICOLOR_SIZES, readPngHeader } from './generate-linux-icons.mjs';
import {
  buildAppImageUpdateInfo,
  buildRuntimeBuilderConfigYaml,
  embedAppImageUpdateInfo,
  generateZsyncFile,
  parseGitHubRepo
} from './appimage-metadata.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const rootPkgPath = path.resolve(repoRoot, 'package.json');
const electronPkgPath = path.resolve(__dirname, 'package.json');
const desktopDistDir = path.resolve(repoRoot, 'dist', 'desktop');
const electronDistDir = path.resolve(repoRoot, 'dist', 'electron');
const templateConfigPath = path.resolve(__dirname, 'electron-builder.yml');
const runtimeConfigPath = path.resolve(__dirname, '.electron-builder.runtime.yml');

if (!fs.existsSync(path.join(desktopDistDir, 'index.html'))) {
  console.error('Missing dist/desktop/index.html. Run `npm run build:desktop` before packaging Electron.');
  process.exit(1);
}

const iconsDir = path.resolve(__dirname, 'build', 'icons');
ensureLinuxHicolorIcons({ iconsDir, repoRoot });

for (const size of HICOLOR_SIZES) {
  const iconFile = path.join(iconsDir, `${size}x${size}.png`);
  const header = fs.existsSync(iconFile) ? readPngHeader(fs.readFileSync(iconFile)) : null;
  if (!header || header.width !== size || header.height !== size) {
    console.error(`Missing or invalid Linux hicolor icon: ${iconFile}`);
    process.exit(1);
  }
}

const rootPkg = JSON.parse(fs.readFileSync(rootPkgPath, 'utf8'));
const electronPkg = JSON.parse(fs.readFileSync(electronPkgPath, 'utf8'));
const version = rootPkg.version;

// Keep electron/package.json version synchronized with root package.json so
// both runtime app.getVersion() and electron-builder artifact filenames match.
if (electronPkg.version !== version) {
  electronPkg.version = version;
  fs.writeFileSync(electronPkgPath, `${JSON.stringify(electronPkg, null, 2)}\n`, 'utf8');
}

const builderBin = path.resolve(
  __dirname,
  'node_modules',
  '.bin',
  process.platform === 'win32' ? 'electron-builder.cmd' : 'electron-builder'
);

// Generate a temporary builder config with X-AppImage-Version filled in from package.json
const templateYaml = fs.readFileSync(templateConfigPath, 'utf8');
const runtimeYaml = buildRuntimeBuilderConfigYaml(templateYaml, version);
fs.writeFileSync(runtimeConfigPath, runtimeYaml, 'utf8');

try {
  execFileSync(
    builderBin,
    [
      '--linux',
      'AppImage',
      'deb',
      '--x64',
      '--config',
      path.basename(runtimeConfigPath),
      `-c.extraMetadata.version=${version}`,
      '--publish',
      'never'
    ],
    {
      cwd: __dirname,
      stdio: 'inherit'
    }
  );
} finally {
  fs.rmSync(runtimeConfigPath, { force: true });
}

// Embed AppImage Type 2 update information (.upd_info) BEFORE generating .zsync
// so the zsync block checksums match the final signed/tagged AppImage bytes.
const { owner, repo } = parseGitHubRepo({ homepage: electronPkg.homepage });
const builtAppImages = fs
  .readdirSync(electronDistDir)
  .filter((name) => name.includes('electron') && name.endsWith('.AppImage'))
  .map((name) => path.join(electronDistDir, name));

if (builtAppImages.length === 0) {
  console.error(`No built .AppImage found in ${electronDistDir}`);
  process.exit(1);
}

for (const appImagePath of builtAppImages) {
  const updateInfo = buildAppImageUpdateInfo({
    owner,
    repo,
    appImageFilename: path.basename(appImagePath),
    version
  });
  const embedded = embedAppImageUpdateInfo(appImagePath, updateInfo);
  console.log(`[build-linux] Embedded .upd_info in ${path.basename(appImagePath)}: ${embedded}`);

  const zsyncPath = generateZsyncFile(appImagePath);
  if (zsyncPath) {
    console.log(`[build-linux] Generated delta update file: ${path.basename(zsyncPath)}`);
  }
}
