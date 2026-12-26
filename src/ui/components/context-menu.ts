/**
 * Themed annotation context menu shown on right-click.
 * Uses the same store/history pipeline as keyboard shortcuts so every action
 * remains undoable and visually consistent with the application theme.
 */

import { store } from '../../core/store';
import {
  history,
  BulkAddAnnotationsCommand,
  DeleteAnnotationsCommand,
  ModifyAnnotationCommand,
  ReorderAnnotationsCommand
} from '../../core/history';
import {
  Annotation,
  LatexAnnotation,
  LinkAnnotation,
  Point,
  StickyNoteAnnotation
} from '../../core/types';
import { pointerHandler } from '../../input/pointer-handler';
import {
  appendTextToStickyNote,
  cloneAnnotation,
  embedAnnotationsInStickyNote,
  getAnnotationSelectionBox,
  moveAnnotationsInZOrder,
  offsetAnnotation,
  selectionManager,
  wrapPlainTextForTextBox
} from '../../annotations/selection';
import { findExpandedStickyNoteTarget } from '../../annotations/tools/sticky-note';
import { textTool } from '../../annotations/tools/text';
import { resolveAnnotationFontFamily } from '../../core/fonts';
import { mergeBoundingBoxes } from '../../utils/geometry';
import { getIconSvg } from '../../utils/icons';
import { viewportManager } from '../../core/viewport';
import { pageActions } from '../../core/page-actions';
import { t, tr } from '../i18n';
import { cropDialog } from './crop-dialog';
import { sidePanelsInstance } from './side-panels';
import { addToMarkupLibrary } from './markup-library';
import { showToast } from './toast';
import { consumeDocumentPageContact } from '../popover-dismiss';

export interface AnnotationMenuTarget {
  pageIndex: number;
  point: Point;
  onRepaint: (pageIndex: number) => void;
}

export interface MenuAction {
  kind: 'action';
  id: string;
  label: string;
  icon: string;
  shortcut?: string;
  danger?: boolean;
  disabled?: boolean;
  run: () => void;
}

export interface MenuSeparator {
  kind: 'separator';
}

export type MenuEntry = MenuAction | MenuSeparator;

function makeAnnotationId(): string {
  return `ann_${Math.random().toString(36).substring(2, 10)}`;
}

/**
 * The one open menu, module-level so the canvas menu and the page-list menu can
 * never stack on top of each other.
 */
let activeMenuCleanup: (() => void) | null = null;

export function closeContextMenu(): void {
  if (activeMenuCleanup) {
    activeMenuCleanup();
    activeMenuCleanup = null;
  }
}

/**
 * Put a transparent hit target directly behind a context menu. Removing it on
 * pointerdown leaves the original press on a detached node, so the next click
 * cannot activate a control or start ink underneath. Keep secondary presses
 * native so the browser can target the next contextmenu at the exposed item.
 */
export function addContextMenuShield(menu: HTMLElement, dismiss: () => void): HTMLElement {
  const shield = document.createElement('div');
  shield.className = 'context-menu-shield';
  shield.setAttribute('aria-hidden', 'true');
  shield.addEventListener('pointerdown', (event) => {
    event.stopPropagation();
    if (event.button !== 2) event.preventDefault();
    // Keep the hit target through touchstart. Removing it earlier lets Chromium
    // synthesize a compatibility click on the newly exposed control.
    if (event.pointerType === 'touch') {
      shield.addEventListener('pointerup', dismiss, { once: true });
      return;
    }
    dismiss();
  });
  shield.addEventListener('touchstart', (event) => {
    event.preventDefault();
    shield.removeEventListener('pointerup', dismiss);
    dismiss();
  }, { passive: false });
  menu.before(shield);
  return shield;
}

/**
 * Renders a themed menu of `entries` at (x, y), clamped to the viewport, and
 * dismisses it on outside pointer-down, Escape, scroll or resize. Shared by the
 * canvas context menu and the page-list context menu so both look identical.
 */
