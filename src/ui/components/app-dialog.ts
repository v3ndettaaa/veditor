/**
 * Custom App-Themed Modal Dialogs (Confirm, Unsaved Changes, Prompt, Alert)
 * Replaces native OS/browser popup boxes on Windows, Linux, and Web with
 * crisp modals matching veditor's dark/light theme, accent color, and RTL layout.
 */

import { escapeHtml } from '../../utils/html';
import { getIconSvg } from '../../utils/icons';
import { tr } from '../i18n';
import type { AutoRecoverSnapshot } from '../../io/autorecover';

export type AppDialogTone = 'warning' | 'danger' | 'info';

export interface AppConfirmOptions {
  title?: string;
  message: string;
  confirmLabel?: string;
  cancelLabel?: string;
  tone?: AppDialogTone;
  danger?: boolean;
}

export interface AppAlertOptions {
  title?: string;
  message: string;
  okLabel?: string;
  tone?: AppDialogTone;
}

export interface FileRecoveryDialogOptions {
  title?: string;
  message: string;
  recoveryPath: string;
  onShowFile?: () => void | Promise<void>;
}

export interface AppPromptOptions {
  title?: string;
  message?: string;
  defaultValue?: string;
  placeholder?: string;
  confirmLabel?: string;
  cancelLabel?: string;
}

export type UnsavedCloseChoice = 'save' | 'discard' | 'cancel';

export type AutoRecoverDialogResult = {
  action: 'restore' | 'discard' | 'later';
  selectedDocIds: string[];
};

const dialogStack: HTMLElement[] = [];

function topDialogOverlay(): HTMLElement | null {
  while (dialogStack.length > 0 && !dialogStack[dialogStack.length - 1].isConnected) {
    dialogStack.pop();
  }
  return dialogStack.length > 0 ? dialogStack[dialogStack.length - 1] : null;
}

function renderToneIcon(tone: AppDialogTone): string {
  if (tone === 'danger') {
    return `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/></svg>`;
  }
  if (tone === 'warning') {
    return `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>`;
  }
  return getIconSvg('info', 20);
}

