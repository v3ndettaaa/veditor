import { tr } from '../i18n';
import { mapped, sourceOf, type Control, type DeviceKind, type Profile } from '../../input/device-models';

export function deviceDrawing(kind: DeviceKind, profile: Profile, list: Control[], selected: string) {
  const { edge, keys, barrel, eraser, dpi } = profile.layout;
  function key(id: string, shape: string, x: number, y: number, label = '') {
    const control = list.find((c) => c.id === id)!;
    const assigned = mapped(profile.bindings[id]) && sourceOf(profile, control);
    return `<g data-control="${id}" class="dc-key" role="button" tabindex="0" aria-pressed="${id === selected}"
      aria-label="${tr(control.en, control.fa)}">
      <title>${tr(control.en, control.fa)}</title>${shape}
      <text x="${x}" y="${y + 4}" text-anchor="middle">${label}</text>
      ${assigned ? `<circle cx="${x + 8}" cy="${y - 5}" r="2.4" fill="#6df7cd"/>` : ''}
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
  // Keep the illustration in physical coordinates even with an RTL interface.
  const parts: string[] = [];
  const flourish = `<g aria-hidden="true" pointer-events="none">
    <path d="M-106 16C-54 -56 -54 38 -30 30C-6 22 41 -61 55 -46C70 -29 -18 46 7 27C59 -16 26 39 61 13Q88 -6 109 -1" fill="none" stroke="url(#dc-ink)" stroke-width="2.6" stroke-linecap="round"/>
    <path fill="url(#dc-ink)" d="M-105 16C-44 -63 -63 49 -27 26C-9 15 33 -60 54 -47C36 -53 -1 34 -31 35C-61 38 -50 -47 -105 16Z"/>
    <path fill="url(#dc-ink)" d="M54 -46C69 -32 -27 45 9 24C59 -14 25 38 64 11C32 42 48 -3 8 30C-22 49 64 -34 54 -46Z"/>
    <path d="M-47 52Q17 28 85 31Q25 32 -47 52" fill="url(#dc-ink)" opacity=".85"/>
  </g>`;
  if (kind === 'tablet') {
    const penOnly = profile.model === 'stylus' && keys === 0;
    if (!penOnly) {
      const top = edge === 'top' && keys > 0;
      const columns = Math.max(1, Math.ceil(keys / (top ? 12 : 8)));
      // H610X has two wider keys between two banks of three.
      const h610x = profile.model === 'H610X' && !top && keys === 8;
      const inset = h610x ? 55 : keys && !top ? columns * 31 + 16 : 19;
      const x = edge === 'left' ? inset : 19;
      const y = top ? 14 + columns * 27 : 17;
      const w = 341 - inset,
        h = 204 - y;
      parts.push(`<g transform="translate(20 17)">
      <rect width="360" height="225" rx="21" fill="url(#dc-edge)" stroke="#727889"/>
      <rect width="360" height="220" rx="20" fill="url(#dc-body)" stroke="#74798a"/>
      <rect x="${x}" y="${y}" width="${w}" height="${h}" rx="9" fill="url(#dc-pad)" stroke="#141722"/>
      <rect x="${x}" y="${y}" width="${w}" height="${h}" rx="9" fill="url(#dc-dots)"/>
      <path d="M${x + 13} ${y + 24}v-11h11 M${x + w - 24} ${y + 13}h11v11 M${x + 13} ${y + h - 24}v11h11 M${x + w - 24} ${y + h - 13}h11v-11" stroke="#9296ac" fill="none"/>
      <g transform="translate(${x + w / 2} ${y + h / 2}) scale(${Math.min(w / 300, h / 180)})">${flourish}</g>
      <path d="M22 2H338" stroke="white" opacity=".18"/>
      <rect x="165" y="209" width="30" height="3" rx="1.5" fill="#10111c"/>
      <rect x="169" y="209" width="22" height="2" rx="1" fill="url(#dc-ink)"/>`);
      for (let i = 0; i < keys; i++) {
        if (h610x) {
          const center = i === 3 || i === 4;
          const positions = [26, 49, 72, 99, 121, 148, 171, 194];
          parts.push(
            button(
              'pad' + (i + 1),
              edge === 'left' ? 28 : 332,
              positions[i],
              center ? 40 : 26,
              center ? 18 : 20,
              String(i + 1)
            )
          );
          continue;
        }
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
    if (penOnly) parts.push(`<g transform="translate(167 113) rotate(-24) scale(1.15)">${flourish}</g>`);
    const placement = penOnly ? 'rotate(-26 218 192) translate(49 192)' : 'translate(32 277)';
    parts.push(`<g transform="${placement}">
      <rect x="49" y="-14" width="291" height="28" rx="13" fill="url(#dc-metal)" stroke="#070912"/>
      <path d="M16 -3L55 -14H211V14H55L16 3Z" fill="url(#dc-grip)" stroke="#111420"/>
      <path d="M54 -13v26m4 -26v26M215 -13v26" stroke="#10121c"/>
      <path d="M61 -12H207M220 -12H326" stroke="white" opacity=".17"/>
      <path d="M213 -13v26" stroke="#a2a7ff" stroke-width="3"/>
      <path d="M225 -6L231 5L237 -6" stroke="#d1d5ed" stroke-width="2" fill="none"/>
      <path d="M318 -13v26" stroke="#0e111d" opacity=".75"/>`);
    parts.push(key('tip', '<path d="M0 -1L25 -6V6L0 1Z" stroke-linejoin="round"/>', 11, 0));
    for (let i = 0; i < barrel; i++) parts.push(button('pen' + (i + 1), 87 + 36 * i, 0, 33, 18, String(i + 1)));
    if (eraser) parts.push(button('tail', 330, 0, 22, 24));
    parts.push('</g>');
  } else {
    parts.push(`<path d="M200 9C145 9 121 47 120 105C119 158 105 195 115 236C123 271 154 296 200 296C246 296 277 271 285 236C295 195 281 158 280 105C279 47 255 9 200 9Z" fill="url(#dc-edge)" stroke="#656a78"/>
      <path d="M200 12C150 12 127 51 127 105C127 158 111 195 122 235C131 268 157 288 200 288C243 288 269 268 278 235C289 195 273 158 273 105C273 51 250 12 200 12Z" fill="url(#dc-shell)"/>
      <path d="M125 240C147 299 253 299 275 240" stroke="url(#dc-ink)" stroke-width="2" fill="none"/>
      <path d="M126 147Q200 119 274 147" stroke="#868c9c" opacity=".35" fill="none"/>
      <path d="M183 211L200 239L217 211" stroke="url(#dc-ink)" stroke-width="6" stroke-linejoin="round" fill="none"/>
      <rect x="184" y="20" width="32" height="113" rx="16" fill="#10121d"/>`);
    parts.push(key('left', '<path d="M183 19C149 24 129 53 128 102L126 140L181 127Z"/>', 154, 92));
    parts.push(key('right', '<path d="M217 19C251 24 271 53 272 102L274 140L219 127Z"/>', 246, 92));
    parts.push(
      button('middle', 200, 76, 22, 46),
      `<path d="M194 61h12m-12 5h12m-12 5h12m-12 5h12m-12 5h12m-12 5h12m-12 5h12" stroke="#b6bfd8" opacity=".55" pointer-events="none"/>`,
      button('up', 200, 37, 23, 23, '↑'),
      button('down', 200, 115, 23, 23, '↓')
    );
    if (dpi) parts.push(button('dpi', 200, 178, 42, 23, 'DPI'));
    const columns = Math.max(1, Math.ceil(keys / 6)),
      rows = Math.ceil(keys / columns);
    for (let i = 0; i < keys; i++) {
      const x = (edge === 'right' ? 283 : 117) + (edge === 'right' ? 1 : -1) * 28 * (i % columns);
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
      <linearGradient id="dc-ink" x2="1" y2=".25">
        <stop stop-color="#7ee8ff"/><stop offset=".36" stop-color="#979cff"/>
        <stop offset=".7" stop-color="var(--accent)"/><stop offset="1" stop-color="#e2a2ff"/>
      </linearGradient>
      <linearGradient id="dc-body" x2=".7" y2="1"><stop stop-color="#515669"/><stop offset=".48" stop-color="#303445"/><stop offset="1" stop-color="#252938"/></linearGradient>
      <linearGradient id="dc-edge" x2="1" y2="0"><stop stop-color="#434555"/><stop offset=".08" stop-color="#10111a"/><stop offset=".92" stop-color="#10121e"/><stop offset="1" stop-color="#45485c"/></linearGradient>
      <linearGradient id="dc-pad" x2=".65" y2="1"><stop stop-color="#2a2f40"/><stop offset=".65" stop-color="#1d202e"/><stop offset="1" stop-color="#181b26"/></linearGradient>
      <linearGradient id="dc-cap" x2=".14" y2="1"><stop stop-color="#53596c"/><stop offset=".08" stop-color="#40465b"/><stop offset="1" stop-color="#222636"/></linearGradient>
      <radialGradient id="dc-shell" cx=".44" cy=".49" r=".62"><stop stop-color="#555a6d"/><stop offset=".72" stop-color="#303445"/><stop offset="1" stop-color="#141724"/></radialGradient>
      <linearGradient id="dc-metal" x2="0" y2="1"><stop stop-color="#35394c"/><stop offset=".22" stop-color="#646980"/><stop offset=".52" stop-color="#303447"/><stop offset=".93" stop-color="#10121e"/><stop offset="1" stop-color="#555970"/></linearGradient>
      <linearGradient id="dc-grip" x2="0" y2="1"><stop stop-color="#242736"/><stop offset=".3" stop-color="#474b5e"/><stop offset=".85" stop-color="#171a26"/><stop offset="1" stop-color="#292e41"/></linearGradient>
      <pattern id="dc-dots" width="11" height="11" patternUnits="userSpaceOnUse"><circle cx="5" cy="5" r=".9" fill="#a5aedc" opacity=".18"/></pattern>
    </defs>${parts.join('')}</svg>`;
}
