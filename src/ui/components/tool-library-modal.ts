/**
 * Shared Studio Tool Library Modal
 *
 * Used identically by both the main floating toolbar '+' button and
 * Settings → Toolbar '+' button so adding tools and creating custom presets
 * feels cohesive, calm, and instantaneous everywhere in the app.
 */

import { store } from '../../core/store';
import { CONFIGURABLE_CUSTOM_TOOLS } from '../../core/toolbar-slots';
import { isShapeTool, type ToolType } from '../../core/types';
import { getIconSvg, renderInkToolIconSvg, renderShapeToolIconSvg } from '../../utils/icons';
import { escapeHtml } from '../../utils/html';
import { tr } from '../i18n';
import { showToast } from './toast';
import { getCustomSlotDisplayName, getToolShortLabel } from './toolbar';
import {
  isCustomToolConfigModalOpen,
  openCustomToolConfigModal,
} from './tool-config-popover';
import '../styles/tool-library.css';

const OVERLAY_ID = 'tlm-tool-library-overlay';
const CONFIGURABLE_SET = new Set<ToolType>(CONFIGURABLE_CUSTOM_TOOLS);

const TOOL_ICON_MAP: Record<ToolType, string> = {
  select: 'select',
  lasso: 'lasso',
  hand: 'hand',
  pen: 'pen',
  highlighter: 'highlighter',
  eraser: 'eraser',
  rectangle: 'rectangle',
  ellipse: 'ellipse',
  line: 'line',
  arrow: 'arrow',
  polygon: 'polygon',
  'freeform-shape': 'polygon',
  text: 'text',
  'sticky-note': 'stickyNote',
  stamp: 'stamp',
  'measure-distance': 'measure',
  'measure-area': 'measure',
  'measure-angle': 'measure',
  signature: 'signature',
  link: 'link',
  scratchpad: 'scratchpad',
  latex: 'latex',
  snapshot: 'snapshot',
  'finger-draw': 'fingerDraw',
  ruler: 'ruler',
};

export interface ToolLibraryCategory {
  id: 'freeform' | 'shapes' | 'review' | 'measure' | 'insert';
  labelEn: string;
  labelFa: string;
  tools: ToolType[];
}

export const TOOL_LIBRARY_CATEGORIES: ToolLibraryCategory[] = [
  { id: 'freeform', labelEn: 'Free-form', labelFa: 'آزاد', tools: ['pen', 'highlighter', 'eraser', 'finger-draw'] },
  { id: 'shapes', labelEn: 'Shapes', labelFa: 'شکل‌ها', tools: ['line', 'arrow', 'rectangle', 'ellipse', 'polygon'] },
  { id: 'review', labelEn: 'Review', labelFa: 'بازبینی', tools: ['sticky-note', 'stamp', 'snapshot'] },
  { id: 'measure', labelEn: 'Measure', labelFa: 'اندازه‌گیری', tools: ['measure-distance', 'ruler'] },
  { id: 'insert', labelEn: 'Insert', labelFa: 'درج', tools: ['text', 'latex', 'link', 'signature', 'scratchpad'] },
];

const TOOL_DESCRIPTIONS: Partial<Record<ToolType, { en: string; fa: string }>> = {
  pen: { en: 'Freehand ink & calligraphy', fa: 'نوشتن آزاد و خطاطی' },
  highlighter: { en: 'Translucent text emphasis', fa: 'برجسته‌سازی شفاف متن' },
  eraser: { en: 'Stroke, object, or pixel erase', fa: 'پاک‌کن خط، شیء یا نقطه‌ای' },
  line: { en: 'Straight geometric segment', fa: 'خط مستقیم دقیق' },
  arrow: { en: 'Directional pointer callout', fa: 'فلش راهنما و اشاره‌گر' },
  rectangle: { en: 'Box frame & filled block', fa: 'کادر مستطیل و مربع' },
  ellipse: { en: 'Circle & smooth oval', fa: 'دایره و بیضی روان' },
  polygon: { en: 'Multi-point closed shape', fa: 'چندضلعی دلخواه' },
  'sticky-note': { en: 'Floating paper note', fa: 'یادداشت چسبان روی صفحه' },
  stamp: { en: 'Quick approval & review marks', fa: 'مهر آماده بازبینی و تأیید' },
  snapshot: { en: 'Capture & copy page region', fa: 'برش و کپی بخشی از صفحه' },
  'measure-distance': { en: 'Distance, area & angle', fa: 'فاصله، مساحت و زاویه' },
  'finger-draw': { en: 'Switch one finger between drawing and panning', fa: 'تغییر عملکرد یک انگشت بین ترسیم و جابه‌جایی صفحه' },
  ruler: { en: 'On-screen rotatable straightedge', fa: 'خط‌کش چرخان روی صفحه' },
  text: { en: 'Editable typed text box', fa: 'کادر تایپ متن قابل ویرایش' },
  latex: { en: 'Offline math formulas', fa: 'فرمول ریاضی آفلاین LaTeX' },
  link: { en: 'Jump to page or URL', fa: 'لینک به صفحه یا آدرس وب' },
  signature: { en: 'Saved handwritten sign-off', fa: 'درج امضای ذخیره‌شده' },
  scratchpad: { en: 'Side draft board for rough work', fa: 'چرک‌نویس سریع کنار صفحه' },
};

