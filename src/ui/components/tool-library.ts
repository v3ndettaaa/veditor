import { store } from '../../core/store';
import { CONFIGURABLE_CUSTOM_TOOLS } from '../../core/toolbar-slots';
import type { ToolType } from '../../core/types';
import { getIconSvg as icon } from '../../utils/icons';
import { escapeHtml as esc } from '../../utils/html';
import { tr } from '../i18n';
import { openContextMenu } from './context-menu';
import { showToast } from './toast';
import '../styles/tool-library.css';

function panel(anchor: HTMLElement, title: string, body: string) {
  const dialog = document.createElement('dialog');
  dialog.className = 'tl-panel';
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
      if (anchor.isConnected) anchor.focus({ preventScroll: true });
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
  dialog.showModal();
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

function profiles(anchor: HTMLElement) {
  const names = store.toolbarProfileNames;
  const d = panel(
    anchor,
    tr('Toolbar profiles', 'پروفایل‌های نوار ابزار'),
    `
    <div class="tl-list">${names.map((name, i) => `<button data-index="${i}" aria-pressed="${!i}">${icon('layers', 16)}<span dir="auto">${esc(name)}</span>${i ? '' : icon('check', 16)}</button>`).join('')}</div>
    <div class="tl-commands">
    <button data-op="clone">${icon('plus', 16)}${tr('New profile', 'پروفایل جدید')}</button>
    <button data-op="rename">${icon('pen', 16)}${tr('Rename', 'تغییر نام')}</button>
    <button data-op="import">${icon('upload', 16)}${tr('Import', 'وارد کردن')}</button>
    <button data-op="export">${icon('download', 16)}${tr('Export', 'خروجی')}</button>
    ${names.length > 1 ? `<button data-op="delete">${icon('trash', 16)}${tr('Delete profile', 'حذف پروفایل')}</button>` : ''}
    </div><form hidden><input maxlength="60" required><button type="submit"></button></form><small role="alert"></small>`
  );
  const form = d.querySelector('form')!;
  const input = form.querySelector('input')!;
  const error = d.querySelector('small')!;
  d.querySelectorAll<HTMLButtonElement>('[data-index]').forEach(
    (btn) =>
      (btn.onclick = () => {
        d.close();
        store.switchToolbarProfile(names[Number(btn.dataset.index)]);
      })
  );
  d.querySelectorAll<HTMLButtonElement>('[data-op]').forEach(
    (btn) =>
      (btn.onclick = () => {
        const op = btn.dataset.op;
        error.textContent = '';
        if (op === 'export') {
          const link = document.createElement('a');
          link.href = URL.createObjectURL(
            new Blob([store.exportToolbarProfile()], { type: 'application/json' })
          );
          link.download = names[0].replace(/[^\p{L}\d_-]/gu, '_') + '.json';
          link.click();
          setTimeout(() => URL.revokeObjectURL(link.href), 10000);
          return;
        }
        if (op === 'import') {
          const file = document.createElement('input');
          file.type = 'file';
          file.accept = '.json,application/json';
          file.onchange = async () => {
            const f = file.files?.[0];
            if (!f) return;
            try {
              if (f.size > 1000000) throw Error();
              const raw = await f.text();
              if (!d.open) return;
              store.importToolbarProfile(raw);
              d.close();
            } catch {
              error.textContent = tr(
                'Invalid profile or unknown tools.',
                'پروفایل نامعتبر یا ابزار ناشناخته است.'
              );
            }
          };
          file.click();
          return;
        }
        form.hidden = false;
        input.disabled = input.hidden = op === 'delete';
        input.value = op === 'rename' ? names[0] : '';
        input.placeholder = tr('Profile name', 'نام پروفایل');
        input.setAttribute('aria-label', input.placeholder);
        const submit = form.querySelector('button')!;
        submit.textContent = op === 'delete' ? tr('Confirm deletion', 'تأیید حذف') : tr('Save', 'ذخیره');
        if (input.hidden) submit.focus();
        else input.select();
        form.onsubmit = (e) => {
          e.preventDefault();
          try {
            if (op === 'delete') store.switchToolbarProfile(names[1], true);
            else if (op === 'rename') store.renameToolbarProfile(input.value);
            else store.cloneToolbarProfile(input.value);
            d.close();
          } catch {
            error.textContent = tr('Enter a unique name.', 'نامی متفاوت وارد کنید.');
          }
        };
      })
  );
}

function library(anchor: HTMLElement, label: (id: string) => string, icons: Record<string, string>) {
  const groups: [string, ToolType[]][] = [
    [tr('Free-form', 'آزاد'), ['pen', 'highlighter', 'eraser']],
    [tr('Shapes', 'شکل‌ها'), ['line', 'arrow', 'rectangle', 'ellipse', 'polygon']],
    [tr('Review', 'بازبینی'), ['sticky-note', 'stamp', 'snapshot']],
    [tr('Measure', 'اندازه‌گیری'), ['measure-distance', 'ruler']],
    [tr('Insert', 'درج'), ['text', 'latex', 'link', 'signature', 'scratchpad']],
  ];
  const layout = store.toolbarLayout;
  const d = panel(
    anchor,
    tr('Tool library', 'کتابخانهٔ ابزارها'),
    `<div class="tl-groups">${groups
      .map(
        ([name, tools]) => `
    <section><h4>${name}</h4><div>${tools
      .map((tool) => {
        const added = layout.some((t) => t.id === tool && t.visible);
        const copy = added && CONFIGURABLE_CUSTOM_TOOLS.includes(tool);
        return `<button data-add="${tool}" ${added && !copy ? 'disabled' : ''} title="${esc(copy ? tr('Add another preset', 'افزودن نسخهٔ دیگر') : label(tool))}">
         ${icon(icons[tool], 21)}<span>${esc(label(tool))}</span>${added ? icon(copy ? 'plus' : 'check', 12) : ''}</button>`;
      })
      .join('')}</div></section>`
      )
      .join('')}</div>`
  );
  d.querySelectorAll<HTMLButtonElement>('[data-add]').forEach(
    (btn) =>
      (btn.onclick = () => {
        const tool = btn.dataset.add as ToolType;
        d.close();
        const id = layout.some((t) => t.id === tool && t.visible) ? store.addCustomToolbarSlot(tool).id : tool;
        store.appendToolbarTool(id);
        requestAnimationFrame(() =>
          document
            .querySelector<HTMLElement>(`[data-favorite="${id}"]`)
            ?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
        );
      })
  );
}

function removeFavorite(id: string) {
  const profile = store.toolbarProfileName;
  const item = store.toolbarLayout.find((t) => t.id === id);
  if (!item?.visible) return;
  if (store.activeToolbarSlotId === id || (!store.activeToolbarSlotId && store.activeTool === id))
    store.setActiveTool('hand');
  store.setToolbarHidden([...store.toolbarLayout.filter((t) => !t.visible).map((t) => t.id), id]);
  showToast(tr('Removed from toolbar', 'از نوار ابزار حذف شد'), 'info', 4500, {
    label: tr('Undo', 'برگرداندن'),
    onClick: () => {
      if (store.toolbarProfileName === profile)
        store.setToolbarHidden(store.toolbarLayout.filter((t) => !t.visible && t.id !== id).map((t) => t.id));
    },
  });
}

function favorite(el: HTMLElement, id: string, row: HTMLElement) {
  const btn = el.matches('button') ? el : el.querySelector<HTMLElement>('.tool-btn')!;
  el.dataset.favorite = id;
  const reorder = (before: string[]) => {
    const ids = store.toolbarLayout.map((i) => i.id);
    const visible = new Set(before);
    let n = 0;
    store.setToolbarOrder(ids.map((v) => (visible.has(v) ? before[n++] : v)));
  };
  const items = () => Array.from(row.querySelectorAll<HTMLElement>('[data-favorite]'));
  btn.addEventListener('keydown', (e) => {
    if (e.key === 'Delete') {
      e.preventDefault();
      e.stopPropagation();
      removeFavorite(id);
      return;
    }
    if (!e.altKey || !['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key)) return;
    e.preventDefault();
    e.stopPropagation();
    const list = items().map((i) => i.dataset.favorite!);
    const index = list.indexOf(id);
    const to = index + (['ArrowLeft', 'ArrowUp'].includes(e.key) ? -1 : 1);
    if (to < 0 || to >= list.length) return;
    list.splice(index, 1);
    list.splice(to, 0, id);
    reorder(list);
    const target = document.querySelector<HTMLElement>(`[data-favorite="${id}"]`);
    (target?.querySelector<HTMLElement>('button') ?? target)?.focus();
  });
  let dragging = false;
  btn.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (!dragging)
      openContextMenu(e.clientX, e.clientY, [
        {
          kind: 'action',
          id: 'remove',
          icon: 'trash',
          label: tr('Remove from toolbar', 'حذف از نوار ابزار'),
          run: () => removeFavorite(id),
        },
      ]);
  });
  btn.addEventListener('pointerdown', (e) => {
    if (!e.isPrimary || e.button !== 0) return;
    const abort = new AbortController(),
      opts = { signal: abort.signal, capture: true };
    const vertical = getComputedStyle(row).flexDirection === 'column';
    const list = items(),
      order = list.map((i) => i.dataset.favorite!);
    const start = order.indexOf(id),
      rects = list.map((i) => i.getBoundingClientRect());
    let to = start,
      over = false;
    const bin = document.createElement('div');
    const ghost = document.createElement('div');
    const begin = () => {
      if (!btn.isConnected) return;
      dragging = true;
      btn.setPointerCapture?.(e.pointerId);
      const rect = row.getBoundingClientRect();
      bin.className = 'tl-bin';
      bin.innerHTML = icon('trash', 20);
      bin.style.left =
        Math.min(
          innerWidth - 58,
          Math.max(
            8,
            vertical
              ? rect.left < innerWidth / 2
                ? rect.right + 10
                : rect.left - 60
              : rect.left + rect.width / 2 - 24
          )
        ) + 'px';
      bin.style.top =
        Math.min(
          innerHeight - 58,
          Math.max(
            8,
            vertical
              ? rect.top + rect.height / 2 - 24
              : rect.top < innerHeight / 2
                ? rect.bottom + 10
                : rect.top - 60
          )
        ) + 'px';
      ghost.className = 'tl-ghost';
      ghost.innerHTML = btn.querySelector('svg')?.outerHTML ?? '';
      ghost.style.left = e.clientX + 'px';
      ghost.style.top = e.clientY + 'px';
      document.body.append(bin, ghost);
      el.classList.add('tl-lift');
      row.classList.add('tl-sorting');
    };
    const timer = setTimeout(begin, 325);
    window.addEventListener(
      'pointermove',
      (m) => {
        if (m.pointerId !== e.pointerId) return;
        const dx = m.clientX - e.clientX,
          dy = m.clientY - e.clientY;
        if (!dragging && Math.hypot(dx, dy) > 6) {
          clearTimeout(timer);
          begin();
        }
        if (!dragging) return;
        m.preventDefault();
        ghost.style.left = m.clientX + 'px';
        ghost.style.top = m.clientY + 'px';
        const b = bin.getBoundingClientRect();
        over =
          m.clientX > b.left - 8 &&
          m.clientX < b.right + 8 &&
          m.clientY > b.top - 8 &&
          m.clientY < b.bottom + 8;
        bin.classList.toggle('hot', over);
        const axis = vertical ? m.clientY : m.clientX;
        const dist = (r: DOMRect) => Math.abs(axis - (vertical ? r.top + r.height / 2 : r.left + r.width / 2));
        to = rects.reduce((best, r, i) => (dist(r) < dist(rects[best]) ? i : best), start);
        list.forEach((node, i) => {
          const offset = i > start && i <= to ? -1 : i < start && i >= to ? 1 : 0;
          const r = rects[i],
            target = rects[i + offset];
          node.style.translate =
            i === start
              ? vertical
                ? '0 ' + dy + 'px'
                : dx + 'px 0'
              : target.left - r.left + 'px ' + (target.top - r.top) + 'px';
        });
      },
      opts
    );
    const end = (event: Event) => {
      if (event instanceof PointerEvent && event.pointerId !== e.pointerId) return;
      clearTimeout(timer);
      abort.abort();
      if (!dragging) return;
      dragging = false;
      bin.remove();
      ghost.remove();
      row.classList.remove('tl-sorting');
      el.classList.remove('tl-lift');
      list.forEach((node) => node.style.removeProperty('translate'));
      event.stopImmediatePropagation();
      if (event.type !== 'pointerup' || !row.isConnected) return;
      const suppress = (ev: MouseEvent) => {
        ev.preventDefault();
        ev.stopImmediatePropagation();
      };
      window.addEventListener('click', suppress, { capture: true, once: true });
      setTimeout(() => window.removeEventListener('click', suppress, true), 0);
      if (over) removeFavorite(id);
      else if (start !== to) {
        order.splice(start, 1);
        order.splice(to, 0, id);
        reorder(order);
      }
    };
    window.addEventListener('pointerup', end, opts);
    window.addEventListener('pointercancel', end, opts);
    window.addEventListener('blur', end, opts);
    window.addEventListener(
      'keydown',
      (key) => {
        if (key.key === 'Escape') end(key);
      },
      opts
    );
  });
}

export function setupToolLibrary(
  row: HTMLElement,
  label: (id: string) => string,
  icons: Record<string, string>
) {
  row.setAttribute('role', 'toolbar');
  row.setAttribute(
    'aria-orientation',
    getComputedStyle(row).flexDirection === 'column' ? 'vertical' : 'horizontal'
  );
  row.setAttribute('aria-label', tr('Markup', 'حاشیه‌نویسی'));
  const add = (
    target: Element,
    cls: string,
    title: string,
    html: string,
    fn: (b: HTMLButtonElement) => void
  ) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'tl-trigger ' + cls;
    b.innerHTML = html;
    b.title = title;
    b.setAttribute('aria-label', title);
    b.setAttribute('aria-haspopup', 'dialog');
    b.onclick = () => fn(b);
    target.append(b);
    return b;
  };
  const nav = row.querySelector('.toolbar-fixed-nav')!;
  if (!row.querySelector('.toolbar-scroll-area > *')) row.classList.add('tl-empty');
  const name = store.toolbarProfileName;
  const profile = add(
    nav,
    'tl-profile',
    tr('Toolbar profiles', 'پروفایل‌ها') + ' · ' + name,
    icon('layers', 16) + '<span>' + esc(name) + '</span>' + icon('chevronDown', 11),
    profiles
  );
  nav.prepend(profile);
  add(nav, 'tl-variants', tr('Selection options', 'گزینه‌های انتخاب'), icon('chevronDown', 13), (b) => {
    const d = panel(
      b,
      tr('Selection', 'انتخاب'),
      `<div class="tl-list">${['select', 'lasso', 'text'].map((key, i) => `<button data-pick="${key}" ${i === 1 && store.isActiveDocumentReadOnly ? 'disabled' : ''}>${icon(key, 17)}${i === 2 ? tr('Text select', 'انتخاب متن') : esc(label(key))}</button>`).join('')}</div>`
    );
    d.querySelectorAll<HTMLButtonElement>('[data-pick]').forEach(
      (item) =>
        (item.onclick = () => {
          d.close();
          store.clearSelection();
          store.setActiveTool(item.dataset.pick === 'lasso' ? 'lasso' : 'select', item.dataset.pick === 'text');
        })
    );
  });
  add(row, 'tl-add', tr('Add tool', 'افزودن ابزار'), icon('plus', 19), (b) => library(b, label, icons));
  row
    .querySelectorAll<HTMLElement>('.tool-btn')
    .forEach((btn) => btn.setAttribute('aria-label', btn.title || label(btn.dataset.tool!)));
  row.querySelectorAll<HTMLElement>('.toolbar-scroll-area > *').forEach((el) => {
    const btn = el.matches('button') ? el : el.querySelector<HTMLElement>('.tool-btn');
    if (btn?.dataset.tool) favorite(el, btn.dataset.slotId || btn.dataset.tool, row);
  });
}
