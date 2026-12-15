/**
 * Floating History Controls Component (Bottom-Left)
 * Sculpted floating Undo / Redo capsule anchored to the bottom-left corner of
 * the viewport so history actions stay instantly reachable without cluttering
 * the drawing toolbar.
 */

import { shortcutManager, formatShortcutKeyLabel } from '../../input/shortcuts';
import { store } from '../../core/store';
import { history } from '../../core/history';
import { getIconSvg } from '../../utils/icons';
import { t, tr } from '../i18n';

export class HistoryControlsComponent {
  private _container: HTMLElement;
  private _isInitialized = false;
  private _lastBindings = '';
  private _lastLang: 'en' | 'fa' = store.appSettings.language;
  private _unsubHistory: (() => void) | null = null;

  constructor(container: HTMLElement) {
    this._container = container;
    store.subscribe(() => this.render());
    this._unsubHistory = history.onChange(() => this.render());
    this.render();
  }

  public destroy(): void {
    this._unsubHistory?.();
    this._unsubHistory = null;
  }

  public render(): void {
    const doc = store.activeDocument;
    if (!doc) {
      this._container.style.display = 'none';
      return;
    }

    const lang = store.appSettings.language;
    const readOnly = store.isActiveDocumentReadOnly;
    const canUndo = !readOnly && history.canUndo;
    const canRedo = !readOnly && history.canRedo;

    this._container.style.display = 'flex';
    this._container.classList.toggle('is-read-only', readOnly);
    this._container.setAttribute('aria-label', tr('Undo and Redo', 'واگرد و ازنو'));

    const { undo, redo, redoAlt } = shortcutManager.all();
    const signature = [undo, redo, redoAlt].join('|');
    if (!this._isInitialized || this._lastLang !== lang || signature !== this._lastBindings) {
      this._lastBindings = signature;
      this._lastLang = lang;
      this._container.innerHTML = `
        <button type="button"
                id="floating-undo-btn"
                class="view-btn history-btn"
                title="${t('undo')}"
                aria-label="${t('undo')}">
          ${getIconSvg('undo', 16)}
        </button>
        <div class="view-capsule-sep history-capsule-sep" aria-hidden="true"></div>
        <button type="button"
                id="floating-redo-btn"
                class="view-btn history-btn"
                title="${t('redo')}"
                aria-label="${t('redo')}">
          ${getIconSvg('redo', 16)}
        </button>
      `;
      for (const [action, keys] of [['undo', [undo]], ['redo', [redo, redoAlt]]] as const) {
        const button = this._container.querySelector<HTMLButtonElement>(`#floating-${action}-btn`)!;
        const hints = keys.filter(Boolean).map(formatShortcutKeyLabel).join(' / ');
        if (hints) button.title += ' (' + hints + ')';
        button.setAttribute('aria-label', button.title);
      }
      this.bindEvents();
      this._isInitialized = true;
    }

    this.updateButtonState(canUndo, canRedo, readOnly);
  }

  private updateButtonState(canUndo: boolean, canRedo: boolean, readOnly: boolean): void {
    const undoBtn = this._container.querySelector<HTMLButtonElement>('#floating-undo-btn');
    if (undoBtn) {
      undoBtn.disabled = !canUndo;
      undoBtn.setAttribute('aria-disabled', String(!canUndo));
      undoBtn.classList.toggle('is-readonly-disabled', readOnly);
    }

    const redoBtn = this._container.querySelector<HTMLButtonElement>('#floating-redo-btn');
    if (redoBtn) {
      redoBtn.disabled = !canRedo;
      redoBtn.setAttribute('aria-disabled', String(!canRedo));
      redoBtn.classList.toggle('is-readonly-disabled', readOnly);
    }
  }

  private bindEvents(): void {
    this._container.querySelector('#floating-undo-btn')?.addEventListener('click', () => {
      if (store.isActiveDocumentReadOnly || !history.canUndo) return;
      history.undo();
      store.setActivePageIndex(store.activePageIndex);
    });

    this._container.querySelector('#floating-redo-btn')?.addEventListener('click', () => {
      if (store.isActiveDocumentReadOnly || !history.canRedo) return;
      history.redo();
      store.setActivePageIndex(store.activePageIndex);
    });
  }
}
