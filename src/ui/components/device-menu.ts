import { getIconSvg } from '../../utils/icons';

// The menu lives outside the scrolling settings pane so the pane cannot clip it.
// Keep the option groups and the existing change-event contract of the fields.
export function deviceMenus(root: HTMLElement) {
  let dismiss: (() => void) | undefined;

  function open(trigger: HTMLButtonElement, options: HTMLOptionElement[]) {
    if (trigger.ariaExpanded === 'true') return dismiss?.();
    dismiss?.();
    const abort = new AbortController();
    const opts = { signal: abort.signal, capture: true };
    const menu = document.createElement('div');
    menu.className = 'annotation-context-menu dc-menu';
    menu.id = 'dc-options';
    menu.dir = getComputedStyle(trigger).direction;
    menu.setAttribute('role', 'listbox');
    menu.setAttribute('aria-label', trigger.getAttribute('aria-label') || '');
    trigger.setAttribute('aria-controls', menu.id);
    trigger.ariaExpanded = 'true';
    const close = () => {
      abort.abort();
      menu.remove();
      trigger.ariaExpanded = 'false';
      trigger.removeAttribute('aria-controls');
      trigger.removeAttribute('aria-activedescendant');
      dismiss = undefined;
    };
    dismiss = close;
    const fieldIndex = Array.from(root.querySelectorAll('.dc-combo')).indexOf(trigger);
    const choose = (i: number) => {
      close();
      if (trigger.value === options[i].value) return;
      trigger.value = options[i].value;
      trigger.dispatchEvent(new Event('change', { bubbles: true }));
      const fields = root.querySelectorAll<HTMLButtonElement>('.dc-combo');
      fields[fieldIndex]?.focus({ preventScroll: true });
    };
    let group = '';
    const rows = options.map((opt, i) => {
      const parent = opt.parentElement;
      if (parent instanceof HTMLOptGroupElement && parent.label !== group) {
        const header = document.createElement('div');
        header.className = 'dc-menu-group';
        header.textContent = group = parent.label;
        menu.append(header);
      }
      const row = document.createElement('div');
      row.className = 'annotation-context-item';
      row.id = menu.id + '-' + i;
      row.setAttribute('role', 'option');
      row.setAttribute('aria-selected', String(opt.value === trigger.value));
      const label = document.createElement('span');
      label.className = 'annotation-context-label';
      label.textContent = opt.label;
      row.title = opt.label;
      row.append(label);
      if (opt.value === trigger.value) row.insertAdjacentHTML('beforeend', getIconSvg('check', 15));
      row.addEventListener('click', () => choose(i));
      menu.append(row);
      return row;
    });
    const rect = trigger.getBoundingClientRect();
    const above = rect.top - 12,
      below = innerHeight - rect.bottom - 12;
    const flip = below < Math.min(300, options.length * 34 + 16) && above > below;
    const width = Math.min(innerWidth - 20, Math.max(rect.width, options.length > 8 ? 236 : 155));
    const left = menu.dir === 'rtl' ? rect.right - width : rect.left;
    Object.assign(menu.style, {
      width: width + 'px',
      left: Math.max(10, Math.min(innerWidth - width - 10, left)) + 'px',
      maxHeight: Math.min(318, flip ? above : below) + 'px',
      [flip ? 'bottom' : 'top']: (flip ? innerHeight - rect.top + 5 : rect.bottom + 5) + 'px',
      transformOrigin: (flip ? 'bottom ' : 'top ') + (menu.dir === 'rtl' ? 'right' : 'left'),
    });
    document.body.append(menu);
    trigger.focus({ preventScroll: true });
    let index = Math.max(
      0,
      options.findIndex((o) => o.value === trigger.value)
    );
    function focus(i: number) {
      rows[index].classList.remove('is-focused');
      index = (i + rows.length) % rows.length;
      const row = rows[index];
      row.classList.add('is-focused');
      trigger.setAttribute('aria-activedescendant', row.id);
      if (row.offsetTop < menu.scrollTop) menu.scrollTop = row.offsetTop - 6;
      else if (row.offsetTop + row.offsetHeight > menu.scrollTop + menu.clientHeight)
        menu.scrollTop = row.offsetTop + row.offsetHeight - menu.clientHeight + 6;
    }
    focus(index);
    let prefix = '',
      last = 0;
    window.addEventListener(
      'keydown',
      (e) => {
        if (e.key === 'Tab') return close();
        if (e.ctrlKey || e.metaKey || e.altKey) return;
        e.stopImmediatePropagation();
        e.preventDefault();
        switch (e.key) {
          case 'Escape':
            return close();
          case 'Enter':
          case ' ':
            return choose(index);
          case 'ArrowDown':
            return focus(index + 1);
          case 'ArrowUp':
            return focus(index - 1);
          case 'Home':
            return focus(0);
          case 'End':
            return focus(rows.length - 1);
        }
        if (e.key.length === 1) {
          prefix = (performance.now() - last < 650 ? prefix : '') + e.key.toLowerCase();
          last = performance.now();
          const i = options.findIndex((o) => o.label.toLowerCase().startsWith(prefix));
          if (i >= 0) focus(i);
        }
      },
      opts
    );
    menu.addEventListener('mousedown', (e) => e.preventDefault(), opts);
    window.addEventListener(
      'pointerdown',
      (e) => {
        if (!menu.contains(e.target as Node) && !trigger.contains(e.target as Node)) close();
      },
      opts
    );
    window.addEventListener(
      'scroll',
      (e) => {
        if (e.target !== menu) close();
      },
      opts
    );
    window.addEventListener('resize', close, opts);
    window.addEventListener('blur', close, opts);
  }

  function mount() {
    dismiss?.();
    root.querySelectorAll('select').forEach((select) => {
      const options = Array.from(select.options);
      const trigger = document.createElement('button');
      trigger.type = 'button';
      trigger.disabled = select.disabled;
      trigger.className = 'dc-combo';
      trigger.setAttribute('role', 'combobox');
      trigger.setAttribute('aria-haspopup', 'listbox');
      trigger.ariaExpanded = 'false';
      trigger.setAttribute(
        'aria-label',
        select.getAttribute('aria-label') || select.closest('label')?.firstChild?.textContent?.trim() || ''
      );
      Object.assign(trigger.dataset, select.dataset);
      trigger.value = select.value;
      trigger.textContent = trigger.title = select.selectedOptions[0]?.label || '';
      trigger.addEventListener('click', () => open(trigger, options));
      trigger.addEventListener('keydown', (e) => {
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
          e.preventDefault();
          open(trigger, options);
        }
      });
      select.replaceWith(trigger);
    });
  }
  return { mount, close: () => dismiss?.() };
}
