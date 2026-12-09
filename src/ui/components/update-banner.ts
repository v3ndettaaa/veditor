/**
 * In-App Update Notification Banner
 *
 * Silently checks GitHub Releases on startup when `appSettings.checkUpdatesOnStartup`
 * is enabled (true by default), and presents a compact, non-blocking floating card
 * in the bottom-end corner when a newer build is available. Users can disable
 * automatic checks in Settings → About for 100% offline usage.
 */

import { store } from '../../core/store';
import {
  checkLatestGitHubRelease,
  dismissUpdateVersion,
  getDismissedUpdateVersion,
  shouldNotifyForUpdate,
  type ReleaseCheckResult
} from '../../core/update-checker';
import { autoUpdaterController, type UpdateProgressInfo } from '../../core/auto-updater';
import { getIconSvg } from '../../utils/icons';
import { escapeHtml } from '../../utils/html';
import { tr } from '../i18n';

const BANNER_ID = 'veditor-update-banner';

export class UpdateNotificationController {
  private _timer: number | null = null;
  private _activeRelease: ReleaseCheckResult | null = null;
  private _checkedOnce = false;
  private _lastLang: 'en' | 'fa' = store.appSettings.language;
  private _unsubscribeUpdater: (() => void) | null = null;

  public start(): void {
    store.subscribe(() => {
      if (store.appSettings.checkUpdatesOnStartup === false) {
        this.cancelTimer();
        this.dismissFromDom();
        return;
      }
      if (store.appSettings.language !== this._lastLang) {
        this._lastLang = store.appSettings.language;
        if (this._activeRelease && document.getElementById(BANNER_ID)) {
          this.renderBanner(this._activeRelease);
        }
      }
    });

    if (store.appSettings.checkUpdatesOnStartup === false) {
      return;
    }

    this._timer = window.setTimeout(() => {
      this._timer = null;
      void this.runCheck();
    }, 1800);
  }

  private cancelTimer(): void {
    if (this._timer !== null) {
      window.clearTimeout(this._timer);
      this._timer = null;
    }
  }

  private isAutoCheckEnabled(): boolean {
    return store.appSettings.checkUpdatesOnStartup !== false;
  }

  public async runCheck(): Promise<void> {
    if (this._checkedOnce) return;
    if (!this.isAutoCheckEnabled()) return;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return;

    this._checkedOnce = true;
    try {
      const result = await checkLatestGitHubRelease({ timeoutMs: 6500 });
      if (!this.isAutoCheckEnabled()) return;

      const shouldShow = shouldNotifyForUpdate({
        enabled: this.isAutoCheckEnabled(),
        currentVersion: result.currentVersion,
        latestVersion: result.latestVersion,
        dismissedVersion: getDismissedUpdateVersion(),
      });

      if (shouldShow) {
        this._activeRelease = result;
        this.renderBanner(result);
      }
    } catch (_) {
      // Stay silent when offline
    }
  }

