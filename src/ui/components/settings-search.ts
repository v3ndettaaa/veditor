/**
 * Bilingual Settings Search Engine
 * Pure, instant, token-based search over all Studio Preferences across English (LTR)
 * and Persian (RTL), including Persian/Arabic character normalization, ZWNJ-insensitive
 * matching, dynamic keyboard shortcut indexing, and HTML-safe highlighting.
 */

import type { SettingsTab, ToolbarLayoutEntry } from './settings-templates';
import {
  TOOL_SLOT_SHORTCUT_ACTIONS,
  TAB_SHORTCUT_ACTIONS,
  formatShortcutKeyLabel,
  getShortcutActionLabel,
  type ShortcutAction,
} from '../../input/shortcuts';
import { getToolShortLabel, getCustomSlotDisplayName } from './toolbar';

export interface SettingsSearchItem {
  id: string;
  tab: SettingsTab;
  icon: string;
  titleEn: string;
  titleFa: string;
  descEn: string;
  descFa: string;
  keywords: string[];
  shortcutAction?: ShortcutAction;
  shortcutKey?: string;
}

export interface SettingsSearchResult {
  item: SettingsSearchItem;
  score: number;
  title: string;
  desc: string;
  tabLabel: string;
}

const TAB_LABELS: Record<SettingsTab, { en: string; fa: string; icon: string }> = {
  appearance: { en: 'Appearance', fa: 'ظاهر و پوسته', icon: 'palette' },
  toolbar: { en: 'Toolbar', fa: 'نوار ابزار', icon: 'sliders' },
  devices: { en: 'Devices', fa: 'دستگاه‌ها', icon: 'mouse' },
  input: { en: 'Pen & Input', fa: 'قلم و ورودی', icon: 'pen' },
  guides: { en: 'Guides & Snapping', fa: 'خطوط راهنما و آهنربا', icon: 'magnet' },
  shortcuts: { en: 'Keyboard Shortcuts', fa: 'کلیدهای میانبر', icon: 'command' },
  viewer: { en: 'Viewer & Reading', fa: 'نمایش و مطالعه', icon: 'eye' },
  performance: { en: 'Performance', fa: 'عملکرد و گرافیک', icon: 'zap' },
  storage: { en: 'Storage & Backup', fa: 'حافظه و بازیابی', icon: 'database' },
  language: { en: 'Language', fa: 'زبان برنامه', icon: 'globe' },
  about: { en: 'About', fa: 'درباره برنامه', icon: 'info' },
};

export function getSearchTabMeta(tab: SettingsTab): { en: string; fa: string; icon: string } {
  return TAB_LABELS[tab];
}

