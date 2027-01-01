/**
 * Studio Preferences Modal — Pure HTML Templates & Visual Diagrams
 * Keeps SettingsModalComponent focused on lifecycle & event wiring while
 * providing rich editorial layouts, miniature visual selectors, SVG pressure
 * diagrams, and practical switch notes across English (LTR) and Persian (RTL).
 */

import { editorToolIcon, getIconSvg, renderInkToolIconSvg, renderShapeToolIconSvg } from '../../utils/icons';
import { store } from '../../core/store';
import { APP_LOGO_DATA_URL } from '../../utils/app-logo';
import { t, tr } from '../i18n';
import { AppSettings, ToolSettings, ToolType, isShapeTool, TOOL_ICON_STYLES } from '../../core/types';
import {
  DEFAULT_ACCENT,
  noirAccent,
  UI_THEME_REGISTRY,
  NEO_BRUTALIST_PALETTE_REGISTRY,
  resolveEffectiveTheme,
  resolveUITheme,
  resolveNeoBrutalistPalette,
} from '../theme';
import { resolveRenderDpr, clampRenderMultiplier } from '../../utils/dpi';
import { getToolShortLabel, getCustomSlotDisplayName } from './toolbar';
import {
  TOOL_SLOT_SHORTCUT_ACTIONS,
  TAB_SHORTCUT_ACTIONS,
  HISTORY_SHORTCUT_ACTIONS,
  formatShortcutKeyLabel,
  getShortcutActionLabel,
  type ShortcutAction,
} from '../../input/shortcuts';
import { detectUserOs, isDesktop } from '../../core/platform';
import {
  CONFIGURABLE_CUSTOM_TOOLS,
  type CustomToolbarSlot,
  formatSlotSummary,
  getSlotPrimaryColor,
} from '../../core/toolbar-slots';
import {
  getSearchTabMeta,
  getSuggestedSearchChips,
  highlightSearchMatch,
  type SettingsSearchResult,
} from './settings-search';

import { normalizeGuidesSettings } from '../../core/guides-config';
import { selectionIds } from '../../core/toolbar-groups';

export type SettingsTab =
  | 'appearance'
  | 'toolbar'
  | 'input'
  | 'devices'
  | 'guides'
  | 'shortcuts'
  | 'viewer'
  | 'performance'
  | 'storage'
  | 'language'
  | 'about';

export interface ToolbarLayoutEntry {
  id: string;
  tool: ToolType;
  visible: boolean;
  customSlot?: CustomToolbarSlot;
}

export interface ToolbarComposerState {
  renamingSlotId: string | null;
  groupingSourceId?: string | null;
  profileAction?: 'clone' | 'rename' | 'delete' | null;
  profileError?: string | null;
  hiddenPresetsOpen?: boolean;
}

export const TOOLBAR_ICONS: Record<string, string> = {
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
  text: 'text',
  'sticky-note': 'stickyNote',
  latex: 'latex',
  link: 'link',
  stamp: 'stamp',
  'measure-distance': 'measure',
  signature: 'signature',
  snapshot: 'snapshot',
  'finger-draw': 'fingerDraw',
  ruler: 'ruler',
  scratchpad: 'scratchpad',
};

export interface TabHeaderMeta {
  title: string;
  subtitle: string;
}

export function getTabHeaderMeta(tab: SettingsTab): TabHeaderMeta {
  switch (tab) {
    case 'appearance':
      return {
        title: tr('Appearance', 'ظاهر و پوسته'),
        subtitle: tr(
          'Theme atmosphere, accent hue, canvas paper, and interface rhythm.',
          'پوسته روشن و تاریک، رنگ شاخص، پس‌زمینه صفحات و تراکم رابط کاربری.'
        ),
      };
    case 'toolbar':
      return {
        title: tr('Toolbar', 'نوار ابزار'),
        subtitle: tr(
          'Choose where the tool dock rests and curate the tools within reach.',
          'محل قرارگیری نوار ابزار و نمایش یا ترتیب دکمه‌های کاربردی را تنظیم کنید.'
        ),
      };
    case 'devices':
      return {
        title: tr('Devices & controls', 'دستگاه‌ها و کنترل‌ها'),
        subtitle: tr('Map pen, tablet and mouse buttons to your editing tools.', 'دکمه‌های قلم، صفحه و ماوس را به ابزارهای ویرایش وصل کنید.'),
      };
    case 'input':
      return {
        title: tr('Pen & Input', 'قلم و ورودی'),
        subtitle: tr(
          'Calibrate stylus pressure curves, stroke stabilization, and palm handling.',
          'تنظیم دقیق منحنی فشار قلم، لرزش‌گیر دست‌خط و رفتار سخت‌افزار قلم نوری.'
        ),
      };
    case 'guides':
      return {
        title: tr('Guides & Alignment', 'خطوط راهنما و تراز'),
        subtitle: tr(
          'Control every helper line shown when moving items, drawing shapes, or using the ruler.',
          'کنترل تک‌تک خطوط کمکی که هنگام جابه‌جایی یادداشت‌ها، رسم اشکال یا کار با خط‌کش روی صفحه نمایش داده می‌شوند.'
        ),
      };
    case 'shortcuts':
      return {
        title: tr('Keyboard Shortcuts', 'کلیدهای میانبر'),
        subtitle: tr(
          'Click any tool to assign a single-key shortcut. Press Esc to cancel.',
          'روی هر ابزار کلیک کنید و کلید جدید را بزنید. برای لغو Esc را فشار دهید.'
        ),
      };
    case 'viewer':
      return {
        title: tr('Viewer & Reading', 'نمایش و مطالعه'),
        subtitle: tr(
          'Default page flow, opening zoom level, and distraction-free reading.',
          'چیدمان پیش‌فرض صفحات، بزرگ‌نمایی اولیه و تنظیمات راحتی مطالعه.'
        ),
      };
    case 'performance':
      return {
        title: tr('Performance', 'عملکرد و گرافیک'),
        subtitle: tr(
          'Balance razor-sharp canvas DPI with GPU memory and page preloading.',
          'تعادل میان وضوح بالای رندر صفحات، مصرف حافظه گرافیکی و پیش‌بارگذاری.'
        ),
      };
    case 'storage':
      return {
        title: tr('Storage & Backup', 'حافظه و بازیابی'),
        subtitle: tr(
          'AutoRecover crash protection, offline privacy guarantees, and reset controls.',
          'بازیابی خودکار پس از خطا، تضمین حریم خصوصی آفلاین و ابزارهای بازنشانی.'
        ),
      };
    case 'language':
      return {
        title: tr('Language', 'زبان برنامه'),
        subtitle: tr(
          'Switch interface script, layout directionality, and bundled typography.',
          'تغییر زبان رابط کاربری، جهت چیدمان صفحات و خانواده فونت برنامه.'
        ),
      };
    case 'about':
      return {
        title: tr('About', 'درباره برنامه'),
        subtitle: tr(
          'Build metadata, release updates, and studio typography colophon.',
          'مشخصات نسخه، بررسی بروزرسانی و شناسنامه تایپوگرافی برنامه.'
        ),
      };
  }
}

export function renderSettingsNav(activeTab: SettingsTab): string {
  const groups: {
    label: string;
    items: { id: SettingsTab; icon: string; label: string }[];
  }[] = [
    {
      label: tr('Workspace', 'محیط کار'),
      items: [
        { id: 'appearance', icon: 'palette', label: tr('Appearance', 'ظاهر و پوسته') },
        { id: 'toolbar', icon: 'sliders', label: tr('Toolbar', 'نوار ابزار') },
        { id: 'language', icon: 'globe', label: tr('Language', 'زبان برنامه') },
      ],
    },
    {
      label: tr('Canvas & Reading', 'نگارش و مطالعه'),
      items: [
        { id: 'input', icon: 'pen', label: tr('Pen & Input', 'قلم و ورودی') },
        { id: 'devices', icon: 'mouse', label: tr('Devices', 'دستگاه‌ها') },
        { id: 'guides', icon: 'magnet', label: tr('Guides & Snapping', 'خطوط راهنما و آهنربا') },
        { id: 'viewer', icon: 'eye', label: tr('Viewer & Reading', 'نمایش و مطالعه') },
        { id: 'shortcuts', icon: 'command', label: tr('Keyboard Shortcuts', 'کلیدهای میانبر') },
      ],
    },
    {
      label: tr('System', 'سیستم'),
      items: [
        { id: 'performance', icon: 'zap', label: tr('Performance', 'عملکرد و گرافیک') },
        { id: 'storage', icon: 'database', label: tr('Storage & Backup', 'حافظه و بازیابی') },
        { id: 'about', icon: 'info', label: tr('About', 'درباره برنامه') },
      ],
    },
  ];

  let navIdx = 0;
  return groups
    .map(
      (g) => `
      <div class="sg-nav-group">
        <div class="sg-nav-group-label">${g.label}</div>
        <div class="sg-nav-items">
          ${g.items
            .map(
              (item) => `
            <button
              type="button"
              class="settings-tab-btn ${activeTab === item.id ? 'active' : ''}"
              data-tab="${item.id}"
              style="--i:${navIdx++}"
              aria-current="${activeTab === item.id ? 'page' : 'false'}"
            >
              <span class="sg-nav-icon">${getIconSvg(item.icon, 15)}</span>
              <span class="sg-nav-label">${item.label}</span>
              <span class="sg-nav-badge" data-tab-badge="${item.id}" hidden></span>
            </button>
          `
            )
            .join('')}
        </div>
      </div>
    `
    )
    .join('');
}

function renderNote(text: string): string {
  return `
    <div class="sg-note">
      <span class="sg-note-icon" aria-hidden="true">${getIconSvg('info', 12)}</span>
      <span class="sg-note-text">${text}</span>
    </div>
  `;
}

function renderSwitchRow(opts: {
  id?: string;
  dataAttr?: string;
  settingKey?: string;
  checked: boolean;
  title: string;
  desc: string;
  note?: string;
}): string {
  const inputAttrs = [
    opts.id ? `id="${opts.id}"` : '',
    opts.dataAttr ? opts.dataAttr : '',
    opts.checked ? 'checked' : '',
  ]
    .filter(Boolean)
    .join(' ');
  const keyAttr = opts.settingKey ? ` data-setting-key="${opts.settingKey}"` : '';

  return `
    <div class="sg-row sg-row-switch"${keyAttr}>
      <div class="sg-row-body">
        <div class="sg-row-title">${opts.title}</div>
        <div class="sg-row-desc">${opts.desc}</div>
        ${opts.note ? renderNote(opts.note) : ''}
      </div>
      <label class="setting-switch" aria-label="${opts.title}">
        <input type="checkbox" ${inputAttrs}>
        <span class="setting-slider"></span>
      </label>
    </div>
  `;
}

export function renderTabPane(
  tab: SettingsTab,
  app: AppSettings,
  tools: ToolSettings,
  toolbarLayout: ToolbarLayoutEntry[],
  bindings: Record<ShortcutAction, string>,
  toolbarComposer?: ToolbarComposerState
): string {
  switch (tab) {
    case 'appearance':
      return renderAppearanceTab(app);
    case 'toolbar':
      return renderToolbarTab(app, toolbarLayout, toolbarComposer);
    case 'input':
      return renderInputTab(tools);
    case 'devices':
      return '<section id="device-controls" data-setting-key="device-controls" class="dc-panel"></section>';
    case 'guides':
      return renderGuidesTab(app);
    case 'shortcuts':
      return renderShortcutsTab(bindings, tools, toolbarLayout);
    case 'viewer':
      return renderViewerTab(app);
    case 'performance':
      return renderPerformanceTab(app);
    case 'storage':
      return renderStorageTab(app);
    case 'language':
      return renderLanguageTab(app);
    case 'about':
      return renderAboutTab(app);
  }
}

/* --------------------------------------------------------------------------
 * 3b. GUIDES & SNAPPING
 * -------------------------------------------------------------------------- */
