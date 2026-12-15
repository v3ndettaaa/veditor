import { deviceMenus } from './device-menu';
import { deviceControls } from '../../input/device-controls';
import { actionGroups } from '../../input/device-actions';
import { describeDevice, selectDevice, type Discovery } from '../../input/device-discovery';
import { deviceId, hidApi } from '../../input/device-hid';
import {
  activeControls,
  controls,
  mapped,
  models,
  profile,
  sourceOf,
  swapPenInputs,
  type Control,
  type DeviceKind,
  type Gesture,
  type Model,
  type Profile,
} from '../../input/device-models';
import { formatShortcutKeyLabel } from '../../input/shortcuts';
import { tr } from '../i18n';
import { escapeHtml as esc } from '../../utils/html';
import { getIconSvg } from '../../utils/icons';
import { getCustomSlotDisplayName, getToolShortLabel } from './toolbar';
import { deviceDrawing } from './device-drawing';
import '../styles/device-settings.css';

function option(id: string, label: string, selected: string) {
  return `<option value="${esc(id)}" ${selected === id ? 'selected' : ''}>${esc(label)}</option>`;
}
function modelName(m: Model) {
  switch (m.id) {
    case 'tablet':
      return tr('Custom tablet', 'صفحهٔ سفارشی');
    case 'stylus':
      return tr('Stylus only', 'فقط قلم');
    case 'mouse':
      return tr('Custom mouse', 'ماوس سفارشی');
    case 'standard':
      return tr('Standard mouse', 'ماوس استاندارد');
    default:
      return m.name;
  }
}
function inputLabel(source: string) {
  if (!source) return tr('No input yet', 'ورودی ثبت نشده');
  const [type, code] = source.split(':');
  if (type === 'key') return formatShortcutKeyLabel(source.slice(4));
  if (type === 'huion') return 'Huion · ' + code;
  if (type === 'hid') return 'HID · ' + source.split(':').slice(-2).join('/');
  if (type === 'wheel') return code === 'up' ? '↑' : '↓';
  const names =
    type === 'pen'
      ? [
          tr('Tip', 'نوک قلم'),
          tr('Middle click', 'کلیک وسط'),
          tr('Barrel / right click', 'دکمهٔ کناری / کلیک راست'),
          '',
          '',
          tr('Eraser', 'پاک‌کن'),
        ]
      : [
          tr('Left click', 'کلیک چپ'),
          tr('Middle click', 'کلیک وسط'),
          tr('Right click', 'کلیک راست'),
          tr('Back', 'عقب'),
          tr('Forward', 'جلو'),
        ];
  return names[Number(code)] || source;
}

// These marks share the line weight and 24px grid of the settings icons.
function gestureMark(key: Gesture) {
  const shapes = {
    tap: '<circle cx="12" cy="12" r="8"/><circle cx="12" cy="12" r="3" fill="currentColor" stroke="none"/>',
    double: '<circle cx="8" cy="12" r="6"/><path d="M15 6a6 6 0 1 1 0 12"/>',
    hold: '<path d="M12 3a9 9 0 1 1-9 9M12 7v5l3 2M4 7l.1-.1M7.5 4l.1-.1"/>',
  };
  return `<svg aria-hidden="true" width="17" height="17" viewBox="0 0 24 24" fill="none"
    stroke="currentColor" stroke-width="1.8" stroke-linecap="round">${shapes[key]}</svg>`;
}