export function openContextMenu(
  x: number,
  y: number,
  entries: MenuEntry[],
  {
    parent = document.body,
    shieldOutside = true,
    preferAbove = false
  }: { parent?: ParentNode; shieldOutside?: boolean; preferAbove?: boolean } = {}
): void {
  if (entries.length === 0) return;
  closeContextMenu();

  const reducedMotion = typeof window !== 'undefined' && (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false);
  const deferEntry = !reducedMotion && typeof requestAnimationFrame === 'function';

  const root = document.createElement('div');
  root.className = `annotation-context-menu${deferEntry ? ' is-pre-anim' : ''}`;
  root.setAttribute('role', 'menu');
  root.innerHTML = entries.map(entry => entry.kind === 'separator'
    ? '<div class="annotation-context-separator" role="separator"></div>'
    : `
      <button type="button" class="annotation-context-item${entry.danger ? ' is-danger' : ''}" data-menu-action="${entry.id}" role="menuitem"${entry.disabled ? ' disabled aria-disabled="true"' : ''}>
        <span class="annotation-context-icon">${getIconSvg(entry.icon, 14)}</span>
        <span class="annotation-context-label">${entry.label}</span>
        ${entry.shortcut ? `<span class="annotation-context-shortcut">${entry.shortcut}</span>` : ''}
      </button>
    `).join('');
  parent.appendChild(root);
  const shield = shieldOutside ? addContextMenuShield(root, closeContextMenu) : null;

  root.querySelectorAll<HTMLButtonElement>('[data-menu-action]').forEach(button => {
    const entry = entries.find(item => item.kind === 'action' && item.id === button.dataset.menuAction) as MenuAction | undefined;
    if (!entry) return;
    if (entry.disabled) return;
    button.addEventListener('click', () => {
      closeContextMenu();
      try {
        entry.run();
      } catch (err) {
        console.error('Context menu action failed:', err);
        showToast('That action could not be completed', 'error');
      }
    });
  });

  const position = () => {
    const width = root.offsetWidth || 220;
    const height = root.offsetHeight || entries.length * 34;
    const left = Math.max(8, Math.min(x, window.innerWidth - width - 8));
    const desiredTop = preferAbove ? y - height : y;
    const top = preferAbove && desiredTop >= 8
      ? desiredTop
      : Math.max(8, Math.min(y, window.innerHeight - height - 8));
    root.style.left = `${left}px`;
    root.style.top = `${top}px`;
  };
  position();
  if (deferEntry) {
    requestAnimationFrame(() => {
      if (!root.isConnected) return;
      position();
      void root.offsetWidth;
      root.classList.remove('is-pre-anim');
    });
  } else if (typeof requestAnimationFrame === 'function') {
    requestAnimationFrame(position);
  }

  const onPointerDown = (event: PointerEvent) => {
    if (event.target === shield || root.contains(event.target as Node)) return;
    if (!shieldOutside) consumeDocumentPageContact(event);
    closeContextMenu();
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === 'Escape') closeContextMenu();
  };
  const onViewportChange = () => closeContextMenu();
  window.addEventListener('pointerdown', onPointerDown, true);
  document.addEventListener('keydown', onKeyDown, true);
  document.getElementById('document-scroll-container')?.addEventListener('scroll', onViewportChange, { passive: true });
  window.addEventListener('resize', onViewportChange);
  activeMenuCleanup = () => {
    window.removeEventListener('pointerdown', onPointerDown, true);
    document.removeEventListener('keydown', onKeyDown, true);
    document.getElementById('document-scroll-container')?.removeEventListener('scroll', onViewportChange);
    window.removeEventListener('resize', onViewportChange);
    shield?.remove();
    root.classList.add('is-closing');
    window.setTimeout(() => {
      root.remove();
    }, 120);
  };

  root.querySelector<HTMLButtonElement>('[data-menu-action]')?.focus({ preventScroll: true });
}

export class AnnotationContextMenu {
  constructor(private _parent: ParentNode = document.body) {}