function renderGuidesTab(app: AppSettings): string {
  const g = normalizeGuidesSettings(app.guides);
  const softDisabled = g.enabled ? '' : ' is-soft-disabled';
  const strengths: { id: 'off' | 'subtle' | 'balanced' | 'strong'; label: string }[] = [
    { id: 'off', label: tr('Show Only', 'فقط نمایش') },
    { id: 'subtle', label: tr('Light', 'ملایم') },
    { id: 'balanced', label: tr('Balanced', 'متعادل') },
    { id: 'strong', label: tr('Strong', 'قوی') },
  ];

  return `
    <div class="sg-pane">
      <!-- Master Control -->
      <section class="sg-section" data-setting-key="guides-master">
        <div class="sg-section-head">
          <div class="sg-section-head-left">
            <h3 class="sg-heading">${tr('General', 'تنظیمات کلی')}</h3>
            <span class="sg-meta-quiet">${
              g.enabled
                ? tr('Hold Alt while dragging to pause guides temporarily', 'با نگه‌داشتن کلید Alt هنگام جابه‌جایی، خطوط موقتاً غیرفعال می‌شوند')
                : tr('All guide lines are currently off', 'همه خطوط راهنما در حال حاضر خاموش هستند')
            }</span>
          </div>
          <button type="button" id="reset-guides-btn" class="sg-inline-btn">
            ${getIconSvg('rotate', 12)}
            <span>${tr('Reset Defaults', 'بازنشانی پیش‌فرض')}</span>
          </button>
        </div>

        <div class="sg-group">
          ${renderSwitchRow({
            id: 'guides-master-enabled',
            dataAttr: 'data-guide-toggle="enabled"',
            settingKey: 'guides-master',
            checked: g.enabled,
            title: tr('Show Alignment Guides', 'نمایش خطوط راهنمای تراز'),
            desc: tr(
              'Turn all helper lines and gentle snapping on or off together.',
              'روشن یا خاموش کردن یکجای همه خطوط کمکی که هنگام چیدمان، رسم شکل و کار با خط‌کش روی صفحه دیده می‌شوند.'
            ),
            note: tr(
              'You can also keep this on and customize each guide individually below.',
              'می‌توانید این گزینه را روشن بگذارید و از بخش‌های پایین دقیقاً انتخاب کنید کدام خطوط راهنما نمایش داده شوند.'
            ),
          })}

          <div class="sg-row sg-row-stacked${softDisabled}" data-setting-key="guides-snap-strength">
            <div class="sg-row-top-split">
              <div class="sg-row-body">
                <div class="sg-row-title">${tr('Snap Pull Strength', 'میزان کشش به خطوط راهنما')}</div>
                <div class="sg-row-desc">${tr(
                  'Choose whether items gently pull into alignment or only show guide lines.',
                  'مشخص کنید وقتی نوشته یا شکلی به خط راهنما نزدیک می‌شود چقدر به آن بچسبد، یا فقط خط راهنما نشان داده شود.'
                )}</div>
              </div>
              <div class="sg-segmented" role="radiogroup" aria-label="${tr('Snap Pull Strength', 'میزان کشش به خطوط راهنما')}">
                ${strengths
                  .map(
                    (s) => `
                  <button
                    type="button"
                    class="sg-seg-btn ${g.smartSnapStrength === s.id ? 'is-active' : ''}"
                    data-guide-strength="${s.id}"
                    aria-pressed="${g.smartSnapStrength === s.id}"
                  >${s.label}</button>
                `
                  )
                  .join('')}
              </div>
            </div>
            ${renderNote(
              tr(
                'Show Only displays alignment lines without moving your item. Balanced works best for everyday notes and diagrams.',
                'در حالت «فقط نمایش» خطوط راهنما دیده می‌شوند اما جای نوشته یا شکل خودکار تغییر نمی‌کند. حالت «متعادل» برای بیشتر کارها بهترین انتخاب است.'
              )
            )}
          </div>
        </div>
      </section>

      <!-- Moving & Arranging Items -->
      <section class="sg-section${softDisabled}">
        <div class="sg-section-head">
          <h3 class="sg-heading">${tr('Moving & Arranging Items', 'هنگام جابه‌جایی و چیدمان روی صفحه')}</h3>
          <span class="sg-meta-quiet">${tr('Shown while dragging or resizing items', 'هنگام کشیدن یا تغییر اندازه یادداشت‌ها و اشکال')}</span>
        </div>
        <div class="sg-group">
          ${renderSwitchRow({
            dataAttr: 'data-guide-toggle="smartPageCenter"',
            settingKey: 'guides-page-center',
            checked: g.smartPageCenter,
            title: tr('Page Center & Margins', 'وسط صفحه و حاشیه برگه'),
            desc: tr(
              'Shows a helper line when an item reaches the middle of the page or lines up with clean page margins.',
              'وقتی متن، فرمول یا شکلی را به وسط افقی و عمودی صفحه یا نزدیک حاشیه استاندارد برگه می‌برید، خط راهنما نشان می‌دهد.'
            ),
          })}
          ${renderSwitchRow({
            dataAttr: 'data-guide-toggle="smartObjectEdges"',
            settingKey: 'guides-object-edges',
            checked: g.smartObjectEdges,
            title: tr('Line Up Edges with Other Items', 'هم‌تراز کردن لبه‌ها با بقیه آیتم‌ها'),
            desc: tr(
              'Helps you align the left, right, top, or bottom edge of an item cleanly with other notes or shapes.',
              'کمک می‌کند لبه چپ، راست، بالا یا پایین یک نوشته یا شکل دقیقاً در یک خط با بقیه آیتم‌های صفحه قرار بگیرد.'
            ),
          })}
          ${renderSwitchRow({
            dataAttr: 'data-guide-toggle="smartObjectCenters"',
            settingKey: 'guides-object-centers',
            checked: g.smartObjectCenters,
            title: tr('Line Up Centers with Other Items', 'هم‌مرکز کردن با بقیه آیتم‌ها'),
            desc: tr(
              'Shows a guide line when the center of your item lines up directly above, below, or beside another item.',
              'وقتی مرکز یک آیتم دقیقاً روبه‌روی مرکز نوشته یا شکل دیگری قرار بگیرد، با خط راهنما آن را نشان می‌دهد.'
            ),
          })}
          ${renderSwitchRow({
            dataAttr: 'data-guide-toggle="smartEqualSpacing"',
            settingKey: 'guides-equal-spacing',
            checked: g.smartEqualSpacing,
            title: tr('Equal Gaps Between Items', 'فاصله مساوی بین آیتم‌ها'),
            desc: tr(
              'Shows matching gap indicators when three or more items are spaced evenly in a row or column.',
              'وقتی چند آیتم را کنار هم یا زیر هم می‌چینید، به شما نشان می‌دهد چه زمانی فاصله بین آن‌ها کاملاً برابر است.'
            ),
          })}
        </div>
      </section>

      <!-- Drawing Shapes & Lines -->
      <section class="sg-section${softDisabled}">
        <div class="sg-section-head">
          <h3 class="sg-heading">${tr('Drawing Shapes & Lines', 'هنگام رسم خط، فلش و اشکال')}</h3>
          <span class="sg-meta-quiet">${tr('Built-in drawing helpers', 'راهنماهای کمکی ترسیم')}</span>
        </div>
        <div class="sg-group">
          ${renderSwitchRow({
            dataAttr: 'data-guide-toggle="shapeAlignment"',
            settingKey: 'guides-shape-alignment',
            checked: g.shapeAlignment,
            title: tr('Straight Horizontal & Vertical Guides', 'خط‌چین صاف شدن افقی و عمودی'),
            desc: tr(
              'Shows a thin dashed line when a line or shape edge becomes perfectly horizontal or vertical.',
              'هنگام رسم یا اصلاح خط و اشکال، وقتی ضلع شکل کاملاً افقی یا عمودی می‌شود یک خط‌چین راهنما نشان می‌دهد.'
            ),
          })}
          ${renderSwitchRow({
            dataAttr: 'data-guide-toggle="shapeSymmetry"',
            settingKey: 'guides-shape-symmetry',
            checked: g.shapeSymmetry,
            title: tr('Symmetry Line for Shapes', 'خط تقارن برای اشکال'),
            desc: tr(
              'Shows a subtle center line when both sides of a triangle or polygon are balanced and symmetrical.',
              'هنگام رسم مثلث یا چندضلعی، وقتی دو طرف شکل کاملاً قرینه و مساوی می‌شوند خط میانی تقارن را نشان می‌دهد.'
            ),
          })}
          ${renderSwitchRow({
            dataAttr: 'data-guide-toggle="shapeRightAngles"',
            settingKey: 'guides-shape-right-angles',
            checked: g.shapeRightAngles,
            title: tr('90° Right-Angle Corner Mark', 'علامت گوشه ۹۰ درجه (زاویه قائمه)'),
            desc: tr(
              'Shows a small square symbol in a corner whenever two sides meet at an exact 90-degree angle.',
              'وقتی دو ضلع یک شکل دقیقاً زاویه ۹۰ درجه بسازند، علامت مربع کوچک زاویه قائمه را در گوشه آن نمایش می‌دهد.'
            ),
          })}
          ${renderSwitchRow({
            dataAttr: 'data-guide-toggle="defaultSnapAngle15"',
            settingKey: 'guides-snap-angle-15',
            checked: g.defaultSnapAngle15,
            title: tr('Keep Lines & Arrows at Neat Angles', 'رسم خطوط و فلش‌ها با زاویه‌های منظم'),
            desc: tr(
              'Locks lines and arrows to clean 15° steps (0°, 15°, 30°, 45°, 90°) so straight lines are effortless.',
              'زاویه خط و فلش را به‌صورت پیش‌فرض روی زاویه‌های منظم (مثل ۰، ۱۵، ۳۰، ۴۵ و ۹۰ درجه) نگه می‌دارد تا خط صاف راحت‌تر کشیده شود.'
            ),
          })}
          ${renderSwitchRow({
            dataAttr: 'data-guide-toggle="defaultConnectLines"',
            settingKey: 'guides-connect-lines',
            checked: g.defaultConnectLines,
            title: tr('Join Line Endpoints Automatically', 'وصل شدن خودکار سر و ته خطوط به هم'),
            desc: tr(
              'Snaps the start or end of a new line onto nearby line corners so connected diagrams meet cleanly.',
              'وقتی خط یا فلش جدیدی نزدیک انتهای خط دیگری می‌کشید، سر آن‌ها به‌طور خودکار و تمیز به هم وصل می‌شود.'
            ),
          })}
        </div>
      </section>

      <!-- Virtual Ruler -->
      <section class="sg-section${softDisabled}">
        <div class="sg-section-head">
          <h3 class="sg-heading">${tr('Virtual Ruler', 'خط‌کش روی صفحه')}</h3>
          <span class="sg-meta-quiet">${tr('Behavior when ruler is open', 'رفتار خط‌کش هنگام فعال بودن')}</span>
        </div>
        <div class="sg-group">
          ${renderSwitchRow({
            dataAttr: 'data-guide-toggle="rulerEdgeSnap"',
            settingKey: 'guides-ruler-edge-snap',
            checked: g.rulerEdgeSnap,
            title: tr('Draw Straight Along Ruler Edge', 'کشیدن خط صاف روی لبه خط‌کش'),
            desc: tr(
              'Guides your pen, highlighter, line, or arrow straight along the top or bottom edge of the ruler.',
              'وقتی با قلم، هایلایتر، خط یا فلش کنار لبه بالا یا پایین خط‌کش می‌کشید، خط شما کاملاً صاف در امتداد خط‌کش رسم می‌شود.'
            ),
          })}
          ${renderSwitchRow({
            dataAttr: 'data-guide-toggle="rulerAngleSnap"',
            settingKey: 'guides-ruler-angle-snap',
            checked: g.rulerAngleSnap,
            title: tr('Easy Stops at Common Ruler Angles', 'توقف نرم خط‌کش روی زاویه‌های پرکاربرد'),
            desc: tr(
              'Makes it easy to land the ruler on exact angles like 0°, 45°, and 90° while rotating.',
              'هنگام چرخاندن خط‌کش، روی زاویه‌های پرکاربرد مثل ۰، ۱۵، ۳۰، ۴۵ و ۹۰ درجه مکث نرم دارد (با نگه‌داشتن Alt آزادانه می‌چرخد).'
            ),
          })}
        </div>
      </section>
    </div>
  `;
}

/* --------------------------------------------------------------------------
 * 1. APPEARANCE
 * -------------------------------------------------------------------------- */