  public renderBanner(release: ReleaseCheckResult): void {
    this.dismissFromDom(false);

    const card = document.createElement('aside');
    card.id = BANNER_ID;
    card.className = 'update-banner';
    card.setAttribute('role', 'status');
    card.setAttribute('aria-live', 'polite');
    card.setAttribute(
      'aria-label',
      tr(`New veditor update v${release.latestVersion} available`, `نسخه جدید v${release.latestVersion} در دسترس است`)
    );

    const safeLatest = escapeHtml(release.latestVersion);
    const safeCurrent = escapeHtml(release.currentVersion);
    const safeUrl = escapeHtml(release.releaseUrl);

    const updateDomWithProgress = (info: UpdateProgressInfo) => {
      const actionsEl = card.querySelector<HTMLElement>('.update-banner-actions');
      const descEl = card.querySelector<HTMLElement>('.update-banner-desc');
      if (!actionsEl || !descEl) return;

      if (info.state === 'downloading' || info.state === 'verifying' || info.state === 'applying' || info.state === 'restarting') {
        const pct = Math.max(0, Math.min(100, Math.round(info.percent)));
        descEl.textContent = info.statusText || tr('Downloading update in background…', 'در حال دانلود بروزرسانی در پس‌زمینه…');
        actionsEl.innerHTML = `
          <div class="update-banner-progress-wrap" style="width:100%;">
            <div class="update-banner-progress-bar-bg" style="width:100%;height:6px;background:rgba(255,255,255,0.12);border-radius:3px;overflow:hidden;margin-bottom:8px;">
              <div class="update-banner-progress-bar-fill" style="width:${pct}%;height:100%;background:var(--accent-color, #4f46e5);transition:width 0.2s ease;"></div>
            </div>
            <div style="display:flex;justify-content:space-between;align-items:center;font-size:12px;opacity:0.85;">
              <span class="tabular-nums">${pct}%</span>
              <button type="button" class="update-banner-secondary" data-update-retry style="padding:2px 8px;font-size:11px;">${tr('Cancel', 'لغو')}</button>
            </div>
          </div>
        `;
        actionsEl.querySelector('[data-update-retry]')?.addEventListener('click', () => {
          autoUpdaterController.reset();
          this.renderBanner(release);
        });
      } else if (info.state === 'error') {
        descEl.textContent = info.errorMsg || tr('Update download failed.', 'خطا در دانلود بروزرسانی.');
        actionsEl.innerHTML = `
          <button type="button" class="update-banner-primary" data-update-retry>
            <span>${tr('Retry Update', 'تلاش مجدد')}</span>
          </button>
          <a href="${safeUrl}" target="_blank" rel="noopener noreferrer" class="update-banner-secondary" style="text-align:center;padding:6px 12px;">
            ${tr('Manual Download', 'دانلود دستی')}
          </a>
        `;
        actionsEl.querySelector('[data-update-retry]')?.addEventListener('click', () => {
          void autoUpdaterController.startUpdate(release);
        });
      }
    };

    card.innerHTML = `
      <div class="update-banner-accent" aria-hidden="true"></div>
      <div class="update-banner-head">
        <span class="update-banner-emblem" aria-hidden="true">
          ${getIconSvg('sparkles', 16, 1.9)}
        </span>
        <div class="update-banner-copy">
          <div class="update-banner-title">${tr('New Version Available', 'نسخه جدید منتشر شد')}</div>
          <div class="update-banner-ver tabular-nums">
            <span class="update-ver-old">v${safeCurrent}</span>
            <span class="update-ver-arrow" aria-hidden="true">→</span>
            <span class="update-ver-new">v${safeLatest}</span>
          </div>
        </div>
        <button
          type="button"
          class="update-banner-close"
          data-update-close
          title="${tr('Dismiss', 'بستن')}"
          aria-label="${tr('Dismiss update notice', 'بستن اعلان بروزرسانی')}"
        >
          ${getIconSvg('close', 14, 2)}
        </button>
      </div>

      <p class="update-banner-desc">
        ${tr(
          'A newer release of veditor is ready with improvements and fixes.',
          'نسخه جدیدتر veditor با بهبودها و قابلیت‌های تازه آماده دریافت است.'
        )}
      </p>

      <div class="update-banner-actions">
        <button
          type="button"
          class="update-banner-primary"
          data-update-download
        >
          <span>${tr('Update Now', 'بروزرسانی اکنون')}</span>
          ${getIconSvg('refresh', 13, 2)}
        </button>
        <button type="button" class="update-banner-secondary" data-update-skip>
          ${tr('Skip Version', 'نادیده گرفتن')}
        </button>
      </div>

      <div class="update-banner-foot">
        <button type="button" class="update-banner-settings-link" data-update-settings>
          ${getIconSvg('settings', 11.5, 1.9)}
          <span>${tr('Auto-check settings', 'تنظیمات بررسی خودکار')}</span>
        </button>
      </div>
    `;

    card.querySelector('[data-update-close]')?.addEventListener('click', () => {
      this._unsubscribeUpdater?.();
      this.dismissFromDom(true);
    });

    card.querySelector('[data-update-skip]')?.addEventListener('click', () => {
      dismissUpdateVersion(release.latestVersion);
      this._activeRelease = null;
      this._unsubscribeUpdater?.();
      this.dismissFromDom(true);
    });

    card.querySelector('[data-update-settings]')?.addEventListener('click', () => {
      this._unsubscribeUpdater?.();
      this.dismissFromDom(true);
      store.settingsTabRequest = 'about';
      store.setSettingsModalOpen(true);
    });

    card.querySelector('[data-update-download]')?.addEventListener('click', () => {
      this._unsubscribeUpdater?.();
      this._unsubscribeUpdater = autoUpdaterController.subscribe((info) => {
        updateDomWithProgress(info);
      });
      void autoUpdaterController.startUpdate(release);
    });

    document.body.appendChild(card);
    requestAnimationFrame(() => {
      card.classList.add('is-visible');
    });
  }

  public dismissFromDom(animate = false): void {
    const existing = document.getElementById(BANNER_ID);
    if (!existing) return;
    if (!animate) {
      existing.remove();
      return;
    }
    existing.classList.remove('is-visible');
    existing.classList.add('is-leaving');
    window.setTimeout(() => {
      existing.remove();
    }, 200);
  }
}

export const updateNotificationController = new UpdateNotificationController();