  /**
   * Builds and shows a menu for a canvas right-click. Always consumes the
   * event: on empty canvas the selection tool is activated and a
   * document-level menu is offered instead of leaking through to the browser
   * menu, which is never useful inside the editor.
   */
  public handleCanvasContextMenu(e: MouseEvent, target: AnnotationMenuTarget): boolean {
    const doc = store.activeDocument;
    if (!doc) return false;

    const annotations = doc.annotations[target.pageIndex] || [];
    const hit = selectionManager.findAnnotationAtPoint(target.point, annotations);

    if (hit && !store.selectedAnnotationIds.has(hit.id)) {
      store.setSuppressAutoPanels(true);
      store.selectAnnotation(hit.id);
      store.setSuppressAutoPanels(false);
    }

    const selectedOnPage = annotations.filter(a => store.selectedAnnotationIds.has(a.id));
    const selection = hit && selectedOnPage.length > 0 ? selectedOnPage : hit ? [hit] : [];
    const clipboard = store.clipboardAnnotations;

    if (selection.length === 0) {
      // Right-click on empty canvas: settle on the selection tool so the menu's
      // actions land on a tool the user can then drag with. The clipboard paste
      // is one of the entries this menu offers, so it is not a separate case.
      store.setActiveTool('select');
      this.open(e.clientX, e.clientY, this.buildEmptyAreaEntries(target));
      return true;
    }

    const entries: MenuEntry[] = [];
    if (selection.length === 1 && selection[0].type === 'link') {
      const linkAnn = selection[0] as LinkAnnotation;
      const followLabel = linkAnn.targetType === 'page'
        ? tr(`Go to Page ${(linkAnn.targetPageIndex ?? 0) + 1}`, `رفتن به صفحه ${(linkAnn.targetPageIndex ?? 0) + 1}`)
        : tr('Open link', 'باز کردن لینک');
      entries.push(
        {
          kind: 'action',
          id: 'follow-link',
          label: followLabel,
          icon: linkAnn.targetType === 'url' ? 'externalLink' : 'link',
          run: () => {
            window.app?.followLinkAnnotation?.(linkAnn);
          }
        },
        {
          kind: 'action',
          id: 'edit-link',
          label: tr('Edit link', 'ویرایش لینک'),
          icon: 'sliders',
          run: () => {
            void window.app?.editLinkAnnotation?.(linkAnn);
          }
        },
        { kind: 'separator' }
      );
    }
    if (selection.length === 1 && selection[0].type === 'latex') {
      const latexAnn = selection[0] as LatexAnnotation;
      entries.push(
        {
          kind: 'action',
          id: 'edit-latex',
          label: tr('Edit formula', 'ویرایش فرمول'),
          icon: 'latex',
          run: () => {
            void window.app?.editLatexAnnotation?.(latexAnn);
          }
        },
        { kind: 'separator' }
      );
    }
    if (selection.length === 1 && selection[0].type === 'sticky-note') {
      const note = selection[0] as StickyNoteAnnotation;
      if (!note.collapsed) {
        entries.push({
          kind: 'action',
          id: 'edit-note',
          label: 'Edit note text',
          icon: 'text',
          run: () => {
            const pageContainer = document.querySelector<HTMLElement>(`.pdf-page-container[data-page-index="${target.pageIndex}"]`);
            const scratchCanvas = pageContainer?.querySelector<HTMLCanvasElement>('.scratchpad-canvas');
            if (scratchCanvas) {
              pointerHandler.editExistingStickyNote(note, target.pageIndex, scratchCanvas, () => target.onRepaint(target.pageIndex));
            }
          }
        });
      }
      entries.push({
        kind: 'action',
        id: 'toggle-note-collapse',
        label: note.collapsed ? 'Expand note' : 'Collapse note to icon',
        icon: note.collapsed ? 'expand' : 'compress',
        run: () => {
          history.execute(new ModifyAnnotationCommand(target.pageIndex, note, {
            ...note,
            collapsed: !note.collapsed,
            updatedAt: Date.now()
          }));
          target.onRepaint(target.pageIndex);
        }
      });
      entries.push({ kind: 'separator' });
    }
    if (selection.length > 0) {
      entries.push(
        { kind: 'action', id: 'cut', label: 'Cut', icon: 'cut', run: () => this.cutSelection(target, selection) },
        { kind: 'action', id: 'copy', label: 'Copy', icon: 'copy', run: () => this.copySelection(selection) },
        { kind: 'action', id: 'add-markup', label: tr('Add to markup library', 'افزودن به کتابخانه نشانه‌ها'), icon: 'markups', run: () => addToMarkupLibrary(selection) },
        { kind: 'action', id: 'duplicate', label: 'Duplicate', icon: 'plus', shortcut: 'Ctrl+D', run: () => this.duplicateSelection(target, selection) },
        { kind: 'separator' },
        { kind: 'action', id: 'front', label: 'Bring to front', icon: 'arrowUp', run: () => this.reorderSelection(target, selection, 'front') },
        { kind: 'action', id: 'back', label: 'Send to back', icon: 'arrowDown', run: () => this.reorderSelection(target, selection, 'back') },
        { kind: 'separator' },
        { kind: 'action', id: 'properties', label: 'Properties', icon: 'sliders', run: () => this.openProperties(selection) },
        { kind: 'action', id: 'delete', label: selection.length > 1 ? `Delete ${selection.length} items` : 'Delete', icon: 'trash', danger: true, shortcut: 'Del', run: () => this.deleteSelection(target, selection) }
      );
    }
    if (clipboard.length > 0) {
      if (entries.length > 0) entries.push({ kind: 'separator' });
      entries.push({
        kind: 'action',
        id: 'paste',
        label: `Paste ${clipboard.length > 1 ? `${clipboard.length} items` : 'item'}`,
        icon: 'clipboard',
        run: () => this.pasteClipboard(target)
      });
    } else if (!store.preferInternalClipboard && store.clipboardText.trim().length > 0) {
      if (entries.length > 0) entries.push({ kind: 'separator' });
      entries.push({
        kind: 'action',
        id: 'paste-text',
        label: tr('Paste text', 'چسباندن متن'),
        icon: 'clipboard',
        run: () => this.pasteTextClipboard(target, store.clipboardText)
      });
    }

    this.open(e.clientX, e.clientY, entries);
    return true;
  }