function renderAppearanceTab(app: AppSettings): string {
  const activeUITheme = resolveUITheme(app.uiTheme);
  const activeNbPalette = resolveNeoBrutalistPalette(app.neoBrutalistPalette);
  const effectiveMode = resolveEffectiveTheme(app.theme);
  const isNeoBrutalist = activeUITheme === 'neo-brutalist';
  const isNoir = activeUITheme === 'noir';
  const activeAccent = (isNoir ? app.noirAccent || noirAccent(effectiveMode) : app.accentColor || DEFAULT_ACCENT).toUpperCase();
  const accents = [
    ...(isNoir ? [{ name: tr('Monochrome', 'سیاه و سفید'), color: noirAccent(effectiveMode) }] : []),
    { name: tr('Indigo', 'نیلی'), color: DEFAULT_ACCENT },
    { name: tr('Violet', 'بنفش'), color: '#8b5cf6' },
    { name: tr('Emerald', 'زمردی'), color: '#10b981' },
    { name: tr('Rose', 'سرخابی'), color: '#f43f5e' },
    { name: tr('Amber', 'کهربایی'), color: '#f59e0b' },
    { name: tr('Cyan', 'فیروزه‌ای'), color: '#06b6d4' },
    { name: tr('Cobalt', 'آبی'), color: '#2563eb' },
    { name: tr('Crimson', 'زرشکی'), color: '#dc2626' },
  ];

  const patterns: {
    id: AppSettings['backgroundPattern'];
    label: string;
    hint: string;
  }[] = [
    { id: 'none', label: tr('Blank', 'ساده'), hint: tr('Pure canvas', 'بدون الگو') },
    { id: 'grid', label: tr('Square Grid', 'شطرنجی'), hint: tr('Math & tech', 'ریاضی و فنی') },
    { id: 'dots', label: tr('Dot Grid', 'نقطه‌ای'), hint: tr('Bullet notes', 'بولت‌ژورنال') },
    { id: 'lined', label: tr('Lined', 'خط‌دار'), hint: tr('Ruled notes', 'یادداشت') },
    { id: 'isometric', label: tr('Isometric', 'ایزومتریک'), hint: tr('3D drafting', 'طراحی سه‌بعدی') },
  ];

  const renderStylePreview = (id: string): string => {
    if (id === 'noir') {
      return '<div class="sg-style-preview is-noir" aria-hidden="true"></div>';
    }
    if (id === 'neo-brutalist') {
      return `
        <div class="sg-style-preview is-neo-brutalist" aria-hidden="true">
          <div class="sg-sp-nb-half is-light">
            <div class="sg-sp-nb-card">
              <div class="sg-sp-nb-head">
                <span class="sg-sp-nb-avatar"></span>
                <span class="sg-sp-nb-lines">
                  <span class="sg-sp-nb-bar"></span>
                  <span class="sg-sp-nb-pill"></span>
                </span>
              </div>
              <div class="sg-sp-nb-tiles">
                <span class="sg-sp-nb-tile is-t1"></span>
                <span class="sg-sp-nb-tile is-t2"></span>
                <span class="sg-sp-nb-tile is-t3"></span>
                <span class="sg-sp-nb-tile is-t4"></span>
              </div>
            </div>
          </div>
          <div class="sg-sp-nb-half is-dark">
            <div class="sg-sp-nb-card">
              <div class="sg-sp-nb-head">
                <span class="sg-sp-nb-stat"></span>
                <span class="sg-sp-nb-chip"></span>
              </div>
              <div class="sg-sp-nb-bars">
                <span class="sg-sp-nb-prog is-p1"></span>
                <span class="sg-sp-nb-prog is-p2"></span>
              </div>
              <div class="sg-sp-nb-mini-row">
                <span class="sg-sp-nb-mini is-m1"></span>
                <span class="sg-sp-nb-mini is-m2"></span>
                <span class="sg-sp-nb-mini is-m3"></span>
              </div>
            </div>
          </div>
        </div>
      `;
    }
    return `
      <div class="sg-style-preview is-default" aria-hidden="true">
        <div class="sg-tp-half is-dark">
          <div class="sg-tp-bar">
            <span class="sg-tp-dot"></span>
            <span class="sg-tp-dot"></span>
            <span class="sg-tp-pill"></span>
          </div>
          <div class="sg-tp-body">
            <div class="sg-tp-rail">
              <span class="sg-tp-rail-line is-active"></span>
              <span class="sg-tp-rail-line"></span>
            </div>
            <div class="sg-tp-canvas">
              <div class="sg-tp-sheet">
                <span class="sg-tp-ink is-accent"></span>
                <span class="sg-tp-ink"></span>
              </div>
            </div>
          </div>
        </div>
        <div class="sg-tp-half is-light">
          <div class="sg-tp-bar">
            <span class="sg-tp-dot"></span>
            <span class="sg-tp-pill"></span>
          </div>
          <div class="sg-tp-body">
            <div class="sg-tp-canvas">
              <div class="sg-tp-sheet">
                <span class="sg-tp-ink is-accent"></span>
                <span class="sg-tp-ink is-short"></span>
              </div>
            </div>
          </div>
        </div>
      </div>
    `;
  };

  return `
    <div class="sg-pane">
      <!-- Interface Style (Extensible Multi-Theme Selector) -->
      <section class="sg-section" data-setting-key="ui-theme">
        <div class="sg-section-head">
          <div class="sg-section-head-left">
            <h3 class="sg-heading">${tr('Interface Style', 'سبک رابط کاربری')}</h3>
            <span class="sg-meta-quiet">${tr('Reshapes the entire studio chrome, surfaces, and controls', 'بازطراحی کامل ظاهر، سطوح، قاب‌ها و کنترل‌های برنامه')}</span>
          </div>
        </div>
        <div class="sg-style-grid" role="group" aria-label="${tr('Interface Style', 'سبک رابط کاربری')}">
          ${UI_THEME_REGISTRY.map((styleDef) => {
            const selected = activeUITheme === styleDef.id;
            return `
              <button
                type="button"
                class="sg-theme-card sg-style-card is-style-${styleDef.id} ${selected ? 'is-selected' : ''}"
                data-set-ui-theme="${styleDef.id}"
                aria-pressed="${selected}"
              >
                ${renderStylePreview(styleDef.id)}
                <div class="sg-theme-foot">
                  <div class="sg-theme-meta">
                    <span class="sg-theme-name">${tr(styleDef.nameEn, styleDef.nameFa)}</span>
                    <span class="sg-theme-caption">${tr(styleDef.captionEn, styleDef.captionFa)}</span>
                  </div>
                  <span class="sg-check-indicator" aria-hidden="true">${getIconSvg('check', 12)}</span>
                </div>
              </button>
            `;
          }).join('')}
        </div>

        <!-- Curated Neo-Brutalist Color Palettes -->
        <div class="sg-nb-palette-panel" data-setting-key="neo-brutalist-palette"${isNeoBrutalist ? '' : ' hidden'}>
          <div class="sg-section-head sg-sub-head">
            <h4 class="sg-subheading">${tr('Neo-Brutalist Color Palette', 'پالت رنگی نئوبروتالیست')}</h4>
            <span class="sg-meta-quiet">${tr('Each palette adapts uniquely to Light and Dark modes', 'هر پالت ترکیب رنگی اختصاصی برای حالت روشن و تاریک دارد')}</span>
          </div>
          <div class="sg-nb-palette-grid" role="group" aria-label="${tr('Neo-Brutalist Color Palette', 'پالت رنگی نئوبروتالیست')}">
            ${NEO_BRUTALIST_PALETTE_REGISTRY.map((pal) => {
              const selected = activeNbPalette === pal.id;
              const swatches = effectiveMode === 'dark' ? pal.swatchesDark : pal.swatchesLight;
              return `
                <button
                  type="button"
                  class="sg-nb-palette-card ${selected ? 'is-selected' : ''}"
                  data-set-nb-palette="${pal.id}"
                  aria-pressed="${selected}"
                >
                  <div class="sg-nb-pal-preview" style="--pal-bg:${swatches[0]};--pal-card:${swatches[1]};--pal-shadow:${swatches[2]};--pal-accent:${swatches[3]};" aria-hidden="true">
                    <span class="sg-nb-pal-mini-card">
                      <span class="sg-nb-pal-mini-bar"></span>
                      <span class="sg-nb-pal-mini-dots">
                        <span class="sg-nb-pal-chip is-c1"></span>
                        <span class="sg-nb-pal-chip is-c2"></span>
                      </span>
                    </span>
                  </div>
                  <div class="sg-nb-pal-foot">
                    <div class="sg-theme-meta">
                      <span class="sg-theme-name">${tr(pal.nameEn, pal.nameFa)}</span>
                      <span class="sg-theme-caption">${tr(pal.captionEn, pal.captionFa)}</span>
                    </div>
                    <span class="sg-check-indicator" aria-hidden="true">${getIconSvg('check', 11)}</span>
                  </div>
                </button>
              `;
            }).join('')}
          </div>
        </div>
      </section>

      <!-- Theme Studio Cards -->
      <section class="sg-section" data-setting-key="theme">
        <div class="sg-section-head">
          <h3 class="sg-heading">${tr('Theme Atmosphere', 'پوسته و نورپردازی')}</h3>
        </div>
        <div class="sg-theme-grid">
          <button
            type="button"
            class="sg-theme-card is-system ${app.theme === 'system' ? 'is-selected' : ''}"
            data-set-theme="system"
            aria-pressed="${app.theme === 'system'}"
          >
            <div class="sg-theme-preview is-system" aria-hidden="true">
              <div class="sg-tp-half is-dark">
                <div class="sg-tp-bar">
                  <span class="sg-tp-dot"></span>
                  <span class="sg-tp-dot"></span>
                </div>
                <div class="sg-tp-body">
                  <div class="sg-tp-canvas">
                    <div class="sg-tp-sheet">
                      <span class="sg-tp-ink is-accent"></span>
                      <span class="sg-tp-ink"></span>
                    </div>
                  </div>
                </div>
              </div>
              <div class="sg-tp-half is-light">
                <div class="sg-tp-bar">
                  <span class="sg-tp-pill"></span>
                </div>
                <div class="sg-tp-body">
                  <div class="sg-tp-canvas">
                    <div class="sg-tp-sheet">
                      <span class="sg-tp-ink is-accent"></span>
                      <span class="sg-tp-ink is-short"></span>
                    </div>
                  </div>
                </div>
              </div>
            </div>
            <div class="sg-theme-foot">
              <div class="sg-theme-meta">
                <span class="sg-theme-name">${t('settings.system')}</span>
                <span class="sg-theme-caption">${tr('Follows OS dark & light mode', 'هماهنگ با تم روشن و تاریک سیستم')}</span>
              </div>
              <span class="sg-check-indicator" aria-hidden="true">${getIconSvg('check', 12)}</span>
            </div>
          </button>

          <button
            type="button"
            class="sg-theme-card is-dark ${app.theme === 'dark' ? 'is-selected' : ''}"
            data-set-theme="dark"
            aria-pressed="${app.theme === 'dark'}"
          >
            <div class="sg-theme-preview is-dark" aria-hidden="true">
              <div class="sg-tp-bar">
                <span class="sg-tp-dot"></span>
                <span class="sg-tp-dot"></span>
                <span class="sg-tp-pill"></span>
              </div>
              <div class="sg-tp-body">
                <div class="sg-tp-rail">
                  <span class="sg-tp-rail-line is-active"></span>
                  <span class="sg-tp-rail-line"></span>
                  <span class="sg-tp-rail-line"></span>
                </div>
                <div class="sg-tp-canvas">
                  <div class="sg-tp-sheet">
                    <span class="sg-tp-ink is-accent"></span>
                    <span class="sg-tp-ink"></span>
                    <span class="sg-tp-ink is-short"></span>
                  </div>
                </div>
              </div>
            </div>
            <div class="sg-theme-foot">
              <div class="sg-theme-meta">
                <span class="sg-theme-name">${t('settings.dark')}</span>
                <span class="sg-theme-caption">${tr('Obsidian studio · Low glare', 'تاریک عمیق · مناسب مطالعه شب')}</span>
              </div>
              <span class="sg-check-indicator" aria-hidden="true">${getIconSvg('check', 12)}</span>
            </div>
          </button>

          <button
            type="button"
            class="sg-theme-card is-light ${app.theme === 'light' ? 'is-selected' : ''}"
            data-set-theme="light"
            aria-pressed="${app.theme === 'light'}"
          >
            <div class="sg-theme-preview is-light" aria-hidden="true">
              <div class="sg-tp-bar">
                <span class="sg-tp-dot"></span>
                <span class="sg-tp-dot"></span>
                <span class="sg-tp-pill"></span>
              </div>
              <div class="sg-tp-body">
                <div class="sg-tp-rail">
                  <span class="sg-tp-rail-line is-active"></span>
                  <span class="sg-tp-rail-line"></span>
                  <span class="sg-tp-rail-line"></span>
                </div>
                <div class="sg-tp-canvas">
                  <div class="sg-tp-sheet">
                    <span class="sg-tp-ink is-accent"></span>
                    <span class="sg-tp-ink"></span>
                    <span class="sg-tp-ink is-short"></span>
                  </div>
                </div>
              </div>
            </div>
            <div class="sg-theme-foot">
              <div class="sg-theme-meta">
                <span class="sg-theme-name">${t('settings.light')}</span>
                <span class="sg-theme-caption">${tr('Crisp daylight · High contrast', 'روشن کاغذی · وضوح بالا در روز')}</span>
              </div>
              <span class="sg-check-indicator" aria-hidden="true">${getIconSvg('check', 12)}</span>
            </div>
          </button>
        </div>
      </section>

      <!-- Accent Hue -->
      <section class="sg-section" data-setting-key="accent-color">
        <div class="sg-section-head">
          <h3 class="sg-heading">${tr('Accent Brand Color', 'رنگ شاخص برنامه')}</h3>
          <span class="sg-meta-mono" id="accent-hex-display">${activeAccent}</span>
        </div>
        <div class="sg-group">
          <div class="sg-row sg-accent-row">
            <div class="sg-swatch-list">
              ${accents
                .map((a) => {
                  const selected = activeAccent === a.color.toUpperCase();
                  return `
                    <button
                      type="button"
                      class="sg-accent-swatch ${selected ? 'is-selected' : ''}"
                      style="--swatch-color:${a.color};"
                      data-set-accent="${a.color}"
                      ${isNoir && a.color === noirAccent(effectiveMode) ? 'data-noir-auto' : ''}
                      title="${a.name}"
                      aria-label="${a.name}"
                      aria-pressed="${selected}"
                    >
                      ${selected ? getIconSvg('check', 12) : ''}
                    </button>
                  `;
                })
                .join('')}
            </div>
            <label class="sg-custom-color" title="${tr('Pick any custom accent color', 'انتخاب رنگ دلخواه')}">
              <span class="sg-custom-swatch" style="background:${activeAccent};">
                <input type="color" id="custom-accent-picker" class="sg-custom-input" value="${activeAccent}">
              </span>
              <span class="sg-custom-label">${tr('Custom', 'دلخواه')}</span>
            </label>
          </div>
        </div>
      </section>

      <!-- Paper Background Pattern -->
      <section class="sg-section" data-setting-key="background-pattern">
        <div class="sg-section-head">
          <h3 class="sg-heading">${tr('Canvas Paper Overlay', 'الگوی کمکی پس‌زمینه')}</h3>
          <span class="sg-meta-quiet">${tr('Overlay guide for PDFs & notes', 'راهنمای بصری روی صفحات')}</span>
        </div>
        <div class="sg-pattern-grid">
          ${patterns
            .map((p) => {
              const selected = (app.backgroundPattern || 'none') === p.id;
              return `
                <button
                  type="button"
                  class="sg-pattern-card ${selected ? 'is-selected' : ''}"
                  data-set-pattern="${p.id}"
                  aria-pressed="${selected}"
                >
                  <span class="sg-pattern-thumb is-${p.id}" aria-hidden="true"></span>
                  <span class="sg-pattern-title">${p.label}</span>
                  <span class="sg-pattern-hint">${p.hint}</span>
                </button>
              `;
            })
            .join('')}
        </div>
      </section>

      <!-- Layout & Fullscreen -->
      <section class="sg-section">
        <div class="sg-section-head">
          <h3 class="sg-heading">${tr('Interface & Fullscreen', 'تراکم و تمام‌صفحه')}</h3>
        </div>
        <div class="sg-group">
          <div class="sg-row" data-setting-key="interface-density">
            <div class="sg-row-body">
              <div class="sg-row-title">${tr('Interface Density', 'تراکم عناصر رابط کاربری')}</div>
              <div class="sg-row-desc">${tr('Choose between airy studio spacing or tighter compact chrome for smaller screens.', 'انتخاب میان فضای باز و راحت یا چیدمان فشرده‌تر برای نمایشگرهای کوچک‌تر.')}</div>
            </div>
            <div class="sg-segmented" role="group" aria-label="${tr('Interface Density', 'تراکم رابط کاربری')}">
              <button
                type="button"
                class="sg-seg-btn ${app.uiDensity !== 'compact' ? 'is-active' : ''}"
                data-set-density="comfortable"
                aria-pressed="${app.uiDensity !== 'compact'}"
              >${tr('Comfortable', 'استاندارد')}</button>
              <button
                type="button"
                class="sg-seg-btn ${app.uiDensity === 'compact' ? 'is-active' : ''}"
                data-set-density="compact"
                aria-pressed="${app.uiDensity === 'compact'}"
              >${tr('Compact', 'فشرده')}</button>
            </div>
          </div>

          <div class="sg-row" data-setting-key="number-font">
            <div class="sg-row-body">
              <div class="sg-row-title">${tr('Number Font', 'فونت اعداد')}</div>
              <div class="sg-row-desc">${tr('Choose crisp monospace digits or match the main interface font across counters, pages, and zoom.', 'انتخاب بین اعداد تک‌عرض (مونو) یا استفاده از فونت اصلی برنامه برای شمارنده‌ها، شماره صفحات و بزرگ‌نمایی.')}</div>
            </div>
            <div class="sg-segmented" role="group" aria-label="${tr('Number Font', 'فونت اعداد')}">
              <button
                type="button"
                class="sg-seg-btn ${app.numberFont !== 'app' ? 'is-active' : ''}"
                data-set-number-font="mono"
                aria-pressed="${app.numberFont !== 'app'}"
              ><span style="font-family:var(--font-mono);opacity:.72;margin-inline-end:5px;">123</span>${tr('Monospace', 'مونو (Mono)')}</button>
              <button
                type="button"
                class="sg-seg-btn ${app.numberFont === 'app' ? 'is-active' : ''}"
                data-set-number-font="app"
                aria-pressed="${app.numberFont === 'app'}"
              ><span style="font-family:var(--font-family);opacity:.72;margin-inline-end:5px;">123</span>${tr('App Font', 'فونت برنامه')}</button>
            </div>
          </div>

          <div class="sg-row sg-row-stacked" data-setting-key="tab-display-mode">
            <div class="sg-row-body">
              <div class="sg-row-title">${tr('Open Documents Tabs', 'نحوه نمایش تب‌های باز')}</div>
              <div class="sg-row-desc">${tr('Choose side-by-side document tabs that collapse into a pull-down menu when many are open, or always use the pull-down menu.', 'حالت کنار هم (با تبدیل خودکار به منوی کشویی در تعداد زیاد) یا همیشه به صورت منوی کشویی از بالا به پایین را انتخاب کنید.')}</div>
            </div>
            <div class="sg-tab-mode-grid" role="group" aria-label="${tr('Open Documents Tabs', 'نحوه نمایش تب‌های باز')}">
              <button
                type="button"
                class="sg-theme-card sg-tab-mode-card ${app.tabDisplayMode !== 'dropdown' ? 'is-selected' : ''}"
                data-set-tab-display="auto"
                aria-pressed="${app.tabDisplayMode !== 'dropdown'}"
              >
                <div class="sg-tab-preview is-auto" aria-hidden="true">
                  <div class="sg-tab-prev-bar">
                    <span class="sg-tab-prev-pill is-active"><span class="sg-tab-prev-dot"></span><span class="sg-tab-prev-line"></span></span>
                    <span class="sg-tab-prev-pill"><span class="sg-tab-prev-dot"></span><span class="sg-tab-prev-line is-short"></span></span>
                    <span class="sg-tab-prev-pill"><span class="sg-tab-prev-dot"></span><span class="sg-tab-prev-line"></span></span>
                    <span class="sg-tab-prev-plus">+</span>
                  </div>
                  <div class="sg-tab-prev-stage">
                    <div class="sg-tab-prev-page">
                      <span class="sg-tp-ink is-accent"></span>
                      <span class="sg-tp-ink"></span>
                      <span class="sg-tp-ink is-short"></span>
                    </div>
                  </div>
                </div>
                <div class="sg-theme-foot">
                  <div class="sg-theme-meta">
                    <span class="sg-theme-name">${tr('Side-by-Side (Auto Menu)', 'کنار هم (منوی خودکار)')}</span>
                    <span class="sg-theme-caption">${tr('Tabs sit side-by-side and collapse into a pull-down menu when many are open', 'کنار هم قرار می‌گیرند و با زیاد شدن به منوی کشویی تبدیل می‌شوند')}</span>
                  </div>
                  <span class="sg-check-indicator" aria-hidden="true">${getIconSvg('check', 12)}</span>
                </div>
              </button>

              <button
                type="button"
                class="sg-theme-card sg-tab-mode-card ${app.tabDisplayMode === 'dropdown' ? 'is-selected' : ''}"
                data-set-tab-display="dropdown"
                aria-pressed="${app.tabDisplayMode === 'dropdown'}"
              >
                <div class="sg-tab-preview is-dropdown" aria-hidden="true">
                  <div class="sg-tab-prev-bar">
                    <span class="sg-tab-prev-pill is-trigger">
                      <span class="sg-tab-prev-dot"></span>
                      <span class="sg-tab-prev-line"></span>
                      <span class="sg-tab-prev-badge">4</span>
                      <span class="sg-tab-prev-chev">▾</span>
                    </span>
                    <span class="sg-tab-prev-plus">+</span>
                  </div>
                  <div class="sg-tab-prev-stage">
                    <div class="sg-tab-prev-drawer">
                      <div class="sg-tab-prev-drawer-row is-active"><span class="sg-tab-prev-dot"></span><span class="sg-tab-prev-line"></span></div>
                      <div class="sg-tab-prev-drawer-row"><span class="sg-tab-prev-dot"></span><span class="sg-tab-prev-line is-short"></span></div>
                      <div class="sg-tab-prev-drawer-row"><span class="sg-tab-prev-dot"></span><span class="sg-tab-prev-line"></span></div>
                    </div>
                    <div class="sg-tab-prev-page">
                      <span class="sg-tp-ink is-accent"></span>
                      <span class="sg-tp-ink"></span>
                    </div>
                  </div>
                </div>
                <div class="sg-theme-foot">
                  <div class="sg-theme-meta">
                    <span class="sg-theme-name">${tr('Pull-Down Menu', 'منوی کشویی (در گاراژی)')}</span>
                    <span class="sg-theme-caption">${tr('Always opens top-to-bottom as a clean pull-down list', 'همیشه به صورت منوی بازشونده از بالا به پایین نمایش داده می‌شود')}</span>
                  </div>
                  <span class="sg-check-indicator" aria-hidden="true">${getIconSvg('check', 12)}</span>
                </div>
              </button>
            </div>
          </div>

          ${renderSwitchRow({
            dataAttr: 'data-fullscreen-autohide-toggle',
            settingKey: 'fullscreen-autohide',
            checked: app.autoHideHeaderInFullscreen !== false,
            title: t('settings.autoHideFullscreen'),
            desc: t('settings.autoHideFullscreenDesc'),
            note: tr(
              'Move your cursor to the top edge of the screen—or press Esc—to reveal the header and tabs at any moment.',
              'برای نمایش مجدد نوار بالا در حالت تمام‌صفحه کافی است نشانگر ماوس را به لبه بالایی ببرید یا کلید Esc را فشار دهید.'
            ),
          })}

          <div class="sg-row" data-setting-key="window-controls">
            <div class="sg-row-body">
              <div class="sg-row-title">${tr('Window Controls (Desktop)', 'دکمه‌های پنجره (دسکتاپ)')}</div>
              <div class="sg-row-desc">${tr('Show or hide Minimize, Maximize, and Close buttons in the top bar. Auto hides them on Hyprland and tiling window managers while keeping them on Windows and standard Linux desktops.', 'نمایش یا مخفی‌سازی دکمه‌های کوچک‌کردن، بزرگ‌کردن و بستن در نوار بالا. حالت خودکار در Hyprland و مدیرپنجره‌های کاشی‌کاری آن‌ها را مخفی و در ویندوز و دسکتاپ‌های استاندارد لینوکس نمایش می‌دهد.')}</div>
            </div>
            <div class="sg-segmented" role="group" aria-label="${tr('Window Controls', 'دکمه‌های پنجره')}">
              <button
                type="button"
                class="sg-seg-btn ${(app.windowControlsMode || 'auto') === 'auto' ? 'is-active' : ''}"
                data-set-window-controls="auto"
                aria-pressed="${(app.windowControlsMode || 'auto') === 'auto'}"
              >${tr('Auto', 'خودکار')}</button>
              <button
                type="button"
                class="sg-seg-btn ${app.windowControlsMode === 'show' ? 'is-active' : ''}"
                data-set-window-controls="show"
                aria-pressed="${app.windowControlsMode === 'show'}"
              >${tr('Show', 'نمایش')}</button>
              <button
                type="button"
                class="sg-seg-btn ${app.windowControlsMode === 'hide' ? 'is-active' : ''}"
                data-set-window-controls="hide"
                aria-pressed="${app.windowControlsMode === 'hide'}"
              >${tr('Hide', 'مخفی')}</button>
            </div>
          </div>
          <div class="sg-row sg-row-stacked" data-setting-key="tool-icon-style">
            <div class="sg-row-body">
              <div class="sg-row-title">${tr('Tool Icon Style', 'سبک آیکون ابزارها')}</div>
              <div class="sg-row-desc">${tr('Choose icons for the editor toolbar. Shapes keep their live previews.', 'مجموعهٔ آیکون نوار ابزار ویرایشگر را انتخاب کنید. شکل‌ها پیش‌نمایش زندهٔ خود را حفظ می‌کنند.')}</div>
            </div>
            <div class="sg-tab-mode-grid sg-icon-style-grid" role="group" aria-label="${tr('Tool Icon Style', 'سبک آیکون ابزارها')}">
              ${TOOL_ICON_STYLES.map(style => {
                const label = {
                  colored: tr('Classic', 'کلاسیک'), legacy: tr('Filled', 'توپر'),
                  lucide: 'Lucide', ph: 'Phosphor', 'material-symbols': 'Material Symbols', tabler: 'Tabler',
                }[style];
                const selected = (app.toolIconStyle ?? 'colored') === style;
                return `
                  <button type="button" class="sg-theme-card sg-icon-style-card ${selected ? 'is-selected' : ''}"
                    data-set-icon-style="${style}" aria-pressed="${selected}">
                    <span class="sg-icon-style-preview" aria-hidden="true">
                      <span class="sg-icon-prev-capsule">
                        <span class="sg-icon-prev-btn is-active">${renderInkToolIconSvg('pen', '#6366f1', 18, 2, style)}</span>
                        <span class="sg-icon-prev-btn">${renderInkToolIconSvg('highlighter', '#e8aa13', 18, 2, style)}</span>
                        ${['eraser', 'select', 'text', 'sticky-note'].map(name =>
                          `<span class="sg-icon-prev-btn">${editorToolIcon(name, style)}</span>`).join('')}
                      </span>
                    </span>
                    <span class="sg-theme-foot">
                      <span class="sg-theme-name" dir="auto">${label}</span>
                      <span class="sg-check-indicator" aria-hidden="true">${getIconSvg('check', 12)}</span>
                    </span>
                  </button>`;
              }).join('')}
            </div>
          </div>
        </div>
      </section>
    </div>
  `;
}

/* --------------------------------------------------------------------------
 * 2. TOOLBAR
 * -------------------------------------------------------------------------- */
