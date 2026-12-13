import { deviceControls } from '../../input/device-controls';
import { actionGroups } from '../../input/device-actions';
import { deviceId, hidApi } from '../../input/device-hid';
import {
  activeControls,
  controls,
  mapped,
  matchModel,
  models,
  profile,
  sourceOf,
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

export function mountDeviceSettings(root: HTMLElement) {
  const prefs = deviceControls.prefs;
  let selected = '';
  let message = '';
  let editing = false;
  let learning = false;
  let paired: Model | undefined;
  let detected = '';
  let disposed = false;
  let confirming = false;
  let flashTimer: number | undefined;
  const group = () => prefs.profiles[prefs.active[prefs.kind]];
  const lookup = (p: Profile) => models.find((m) => m.id === p.model)!;
  const name = (p: Profile) => p.name || tr('Default', 'پیش‌فرض');
  const items = () => controls(prefs.kind, group().layout);
  const current = () => items().find((c) => c.id === selected)!;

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
    const summary = list.filter((item) => mapped(p.bindings[item.id]) && sourceOf(p, item)).length;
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
    function gesture(key: Gesture, label: string) {
      const value = binding[key] || '';
      const color = /^color:#[0-9a-f]{6}$/i.test(value);
      return `<label>${label}<span class="dc-row">
        <select data-gesture="${key}">${option('', key === 'tap' && !binding.double && !binding.hold ? tr('Device default', 'پیش‌فرض دستگاه') : tr('Unassigned', 'بدون عملکرد'), value)}
        ${groups.map((g) => `<optgroup label="${g.title}">${g.items.map((a) => option(a.id, a.label, color ? 'color' : value)).join('')}</optgroup>`).join('')}</select>
        ${color ? `<input type="color" aria-label="${tr('Color', 'رنگ')}" data-color="${key}" value="${value.slice(6)}">` : ''}
        </span></label>`;
    }
    const number = (field: 'keys' | 'barrel', label: string, max: number) =>
      `<label>${label}<select data-layout="${field}">${Array.from({ length: max + 1 }, (_, i) => option(String(i), String(i), String(l[field]))).join('')}</select></label>`;
    const flag = tablet ? 'eraser' : 'dpi';
    const activeProfiles = prefs.profiles.map((v, i) => ({ v, i })).filter(({ v }) => v.model === p.model);
    const scroller = root.closest('.settings-content');
    const scrollTop = scroller?.scrollTop ?? 0;
    root.innerHTML = `
      <div class="dc-row dc-top">
        <div class="dc-switch">${(['tablet', 'mouse'] as const)
          .map(
            (k) =>
              `<button data-kind="${k}" aria-pressed="${prefs.kind === k}">${getIconSvg(k === 'tablet' ? 'pen' : 'mouse', 15)}
          ${k === 'tablet' ? tr('Pen & pad', 'قلم و صفحه') : tr('Mouse', 'ماوس')}</button>`
          )
          .join('')}</div>
        <select class="dc-model" aria-label="${tr('Model', 'مدل')}" data-model>${models
          .filter((m) => m.kind === prefs.kind)
          .map((m) => option(m.id, modelName(m), model.id))
          .join('')}</select>
        <button data-detect ${hidApi() ? '' : 'disabled'}>${tr('Detect', 'شناسایی')}</button>
      </div>
      ${detected ? `<p class="dc-info" dir="auto">${esc(detected)}</p>` : ''}
      ${paired && paired.id !== model.id ? `<button data-paired>${tr('Use detected model', 'استفاده از مدل شناسایی‌شده')} · ${esc(modelName(paired))}</button>` : ''}
      <div class="dc-grid">
        <div class="dc-stage">
          <div class="dc-stage-head"><strong>${esc(modelName(model))}</strong><span>${summary} / ${list.length} ${tr('mapped', 'تنظیم شده')}</span></div>
          ${deviceDrawing(prefs.kind, p, list, selected)}
          <div class="dc-foot">${tr('Select a control on the drawing', 'روی دکمهٔ موردنظر در تصویر بزنید')}</div>
          ${
            learning
              ? `<div class="dc-listen"><strong>${tr('Press a button here', 'دکمه را اینجا فشار دهید')}</strong>
            <span>${tr('Or press the shortcut sent by your driver.', 'یا میانبر تنظیم‌شده در درایور را فشار دهید.')}</span>
            <button data-dc-cancel>${tr('Cancel', 'لغو')} · Esc</button></div>`
              : ''
          }
        </div>
        <div class="dc-inspector">
          <select data-picker aria-label="${tr('Selected control', 'دکمهٔ انتخابی')}">${list.map((v) => option(v.id, tr(v.en, v.fa) + (mapped(p.bindings[v.id]) ? ' •' : ''), selected)).join('')}</select>
          <div class="dc-row dc-source"><bdi>${esc(inputLabel(source))}</bdi><button data-learn>${tr('Learn', 'ثبت ورودی')}</button></div>
          ${gesture('tap', wheel ? tr('Each step', 'هر گام') : tr('Single press', 'یک فشار'))}
          ${wheel ? '' : gesture('double', tr('Double press', 'دو فشار')) + gesture('hold', tr('Hold · 380 ms', 'نگه داشتن · ۳۸۰ میلی‌ثانیه'))}
          <button class="dc-reset" data-reset>${tr('Reset this control', 'بازنشانی این دکمه')}</button>
        </div>
      </div>
      <div class="dc-row dc-profiles">
        <span>${tr('Profile', 'پروفایل')}</span>
        <select data-profile aria-label="${tr('Profile', 'پروفایل')}">${activeProfiles.map(({ v, i }) => option(String(i), name(v), String(prefs.active[prefs.kind]))).join('')}</select>
        <button data-add>+ ${tr('Duplicate', 'کپی')}</button>
        <button data-edit aria-expanded="${editing}">${getIconSvg('sliders', 14)}${tr('Layout', 'چیدمان')}</button>
      </div>
      ${
        editing
          ? `<div class="dc-layout">
        <div class="dc-row"><input data-name aria-label="${tr('Profile name', 'نام پروفایل')}" maxlength="42" value="${esc(p.name)}" placeholder="${tr('Profile name', 'نام پروفایل')}">
          ${activeProfiles.length > 1 ? `<button data-delete>${confirming ? tr('Confirm deletion', 'تأیید حذف') : tr('Delete profile', 'حذف پروفایل')}</button>` : ''}</div>
        <div class="dc-row">
        ${tablet ? number('barrel', tr('Pen buttons', 'دکمه‌های قلم'), 4) : ''}
        ${number('keys', tablet ? tr('Pad keys', 'کلیدهای صفحه') : tr('Side buttons', 'دکمه‌های کناری'), 24)}
        <label>${tr('Position', 'جایگاه')}<select data-layout="edge">${option('left', tr('Left', 'چپ'), l.edge) + option('right', tr('Right', 'راست'), l.edge) + (tablet ? option('top', tr('Top', 'بالا'), l.edge) : '')}</select></label>
        <label><input type="checkbox" data-layout="${flag}" ${l[flag] ? 'checked' : ''}>${tablet ? tr('Eraser end', 'ته پاک‌کن‌دار') : 'DPI'}</label>
        </div>
        <button data-original>${tr('Restore model layout', 'بازگردانی چیدمان مدل')}</button>
      </div>`
          : ''
      }
      <p class="dc-info" role="status">${esc(
        message ||
          notice ||
          warning ||
          (!hidApi()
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
      )}</p>
      <details><summary>${tr('How input matching works', 'نحوهٔ تشخیص ورودی')}</summary>
        <p>${tr('Detect uses WebHID with permission. Some drivers hide the model or buttons. Check the diagram and adjust Layout for your hardware. Learn accepts exposed HID buttons, mouse or pen events and keyboard shortcuts.', 'شناسایی با اجازهٔ شما از WebHID استفاده می‌کند. اگر درایور مدل یا دکمه‌ها را پنهان کرد، چیدمان را دستی تنظیم کنید. ورودی قلم، ماوس، کلیدهای قابل دسترس HID و میانبرها قابل ثبت هستند.')}</p>
        <p>${tr('One tablet and one mouse profile are active. Identical events from other devices or your keyboard also trigger the mapping in documents. Mapping a tip or left click replaces drawing.', 'یک پروفایل قلم و یک پروفایل ماوس فعال است. ورودی یکسان از کیبورد یا دستگاه دیگر هم همین فرمان را در سند اجرا می‌کند. تغییر نوک قلم یا کلیک چپ جای نوشتن را می‌گیرد.')}</p>
      </details>`;
    if (scroller) scroller.scrollTop = scrollTop;
    if (learning) root.querySelector('[data-dc-cancel]')?.scrollIntoView({ block: 'nearest' });
  }

  function save() {
    learning = confirming = false;
    monitor.learning = false;
    if (!deviceControls.save())
      message = tr('Could not save on this device.', 'ذخیره روی این دستگاه ممکن نشد.');
    render();
  }
  function chooseModel(model: Model) {
    prefs.kind = model.kind;
    const index = prefs.profiles.findIndex((p) => p.model === model.id);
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
    device: undefined as string | undefined,
    cancel() {
      monitor.learning = learning = false;
      render();
    },
    receive(source: string) {
      if (disposed) return;
      if (learning) {
        message = '';
        if (!conflict(source)) {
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
  async function detect() {
    try {
      const devices = await hidApi()?.requestDevice({ filters: [] });
      if (disposed) return;
      if (!devices?.length) {
        message = tr(
          'No device selected. You can also choose a model manually.',
          'دستگاهی انتخاب نشد. امکان انتخاب دستی مدل هم وجود دارد.'
        );
        render();
        return;
      }
      const d = devices[0];
      const model = matchModel(d);
      paired = model;
      detected =
        (d.productName || 'HID') +
        ' · ' +
        [d.vendorId, d.productId].map((v) => v.toString(16).padStart(4, '0')).join(':') +
        (model ? ' · ' + modelName(model) : tr(' · Select the model manually', ' · مدل را دستی انتخاب کنید'));
      monitor.device = deviceId(d);
      if (model) chooseModel(model);
      else {
        deviceControls.watch(monitor);
        render();
      }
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
      if (!el) return;
      const d = el.dataset;
      message = '';
      if ('dcCancel' in d) return monitor.cancel();
      if (learning) return;
      if ('paired' in d && paired) return chooseModel(paired);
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
      if ('original' in d) group().layout = profile(lookup(group())).layout;
      if ('add' in d) {
        const copy = structuredClone(group());
        copy.name =
          tr('Profile ', 'پروفایل ') + (prefs.profiles.filter((p) => p.model === copy.model).length + 1);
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
        prefs.active[prefs.kind] = prefs.profiles.findIndex((p) => p.model === old.model);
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
      if ('model' in d) return chooseModel(models.find((m) => m.id === value)!);
      if ('picker' in d) {
        selected = value;
        render();
        root.querySelector<HTMLElement>('[data-picker]')?.focus();
        return;
      }
      if ('profile' in d) prefs.active[prefs.kind] = Number(value);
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
  // Previously granted devices can be recognised without another prompt.
  // Never silently replace an active profile on connection.
  void hidApi()
    ?.getDevices()
    .then((devices) => {
      if (disposed || detected || learning || root.contains(document.activeElement)) return;
      const known = devices.find((d) => matchModel(d)?.kind === prefs.kind);
      if (known) {
        paired = matchModel(known);
        detected = tr('Detected · ', 'شناسایی شد · ') + modelName(paired!);
        render();
      }
    })
    .catch(() => {});

  return () => {
    disposed = true;
    clearTimeout(flashTimer);
    signal.abort();
    deviceControls.watch();
  };
}
