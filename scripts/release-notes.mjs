import { readFileSync } from 'node:fs';

const { version } = JSON.parse(readFileSync('package.json', 'utf8'));
const sections = readFileSync('CHANGELOG.md', 'utf8').replaceAll('\r\n', '\n').split(/^## /m);
const matches = sections.filter(section => section.startsWith(`[${version}]\n`));
if (matches.length !== 1) {
  throw new Error(`Expected one ## [${version}] section in CHANGELOG.md. Move the Unreleased notes there before releasing.`);
}

const sectionsByLanguage = matches[0].split(/^### /m);
if (sectionsByLanguage.length !== 3 || !sectionsByLanguage[1].startsWith('English\n') || !sectionsByLanguage[2].startsWith('فارسی\n')) {
  throw new Error('Expected ### English followed by ### فارسی.');
}
const english = sectionsByLanguage[1].slice('English'.length);
const persian = sectionsByLanguage[2].slice('فارسی'.length);

function bullets(text) {
  const lines = text?.trim().split('\n') ?? [];
  if (!lines.length || lines.some(line => !/^- \S/.test(line))) {
    throw new Error(`Add English and Persian bullet lists to CHANGELOG.md for ${version}.`);
  }
  return lines;
}
const en = bullets(english);
const fa = bullets(persian);
if (en.length !== fa.length || !/[a-z]/i.test(english) || !/[\u0600-\u06ff]/.test(persian)) {
  throw new Error('Provide matching English and Persian release notes.');
}

// Emphasize the first complete sentence, keeping version numbers intact.
function highlights(lines) {
  return lines.map(line => line.replace(/^- (.+?[.!?؟])(?=\s|$)/u, '- **$1**')).join('\n');
}

const tag = `v${version}`;
const repo = process.env.GITHUB_REPOSITORY || 'v3ndettaaa/veditor';
const root = `https://github.com/${repo}`;
const ref = process.env.GITHUB_SHA || tag;
const banner = `https://raw.githubusercontent.com/${repo}/${ref}/docs/readme/release.svg`;
const assets = process.argv[2] ? JSON.parse(readFileSync(process.argv[2], 'utf8')) : [];
const uploaded = new Map(assets.filter(asset => asset.state === 'uploaded').map(asset => [asset.name, asset.size]));
const linux = `veditor-electron-${version}-linux`;
const windows = `veditor_${version}_x64`;
const armMsi = `veditor_${version}_arm64_en-US.msi`;
const appImage = `${linux}-x86_64.AppImage`;
const packages = [
  [`${windows}-setup.exe`, 'Windows · x64', 'Setup', 'Standard installation'],
  [`${windows}_en-US.msi`, 'Windows · x64', 'MSI', 'Managed installations'],
  [armMsi, 'Windows · ARM64', 'MSI', 'Windows on Arm, including Snapdragon PCs'],
  [appImage, 'Linux · x64', 'AppImage', 'Portable app'],
  [`${linux}-amd64.deb`, 'Debian / Ubuntu · amd64', 'DEB', 'Software installer'],
];
const url = name => `${root}/releases/download/${tag}/${encodeURIComponent(name)}`;
const rows = packages.filter(([name]) => uploaded.has(name)).map(([name, os, label, purpose]) =>
  `| **${os}** | [**↓ ${label}**](${url(name)}) | ${purpose} | ${(uploaded.get(name) / 1048576).toFixed(1)} MiB |`
);
const downloads = rows.length ? `| Platform | Download | Choose this for | Size |
| :--- | :--- | :--- | ---: |
${rows.join('\n')}` : 'Check **Assets** below for available packages while builds finish.';
const tips = [];
if (uploaded.has(appImage)) {
  tips.push(`**Linux** · Right-click the AppImage, open **Properties → Permissions**, allow it to run as a program, then double-click it.\n\n\`\`\`bash
chmod +x ./${appImage}
./${appImage}
\`\`\``);
  if (uploaded.has(appImage + '.zsync')) {
    tips.push(`[AppImage update metadata](${url(appImage + '.zsync')}) is for automatic update tools.`);
  }
}
if (uploaded.has(windows + '-setup.exe')) {
  tips.push('**Windows x64** · Download **Setup** and run the installer. If your organization manages your device, ask whether it uses MSI.');
}
if (uploaded.has(armMsi)) {
  tips.push('**Windows ARM64** · Open **Settings → System → About**. If **System type** lists an ARM-based processor, download the **ARM64 MSI**.');
}
const guide = tips.length ? `\n\n<details>
<summary>Installation tips</summary>

${tips.join('\n\n')}

</details>` : '';

console.log(`![veditor — PDF editor and digital notebook](${banner})

## What’s new in ${tag}

<!-- veditor:notes -->
${highlights(en)}

<details>
<summary>فارسی</summary>
<div dir="rtl">

${highlights(fa)}

</div>
</details>
<!-- /veditor:notes -->

## Downloads

<div dir="rtl">برای دانلود، بستهٔ مناسب سیستم‌عامل خود را انتخاب کنید.</div>

${downloads}${guide}

---

[Full changelog](${root}/blob/${ref}/CHANGELOG.md) · [Keyboard shortcuts](${root}/blob/${ref}/SHORTCUTS.md) · [Report an issue](${root}/issues/new)`);