function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function renderToolbarTab(
  app: AppSettings,
  layout: ToolbarLayoutEntry[],
  composer?: ToolbarComposerState
): string {
  const customSlots = layout.map((l) => l.customSlot).filter((s): s is CustomToolbarSlot => Boolean(s));
  const layoutById = new Map(layout.map((entry) => [entry.id, entry]));
  const hiddenCustomSlots = layout.filter((l) => !l.visible && Boolean(l.customSlot));
  const lang = app.language === 'fa' ? 'fa' : 'en';
  const configurableSet = new Set<ToolType>(CONFIGURABLE_CUSTOM_TOOLS);
  const comp: ToolbarComposerState = {
    renamingSlotId: composer?.renamingSlotId ?? null,
    groupingSourceId: composer?.groupingSourceId ?? null,
    profileAction: composer?.profileAction ?? null,
    profileError: composer?.profileError ?? null,
    hiddenPresetsOpen: Boolean(composer?.hiddenPresetsOpen),
  };

  const profileNames = store.toolbarProfileNames;
  const activeProfileName = store.toolbarProfileName;
  const [navGroup = ['select'], ...activeGroups] = store.toolbarGroups;
  const activeToolCount = activeGroups.reduce((acc, g) => acc + g.length, 0);
  const visibleCustomCount = activeGroups
    .flat()
    .filter((id) => Boolean(layoutById.get(id)?.customSlot)).length;

  const dockOptions: { edge: 'top' | 'bottom' | 'left' | 'right'; label: string }[] = [
    { edge: 'top', label: tr('Top', 'بالا') },
    { edge: 'bottom', label: tr('Bottom', 'پایین') },
    { edge: 'left', label: tr('Left', 'چپ') },
    { edge: 'right', label: tr('Right', 'راست') },
  ];

  const getItemLabel = (id: string): string => {
    if (id === 'text-select') return tr('Text Select', 'انتخاب متن');
    const entry = layoutById.get(id);
    if (entry?.customSlot) return getCustomSlotDisplayName(entry.customSlot, customSlots);
    return getToolShortLabel((entry?.tool ?? id) as ToolType);
  };

  const renderItemIcon = (id: string, size = 15): string => {
    if (id === 'text-select') return getIconSvg('text', size);
    const entry = layoutById.get(id);
    const tool = (entry?.tool ?? id) as ToolType;
    const slot = entry?.customSlot;
    const slotColor = slot ? getSlotPrimaryColor(slot) : null;
    if (isShapeTool(tool)) {
      return renderShapeToolIconSvg(
        tool,
        slot ? store.getEffectiveShapeSettings(tool, slot.id) : store.getShapeToolSettings(tool),
        size
      );
    }
    if (tool === 'pen' || tool === 'highlighter') {
      return renderInkToolIconSvg(
        tool,
        slot
          ? (slotColor ?? undefined)
          : (tool === 'pen'
              ? store.getBuiltinToolSettings().penColor
              : store.getBuiltinToolSettings().highlighterColor),
        size,
        2,
        app.toolIconStyle
      );
    }
    return `${editorToolIcon(TOOLBAR_ICONS[tool] ?? 'pen', app.toolIconStyle, size)}${
      slotColor ? `<span class="sg-tool-color-dot" style="background:${slotColor};"></span>` : ''
    }`;
  };

  const renderGroupPickerBar = (sourceLeadId: string): string => {
    if (comp.groupingSourceId !== sourceLeadId || activeGroups.length < 2) return '';
    const targets = activeGroups.filter((g) => g[0] !== sourceLeadId);
    if (targets.length === 0) return '';
    return `
      <div class="sg-group-picker-bar" data-group-picker-for="${escapeHtml(sourceLeadId)}">
        <span class="sg-group-picker-label">${tr('Stack with:', 'گروه‌بندی با:')}</span>
        <div class="sg-group-picker-targets">
          ${targets
            .map((targetGroup) => {
              const targetLead = targetGroup[0];
              const targetName =
                targetGroup.length > 1
                  ? `${getItemLabel(targetLead)} (+${targetGroup.length - 1})`
                  : getItemLabel(targetLead);
              return `
                <button
                  type="button"
                  class="sg-group-target-btn"
                  data-toolbar-group-into="${escapeHtml(targetLead)}"
                  data-toolbar-group-source="${escapeHtml(sourceLeadId)}"
                >
                  <span class="sg-group-target-icon">${renderItemIcon(targetLead, 13)}</span>
                  <span>${escapeHtml(targetName)}</span>
                </button>
              `;
            })
            .join('')}
        </div>
        <button
          type="button"
          class="sg-order-btn sg-group-picker-close"
          data-toolbar-group-close
          title="${tr('Cancel', 'انصراف')}"
          aria-label="${tr('Close grouping picker', 'بستن پنجره گروه‌بندی')}"
        >${getIconSvg('close', 11)}</button>
      </div>
    `;
  };

  const renderActiveGroupRow = (group: string[], idx: number): string => {
    const leadId = group[0];
    const isStack = group.length > 1;
    const canGroupWithOthers = activeGroups.length >= 2;
    const isGroupingThis = comp.groupingSourceId === leadId;

    if (isStack) {
      const stackTitle = group.map((id) => getItemLabel(id)).join(' · ');
      return `
        <div class="sg-tool-row is-stack ${isGroupingThis ? 'is-grouping-source' : ''}" data-toolbar-row="${escapeHtml(leadId)}">
          <span class="sg-drag-handle" title="${tr('Drag to reorder or drop onto another tool to group', 'برای تغییر ترتیب بکشید یا روی ابزار دیگر رها کنید تا گروه شوند')}" aria-hidden="true">
            <svg width="12" height="14" viewBox="0 0 12 14" fill="currentColor"><circle cx="3.5" cy="3" r="1.2"/><circle cx="8.5" cy="3" r="1.2"/><circle cx="3.5" cy="7" r="1.2"/><circle cx="8.5" cy="7" r="1.2"/><circle cx="3.5" cy="11" r="1.2"/><circle cx="8.5" cy="11" r="1.2"/></svg>
          </span>
          <span class="sg-tool-icon is-stack-icon">
            ${renderItemIcon(leadId, 15)}
            <span class="sg-stack-count-badge">${group.length}</span>
          </span>
          <div class="sg-tool-info">
            <div class="sg-tool-name-row">
              <span class="sg-tool-name">${escapeHtml(stackTitle)}</span>
              <span class="sg-stack-pill">${tr('Group', 'گروه')}</span>
            </div>
            <div class="sg-stack-members">
              ${group
                .map((memberId) => {
                  const memberLabel = getItemLabel(memberId);
                  return `
                    <span class="sg-stack-chip">
                      <span class="sg-stack-chip-icon">${renderItemIcon(memberId, 12)}</span>
                      <span class="sg-stack-chip-name">${escapeHtml(memberLabel)}</span>
                      <button
                        type="button"
                        class="sg-stack-chip-detach"
                        data-toolbar-detach="${escapeHtml(memberId)}"
                        title="${tr('Separate from group', 'جدا کردن از گروه')}"
                        aria-label="${escapeHtml(tr(`Separate ${memberLabel}`, `جدا کردن ${memberLabel}`))}"
                      >${getIconSvg('close', 10)}</button>
                    </span>
                  `;
                })
                .join('')}
            </div>
          </div>
          <div class="sg-tool-actions">
            ${
              canGroupWithOthers
                ? `<button
                     type="button"
                     class="sg-order-btn ${isGroupingThis ? 'is-active' : ''}"
                     data-toolbar-group-toggle="${escapeHtml(leadId)}"
                     title="${tr('Merge with another tool or group', 'ادغام با ابزار یا گروه دیگر')}"
                     aria-label="${tr('Group', 'گروه‌بندی')}: ${escapeHtml(stackTitle)}"
                     aria-expanded="${isGroupingThis}"
                   >${getIconSvg('layers', 12)}</button>`
                : ''
            }
            <button
              type="button"
              class="sg-inline-btn sg-ungroup-btn"
              data-toolbar-ungroup="${escapeHtml(leadId)}"
              title="${tr('Ungroup all tools in this stack', 'باز کردن همه ابزارهای این گروه')}"
            >
              <span>${tr('Ungroup', 'باز کردن')}</span>
            </button>
            <div class="sg-order-btns">
              <button
                type="button"
                class="sg-order-btn"
                data-toolbar-up="${escapeHtml(leadId)}"
                title="${tr('Move earlier', 'انتقال به بالاتر')}"
                aria-label="${tr('Move up', 'انتقال به بالا')}: ${escapeHtml(stackTitle)}"
                ${idx === 0 ? 'disabled' : ''}
              >${getIconSvg('chevronUp', 13)}</button>
              <button
                type="button"
                class="sg-order-btn"
                data-toolbar-down="${escapeHtml(leadId)}"
                title="${tr('Move later', 'انتقال به پایین‌تر')}"
                aria-label="${tr('Move down', 'انتقال به پایین')}: ${escapeHtml(stackTitle)}"
                ${idx === activeGroups.length - 1 ? 'disabled' : ''}
              >${getIconSvg('chevronDown', 13)}</button>
            </div>
            <button
              type="button"
              class="sg-order-btn sg-tool-delete-btn"
              data-toolbar-remove-group="${escapeHtml(leadId)}"
              title="${tr('Remove entire group from toolbar', 'حذف کامل این گروه از نوار ابزار')}"
              aria-label="${tr('Remove group', 'حذف گروه')}: ${escapeHtml(stackTitle)}"
            >${getIconSvg('trash', 12)}</button>
          </div>
        </div>
        ${renderGroupPickerBar(leadId)}
      `;
    }

    const entry = layoutById.get(leadId);
    const isSelectionVariant = selectionIds.includes(leadId);
    const slot = entry?.customSlot;
    const isCustom = Boolean(slot);
    const tool = (entry?.tool ?? leadId) as ToolType;
    const displayName = getItemLabel(leadId);
    const slotSummary = slot ? formatSlotSummary(slot, lang) : '';
    const canDuplicate = !isSelectionVariant && configurableSet.has(tool);
    const isRenaming = isCustom && comp.renamingSlotId === leadId;

    return `
      <div class="sg-tool-row ${isCustom ? 'is-custom' : ''} ${isGroupingThis ? 'is-grouping-source' : ''}" data-toolbar-row="${escapeHtml(leadId)}">
        <span class="sg-drag-handle" title="${tr('Drag to reorder or drop onto another tool to group', 'برای تغییر ترتیب بکشید یا روی ابزار دیگر رها کنید تا گروه شوند')}" aria-hidden="true">
          <svg width="12" height="14" viewBox="0 0 12 14" fill="currentColor"><circle cx="3.5" cy="3" r="1.2"/><circle cx="8.5" cy="3" r="1.2"/><circle cx="3.5" cy="7" r="1.2"/><circle cx="8.5" cy="7" r="1.2"/><circle cx="3.5" cy="11" r="1.2"/><circle cx="8.5" cy="11" r="1.2"/></svg>
        </span>
        <span class="sg-tool-icon">
          ${renderItemIcon(leadId, 15)}
        </span>

        <div class="sg-tool-info">
          ${
            isRenaming
              ? `<input
                   type="text"
                   class="sg-text-input sg-tool-rename-input"
                   dir="auto"
                   data-rename-input="${escapeHtml(leadId)}"
                   maxlength="40"
                   value="${escapeHtml(slot?.label || displayName)}"
                   aria-label="${tr('Rename tool', 'تغییر نام ابزار')}"
                 />`
              : `<div class="sg-tool-name-row">
                   <span class="sg-tool-name">${escapeHtml(displayName)}</span>
                   ${isCustom ? `<span class="sg-custom-pill">${tr('Preset', 'سفارشی')}</span>` : ''}
                 </div>`
          }
          ${
            slotSummary && !isRenaming
              ? `<span class="sg-tool-meta">${escapeHtml(slotSummary)}</span>`
              : ''
          }
        </div>

        <div class="sg-tool-actions">
          ${
            canGroupWithOthers
              ? `<button
                   type="button"
                   class="sg-order-btn ${isGroupingThis ? 'is-active' : ''}"
                   data-toolbar-group-toggle="${escapeHtml(leadId)}"
                   title="${tr('Group with another tool', 'گروه‌بندی با ابزار دیگر')}"
                   aria-label="${tr('Group', 'گروه‌بندی')}: ${escapeHtml(displayName)}"
                   aria-expanded="${isGroupingThis}"
                 >${getIconSvg('layers', 12)}</button>`
              : ''
          }
          ${
            isCustom
              ? `<button
                   type="button"
                   class="sg-order-btn"
                   data-toolbar-edit="${escapeHtml(leadId)}"
                   title="${tr('Edit preset settings', 'ویرایش تنظیمات پیش‌تنظیم')}"
                   aria-label="${tr('Edit preset', 'ویرایش پیش‌تنظیم')}: ${escapeHtml(displayName)}"
                 >${getIconSvg('sliders', 12)}</button>`
              : ''
          }
          ${
            canDuplicate
              ? `<button
                   type="button"
                   class="sg-order-btn sg-tool-dup-btn"
                   data-toolbar-duplicate="${escapeHtml(leadId)}"
                   title="${tr('Add another preset copy', 'افزودن یک نسخه سفارشی دیگر')}"
                   aria-label="${tr('Duplicate', 'کپی و افزودن')}: ${escapeHtml(displayName)}"
                 >${getIconSvg('plus', 13)}</button>`
              : ''
          }
          ${
            isCustom
              ? `<button
                   type="button"
                   class="sg-order-btn"
                   data-toolbar-rename="${escapeHtml(leadId)}"
                   title="${tr('Rename preset', 'تغییر نام پیش‌تنظیم')}"
                   aria-label="${tr('Rename', 'تغییر نام')}: ${escapeHtml(displayName)}"
                 >${getIconSvg('edit', 12)}</button>`
              : ''
          }
          <div class="sg-order-btns">
            <button
              type="button"
              class="sg-order-btn"
              data-toolbar-up="${escapeHtml(leadId)}"
              title="${tr('Move earlier', 'انتقال به بالاتر')}"
              aria-label="${tr('Move up', 'انتقال به بالا')}: ${escapeHtml(displayName)}"
              ${idx === 0 ? 'disabled' : ''}
            >${getIconSvg('chevronUp', 13)}</button>
            <button
              type="button"
              class="sg-order-btn"
              data-toolbar-down="${escapeHtml(leadId)}"
              title="${tr('Move later', 'انتقال به پایین‌تر')}"
              aria-label="${tr('Move down', 'انتقال به پایین')}: ${escapeHtml(displayName)}"
              ${idx === activeGroups.length - 1 ? 'disabled' : ''}
            >${getIconSvg('chevronDown', 13)}</button>
          </div>
          <button
            type="button"
            class="sg-order-btn sg-tool-delete-btn"
            data-toolbar-remove="${escapeHtml(leadId)}"
            title="${
              isSelectionVariant
                ? tr('Return to Select menu', 'بازگرداندن به منوی انتخاب')
                : isCustom
                  ? tr('Delete custom preset', 'حذف پیش‌تنظیم سفارشی')
                  : tr('Remove from toolbar', 'حذف از نوار ابزار')
            }"
            aria-label="${tr('Remove', 'حذف')}: ${escapeHtml(displayName)}"
          >${getIconSvg('trash', 12)}</button>
        </div>
      </div>
      ${renderGroupPickerBar(leadId)}
    `;
  };

  return `
    <div class="sg-pane">
      <!-- 1. Toolbar Profiles -->
      <section class="sg-section" data-setting-key="toolbar-profiles">
        <div class="sg-section-head">
          <h3 class="sg-heading">${tr('Toolbar Profiles', 'پروفایل‌های نوار ابزار')}</h3>
          <span class="sg-meta-mono">${profileNames.length} ${
            profileNames.length === 1
              ? tr('profile', 'پروفایل')
              : tr('profiles', 'پروفایل')
          }</span>
        </div>

        <div class="sg-group sg-profiles-card">
          <div class="sg-profile-list" role="group" aria-label="${tr('Switch toolbar profile', 'تغییر پروفایل نوار ابزار')}">
            ${profileNames
              .map((name, i) => {
                const isActive = i === 0;
                return `
                  <button
                    type="button"
                    class="sg-profile-pill ${isActive ? 'is-active' : ''}"
                    data-profile-switch="${escapeHtml(name)}"
                    aria-pressed="${isActive}"
                  >
                    <span class="sg-profile-pill-icon">${getIconSvg('layers', 13)}</span>
                    <span class="sg-profile-pill-name" dir="auto">${escapeHtml(name)}</span>
                    ${isActive ? `<span class="sg-profile-pill-check">${getIconSvg('check', 12)}</span>` : ''}
                  </button>
                `;
              })
              .join('')}
          </div>

          <div class="sg-profile-actions">
            <button
              type="button"
              class="sg-inline-btn ${comp.profileAction === 'clone' ? 'is-active' : ''}"
              data-profile-op="clone"
            >
              ${getIconSvg('plus', 12)}
              <span>${tr('New Profile', 'پروفایل جدید')}</span>
            </button>
            <button
              type="button"
              class="sg-inline-btn ${comp.profileAction === 'rename' ? 'is-active' : ''}"
              data-profile-op="rename"
            >
              ${getIconSvg('edit', 12)}
              <span>${tr('Rename', 'تغییر نام')}</span>
            </button>
            <button type="button" class="sg-inline-btn" data-profile-op="import">
              ${getIconSvg('upload', 12)}
              <span>${tr('Import', 'وارد کردن')}</span>
            </button>
            <button type="button" class="sg-inline-btn" data-profile-op="export">
              ${getIconSvg('download', 12)}
              <span>${tr('Export', 'خروجی')}</span>
            </button>
            ${
              profileNames.length > 1
                ? `<button
                     type="button"
                     class="sg-inline-btn sg-inline-btn-danger ${comp.profileAction === 'delete' ? 'is-active' : ''}"
                     data-profile-op="delete"
                   >
                     ${getIconSvg('trash', 12)}
                     <span>${tr('Delete', 'حذف')}</span>
                   </button>`
                : ''
            }
          </div>

          ${
            comp.profileAction
              ? `<form class="sg-profile-inline-form" id="sg-profile-form">
                  ${
                    comp.profileAction === 'delete'
                      ? `<span class="sg-profile-confirm-text">${escapeHtml(
                          tr(
                            `Delete profile “${activeProfileName}”?`,
                            `پروفایل «${activeProfileName}» حذف شود؟`
                          )
                        )}</span>`
                      : `<input
                           type="text"
                           class="sg-text-input"
                           id="sg-profile-name-input"
                           dir="auto"
                           maxlength="60"
                           required
                           value="${comp.profileAction === 'rename' ? escapeHtml(activeProfileName) : ''}"
                           placeholder="${escapeHtml(
                             comp.profileAction === 'rename'
                               ? tr('New profile name', 'نام جدید پروفایل')
                               : tr('Name for cloned profile', 'نام پروفایل جدید')
                           )}"
                         />`
                  }
                  <div class="sg-profile-form-btns">
                    <button
                      type="submit"
                      class="${comp.profileAction === 'delete' ? 'sg-danger-btn' : 'sg-primary-btn'}"
                    >${
                      comp.profileAction === 'delete'
                        ? tr('Confirm Delete', 'تأیید حذف')
                        : tr('Save', 'ذخیره')
                    }</button>
                    <button type="button" class="sg-secondary-btn" data-profile-cancel>
                      ${tr('Cancel', 'انصراف')}
                    </button>
                  </div>
                </form>`
              : ''
          }
          ${
            comp.profileError
              ? `<div class="sg-profile-error" role="alert">${escapeHtml(comp.profileError)}</div>`
              : ''
          }
        </div>
      </section>

      <!-- 2. Dock Position Visual Diagrams -->
      <section class="sg-section" data-setting-key="toolbar-position">
        <div class="sg-section-head">
          <h3 class="sg-heading">${tr('Dock Position', 'محل قرارگیری نوار ابزار')}</h3>
          <span class="sg-meta-quiet">${
            app.toolbarDock === 'float'
              ? tr('Currently floating freely', 'هم‌اکنون شناور آزاد')
              : tr('Snap to workspace edge', 'اتصال به لبه صفحه')
          }</span>
        </div>
        <div class="sg-dock-grid">
          ${dockOptions
            .map((d) => {
              const selected = app.toolbarDock === d.edge;
              return `
                <button
                  type="button"
                  class="sg-dock-card ${selected ? 'is-selected' : ''}"
                  data-set-dock="${d.edge}"
                  aria-pressed="${selected}"
                >
                  <span class="sg-dock-frame is-${d.edge}" aria-hidden="true">
                    <span class="sg-dock-bar"></span>
                    <span class="sg-dock-page"></span>
                  </span>
                  <span class="sg-dock-label">${d.label}</span>
                </button>
              `;
            })
            .join('')}
        </div>
        ${
          app.toolbarDock === 'float'
            ? renderNote(
                tr(
                  'Toolbar is currently free-floating on the canvas. Drag its grip handle to any edge to dock it, or pick an edge above.',
                  'نوار ابزار هم‌اکنون به‌صورت شناور آزاد است؛ با کشیدن دستگیره به لبه‌ها می‌چسبد یا از گزینه‌های بالا لبه دلخواه را انتخاب کنید.'
                )
              )
            : `
              <div class="sg-group" style="margin-top: 12px;">
                ${renderSwitchRow({
                  id: 'toolbar-edge-bar-toggle',
                  settingKey: 'toolbar-edge-bar',
                  checked: Boolean(app.toolbarEdgeBar),
                  title: tr('Integrated Full-Edge Bar', 'نوار ابزار یکپارچه تمام‌لبه'),
                  desc: tr(
                    'Stretch the docked toolbar flush across the full edge of the workspace instead of floating as a capsule.',
                    'نوار ابزار متصل به لبه را به‌جای کپسول شناور، به‌صورت یک نوار کامل در تمام طول لبه صفحه قرار می‌دهد.'
                  ),
                  note: tr(
                    'You can also toggle this directly from the edge button at the end of the docked toolbar.',
                    'همچنین می‌توانید این حالت را مستقیماً از دکمه انتهای نوار ابزار تغییر دهید.'
                  ),
                })}
              </div>
            `
        }
      </section>

      <!-- 3. Tool Popover Opening Behavior -->
      <section class="sg-section" data-setting-key="toolbar-popover-trigger">
        <div class="sg-section-head">
          <h3 class="sg-heading">${tr('Tool Popover Behavior', 'باز شدن پنجره تنظیمات ابزار')}</h3>
        </div>
        <div class="sg-group">
          <div class="sg-row">
            <div class="sg-row-body">
              <div class="sg-row-title">${tr('Open Tool Popovers On', 'باز کردن تنظیمات ابزار با')}</div>
              <div class="sg-row-desc">${tr('Choose whether selecting a tool opens its color and thickness popover on double-click (distraction-free) or immediately on single-click.', 'انتخاب کنید پنجره رنگ و ضخامت ابزار با دابل‌کلیک (بدون مزاحمت حین نوشتن) باز شود یا بلافاصله با تک‌کلیک.')}</div>
            </div>
            <div class="sg-segmented" role="group" aria-label="${tr('Open Tool Popovers On', 'باز کردن تنظیمات ابزار با')}">
              <button
                type="button"
                class="sg-seg-btn ${(app.toolbarPopoverTrigger || 'double-click') === 'double-click' ? 'is-active' : ''}"
                data-set-popover-trigger="double-click"
                aria-pressed="${(app.toolbarPopoverTrigger || 'double-click') === 'double-click'}"
              >${tr('Double-Click', 'دابل‌کلیک')}</button>
              <button
                type="button"
                class="sg-seg-btn ${app.toolbarPopoverTrigger === 'single-click' ? 'is-active' : ''}"
                data-set-popover-trigger="single-click"
                aria-pressed="${app.toolbarPopoverTrigger === 'single-click'}"
              >${tr('Single-Click', 'تک‌کلیک')}</button>
            </div>
          </div>
        </div>
      </section>

      <!-- 4. Active Toolbar Tools & Groups (always open, synced with current profile) -->
      <section class="sg-section" data-setting-key="toolbar-visible-order">
        <div class="sg-section-head">
          <span class="sg-section-head-left">
            <h3 class="sg-heading">${tr('Active Toolbar Tools', 'ابزارهای فعال نوار ابزار')}</h3>
            <span class="sg-meta-mono">${activeToolCount} ${tr('active', 'فعال')}${
              visibleCustomCount > 0 ? ` · ${visibleCustomCount} ${tr('preset', 'سفارشی')}` : ''
            }</span>
          </span>
          <div class="sg-section-head-actions">
            <button
              type="button"
              class="sg-toolbar-add-btn"
              data-open-tool-library
              data-setting-key="toolbar-custom-tool"
              aria-haspopup="dialog"
              aria-expanded="false"
              title="${tr('Add tool or custom preset', 'افزودن ابزار یا پیش‌تنظیم سفارشی')}"
              aria-label="${tr('Add tool', 'افزودن ابزار')}"
            >
              ${getIconSvg('plus', 15)}
            </button>
            <button type="button" id="toolbar-layout-reset-btn" class="sg-inline-btn">
              ${getIconSvg('rotate', 12)}
              <span>${tr('Reset Profile', 'بازنشانی پروفایل')}</span>
            </button>
          </div>
        </div>

        <div class="sg-group sg-toolbar-group">
          <div class="sg-pinned-nav-strip">
            <span class="sg-pinned-label">
              ${getIconSvg('pin', 12)}
              <span>${tr('Always Pinned', 'همیشه ثابت')}</span>
            </span>
            <div class="sg-pinned-chips">
              <span class="sg-pinned-chip">
                ${getIconSvg('hand', 13)}
                <span>${escapeHtml(getToolShortLabel('hand'))}</span>
              </span>
              <span class="sg-pinned-chip">
                ${getIconSvg('select', 13)}
                <span>${escapeHtml(getToolShortLabel('select'))}</span>
              </span>
              ${navGroup
                .slice(1)
                .map((id) => {
                  const memberLabel = getItemLabel(id);
                  return `
                    <span class="sg-stack-chip">
                      <span class="sg-stack-chip-icon">${renderItemIcon(id, 12)}</span>
                      <span class="sg-stack-chip-name">${escapeHtml(memberLabel)}</span>
                      <button
                        type="button"
                        class="sg-stack-chip-detach"
                        data-toolbar-detach="${escapeHtml(id)}"
                        title="${tr('Pull out onto toolbar', 'جداسازی و نمایش روی نوار ابزار')}"
                        aria-label="${escapeHtml(tr(`Pull ${memberLabel} onto toolbar`, `جدا کردن ${memberLabel}`))}"
                      >${getIconSvg('plus', 10)}</button>
                    </span>
                  `;
                })
                .join('')}
            </div>
            ${
              activeGroups.length >= 2
                ? `<span class="sg-pinned-hint">${tr('Drop a tool onto another to group', 'برای گروه‌بندی، ابزار را روی ابزار دیگر رها کنید')}</span>`
                : ''
            }
          </div>

          <div id="toolbar-list">
            ${
              activeGroups.length === 0
                ? `<div class="sg-toolbar-empty">
                     <p class="sg-toolbar-empty-title">${tr('Clean minimal toolbar', 'نوار ابزار خلوت و مینیمال')}</p>
                     <p class="sg-toolbar-empty-desc">${tr(
                       'Only Hand and Select are pinned on this profile. Click + to open the Tool Library and add your favorites.',
                       'در این پروفایل فقط ابزارهای دست و انتخاب ثابت هستند. برای افزودن ابزارهای دلخواه روی دکمه + بزنید.'
                     )}</p>
                     <button type="button" class="sg-toolbar-empty-add" data-open-tool-library>
                       ${getIconSvg('plus', 14)}
                       <span>${tr('Add Tools', 'افزودن ابزارها')}</span>
                     </button>
                   </div>`
                : activeGroups.map((group, idx) => renderActiveGroupRow(group, idx)).join('')
            }
          </div>
        </div>

        ${
          hiddenCustomSlots.length > 0
            ? `<div class="sg-hidden-presets-wrap">
                 <button
                   type="button"
                   class="sg-hidden-presets-toggle ${comp.hiddenPresetsOpen ? 'is-open' : ''}"
                   data-toggle-hidden-presets
                   aria-expanded="${comp.hiddenPresetsOpen}"
                 >
                   <span>${tr('Hidden Custom Presets', 'پیش‌تنظیم‌های سفارشی مخفی')} (${hiddenCustomSlots.length})</span>
                   ${getIconSvg('chevronDown', 14)}
                 </button>
                 ${
                   comp.hiddenPresetsOpen
                     ? `<div class="sg-group sg-hidden-presets-list">
                          ${hiddenCustomSlots
                            .map((item) => {
                              const slot = item.customSlot!;
                              const displayName = getCustomSlotDisplayName(slot, customSlots);
                              const summary = formatSlotSummary(slot, lang);
                              return `
                                <div class="sg-tool-row is-dimmed is-custom">
                                  <span class="sg-tool-icon">${renderItemIcon(item.id, 15)}</span>
                                  <div class="sg-tool-info">
                                    <span class="sg-tool-name">${escapeHtml(displayName)}</span>
                                    ${summary ? `<span class="sg-tool-meta">${escapeHtml(summary)}</span>` : ''}
                                  </div>
                                  <div class="sg-tool-actions">
                                    <button
                                      type="button"
                                      class="sg-inline-btn"
                                      data-toolbar-restore="${escapeHtml(item.id)}"
                                    >
                                      ${getIconSvg('plus', 12)}
                                      <span>${tr('Restore', 'بازگردانی')}</span>
                                    </button>
                                    <button
                                      type="button"
                                      class="sg-order-btn sg-tool-delete-btn"
                                      data-toolbar-delete="${escapeHtml(item.id)}"
                                      title="${tr('Delete permanently', 'حذف دائمی')}"
                                    >${getIconSvg('trash', 12)}</button>
                                  </div>
                                </div>
                              `;
                            })
                            .join('')}
                        </div>`
                     : ''
                 }
               </div>`
            : ''
        }
      </section>
    </div>
  `;
}

