import { moveGroup, selectionIds } from '../../core/toolbar-groups';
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
  anchor.setAttribute('aria-expanded', 'true');
  dialog.addEventListener('close', () => anchor.setAttribute('aria-expanded', 'false'), { once: true });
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
  if (selectionIds.includes(id)) {
    if (id !== 'select') store.setToolbarGroups(moveGroup(store.toolbarGroups, id, 'select', 'join', true));
    return;
  }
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

export function syncGroupFaces(root: HTMLElement) {
  root.querySelectorAll<HTMLElement>('.tl-stack').forEach((stack) => {
    const nodes = Array.from(stack.querySelectorAll<HTMLElement>(':scope > [data-member]'));
    const selected = nodes.find((n) => n.matches('.active') || n.querySelector('.tool-btn.active')) ?? nodes[0];
    nodes.forEach((n) => n.classList.toggle('tl-folded', n !== selected));
  });
}

function favorite(btn: HTMLElement, id: string, row: HTMLElement, menu?: HTMLDialogElement) {
  const el = btn.closest<HTMLElement>('.tl-stack') ?? btn;
  const single = !!menu || el.dataset.stack === 'select';
  const items = () => Array.from(row.querySelectorAll<HTMLElement>('.tl-stack'));
  btn.addEventListener('keydown', (e) => {
    if (e.key === 'Delete') {
      e.preventDefault();
      e.stopPropagation();
      menu?.close();
      removeFavorite(id);
      return;
    }
    if (!e.altKey || !['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key)) return;
    e.preventDefault();
    e.stopPropagation();
    const list = items().map((i) => i.dataset.stack!);
    const index = list.indexOf(el.dataset.stack!);
    const left = ['ArrowLeft', 'ArrowUp'].includes(e.key);
    const to = index + (left ? -1 : 1);
    if (!single && e.shiftKey && to >= 0 && to < list.length) {
      store.setToolbarGroups(moveGroup(store.toolbarGroups, id, list[to], 'join'));
    } else if (single) {
      menu?.close();
      store.setToolbarGroups(moveGroup(store.toolbarGroups, id, '', 'end', true));
    } else if (to > 0 && to < list.length) {
      store.setToolbarGroups(moveGroup(store.toolbarGroups, id, list[to], left ? 'before' : 'after'));
    }
    const target = document.querySelector<HTMLElement>(`[data-favorite="${id}"]`);
    (target?.querySelector<HTMLElement>('button') ?? target)?.focus();
  });
  let dragging = false;
  btn.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (menu) return;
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
    const list = items();
    let drop: { target: string; action: 'before' | 'after' | 'join' | 'end' } | undefined;
    let over = false;
    const rtl = !vertical && getComputedStyle(row).direction === 'rtl';
    const source = single ? -1 : list.indexOf(el);
    let slots: DOMRect[] = [];
    let gap = 0;
    let lastIndex = -1;
    let marked: HTMLElement | undefined;
    // Keep hit testing independent of the animated offsets.
    const preview = (index: number) => {
      if (lastIndex === index || source < 1) return;
      lastIndex = index;
      const size = (vertical ? slots[source].height : slots[source].width) + gap;
      const sign = rtl ? -1 : 1;
      list.forEach((node, i) => {
        let shift = 0;
        if (index >= 1) {
          if (i > source && i <= index) shift = -size * sign;
          if (i < source && i >= index) shift = size * sign;
          if (i === source) {
            const a = slots[source], b = slots[index];
            const alignEnd = (index > source) !== rtl;
            shift = vertical
              ? (alignEnd ? b.bottom - a.bottom : b.top - a.top)
              : (alignEnd ? b.right - a.right : b.left - a.left);
          }
        }
        node.style.translate = shift ? (vertical ? '0 ' + shift + 'px' : shift + 'px 0') : '';
      });
    };
    const bin = document.createElement('div');
    const ghost = document.createElement('div');
    const begin = () => {
      if (!btn.isConnected) return;
      dragging = true;
      menu?.close();
      row.setPointerCapture?.(e.pointerId);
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
      slots = list.map(node => node.getBoundingClientRect());
      const style = getComputedStyle(el.parentElement ?? row);
      gap = parseFloat(vertical ? style.rowGap : style.columnGap) || 0;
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
        marked?.removeAttribute('data-drop');
        marked = undefined;
        drop = undefined;
        const box = row.getBoundingClientRect();
        if (
          over ||
          m.clientX < box.left - 8 ||
          m.clientX > box.right + 8 ||
          m.clientY < box.top - 10 ||
          m.clientY > box.bottom + 10
        )
          return preview(-1);
        const axis = vertical ? m.clientY : m.clientX;
        for (const [i, node] of list.entries()) {
          const r = slots[i];
          let fraction = vertical ? (axis - r.top) / r.height : (axis - r.left) / r.width;
          if (rtl) fraction = 1 - fraction;
          if (fraction < -0.12 || fraction > 1.12) continue;
          const target = node.dataset.stack!;
          if (node === el && !single) return preview(-1);
          const action = fraction < 0.22 ? 'before' : fraction > 0.84 ? 'after' : 'join';
          if (target === 'select' && action === 'before') return preview(-1);
          if (target === id && action === 'join') return;
          drop = { target, action };
          const insertion = i + (action === 'after' ? 1 : 0);
          const destination = insertion > source ? insertion - 1 : insertion;
          preview(action === 'join' ? -1 : destination);
          marked = node;
          node.dataset.drop = action;
          return;
        }
        preview(list.length - 1);
        drop = { target: '', action: 'end' };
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
      marked?.removeAttribute('data-drop');
      preview(-1);
      event.stopImmediatePropagation();
      if (event.type !== 'pointerup' || !row.isConnected) return;
      const suppress = (ev: MouseEvent) => {
        ev.preventDefault();
        ev.stopImmediatePropagation();
      };
      window.addEventListener('click', suppress, { capture: true, once: true });
      setTimeout(() => window.removeEventListener('click', suppress, true), 0);
      if (over) removeFavorite(id);
      else if (drop)
        store.setToolbarGroups(moveGroup(store.toolbarGroups, id, drop.target, drop.action, single));
    };
    window.addEventListener('pointerup', end, opts);
    window.addEventListener('pointercancel', end, opts);
    window.addEventListener('blur', end, { signal: abort.signal });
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

  const name = store.toolbarProfileName;
  const profile = add(
    nav,
    'tl-profile',
    tr('Toolbar profiles', 'پروفایل‌ها') + ' · ' + name,
    icon('layers', 16) + '<span>' + esc(name) + '</span>' + icon('chevronDown', 11),
    profiles
  );
  nav.prepend(profile);
  const area = row.querySelector<HTMLElement>('.toolbar-scroll-area')!;
  const nodes = new Map<string, HTMLElement>();
  const buttons = new Map<string, HTMLButtonElement>();
  const text = document.createElement('button');
  text.type = 'button';
  text.className = 'tool-btn' + (store.textOnlySelection ? ' active' : '');
  text.dataset.tool = 'text-select';
  text.title = tr('Text select', 'انتخاب متن');
  text.innerHTML = icon('text', 18);
  text.onclick = () => {
    store.clearSelection();
    store.setActiveTool('select', true);
  };
  area.append(text);
  row.querySelectorAll<HTMLButtonElement>('.tool-btn[data-tool]').forEach((btn) => {
    const id = btn.dataset.slotId || btn.dataset.tool!;
    btn.setAttribute('aria-label', btn.title || label(id));
    if (id === 'hand') return;
    buttons.set(id, btn);
    nodes.set(id, btn.closest<HTMLElement>('[data-wrapper-key]') ?? btn);
  });
  function openGroup(anchor: HTMLElement, members: string[]) {
    const title = members.includes('select') ? tr('Selection', 'انتخاب') : tr('Tool group', 'گروه ابزارها');
    const d = panel(anchor, title, '<div class="tl-list"></div>');
    const list = d.querySelector('.tl-list')!;
    for (const id of members) {
      const source = buttons.get(id)!;
      const option = document.createElement('button');
      option.dataset.pick = id;
      option.disabled = source.disabled;
      option.setAttribute('aria-pressed', String(source.classList.contains('active')));
      const svg = source.querySelector('svg');
      if (svg) option.append(svg.cloneNode(true));
      const name = document.createElement('span');
      name.textContent = source.title || label(id);
      option.append(name);
      option.onclick = () => {
        d.close();
        source.click();
      };
      list.append(option);
      if (id !== 'select') {
        option.title = tr('Drag onto the toolbar to separate', 'برای جدا کردن روی نوار ابزار بکشید');
        option.insertAdjacentHTML('beforeend', '<span class="tl-grip" aria-hidden="true">⠿</span>');
        favorite(option, id, row, d);
      }
    }
    d.style.left =
      Math.max(8, Math.min(anchor.getBoundingClientRect().left, innerWidth - d.offsetWidth - 8)) + 'px';
    const a = anchor.getBoundingClientRect();
    d.style.top =
      Math.max(
        8,
        Math.min(
          innerHeight - d.offsetHeight - 8,
          a.bottom + 12 + d.offsetHeight < innerHeight ? a.bottom + 12 : a.top - d.offsetHeight - 12
        )
      ) + 'px';
    list.querySelector('button')?.focus();
  }
  for (const group of store.toolbarGroups) {
    const members = group.filter((id) => nodes.has(id));
    if (!members.length) continue;
    const stack = document.createElement('div');
    stack.className = 'tl-stack';
    stack.dataset.stack = members[0];
    const pinned = members.includes('select');
    (pinned ? nav : area).append(stack);
    for (const id of members) {
      const node = nodes.get(id)!;
      node.dataset.member = id;
      stack.append(node);
      if (id !== 'select') {
        node.dataset.favorite = id;
        favorite(buttons.get(id)!, id, row);
      }
    }
    if (members.length > 1)
      add(
        stack,
        'tl-variants',
        pinned ? tr('Selection options', 'گزینه‌های انتخاب') : tr('Tool group', 'گروه ابزارها'),
        icon('chevronDown', 13),
        (b) => openGroup(b, members)
      );
  }
  syncGroupFaces(row);
  row.classList.toggle('tl-empty', !area.children.length);
  add(row, 'tl-add', tr('Add tool', 'افزودن ابزار'), icon('plus', 19), (b) => library(b, label, icons));
}