export const SETTINGS_SEARCH_CATALOG: readonly SettingsSearchItem[] = [
  // --- Appearance ---
  {
    id: 'ui-theme',
    tab: 'appearance',
    icon: 'palette',
    titleEn: 'Interface Style',
    titleFa: 'سبک رابط کاربری',
    descEn: 'Choose Default Studio, Neo-Brutalist or NOIR',
    descFa: 'انتخاب سبک استودیو پیش‌فرض، نئوبروتالیست یا نوآر',
    keywords: [
      'interface', 'style', 'skin', 'ui', 'noir', 'نوآر', 'monochrome', 'neo', 'brutalist', 'neobrutalist', 'neo-brutalist', 'studio', 'design', 'look',
      'سبک', 'طراحی', 'نئوبروتالیست', 'نئوبروتالیسم', 'بروتالیست', 'استایل', 'پوسته گرافیکی', 'رابط کاربری',
    ],
  },
  {
    id: 'neo-brutalist-palette',
    tab: 'appearance',
    icon: 'palette',
    titleEn: 'Style Color Palette',
    titleFa: 'پالت رنگی سبک نئوبروتالیست',
    descEn: 'Neo-Brutalist palettes: Classic Brut, Matcha Tangerine, Carbon Slate, Blueprint Gold, Swiss Ink, or Custom Accent',
    descFa: 'انتخاب پالت‌های رنگی نئوبروتالیست: بروتال کلاسیک، ماچا نارنگی، کربن تیره، آبی نقشه، جوهر سوئیسی یا دلخواه',
    keywords: [
      'palette', 'classic', 'brut', 'matcha', 'tangerine', 'carbon', 'slate', 'graphite', 'blueprint', 'cobalt', 'swiss', 'ink', 'neo-brutalist',
      'پالت', 'ترکیب رنگ', 'ماچا', 'نارنگی', 'کربن', 'گرافیت', 'آبی نقشه', 'سوئیسی', 'نئوبروتالیست',
    ],
  },
  {
    id: 'theme',
    tab: 'appearance',
    icon: 'palette',
    titleEn: 'Theme Atmosphere',
    titleFa: 'پوسته و نورپردازی',
    descEn: 'Auto (System), Light, or Dark mode synchronized with your OS',
    descFa: 'تم خودکار (هماهنگ با سیستم)، روشن یا تاریک (دارک مود)',
    keywords: [
      'theme', 'dark', 'light', 'auto', 'system', 'os', 'night', 'mode', 'color', 'appearance',
      'تم', 'پوسته', 'دارک', 'تاریک', 'روشن', 'شب', 'خودکار', 'اتوماتیک', 'سیستم', 'سیستم عامل', 'حالت شب',
    ],
  },
  {
    id: 'accent-color',
    tab: 'appearance',
    icon: 'palette',
    titleEn: 'Accent Brand Color',
    titleFa: 'رنگ شاخص برنامه',
    descEn: 'Choose highlight color for active tools, focus states, and switches',
    descFa: 'انتخاب رنگ اصلی برای دکمه‌های فعال، سوئیچ‌ها و هایلایت رابط کاربری',
    keywords: [
      'accent', 'brand', 'color', 'hue', 'indigo', 'emerald', 'amber', 'rose', 'primary',
      'رنگ', 'شاخص', 'اصلی', 'برند', 'آبی', 'سبز', 'بنفش',
    ],
  },
  {
    id: 'background-pattern',
    tab: 'appearance',
    icon: 'palette',
    titleEn: 'Canvas Paper Overlay',
    titleFa: 'الگوی کمکی پس‌زمینه',
    descEn: 'Blank, Dotted, Ruled, or Grid pattern over the workspace canvas',
    descFa: 'خطوط راهنمای پس‌زمینه صفحه: ساده، نقطه‌چین، خط‌دار یا شطرنجی',
    keywords: [
      'background', 'pattern', 'paper', 'grid', 'dots', 'dotted', 'ruled', 'lined', 'blank',
      'الگو', 'پس زمینه', 'کاغذ', 'شطرنجی', 'نقطه', 'خط دار', 'ساده',
    ],
  },
  {
    id: 'interface-density',
    tab: 'appearance',
    icon: 'sliders',
    titleEn: 'Interface Density',
    titleFa: 'تراکم عناصر رابط کاربری',
    descEn: 'Comfortable or compact toolbar and control spacing',
    descFa: 'فاصله‌گذاری راحت یا فشرده دکمه‌ها و نوار ابزار',
    keywords: [
      'density', 'compact', 'comfortable', 'spacing', 'ui', 'size',
      'تراکم', 'فشرده', 'راحت', 'اندازه', 'رابط کاربری',
    ],
  },
  {
    id: 'number-font',
    tab: 'appearance',
    icon: 'sliders',
    titleEn: 'Number Font',
    titleFa: 'فونت اعداد',
    descEn: 'Switch UI numbers between monospace and the main app font',
    descFa: 'انتخاب فونت مونو یا فونت اصلی برنامه برای نمایش اعداد',
    keywords: [
      'number', 'numbers', 'font', 'mono', 'monospace', 'digits', 'numeric', 'typography',
      'فونت', 'اعداد', 'عدد', 'مونو', 'تک عرض',
    ],
  },
  {
    id: 'tab-display-mode',
    tab: 'appearance',
    icon: 'fileText',
    titleEn: 'Open Documents Tabs',
    titleFa: 'نحوه نمایش تب‌های باز',
    descEn: 'Side-by-side tabs that collapse into a pull-down menu when crowded, or always pull-down menu',
    descFa: 'تب‌های کنار هم با تبدیل خودکار به منوی کشویی، یا همیشه منوی کشویی از بالا به پایین',
    keywords: [
      'tab', 'tabs', 'documents', 'display', 'auto', 'dropdown', 'menu', 'header',
      'زبانه', 'زبانه‌ها', 'تب', 'اسناد', 'نمایش', 'منو', 'کشویی', 'گاراژی',
    ],
  },
  {
    id: 'tool-icon-style',
    tab: 'appearance',
    icon: 'pen',
    titleEn: 'Tool Icon Style',
    titleFa: 'سبک آیکون ابزارها',
    descEn: 'Preview and choose an icon family for editor tools',
    descFa: 'پیش‌نمایش و انتخاب مجموعهٔ آیکون ابزارهای ویرایشگر',
    keywords: [
      'classic', 'lucide', 'phosphor', 'material symbols', 'tabler',
      'icon', 'icons', 'pen', 'highlighter', 'shape', 'legacy', 'previous', 'filled', 'accent', 'outline', 'colored', 'toolbar', 'style',
      'آیکون', 'قلم', 'هایلایتر', 'قبلی', 'توپر', 'خطی', 'رنگی', 'سبک', 'شکل',
    ],
  },
  {
    id: 'fullscreen-autohide',
    tab: 'appearance',
    icon: 'eye',
    titleEn: 'Auto-Hide Header in Fullscreen',
    titleFa: 'مخفی شدن خودکار نوار بالایی در تمام‌صفحه',
    descEn: 'Hide the top bar in fullscreen mode; hover at the top edge to reveal',
    descFa: 'پنهان شدن نوار بالایی در حالت تمام‌صفحه و نمایش با بردن ماوس به لبه بالا',
    keywords: [
      'fullscreen', 'autohide', 'header', 'topbar', 'hide', 'immersive',
      'تمام صفحه', 'مخفی', 'نوار بالایی', 'فول اسکرین',
    ],
  },
  {
    id: 'window-controls',
    tab: 'appearance',
    icon: 'sliders',
    titleEn: 'Window Controls Position',
    titleFa: 'محل دکمه‌های پنجره (دسکتاپ)',
    descEn: 'Place close/minimize buttons on left, right, or follow OS style',
    descFa: 'چینش دکمه‌های بستن و کوچک‌کردن پنجره در سمت چپ، راست یا مطابق سیستم‌عامل',
    keywords: [
      'window', 'controls', 'buttons', 'close', 'minimize', 'windows', 'linux', 'titlebar',
      'دکمه پنجره', 'دسکتاپ', 'بستن', 'راست', 'چپ',
    ],
  },

  // --- Toolbar ---
  {
    id: 'toolbar-profiles',
    tab: 'toolbar',
    icon: 'layers',
    titleEn: 'Toolbar Profiles',
    titleFa: 'پروفایل‌های نوار ابزار',
    descEn: 'Switch, clone, rename, import, export, or delete custom toolbar profiles',
    descFa: 'ساخت، تغییر نام، جابه‌جایی، وارد کردن و خروجی گرفتن از پروفایل‌های نوار ابزار',
    keywords: [
      'profile', 'profiles', 'toolbar', 'preset', 'export', 'import', 'clone', 'switch',
      'پروفایل', 'نوار ابزار', 'خروجی', 'وارد کردن', 'کپی',
    ],
  },
  {
    id: 'toolbar-position',
    tab: 'toolbar',
    icon: 'sliders',
    titleEn: 'Toolbar Dock Position',
    titleFa: 'محل قرارگیری نوار ابزار',
    descEn: 'Dock the floating tool bar at top, bottom, left, or right edge',
    descFa: 'قرارگیری نوار ابزار در بالا، پایین، چپ یا راست صفحه',
    keywords: [
      'toolbar', 'dock', 'position', 'top', 'bottom', 'left', 'right', 'floating',
      'نوار ابزار', 'تولبار', 'موقعیت', 'بالا', 'پایین', 'چپ', 'راست',
    ],
  },
  {
    id: 'toolbar-edge-bar',
    tab: 'toolbar',
    icon: 'sliders',
    titleEn: 'Integrated Full-Edge Bar',
    titleFa: 'نوار ابزار یکپارچه تمام‌لبه',
    descEn: 'Stretch the docked toolbar flush across the full workspace edge',
    descFa: 'چسبیدن کامل نوار ابزار در طول لبه به جای کپسول شناور',
    keywords: [
      'edge', 'full', 'stretch', 'bar', 'dock', 'flush',
      'تمام لبه', 'یکپارچه', 'چسبیده', 'نوار ابزار',
    ],
  },
  {
    id: 'toolbar-popover-trigger',
    tab: 'toolbar',
    icon: 'sliders',
    titleEn: 'Open Tool Popovers On',
    titleFa: 'نحوه باز شدن تنظیمات ابزار',
    descEn: 'Open tool property popovers on double-click or single-click',
    descFa: 'باز شدن پنجره رنگ و ضخامت ابزار با دابل‌کلیک یا تک‌کلیک',
    keywords: [
      'popover', 'double', 'single', 'click', 'menu', 'tool', 'options',
      'پنجره ابزار', 'دابل کلیک', 'کلیک', 'منوی ابزار',
    ],
  },
  {
    id: 'toolbar-custom-tool',
    tab: 'toolbar',
    icon: 'sliders',
    titleEn: 'Tool Library & Custom Presets',
    titleFa: 'کتابخانهٔ ابزارها و پیش‌تنظیم‌ها',
    descEn: 'Add tools to your toolbar or configure custom pens, highlighters, and shapes',
    descFa: 'افزودن ابزارها به نوار ابزار یا ساخت قلم، هایلایتر و شکل سفارشی',
    keywords: [
      'library', 'custom', 'slot', 'add', 'preset', 'pen', 'highlighter', 'favorite', 'pin', 'latex', 'ruler', 'snapshot',
      'کتابخانه', 'ابزار دلخواه', 'قلم دوم', 'سفارشی', 'افزودن ابزار', 'پریست',
    ],
  },
  {
    id: 'toolbar-visible-order',
    tab: 'toolbar',
    icon: 'sliders',
    titleEn: 'Active Toolbar Tools & Groups',
    titleFa: 'ابزارهای فعال و گروه‌های نوار ابزار',
    descEn: 'Drag to reorder active tools, manage tool groups, or remove favorites',
    descFa: 'تغییر ترتیب ابزارهای فعال با کشیدن، مدیریت گروه‌ها و حذف ابزارها',
    keywords: [
      'order', 'reorder', 'active', 'group', 'stack', 'ungroup', 'tools', 'drag', 'sort', 'remove',
      'ترتیب', 'چیدمان', 'گروه', 'ابزارهای فعال', 'حذف ابزار',
    ],
  },

  // --- Pen & Input ---
  {
    id: 'device-controls',
    tab: 'devices',
    icon: 'mouse',
    titleEn: 'Device buttons and profiles',
    titleFa: 'دکمه‌ها و پروفایل‌های دستگاه',
    descEn: 'Detect a tablet, map pen buttons or learn mouse shortcuts',
    descFa: 'شناسایی صفحه قلم نوری، تنظیم دکمه‌های قلم و میانبرهای ماوس',
    keywords: ['hid', 'stylus', 'wacom', 'huion', 'xp-pen', 'mouse', 'موس', 'قلم نوری', 'تبلت'],
  },
  {
    id: 'pressure-sensitivity',
    tab: 'input',
    icon: 'highlighter',
    titleEn: 'Highlighter Pressure Sensitivity',
    titleFa: 'حساسیت هایلایتر به فشار',
    descEn: 'Vary highlighter width with stylus pressure',
    descFa: 'تغییر ضخامت هایلایتر با فشار قلم نوری',
    keywords: [
      'pressure', 'stylus', 'pen', 'force', 'sensitivity', 'thickness', 'ink',
      'فشار', 'قلم نوری', 'استایلوس', 'حساسیت', 'ضخامت', 'جوهر',
    ],
  },
  {
    id: 'mouse-pressure',
    tab: 'input',
    icon: 'pen',
    titleEn: 'Simulate Pressure with Pointer Speed',
    titleFa: 'شبیه‌سازی فشار با سرعت حرکت ماوس',
    descEn: 'Emulate natural stroke taper from cursor velocity with mouse or trackpad',
    descFa: 'تنظیم ظریف ضخامت خط بر اساس سرعت حرکت ماوس یا تاچ‌پد',
    keywords: [
      'mouse', 'trackpad', 'velocity', 'simulate', 'pressure', 'taper',
      'ماوس', 'شبیه سازی', 'سرعت', 'فشار', 'تاچ پد',
    ],
  },
  {
    id: 'pressure-curve',
    tab: 'input',
    icon: 'pen',
    titleEn: 'Pressure Response Curve',
    titleFa: 'منحنی پاسخ‌دهی فشار',
    descEn: 'Linear, Soft, Firm, or Exponential stylus response curve',
    descFa: 'انتخاب منحنی خطی، نرم، سفت یا نمایی برای واکنش به فشار قلم',
    keywords: [
      'curve', 'linear', 'soft', 'firm', 'exponential', 'response', 'pressure',
      'منحنی', 'پاسخ', 'خطی', 'نرم', 'سفت', 'نمایی', 'فشار',
    ],
  },
  {
    id: 'pressure-strength',
    tab: 'input',
    icon: 'pen',
    titleEn: 'Pressure Thickness Range',
    titleFa: 'دامنه تغییر ضخامت با فشار',
    descEn: 'Light, Balanced, or Strong contrast between light and heavy strokes',
    descFa: 'تعیین دامنه تغییر ضخامت بین فشار کم و زیاد (ملایم، متعادل، قوی)',
    keywords: [
      'strength', 'range', 'contrast', 'light', 'balanced', 'strong', 'width',
      'دامنه', 'قدرت فشار', 'ضخامت', 'ملایم', 'متعادل', 'قوی',
    ],
  },
  {
    id: 'stroke-smoothing',
    tab: 'input',
    icon: 'pen',
    titleEn: 'Stroke Smoothing & Stabilization',
    titleFa: 'نرم‌سازی و لرزش‌گیر دست‌خط',
    descEn: 'Filter digitizer jitter and keep handwriting curves silky smooth',
    descFa: 'حذف لرزش قلم و صاف و یکدست کردن انحنای دست‌خط',
    keywords: [
      'smoothing', 'stabilization', 'jitter', 'tremor', 'handwriting', 'clean', 'smooth',
      'لرزش گیر', 'نرم سازی', 'دست خط', 'صافی خط', 'کالیگرافی',
    ],
  },
  {
    id: 'touch-pan',
    tab: 'input',
    icon: 'pen',
    titleEn: 'Finger Touch Pans Page',
    titleFa: 'جابه‌جایی صفحه با انگشت (نوشتن با قلم)',
    descEn: 'Pan with one finger, pinch-zoom with two, and draw exclusively with stylus',
    descFa: 'اسکرول و جابه‌جایی صفحه با انگشت و نوشتن فقط با قلم نوری یا ماوس',
    keywords: [
      'touch', 'finger', 'pan', 'scroll', 'pinch', 'stylus', 'only',
      'لمس', 'انگشت', 'تاچ', 'اسکرول', 'پینچ', 'قلم',
    ],
  },
  {
    id: 'palm-rejection',
    tab: 'input',
    icon: 'pen',
    titleEn: 'Intelligent Palm Rejection',
    titleFa: 'تشخیص هوشمند کف دست (Palm Rejection)',
    descEn: 'Ignore accidental wrist and palm touches while writing with a stylus',
    descFa: 'جلوگیری از ثبت لمس ناخواسته مچ و کف دست هنگام نوشتن با قلم',
    keywords: [
      'palm', 'rejection', 'wrist', 'hand', 'accidental', 'stylus',
      'کف دست', 'مچ', 'تشخیص دست', 'پالم ریجکشن',
    ],
  },
  {
    id: 'inverted-eraser',
    tab: 'input',
    icon: 'pen',
    titleEn: 'Stylus Inverted Tip & Barrel Eraser',
    titleFa: 'پاک‌کن خودکار با دکمه یا تهِ قلم نوری',
    descEn: 'Automatically erase when flipping your stylus or holding its barrel button',
    descFa: 'تبدیل خودکار به پاک‌کن هنگام استفاده از دکمه کناری یا انتهای قلم نوری',
    keywords: [
      'eraser', 'barrel', 'inverted', 'tail', 'button', 'stylus',
      'پاک کن', 'دکمه قلم', 'ته قلم', 'برعکس', 'استایلوس',
    ],
  },
  {
    id: 'spacebar-action',
    tab: 'input',
    icon: 'command',
    titleEn: 'Spacebar Quick Action',
    titleFa: 'عملکرد سریع کلید Space',
    descEn: 'Toggle Hand (Pan) ↔ last used tool, or hold Space for temporary pan',
    descFa: 'جابه‌جایی دست (Pan) با آخرین ابزار استفاده‌شده یا جابه‌جایی موقت با نگه‌داشتن Space',
    keywords: [
      'space', 'spacebar', 'pan', 'hand', 'toggle', 'hold', 'previous',
      'اسپیس', 'کلید فاصله', 'تاگل', 'دست', 'پن', 'ابزار قبلی',
    ],
  },

  // --- Guides & Snapping ---
  {
    id: 'guides-master',
    tab: 'guides',
    icon: 'magnet',
    titleEn: 'Enable Guidelines & Magnetic Snapping',
    titleFa: 'فعال‌سازی خطوط راهنما و آهنربا',
    descEn: 'Master switch controlling all smart object guides, shape helpers, and ruler snapping',
    descFa: 'کلید اصلی برای روشن یا خاموش کردن همه خطوط راهنما، کمک‌رسم اشکال و آهنربای خط‌کش',
    keywords: [
      'guides', 'guidelines', 'smart', 'snap', 'snapping', 'magnet', 'align', 'alignment', 'master',
      'خطوط راهنما', 'گایدلاین', 'آهنربا', 'تراز', 'هوشمند', 'چسبندگی',
    ],
  },
  {
    id: 'guides-snap-strength',
    tab: 'guides',
    icon: 'magnet',
    titleEn: 'Magnetic Snap Radius',
    titleFa: 'قدرت چسبندگی (شعاع آهنربا)',
    descEn: 'Choose subtle, balanced, or strong magnetic snapping tolerance',
    descFa: 'انتخاب شعاع چسبندگی ملایم، متعادل یا قوی برای خطوط راهنما',
    keywords: [
      'snap', 'radius', 'strength', 'tolerance', 'subtle', 'balanced', 'strong', 'magnetic',
      'شعاع', 'قدرت', 'آهنربا', 'چسبندگی', 'ملایم', 'قوی',
    ],
  },
  {
    id: 'guides-page-center',
    tab: 'guides',
    icon: 'magnet',
    titleEn: 'Page Center & Safe Margin Guides',
    titleFa: 'خطوط مرکز صفحه و حاشیه‌ها',
    descEn: 'Snap annotations to the horizontal/vertical page center or standard margins',
    descFa: 'تراز دقیق اشیا با محور مرکز افقی و عمودی صفحه یا حاشیه‌های استاندارد',
    keywords: [
      'center', 'margin', 'page', 'axis', 'crosshair', 'smart', 'guides',
      'مرکز صفحه', 'حاشیه', 'محور', 'تراز',
    ],
  },
  {
    id: 'guides-object-edges',
    tab: 'guides',
    icon: 'magnet',
    titleEn: 'Sibling Edges, Centers & Equal Spacing',
    titleFa: 'تراز با اشیای مجاور و فاصله برابر',
    descEn: 'Align object edges/centers with neighbors and show equal-spacing gap guides',
    descFa: 'هم‌ترازی لبه‌ها و مرکز با اشیای دیگر و نمایش راهنمای فاصله مساوی',
    keywords: [
      'object', 'sibling', 'edge', 'center', 'spacing', 'equal', 'distribute', 'align',
      'لبه', 'اشیا', 'فاصله برابر', 'توزیع', 'همترازی',
    ],
  },
  {
    id: 'guides-shape-alignment',
    tab: 'guides',
    icon: 'magnet',
    titleEn: 'Shape Alignment, Symmetry & 90° Right-Angle Guides',
    titleFa: 'خطوط تراز اشکال، تقارن و زاویه ۹۰ درجه',
    descEn: 'Individually toggle built-in shape alignment lines, symmetry axes, and right-angle corner markers',
    descFa: 'روشن یا خاموش کردن خطوط تراز اضلاع، محور تقارن و نشانگر زاویه قائمه ۹۰ درجه اشکال',
    keywords: [
      'shape', 'symmetry', 'right', 'angle', '90', 'perpendicular', 'polygon', 'triangle',
      'شکل', 'تقارن', 'قائمه', '۹۰ درجه', 'چندضلعی', 'مثلث',
    ],
  },
  {
    id: 'guides-snap-angle-15',
    tab: 'guides',
    icon: 'snapAngle',
    titleEn: '15° Angle Snap & Auto-Connect Line Endpoints',
    titleFa: 'قفل زاویه ۱۵ درجه و اتصال خودکار خطوط',
    descEn: 'Configure default 15° angle snapping and automatic endpoint joining for lines and arrows',
    descFa: 'تنظیم پیش‌فرض قفل زاویه ۱۵ درجه و اتصال خودکار سر و ته خطوط و فلش‌ها',
    keywords: [
      'angle', '15', 'connect', 'lines', 'arrow', 'endpoint', 'vertex', 'join',
      'زاویه', '۱۵ درجه', 'اتصال', 'خطوط', 'فلش',
    ],
  },
  {
    id: 'guides-ruler-edge-snap',
    tab: 'guides',
    icon: 'ruler',
    titleEn: 'Virtual Ruler Edge Snap & Angle Detents',
    titleFa: 'چسبندگی لبه خط‌کش و ایستگاه‌های زاویه',
    descEn: 'Toggle magnetic stroke snapping along ruler edges, angle detents, and live distance readout',
    descFa: 'تنظیم چسبیدن قلم به لبه خط‌کش مجازی، ایستگاه‌های زاویه و نمایش زنده طول خط',
    keywords: [
      'ruler', 'edge', 'snap', 'detent', 'angle', 'measure', 'straightedge',
      'خط کش', 'لبه', 'زاویه', 'طول خط', 'آهنربا',
    ],
  },

  // --- Shortcuts ---
  {
    id: 'shortcuts-tools',
    tab: 'shortcuts',
    icon: 'command',
    titleEn: 'Toolbar Tool Shortcuts (Tool 1–12)',
    titleFa: 'میانبرهای ترتیبی نوار ابزار (ابزار ۱ تا ۱۲)',
    descEn: 'Assign single keys mapped by position to your active toolbar tools',
    descFa: 'تعیین کلید تک‌حرفی/عددی بر اساس ترتیب ابزارهای فعال در نوار ابزار',
    keywords: [
      'shortcut', 'shortcuts', 'key', 'rebind', 'hotkey', 'tool1', 'tool2', 'bind', 'keyboard',
      'شورتکات', 'میانبر', 'کلید', 'کیبورد', 'ترتیب ابزار',
    ],
  },
  {
    id: 'shortcuts-tabs',
    tab: 'shortcuts',
    icon: 'bookOpen',
    titleEn: 'Switch Open PDF Tabs (Next / Previous)',
    titleFa: 'جابه‌جایی بین تب‌های باز PDF (بعدی / قبلی)',
    descEn: 'Configure shortcuts to switch between open documents (default Alt+[ and Alt+], plus Ctrl+Tab)',
    descFa: 'تعیین کلید میانبر برای رفتن به تب بعدی و قبلی در بین فایل‌های باز',
    keywords: [
      'tab', 'tabs', 'next', 'prev', 'previous', 'switch', 'document', 'pdf',
      'تب', 'بعدی', 'قبلی', 'سوییچ', 'جابجایی', 'فایل باز',
    ],
  },
  {
    id: 'shortcuts-actions',
    tab: 'shortcuts',
    icon: 'command',
    titleEn: 'Built-in Editor Shortcuts',
    titleFa: 'میانبرهای ثابت ویرایشگر',
    descEn: 'Undo (Ctrl+Z), Redo, Print (Ctrl+P), Shift Aspect Lock, and Spacebar Pan',
    descFa: 'بازگشت و تکرار عمل، چاپ، حفظ تناسب با Shift و جابه‌جایی صفحه با Space',
    keywords: [
      'undo', 'redo', 'print', 'ctrl', 'shift', 'aspect', 'lock', 'builtin',
      'بازگشت', 'تکرار', 'چاپ', 'تناسب', 'میانبر ثابت',
    ],
  },

  // --- Viewer & Reading ---
  {
    id: 'default-pdf-opener',
    tab: 'viewer',
    icon: 'eye',
    titleEn: 'Default PDF Opener (Desktop)',
    titleFa: 'برنامه پیش‌فرض باز کردن PDF',
    descEn: 'Register veditor as your system primary PDF viewer and editor',
    descFa: 'تنظیم ودیتور به‌عنوان برنامه پیش‌فرض سیستم برای باز کردن فایل‌های PDF',
    keywords: [
      'default', 'opener', 'pdf', 'association', 'desktop', 'system', 'open',
      'پیش فرض', 'فایل پی دی اف', 'باز کردن', 'دسکتاپ',
    ],
  },
  {
    id: 'page-layout',
    tab: 'viewer',
    icon: 'eye',
    titleEn: 'Default Page Layout',
    titleFa: 'چیدمان پیش‌فرض صفحات',
    descEn: 'Continuous scroll, Single page, or Two-page side-by-side spread',
    descFa: 'اسکرول پیوسته، تک‌صفحه‌ای یا نمایش دوتایی کنار هم',
    keywords: [
      'layout', 'scroll', 'continuous', 'single', 'double', 'two-page', 'view', 'spread',
      'چیدمان', 'نمایش صفحه', 'اسکرول پیوسته', 'تک صفحه', 'دوتایی',
    ],
  },
  {
    id: 'default-zoom',
    tab: 'viewer',
    icon: 'eye',
    titleEn: 'Default Zoom Preset',
    titleFa: 'بزرگ‌نمایی پیش‌فرض',
    descEn: 'Fit Page, Fit Width, or fixed percentage zoom when opening a document',
    descFa: 'مقیاس اولیه هنگام باز شدن سند: متناسب با صفحه، عرض یا درصد ثابت',
    keywords: [
      'zoom', 'fit', 'width', 'page', 'scale', 'percentage', '100%',
      'زوم', 'بزرگنمایی', 'مقیاس', 'عرض صفحه', 'اندازه صفحه',
    ],
  },
  {
    id: 'viewer-fullscreen-autohide',
    tab: 'viewer',
    icon: 'eye',
    titleEn: 'Reading Distraction-Free Fullscreen',
    titleFa: 'مطالعه تمام‌صفحه بدون مزاحمت',
    descEn: 'Automatically tuck away the header bar while reading in fullscreen',
    descFa: 'پنهان کردن نوار بالا در حالت تمام‌صفحه برای تمرکز بیشتر هنگام مطالعه',
    keywords: [
      'reading', 'fullscreen', 'distraction', 'hide', 'header',
      'مطالعه', 'تمرکز', 'تمام صفحه',
    ],
  },
  {
    id: 'page-shadows',
    tab: 'viewer',
    icon: 'eye',
    titleEn: 'Realistic Page Drop Shadows',
    titleFa: 'سایه طبیعی دور صفحات',
    descEn: 'Render soft depth elevation around each PDF page sheet',
    descFa: 'نمایش سایه نرم و سه‌بعدی در حاشیه برگه‌های PDF',
    keywords: [
      'shadow', 'drop shadow', 'elevation', 'depth', 'page', 'border',
      'سایه', 'دور صفحه', 'عمق',
    ],
  },
  {
    id: 'smooth-scroll',
    tab: 'viewer',
    icon: 'eye',
    titleEn: 'Smooth Scrolling Dynamics',
    titleFa: 'پیمایش نرم هنگام پرش بین صفحات',
    descEn: 'Apply fluid easing when jumping from thumbnails, bookmarks, or links',
    descFa: 'حرکت روان هنگام پرش از فهرست، بندانگشتی‌ها، جستجو یا لینک‌ها',
    keywords: [
      'smooth', 'scroll', 'animation', 'jump', 'easing', 'navigation',
      'اسکرول نرم', 'پیمایش', 'پرش صفحه', 'انیمیشن',
    ],
  },

  // --- Performance ---
  {
    id: 'render-dpi',
    tab: 'performance',
    icon: 'zap',
    titleEn: 'Canvas Render Resolution (DPI)',
    titleFa: 'وضوح رندر صفحات (DPI)',
    descEn: 'Auto hardware-tuned DPI or manual crispness multiplier (1x–2.5x)',
    descFa: 'تنظیم هوشمند وضوح بر اساس نمایشگر یا انتخاب دستی ضریب کیفیت',
    keywords: [
      'dpi', 'resolution', 'quality', 'sharpness', 'hidpi', 'retina', 'blurry', 'crisp',
      'وضوح', 'کیفیت', 'رزولوشن', 'تار', 'شارپ', 'گرافیک',
    ],
  },
  {
    id: 'preload-buffer',
    tab: 'performance',
    icon: 'zap',
    titleEn: 'Off-screen Page Preload Buffer',
    titleFa: 'بافر پیش‌بارگذاری صفحات',
    descEn: 'Number of off-screen neighboring pages pre-rendered for instant scrolling',
    descFa: 'تعداد صفحات اطراف که پیشاپیش برای اسکرول بدون لگ و سریع آماده می‌شوند',
    keywords: [
      'buffer', 'preload', 'pages', 'memory', 'lag', 'stutter', 'scroll', 'cache', 'ram',
      'بافر', 'پیش بارگذاری', 'لگ', 'کندی', 'اسکرول', 'حافظه', 'رم',
    ],
  },
  {
    id: 'flush-cache',
    tab: 'performance',
    icon: 'zap',
    titleEn: 'Flush Render Cache',
    titleFa: 'پاک‌سازی کش رندر صفحات',
    descEn: 'Free cached PDF bitmaps immediately without closing your active document',
    descFa: 'آزادسازی فوری حافظه گرافیکی بدون بستن فایل باز شده',
    keywords: [
      'flush', 'cache', 'memory', 'ram', 'free', 'clear', 'vram',
      'پاکسازی کش', 'حافظه', 'رم', 'گرافیک',
    ],
  },

  // --- Storage & Backup ---
  {
    id: 'autorecover-enabled',
    tab: 'storage',
    icon: 'database',
    titleEn: 'Enable AutoRecover Snapshots',
    titleFa: 'فعال‌سازی ذخیره خودکار بازیابی (AutoRecover)',
    descEn: 'Periodically save lightweight annotation backups for crash recovery without rewriting the PDF',
    descFa: 'ذخیره دوره‌ای نسخه پشتیبان سبک از یادداشت‌ها برای بازیابی پس از خطا بدون نوشتن کل PDF',
    keywords: [
      'autorecover', 'recovery', 'snapshot', 'backup', 'crash', 'autosave', 'restore',
      'بازیابی', 'بکاپ', 'پشتیبان', 'خطا', 'کرش', 'اسنپ شات',
    ],
  },
  {
    id: 'autorecover-interval',
    tab: 'storage',
    icon: 'database',
    titleEn: 'AutoRecover Interval (Minutes)',
    titleFa: 'فاصله زمانی بازیابی خودکار (دقیقه)',
    descEn: 'Set the snapshot capture period between 1 and 30 minutes',
    descFa: 'تنظیم بازه زمانی تهیه نسخه پشتیبان بین ۱ تا ۳۰ دقیقه',
    keywords: [
      'autorecover', 'interval', 'minutes', 'timer', 'frequency', 'recovery',
      'فاصله', 'زمان', 'دقیقه', 'تایمر', 'بازیابی',
    ],
  },
  {
    id: 'reset-preferences',
    tab: 'storage',
    icon: 'database',
    titleEn: 'Reset Preferences to Defaults',
    titleFa: 'بازگردانی تنظیمات به حالت پیش‌فرض',
    descEn: 'Restore theme, toolbar layout, and pen settings without deleting documents',
    descFa: 'بازنشانی ظاهر، نوار ابزار و تنظیمات قلم بدون حذف فایل‌های اخیر',
    keywords: [
      'reset', 'default', 'restore', 'preferences', 'settings', 'factory',
      'بازنشانی', 'ریست', 'پیش فرض', 'کارخانه',
    ],
  },
  {
    id: 'clear-storage',
    tab: 'storage',
    icon: 'database',
    titleEn: 'Clear Offline Storage & Cache',
    titleFa: 'پاک کردن حافظه آفلاین و فایل‌های اخیر',
    descEn: 'Remove locally cached PDFs and recent file history from local storage',
    descFa: 'حذف فایل‌های کش‌شده و تاریخچه اسناد اخیر از حافظه محلی',
    keywords: [
      'clear', 'delete', 'storage', 'offline', 'recent', 'indexeddb', 'wipe',
      'پاک کردن حافظه', 'حذف تاریخچه', 'آفلاین', 'فایل های اخیر',
    ],
  },

  // --- Language ---
  {
    id: 'interface-language',
    tab: 'language',
    icon: 'globe',
    titleEn: 'Interface Language & Script (English / فارسی)',
    titleFa: 'زبان برنامه و جهت چیدمان (فارسی / English)',
    descEn: 'Switch between English (LTR) and Persian (RTL) with bundled Vazirmatn font',
    descFa: 'تغییر زبان بین فارسی (راست‌به‌چپ با فونت وزیرمتن) و انگلیسی (چپ‌به‌راست)',
    keywords: [
      'language', 'english', 'persian', 'farsi', 'rtl', 'ltr', 'font', 'vazirmatn', 'translate',
      'زبان', 'فارسی', 'انگلیسی', 'راست به چپ', 'فونت', 'وزیرمتن',
    ],
  },

  // --- About ---
  {
    id: 'about-version',
    tab: 'about',
    icon: 'info',
    titleEn: 'Version & Check for Updates',
    titleFa: 'نسخه برنامه و بررسی بروزرسانی',
    descEn: 'View build version, release notes, and manually check GitHub releases',
    descFa: 'مشاهده شماره نسخه، جزئیات ساخت و بررسی دستی نسخه‌های جدید',
    keywords: [
      'about', 'version', 'update', 'release', 'github', 'changelog', 'colophon',
      'درباره', 'نسخه', 'ورژن', 'بروزرسانی', 'آپدیت',
    ],
  },
  {
    id: 'auto-update-check',
    tab: 'about',
    icon: 'info',
    titleEn: 'Check for Updates Automatically on Startup',
    titleFa: 'بررسی خودکار بروزرسانی هنگام اجرای برنامه',
    descEn: 'Show a subtle notification when a newer version is released on GitHub',
    descFa: 'نمایش اعلان هنگام انتشار نسخه جدید در گیتهاب',
    keywords: [
      'update', 'auto', 'startup', 'notification', 'github', 'release',
      'آپدیت خودکار', 'بروزرسانی', 'اعلان', 'شروع برنامه',
    ],
  },
];

