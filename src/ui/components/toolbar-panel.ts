import { store } from '../../core/store';
import { getIconSvg as icon } from '../../utils/icons';
import { tr } from '../i18n';

export function panel(anchor: HTMLElement | null, title: string, body: string, className = '') {
  const dialog = document.createElement('dialog');
  dialog.className = ('tl-panel ' + className).trim();
  dialog.setAttribute('aria-label', title);
  dialog.dir = store.appSettings.language === 'fa' ? 'rtl' : 'ltr';
  dialog.innerHTML = `<header><strong>${title}</strong><button data-close aria-label="${tr('Close', 'بستن')}">${icon('close', 16)}</button></header>${body}`;
  document.body.append(dialog);
  const cleanup = new AbortController();
  dialog.addEventListener(
    'close',
    () => {
      cleanup.abort();
      dialog.remove();
      if (anchor?.isConnected) anchor.focus({ preventScroll: true });
    },
    { once: true }
  );
  window.addEventListener('resize', () => dialog.close(), { signal: cleanup.signal });
  dialog.querySelector('[data-close]')?.addEventListener('click', () => dialog.close());
  dialog.addEventListener('pointerdown', (e) => {
    if (e.target !== dialog) return;
    const r = dialog.getBoundingClientRect();
    if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) dialog.close();
  });
  dialog.addEventListener('keydown', (e) => e.stopPropagation());
  anchor?.setAttribute('aria-expanded', 'true');
  dialog.addEventListener('close', () => anchor?.setAttribute('aria-expanded', 'false'), { once: true });
  dialog.showModal();
  if (!anchor) {
    dialog.style.inset = '0';
    dialog.style.margin = 'auto';
    return dialog;
  }
  const a = anchor.getBoundingClientRect();
  const below = innerHeight - a.bottom,
    above = a.top;
  const clamp = (v: number, limit: number) => Math.max(10, Math.min(v, limit - 10));
  dialog.style.left =
    clamp(a.left + a.width / 2 - dialog.offsetWidth / 2, innerWidth - dialog.offsetWidth) + 'px';
  dialog.style.top =
    clamp(
      below >= above ? a.bottom + 12 : a.top - 12 - dialog.offsetHeight,
      innerHeight - dialog.offsetHeight
    ) + 'px';
  return dialog;
}
