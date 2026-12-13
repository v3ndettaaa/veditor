import { syncInkPreview } from './ink-preview';
import { store } from '../../core/store';
import { changeMode, modeOf } from '../../core/pen-modes';
import type { PenMode, ToolSettings } from '../../core/types';
import { tr } from '../i18n';

function modes(): [PenMode, string, string][] {
  return [
    ['basic', tr('Basic', 'ساده'), tr('Fixed width at any pressure', 'ضخامت ثابت در هر فشار')],
    [
      'pressure',
      tr('Pressure', 'فشاری'),
      tr('Press harder to thicken the line', 'با فشار بیشتر خط ضخیم‌تر می‌شود'),
    ],
    [
      'calligraphy',
      tr('Calligraphy', 'خوشنویسی'),
      tr('Flat 35° nib · width follows direction', 'نوک تخت ۳۵ درجه با ضخامت وابسته به جهت'),
    ],
  ];
}

export function penModeMarkup(s: ToolSettings) {
  const active = modeOf(s);
  const choices = modes();
  const opacity = Math.round((s.penOpacity ?? 1) * 100);
  const samples = {
    basic:
      '<path d="M2 13 Q7 2 13 9 T26 6" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"/>',
    pressure: '<path d="M1 14Q6 -3 15 7Q21 14 27 3Q22 19 12 10Q6 5 1 14Z"/>',
    calligraphy: '<path d="M1 12L9 3L18 11L27 3L18 16L9 8L1 16Z"/>',
  };
  return `<div class="tl-pen gn-section">
    <div class="gn-tile-grid cols-3" role="group" aria-label="${tr('Pen mode', 'نوع قلم')}">
      ${choices
        .map(
          ([
            id,
            title,
            hint,
          ]) => `<button type="button" class="gn-icon-tile ${id === active ? 'active' : ''}" data-pen-mode="${id}" title="${hint}" aria-pressed="${id === active}">
        <span class="gn-tile-icon"><svg width="28" height="20" viewBox="0 0 28 18" aria-hidden="true" fill="currentColor">${samples[id]}</svg></span>
        <span class="gn-tile-label">${title}</span></button>`
        )
        .join('')}
    </div>
    <div class="gn-section-header"><span class="gn-section-label">${tr('Opacity', 'کدری')}</span>
    <output class="gn-card-meta">${opacity}%</output></div>
    <div class="gn-slider-wrap"><input class="gn-range-slider" dir="ltr" type="range" aria-label="${tr('Opacity', 'کدری')}" min="5" max="100" value="${opacity}"></div>
  </div>`;
}
export function bindPenModes(
  root: HTMLElement,
  read = () => store.toolSettings,
  update = (patch: Partial<ToolSettings>) => store.updateToolSettings(patch)
) {
  const pane = root.querySelector<HTMLElement>('.tl-pen');
  if (!pane) return;
  pane.querySelectorAll<HTMLButtonElement>('[data-pen-mode]').forEach((btn) => {
    btn.onclick = () => update(changeMode(read(), btn.dataset.penMode as PenMode));
  });
  const slider = pane.querySelector('input')!;
  slider.oninput = () => update({ penOpacity: slider.valueAsNumber / 100 });
  syncPenModes(root, read());
}
export function syncPenModes(root: HTMLElement, s: ToolSettings) {
  const pane = root.querySelector<HTMLElement>('.tl-pen');
  if (!pane) return;
  syncInkPreview(root, s, 'pen');
  const active = modeOf(s);
  const key = active + '-' + s.penOpacity;
  if (pane.dataset.preview === key) return;
  pane.dataset.preview = key;
  const slider = pane.querySelector('input')!;
  const opacity = Math.round((s.penOpacity ?? 1) * 100);
  slider.style.setProperty('--slider-pct', `${((opacity - 5) / 95) * 100}%`);
  if (slider.valueAsNumber !== opacity) slider.value = String(opacity);
  const output = pane.querySelector('output')!;
  if (output.value !== opacity + '%') output.value = opacity + '%';
  if (pane.dataset.mode !== active) {
    pane.dataset.mode = active;
    pane.querySelectorAll<HTMLButtonElement>('[data-pen-mode]').forEach((btn) => {
      const selected = btn.dataset.penMode === active;
      btn.setAttribute('aria-pressed', String(selected));
      btn.classList.toggle('active', selected);
    });
  }
}