const DIACRITICS_RE = /[\u064B-\u065F\u0670\u06D6-\u06ED]/g;

/** Normalizes English, Arabic, and Persian text for tolerant, instant matching. */
export function normalizeSearchText(raw: string): string {
  return (raw || '')
    .replace(DIACRITICS_RE, '')
    .replace(/[يئ]/g, 'ی')
    .replace(/ك/g, 'ک')
    .replace(/[أإآٱ]/g, 'ا')
    .replace(/ة/g, 'ه')
    .replace(/\u200c/g, ' ')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

function compactNoSpaces(normalized: string): string {
  return normalized.replace(/\s+/g, '');
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function isOrderedSubsequence(needle: string, haystack: string): boolean {
  if (!needle || needle.length > haystack.length) return false;
  let j = 0;
  for (let i = 0; i < haystack.length && j < needle.length; i++) {
    if (haystack[i] === needle[j]) j++;
  }
  return j === needle.length;
}

/** Builds searchable shortcut entries dynamically from the user's current keybindings & toolbar slots. */
export function buildDynamicShortcutItems(
  bindings?: Readonly<Record<ShortcutAction, string>>,
  toolbarLayout: readonly ToolbarLayoutEntry[] = []
): SettingsSearchItem[] {
  if (!bindings) return [];
  const visibleTools = toolbarLayout.filter((t) => t.visible);
  const toolItems: SettingsSearchItem[] = TOOL_SLOT_SHORTCUT_ACTIONS.map((action, idx) => {
    const rawKey = bindings[action] || '';
    const keyDisplay = formatShortcutKeyLabel(rawKey);
    const item = visibleTools[idx];
    const toolLabelEn = item
      ? item.customSlot
        ? getCustomSlotDisplayName(item.customSlot)
        : getToolShortLabel(item.tool, 'en')
      : 'Empty toolbar slot';
    const toolLabelFa = item
      ? item.customSlot
        ? getCustomSlotDisplayName(item.customSlot)
        : getToolShortLabel(item.tool, 'fa')
      : 'اسلات خالی نوار ابزار';
    const actionLabelEn = getShortcutActionLabel(action, 'en');
    const actionLabelFa = getShortcutActionLabel(action, 'fa');
    return {
      id: `shortcut-${action}`,
      tab: 'shortcuts',
      icon: 'command',
      titleEn: `${actionLabelEn} — ${toolLabelEn}`,
      titleFa: `${actionLabelFa} — ${toolLabelFa}`,
      descEn: rawKey
        ? `Shortcut key [${keyDisplay}] for toolbar position #${idx + 1}`
        : `No key assigned for toolbar position #${idx + 1}`,
      descFa: rawKey
        ? `کلید میانبر [${keyDisplay}] برای جایگاه ${idx + 1} نوار ابزار`
        : `بدون کلید میانبر برای جایگاه ${idx + 1} نوار ابزار`,
      keywords: [
        'shortcut', 'key', 'rebind', action, `tool ${idx + 1}`,
        toolLabelEn, toolLabelFa, rawKey, keyDisplay,
        'شورتکات', 'میانبر',
      ],
      shortcutAction: action,
      shortcutKey: keyDisplay,
    };
  });
  const tabItems: SettingsSearchItem[] = TAB_SHORTCUT_ACTIONS.map((action) => {
    const rawKey = bindings[action] || '';
    const keyDisplay = formatShortcutKeyLabel(rawKey);
    const actionLabelEn = getShortcutActionLabel(action, 'en');
    const actionLabelFa = getShortcutActionLabel(action, 'fa');
    return {
      id: `shortcut-${action}`,
      tab: 'shortcuts',
      icon: 'bookOpen',
      titleEn: actionLabelEn,
      titleFa: actionLabelFa,
      descEn: rawKey
        ? `Switch open PDF tab with [${keyDisplay}]`
        : 'No shortcut assigned yet',
      descFa: rawKey
        ? `جابه‌جایی بین تب‌های باز با کلید [${keyDisplay}]`
        : 'کلید میانبری تعیین نشده است',
      keywords: [
        'shortcut', 'tab', 'next', 'prev', 'switch', action, rawKey, keyDisplay,
        'تب', 'بعدی', 'قبلی', 'سوییچ', 'میانبر',
      ],
      shortcutAction: action,
      shortcutKey: keyDisplay,
    };
  });
  return [...toolItems, ...tabItems];
}

export function searchSettings(
  query: string,
  lang: 'en' | 'fa' = 'en',
  bindings?: Readonly<Record<ShortcutAction, string>>,
  toolbarLayout: readonly ToolbarLayoutEntry[] = []
): SettingsSearchResult[] {
  const normQuery = normalizeSearchText(query);
  if (!normQuery) return [];
  const spelling = query.trim().toLowerCase();
  const tokens = normQuery.split(' ').filter(Boolean);
  if (tokens.length === 0) return [];

  const allItems = [...SETTINGS_SEARCH_CATALOG, ...buildDynamicShortcutItems(bindings, toolbarLayout)];
  const results: SettingsSearchResult[] = [];

  for (let i = 0; i < allItems.length; i++) {
    const item = allItems[i];
    const tabMeta = TAB_LABELS[item.tab];
    const titleEnN = normalizeSearchText(item.titleEn);
    const titleFaN = normalizeSearchText(item.titleFa);
    const descEnN = normalizeSearchText(item.descEn);
    const descFaN = normalizeSearchText(item.descFa);
    const tabEnN = normalizeSearchText(tabMeta.en);
    const tabFaN = normalizeSearchText(tabMeta.fa);
    const keyN = normalizeSearchText(item.shortcutKey || '');
    const keywordsN = item.keywords.map(normalizeSearchText);

    const primaryTitle = lang === 'fa' ? titleFaN : titleEnN;
    const altTitle = lang === 'fa' ? titleEnN : titleFaN;
    const combinedCompact = compactNoSpaces(
      `${titleEnN} ${titleFaN} ${descEnN} ${descFaN} ${tabEnN} ${tabFaN} ${keywordsN.join(' ')} ${keyN}`
    );

    let totalScore = 0;
    let allTokensMatched = true;

    for (let tIdx = 0; tIdx < tokens.length; tIdx++) {
      const tok = tokens[tIdx];
      const tokCompact = compactNoSpaces(tok);
      let tokenScore = 0;

      if (primaryTitle === tok || altTitle === tok) {
        tokenScore = 120;
      } else if (spelling !== normQuery && item.keywords.includes(spelling)) {
        // An exact spelling like نوآر beats an unrelated normalized prefix like نوار.
        tokenScore = 100;
      } else if (primaryTitle.startsWith(tok) || altTitle.startsWith(tok)) {
        tokenScore = 95;
      } else if (primaryTitle.includes(tok)) {
        tokenScore = 78;
      } else if (altTitle.includes(tok)) {
        tokenScore = 72;
      } else if (keywordsN.some((k) => k === tok)) {
        tokenScore = 66;
      } else if (keywordsN.some((k) => k.startsWith(tok) || k.includes(tok))) {
        tokenScore = 54;
      } else if (keyN && (keyN === tok || keyN.includes(tok))) {
        tokenScore = 50;
      } else if (descEnN.includes(tok) || descFaN.includes(tok)) {
        tokenScore = 40;
      } else if (tabEnN.includes(tok) || tabFaN.includes(tok)) {
        tokenScore = 30;
      } else if (tokCompact.length >= 2 && combinedCompact.includes(tokCompact)) {
        tokenScore = 36;
      } else if (
        tokCompact.length >= 3 &&
        (isOrderedSubsequence(tokCompact, compactNoSpaces(primaryTitle)) ||
          isOrderedSubsequence(tokCompact, compactNoSpaces(altTitle)))
      ) {
        tokenScore = 18;
      }

      if (tokenScore === 0) {
        allTokensMatched = false;
        break;
      }
      totalScore += tokenScore;
    }

    if (allTokensMatched) {
      // Slight tie-breaker boost for main catalog settings over individual numbered shortcut slots
      const catalogBoost = item.shortcutAction ? 0 : 4;
      results.push({
        item,
        score: totalScore + catalogBoost,
        title: lang === 'fa' ? item.titleFa : item.titleEn,
        desc: lang === 'fa' ? item.descFa : item.descEn,
        tabLabel: lang === 'fa' ? tabMeta.fa : tabMeta.en,
      });
    }
  }

  results.sort((a, b) => b.score - a.score);
  return results;
}

export function countMatchesByTab(
  results: readonly SettingsSearchResult[]
): Partial<Record<SettingsTab, number>> {
  const counts: Partial<Record<SettingsTab, number>> = {};
  for (let i = 0; i < results.length; i++) {
    const tab = results[i].item.tab;
    counts[tab] = (counts[tab] ?? 0) + 1;
  }
  return counts;
}

function charNorm(ch: string): string {
  return ch
    .replace(DIACRITICS_RE, '')
    .replace(/[يئ]/g, 'ی')
    .replace(/ك/g, 'ک')
    .replace(/[أإآٱ]/g, 'ا')
    .replace(/ة/g, 'ه')
    .replace(/\u200c/g, ' ')
    .toLowerCase();
}

/**
 * Escapes HTML safely and highlights occurrences of any search query token with
 * `<mark class="sg-search-hl">...</mark>`, preserving original Persian/English casing.
 */
export function highlightSearchMatch(text: string, query: string): string {
  const normQ = normalizeSearchText(query);
  if (!normQ || !text) return escapeHtml(text || '');

  const tokens = normQ.split(' ').filter((t) => t.length >= 1);
  if (tokens.length === 0) return escapeHtml(text);

  // Build parallel normalized string mapping back to original character indices
  const normChars: string[] = [];
  const origIndices: number[] = [];
  for (let i = 0; i < text.length; i++) {
    const mapped = charNorm(text[i]);
    for (let k = 0; k < mapped.length; k++) {
      normChars.push(mapped[k]);
      origIndices.push(i);
    }
  }
  const normText = normChars.join('');

  const intervals: Array<[number, number]> = [];
  for (const tok of tokens) {
    let from = 0;
    while (from < normText.length) {
      const idx = normText.indexOf(tok, from);
      if (idx === -1) break;
      const origStart = origIndices[idx];
      const origEnd = origIndices[idx + tok.length - 1] + 1;
      intervals.push([origStart, origEnd]);
      from = idx + tok.length;
    }
  }

  if (intervals.length === 0) return escapeHtml(text);

  intervals.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  const merged: Array<[number, number]> = [intervals[0]];
  for (let i = 1; i < intervals.length; i++) {
    const prev = merged[merged.length - 1];
    const cur = intervals[i];
    if (cur[0] <= prev[1]) {
      prev[1] = Math.max(prev[1], cur[1]);
    } else {
      merged.push(cur);
    }
  }

  let out = '';
  let cursor = 0;
  for (const [start, end] of merged) {
    if (start > cursor) out += escapeHtml(text.slice(cursor, start));
    out += `<mark class="sg-search-hl">${escapeHtml(text.slice(start, end))}</mark>`;
    cursor = end;
  }
  if (cursor < text.length) out += escapeHtml(text.slice(cursor));
  return out;
}

export function getSuggestedSearchChips(lang: 'en' | 'fa'): string[] {
  return lang === 'fa'
    ? ['پوسته', 'فشار قلم', 'وضوح', 'میانبرها', 'ذخیره خودکار']
    : ['Theme', 'Pressure', 'DPI', 'Shortcuts', 'Auto-Save'];
}