  /** Actions offered when nothing is under the cursor. */
  private buildEmptyAreaEntries(target: AnnotationMenuTarget): MenuEntry[] {
    const doc = store.activeDocument;
    const clips = store.clipboardAnnotations;
    const entries: MenuEntry[] = [];
    const isNotebook = !!doc?.notebook;

    if (clips.length > 0) {
      entries.push({
        kind: 'action',
        id: 'paste',
        label: `Paste ${clips.length > 1 ? `${clips.length} items` : 'item'}`,
        icon: 'clipboard',
        run: () => this.pasteClipboard(target)
      });
      entries.push({ kind: 'separator' });
    } else if (!store.preferInternalClipboard && store.clipboardText.trim().length > 0) {
      entries.push({
        kind: 'action',
        id: 'paste-text',
        label: tr('Paste text', 'چسباندن متن'),
        icon: 'clipboard',
        run: () => this.pasteTextClipboard(target, store.clipboardText)
      });
      entries.push({ kind: 'separator' });
    }

    const pageAnnotations = doc ? (doc.annotations[target.pageIndex] || []) : [];
    entries.push({
      kind: 'action',
      id: 'select-all',
      label: tr('Select all on page', 'انتخاب همه موارد این صفحه'),
      icon: 'select',
      shortcut: 'Ctrl+A',
      disabled: pageAnnotations.length === 0,
      run: () => {
        store.setSelectedAnnotationIds(pageAnnotations.map(a => a.id));
        store.setActivePageIndex(target.pageIndex);
        target.onRepaint(target.pageIndex);
      }
    });

    entries.push({ kind: 'separator' });
    entries.push({
      kind: 'action',
      id: 'canvas-crop-page',
      label: t('sidebar.pages.crop'),
      icon: 'crop',
      disabled: isNotebook,
      run: () => { void cropDialog.open(target.pageIndex); }
    });
    entries.push({
      kind: 'action',
      id: 'canvas-extract-page',
      label: t('sidebar.pages.extract'),
      icon: 'extract',
      run: () => {
        void pageActions.extractPagesToFile([target.pageIndex]).then(ok => {
          if (ok) showToast(t('sidebar.pages.extracted', { count: 1 }), 'success');
        });
      }
    });
    entries.push({
      kind: 'action',
      id: 'canvas-merge-pdf',
      label: t('sidebar.pages.mergeAfter'),
      icon: 'merge',
      disabled: isNotebook,
      run: () => { sidePanelsInstance?.promptMergeExternalPdf(target.pageIndex + 1); }
    });

    entries.push({ kind: 'separator' });
    entries.push({ kind: 'action', id: 'fit-width', label: tr('Fit to width', 'تنظیم به عرض صفحه'), icon: 'fitWidth', run: () => viewportManager.fitToWidth() });
    entries.push({ kind: 'action', id: 'fit-page', label: tr('Fit to page', 'نمایش کامل صفحه'), icon: 'fitPage', run: () => viewportManager.fitToPage() });
    return entries;
  }