/* --------------------------------------------------------------------------
 * 3. PEN & INPUT
 * -------------------------------------------------------------------------- */
function renderInputTab(tools: ToolSettings): string {
  const pressureEnabled = tools.highlighterPressureEnabled !== false;
  const currentCurve = tools.pressureCurve || 'linear';
  const currentStrength = tools.pressureStrength || 'balanced';
  const currentSmoothing = tools.strokeSmoothing || 'subtle';

  const curves: {
    id: ToolSettings['pressureCurve'];
    label: string;
    caption: string;
    path: string;
  }[] = [
    {
      id: 'linear',
      label: tr('Linear', 'خطی'),
      caption: tr('True 1:1 response', 'پاسخ‌دهی ۱ به ۱'),
      path: 'M 4 32 L 52 4',
    },
    {
      id: 'soft',
      label: tr('Soft', 'نرم'),
      caption: tr('Light hand touch', 'مناسب فشار ملایم'),
      path: 'M 4 32 Q 14 8 52 4',
    },
    {
      id: 'firm',
      label: tr('Firm', 'سفت'),
      caption: tr('Controlled & bold', 'کنترل بالا و خوشنویسی'),
      path: 'M 4 32 Q 40 28 52 4',
    },
    {
      id: 'exponential',
      label: tr('Exponential', 'نمایی'),
      caption: tr('Dramatic contrast', 'تفاوت شدید ضخامت'),
      path: 'M 4 32 C 30 32 46 24 52 4',
    },
  ];

  const strengths: {
    id: ToolSettings['pressureStrength'];
    label: string;
    range: string;
    strokePath: string;
  }[] = [
    {
      id: 'light',
      label: tr('Subtle', 'ملایم'),
      range: '0.6× – 1.4×',
      strokePath: 'M 6 12 C 28 10 56 10 84 11 C 56 15 28 15 6 14 Z',
    },
    {
      id: 'balanced',
      label: tr('Balanced', 'متعادل'),
      range: '0.3× – 1.8×',
      strokePath: 'M 6 12 C 30 8 58 7 84 11 C 58 17 30 16 6 13 Z',
    },
    {
      id: 'strong',
      label: tr('Dramatic', 'قوی'),
      range: '0.1× – 2.4×',
      strokePath: 'M 6 12.2 C 30 5.5 60 4 84 11.5 C 60 20 30 18.5 6 12.8 Z',
    },
  ];

  const smoothingOptions: { id: ToolSettings['strokeSmoothing']; label: string }[] = [
    { id: 'none', label: tr('None', 'خاموش') },
    { id: 'subtle', label: tr('Subtle', 'ملایم') },
    { id: 'medium', label: tr('Medium', 'متوسط') },
    { id: 'high', label: tr('High', 'زیاد') },
  ];

  return `
    <div class="sg-pane">
      <!-- Pressure Switches -->
      <section class="sg-section">
        <div class="sg-section-head">
          <h3 class="sg-heading">${tr('Pressure Dynamics', 'پویایی و حساسیت به فشار')}</h3>
        </div>
        <div class="sg-group">
          ${renderSwitchRow({
            id: 'highlighter-pressure-toggle',
            settingKey: 'pressure-sensitivity',
            checked: pressureEnabled,
            title: tr('Highlighter Pressure Sensitivity', 'حساسیت هایلایتر به فشار'),
            desc: tr(
              'Press harder for a wider highlight. Turn off for a fixed width.',
              'با فشار بیشتر، رد هایلایتر پهن‌تر می‌شود. برای ضخامت ثابت این گزینه را خاموش کنید.'
            ),
            note: tr(
              'For handwriting, choose Pressure in the pen panel. The curve and strength below apply to both tools.',
              'برای دست‌نویس، حالت فشاری را در پنل قلم انتخاب کنید. منحنی و شدت فشار برای هر دو ابزار مشترک‌اند.'
            ),
          })}

          ${renderSwitchRow({
            id: 'mouse-pressure-toggle',
            settingKey: 'mouse-pressure',
            checked: !!tools.mousePressureSimulation,
            title: tr('Simulate Pressure with Pointer Speed', 'شبیه‌سازی فشار با سرعت حرکت ماوس'),
            desc: tr(
              'Emulate fountain-pen taper from cursor velocity when drawing with a mouse or trackpad.',
              'شبیه‌سازی ظرافت قلم بر اساس سرعت حرکت دست هنگام نوشتن با ماوس یا تاچ‌پد.'
            ),
            note: tr(
              'Faster strokes taper thinner while slower strokes thicken. Automatically ignored whenever a real pressure-sensitive stylus is detected.',
              'حرکت سریع‌تر خط را نازک‌تر و حرکت آرام‌تر آن را ضخیم‌تر می‌کند. در صورت اتصال قلم نوری واقعی، به‌طور خودکار از فشار واقعی قلم استفاده می‌شود.'
            ),
          })}
        </div>
      </section>

      <!-- Visual Pressure Curve Picker -->
      <section class="sg-section" data-setting-key="pressure-curve">
        <div class="sg-section-head">
          <h3 class="sg-heading">${tr('Pressure Response Curve', 'منحنی پاسخ‌دهی فشار')}</h3>
          <span class="sg-meta-quiet">${tr('Force → stroke width mapping', 'تبدیل فشار به ضخامت')}</span>
        </div>
        <div class="sg-curve-grid">
          ${curves
            .map((c) => {
              const selected = currentCurve === c.id;
              return `
                <button
                  type="button"
                  class="sg-curve-card ${selected ? 'is-selected' : ''}"
                  data-set-curve="${c.id}"
                  aria-pressed="${selected}"
                >
                  <svg class="sg-curve-svg" viewBox="0 0 56 36" fill="none" aria-hidden="true">
                    <line x1="4" y1="32" x2="52" y2="32" class="sg-curve-axis" />
                    <line x1="4" y1="4" x2="4" y2="32" class="sg-curve-axis" />
                    <line x1="4" y1="18" x2="52" y2="18" class="sg-curve-gridline" />
                    <line x1="28" y1="4" x2="28" y2="32" class="sg-curve-gridline" />
                    <path d="${c.path}" class="sg-curve-line" />
                    <path d="${c.path}" class="sg-curve-trace" pathLength="1" />
                    <circle cx="52" cy="4" r="2.2" class="sg-curve-end" />
                  </svg>
                  <span class="sg-curve-name">${c.label}</span>
                  <span class="sg-curve-cap">${c.caption}</span>
                </button>
              `;
            })
            .join('')}
        </div>
      </section>

      <!-- Dynamic Thickness Range -->
      <section class="sg-section" data-setting-key="pressure-strength">
        <div class="sg-section-head">
          <h3 class="sg-heading">${tr('Pressure Thickness Range', 'دامنه تغییر ضخامت با فشار')}</h3>
        </div>
        <div class="sg-taper-grid">
          ${strengths
            .map((s) => {
              const selected = currentStrength === s.id;
              return `
                <button
                  type="button"
                  class="sg-taper-card ${selected ? 'is-selected' : ''}"
                  data-set-pressure-strength="${s.id}"
                  aria-pressed="${selected}"
                >
                  <svg class="sg-taper-svg" viewBox="0 0 90 24" aria-hidden="true">
                    <path d="${s.strokePath}" class="sg-taper-path" />
                  </svg>
                  <div class="sg-taper-meta">
                    <span class="sg-taper-name">${s.label}</span>
                    <span class="sg-taper-range">${s.range}</span>
                  </div>
                </button>
              `;
            })
            .join('')}
        </div>
      </section>

      <!-- Stabilization & Stylus Hardware -->
      <section class="sg-section">
        <div class="sg-section-head">
          <h3 class="sg-heading">${tr('Stabilization & Stylus Hardware', 'لرزش‌گیر دست‌خط و سخت‌افزار قلم')}</h3>
        </div>
        <div class="sg-group">
          <div class="sg-row sg-row-stacked" data-setting-key="stroke-smoothing">
            <div class="sg-row-top-split">
              <div class="sg-row-body">
                <div class="sg-row-title">${tr('Stroke Smoothing', 'نرم‌سازی و لرزش‌گیر دست‌خط')}</div>
                <div class="sg-row-desc">${tr('Filter micro-jitter while keeping live ink faithful to your hand.', 'حذف لرزش‌های ریز دست هنگام نوشتن بدون تغییر فرم اصلی خط.')}</div>
              </div>
              <div class="sg-segmented" role="group" aria-label="${tr('Stroke Smoothing', 'نرم‌سازی دست‌خط')}">
                ${smoothingOptions
                  .map(
                    (opt) => `
                  <button
                    type="button"
                    class="sg-seg-btn ${currentSmoothing === opt.id ? 'is-active' : ''}"
                    data-set-smoothing="${opt.id}"
                    aria-pressed="${currentSmoothing === opt.id}"
                  >${opt.label}</button>
                `
                  )
                  .join('')}
              </div>
            </div>
            ${renderNote(
              tr(
                'None captures raw 1:1 pointer coordinates with zero filtering. Subtle and Medium gently dampen hand tremor without altering where your stroke ends.',
                'حالت «خاموش» نقاط ورودی قلم را بدون هیچ فیلتری ثبت می‌کند. حالت‌های «ملایم» و «متوسط» لرزش دست را می‌گیرند بدون آنکه انتهای خط شما را تغییر دهند.'
              )
            )}
          </div>

          ${renderSwitchRow({
            id: 'touch-pan-toggle',
            settingKey: 'touch-pan',
            checked: tools.touchPanEnabled !== false,
            title: tr('Finger Touch Pans Page (Stylus Draws)', 'جابه‌جایی صفحه با انگشت (نوشتن با قلم)'),
            desc: tr(
              'Drag with one finger to pan and scroll smoothly, pinch with two fingers to zoom, and write exclusively with your stylus or mouse.',
              'کشیدن با یک انگشت صفحه را جابه‌جا می‌کند، پینچ دو انگشتی بزرگ‌نمایی انجام می‌دهد و نوشتن با قلم نوری یا ماوس انجام می‌شود.'
            ),
            note: tr(
              'Ideal for Surface and touchscreen tablets. Turn this off if you want to draw directly with your finger.',
              'ایده‌آل برای سرفس و تبلت‌های لمسی. اگر می‌خواهید مستقیماً با انگشت خود نقاشی یا یادداشت کنید این گزینه را خاموش کنید.'
            ),
          })}

          ${renderSwitchRow({
            id: 'palm-toggle',
            settingKey: 'palm-rejection',
            checked: !!tools.palmRejectionEnabled,
            title: tr('Intelligent Palm Rejection', 'تشخیص هوشمند کف دست (Palm Rejection)'),
            desc: tr(
              'Ignores accidental wrist and palm touches while writing with an active stylus.',
              'نادیده گرفتن برخورد تصادفی مچ و کف دست با نمایشگر هنگام نوشتن با قلم نوری.'
            ),
            note: tr(
              'Recommended for tablets and 2-in-1 touchscreens. Only disable this if you intentionally draw with your finger while holding a stylus.',
              'برای تبلت‌ها و لپ‌تاپ‌های لمسی بسیار توصیه می‌شود. فقط در صورتی خاموش کنید که بخواهید هم‌زمان با انگشت و قلم طراحی کنید.'
            ),
          })}

          ${renderSwitchRow({
            id: 'inverted-eraser-toggle',
            settingKey: 'inverted-eraser',
            checked: tools.stylusInvertedEraserEnabled !== false,
            title: tr('Stylus Inverted Tip & Barrel Eraser', 'پاک‌کن خودکار با دکمه یا تهِ قلم نوری'),
            desc: tr(
              'Automatically switches to the eraser when using your stylus eraser button or tail end.',
              'فعال شدن خودکار پاک‌کن هنگام فشردن دکمه پاک‌کن روی بدنه قلم یا استفاده از سرِ پشتی آن.'
            ),
            note: tr(
              'Your previous drawing tool is restored immediately once you release the stylus eraser button or flip the pen back.',
              'به‌محض رها کردن دکمه پاک‌کن یا برگرداندن قلم، ابزار قبلی شما به‌طور خودکار برمی‌گردد.'
            ),
          })}

          <div class="sg-row sg-row-stacked" data-setting-key="spacebar-action">
            <div class="sg-row-top-split">
              <div class="sg-row-body">
                <div class="sg-row-title">${tr('Spacebar Quick Action', 'عملکرد سریع کلید Space')}</div>
                <div class="sg-row-desc">${tr('Choose whether pressing Space toggles Hand (Pan) ↔ previous tool or holds Hand pan.', 'انتخاب کنید زدن کلید Space ابزار دست (Pan) را با ابزار قبلی جابه‌جا کند یا فقط هنگام نگه‌داشتن فعال شود.')}</div>
              </div>
              <div class="sg-segmented" role="group" aria-label="${tr('Spacebar Quick Action', 'عملکرد سریع کلید Space')}">
                <button
                  type="button"
                  class="sg-seg-btn ${tools.spacebarBehavior !== 'hold-hand' ? 'is-active' : ''}"
                  data-set-spacebar="toggle-pan"
                  aria-pressed="${tools.spacebarBehavior !== 'hold-hand'}"
                >${tr('Toggle Pan', 'تاگل Pan')}</button>
                <button
                  type="button"
                  class="sg-seg-btn ${tools.spacebarBehavior === 'hold-hand' ? 'is-active' : ''}"
                  data-set-spacebar="hold-hand"
                  aria-pressed="${tools.spacebarBehavior === 'hold-hand'}"
                >${tr('Hold to Pan', 'نگه‌داشتن (موقت)')}</button>
              </div>
            </div>
            ${renderNote(
              tr(
                'In Toggle Pan mode, tap Space once to switch to the Hand (Pan) tool and tap Space again to return to whatever tool you were using before.',
                'در حالت «تاگل Pan»، با یک بار زدن Space به ابزار دست (جابه‌جایی صفحه) می‌روید و با زدن دوباره Space دقیقاً به ابزار قبلی خود برمی‌گردید.'
              )
            )}
          </div>
        </div>
      </section>
    </div>
  `;
}