function mountDialog<T>(
  cancelValue: T,
  buildHtml: () => string,
  wire: (
    overlay: HTMLElement,
    finish: (value: T) => void
  ) => { focusSelector?: string; onEnter?: () => void },
  options?: { persistent?: boolean }
): Promise<T> {
  if (typeof document === 'undefined' || !document.body) {
    return Promise.resolve(cancelValue);
  }

  const persistent = options?.persistent === true;

  // If a dialog is already open, focus it instead of stacking duplicates.
  const currentTop = topDialogOverlay();
  if (!persistent && currentTop) {
    const existingBtn = currentTop.querySelector<HTMLElement>('button, input');
    existingBtn?.focus();
    return Promise.resolve(cancelValue);
  }

  const prevFocused = document.activeElement as HTMLElement | null;

  return new Promise<T>((resolve) => {
    const overlay = document.createElement('div');
    overlay.className = 'modal-overlay app-dialog-overlay';
    overlay.innerHTML = buildHtml();
    if (currentTop) {
      currentTop.setAttribute('aria-hidden', 'true');
    }
    document.body.appendChild(overlay);
    dialogStack.push(overlay);

    let settled = false;
    const finish = (value: T) => {
      if (settled) return;
      settled = true;
      window.removeEventListener('keydown', onKeyDown, true);
      const stackIdx = dialogStack.lastIndexOf(overlay);
      if (stackIdx >= 0) {
        dialogStack.splice(stackIdx, 1);
      }
      const restoredTop = topDialogOverlay();
      if (restoredTop) {
        restoredTop.removeAttribute('aria-hidden');
      }
      overlay.classList.add('is-closing');
      window.setTimeout(() => {
        overlay.remove();
        if (topDialogOverlay() !== restoredTop) {
          return;
        }
        if (
          prevFocused &&
          prevFocused.isConnected &&
          (!restoredTop || restoredTop.contains(prevFocused))
        ) {
          try {
            prevFocused.focus();
          } catch {
            // Ignore focus restore failure
          }
        } else if (restoredTop) {
          const fallbackTarget = restoredTop.querySelector<HTMLElement>(
            'button:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex="-1"])'
          );
          try {
            fallbackTarget?.focus();
          } catch {
            // Ignore focus restore failure
          }
        }
      }, 160);
      resolve(value);
    };

    const { focusSelector, onEnter } = wire(overlay, finish);

    const onKeyDown = (e: KeyboardEvent) => {
      if (topDialogOverlay() !== overlay) {
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        if (!persistent) {
          finish(cancelValue);
        }
      } else if (e.key === 'Enter') {
        const active = document.activeElement as HTMLElement | null;
        if (active && overlay.contains(active) && active.tagName === 'BUTTON') {
          return; // Let the focused button handle Enter natively
        }
        if (onEnter) {
          e.preventDefault();
          e.stopPropagation();
          onEnter();
        }
      } else if (e.key === 'Tab') {
        const focusables = Array.from(
          overlay.querySelectorAll<HTMLElement>(
            'button:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex="-1"])'
          )
        );
        if (focusables.length === 0) return;
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        const active = document.activeElement as HTMLElement | null;
        if (!active || !overlay.contains(active)) {
          e.preventDefault();
          (e.shiftKey ? last : first).focus();
        } else if (e.shiftKey && active === first) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && active === last) {
          e.preventDefault();
          first.focus();
        }
      }
    };

    overlay.addEventListener('pointerdown', (e) => {
      if (topDialogOverlay() !== overlay) {
        return;
      }
      if (e.target === overlay && !persistent) {
        finish(cancelValue);
      }
    });

    window.addEventListener('keydown', onKeyDown, true);

    requestAnimationFrame(() => {
      if (topDialogOverlay() !== overlay) {
        return;
      }
      const target = focusSelector
        ? overlay.querySelector<HTMLElement>(focusSelector)
        : overlay.querySelector<HTMLElement>('.app-dialog-btn.is-primary, .app-dialog-btn.is-danger, button');
      target?.focus();
      if (target instanceof HTMLInputElement) {
        target.select();
      }
    });
  });
}

export function showAppConfirm(options: AppConfirmOptions): Promise<boolean> {
  if (typeof document === 'undefined' || !document.body) {
    return Promise.resolve(false);
  }
  const tone: AppDialogTone = options.tone ?? (options.danger ? 'danger' : 'warning');
  const title = options.title || tr('Confirm Action', 'تأیید عملیات');
  const confirmLabel = options.confirmLabel || tr('Continue', 'ادامه');
  const cancelLabel = options.cancelLabel || tr('Cancel', 'انصراف');
  const confirmClass = options.danger || tone === 'danger' ? 'is-danger' : 'is-primary';

  return mountDialog<boolean>(
    false,
    () => `
      <div class="modal-dialog app-dialog is-tone-${tone}" role="alertdialog" aria-modal="true" aria-labelledby="app-dialog-title" aria-describedby="app-dialog-desc">
        <div class="app-dialog-header">
          <div class="app-dialog-icon is-${tone}">${renderToneIcon(tone)}</div>
          <div class="app-dialog-copy">
            <h3 id="app-dialog-title" class="app-dialog-title">${escapeHtml(title)}</h3>
            <p id="app-dialog-desc" class="app-dialog-message">${escapeHtml(options.message)}</p>
          </div>
          <button type="button" class="app-dialog-close" data-dialog-action="cancel" aria-label="${escapeHtml(cancelLabel)}" title="${escapeHtml(cancelLabel)}">
            ${getIconSvg('close', 14)}
          </button>
        </div>
        <div class="app-dialog-actions">
          <button type="button" class="app-dialog-btn is-secondary" data-dialog-action="cancel">
            ${escapeHtml(cancelLabel)}
          </button>
          <button type="button" class="app-dialog-btn ${confirmClass}" data-dialog-action="confirm">
            ${escapeHtml(confirmLabel)}
          </button>
        </div>
      </div>
    `,
    (overlay: HTMLElement, finish: (val: boolean) => void) => {
      overlay.querySelectorAll('[data-dialog-action="cancel"]').forEach((btn: Element) => {
        btn.addEventListener('click', () => finish(false));
      });
      overlay.querySelector('[data-dialog-action="confirm"]')?.addEventListener('click', () => finish(true));
      return {
        focusSelector: '[data-dialog-action="confirm"]',
        onEnter: () => finish(true)
      };
    }
  );
}