  public close(): void {
    closeContextMenu();
  }

  private copySelection(selection: Annotation[]): void {
    store.setClipboard(selection.map(cloneAnnotation));
    void navigator.clipboard?.writeText?.('').catch(() => {});
    showToast(selection.length > 1 ? `${selection.length} annotations copied` : 'Annotation copied', 'success');
  }

  private cutSelection(target: AnnotationMenuTarget, selection: Annotation[]): void {
    this.copySelection(selection);
    history.execute(new DeleteAnnotationsCommand(target.pageIndex, selection.map(cloneAnnotation)));
    store.clearSelection();
    target.onRepaint(target.pageIndex);
    showToast(selection.length > 1 ? `${selection.length} annotations cut` : 'Annotation cut', 'success');
  }

  private pasteClipboard(target: AnnotationMenuTarget): void {
    const source = store.clipboardAnnotations;
    if (source.length === 0) return;

    const doc = store.activeDocument;
    const pageAnns = doc?.annotations[target.pageIndex] || [];
    const targetSticky = !source.some(a => a.type === 'sticky-note')
      ? findExpandedStickyNoteTarget(pageAnns, {
          point: target.point,
          allowSelectedFallback: false
        })
      : null;

    if (targetSticky) {
      const { updatedNote, insertedItems } = embedAnnotationsInStickyNote(targetSticky, source, target.point);
      if (insertedItems.length > 0) {
        history.execute(new ModifyAnnotationCommand(target.pageIndex, targetSticky, updatedNote));
        store.setSelectedAnnotationIds([targetSticky.id]);
        target.onRepaint(target.pageIndex);
        showToast(
          insertedItems.length > 1
            ? tr(`${insertedItems.length} items pasted into sticky note`, `${insertedItems.length} مورد داخل یادداشت چسبان قرار گرفت`)
            : tr('Pasted into sticky note', 'داخل یادداشت چسبان قرار گرفت'),
          'success'
        );
        return;
      }
    }

    const sourceBox = mergeBoundingBoxes(source.map(getAnnotationSelectionBox));
    const dx = target.point.x - sourceBox.x;
    const dy = target.point.y - sourceBox.y;
    const now = Date.now();
    const clones = source.map(item => {
      const next = offsetAnnotation(item, dx, dy);
      next.id = makeAnnotationId();
      next.pageIndex = target.pageIndex;
      next.createdAt = now;
      next.updatedAt = now;
      return next;
    });

    history.execute(new BulkAddAnnotationsCommand(target.pageIndex, clones));
    store.setSelectedAnnotationIds(clones.map(a => a.id));
    target.onRepaint(target.pageIndex);
    showToast(clones.length > 1 ? `${clones.length} annotations pasted` : 'Annotation pasted', 'success');
  }

