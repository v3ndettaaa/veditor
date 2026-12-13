import { tr } from '../i18n';
import { mapped, type Control, type DeviceKind, type Profile } from '../../input/device-models';

export function deviceDrawing(kind: DeviceKind, profile: Profile, list: Control[], selected: string) {
  const { edge, keys, barrel, eraser, dpi } = profile.layout;
  function key(id: string, shape: string, x: number, y: number, label = '') {
    const control = list.find((c) => c.id === id)!;
    return `<g data-control="${id}" class="dc-key" role="button" tabindex="0" aria-pressed="${id === selected}"
      aria-label="${tr(control.en, control.fa)}">
      <title>${tr(control.en, control.fa)}</title>${shape}
      <text x="${x}" y="${y + 4}" text-anchor="middle">${label}</text>
      ${mapped(profile.bindings[id]) ? `<circle cx="${x + 8}" cy="${y - 5}" r="2.4" fill="#6df7cd"/>` : ''}
    </g>`;
  }
  function button(id: string, x: number, y: number, w: number, h: number, label = '') {
    return key(
      id,
      `<rect x="${x - w / 2}" y="${y - h / 2}" width="${w}" height="${h}" rx="${Math.min(7, h / 3)}"/>`,
      x,
      y,
      label
    );
  }
  const parts: string[] = [];
  if (kind === 'tablet') {
    const penOnly = profile.model === 'stylus' && keys === 0;
    if (!penOnly) {
      const top = edge === 'top' && keys > 0;
      const columns = Math.max(1, Math.ceil(keys / (top ? 12 : 8)));
      const inset = keys && !top ? columns * 31 + 16 : 19;
      const x = edge === 'left' ? inset : 19;
      const y = top ? 14 + columns * 27 : 17;
      const w = 341 - inset,
        h = 204 - y;
      parts.push(`<g transform="translate(20 17)">
      <rect width="360" height="225" rx="21" fill="#080b13" stroke="#555c70"/>
      <rect width="360" height="220" rx="20" fill="url(#dc-body)" stroke="#74798a"/>
      <rect x="${x}" y="${y}" width="${w}" height="${h}" rx="9" fill="#171924" stroke="#10111c"/>
      <rect x="${x}" y="${y}" width="${w}" height="${h}" rx="9" fill="url(#dc-dots)"/>
      <path d="M${x + 13} ${y + 24}v-11h11 M${x + w - 24} ${y + 13}h11v11 M${x + 13} ${y + h - 24}v11h11 M${x + w - 24} ${y + h - 13}h11v-11" stroke="#9296ac" fill="none"/>
      <path d="M${x + w / 2 - 7} ${y + h / 2}h14m-7 -7v14" stroke="#6c6f80"/>
      <rect x="171" y="209" width="18" height="3" rx="1.5" fill="#95f3e6"/>`);
      for (let i = 0; i < keys; i++) {
        const count = Math.ceil(keys / columns);
        const col = Math.floor(i / count);
        const pos = (i % count) - (count - 1) / 2;
        const gap = pos === 0 || count % 2 || columns > 1 ? 0 : Math.sign(pos) * 5;
        parts.push(
          top
            ? button(
                'pad' + (i + 1),
                180 + pos * Math.min(46, 315 / count) + gap,
                21 + col * 27,
                Math.min(41, 315 / count - 3),
                21,
                String(i + 1)
              )
            : button(
                'pad' + (i + 1),
                edge === 'left' ? 24 + 31 * col : 336 - 31 * col,
                110 + pos * Math.min(38, 186 / count) + gap,
                27,
                Math.min(29, 186 / count - 3),
                String(i + 1)
              )
        );
      }
      parts.push('</g>');
    }
    const placement = penOnly ? 'rotate(-32 200 155) translate(31 155)' : 'translate(32 277)';
    parts.push(`<g transform="${placement}"><path d="M15 0L56 -14H320Q339 -14 339 0T320 14H56Z" fill="url(#dc-metal)" stroke="#080b13"/>
      <path d="M54 -13v26m4 -26v26" stroke="#11131c"/>
      <path d="M222 -12v24" stroke="#8186a4" stroke-width="3"/>`);
    parts.push(key('tip', '<path d="M0 0L30 -8V8Z" stroke-linejoin="round"/>', 15, 0));
    for (let i = 0; i < barrel; i++) parts.push(button('pen' + (i + 1), 87 + 36 * i, 0, 33, 18, String(i + 1)));
    if (eraser) parts.push(button('tail', 330, 0, 22, 24));
    parts.push('</g>');
  } else {
    parts.push(`<rect x="121" y="13" width="159" height="277" rx="78" fill="url(#dc-body)" stroke="#737990"/>
      <path d="M130 148Q200 177 271 148" stroke="#555b70" fill="none"/>
      <path d="M190 233l10 9 10-9" fill="none" stroke="#8189a3" stroke-width="3"/>`);
    parts.push(key('left', '<path d="M185 22Q130 28 130 94V135L185 128Z"/>', 158, 84, 'L'));
    parts.push(key('right', '<path d="M215 22Q270 28 270 94V135L215 128Z"/>', 242, 84, 'R'));
    parts.push(
      button('middle', 200, 80, 23, 43, '≡'),
      button('up', 200, 43, 23, 23, '↑'),
      button('down', 200, 117, 23, 23, '↓')
    );
    if (dpi) parts.push(button('dpi', 200, 178, 42, 23, 'DPI'));
    const columns = Math.max(1, Math.ceil(keys / 6)),
      rows = Math.ceil(keys / columns);
    for (let i = 0; i < keys; i++) {
      const x = (edge === 'right' ? 284 : 116) + (edge === 'right' ? 1 : -1) * 28 * (i % columns);
      parts.push(
        button(
          'side' + (i + 1),
          x,
          145 + ((rows - 1) / 2 - Math.floor(i / columns)) * 31,
          24,
          27,
          String(i + 1)
        )
      );
    }
  }
  return `<svg viewBox="0 0 400 310" dir="ltr" class="dc-drawing" role="group" aria-label="${tr('Device buttons', 'دکمه‌های دستگاه')}">
    <defs>
      <linearGradient id="dc-body" x2=".4" y2="1"><stop stop-color="#484c61"/><stop offset=".45" stop-color="#303448"/><stop offset="1" stop-color="#222537"/></linearGradient>
      <linearGradient id="dc-metal" x2="0" y2="1"><stop stop-color="#35394c"/><stop offset=".22" stop-color="#646980"/><stop offset=".52" stop-color="#303447"/><stop offset=".93" stop-color="#10121e"/><stop offset="1" stop-color="#555970"/></linearGradient>
      <pattern id="dc-dots" width="11" height="11" patternUnits="userSpaceOnUse"><circle cx="5" cy="5" r=".9" fill="#34394a"/></pattern>
    </defs>${parts.join('')}</svg>`;
}
