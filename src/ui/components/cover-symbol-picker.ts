import { COVER_ICONS, isCoverEmoji, type CoverSymbol } from '../../core/cover-symbols';
import { getIconSvg } from '../../utils/icons';

const groups = [
  { en: 'Study', fa: 'درس', items: '📚 📖 📒 📝 ✏️ 🖋️ 📌 📎 🎓 🧠 🧪 🔬 🧬 🔭 📐 🧮 🗂️ 💡 💻 ⚙️ 📊 🗓️ 🗒️ 🔖' },
  { en: 'Nature', fa: 'طبیعت', items: '🌱 🍀 🌿 🌵 🌻 🌷 🌸 🍄 🌎 🪐 🌙 ☀️ 🌈 🌊 ❄️ 🔥 🦋 🐝 🐱 🐶 🦊 🐼 🐳 🦉' },
  { en: 'Hobbies', fa: 'علایق', items: '🎨 🖌️ 🎭 🎬 🎧 🎸 🎹 🎵 📷 🎮 🧩 ♟️ 🏆 ⚽ 🏀 🚲 🏔️ ⛺ ✈️ 🗺️ 🧭 🍳 ☕ 🍰' },
  { en: 'Mood', fa: 'حال‌وهوا', items: '😊 😎 🤩 🥰 😍 🤓 🥳 🙃 ❤️ 🧡 💛 💚 💙 💜 🖤 🤍 ⭐ ✨ 💫 ⚡ 🎯 🚀 💎 🌟' }
];

function glyph(path: string): string {
  return `<svg width="21" height="21" viewBox="0 0 24 24" fill="none" stroke="currentColor"
    stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${path}"/></svg>`;
}

const smile = glyph('M2.5 12a9.5 9.5 0 1 0 19 0 9.5 9.5 0 1 0-19 0ZM8.5 10v.4m7-.4v.4M8 14.5q4 5 8 0');

export function coverSymbolPicker(fa: boolean): string {
  const none = fa ? 'بدون نماد' : 'No symbol';
  return `
    <div class="nb-symbol-picker">
      <div class="nb-symbol-row" role="group" aria-label="${fa ? 'نماد جلد' : 'Cover symbol'}">
        <button type="button" class="nb-symbol" data-nb-icon="" title="${none}" aria-label="${none}">
          ${glyph('M2.5 12a9.5 9.5 0 1 0 19 0 9.5 9.5 0 1 0-19 0ZM5.3 5.3l13.4 13.4')}
        </button>
        ${COVER_ICONS.map(icon => `
          <button type="button" class="nb-symbol" style="--symbol-tint:${icon.tint}" data-nb-icon="${icon.id}"
                  title="${fa ? icon.fa : icon.en}" aria-label="${fa ? icon.fa : icon.en}">${glyph(icon.path)}</button>`).join('')}
        <button type="button" class="nb-emoji-toggle" aria-controls="nb-emoji-panel" aria-expanded="false">
          <span>${smile}</span>${fa ? 'ایموجی' : 'Emoji'}${getIconSvg('chevronDown', 13)}
        </button>
      </div>
      <div id="nb-emoji-panel" role="group" aria-label="${fa ? 'انتخاب ایموجی' : 'Choose emoji'}" hidden>
        <div class="nb-emoji-groups">
          ${groups.map((group, i) => `<button type="button" data-emoji-group="${i}">${fa ? group.fa : group.en}</button>`).join('')}
        </div>
        <div class="nb-emoji-grid"></div>
        <div class="nb-custom-emoji">
          <input type="text" class="field" dir="auto" maxlength="64" autocomplete="off"
            aria-label="${fa ? 'ایموجی دلخواه' : 'Custom emoji'}"
            placeholder="${fa ? 'یک ایموجی بنویسید یا بچسبانید' : 'Type or paste one emoji'}">
          <button type="button" class="primary-btn" disabled>${fa ? 'افزودن' : 'Add'}</button>
        </div>
      </div>
    </div>`;
}

