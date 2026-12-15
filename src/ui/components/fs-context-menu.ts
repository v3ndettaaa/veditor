/**
 * Floating Context Menu for File Explorer Nodes (PIPE_6)
 * Actions: Reveal (native shell/explorer), Rename (fs_rename), Delete (fs_remove).
 * Dismisses on outside pointerdown or Escape keypress.
 * Prevents XSS by escaping file names before DOM insertion.
 */

import { getElectronBridge } from '../../core/platform';
import { nativeRenameFile, nativeRemoveFile, FileNode } from '../../io/native-fs';
import { showToast } from './toast';
import { showAppConfirm, showAppPrompt } from './app-dialog';
import { tr } from '../i18n';

export function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

export class FSContextMenu {
  private element: HTMLElement | null = null;
  private activeDismissListener: ((e: PointerEvent) => void) | null = null;
  private activeKeydownListener: ((e: KeyboardEvent) => void) | null = null;

  public show(
    event: MouseEvent,
    node: FileNode,
    options: {
      onReloadNeeded?: () => void;
      onOpenFile?: (path: string) => void;
    } = {}
  ): void {
    event.preventDefault();
    event.stopPropagation();

    this.dismiss();

    const menu = document.createElement('div');
    menu.className = 'context-menu fs-context-menu';
    menu.style.position = 'fixed';
    menu.style.zIndex = '99999';

    const safeName = escapeHtml(node.name);

    menu.innerHTML = `
      <div class="menu-item menu-header-title"><strong>${safeName}</strong></div>
      <div class="menu-divider"></div>
      <button class="menu-item" id="ctx-action-open">Open</button>
      <button class="menu-item" id="ctx-action-reveal">Reveal in Explorer</button>
      <button class="menu-item" id="ctx-action-rename">Rename</button>
      <button class="menu-item danger" id="ctx-action-delete">Delete</button>
    `;

    document.body.appendChild(menu);
    this.element = menu;

    // Viewport bounds positioning
    const { clientX: x, clientY: y } = event;
    const menuWidth = 180;
    const menuHeight = 160;
    const posX = x + menuWidth > window.innerWidth ? Math.max(10, window.innerWidth - menuWidth - 10) : x;
    const posY = y + menuHeight > window.innerHeight ? Math.max(10, window.innerHeight - menuHeight - 10) : y;

    menu.style.left = `${posX}px`;
    menu.style.top = `${posY}px`;

    // Action bindings
    menu.querySelector('#ctx-action-open')?.addEventListener('click', () => {
      this.dismiss();
      if (!node.isDirectory && options.onOpenFile) {
        options.onOpenFile(node.path);
      }
    });

    menu.querySelector('#ctx-action-reveal')?.addEventListener('click', async () => {
      this.dismiss();
      try {
        const electron = getElectronBridge();
        if (electron) {
          const revealed = await electron.revealPath(node.path);
          if (!revealed) throw new Error('Reveal failed');
        } else {
          const { invoke } = await import('@tauri-apps/api/core');
          await invoke('plugin:shell|open', { path: node.path });
        }
      } catch (err) {
        showToast(`Could not reveal path: ${node.path}`, 'info');
      }
    });

    menu.querySelector('#ctx-action-rename')?.addEventListener('click', async () => {
      this.dismiss();
      const newName = await showAppPrompt({
        title: tr('Rename File', 'تغییر نام فایل'),
        message: tr('Enter a new name for this item:', 'نام جدید را وارد کنید:'),
        defaultValue: node.name,
        confirmLabel: tr('Rename', 'تغییر نام')
      });
      if (!newName || newName === node.name) return;

      const parentDir = node.path.substring(0, Math.max(node.path.lastIndexOf('/'), node.path.lastIndexOf('\\')));
      const newPath = `${parentDir}/${newName}`;

      const renamed = await nativeRenameFile(node.path, newPath);
      if (renamed) {
        showToast(tr(`Renamed to ${newName}`, `نام فایل به ${newName} تغییر یافت`), 'success');
        if (options.onReloadNeeded) options.onReloadNeeded();
      } else {
        showToast(tr('Could not rename file', 'تغییر نام فایل انجام نشد'), 'error');
      }
    });

    menu.querySelector('#ctx-action-delete')?.addEventListener('click', async () => {
      this.dismiss();
      const confirmed = await showAppConfirm({
        title: tr('Delete File', 'حذف فایل'),
        message: tr(
          `Are you sure you want to permanently delete "${node.name}"?`,
          `آیا مطمئن هستید که می‌خواهید «${node.name}» را برای همیشه حذف کنید؟`
        ),
        confirmLabel: tr('Delete', 'حذف'),
        tone: 'danger',
        danger: true
      });
      if (!confirmed) return;

      const removed = await nativeRemoveFile(node.path);
      if (removed) {
        showToast(tr(`Deleted ${node.name}`, `فایل ${node.name} حذف شد`), 'success');
        if (options.onReloadNeeded) options.onReloadNeeded();
      } else {
        showToast(tr('Could not delete file', 'حذف فایل انجام نشد'), 'error');
      }
    });

    // Dismiss listeners
    this.activeDismissListener = (e: PointerEvent) => {
      if (this.element && !this.element.contains(e.target as Node)) {
        this.dismiss();
      }
    };
    this.activeKeydownListener = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        this.dismiss();
      }
    };

    window.addEventListener('pointerdown', this.activeDismissListener, { capture: true });
    window.addEventListener('keydown', this.activeKeydownListener, { capture: true });
  }

  public dismiss(): void {
    if (this.activeDismissListener) {
      window.removeEventListener('pointerdown', this.activeDismissListener, { capture: true });
      this.activeDismissListener = null;
    }
    if (this.activeKeydownListener) {
      window.removeEventListener('keydown', this.activeKeydownListener, { capture: true });
      this.activeKeydownListener = null;
    }
    if (this.element) {
      const closingEl = this.element;
      this.element = null;
      closingEl.classList.add('is-closing');
      window.setTimeout(() => {
        closingEl.remove();
      }, 125);
    }
  }
}

export const fsContextMenu = new FSContextMenu();