export function mountDeviceSettings(root: HTMLElement) {
  const menus = deviceMenus(root);
  const prefs = deviceControls.prefs;
  let selected = '';
  let message = '';
  let editing = false;
  let learning = false;
  let paired: Discovery[] = [];
  let online = new Set<string>();
  let scanGeneration = 0;
  let calibration: { controls: Control[]; sources: string[]; lastPress?: number } | undefined;
  let disposed = false;
  let confirming = false;
  let flashTimer: number | undefined;
  const group = () => prefs.profiles[prefs.active[prefs.kind]];
  const lookup = (p: Profile) => models.find((m) => m.id === p.model)!;
  const name = (p: Profile) => p.name || tr('Default', 'پیش‌فرض');
  function identity(p: Profile) {
    const h = p.hardware;
    if (!h) return '';
    const connected = h.interfaces.some((id) => online.has(id));
    const code = h.id
      .split(':')
      .slice(0, 2)
      .map((n) => Number(n).toString(16).padStart(4, '0'))
      .join(':');
    return `<div class="dc-hardware" role="status">
      <span class="dc-indicator ${connected ? 'is-online' : ''}"></span>
      <div><strong dir="auto">${esc(h.name)}</strong>
      <div class="dc-id">${connected ? tr('Connected', 'متصل') : tr('Saved device', 'دستگاه ذخیره‌شده')} · <bdi dir="ltr">${esc(code)}</bdi>
      ${h.known ? '' : tr(' · Check layout', ' · چیدمان را بررسی کنید')}</div></div>
      <span class="dc-tally">${prefs.kind === 'tablet' ? tr(p.layout.barrel + ' pen buttons · ' + p.layout.keys + ' pad keys', p.layout.barrel + ' دکمهٔ قلم · ' + p.layout.keys + ' کلید صفحه') : tr(p.layout.keys + ' side buttons', p.layout.keys + ' دکمهٔ کناری')}</span>
      </div>`;
  }
  const items = () => controls(prefs.kind, group().layout);
  const current = () => items().find((c) => c.id === selected)!;

  function padHint() {
    if (deviceControls.padIssue === 'denied') return tr(
      'Linux denied access to the tablet keys. Check device permissions or use Learn with driver shortcuts.',
      'لینوکس اجازهٔ خواندن کلیدهای تبلت را نداد. مجوز دستگاه را بررسی کنید یا میان‌برهای درایور را با «ثبت ورودی» ثبت کنید.'
    );
    if (deviceControls.padIssue === 'missing') return tr(
      'No tablet keypad detected by Linux. If your driver sends shortcuts, use Learn.',
      'کلیدهای تبلت در لینوکس شناسایی نشدند. اگر درایور میان‌بر می‌فرستد، «ثبت ورودی» را بزنید.'
    );
    return tr(
      'Pad unavailable. Check Linux tablet permissions or learn driver shortcuts.',
      'کلیدهای صفحه در دسترس نیستند. دسترسی قلم در لینوکس را بررسی کنید یا میان‌برهای درایور را ثبت کنید.'
    );
  }

  function render() {
    const p = group(),
      l = p.layout,
      model = lookup(p);
    const tablet = prefs.kind === 'tablet';
    const list = items();
    if (!list.some((c) => c.id === selected))
      selected = list.find((c) => c.id === (tablet ? 'pen1' : 'middle'))?.id ?? list[0].id;
    const c = current(),
      binding = p.bindings[selected] ?? {};
    const source = sourceOf(p, c);
    const wheel = source.startsWith('wheel:');
    const assigned = (item: Control) => mapped(p.bindings[item.id]) && sourceOf(p, item);
    const summary = list.filter(assigned).length;
    const groups = actionGroups((item) =>
      item.customSlot ? getCustomSlotDisplayName(item.customSlot) : getToolShortLabel(item.tool)
    );
    const sources = activeControls(prefs)
      .filter((a) => mapped(a.binding) && a.source)
      .map((a) => a.source);
    const duplicate = sources.find((s, i) => sources.indexOf(s) !== i);
    const notice = duplicate
      ? tr(
          'Conflicting input disabled. Learn a different input for ',
          'ورودی تکراری غیرفعال شد. ورودی دیگری ثبت کنید برای '
        ) + inputLabel(duplicate)
      : '';
    const warning =
      (selected === 'left' || selected === 'tip') && mapped(binding)
        ? tr('This assignment replaces drawing on the page.', 'با این تنظیم، نوشتن روی صفحه جایگزین می‌شود.')
        : '';
    const arrow = getIconSvg('chevronDown', 14);
    const resetLabel = tr('Reset this control', 'بازنشانی این دکمه');
    const selectedIcon = tablet ? (selected.startsWith('pad') ? 'gridView' : 'pen') : 'mouse';
    function gesture(key: Gesture, label: string) {
      const value = binding[key] || '';
      const color = /^color:#[0-9a-f]{6}$/i.test(value);
      return `<div class="dc-gesture${value ? ' is-bound' : ''}">
        <label><span>${label}</span><span class="dc-field">
        <span class="dc-mark">${gestureMark(key)}</span>
        <select aria-label="${label}" data-gesture="${key}">${option('', key === 'tap' && !binding.double && !binding.hold ? tr('Device default', 'پیش‌فرض دستگاه') : tr('Unassigned', 'بدون عملکرد'), value)}
        ${groups.map((g) => `<optgroup label="${g.title}">${g.items.map((a) => option(a.id, a.label, color ? 'color' : value)).join('')}</optgroup>`).join('')}</select>${arrow}</span></label>
        ${color ? `<input type="color" aria-label="${tr('Color', 'رنگ')}" data-color="${key}" value="${value.slice(6)}">` : ''}
        </div>`;
    }
    const number = (field: 'keys' | 'barrel', label: string, max: number) =>
      `<label>${label}<span class="dc-field"><select data-layout="${field}">${Array.from({ length: max + 1 }, (_, i) => option(String(i), String(i), String(l[field]))).join('')}</select>${arrow}</span></label>`;
    const flag = tablet ? 'eraser' : 'dpi';
    const savedDevices = prefs.profiles.flatMap((v, i) => {
      const h = v.hardware;
      if (
        !h ||
        h.id === p.hardware?.id ||
        lookup(v).kind !== prefs.kind ||
        prefs.profiles.findIndex((other) => other.hardware?.id === h.id) !== i
      )
        return [];
      return [option('saved:' + i, h.name, '')];
    });
    const activeProfiles = prefs.profiles
      .map((v, i) => ({ v, i }))
      .filter(({ v }) => v.model === p.model && v.hardware?.id === p.hardware?.id);
    const scroller = root.closest('.settings-content');
    const scrollTop = scroller?.scrollTop ?? 0;
    root.innerHTML = `
      <div class="dc-row dc-top">
        <div class="sg-segmented dc-switch">${(['tablet', 'mouse'] as const)
          .map(
            (k) =>
              `<button class="sg-seg-btn ${prefs.kind === k ? 'is-active' : ''}" data-kind="${k}" aria-pressed="${prefs.kind === k}">${getIconSvg(k === 'tablet' ? 'pen' : 'mouse', 15)}
          ${k === 'tablet' ? tr('Pen & pad', 'قلم و صفحه') : tr('Mouse', 'ماوس')}</button>`
          )
          .join('')}</div>
        <div class="dc-field dc-model"><select aria-label="${tr('Model', 'مدل')}" data-model>${savedDevices.length ? `<optgroup label="${tr('Saved devices', 'دستگاه‌های ذخیره‌شده')}">${savedDevices.join('')}</optgroup><optgroup label="${tr('Models', 'مدل‌ها')}">` : ''}${models
          .filter((m) => m.kind === prefs.kind)
          .map((m) => option(m.id, modelName(m), model.id))
          .join('')}${savedDevices.length ? '</optgroup>' : ''}</select>${arrow}</div>
        <button class="sg-inline-btn dc-detect" data-detect ${hidApi() ? '' : 'disabled'}>${getIconSvg('recenter', 16)}${tr('Detect', 'شناسایی')}</button>
      </div>
      ${identity(p)}
      ${paired
        .filter((d) => d.model.kind === prefs.kind && d.hardware.id !== p.hardware?.id)
        .map(
          (d) =>
            `<button class="sg-inline-btn dc-paired" data-paired="${esc(d.hardware.id)}">${getIconSvg('recenter', 14)}${tr('Use detected device', 'استفاده از دستگاه شناسایی‌شده')} · <bdi>${esc(d.hardware.name)}</bdi></button>`
        )
        .join('')}
      <div class="sg-group dc-grid">
        <div class="dc-stage">
          <div class="dc-stage-head">
            <h3 class="sg-heading">${tr('Button map', 'نقشهٔ دکمه‌ها')}</h3>
            <span class="dc-count"><bdi dir="ltr">${summary} / ${list.length}</bdi> ${tr('assigned', 'تنظیم شده')}</span>
          </div>
          ${deviceDrawing(prefs.kind, p, list, selected)}
          <div class="dc-hint">${getIconSvg('cursorPen', 14)}<span class="dc-foot" aria-live="polite">${tr('Select a control on the drawing', 'روی دکمهٔ موردنظر در تصویر بزنید')}</span></div>
          ${
            learning
              ? `<div class="dc-listen"><span class="dc-badge">${getIconSvg('recenter', 21)}</span><strong>${calibration ? tr('Press ', 'فشار دهید · ') + tr(c.en, c.fa) : tr('Press a button here', 'دکمه را اینجا فشار دهید')}</strong>
            ${calibration ? `<bdi dir="ltr">${calibration.sources.length + 1} / ${calibration.controls.length}</bdi>` : ''}
            <span>${esc(message || (source.startsWith('huion:') && deviceControls.padReady === false ? padHint() : calibration ? tr('Start at the tip end of the pen or the top of the pad.', 'از سمت نوک قلم یا بالای صفحه شروع کنید.') : tr('Or press the shortcut sent by your driver.', 'یا میانبر تنظیم‌شده در درایور را فشار دهید.')))}</span>
            <button class="sg-inline-btn" data-dc-cancel>${tr('Cancel', 'لغو')} · Esc</button></div>`
              : ''
          }
        </div>
        <div class="dc-inspector">
          <div class="dc-row dc-selected">
            <span class="dc-badge">${getIconSvg(selectedIcon, 18)}</span>
            <div class="dc-field"><select data-picker aria-label="${tr('Selected control', 'دکمهٔ انتخابی')}">${list.map((v) => option(v.id, tr(v.en, v.fa) + (assigned(v) ? ' ✓' : ''), selected)).join('')}</select>${arrow}</div>
            <button class="dc-reset" data-reset title="${resetLabel}" aria-label="${resetLabel}">${getIconSvg('rotate', 15)}</button>
          </div>
          <div class="dc-row dc-source"><bdi>${esc(inputLabel(source))}</bdi><button class="sg-inline-btn" data-learn>${getIconSvg('zap', 13)}${tr('Learn', 'ثبت ورودی')}</button></div>
          ${tablet && l.barrel === 2 && selected.startsWith('pen') ? `<button class="sg-inline-btn" data-swap-pen>${tr('Swap upper and lower inputs', 'جابه‌جایی ورودی دکمه‌های بالا و پایین')}</button>` : ''}
          ${tablet && selected.startsWith('pad') ? `<button class="sg-inline-btn" data-calibrate="pad">${tr('Learn pad keys in order', 'ثبت کلیدهای تبلت به‌ترتیب')}</button>` : ''}
          ${gesture('tap', wheel ? tr('Each step', 'هر گام') : tr('Single press', 'یک فشار'))}
          ${wheel ? '' : gesture('double', tr('Double press', 'دو فشار')) + gesture('hold', mapped(p.bindings[selected]) && !p.bindings[selected]?.tap && !p.bindings[selected]?.double ? tr('Hold · immediate', 'نگه داشتن · فوری') : tr('Hold · 380 ms', 'نگه داشتن · ۳۸۰ میلی‌ثانیه'))}
        </div>
      </div>
      <div class="sg-group dc-profiles">
        <div class="sg-row dc-row">
          <h3 class="sg-row-title">${getIconSvg('layers', 16)}${tr('Profile', 'پروفایل')}</h3>
          <div class="dc-field"><select data-profile aria-label="${tr('Profile', 'پروفایل')}">${activeProfiles.map(({ v, i }) => option(String(i), name(v), String(prefs.active[prefs.kind]))).join('')}</select>${arrow}</div>
        <button class="sg-inline-btn" data-add>${getIconSvg('copy', 14)} ${tr('Duplicate', 'کپی')}</button>
        <button class="sg-inline-btn" data-edit aria-expanded="${editing}">${getIconSvg('sliders', 14)}${tr('Layout', 'چیدمان')}</button>
      </div>
      ${
        editing
          ? `<div class="sg-row dc-layout">
        <div class="dc-row"><input data-name aria-label="${tr('Profile name', 'نام پروفایل')}" maxlength="42" value="${esc(p.name)}" placeholder="${tr('Profile name', 'نام پروفایل')}">
          ${activeProfiles.length > 1 ? `<button class="sg-inline-btn" data-delete>${confirming ? tr('Confirm deletion', 'تأیید حذف') : tr('Delete profile', 'حذف پروفایل')}</button>` : ''}</div>
        <div class="dc-row">
        ${tablet ? number('barrel', tr('Pen buttons', 'دکمه‌های قلم'), 4) : ''}
        ${number('keys', tablet ? tr('Pad keys', 'کلیدهای صفحه') : tr('Side buttons', 'دکمه‌های کناری'), 24)}
        <label>${tr('Position', 'جایگاه')}<span class="dc-field"><select data-layout="edge">${option('left', tr('Left', 'چپ'), l.edge) + option('right', tr('Right', 'راست'), l.edge) + (tablet ? option('top', tr('Top', 'بالا'), l.edge) : '')}</select>${arrow}</span></label>
        <label><input type="checkbox" data-layout="${flag}" ${l[flag] ? 'checked' : ''}>${tablet ? tr('Eraser end', 'ته پاک‌کن‌دار') : 'DPI'}</label>
        </div>
        ${
          tablet
            ? `<div class="dc-row">
          ${l.barrel ? `<button class="sg-inline-btn" data-calibrate="pen">${getIconSvg('pen', 14)}${tr('Learn pen buttons', 'ثبت دکمه‌های قلم')}</button>` : ''}
          ${l.keys ? `<button class="sg-inline-btn" data-calibrate="pad">${getIconSvg('gridView', 14)}${tr('Learn pad keys', 'ثبت کلیدهای صفحه')}</button>` : ''}
        </div>`
            : ''
        }
        <button class="sg-inline-btn" data-original>${getIconSvg('rotate', 13)}${tr('Restore model layout', 'بازگردانی چیدمان مدل')}</button>
      </div>`
          : ''
      }
      </div>
      <div class="sg-note dc-status" role="status"><span class="sg-note-icon">${getIconSvg(warning || notice ? 'alertTriangle' : 'info', 14)}</span><span class="sg-note-text">${esc(
        message ||
          notice ||
          warning ||
          (source.startsWith('huion:') && deviceControls.padReady === false
            ? padHint()
            : !hidApi()
              ? tr(
                  'WebHID unavailable. Select a model and use Learn.',
                  'WebHID در دسترس نیست. مدل را انتخاب و ورودی را ثبت کنید.'
                )
              : !source
                ? tr(
                    'Set a unique shortcut in the driver, then choose Learn.',
                    'در درایور یک میانبر یکتا تنظیم کنید، سپس «ثبت ورودی» را بزنید.'
                  )
                : tr(
                    'Saved locally. Hold a tool to use it until release.',
                    'ذخیرهٔ محلی خودکار است. ابزارِ نگه‌داشتنی با رها کردن دکمه برمی‌گردد.'
                  ))
      )}</span></div>
      <details><summary>${getIconSvg('chevronDown', 14)}${tr('How input matching works', 'نحوهٔ تشخیص ورودی')}</summary>
        <p>${tr('Detect uses WebHID with permission. Some drivers hide the model or buttons. Check the diagram and adjust Layout for your hardware. Learn accepts exposed HID buttons, mouse or pen events and keyboard shortcuts.', 'شناسایی با اجازهٔ شما از WebHID استفاده می‌کند. اگر درایور مدل یا دکمه‌ها را پنهان کرد، چیدمان را دستی تنظیم کنید. ورودی قلم، ماوس، کلیدهای قابل دسترس HID و میانبرها قابل ثبت هستند.')}</p>
        <p>${tr('One tablet and one mouse profile are active. Identical events from other devices or your keyboard also trigger the mapping in documents. Mapping a tip or left click replaces drawing.', 'یک پروفایل قلم و یک پروفایل ماوس فعال است. ورودی یکسان از کیبورد یا دستگاه دیگر هم همین فرمان را در سند اجرا می‌کند. تغییر نوک قلم یا کلیک چپ جای نوشتن را می‌گیرد.')}</p>
      </details>`;
    if (learning)
      root
        .querySelectorAll<HTMLInputElement | HTMLSelectElement>('input, select')
        .forEach((el) => (el.disabled = true));
    menus.mount();
    if (scroller) scroller.scrollTop = scrollTop;
    if (learning) root.querySelector('[data-dc-cancel]')?.scrollIntoView({ block: 'nearest' });
  }

  function save() {
    learning = confirming = false;
    monitor.learning = false;
    monitor.devices = group().hardware?.interfaces;
    calibration = undefined;
    if (!deviceControls.save())
      message = tr('Could not save on this device.', 'ذخیره روی این دستگاه ممکن نشد.');
    render();
  }
  function chooseModel(model: Model) {
    prefs.kind = model.kind;
    const index = prefs.profiles.findIndex((p) => p.model === model.id && !p.hardware);
    if (group().model !== model.id)
      prefs.active[model.kind] = index < 0 ? prefs.profiles.push(profile(model)) - 1 : index;
    selected = '';
    editing = false;
    save();
  }
  function conflict(source: string) {
    if (!source) return false;
    const other = activeControls(prefs).find(
      (a) => a.source === source && mapped(a.binding) && (a.p !== group() || a.c.id !== selected)
    );
    if (!other) return false;
    message =
      tr('Already assigned to ', 'قبلاً تنظیم شده برای ') +
      tr(other.c.en, other.c.fa) +
      ' · ' +
      modelName(lookup(other.p));
    return true;
  }
  const monitor = {
    learning: false,
    devices: group().hardware?.interfaces,
    padStatus(ready: boolean) {
      if (disposed) return;
      const onPadControl = sourceOf(group(), current()).startsWith('huion:');
      if (learning && onPadControl) {
        const hint = root.querySelector('.dc-listen > span:last-of-type');
        if (hint) hint.textContent = ready ? tr('Press a pad key', 'کلید صفحه را فشار دهید') : padHint();
      } else if (
        (onPadControl || root.querySelector('.dc-status .sg-note-text')?.textContent === padHint()) &&
        !root.querySelector('[aria-expanded="true"]') &&
        !root.contains(document.activeElement)
      ) {
        render();
      }
    },
    cancel() {
      monitor.learning = learning = false;
      calibration = undefined;
      message = '';
      render();
    },
    receive(source: string) {
      if (disposed) return;
      if (learning) {
        message = '';
        if (source.startsWith('huion:') && !selected.startsWith('pad')) {
          message = tr(
            'Select a pad key first to assign a tablet button.',
            'ابتدا یک کلید صفحه انتخاب کنید تا دکمهٔ تبلت را ثبت کنید.'
          );
          render();
          return;
        }
        if (calibration && selected.startsWith('pad') && source.startsWith('pen:')) return;
        if (calibration) {
          const { controls: sequence, sources } = calibration;
          // A driver can emit both HID and a synthetic shortcut for one press.
          const previous = sources[sources.length - 1];
          const now = performance.now();
          if (
            previous &&
            (previous === source || previous.split(':')[0] !== source.split(':')[0]) &&
            now - (calibration.lastPress ?? 0) < 150
          )
            return;
          if (
            sources.includes(source) ||
            source === 'pen:0' ||
            source === 'mouse:0' ||
            source.startsWith('wheel:')
          ) {
            message = tr(
              'Use a different button or set a unique driver shortcut.',
              'کلید دیگری بزنید یا میانبر یکتایی در درایور تعیین کنید.'
            );
            render();
            return;
          }
          const clash = activeControls(prefs).some(
            (a) =>
              a.source === source &&
              mapped(a.binding) &&
              (a.p !== group() || !sequence.some((v) => v.id === a.c.id))
          );
          if (clash) {
            message = tr('Already assigned outside this group.', 'قبلاً به دکمهٔ دیگری اختصاص یافته است.');
            render();
            return;
          }
          calibration.lastPress = now;
          sources.push(source);
          if (sources.length < sequence.length) {
            selected = sequence[sources.length].id;
            render();
            return;
          }
          sequence.forEach((v, i) => {
            (group().bindings[v.id] ??= {}).source = sources[i];
          });
          message = tr(
            'Buttons learned. Press them to check the map.',
            'دکمه‌ها ثبت شدند. برای بررسی نقشه آن‌ها را فشار دهید.'
          );
        } else if (!conflict(source)) {
          const b = (group().bindings[selected] ??= {});
          b.source = source;
          if (source.startsWith('wheel:')) {
            delete b.hold;
            delete b.double;
          }
        }
        save();
      }
      const matches = items().filter((c) => sourceOf(group(), c) === source);
      const hit = matches.find((c) => mapped(group().bindings[c.id])) ?? matches[0];
      if (!hit) return;
      const foot = root.querySelector('.dc-foot');
      if (foot) foot.textContent = tr('Input received · ', 'ورودی دریافت شد · ') + tr(hit.en, hit.fa);
      root.querySelector('.dc-hit')?.classList.remove('dc-hit');
      const key = root.querySelector(`[data-control="${hit.id}"]`);
      key?.classList.add('dc-hit');
      clearTimeout(flashTimer);
      flashTimer = window.setTimeout(() => {
        key?.classList.remove('dc-hit');
        if (foot) foot.textContent = tr('Select a control on the drawing', 'روی دکمهٔ موردنظر در تصویر بزنید');
      }, 700);
    },
  };
  function useDevice(discovery: Discovery) {
    selectDevice(prefs, discovery);
    selected = '';
    editing = !discovery.hardware.known;
    message = editing
      ? tr(
          'Verify the number of buttons below, then learn them in order.',
          'تعداد دکمه‌ها را در چیدمان بررسی کنید و به‌ترتیب ثبت کنید.'
        )
      : tr(
          'Use Layout to learn buttons in physical order.',
          'برای ثبت دکمه‌ها به‌ترتیب فیزیکی، چیدمان را باز کنید.'
        );
    save();
    root.closest('.settings-content')?.scrollTo({ top: 0 });
  }
  async function detect() {
    ++scanGeneration;
    try {
      const devices = await hidApi()?.requestDevice({ filters: [] });
      if (disposed) return;
      ++scanGeneration;
      if (!devices?.length) {
        message = tr(
          'No device selected. You can also choose a model manually.',
          'دستگاهی انتخاب نشد. امکان انتخاب دستی مدل هم وجود دارد.'
        );
        render();
        return;
      }
      const discovery = describeDevice(devices, prefs.kind);
      for (const id of discovery.hardware.interfaces) online.add(id);
      paired = paired.filter(
        (d) => !d.hardware.interfaces.some((id) => discovery.hardware.interfaces.includes(id))
      );
      paired.push(discovery);
      useDevice(discovery);
    } catch {
      if (!disposed) {
        message = tr(
          'Access unavailable. Choose a model manually.',
          'دسترسی ممکن نیست. مدل را دستی انتخاب کنید.'
        );
        render();
      }
    }
  }
  const signal = new AbortController();
  const opts = { signal: signal.signal };
  root.addEventListener(
    'click',
    (e) => {
      const el = (e.target as Element).closest<HTMLElement>('button,[data-control]');
      if (!el || el.classList.contains('dc-combo')) return;
      const d = el.dataset;
      message = '';
      if (!('delete' in d)) confirming = false;
      if ('dcCancel' in d) return monitor.cancel();
      if (learning) return;
      if ('paired' in d) {
        const device = paired.find((v) => v.hardware.id === d.paired);
        if (device) useDevice(device);
        return;
      }
      if ('swapPen' in d) {
        swapPenInputs(group());
        return save();
      }
      if (d.calibrate) {
        const sequence = items().filter((c) => c.id.startsWith(d.calibrate!));
        if (!sequence.length) return;
        calibration = { controls: sequence, sources: [] };
        selected = sequence[0].id;
        monitor.learning = learning = true;
        render();
        return;
      }
      if ('detect' in d) return void detect();
      if ('learn' in d) {
        monitor.learning = learning = true;
        render();
        return;
      }
      if (d.control) {
        selected = d.control;
        render();
        root.querySelector('.dc-inspector')?.scrollIntoView({ block: 'nearest' });
        return;
      }
      if (d.kind) {
        prefs.kind = d.kind as DeviceKind;
        selected = '';
        editing = false;
      }
      if ('edit' in d) editing = !editing;
      if ('reset' in d) delete group().bindings[selected];
      if ('original' in d)
        group().layout = { ...(group().hardware?.layout ?? profile(lookup(group())).layout) };
      if ('add' in d) {
        const copy = structuredClone(group());
        copy.name =
          tr('Profile ', 'پروفایل ') +
          (prefs.profiles.filter((p) => p.model === copy.model && p.hardware?.id === copy.hardware?.id).length +
            1);
        prefs.active[prefs.kind] = prefs.profiles.push(copy) - 1;
        editing = true;
      }
      if ('delete' in d) {
        if (!confirming) {
          confirming = true;
          render();
          return;
        }
        const old = group();
        const other = prefs.kind === 'mouse' ? 'tablet' : 'mouse';
        const keep = prefs.profiles[prefs.active[other]];
        prefs.profiles.splice(prefs.active[prefs.kind], 1);
        prefs.active[other] = prefs.profiles.indexOf(keep);
        prefs.active[prefs.kind] = prefs.profiles.findIndex(
          (p) => p.model === old.model && p.hardware?.id === old.hardware?.id
        );
      }
      save();
      if (editing) {
        root.querySelector('.dc-layout')?.scrollIntoView({ block: 'nearest' });
        if ('add' in d) root.querySelector<HTMLInputElement>('[data-name]')?.select();
      }
    },
    opts
  );
  root.addEventListener(
    'keydown',
    (e) => {
      const key = (e.target as Element).getAttribute('data-control');
      if (!key || !['Enter', ' '].includes(e.key)) return;
      e.preventDefault();
      selected = key;
      render();
      root.querySelector<HTMLElement>('[data-picker]')?.focus();
    },
    opts
  );
  root.addEventListener(
    'change',
    (e) => {
      const el = e.target as HTMLInputElement;
      const { value, dataset: d } = el;
      const p = group();
      message = '';
      if ('model' in d && value.startsWith('saved:')) {
        prefs.active[prefs.kind] = Number(value.slice(6));
        selected = '';
        editing = false;
        return save();
      }
      if ('model' in d) return chooseModel(models.find((m) => m.id === value)!);
      if ('picker' in d) {
        selected = value;
        render();
        root.querySelector<HTMLElement>('[data-picker]')?.focus();
        return;
      }
      if ('profile' in d) {
        confirming = false;
        prefs.active[prefs.kind] = Number(value);
      }
      if ('name' in d) p.name = value.trim();
      if (d.layout === 'edge') p.layout.edge = value as Profile['layout']['edge'];
      if (d.layout === 'keys' || d.layout === 'barrel') p.layout[d.layout] = Number(value);
      if (d.layout === 'dpi' || d.layout === 'eraser') p.layout[d.layout] = el.checked;
      if (d.color || d.gesture) {
        const source = sourceOf(p, current());
        if (value && conflict(source)) {
          render();
          return;
        }
        const b = (p.bindings[selected] ??= {});
        const key = (d.color || d.gesture) as Gesture;
        b[key] = d.color ? 'color:' + value : value === 'color' ? 'color:#6366f1' : value;
      }
      save();
      if (d.gesture)
        root.querySelector<HTMLElement>(`[data-gesture="${d.gesture}"]`)?.focus({ preventScroll: true });
    },
    opts
  );
  deviceControls.watch(monitor);
  render();
  // Reconcile only while settings are open. A reconnect must never
  // overwrite the user's manual layout or switch a live profile.
  const api = hidApi();
  async function refreshDevices() {
    if (!api) return;
    const generation = ++scanGeneration;
    const devices = await api.getDevices().catch(() => null);
    if (!devices || disposed || generation !== scanGeneration) return;
    online = new Set(devices.map(deviceId));
    const seen = new Set<string>();
    paired = [];
    for (const device of devices) {
      const id = deviceId(device);
      if (seen.has(id)) continue;
      const saved = prefs.profiles.find((p) => p.hardware?.interfaces.includes(id))?.hardware;
      const related = devices.filter((d) =>
        saved ? saved.interfaces.includes(deviceId(d)) : deviceId(d) === id
      );
      for (const d of related) seen.add(deviceId(d));
      const detected = describeDevice(related, prefs.kind);
      if (saved) detected.hardware.id = saved.id;
      paired.push(detected);
    }
    if (!learning && !root.contains(document.activeElement)) render();
    else {
      const banner = root.querySelector('.dc-hardware');
      if (banner) banner.outerHTML = identity(group());
    }
  }
  api?.addEventListener('connect', refreshDevices, opts);
  api?.addEventListener('disconnect', refreshDevices, opts);
  void refreshDevices();

  return () => {
    disposed = true;
    menus.close();
    clearTimeout(flashTimer);
    signal.abort();
    deviceControls.watch();
  };
}