export function showAppAlert(options: AppAlertOptions): Promise<void> {
  if (typeof document === 'undefined' || !document.body) {
    return Promise.resolve();
  }
  const tone: AppDialogTone = options.tone ?? 'info';
  const title = options.title || tr('Notice', 'اطلاع‌رسانی');
  const okLabel = options.okLabel || tr('OK', 'باشه');

  return mountDialog<void>(
    undefined,
    () => `
      <div class="modal-dialog app-dialog is-tone-${tone}" role="alertdialog" aria-modal="true" aria-labelledby="app-dialog-title" aria-describedby="app-dialog-desc">
        <div class="app-dialog-header">
          <div class="app-dialog-icon is-${tone}">${renderToneIcon(tone)}</div>
          <div class="app-dialog-copy">
            <h3 id="app-dialog-title" class="app-dialog-title">${escapeHtml(title)}</h3>
            <p id="app-dialog-desc" class="app-dialog-message">${escapeHtml(options.message)}</p>
          </div>
          <button type="button" class="app-dialog-close" data-dialog-action="ok" aria-label="${escapeHtml(okLabel)}">
            ${getIconSvg('close', 14)}
          </button>
        </div>
        <div class="app-dialog-actions">
          <button type="button" class="app-dialog-btn is-primary" data-dialog-action="ok">
            ${escapeHtml(okLabel)}
          </button>
        </div>
      </div>
    `,
    (overlay: HTMLElement, finish: (val: void) => void) => {
      overlay.querySelectorAll('[data-dialog-action="ok"]').forEach((btn: Element) => {
        btn.addEventListener('click', () => finish(undefined));
      });
      return {
        focusSelector: '[data-dialog-action="ok"]',
        onEnter: () => finish(undefined)
      };
    }
  );
}

export function showAppPrompt(options: AppPromptOptions): Promise<string | null> {
  if (typeof document === 'undefined' || !document.body) {
    return Promise.resolve(null);
  }
  const title = options.title || tr('Rename', 'تغییر نام');
  const confirmLabel = options.confirmLabel || tr('Save', 'ذخیره');
  const cancelLabel = options.cancelLabel || tr('Cancel', 'انصراف');

  return mountDialog<string | null>(
    null,
    () => `
      <div class="modal-dialog app-dialog is-tone-info" role="dialog" aria-modal="true" aria-labelledby="app-dialog-title">
        <div class="app-dialog-header">
          <div class="app-dialog-icon is-info">${getIconSvg('edit', 18)}</div>
          <div class="app-dialog-copy">
            <h3 id="app-dialog-title" class="app-dialog-title">${escapeHtml(title)}</h3>
            ${options.message ? `<p class="app-dialog-message">${escapeHtml(options.message)}</p>` : ''}
          </div>
          <button type="button" class="app-dialog-close" data-dialog-action="cancel" aria-label="${escapeHtml(cancelLabel)}">
            ${getIconSvg('close', 14)}
          </button>
        </div>
        <div class="app-dialog-body">
          <input
            type="text"
            class="app-dialog-input"
            id="app-dialog-prompt-input"
            dir="auto"
            value="${escapeHtml(options.defaultValue || '')}"
            placeholder="${escapeHtml(options.placeholder || '')}"
            autocomplete="off"
            spellcheck="false"
          />
        </div>
        <div class="app-dialog-actions">
          <button type="button" class="app-dialog-btn is-secondary" data-dialog-action="cancel">
            ${escapeHtml(cancelLabel)}
          </button>
          <button type="button" class="app-dialog-btn is-primary" data-dialog-action="confirm">
            ${escapeHtml(confirmLabel)}
          </button>
        </div>
      </div>
    `,
    (overlay: HTMLElement, finish: (val: string | null) => void) => {
      const input = overlay.querySelector<HTMLInputElement>('#app-dialog-prompt-input');
      const submit = () => {
        const val = (input?.value || '').trim();
        finish(val ? val : null);
      };
      overlay.querySelectorAll('[data-dialog-action="cancel"]').forEach((btn: Element) => {
        btn.addEventListener('click', () => finish(null));
      });
      overlay.querySelector('[data-dialog-action="confirm"]')?.addEventListener('click', submit);
      return {
        focusSelector: '#app-dialog-prompt-input',
        onEnter: submit
      };
    }
  );
}