export function bindCoverSymbolPicker(
  container: HTMLElement, initial: CoverSymbol | undefined, onChange: (symbol?: CoverSymbol) => void
): void {
  const root = container.querySelector<HTMLElement>('.nb-symbol-picker')!;
  const toggle = root.querySelector<HTMLButtonElement>('.nb-emoji-toggle')!;
  const panel = root.querySelector<HTMLElement>('#nb-emoji-panel')!;
  const grid = panel.querySelector<HTMLElement>('.nb-emoji-grid')!;
  const custom = panel.querySelector('input')!;
  const add = panel.querySelector<HTMLButtonElement>('.nb-custom-emoji button')!;
  const buttons = root.querySelectorAll<HTMLButtonElement>('[data-nb-icon]');
  const categories = panel.querySelectorAll<HTMLButtonElement>('[data-emoji-group]');
  let current = initial;
  const selectedEmoji = initial?.kind === 'emoji' ? initial.value : '';
  let category = Math.max(0, groups.findIndex(group => group.items.split(' ').includes(selectedEmoji)));

  const sync = () => {
    const selected = current?.kind === 'icon' ? current.id : current ? null : '';
    buttons.forEach(btn => btn.setAttribute('aria-pressed', String(btn.dataset.nbIcon === selected)));
    const face = toggle.querySelector('span')!;
    if (current?.kind === 'emoji') face.textContent = current.value;
    else face.innerHTML = smile;
    toggle.setAttribute('aria-pressed', String(current?.kind === 'emoji'));
  };
  const showGroup = (index: number) => {
    category = index;
    categories.forEach((btn, i) => btn.setAttribute('aria-pressed', String(i === index)));
    grid.innerHTML = groups[index].items.split(' ').map(emoji =>
      `<button type="button" tabindex="-1" data-nb-emoji="${emoji}" aria-pressed="${current?.kind === 'emoji' && current.value === emoji}">${emoji}</button>`
    ).join('');
    const active = grid.querySelector('button[aria-pressed="true"]') ?? grid.firstElementChild;
    active?.setAttribute('tabindex', '0');
  };
  const close = () => {
    panel.hidden = true;
    toggle.setAttribute('aria-expanded', 'false');
  };
  const select = (next?: CoverSymbol) => {
    current = next;
    close();
    sync();
    onChange(current);
  };
  buttons.forEach(btn => btn.addEventListener('click', () => {
    const icon = COVER_ICONS.find(item => item.id === btn.dataset.nbIcon);
    select(icon && btn.getAttribute('aria-pressed') !== 'true' ? { kind: 'icon', id: icon.id } : undefined);
  }));
  toggle.addEventListener('click', () => {
    if (!panel.hidden) return close();
    showGroup(category);
    panel.hidden = false;
    toggle.setAttribute('aria-expanded', 'true');
    categories[category].focus({ preventScroll: true });
    panel.scrollIntoView({ block: 'nearest' });
  });
  const chooseEmoji = (value: string) => {
    select({ kind: 'emoji', value });
    custom.value = '';
    add.disabled = true;
    toggle.focus({ preventScroll: true });
  };
  categories.forEach((btn, index) => btn.addEventListener('click', () => showGroup(index)));
  grid.addEventListener('click', e => {
    const emoji = (e.target as HTMLElement).dataset.nbEmoji;
    if (emoji) chooseEmoji(emoji);
  });
  // Keep the grid a single tab stop, including when a small window changes its column count.
  grid.addEventListener('keydown', e => {
    if (!e.key.startsWith('Arrow')) return;
    e.preventDefault();
    e.stopPropagation();
    const cells = Array.from(grid.querySelectorAll('button'));
    const index = cells.indexOf(e.target as HTMLButtonElement);
    const style = getComputedStyle(grid);
    const columns = style.gridTemplateColumns.split(' ').length;
    const right = style.direction === 'rtl' ? -1 : 1;
    const delta = e.key === 'ArrowDown' ? columns : e.key === 'ArrowUp' ? -columns
      : e.key === 'ArrowRight' ? right : -right;
    const next = cells[index + delta];
    if (!next || index < 0) return;
    cells[index].tabIndex = -1;
    next.tabIndex = 0;
    next.focus();
  });
  custom.addEventListener('input', e => {
    e.stopPropagation();
    add.disabled = !isCoverEmoji(custom.value.trim());
  });
  custom.addEventListener('keydown', e => {
    if (e.key === 'Enter' && !e.isComposing && !add.disabled) {
      e.preventDefault();
      add.click();
    }
    if (e.key !== 'Escape') e.stopPropagation();
  });
  add.addEventListener('click', () => chooseEmoji(custom.value.trim()));
  container.addEventListener('pointerdown', e => {
    if (!panel.hidden && !root.contains(e.target as Node)) close();
  });
  root.addEventListener('focusout', e => {
    if (e.relatedTarget && !root.contains(e.relatedTarget as Node)) close();
  });
  container.addEventListener('keydown', e => {
    if (e.key !== 'Escape' || panel.hidden) return;
    e.preventDefault();
    e.stopPropagation();
    close();
    toggle.focus();
  });
  sync();
}
