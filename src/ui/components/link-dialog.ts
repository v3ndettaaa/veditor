import { LinkTargetType, LinkVisualStyle } from '../../core/types';
import { getIconSvg } from '../../utils/icons';
import { tr } from '../i18n';
import { LINK_COLORS, defaultLinkLabel, normalizeLinkUrl } from '../../annotations/tools/link';

export interface LinkDialogResult {
  targetType: LinkTargetType;
  targetPageIndex?: number;
  url?: string;
  label: string;
  style: LinkVisualStyle;
  color: string;
}

export interface OpenLinkDialogOptions {
  pageCount: number;
  defaultPageIndex?: number;
  initial?: {
    targetType?: LinkTargetType;
    targetPageIndex?: number;
    url?: string;
    label?: string;
    style?: LinkVisualStyle;
    color?: string;
  };
  isEdit?: boolean;
}

export function openLinkDialog(options: OpenLinkDialogOptions): Promise<LinkDialogResult | null> {
  const pageCount = Math.max(1, options.pageCount || 1);
  const init = options.initial ?? {};
  let targetType: LinkTargetType = init.targetType ?? 'page';
  let style: LinkVisualStyle = init.style ?? 'button';
  let color: string = init.color || LINK_COLORS[0];
  const initialPageOneBased = Math.max(
    1,
    Math.min(pageCount, (init.targetPageIndex ?? options.defaultPageIndex ?? 0) + 1)
  );
  const initialUrl = init.url ?? '';
  const initialLabel = init.label ?? '';

  return new Promise<LinkDialogResult | null>((resolve) => {
    const host = document.createElement('div');
    document.body.appendChild(host);

    let settled = false;
    const finish = (val: LinkDialogResult | null) => {
      if (settled) return;
      settled = true;
      window.removeEventListener('keydown', onKey, true);
      host.remove();
      resolve(val);
    };

    const safeAttr = (v: string) =>
      v.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

    const titleText = options.isEdit
      ? tr('Edit Link', 'ویرایش لینک')
      : tr('Insert Link Button', 'افزودن دکمه لینک');

    host.innerHTML = `
      <div class="modal-overlay" id="link-dialog-overlay">
        <div class="modal-dialog form-dialog" role="dialog" aria-modal="true" aria-label="${titleText}" style="max-width:440px; width:92vw;">
          <div class="panel-header">
            <span>${getIconSvg('link', 15)} ${titleText}</span>
            <button type="button" id="link-dlg-close" class="icon-btn" title="${tr('Cancel', 'انصراف')}" aria-label="${tr('Cancel', 'انصراف')}">${getIconSvg('close', 14)}</button>
          </div>
          <div class="form-dialog-body">
            <div class="sg-seg" role="tablist" aria-label="${tr('Link Destination Type', 'نوع مقصد لینک')}">
              <button type="button" class="sg-seg-btn ${targetType === 'page' ? 'is-active' : ''}" data-link-target="page" aria-selected="${targetType === 'page'}">
                ${tr('Internal Page', 'صفحه داخلی')}
              </button>
              <button type="button" class="sg-seg-btn ${targetType === 'url' ? 'is-active' : ''}" data-link-target="url" aria-selected="${targetType === 'url'}">
                ${tr('External URL', 'لینک وب (URL)')}
              </button>
            </div>

            <div id="link-dlg-page-row" style="display:${targetType === 'page' ? 'block' : 'none'};">
              <label class="form-field">
                <span class="form-label">${tr(`Target Page (1 – ${pageCount})`, `شماره صفحه مقصد (۱ تا ${pageCount})`)}</span>
                <input id="link-dlg-page" class="field" type="number" min="1" max="${pageCount}" step="1" value="${initialPageOneBased}" />
              </label>
            </div>

            <div id="link-dlg-url-row" style="display:${targetType === 'url' ? 'block' : 'none'};">
              <label class="form-field">
                <span class="form-label">${tr('Web Address (URL)', 'آدرس اینترنتی (URL)')}</span>
                <input id="link-dlg-url" class="field" type="text" dir="ltr" value="${safeAttr(initialUrl)}" placeholder="https://example.com" autocomplete="off" />
              </label>
            </div>

            <label class="form-field">
              <span class="form-label">${tr('Button Label (optional)', 'متن دکمه (اختیاری)')}</span>
              <input id="link-dlg-label" class="field" type="text" value="${safeAttr(initialLabel)}" placeholder="${tr('Auto-generated if left blank', 'در صورت خالی بودن خودکار ساخته می‌شود')}" />
            </label>

            <div class="form-field">
              <span class="form-label">${tr('Appearance Style', 'سبک نمایش')}</span>
              <div class="sg-seg">
                <button type="button" class="sg-seg-btn ${style === 'button' ? 'is-active' : ''}" data-link-style="button">${tr('Button', 'دکمه')}</button>
                <button type="button" class="sg-seg-btn ${style === 'subtle' ? 'is-active' : ''}" data-link-style="subtle">${tr('Subtle', 'ساده')}</button>
                <button type="button" class="sg-seg-btn ${style === 'invisible' ? 'is-active' : ''}" data-link-style="invisible">${tr('Invisible', 'نامرئی')}</button>
              </div>
            </div>

            <div class="form-field">
              <span class="form-label">${tr('Accent Color', 'رنگ')}</span>
              <div class="sg-swatch-list" style="display:flex; gap:8px; flex-wrap:wrap; padding-top:2px;">
                ${LINK_COLORS.map((c) => `
                  <button
                    type="button"
                    class="sg-accent-swatch ${c.toLowerCase() === color.toLowerCase() ? 'is-selected' : ''}"
                    style="--swatch-color:${c};"
                    data-link-color="${c}"
                    aria-label="${c}"
                  ></button>
                `).join('')}
              </div>
            </div>

            <div id="link-dlg-error" style="display:none; align-items:center; gap:8px; padding:8px 10px; border-radius:8px; background:var(--danger-subtle, rgba(239,68,68,0.12)); color:var(--danger, #ef4444); font-size:12px; font-weight:600;" role="alert"></div>

            <div class="form-actions">
              <button type="button" id="link-dlg-cancel" class="header-btn">${tr('Cancel', 'انصراف')}</button>
              <button type="button" id="link-dlg-submit" class="header-btn primary">${getIconSvg('check', 14)}<span>${options.isEdit ? tr('Save Link', 'ذخیره لینک') : tr('Add Link', 'افزودن لینک')}</span></button>
            </div>
          </div>
        </div>
      </div>
    `;

    const overlay = host.querySelector<HTMLElement>('#link-dialog-overlay');
    const pageRow = host.querySelector<HTMLElement>('#link-dlg-page-row');
    const urlRow = host.querySelector<HTMLElement>('#link-dlg-url-row');
    const pageInput = host.querySelector<HTMLInputElement>('#link-dlg-page');
    const urlInput = host.querySelector<HTMLInputElement>('#link-dlg-url');
    const labelInput = host.querySelector<HTMLInputElement>('#link-dlg-label');
    const errorBox = host.querySelector<HTMLElement>('#link-dlg-error');

    const showErr = (msg: string) => {
      if (!errorBox) return;
      errorBox.textContent = msg;
      errorBox.style.display = 'flex';
    };

    const clearErr = () => {
      if (errorBox) errorBox.style.display = 'none';
    };

    host.querySelectorAll<HTMLButtonElement>('[data-link-target]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const next = btn.dataset.linkTarget as LinkTargetType;
        if (next !== 'page' && next !== 'url') return;
        targetType = next;
        clearErr();
        host.querySelectorAll<HTMLButtonElement>('[data-link-target]').forEach((b) => {
          const active = b.dataset.linkTarget === targetType;
          b.classList.toggle('is-active', active);
          b.setAttribute('aria-selected', String(active));
        });
        if (pageRow) pageRow.style.display = targetType === 'page' ? 'block' : 'none';
        if (urlRow) urlRow.style.display = targetType === 'url' ? 'block' : 'none';
        if (targetType === 'page') pageInput?.focus();
        else urlInput?.focus();
      });
    });

    host.querySelectorAll<HTMLButtonElement>('[data-link-style]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const next = btn.dataset.linkStyle as LinkVisualStyle;
        if (next !== 'button' && next !== 'subtle' && next !== 'invisible') return;
        style = next;
        host.querySelectorAll<HTMLButtonElement>('[data-link-style]').forEach((b) => {
          b.classList.toggle('is-active', b.dataset.linkStyle === style);
        });
      });
    });

    host.querySelectorAll<HTMLButtonElement>('[data-link-color]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const c = btn.dataset.linkColor;
        if (!c) return;
        color = c;
        host.querySelectorAll<HTMLButtonElement>('[data-link-color]').forEach((b) => {
          b.classList.toggle('is-selected', b.dataset.linkColor === color);
        });
      });
    });

    const trySubmit = () => {
      clearErr();
      const rawLabel = (labelInput?.value || '').trim();
      if (targetType === 'page') {
        const num = parseInt((pageInput?.value || '').trim(), 10);
        if (!Number.isFinite(num) || num < 1 || num > pageCount) {
          showErr(tr(`Enter a valid page number between 1 and ${pageCount}.`, `شماره صفحه باید بین ۱ تا ${pageCount} باشد.`));
          pageInput?.focus();
          return;
        }
        const targetPageIndex = num - 1;
        const label = rawLabel || defaultLinkLabel('page', targetPageIndex);
        finish({
          targetType: 'page',
          targetPageIndex,
          label,
          style,
          color,
        });
        return;
      }

      const normalized = normalizeLinkUrl(urlInput?.value || '');
      if (!normalized) {
        showErr(tr('Enter a valid URL (e.g. https://example.com).', 'یک آدرس اینترنتی معتبر وارد کنید (مثلاً https://example.com).'));
        urlInput?.focus();
        return;
      }
      const label = rawLabel || defaultLinkLabel('url', undefined, normalized);
      finish({
        targetType: 'url',
        url: normalized,
        label,
        style,
        color,
      });
    };

    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        finish(null);
      } else if (e.key === 'Enter' && document.activeElement?.tagName !== 'BUTTON') {
        e.preventDefault();
        e.stopPropagation();
        trySubmit();
      }
    };
    window.addEventListener('keydown', onKey, true);

    overlay?.addEventListener('click', (e) => {
      if (e.target === overlay) finish(null);
    });
    host.querySelector('#link-dlg-close')?.addEventListener('click', () => finish(null));
    host.querySelector('#link-dlg-cancel')?.addEventListener('click', () => finish(null));
    host.querySelector('#link-dlg-submit')?.addEventListener('click', trySubmit);

    setTimeout(() => {
      if (targetType === 'url') urlInput?.focus();
      else pageInput?.focus();
    }, 10);
  });
}