/* --------------------------------------------------------------------------
 * 4. KEYBOARD SHORTCUTS
 * -------------------------------------------------------------------------- */
function renderShortcutsTab(
  bindings: Record<ShortcutAction, string>,
  tools?: ToolSettings,
  toolbarLayout: ToolbarLayoutEntry[] = []
): string {
  const formatKeycap = (raw: string) => formatShortcutKeyLabel(raw);

  const visibleTools = toolbarLayout.filter((item) => item.visible);

  const renderRow = (action: ShortcutAction, idx: number) => {
    const raw = bindings[action] || '';
    const keyLabel = formatKeycap(raw);
    const isSpace = raw === 'space';
    const isCombo = raw.includes('+');
    const slotTitle = getShortcutActionLabel(action, tools ? (document.documentElement.dir === 'rtl' ? 'fa' : 'en') : 'en');
    const item = visibleTools[idx];
    const iconName = item ? (TOOLBAR_ICONS[item.tool] ?? 'pen') : 'pen';
    const itemLabel = item
      ? item.customSlot
        ? getCustomSlotDisplayName(item.customSlot)
        : getToolShortLabel(item.tool)
      : tr('Empty toolbar slot', 'اسلات خالی نوار ابزار');
    return `
      <button type="button" class="sc-row" data-rebind="${action}" aria-label="${slotTitle} — ${itemLabel} (${keyLabel})">
        <span class="sc-row-icon">${getIconSvg(iconName, 15)}</span>
        <span class="sc-row-info">
          <span class="sc-row-title">${slotTitle}</span>
          <span class="sc-row-desc">${itemLabel}</span>
        </span>
        <span class="sc-row-key">
          <kbd class="sc-keycap ${isSpace || isCombo ? 'is-wide' : ''}">${keyLabel}</kbd>
        </span>
      </button>`;
  };

  const renderCommandRow = (action: ShortcutAction) => {
    const raw = bindings[action] || '';
    const keyLabel = formatKeycap(raw);
    const isPrev = action === 'prevTab';
    const lang = document.documentElement.dir === 'rtl' ? 'fa' : 'en';
    const title = getShortcutActionLabel(action, lang);
    const isHistory = action === 'undo' || action === 'redo' || action === 'redoAlt';
    const icon = isHistory ? (action === 'undo' ? 'undo' : 'redo') : (isPrev ? 'arrowLeft' : 'arrowRight');
    const desc = isHistory
      ? (action === 'undo' ? tr('Undo the last edit', 'بازگرداندن آخرین ویرایش') : tr('Reapply an undone edit', 'انجام دوبارهٔ ویرایش'))
      : isPrev
      ? tr('Switch to the previous open document tab', 'رفتن به تب پی‌دی‌اف قبلی')
      : tr('Switch to the next open document tab', 'رفتن به تب پی‌دی‌اف بعدی');
    return `
      <button type="button" class="sc-row" data-rebind="${action}" aria-label="${title} — ${desc} (${keyLabel})">
        <span class="sc-row-icon">${getIconSvg(icon, 15)}</span>
        <span class="sc-row-info">
          <span class="sc-row-title">${title}</span>
          <span class="sc-row-desc">${desc}</span>
        </span>
        <span class="sc-row-key">
          <kbd class="sc-keycap ${raw.includes('+') ? 'is-wide' : ''}">${keyLabel}</kbd>
        </span>
      </button>`;
  };

  const isHoldHand = tools?.spacebarBehavior === 'hold-hand';
  const systemHints = [
    { labelEn: 'Next / Previous PDF Tab', labelFa: 'تب پی‌دی‌اف بعدی / قبلی', keys: ['Ctrl + Tab', 'Ctrl + Shift + Tab'] },
    { labelEn: 'Print Document', labelFa: 'چاپ سند', keys: ['Ctrl + P'] },
    { labelEn: 'Lock Aspect Ratio', labelFa: 'حفظ تناسب اندازه', keys: ['Shift + Drag'] },
    isHoldHand
      ? { labelEn: 'Temporary Hand Pan', labelFa: 'جابه‌جایی موقت صفحه', keys: ['Space (Hold)'] }
      : { labelEn: 'Toggle Pan ↔ Previous Tool', labelFa: 'جابه‌جایی دست (Pan) ↔ ابزار قبلی', keys: ['Space'] },
  ];

  return `
    <div class="sg-pane sc-root">
      <div class="sg-section-head">
        <span class="sg-meta-quiet">${tr('All changes save immediately to your local profile.', 'تمام تغییرات بلافاصله ذخیره می‌شوند.')}</span>
        <button type="button" id="shortcuts-reset-btn" class="sg-inline-btn">
          ${getIconSvg('rotate', 12)}
          <span>${tr('Reset to Defaults', 'بازنشانی پیش‌فرض')}</span>
        </button>
      </div>

      <div class="sc-conflict-banner" id="shortcut-conflict" role="status" aria-live="polite"></div>

      <div class="sc-groups" id="shortcut-rows">
        <section class="sc-group" data-setting-key="shortcuts-tools">
          <div class="sc-group-header">
            <span class="sc-group-icon">${getIconSvg('pen', 13)}</span>
            <span class="sc-group-title">${tr('Toolbar Tools (By Order)', 'ابزارهای نوار ابزار (به ترتیب)')}</span>
          </div>
          <div class="sc-grid">
            ${TOOL_SLOT_SHORTCUT_ACTIONS.map((action, idx) => renderRow(action, idx)).join('')}
          </div>
        </section>

        <section class="sc-group" data-setting-key="shortcuts-history">
          <div class="sc-group-header">
            <span class="sc-group-icon">${getIconSvg('undo', 13)}</span>
            <span class="sc-group-title">${tr('Undo and Redo', 'واگرد و ازنو')}</span>
          </div>
          <div class="sc-grid">${HISTORY_SHORTCUT_ACTIONS.map(renderCommandRow).join('')}</div>
        </section>

        <section class="sc-group" data-setting-key="shortcuts-tabs">
          <div class="sc-group-header">
            <span class="sc-group-icon">${getIconSvg('bookOpen', 13)}</span>
            <span class="sc-group-title">${tr('Open Document Tabs', 'تب‌های باز شده')}</span>
          </div>
          <div class="sc-grid">
            ${TAB_SHORTCUT_ACTIONS.map((action) => renderCommandRow(action)).join('')}
          </div>
        </section>

        <section class="sc-group sc-group-ref" data-setting-key="shortcuts-actions">
          <div class="sc-group-header">
            <span class="sc-group-icon">${getIconSvg('command', 13)}</span>
            <span class="sc-group-title">${tr('Built-in Editor Controls', 'میانبرهای ثابت ویرایشگر')}</span>
          </div>
          <div class="sc-ref-list">
            ${systemHints
              .map(
                (h) => `
              <div class="sc-ref-item">
                <span class="sc-ref-label">${tr(h.labelEn, h.labelFa)}</span>
                <span class="sc-ref-keys">
                  ${h.keys.map((k) => `<kbd class="sc-keycap is-static">${k}</kbd>`).join('')}
                </span>
              </div>
            `
              )
              .join('')}
          </div>
        </section>
      </div>
    </div>
  `;
}

/* --------------------------------------------------------------------------
 * 5. VIEWER & READING
 * -------------------------------------------------------------------------- */