/**
 * Custom app-themed dialog shown when closing veditor (or closing dirty tabs)
 * while one or more documents have unsaved edits.
 */
export function showUnsavedCloseDialog(docNames: string[]): Promise<UnsavedCloseChoice> {
  if (typeof document === 'undefined' || !document.body) {
    return Promise.resolve('cancel');
  }
  const multiple = docNames.length > 1;
  const title = tr('Unsaved Changes', 'تغییرات ذخیره‌نشده');
  const message = multiple
    ? tr(
        `You have unsaved changes in ${docNames.length} open documents. Save before closing?`,
        `در ${docNames.length} سند باز تغییرات ذخیره‌نشده وجود دارد. پیش از بستن ذخیره شوند؟`
      )
    : tr(
        'Do you want to save your changes before closing veditor?',
        'آیا می‌خواهید پیش از بستن برنامه تغییرات خود را ذخیره کنید؟'
      );

  const visibleNames = docNames.slice(0, 4);
  const extraCount = docNames.length - visibleNames.length;

  return mountDialog<UnsavedCloseChoice>(
    'cancel',
    () => `
      <div class="modal-dialog app-dialog is-unsaved is-tone-warning" role="alertdialog" aria-modal="true" aria-labelledby="app-dialog-title" aria-describedby="app-dialog-desc">
        <div class="app-dialog-header">
          <div class="app-dialog-icon is-warning">${renderToneIcon('warning')}</div>
          <div class="app-dialog-copy">
            <h3 id="app-dialog-title" class="app-dialog-title">${escapeHtml(title)}</h3>
            <p id="app-dialog-desc" class="app-dialog-message">${escapeHtml(message)}</p>
          </div>
          <button type="button" class="app-dialog-close" data-dialog-action="cancel" aria-label="${escapeHtml(tr('Cancel', 'انصراف'))}">
            ${getIconSvg('close', 14)}
          </button>
        </div>

        ${visibleNames.length > 0 ? `
          <div class="app-dialog-files">
            ${visibleNames
              .map(
                (name, idx) => `
                  <div class="app-dialog-file-item" style="--i:${idx}">
                    <span class="app-dialog-file-icon" aria-hidden="true">${getIconSvg('fileText', 13)}</span>
                    <span class="app-dialog-file-name" dir="auto" title="${escapeHtml(name)}">${escapeHtml(name)}</span>
                    <span class="app-dialog-file-dot" aria-hidden="true"></span>
                  </div>
                `
              )
              .join('')}
            ${extraCount > 0 ? `
              <div class="app-dialog-file-more">
                ${escapeHtml(tr(`+${extraCount} more unsaved document${extraCount > 1 ? 's' : ''}`, `+${extraCount} سند ذخیره‌نشده دیگر`))}
              </div>
            ` : ''}
          </div>
        ` : ''}

        <div class="app-dialog-actions is-split">
          <button type="button" class="app-dialog-btn is-danger-ghost" data-dialog-action="discard">
            ${escapeHtml(tr("Don't Save", 'بدون ذخیره ببند'))}
          </button>
          <div class="app-dialog-actions-right">
            <button type="button" class="app-dialog-btn is-secondary" data-dialog-action="cancel">
              ${escapeHtml(tr('Cancel', 'انصراف'))}
            </button>
            <button type="button" class="app-dialog-btn is-primary" data-dialog-action="save">
              ${getIconSvg('save', 14)}
              <span>${escapeHtml(tr('Save & Close', 'ذخیره و بستن'))}</span>
            </button>
          </div>
        </div>
      </div>
    `,
    (overlay: HTMLElement, finish: (val: UnsavedCloseChoice) => void) => {
      overlay.querySelectorAll('[data-dialog-action="cancel"]').forEach((btn: Element) => {
        btn.addEventListener('click', () => finish('cancel'));
      });
      overlay.querySelector('[data-dialog-action="discard"]')?.addEventListener('click', () => finish('discard'));
      overlay.querySelector('[data-dialog-action="save"]')?.addEventListener('click', () => finish('save'));
      return {
        focusSelector: '[data-dialog-action="save"]',
        onEnter: () => finish('save')
      };
    }
  );
}