  private pasteTextClipboard(target: AnnotationMenuTarget, rawText: string): void {
    const doc = store.activeDocument;
    if (!doc) return;
    const pageAnns = doc.annotations[target.pageIndex] || [];
    const targetSticky = findExpandedStickyNoteTarget(pageAnns, {
      point: target.point,
      allowSelectedFallback: false
    });

    if (targetSticky) {
      const updated = appendTextToStickyNote(targetSticky, rawText);
      if (!updated) return;
      history.execute(new ModifyAnnotationCommand(target.pageIndex, targetSticky, updated));
      store.setSelectedAnnotationIds([targetSticky.id]);
      target.onRepaint(target.pageIndex);
      showToast(tr('Text pasted into sticky note', 'متن داخل یادداشت چسبان قرار گرفت'), 'success');
      return;
    }

    const wrapped = wrapPlainTextForTextBox(rawText);
    if (!wrapped.trim()) return;
    const tSettings = store.toolSettings;
    const textAnn = textTool.createTextAnnotation(
      target.point,
      target.pageIndex,
      'layer-default',
      wrapped,
      tSettings.fontSize || 16,
      resolveAnnotationFontFamily(tSettings.fontFamily),
      tSettings.textColor || '#111827',
      tSettings.textBgColor || 'transparent',
      tSettings.textAlign || 'left'
    );
    history.execute(new BulkAddAnnotationsCommand(target.pageIndex, [textAnn]));
    store.setSelectedAnnotationIds([textAnn.id]);
    target.onRepaint(target.pageIndex);
    showToast(tr('Text pasted onto page', 'متن روی صفحه قرار گرفت'), 'success');
  }

  private duplicateSelection(target: AnnotationMenuTarget, selection: Annotation[]): void {
    const now = Date.now();
    const clones = selection.map(item => {
      const next = offsetAnnotation(item, 12, 12);
      next.id = makeAnnotationId();
      next.pageIndex = target.pageIndex;
      next.createdAt = now;
      next.updatedAt = now;
      return next;
    });
    history.execute(new BulkAddAnnotationsCommand(
      target.pageIndex,
      clones,
      clones.length > 1 ? `Duplicate ${clones.length} annotations` : 'Duplicate annotation'
    ));
    store.setSelectedAnnotationIds(clones.map(a => a.id));
    target.onRepaint(target.pageIndex);
    showToast(clones.length > 1 ? `${clones.length} annotations duplicated` : 'Annotation duplicated', 'success');
  }

  private deleteSelection(target: AnnotationMenuTarget, selection: Annotation[]): void {
    history.execute(new DeleteAnnotationsCommand(target.pageIndex, selection.map(cloneAnnotation)));
    store.clearSelection();
    target.onRepaint(target.pageIndex);
    showToast(selection.length > 1 ? `${selection.length} annotations deleted` : 'Annotation deleted', 'success');
  }

  private reorderSelection(target: AnnotationMenuTarget, selection: Annotation[], position: 'front' | 'back'): void {
    const doc = store.activeDocument;
    if (!doc) return;
    const before = [...(doc.annotations[target.pageIndex] || [])];
    const after = moveAnnotationsInZOrder(before, selection.map(a => a.id), position);
    if (after.map(a => a.id).join(',') === before.map(a => a.id).join(',')) return;
    history.execute(new ReorderAnnotationsCommand(
      target.pageIndex,
      before.map(cloneAnnotation),
      after.map(cloneAnnotation),
      position === 'front' ? 'Bring annotation(s) to front' : 'Send annotation(s) to back'
    ));
    target.onRepaint(target.pageIndex);
  }

  private openProperties(selection: Annotation[]): void {
    store.setSelectedAnnotationIds(selection.map(a => a.id));
    store.setPropertiesPanelOpen(true);
  }

  private open(x: number, y: number, entries: MenuEntry[]): void {
    openContextMenu(x, y, entries, { parent: this._parent });
  }
}
