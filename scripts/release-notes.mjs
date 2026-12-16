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
console.log(`${en.join('\n')}

<details>
<summary>فارسی</summary>
<div dir="rtl">

${fa.join('\n')}

</div>
</details>`);