function formatAutoRecoverTimestamp(ts: number): string {
  try {
    return new Intl.DateTimeFormat(undefined, {
      dateStyle: 'medium',
      timeStyle: 'short'
    }).format(new Date(ts));
  } catch {
    return new Date(ts).toLocaleString();
  }
}

/**
 * Shown on startup when one or more annotation-only AutoRecover snapshots exist
 * from an unexpected shutdown. Pressing Esc or clicking outside chooses `'later'`
 * so recoverable snapshots are never silently discarded.
 */
export function showAutoRecoverDialog(
  snapshots: AutoRecoverSnapshot[]
): Promise<AutoRecoverDialogResult> {
  if (typeof document === 'undefined' || !document.body || snapshots.length === 0) {
    return Promise.resolve({ action: 'later', selectedDocIds: [] });
  }

  const multiple = snapshots.length > 1;
  const latestTime = formatAutoRecoverTimestamp(snapshots[0].savedAt);
  const title = tr('Document Recovery', 'بازیابی اسناد');
  const message = multiple
    ? tr(
        `It looks like veditor did not close normally. Backup annotation snapshots (latest from ${latestTime}) are available. Restoring will load your unsaved annotations into the editor; the original PDF files on disk remain untouched until you save.`,
        `به نظر می‌رسد برنامه به‌درستی بسته نشده است. نسخه‌های پشتیبان از یادداشت‌های شما (آخرین مورد در ${latestTime}) موجود است. با بازیابی، یادداشت‌ها در ویرایشگر بارگذاری می‌شوند و فایل اصلی PDF روی دیسک تا زمان ذخیره شما تغییری نمی‌کند.`
      )
    : tr(
        `It looks like veditor did not close normally. A backup snapshot from ${latestTime} is available. Would you like to restore your work from that snapshot? Restoring keeps the original PDF on disk untouched until you save.`,
        `به نظر می‌رسد برنامه به‌درستی بسته نشده است. یک نسخه پشتیبان از زمان ${latestTime} موجود است. آیا می‌خواهید یادداشت‌های خود را بازیابی کنید؟ فایل اصلی PDF روی دیسک تا زمان ذخیره دستی شما بدون تغییر می‌ماند.`
      );

  const collectSelected = (overlay: HTMLElement): string[] => {
    if (!multiple) return [snapshots[0].docId];
    return Array.from(
      overlay.querySelectorAll<HTMLInputElement>('[data-ar-doc-check]:checked')
    ).map((el) => el.dataset.arDocCheck || '').filter(Boolean);
  };

  return mountDialog<AutoRecoverDialogResult>(
    { action: 'later', selectedDocIds: [] },
    () => `
      <div class="modal-dialog app-dialog is-unsaved is-autorecover is-tone-info" role="alertdialog" aria-modal="true" aria-labelledby="app-dialog-title" aria-describedby="app-dialog-desc">
        <div class="app-dialog-header">
          <div class="app-dialog-icon is-info">${getIconSvg('rotate', 20)}</div>
          <div class="app-dialog-copy">
            <h3 id="app-dialog-title" class="app-dialog-title">${escapeHtml(title)}</h3>
            <p id="app-dialog-desc" class="app-dialog-message">${escapeHtml(message)}</p>
          </div>
          <button type="button" class="app-dialog-close" data-dialog-action="later" aria-label="${escapeHtml(tr('Decide later', 'بعداً تصمیم می‌گیرم'))}" title="${escapeHtml(tr('Decide later', 'بعداً تصمیم می‌گیرم'))}">
            ${getIconSvg('close', 14)}
          </button>
        </div>

        <div class="app-dialog-files">
          ${snapshots
            .map((snap, idx) => {
              const timeStr = formatAutoRecoverTimestamp(snap.savedAt);
              const annLabel = tr(
                `${snap.annotationCount} annotation${snap.annotationCount === 1 ? '' : 's'}`,
                `${snap.annotationCount} یادداشت`
              );
              return `
                <label class="app-dialog-file-item" style="--i:${idx}">
                  ${
                    multiple
                      ? `<input type="checkbox" class="app-dialog-file-check" data-ar-doc-check="${escapeHtml(snap.docId)}" checked />`
                      : ''
                  }
                  <span class="app-dialog-file-icon" aria-hidden="true">${getIconSvg('fileText', 13)}</span>
                  <span class="app-dialog-file-name" dir="auto" title="${escapeHtml(snap.docName)}">${escapeHtml(snap.docName)}</span>
                  <span class="app-dialog-file-meta">${escapeHtml(`${annLabel} · ${timeStr}`)}</span>
                </label>
              `;
            })
            .join('')}
        </div>

        <div class="app-dialog-actions is-split">
          <button type="button" class="app-dialog-btn is-danger-ghost" data-dialog-action="discard">
            ${escapeHtml(tr('Discard', 'حذف نسخه بازیابی'))}
          </button>
          <div class="app-dialog-actions-right">
            <button type="button" class="app-dialog-btn is-secondary" data-dialog-action="later">
              ${escapeHtml(tr('Later', 'بعداً'))}
            </button>
            <button type="button" class="app-dialog-btn is-primary" data-dialog-action="restore">
              ${getIconSvg('rotate', 14)}
              <span>${escapeHtml(tr('Restore Snapshot', 'بازیابی یادداشت‌ها'))}</span>
            </button>
          </div>
        </div>
      </div>
    `,
    (overlay: HTMLElement, finish: (val: AutoRecoverDialogResult) => void) => {
      const restoreBtn = overlay.querySelector<HTMLButtonElement>('[data-dialog-action="restore"]');
      const syncRestoreBtnState = () => {
        if (!restoreBtn || !multiple) return;
        restoreBtn.disabled = collectSelected(overlay).length === 0;
      };
      overlay.querySelectorAll<HTMLInputElement>('[data-ar-doc-check]').forEach((cb) => {
        cb.addEventListener('change', syncRestoreBtnState);
      });

      overlay.querySelectorAll('[data-dialog-action="later"]').forEach((btn: Element) => {
        btn.addEventListener('click', () => finish({ action: 'later', selectedDocIds: [] }));
      });
      overlay.querySelector('[data-dialog-action="discard"]')?.addEventListener('click', () => {
        finish({ action: 'discard', selectedDocIds: snapshots.map((s) => s.docId) });
      });
      restoreBtn?.addEventListener('click', () => {
        const selectedDocIds = collectSelected(overlay);
        if (selectedDocIds.length === 0) return;
        finish({ action: 'restore', selectedDocIds });
      });
      return {
        focusSelector: '[data-dialog-action="restore"]',
        onEnter: () => {
          const selectedDocIds = collectSelected(overlay);
          if (selectedDocIds.length > 0) {
            finish({ action: 'restore', selectedDocIds });
          }
        }
      };
    }
  );
}

