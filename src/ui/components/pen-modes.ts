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
  return `<div class="tl-pen">
    <div class="tl-mode" role="group" aria-label="${tr('Pen mode', 'نوع قلم')}">
      ${choices.map(([id, title, hint]) => `<button type="button" data-pen-mode="${id}" title="${hint}" aria-pressed="${id === active}">${title}</button>`).join('')}
    </div>
    <small>${choices.find(([id]) => id === active)?.[2] ?? ''}</small>
    <label>${tr('Opacity', 'کدری')}<input class="gn-range-slider" dir="ltr" type="range" min="5" max="100" value="${opacity}"><output>${opacity}%</output></label>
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
      if (selected) pane.querySelector('small')!.textContent = btn.title;
    });
  }
}