export interface ToolLibraryModalOptions {
  anchor?: HTMLElement | null;
  scrollAddedIntoView?: boolean;
  onChanged?: () => void;
  onClose?: () => void;
}

let activeCloseFn: (() => void) | null = null;

export function isToolLibraryModalOpen(): boolean {
  return Boolean(document.getElementById(OVERLAY_ID));
}

export function closeToolLibraryModal(): void {
  if (activeCloseFn) {
    activeCloseFn();
  } else {
    document.getElementById(OVERLAY_ID)?.remove();
  }
}

function renderToolPreviewIcon(tool: ToolType): string {
  const builtin = store.getBuiltinToolSettings();
  const iconStyle = store.appSettings.toolIconStyle === 'legacy' ? 'legacy' : 'colored';
  if (tool === 'pen') {
    return renderInkToolIconSvg('pen', builtin.penColor, 19, 2, iconStyle);
  }
  if (tool === 'highlighter') {
    return renderInkToolIconSvg('highlighter', builtin.highlighterColor, 19, 2, iconStyle);
  }
  if (isShapeTool(tool)) {
    return renderShapeToolIconSvg(tool, store.getShapeToolSettings(tool), 19);
  }
  return getIconSvg(TOOL_ICON_MAP[tool] ?? 'pen', 19);
}