function renderViewerTab(app: AppSettings): string {
  const viewModes: {
    id: AppSettings['defaultViewMode'];
    label: string;
    caption: string;
  }[] = [
    {
      id: 'continuous',
      label: tr('Continuous', 'پیوسته'),
      caption: tr('Seamless vertical stream', 'پیمایش عمودی پشت‌سرهم'),
    },
    {
      id: 'single',
      label: tr('Single Page', 'تک‌صفحه‌ای'),
      caption: tr('Focused one-page view', 'تمرکز روی یک برگه'),
    },
    {
      id: 'two-page',
      label: tr('Book Spread', 'دوصفحه‌ای'),
      caption: tr('Facing two-page spread', 'نمایش روبه‌رو مانند کتاب'),
    },
  ];

  const zoomOptions: { id: AppSettings['defaultZoomMode']; label: string }[] = [
    { id: 'fitWidth', label: tr('Fit Width', 'عرض صفحه') },
    { id: 'fitPage', label: tr('Fit Page', 'کل صفحه') },
    { id: '100%', label: '100%' },
    { id: '125%', label: '125%' },
    { id: '150%', label: '150%' },
  ];

  const detectedOs = detectUserOs();
  const osBadgeLabel =
    detectedOs === 'linux'
      ? 'Linux'
      : detectedOs === 'windows'
        ? 'Windows'
        : tr('Unknown OS', 'سیستم‌عامل نامشخص');

  const defaultPdfDesc =
    detectedOs === 'linux'
      ? tr(
          'Registers veditor and its app icon with your Linux desktop (XDG MIME) so double-clicking PDFs or using “Open With” opens them directly in veditor.',
          'ودیتور و آیکون آن را در سیستم لینوکس (XDG MIME) ثبت می‌کند تا باز کردن PDFها و گزینه Open With مستقیماً با ودیتور انجام شود.'
        )
      : detectedOs === 'windows'
        ? tr(
            'Registers veditor for .pdf files and opens Windows Default Apps so you can confirm it as your primary PDF editor.',
            'ودیتور را برای فایل‌های PDF ثبت کرده و بخش برنامه‌های پیش‌فرض ویندوز را برای تأیید نهایی باز می‌کند.'
          )
        : tr(
            'Install the veditor desktop app to register it as your operating system’s default PDF editor.',
            'برای ثبت ودیتور به‌عنوان ویرایشگر پیش‌فرض PDF سیستم‌عامل، نسخه دسکتاپ را نصب کنید.'
          );

  return `
    <div class="sg-pane">
      <!-- OS Default PDF Opener -->
      <section class="sg-section" data-setting-key="default-pdf-opener">
        <div class="sg-section-head">
          <h3 class="sg-heading">${tr('Default PDF Opener', 'برنامه پیش‌فرض باز کردن PDF')}</h3>
          <span class="sg-meta-mono">${osBadgeLabel}</span>
        </div>
        <div class="sg-group">
          <div class="sg-row sg-row-stacked">
            <div class="sg-default-pdf-row">
              <div class="sg-row-body">
                <div class="sg-row-title">${tr('Use veditor as your primary PDF editor', 'تنظیم ودیتور به‌عنوان ویرایشگر اصلی PDF')}</div>
                <div class="sg-row-desc">${defaultPdfDesc}</div>
              </div>
              <button type="button" id="set-default-pdf-btn" class="secondary-btn sg-default-pdf-btn">
                ${getIconSvg('fileText', 14)}
                <span>${tr('Set as Default PDF Opener', 'تنظیم به‌عنوان پیش‌فرض PDF')}</span>
              </button>
            </div>
            <div id="default-pdf-status" class="about-update-status" aria-live="polite"></div>
          </div>
        </div>
      </section>

      <!-- Page Flow Visual Cards -->
      <section class="sg-section" data-setting-key="page-layout">
        <div class="sg-section-head">
          <h3 class="sg-heading">${tr('Default Page Layout', 'چیدمان پیش‌فرض صفحات')}</h3>
        </div>
        <div class="sg-viewmode-grid">
          ${viewModes
            .map((m) => {
              const selected = (app.defaultViewMode || 'continuous') === m.id;
              return `
                <button
                  type="button"
                  class="sg-viewmode-card ${selected ? 'is-selected' : ''}"
                  data-set-view-mode="${m.id}"
                  aria-pressed="${selected}"
                >
                  <span class="sg-vm-diagram is-${m.id}" aria-hidden="true">
                    ${
                      m.id === 'continuous'
                        ? '<span class="sg-vm-sheet"></span><span class="sg-vm-sheet is-peek"></span>'
                        : m.id === 'single'
                        ? '<span class="sg-vm-sheet is-solo"></span>'
                        : '<span class="sg-vm-spread"><span class="sg-vm-sheet"></span><span class="sg-vm-sheet"></span></span>'
                    }
                  </span>
                  <span class="sg-vm-title">${m.label}</span>
                  <span class="sg-vm-cap">${m.caption}</span>
                </button>
              `;
            })
            .join('')}
        </div>
      </section>

      <!-- Opening Zoom Preset -->
      <section class="sg-section" data-setting-key="default-zoom">
        <div class="sg-section-head">
          <h3 class="sg-heading">${tr('Opening Zoom Level', 'بزرگ‌نمایی پیش‌فرض')}</h3>
        </div>
        <div class="sg-group">
          <div class="sg-row sg-row-stacked">
            <div class="sg-row-body">
              <div class="sg-row-title">${tr('Default Zoom Preset', 'مقیاس اولیه هنگام باز کردن سند')}</div>
              <div class="sg-row-desc">${tr('Applied immediately to the active document and used whenever new files open.', 'بلافاصله روی سند فعلی اعمال می‌شود و پیش‌فرض فایل‌های جدید خواهد بود.')}</div>
            </div>
            <div class="sg-segmented is-full" role="group" aria-label="${tr('Default Zoom Level', 'بزرگ‌نمایی پیش‌فرض')}">
              ${zoomOptions
                .map(
                  (z) => `
                <button
                  type="button"
                  class="sg-seg-btn sg-seg-mono ${(app.defaultZoomMode || 'fitWidth') === z.id ? 'is-active' : ''}"
                  data-set-zoom-preset="${z.id}"
                  aria-pressed="${(app.defaultZoomMode || 'fitWidth') === z.id}"
                >${z.label}</button>
              `
                )
                .join('')}
            </div>
          </div>
        </div>
      </section>

      <!-- Reading Comfort Switches -->
      <section class="sg-section">
        <div class="sg-section-head">
          <h3 class="sg-heading">${tr('Reading Comfort & Fullscreen', 'راحتی مطالعه و تمام‌صفحه')}</h3>
        </div>
        <div class="sg-group">
          ${renderSwitchRow({
            dataAttr: 'data-fullscreen-autohide-toggle',
            settingKey: 'viewer-fullscreen-autohide',
            checked: app.autoHideHeaderInFullscreen !== false,
            title: t('settings.autoHideFullscreen'),
            desc: t('settings.autoHideFullscreenDesc'),
            note: tr(
              'Hover near the top edge of your screen—or press Esc—to temporarily reveal the navigation bar without leaving fullscreen.',
              'با بردن نشانگر ماوس به لبه بالای صفحه یا زدن کلید Esc، نوار بالا بدون خروج از حالت تمام‌صفحه نمایش داده می‌شود.'
            ),
          })}

          ${renderSwitchRow({
            id: 'shadows-toggle',
            settingKey: 'page-shadows',
            checked: app.showPageShadows !== false,
            title: tr('Realistic Page Drop Shadows', 'سایه طبیعی دور صفحات'),
            desc: tr(
              'Renders soft depth elevation around each PDF page sheet.',
              'نمایش سایه نرم در اطراف هر برگه برای تفکیک بهتر از پس‌زمینه.'
            ),
            note: tr(
              'Improves visual contrast between paper and canvas. Turning shadows off can save battery and reduce GPU load on older laptops.',
              'تفکیک بصری برگه‌ها را بهتر می‌کند. خاموش کردن آن می‌تواند مصرف باتری و فشار گرافیکی را در دستگاه‌های قدیمی‌تر کاهش دهد.'
            ),
          })}

          ${renderSwitchRow({
            id: 'smooth-scroll-toggle',
            settingKey: 'smooth-scroll',
            checked: app.smoothScroll !== false,
            title: tr('Smooth Scrolling Dynamics', 'پیمایش نرم هنگام پرش بین صفحات'),
            desc: tr(
              'Applies fluid easing when jumping to pages from thumbnails, bookmarks, or search.',
              'حرکت نرم و پیوسته هنگام پرش به صفحات از طریق فهرست، نشانک‌ها یا جستجو.'
            ),
            note: tr(
              'Applies only to programmatic page jumps—regular mouse wheel and trackpad scrolling always stays direct and instantaneous.',
              'فقط برای پرش خودکار به صفحات اعمال می‌شود؛ اسکرول مستقیم با ماوس یا تاچ‌پد همیشه بدون تأخیر و آنی باقی می‌ماند.'
            ),
          })}
        </div>
      </section>
    </div>
  `;
}

/* --------------------------------------------------------------------------
 * 6. PERFORMANCE
 * -------------------------------------------------------------------------- */
function renderPerformanceTab(app: AppSettings): string {
  const effectiveDpi = Math.round(app.targetDPI || 150);
  const requestedScale = resolveRenderDpr(effectiveDpi);
  const cappedScale = clampRenderMultiplier(612, 792, requestedScale);
  const capped = cappedScale < requestedScale - 1e-6;
  const effectiveLabel = `${(capped ? cappedScale : requestedScale).toFixed(2)}× · ${
    capped ? Math.round(cappedScale * 72) : effectiveDpi
  } DPI`;

  const dpiHint = capped
    ? tr(
        `Each canvas axis is safely capped at 4096 px to prevent GPU texture eviction. Zoom in closer to unlock the full ${effectiveDpi} DPI resolution.`,
        `برای جلوگیری از پر شدن حافظه گرافیکی، هر ضلع بوم به ۴۰۹۶ پیکسل محدود شده است. با بزرگ‌نمایی بیشتر تمام دقت ${effectiveDpi} DPI اعمال می‌شود.`
      )
    : tr(
        `Higher DPI produces crisper fine typography and vector diagrams at the cost of higher RAM and VRAM usage.`,
        `مقادیر بالاتر DPI وضوح متن‌های ریز و نمودارها را افزایش می‌دهند، اما مصرف رم و حافظه گرافیکی را بیشتر می‌کنند.`
      );

  const rawPreload = app.maxRenderBufferPages || 3;
  const preloadPages = rawPreload <= 1 ? 1 : rawPreload >= 5 ? 5 : 3;
  const preloadOptions = [
    {
      val: 1,
      figure: '1',
      label: tr('Ultra-Light', 'فوق‌سبک'),
      desc: tr('Minimal memory · Ideal for 8 GB laptops', 'کمترین مصرف رم · مناسب سیستم‌های سبک'),
    },
    {
      val: 3,
      figure: '3',
      label: tr('Balanced', 'متعادل'),
      desc: tr('Recommended · Smooth everyday reading', 'پیشنهادی · تعادل عالی سرعت و رم'),
    },
    {
      val: 5,
      figure: '5',
      label: tr('Rapid Flip', 'ورق‌زدن سریع'),
      desc: tr('Pre-renders ahead for fast skimming', 'آماده‌سازی بیشتر برای مرور سریع کتاب‌ها'),
    },
  ];

  return `
    <div class="sg-pane">
      <!-- Engine Summary Strip -->
      <div class="sg-callout-strip">
        <span class="sg-callout-icon" aria-hidden="true">${getIconSvg('zap', 15)}</span>
        <div class="sg-callout-copy">
          <div class="sg-callout-title">${tr('Automatic Viewport Memory Recycling', 'بازیافت هوشمند حافظه صفحات خارج از دید')}</div>
          <div class="sg-callout-text">${tr(
            'Off-screen page canvases automatically shrink to 1×1 pixels when scrolled out of range, keeping multi-hundred-page textbooks fast and lightweight.',
            'بوم صفحاتی که از کادر دید خارج می‌شوند به‌طور خودکار آزاد می‌گردند تا حتی در کتاب‌های چندصد صفحه‌ای مصرف رم بسیار پایین بماند.'
          )}</div>
        </div>
      </div>

      <!-- Canvas Render DPI -->
      <section class="sg-section" data-setting-key="render-dpi">
        <div class="sg-section-head">
          <h3 class="sg-heading">${tr('Canvas Render Resolution', 'وضوح رندر صفحات (DPI)')}</h3>
          <span class="sg-meta-mono">${effectiveLabel}</span>
        </div>
        <div class="sg-group">
          <div class="sg-row sg-row-stacked">
            <div class="sg-dpi-bar">
              <div class="sg-dpi-input-wrap">
                <input
                  type="number"
                  id="target-dpi-input"
                  class="field sg-dpi-input"
                  min="72"
                  max="600"
                  step="1"
                  value="${effectiveDpi}"
                  aria-label="${tr('Canvas Render Resolution (DPI)', 'وضوح رندر صفحات (DPI)')}"
                />
                <span class="sg-dpi-unit">DPI</span>
              </div>
              <div class="sg-segmented" role="group" aria-label="${tr('DPI presets', 'مقادیر آماده DPI')}">
                ${[72, 150, 300, 600]
                  .map(
                    (d) => `
                  <button
                    type="button"
                    class="sg-seg-btn sg-seg-mono ${effectiveDpi === d ? 'is-active' : ''}"
                    data-dpi-preset="${d}"
                    aria-pressed="${effectiveDpi === d}"
                  >${d}</button>
                `
                  )
                  .join('')}
              </div>
            </div>
            <div class="sg-note" id="dpi-effective-hint">
              <span class="sg-note-icon" aria-hidden="true">${getIconSvg('info', 12)}</span>
              <span class="sg-note-text">${dpiHint}</span>
            </div>
          </div>
        </div>
      </section>

      <!-- Preload Buffer -->
      <section class="sg-section" data-setting-key="preload-buffer">
        <div class="sg-section-head">
          <h3 class="sg-heading">${tr('Off-screen Page Preload Buffer', 'بافر پیش‌بارگذاری صفحات')}</h3>
          <span class="sg-meta-quiet">${tr('Pages rendered ahead & behind', 'تعداد صفحات آماده در اطراف')}</span>
        </div>
        <div class="sg-buffer-grid">
          ${preloadOptions
            .map((opt) => {
              const selected = preloadPages === opt.val;
              return `
                <button
                  type="button"
                  class="sg-buffer-card ${selected ? 'is-selected' : ''}"
                  data-set-preload="${opt.val}"
                  aria-pressed="${selected}"
                >
                  <span class="sg-buffer-num">${opt.figure}<span class="sg-buffer-unit">${tr('pg', 'ص')}</span></span>
                  <span class="sg-buffer-label">${opt.label}</span>
                  <span class="sg-buffer-desc">${opt.desc}</span>
                </button>
              `;
            })
            .join('')}
        </div>
      </section>

      <!-- Cache Flush -->
      <section class="sg-section" data-setting-key="flush-cache">
        <div class="sg-section-head">
          <h3 class="sg-heading">${tr('Memory Maintenance', 'مدیریت حافظه گرافیکی')}</h3>
        </div>
        <div class="sg-group">
          <div class="sg-row">
            <div class="sg-row-body">
              <div class="sg-row-title">${tr('Flush Render Cache', 'پاک‌سازی کش رندر صفحات')}</div>
              <div class="sg-row-desc">${tr('Immediately reclaims cached page bitmaps from GPU memory and repaints the visible viewport.', 'حافظه گرافیکی صفحات کش‌شده را فوراً آزاد می‌کند و صفحه فعلی را دوباره رندر می‌نماید.')}</div>
              ${renderNote(
                tr(
                  'Safe to use anytime—your open documents, annotations, and undo history stay completely untouched.',
                  'استفاده از آن کاملاً بی‌خطر است؛ اسناد باز، یادداشت‌ها و تاریخچه ویرایش شما هیچ تغییری نمی‌کنند.'
                )
              )}
            </div>
            <button type="button" id="flush-cache-btn" class="secondary-btn sg-action-btn">
              ${getIconSvg('refresh', 13)}
              <span>${tr('Flush Cache', 'آزادسازی کش')}</span>
            </button>
          </div>
        </div>
      </section>
    </div>
  `;
}

/* --------------------------------------------------------------------------
 * 7. STORAGE & BACKUP
 * -------------------------------------------------------------------------- */
function renderStorageTab(app: AppSettings): string {
  const autoRecoverOn = app.autoRecoverEnabled !== false;
  const intervalRaw = Number(app.autoRecoverIntervalMinutes);
  const autoRecoverMins = Number.isFinite(intervalRaw)
    ? Math.max(1, Math.min(30, Math.round(intervalRaw)))
    : 5;

  return `
    <div class="sg-pane">
      <!-- Privacy Guarantee -->
      <div class="sg-callout-strip is-calm">
        <span class="sg-callout-icon" aria-hidden="true">${getIconSvg('shieldCheck', 15)}</span>
        <div class="sg-callout-copy">
          <div class="sg-callout-title">${tr('100% Local IndexedDB Architecture', 'تضمین حریم خصوصی و ذخیره کاملاً محلی')}</div>
          <div class="sg-callout-text">${tr(
            'Every PDF, notebook, vector stroke, signature, and preference remains exclusively on your own device. Nothing is ever uploaded or tracked.',
            'تمامی فایل‌های PDF، دفترها، امضاها و تنظیمات شما صرفاً روی دستگاه خودتان ذخیره می‌شوند و هیچ داده‌ای به سرور ارسال نمی‌شود.'
          )}</div>
        </div>
      </div>

      <!-- AutoRecover Crash Protection -->
      <section class="sg-section">
        <div class="sg-section-head">
          <h3 class="sg-heading">${tr('AutoRecover', 'بازیابی خودکار (AutoRecover)')}</h3>
          <span class="sg-ar-status ${autoRecoverOn ? 'is-on' : 'is-off'}">
            <span class="sg-ar-dot" aria-hidden="true"></span>
            <span>${
              autoRecoverOn
                ? tr(`Every ${autoRecoverMins} min`, `هر ${autoRecoverMins} دقیقه`)
                : tr('Off', 'خاموش')
            }</span>
          </span>
        </div>
        <div class="sg-group">
          ${renderSwitchRow({
            id: 'autorecover-enabled-toggle',
            settingKey: 'autorecover-enabled',
            checked: autoRecoverOn,
            title: tr('Enable AutoRecover Snapshots', 'فعال‌سازی ذخیره خودکار بازیابی'),
            desc: tr(
              'Periodically saves a lightweight backup of your unsaved annotations for crash recovery without writing the full PDF.',
              'به‌صورت دوره‌ای تنها از یادداشت‌ها و حاشیه‌نویسی‌های ذخیره‌نشده نسخه پشتیبان سبک تهیه می‌کند تا در صورت بسته شدن ناگهانی بازیابی شوند.'
            ),
            note: tr(
              'AutoRecover periodically saves your work for crash recovery; it does not replace manual Save (Ctrl+S).',
              'این قابلیت فقط برای بازیابی پس از خطا یا بسته شدن ناگهانی است و جایگزین ذخیره دستی (Ctrl+S) نیست.'
            ),
          })}

          <div class="sg-row sg-row-stacked${autoRecoverOn ? '' : ' is-soft-disabled'}" data-setting-key="autorecover-interval">
            <div class="sg-row-body">
              <div class="sg-row-title">${tr('AutoRecover interval (minutes)', 'فاصله زمانی بازیابی خودکار (دقیقه)')}</div>
              <div class="sg-row-desc">${tr(
                'Choose how often background snapshots are written (1–30 minutes). Takes effect immediately.',
                'بازه زمانی تهیه نسخه پشتیبان سبک در پس‌زمینه (۱ تا ۳۰ دقیقه). تغییر بلافاصله اعمال می‌شود.'
              )}</div>
            </div>
            <div class="sg-dpi-bar">
              <div class="sg-dpi-input-wrap">
                <input
                  type="number"
                  id="autorecover-interval-input"
                  class="field sg-dpi-input"
                  min="1"
                  max="30"
                  step="1"
                  value="${autoRecoverMins}"
                  ${autoRecoverOn ? '' : 'disabled'}
                  aria-label="${tr('AutoRecover interval (minutes)', 'فاصله زمانی بازیابی خودکار (دقیقه)')}"
                />
                <span class="sg-dpi-unit">${tr('min', 'دقیقه')}</span>
              </div>
              <div class="sg-segmented" role="group" aria-label="${tr('AutoRecover interval presets', 'مقادیر آماده بازه زمانی')}">
                ${[1, 5, 10, 15, 30]
                  .map(
                    (m) => `
                  <button
                    type="button"
                    class="sg-seg-btn sg-seg-mono ${autoRecoverMins === m ? 'is-active' : ''}"
                    data-autorecover-preset="${m}"
                    aria-pressed="${autoRecoverMins === m}"
                    ${autoRecoverOn ? '' : 'disabled'}
                  >${m}m</button>
                `
                  )
                  .join('')}
              </div>
            </div>
          </div>
        </div>
      </section>

      <!-- Reset & Danger Zone -->
      <section class="sg-section">
        <div class="sg-section-head">
          <h3 class="sg-heading">${tr('Reset & Recovery', 'بازنشانی و پاک‌سازی اطلاعات')}</h3>
        </div>
        <div class="sg-group">
          <div class="sg-row" data-setting-key="reset-preferences">
            <div class="sg-row-body">
              <div class="sg-row-title">${tr('Reset Preferences to Defaults', 'بازگردانی تنظیمات به حالت پیش‌فرض')}</div>
              <div class="sg-row-desc">${tr('Restores theme, accent color, toolbar layout, and pen calibration to factory defaults.', 'پوسته، رنگ شاخص، نوار ابزار و تنظیمات قلم را به حالت اولیه برمی‌گرداند.')}</div>
              ${renderNote(
                tr(
                  'Your library, notebooks, PDFs, and saved annotations remain completely safe.',
                  'فایل‌ها، دفترها و یادداشت‌های ذخیره‌شده شما بدون کوچک‌ترین تغییری حفظ می‌شوند.'
                )
              )}
            </div>
            <button type="button" id="reset-settings-btn" class="secondary-btn sg-action-btn">
              ${getIconSvg('rotate', 13)}
              <span>${tr('Reset Preferences', 'بازنشانی تنظیمات')}</span>
            </button>
          </div>

          <div class="sg-row sg-row-danger" data-setting-key="clear-storage">
            <div class="sg-row-body">
              <div class="sg-row-title is-danger">${tr('Clear Offline Storage & Cache', 'پاک کردن حافظه آفلاین و فایل‌های اخیر')}</div>
              <div class="sg-row-desc">${tr('Wipes all cached recent documents, local notebooks, and saved annotations from IndexedDB.', 'تمامی اسناد کش‌شده، دفترهای محلی و حافظه یادداشت‌ها را به‌طور کامل حذف می‌کند.')}</div>
              ${renderNote(
                tr(
                  'This action is irreversible and reloads the application afterward. Export any important PDFs before continuing.',
                  'این عملیات غیرقابل بازگشت است و پس از انجام، برنامه دوباره بارگذاری می‌شود. پیش از ادامه از فایل‌های مهم خروجی بگیرید.'
                )
              )}
            </div>
            <button type="button" id="clear-local-db-btn" class="danger-btn sg-action-btn">
              ${getIconSvg('trash', 13)}
              <span>${tr('Clear All Data', 'پاک‌سازی کامل')}</span>
            </button>
          </div>
        </div>
      </section>
    </div>
  `;
}