/**
 * Persistent critical recovery dialog shown when Windows `ReplaceFileW` fails
 * with error 1177 and automatic rollback cannot restore the original file.
 * Stays open until the user explicitly confirms; Escape and backdrop clicks
 * do not dismiss it.
 */
export function showFileRecoveryDialog(options: FileRecoveryDialogOptions): Promise<void> {
  if (typeof document === 'undefined' || !document.body) {
    return Promise.resolve();
  }
  const title = options.title || tr('Original File Recovery Required', 'نیاز به بازیابی فایل اصلی');
  const pathLabel = tr('Preserved original file path', 'مسیر فایل اصلی حفظ‌شده');
  const showFileLabel = tr('Show File', 'نمایش فایل');
  const copyPathLabel = tr('Copy Path', 'کپی مسیر');
  const copiedLabel = tr('Copied', 'کپی شد');
  const confirmLabel = tr('I Understand', 'متوجه شدم');

  return mountDialog<void>(
    undefined,
    () => `
      <div class="modal-dialog app-dialog is-tone-danger is-recovery" role="alertdialog" aria-modal="true" aria-labelledby="app-dialog-title" aria-describedby="app-dialog-desc">
        <div class="app-dialog-header">
          <div class="app-dialog-icon is-danger">${renderToneIcon('danger')}</div>
          <div class="app-dialog-copy">
            <h3 id="app-dialog-title" class="app-dialog-title">${escapeHtml(title)}</h3>
            <p id="app-dialog-desc" class="app-dialog-message">${escapeHtml(options.message)}</p>
          </div>
        </div>
        <div class="app-dialog-body">
          <label class="app-dialog-recovery-label" for="app-dialog-recovery-path">${escapeHtml(pathLabel)}</label>
          <input
            type="text"
            readonly
            dir="ltr"
            class="app-dialog-input app-dialog-recovery-path"
            id="app-dialog-recovery-path"
            value="${escapeHtml(options.recoveryPath)}"
            spellcheck="false"
          />
        </div>
        <div class="app-dialog-actions is-split">
          <div class="app-dialog-actions-left">
            <button type="button" class="app-dialog-btn is-secondary" data-dialog-action="show-file">
              ${getIconSvg('folder', 14)}
              <span>${escapeHtml(showFileLabel)}</span>
            </button>
            <button type="button" class="app-dialog-btn is-secondary" data-dialog-action="copy-path">
              ${getIconSvg('copy', 14)}
              <span>${escapeHtml(copyPathLabel)}</span>
            </button>
          </div>
          <div class="app-dialog-actions-right">
            <button type="button" class="app-dialog-btn is-danger" data-dialog-action="confirm">
              ${escapeHtml(confirmLabel)}
            </button>
          </div>
        </div>
      </div>
    `,
    (overlay: HTMLElement, finish: (val: void) => void) => {
      const pathInput = overlay.querySelector<HTMLInputElement>('#app-dialog-recovery-path');
      pathInput?.addEventListener('click', () => {
        pathInput.select();
      });

      overlay.querySelector('[data-dialog-action="show-file"]')?.addEventListener('click', () => {
        void options.onShowFile?.();
      });

      const copyBtn = overlay.querySelector<HTMLButtonElement>('[data-dialog-action="copy-path"]');
      let resetTimer: number | undefined;
      copyBtn?.addEventListener('click', () => {
        void (async () => {
          let copied = false;
          try {
            if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
              await navigator.clipboard.writeText(options.recoveryPath);
              copied = true;
            }
          } catch {
            // Fall back to execCommand below
          }
          if (!copied && pathInput) {
            try {
              pathInput.select();
              copied = typeof document.execCommand === 'function' && document.execCommand('copy');
            } catch {
              copied = false;
            }
          }
          if (copied && copyBtn && overlay.isConnected) {
            copyBtn.innerHTML = `${getIconSvg('check', 14)}<span>${escapeHtml(copiedLabel)}</span>`;
            if (resetTimer !== undefined && typeof window !== 'undefined') {
              window.clearTimeout(resetTimer);
            }
            if (typeof window !== 'undefined') {
              resetTimer = window.setTimeout(() => {
                if (overlay.isConnected) {
                  copyBtn.innerHTML = `${getIconSvg('copy', 14)}<span>${escapeHtml(copyPathLabel)}</span>`;
                }
              }, 2000);
            }
          }
        })();
      });

      overlay.querySelector('[data-dialog-action="confirm"]')?.addEventListener('click', () => {
        if (resetTimer !== undefined && typeof window !== 'undefined') {
          window.clearTimeout(resetTimer);
        }
        finish(undefined);
      });

      return {
        focusSelector: '[data-dialog-action="show-file"]'
      };
    },
    { persistent: true }
  );
}