export function openToolLibraryModal(options: ToolLibraryModalOptions = {}): void {
  closeToolLibraryModal();

  const anchor = options.anchor ?? null;
  let searchQuery = '';
  let activeCategory: 'all' | ToolLibraryCategory['id'] = 'all';
  let closing = false;
  let unsub: (() => void) | null = null;

  const overlay = document.createElement('div');
  overlay.id = OVERLAY_ID;
  overlay.className = 'gn-config-modal-overlay tlm-overlay';
  overlay.setAttribute('role', 'dialog');
  overlay.setAttribute('aria-modal', 'true');
  overlay.setAttribute('aria-label', tr('Tool Library', 'کتابخانهٔ ابزارها'));
  overlay.dir = store.appSettings.language === 'fa' ? 'rtl' : 'ltr';

  if (anchor) {
    anchor.setAttribute('aria-expanded', 'true');
  }

  const cleanupAndClose = () => {
    if (closing) return;
    closing = true;
    activeCloseFn = null;
    window.removeEventListener('keydown', onKeyDown, true);
    unsub?.();
    unsub = null;
    if (anchor) {
      anchor.setAttribute('aria-expanded', 'false');
    }
    overlay.classList.add('is-closing');
    window.setTimeout(() => {
      overlay.remove();
      if (anchor?.isConnected) {
        anchor.focus({ preventScroll: true });
      }
      options.onClose?.();
    }, 150);
  };

  activeCloseFn = cleanupAndClose;

  const onKeyDown = (e: KeyboardEvent) => {
    if (isCustomToolConfigModalOpen()) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      cleanupAndClose();
    }
  };

  const getFilteredCategories = () => {
    const q = searchQuery.trim().toLowerCase();
    return TOOL_LIBRARY_CATEGORIES
      .filter((cat) => activeCategory === 'all' || cat.id === activeCategory)
      .map((cat) => {
        const tools = cat.tools.filter((tool) => {
          if (!q) return true;
          const label = getToolShortLabel(tool).toLowerCase();
          const desc = TOOL_DESCRIPTIONS[tool];
          const hay = `${tool} ${label} ${desc?.en ?? ''} ${desc?.fa ?? ''} ${cat.labelEn} ${cat.labelFa}`.toLowerCase();
          return hay.includes(q);
        });
        return { cat, tools };
      })
      .filter((item) => item.tools.length > 0);
  };

  const renderGridHtml = (): string => {
    const layout = store.toolbarLayout;
    const visibleBuiltinIds = new Set(layout.filter((l) => l.visible && !l.customSlot).map((l) => l.id));
    const customCountByTool = new Map<ToolType, number>();
    for (const l of layout) {
      if (l.visible && l.customSlot) {
        customCountByTool.set(l.tool, (customCountByTool.get(l.tool) ?? 0) + 1);
      }
    }

    const filtered = getFilteredCategories();
    if (filtered.length === 0) {
      return `
        <div class="tlm-empty">
          <div class="tlm-empty-icon" aria-hidden="true">${getIconSvg('search', 22)}</div>
          <p class="tlm-empty-title">${tr('No matching tools', 'ابزاری با این جستجو پیدا نشد')}</p>
          <p class="tlm-empty-desc">${tr('Try another keyword or clear the search filter.', 'عبارت دیگری امتحان کنید یا فیلتر جستجو را پاک کنید.')}</p>
        </div>
      `;
    }

    return filtered
      .map(({ cat, tools }) => {
        const catTitle = tr(cat.labelEn, cat.labelFa);
        return `
          <section class="tlm-section" data-tlm-cat="${cat.id}">
            <div class="tlm-section-head">
              <h4 class="tlm-section-title">${escapeHtml(catTitle)}</h4>
              <span class="tlm-section-line" aria-hidden="true"></span>
            </div>
            <div class="tlm-grid">
              ${tools
                .map((tool) => {
                  const name = getToolShortLabel(tool);
                  const descObj = TOOL_DESCRIPTIONS[tool];
                  const desc = descObj ? tr(descObj.en, descObj.fa) : '';
                  const onToolbar = visibleBuiltinIds.has(tool);
                  const customCount = customCountByTool.get(tool) ?? 0;
                  const canAddPreset = CONFIGURABLE_SET.has(tool);
                  const isLocked = onToolbar && !canAddPreset;

                  let actionHtml: string;
                  let tooltip: string;
                  if (isLocked) {
                    tooltip = tr(`${name} is already on the toolbar`, `${name} هم‌اکنون در نوار ابزار است`);
                    actionHtml = `<span class="tlm-card-action is-done" aria-hidden="true">${getIconSvg('check', 13)}</span>`;
                  } else if (onToolbar && canAddPreset) {
                    tooltip = tr(`Configure and add another ${name} preset`, `تنظیم و افزودن نسخه سفارشی دیگر از ${name}`);
                    actionHtml = `<span class="tlm-card-action is-preset" aria-hidden="true">${getIconSvg('plus', 12)}<span>${tr('Preset', 'سفارشی')}</span></span>`;
                  } else {
                    tooltip = tr(`Add ${name} to toolbar`, `افزودن ${name} به نوار ابزار`);
                    actionHtml = `<span class="tlm-card-action" aria-hidden="true">${getIconSvg('plus', 13)}</span>`;
                  }

                  const statusMeta =
                    onToolbar && customCount > 0
                      ? tr(`On bar · +${customCount} custom`, `فعال · +${customCount} سفارشی`)
                      : onToolbar
                        ? tr('On toolbar', 'روی نوار ابزار')
                        : desc;

                  return `
                    <button
                      type="button"
                      class="tlm-tool-card ${onToolbar ? 'is-on-toolbar' : ''} ${isLocked ? 'is-locked' : ''}"
                      data-tlm-tool="${tool}"
                      data-tlm-cat="${cat.id}"
                      ${isLocked ? 'disabled' : ''}
                      title="${escapeHtml(tooltip)}"
                    >
                      <span class="tlm-tool-icon" aria-hidden="true">${renderToolPreviewIcon(tool)}</span>
                      <span class="tlm-tool-copy">
                        <span class="tlm-tool-name">${escapeHtml(name)}</span>
                        <span class="tlm-tool-desc ${onToolbar ? 'is-active-meta' : ''}">${escapeHtml(statusMeta)}</span>
                      </span>
                      ${actionHtml}
                    </button>
                  `;
                })
                .join('')}
            </div>
          </section>
        `;
      })
      .join('');
  };

  const renderFooterSummary = (): string => {
    const [, ...activeGroups] = store.toolbarGroups;
    const activeCount = activeGroups.reduce((acc, g) => acc + g.length, 0);
    const customCount = store.toolbarLayout.filter((l) => l.visible && Boolean(l.customSlot)).length;
    if (activeCount === 0) {
      return tr('Pick tools to build your toolbar', 'ابزارهای دلخواهتان را برای نوار ابزار انتخاب کنید');
    }
    const base = tr(
      `${activeCount} tool${activeCount === 1 ? '' : 's'} active`,
      `${activeCount} ابزار فعال`
    );
    return customCount > 0
      ? `${base} · ${tr(`${customCount} custom`, `${customCount} سفارشی`)}`
      : base;
  };

  const handleToolClick = (tool: ToolType) => {
    const alreadyVisible = store.toolbarLayout.some((l) => l.id === tool && l.visible);
    if (!alreadyVisible) {
      store.appendToolbarTool(tool);
      const name = getToolShortLabel(tool);
      showToast(tr(`Added “${name}” to toolbar`, `ابزار «${name}» به نوار ابزار اضافه شد`), 'success');
      options.onChanged?.();
      if (options.scrollAddedIntoView) {
        requestAnimationFrame(() =>
          document
            .querySelector<HTMLElement>(`[data-favorite="${tool}"]`)
            ?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
        );
      }
      syncDynamicParts();
      return;
    }

    if (!CONFIGURABLE_SET.has(tool)) return;
    openCustomToolConfigModal(tool, {
      onConfirm: ({ label, settings, options: slotOptions }) => {
        const created = store.addCustomToolbarSlot(tool, {
          label,
          settings,
          options: slotOptions,
        });
        store.appendToolbarTool(created.id);
        const shownName = getCustomSlotDisplayName(created);
        showToast(
          tr(`Added “${shownName}” to toolbar`, `ابزار «${shownName}» به نوار ابزار اضافه شد`),
          'success'
        );
        options.onChanged?.();
        if (options.scrollAddedIntoView) {
          requestAnimationFrame(() =>
            document
              .querySelector<HTMLElement>(`[data-favorite="${created.id}"]`)
              ?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
          );
        }
        syncDynamicParts();
      },
    });
  };

  const bindGridEvents = () => {
    overlay.querySelectorAll<HTMLButtonElement>('[data-tlm-tool]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const tool = btn.dataset.tlmTool as ToolType | undefined;
        if (tool) handleToolClick(tool);
      });
    });
  };

  const syncDynamicParts = () => {
    const bodyEl = overlay.querySelector<HTMLElement>('.tlm-body');
    const summaryEl = overlay.querySelector<HTMLElement>('.tlm-footer-summary');
    const profileEl = overlay.querySelector<HTMLElement>('.tlm-profile-sub');
    const clearBtn = overlay.querySelector<HTMLButtonElement>('[data-tlm-clear]');
    if (clearBtn) clearBtn.hidden = searchQuery.length === 0;
    if (profileEl) {
      profileEl.textContent = tr(
        `Profile · ${store.toolbarProfileName}`,
        `پروفایل · ${store.toolbarProfileName}`
      );
    }
    if (bodyEl) {
      const prevScroll = bodyEl.scrollTop;
      bodyEl.innerHTML = renderGridHtml();
      bodyEl.scrollTop = prevScroll;
      bindGridEvents();
    }
    if (summaryEl) {
      summaryEl.textContent = renderFooterSummary();
    }
    overlay.querySelectorAll<HTMLButtonElement>('[data-tlm-tab]').forEach((tab) => {
      const isSelected = tab.dataset.tlmTab === activeCategory;
      tab.classList.toggle('is-active', isSelected);
      tab.setAttribute('aria-pressed', String(isSelected));
    });
  };

  const categoryTabs: { id: 'all' | ToolLibraryCategory['id']; label: string }[] = [
    { id: 'all', label: tr('All', 'همه') },
    ...TOOL_LIBRARY_CATEGORIES.map((c) => ({ id: c.id, label: tr(c.labelEn, c.labelFa) })),
  ];

  overlay.innerHTML = `
    <div class="gn-popover gn-config-modal-card tlm-card">
      <div class="gn-card-header gn-config-modal-head tlm-head">
        <span class="gn-config-modal-title-wrap">
          <span class="gn-config-modal-icon tlm-head-icon">${getIconSvg('layers', 15)}</span>
          <span class="tlm-title-stack">
            <span class="gn-card-title">${tr('Tool Library', 'کتابخانهٔ ابزارها')}</span>
            <span class="tlm-profile-sub">${escapeHtml(
              tr(`Profile · ${store.toolbarProfileName}`, `پروفایل · ${store.toolbarProfileName}`)
            )}</span>
          </span>
        </span>
        <button type="button" class="icon-btn gn-config-close-btn" data-tlm-close aria-label="${tr('Close', 'بستن')}">
          ${getIconSvg('close', 13)}
        </button>
      </div>

      <div class="tlm-controls">
        <div class="tlm-search-box">
          <span class="tlm-search-icon" aria-hidden="true">${getIconSvg('search', 14)}</span>
          <input
            type="search"
            class="tlm-search-input"
            id="tlm-search-input"
            placeholder="${escapeHtml(tr('Search tools…', 'جستجوی ابزار…'))}"
            autocomplete="off"
            spellcheck="false"
          />
          <button type="button" class="tlm-search-clear" data-tlm-clear hidden aria-label="${tr('Clear search', 'پاک کردن جستجو')}">
            ${getIconSvg('close', 11)}
          </button>
        </div>

        <div class="tlm-cat-tabs" role="group" aria-label="${tr('Filter by category', 'فیلتر دسته‌بندی')}">
          ${categoryTabs
            .map(
              (tab) => `
                <button
                  type="button"
                  class="tlm-cat-tab ${tab.id === activeCategory ? 'is-active' : ''}"
                  data-tlm-tab="${tab.id}"
                  aria-pressed="${tab.id === activeCategory}"
                >${escapeHtml(tab.label)}</button>
              `
            )
            .join('')}
        </div>
      </div>

      <div class="gn-config-modal-body tlm-body">
        ${renderGridHtml()}
      </div>

      <div class="gn-config-modal-footer tlm-footer">
        <span class="tlm-footer-summary">${escapeHtml(renderFooterSummary())}</span>
        <button type="button" class="sg-primary-btn tlm-done-btn" data-tlm-close>
          <span>${tr('Done', 'تأیید و بستن')}</span>
        </button>
      </div>
    </div>
  `;

  overlay.addEventListener('pointerdown', (e) => {
    if (e.target === overlay) {
      cleanupAndClose();
    }
  });

  overlay.querySelectorAll<HTMLButtonElement>('[data-tlm-close]').forEach((btn) => {
    btn.addEventListener('click', () => cleanupAndClose());
  });

  const searchInput = overlay.querySelector<HTMLInputElement>('#tlm-search-input');
  searchInput?.addEventListener('input', () => {
    searchQuery = searchInput.value;
    syncDynamicParts();
  });
  searchInput?.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && searchQuery) {
      e.preventDefault();
      e.stopPropagation();
      searchQuery = '';
      searchInput.value = '';
      syncDynamicParts();
    }
  });

  overlay.querySelector<HTMLButtonElement>('[data-tlm-clear]')?.addEventListener('click', () => {
    searchQuery = '';
    if (searchInput) {
      searchInput.value = '';
      searchInput.focus();
    }
    syncDynamicParts();
  });

  overlay.querySelectorAll<HTMLButtonElement>('[data-tlm-tab]').forEach((tab) => {
    tab.addEventListener('click', () => {
      const next = tab.dataset.tlmTab as 'all' | ToolLibraryCategory['id'] | undefined;
      if (!next || next === activeCategory) return;
      activeCategory = next;
      syncDynamicParts();
    });
  });

  bindGridEvents();
  unsub = store.subscribe(() => {
    if (!closing && overlay.isConnected) {
      syncDynamicParts();
    }
  });

  window.addEventListener('keydown', onKeyDown, true);
  document.body.appendChild(overlay);
}