/* --------------------------------------------------------------------------
 * 8. LANGUAGE
 * -------------------------------------------------------------------------- */
function renderLanguageTab(app: AppSettings): string {
  return `
    <div class="sg-pane">
      <section class="sg-section" data-setting-key="interface-language">
        <div class="sg-section-head">
          <h3 class="sg-heading">${tr('Interface Language & Script', 'زبان و تایپوگرافی رابط کاربری')}</h3>
        </div>

        <div class="sg-lang-grid">
          <button
            type="button"
            class="sg-lang-card is-en ${app.language === 'en' ? 'is-selected' : ''}"
            data-set-lang="en"
            aria-pressed="${app.language === 'en'}"
          >
            <div class="sg-lang-top">
              <span class="sg-lang-specimen is-en" aria-hidden="true">Aa</span>
              <span class="sg-check-indicator" aria-hidden="true">${getIconSvg('check', 12)}</span>
            </div>
            <div class="sg-lang-name">English</div>
            <div class="sg-lang-meta">LTR · Plus Jakarta Sans & Manrope</div>
            <div class="sg-lang-sample">Crisp Latin geometry with tabular JetBrains Mono readouts.</div>
          </button>

          <button
            type="button"
            class="sg-lang-card is-fa ${app.language === 'fa' ? 'is-selected' : ''}"
            data-set-lang="fa"
            aria-pressed="${app.language === 'fa'}"
          >
            <div class="sg-lang-top">
              <span class="sg-lang-specimen is-fa" aria-hidden="true">آ ب</span>
              <span class="sg-check-indicator" aria-hidden="true">${getIconSvg('check', 12)}</span>
            </div>
            <div class="sg-lang-name">فارسی</div>
            <div class="sg-lang-meta">راست‌چین کامل (RTL) · فونت وزیرمتن</div>
            <div class="sg-lang-sample">چیدمان بومی راست‌به‌چپ با تایپوگرافی دقیق و خوانای فارسی.</div>
          </button>
        </div>

        ${renderNote(
          tr(
            'Switching languages immediately mirrors panels, switches, and scrollbars between LTR and RTL while preserving crisp tabular numerals for page numbers, zoom percentages, and shortcuts.',
            'تغییر زبان بلافاصله جهت پنل‌ها، کلیدها و چیدمان را میان راست‌چین و چپ‌چین تنظیم می‌کند و خوانایی اعداد، بزرگ‌نمایی و میانبرها را حفظ می‌نماید.'
          )
        )}
      </section>
    </div>
  `;
}

/* --------------------------------------------------------------------------
 * 9. ABOUT (Swiss Editorial Studio Colophon)
 * -------------------------------------------------------------------------- */
function renderAboutTab(app: AppSettings): string {
  const platformLabel = isDesktop()
    ? tr('Desktop App', 'نسخه دسکتاپ')
    : tr('Preview', 'پیش‌نمایش');

  return `
    <div class="about-pane">
      <!-- Editorial Studio Masthead -->
      <section class="about-masthead" data-setting-key="about-version">
        <div class="about-masthead-top">
          <div class="about-emblem" aria-hidden="true">
            <img src="${APP_LOGO_DATA_URL}" alt="${t('appName')}" class="about-emblem-img" width="56" height="56" decoding="sync" />
          </div>
          <div class="about-masthead-identity">
            <h2 class="about-wordmark">${t('appName')}</h2>
            <div class="about-meta-line">
              <span class="about-version-val" id="about-version-text">v…</span>
              <button
                type="button"
                id="about-copy-version-btn"
                class="about-copy-btn"
                title="${tr('Copy version info', 'کپی مشخصات نسخه')}"
                aria-label="${tr('Copy version info', 'کپی مشخصات نسخه')}"
              >
                ${getIconSvg('copy', 12)}
              </button>
              <span class="about-meta-sep" aria-hidden="true">·</span>
              <span class="about-meta-item" id="about-platform-text">${platformLabel}</span>
              <span class="about-meta-sep" aria-hidden="true">·</span>
              <span class="about-meta-item">${tr('MIT License', 'مجوز MIT')}</span>
            </div>
          </div>
        </div>

        <div class="about-masthead-body">
          <p class="about-lead">
            ${tr(
              'Built for zero-latency ink, crisp typography, and complete local ownership.',
              'ساخته‌شده برای نگارش بی‌تأخیر، تایپوگرافی دقیق و مالکیت کامل فایل‌ها روی دستگاه شما.'
            )}
          </p>
          <p class="about-blurb">
            ${tr(
              'An offline-first PDF editor and notebook studio engineered to feel as immediate as paper—with pressure-aware vector strokes, multi-tab workflows, and zero cloud tracking.',
              'ویرایشگر آفلاین PDF و دفتر یادداشت دیجیتال که حس طبیعی کاغذ را با قلم حساس به فشار، مدیریت چندزبانه اسناد و بدون ارسال هیچ داده‌ای به سرور ارائه می‌دهد.'
            )}
          </p>
        </div>
      </section>

      <!-- Architectural Spec Ledger -->
      <section class="about-specs" aria-label="${tr('Core specifications', 'مشخصات کلیدی')}">
        <div class="about-spec-cell">
          <div class="about-spec-figure">100%</div>
          <div class="about-spec-label">${tr('Local & Private', 'محلی و خصوصی')}</div>
          <div class="about-spec-note">${tr('Stored solely in IndexedDB', 'ذخیره‌سازی صرفاً روی دستگاه')}</div>
        </div>
        <div class="about-spec-cell">
          <div class="about-spec-figure is-accent">120 Hz</div>
          <div class="about-spec-label">${tr('Vector Ink', 'موتور برداری')}</div>
          <div class="about-spec-note">${tr('WYSIWYG pressure strokes', 'خطوط روان حساس به فشار')}</div>
        </div>
        <div class="about-spec-cell">
          <div class="about-spec-figure">MIT</div>
          <div class="about-spec-label">${tr('Open Source', 'متن‌باز')}</div>
          <div class="about-spec-note">${tr('Auditable, zero telemetry', 'شفاف و بدون ردیابی')}</div>
        </div>
      </section>

      <!-- Software Updates Strip -->
      <section class="about-update-card">
        <div class="about-update-row">
          <div class="about-update-info">
            <div class="about-update-title">${tr('Software Updates', 'بروزرسانی برنامه')}</div>
            <div class="about-update-desc">${tr('Check GitHub Releases for the latest build', 'بررسی انتشار آخرین نسخه در مخزن رسمی گیت‌هاب')}</div>
          </div>
          <button type="button" id="check-updates-btn" class="secondary-btn about-update-btn">
            ${getIconSvg('refresh', 13)}
            <span>${tr('Check for Updates', 'بررسی نسخه جدید')}</span>
          </button>
        </div>
        <div id="update-status-box" class="about-update-status" aria-live="polite"></div>
        <div class="about-update-divider" aria-hidden="true"></div>
        ${renderSwitchRow({
          id: 'auto-update-check-toggle',
          settingKey: 'auto-update-check',
          checked: app.checkUpdatesOnStartup !== false,
          title: tr('Check for updates automatically on startup', 'بررسی خودکار بروزرسانی هنگام اجرای برنامه'),
          desc: tr(
            'Show a subtle in-app notification when a newer release is published on GitHub.',
            'در صورت انتشار نسخه جدیدتر در گیت‌هاب، یک اعلان ظریف درون برنامه نمایش داده می‌شود.'
          ),
          note: tr(
            'Turn this off if you prefer veditor to stay 100% offline with zero automatic network requests.',
            'اگر می‌خواهید veditor کاملاً آفلاین بماند و هیچ درخواست شبکه‌ای ارسال نکند، این گزینه را خاموش کنید.'
          ),
        })}
      </section>

      <!-- Action Index -->
      <nav class="about-links-list" aria-label="${tr('Resources & shortcuts', 'منابع و میانبرها')}">
        <button type="button" id="about-shortcuts-btn" class="about-link-row is-featured">
          <span class="about-link-icon">${getIconSvg('command', 16)}</span>
          <span class="about-link-text">
            <span class="about-link-title">${tr('Keyboard Shortcuts', 'کلیدهای میانبر')}</span>
            <span class="about-link-sub">${tr('Master every tool and navigation keystroke', 'آشنایی با تمام میانبرهای ابزارها و پیمایش')}</span>
          </span>
          <span class="about-link-trailing">
            <kbd class="about-kbd">?</kbd>
            <span class="about-link-arrow">${getIconSvg('arrowRight', 14)}</span>
          </span>
        </button>

        <div class="about-links-pair">
          <a href="https://github.com/v3ndettaaa/veditor" target="_blank" rel="noopener noreferrer" class="about-link-row">
            <span class="about-link-icon">${getIconSvg('github', 15)}</span>
            <span class="about-link-text">
              <span class="about-link-title">${tr('GitHub Repository', 'مخزن گیت‌هاب')}</span>
              <span class="about-link-sub about-link-mono">v3ndettaaa/veditor</span>
            </span>
            <span class="about-link-trailing">
              <span class="about-link-arrow is-ext">${getIconSvg('externalLink', 13)}</span>
            </span>
          </a>

          <a href="https://github.com/v3ndettaaa/veditor/issues" target="_blank" rel="noopener noreferrer" class="about-link-row">
            <span class="about-link-icon">${getIconSvg('info', 15)}</span>
            <span class="about-link-text">
              <span class="about-link-title">${tr('Report an Issue', 'گزارش مشکل')}</span>
              <span class="about-link-sub">${tr('Bugs & feature ideas', 'خطاها و پیشنهادها')}</span>
            </span>
            <span class="about-link-trailing">
              <span class="about-link-arrow is-ext">${getIconSvg('externalLink', 13)}</span>
            </span>
          </a>
        </div>
      </nav>

      <!-- Typeface Colophon -->
      <footer class="about-colophon">
        <span class="about-colophon-label">${tr('Typeset in', 'تایپوگرافی')}</span>
        <span class="about-colophon-faces">
          <span class="about-font-sample is-jakarta">Plus Jakarta Sans</span>
          <span class="about-meta-sep" aria-hidden="true">·</span>
          <span class="about-font-sample is-manrope">Manrope</span>
          <span class="about-meta-sep" aria-hidden="true">·</span>
          <span class="about-font-sample is-mono">JetBrains Mono</span>
          <span class="about-meta-sep" aria-hidden="true">·</span>
          <span class="about-font-sample is-vazir">وزیرمتن</span>
        </span>
      </footer>
    </div>
  `;
}

/* --------------------------------------------------------------------------
 * 10. GLOBAL SETTINGS SEARCH RESULTS
 * -------------------------------------------------------------------------- */
export function renderSettingsSearchResults(
  query: string,
  results: readonly SettingsSearchResult[],
  focusedIndex: number
): string {
  const isFa = document.documentElement.dir === 'rtl';
  if (results.length === 0) {
    const chips = getSuggestedSearchChips(isFa ? 'fa' : 'en');
    return `
      <div class="sg-search-empty">
        <div class="sg-search-empty-emblem" aria-hidden="true">
          ${getIconSvg('search', 22)}
        </div>
        <h3 class="sg-search-empty-title">${tr('No matching settings found', 'تنظیمی با این عبارت پیدا نشد')}</h3>
        <p class="sg-search-empty-desc">
          ${tr(
            'Try searching by setting name, feature, or Persian/English keyword—like theme, DPI, or shortcut.',
            'می‌توانید به فارسی یا انگلیسی جستجو کنید؛ مثلاً پوسته، فشار قلم، وضوح یا میانبر.'
          )}
        </p>
        <div class="sg-search-chips" role="list" aria-label="${tr('Suggested searches', 'جستجوهای پیشنهادی')}">
          ${chips
            .map(
              (chip) => `
            <button type="button" class="sg-search-chip" data-search-chip="${escapeHtml(chip)}">
              ${escapeHtml(chip)}
            </button>
          `
            )
            .join('')}
        </div>
      </div>
    `;
  }

  // Group sorted results by tab while preserving overall relevance order of tabs
  const tabOrder: SettingsTab[] = [];
  const byTab = new Map<SettingsTab, Array<{ res: SettingsSearchResult; flatIdx: number }>>();
  results.forEach((res, flatIdx) => {
    let arr = byTab.get(res.item.tab);
    if (!arr) {
      arr = [];
      byTab.set(res.item.tab, arr);
      tabOrder.push(res.item.tab);
    }
    arr.push({ res, flatIdx });
  });

  return `
    <div class="sg-pane sg-search-groups">
      ${tabOrder
        .map((tab) => {
          const meta = getSearchTabMeta(tab);
          const groupItems = byTab.get(tab)!;
          return `
            <section class="sg-search-group">
              <div class="sg-search-group-head">
                <span class="sg-search-group-icon" aria-hidden="true">${getIconSvg(meta.icon, 13)}</span>
                <span class="sg-search-group-label">${isFa ? meta.fa : meta.en}</span>
                <span class="sg-search-group-count">${groupItems.length}</span>
              </div>
              <div class="sg-group sg-search-list" role="listbox" aria-label="${isFa ? meta.fa : meta.en}">
                ${groupItems
                  .map(({ res, flatIdx }) => {
                    const isFocused = flatIdx === focusedIndex;
                    const shortcutAttr = res.item.shortcutAction
                      ? ` data-search-shortcut="${res.item.shortcutAction}"`
                      : '';
                    return `
                      <button
                        type="button"
                        role="option"
                        aria-selected="${isFocused}"
                        class="sg-search-result ${isFocused ? 'is-focused' : ''}"
                        data-search-tab="${res.item.tab}"
                        data-search-target="${res.item.id}"
                        data-search-index="${flatIdx}"${shortcutAttr}
                      >
                        <span class="sg-search-result-icon" aria-hidden="true">
                          ${getIconSvg(res.item.icon, 15)}
                        </span>
                        <span class="sg-search-result-body">
                          <span class="sg-search-result-title">${highlightSearchMatch(res.title, query)}</span>
                          <span class="sg-search-result-desc">${highlightSearchMatch(res.desc, query)}</span>
                        </span>
                        ${
                          res.item.shortcutKey
                            ? `<kbd class="sc-keycap sg-search-keycap">${escapeHtml(res.item.shortcutKey)}</kbd>`
                            : ''
                        }
                        <span class="sg-search-chevron" aria-hidden="true">${getIconSvg('chevronRight', 14)}</span>
                      </button>
                    `;
                  })
                  .join('')}
              </div>
            </section>
          `;
        })
        .join('')}
    </div>
  `;
}
