import { store } from '../core/store';
import { history } from '../core/history';
import { viewportManager } from '../core/viewport';
import { pointerHandler } from './pointer-handler';
import { tr } from '../ui/i18n';
import type { ToolbarLayoutItem } from '../core/store';

const tools = [
  ['pen', 'Pen', 'قلم'],
  ['highlighter', 'Highlighter', 'ماژیک'],
  ['eraser', 'Eraser', 'پاک‌کن'],
  ['hand', 'Pan', 'جابه‌جایی'],
  ['select', 'Select', 'انتخاب'],
  ['lasso', 'Lasso', 'انتخاب آزاد'],
  ['text', 'Text', 'متن'],
  ['latex', 'LaTeX', 'فرمول'],
  ['sticky-note', 'Sticky note', 'یادداشت'],
  ['line', 'Line', 'خط'],
  ['arrow', 'Arrow', 'پیکان'],
  ['rectangle', 'Rectangle', 'مستطیل'],
  ['ellipse', 'Ellipse', 'بیضی'],
] as const;
const actions = [
  ['undo', 'Undo', 'واگرد'],
  ['redo', 'Redo', 'انجام دوباره'],
  ['ruler', 'Ruler', 'خط‌کش'],
  ['thicker', 'Thicker stroke', 'افزایش ضخامت'],
  ['thinner', 'Thinner stroke', 'کاهش ضخامت'],
  ['color', 'Ink color', 'رنگ جوهر'],
  ['next', 'Next page', 'صفحهٔ بعد'],
  ['prev', 'Previous page', 'صفحهٔ قبل'],
  ['in', 'Zoom in', 'بزرگ‌نمایی'],
  ['out', 'Zoom out', 'کوچک‌نمایی'],
  ['fit', 'Fit page', 'نمایش کل صفحه'],
  ['width', 'Fit width', 'تناسب با عرض'],
  ['sidebar', 'Sidebar', 'نوار کناری'],
  ['up', 'Scroll up', 'اسکرول بالا'],
  ['down', 'Scroll down', 'اسکرول پایین'],
  ['none', 'Disable button', 'غیرفعال کردن دکمه'],
] as const;
export function actionGroups(labelFor: (item: ToolbarLayoutItem) => string) {
  return [
    { title: tr('Tools', 'ابزارها'), items: tools.map(([id, en, fa]) => ({ id, label: tr(en, fa) })) },
    { title: tr('Commands', 'فرمان‌ها'), items: actions.map(([id, en, fa]) => ({ id, label: tr(en, fa) })) },
    {
      title: tr('Toolbar positions', 'جایگاه‌های نوار ابزار'),
      items: store.toolbarLayout
        .filter((t) => t.visible)
        .map((item, i) => ({ id: 'slot' + i, label: i + 1 + ' · ' + labelFor(item) })),
    },
  ];
}

export function performAction(action: string, temporary: boolean) {
  const doc = store.activeDocument;
  if (!doc) return;
  const tool = tools.find(([id]) => id === action)?.[0];
  if (tool) {
    if (store.isActiveDocumentReadOnly && tool !== 'select' && tool !== 'hand') return;
    return changeTool(() => store.setActiveTool(tool));
  }
  const viewport = viewportManager;
  switch (action) {
    case 'next':
    case 'prev': {
      if (pointerHandler.isPointerDown) pointerHandler.cancelActiveStroke?.();
      const page = store.activePageIndex + (action === 'next' ? 1 : -1);
      if (page >= 0 && page < doc.pageCount) viewport.scrollToPage(page);
      return;
    }
    case 'in':
    case 'out':
      viewport.zoomByFactor(action === 'in' ? 1.15 : 1 / 1.15);
      return;
    case 'fit':
      viewport.fitToPage();
      return;
    case 'width':
      viewport.fitToWidth();
      return;
    case 'sidebar':
      store.toggleSidebar();
      return;
    case 'up':
    case 'down':
      document.getElementById('document-scroll-container')?.scrollBy({ top: action === 'up' ? -200 : 200 });
      return;
  }
  if (store.isActiveDocumentReadOnly) return;
  if (action === 'undo') {
    if (pointerHandler.isPointerDown) pointerHandler.cancelActiveStroke?.();
    history.undo();
  } else if (action === 'redo') {
    if (pointerHandler.isPointerDown) pointerHandler.cancelActiveStroke?.();
    history.redo();
  } else if (action === 'ruler') store.toggleRuler();
  else if (action === 'thicker' || action === 'thinner') {
    const field =
      store.activeTool === 'highlighter'
        ? 'highlighterWidth'
        : store.activeTool === 'eraser'
          ? 'eraserWidth'
          : 'penWidth';
    const delta = (field === 'penWidth' ? 0.5 : 2) * (action === 'thicker' ? 1 : -1);
    store.updateToolSettings({ [field]: Math.max(0.5, Math.min(100, store.toolSettings[field] + delta)) });
  } else if (/^color:#[\da-f]{6}$/i.test(action)) {
    store.updateToolSettings({
      [store.activeTool === 'highlighter' ? 'highlighterColor' : 'penColor']: action.slice(6),
    });
  } else if (/^slot\d+$/.test(action)) {
    const item = store.toolbarLayout.filter((t) => t.visible)[Number(action.slice(4))];
    if (!item) return;
    if (!item.customSlot && (item.tool === 'signature' || item.tool === 'scratchpad')) {
      if (pointerHandler.isPointerDown) pointerHandler.cancelActiveStroke();
      if (item.tool === 'signature') store.setSignatureModalOpen(true);
      else store.setScratchpadOpen(true);
      return;
    }
    return changeTool(() => {
      if (item.customSlot) store.activateToolbarSlot(item.id);
      else store.setActiveTool(item.tool);
    });
  }

  function changeTool(apply: () => void) {
    const previous = store.activeTool;
    const slot = store.activeToolbarSlotId;
    pointerHandler.switchDeviceTool(apply);
    const appliedTool = store.activeTool;
    const appliedSlot = store.activeToolbarSlotId;
    if (temporary) return () => {
      if (store.activeDocument !== doc || store.activeTool !== appliedTool || store.activeToolbarSlotId !== appliedSlot) return;
      pointerHandler.switchDeviceTool(() => {
        if (slot && store.getCustomToolbarSlot(slot)) store.activateToolbarSlot(slot);
        else store.setActiveTool(previous);
      });
    };
  }
}
