/**
 * GitHub Star Prompt Modal
 *
 * Presents a refined, non-intrusive appreciation card after meaningful usage,
 * inviting satisfied users to star VEditor on GitHub.
 */

import {
  GITHUB_REPO_URL,
  markStarPromptStatus,
} from '../../core/github-star-prompt';
import { openExternalUrl } from '../../core/platform';
import { escapeHtml } from '../../utils/html';
import { getIconSvg } from '../../utils/icons';
import { t } from '../i18n';
import { showToast } from './toast';

export type StarPromptOutcome = 'starred' | 'later' | 'dismissed';

export interface StarPromptOptions {
  onOpenUrl?: (url: string) => void | Promise<unknown>;
}

const GITHUB_OCTOCAT_SVG = `
  <svg class="star-prompt-gh-icon" width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
    <path d="M12 1.5C6.2 1.5 1.5 6.2 1.5 12c0 4.64 3.01 8.58 7.18 9.97.53.1.72-.23.72-.51 0-.25-.01-1.08-.01-1.96-2.92.63-3.54-1.24-3.54-1.24-.48-1.21-1.17-1.53-1.17-1.53-.96-.65.07-.64.07-.64 1.06.07 1.62 1.09 1.62 1.09.94 1.61 2.47 1.15 3.07.88.09-.68.37-1.15.67-1.41-2.33-.26-4.78-1.17-4.78-5.19 0-1.15.41-2.08 1.08-2.82-.11-.27-.47-1.34.1-2.79 0 0 .88-.28 2.89 1.08a10.05 10.05 0 0 1 5.26 0c2.01-1.36 2.89-1.08 2.89-1.08.57 1.45.21 2.52.1 2.79.68.74 1.08 1.67 1.08 2.82 0 4.03-2.46 4.92-4.8 5.18.38.33.72.97.72 1.96 0 1.42-.01 2.56-.01 2.91 0 .28.19.61.73.51A10.5 10.5 0 0 0 22.5 12c0-5.8-4.7-10.5-10.5-10.5Z"/>
  </svg>
`;

const STAR_HERO_SVG = `
  <svg class="star-prompt-star-svg" width="32" height="32" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
    <defs>
      <linearGradient id="veditor-star-grad" x1="0%" y1="0%" x2="100%" y2="100%">
        <stop offset="0%" stop-color="#fde68a"/>
        <stop offset="52%" stop-color="#fbbf24"/>
        <stop offset="100%" stop-color="#f59e0b"/>
      </linearGradient>
    </defs>
    <path fill="url(#veditor-star-grad)" d="M12 2.4c.44 0 .84.25 1.03.65l2.37 4.8c.16.33.47.56.83.61l5.3.77c.94.14 1.32 1.29.64 1.96l-3.83 3.74c-.26.25-.38.62-.32.98l.9 5.28c.16.94-.82 1.65-1.66 1.21l-4.74-2.49a1.15 1.15 0 0 0-1.06 0l-4.74 2.49c-.84.44-1.82-.27-1.66-1.21l.9-5.28c.06-.36-.06-.73-.32-.98L1.83 11.2c-.68-.67-.3-1.82.64-1.96l5.3-.77c.36-.05.67-.28.83-.61l2.37-4.8c.19-.4.59-.65 1.03-.65Z"/>
  </svg>
`;

const STAR_SMALL_SVG = `
  <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
    <path d="M12 2.6c.42 0 .8.24.98.62l2.31 4.68c.16.32.46.54.81.59l5.16.75c.91.13 1.27 1.25.62 1.89l-3.74 3.64c-.25.25-.37.6-.31.95l.88 5.14c.16.91-.8 1.6-1.61 1.17l-4.62-2.43a1.1 1.1 0 0 0-1.02 0l-4.62 2.43c-.81.43-1.77-.26-1.61-1.17l.88-5.14c.06-.35-.06-.7-.31-.95L1.9 11.13c-.65-.64-.29-1.76.62-1.89l5.16-.75c.35-.05.65-.27.81-.59l2.31-4.68c.18-.38.56-.62.98-.62Z"/>
  </svg>
`;

const ARROW_UP_RIGHT_SVG = `
  <svg class="star-prompt-arrow-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <path d="M7 17 17 7"/>
    <path d="M8 7h9v9"/>
  </svg>
`;

let activePromptPromise: Promise<StarPromptOutcome> | null = null;

export function showGitHubStarPrompt(opts?: StarPromptOptions): Promise<StarPromptOutcome> {
  if (typeof document === 'undefined' || !document.body) {
    return Promise.resolve('later');
  }
  if (activePromptPromise) {
    return activePromptPromise;
  }
  if (document.getElementById('github-star-prompt-overlay') || document.querySelector('.modal-overlay')) {
    return Promise.resolve('later');
  }

  const copy = {
    badge: t('starPrompt.badge'),
    title: t('starPrompt.title'),
    body: t('starPrompt.body'),
    starCta: t('starPrompt.starCta'),
    later: t('starPrompt.later'),
    dismiss: t('starPrompt.dismiss'),
    thanksToast: t('starPrompt.thanksToast')
  };
  const closeLabel = t('actions.close');
  const prevFocused = document.activeElement as HTMLElement | null;

  const promise = new Promise<StarPromptOutcome>((resolve) => {
    const overlay = document.createElement('div');
    overlay.id = 'github-star-prompt-overlay';
    overlay.className = 'modal-overlay star-prompt-overlay';
    overlay.innerHTML = `
      <div class="modal-dialog star-prompt-card" role="dialog" aria-modal="true" aria-labelledby="star-prompt-title" aria-describedby="star-prompt-body">
        <div class="star-prompt-hero" aria-hidden="true">
          <div class="star-prompt-glow"></div>
          <span class="star-prompt-sparkle is-s1"></span>
          <span class="star-prompt-sparkle is-s2"></span>
          <span class="star-prompt-sparkle is-s3"></span>
          <div class="star-prompt-emblem">
            ${STAR_HERO_SVG}
          </div>
          <button type="button" class="star-prompt-close" data-star-action="later" aria-label="${escapeHtml(closeLabel)}" title="${escapeHtml(closeLabel)}">
            ${getIconSvg('close', 14)}
          </button>
        </div>

        <div class="star-prompt-content">
          <span class="star-prompt-badge">
            ${GITHUB_OCTOCAT_SVG}
            <span>${escapeHtml(copy.badge)}</span>
          </span>
          <h2 id="star-prompt-title" class="star-prompt-title">${escapeHtml(copy.title)}</h2>
          <p id="star-prompt-body" class="star-prompt-body">${escapeHtml(copy.body)}</p>

          <div class="star-prompt-repo-pill" dir="ltr">
            ${GITHUB_OCTOCAT_SVG}
            <span>v3ndettaaa/veditor</span>
          </div>

          <button type="button" class="star-prompt-cta" data-star-action="star">
            <span class="star-prompt-cta-star">${STAR_SMALL_SVG}</span>
            <span class="star-prompt-cta-label">${escapeHtml(copy.starCta)}</span>
            ${ARROW_UP_RIGHT_SVG}
          </button>

          <div class="star-prompt-secondary-row">
            <button type="button" class="star-prompt-ghost-btn" data-star-action="later">
              ${escapeHtml(copy.later)}
            </button>
            <span class="star-prompt-dot" aria-hidden="true">·</span>
            <button type="button" class="star-prompt-ghost-btn is-muted" data-star-action="dismiss">
              ${escapeHtml(copy.dismiss)}
            </button>
          </div>
        </div>
      </div>
    `;

    document.body.appendChild(overlay);

    let settled = false;
    const closeWith = (outcome: StarPromptOutcome) => {
      if (settled) return;
      settled = true;
      window.removeEventListener('keydown', onKeyDown, true);
      activePromptPromise = null;

      markStarPromptStatus(outcome);
      if (outcome === 'starred') {
        const opener = opts?.onOpenUrl ?? openExternalUrl;
        try {
          void opener(GITHUB_REPO_URL);
        } catch {
          // Ignore opener failure
        }
        showToast(copy.thanksToast, 'success');
      }

      overlay.classList.add('is-closing');
      window.setTimeout(() => {
        overlay.remove();
        if (prevFocused && prevFocused.isConnected) {
          try {
            prevFocused.focus();
          } catch {
            // Ignore focus restore errors
          }
        }
      }, 170);
      resolve(outcome);
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        closeWith('later');
      } else if (e.key === 'Tab') {
        const focusables = Array.from(
          overlay.querySelectorAll<HTMLElement>('button:not([disabled])')
        );
        if (focusables.length === 0) return;
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first.focus();
        }
      }
    };

    overlay.addEventListener('pointerdown', (e) => {
      if (e.target === overlay) {
        closeWith('later');
      }
    });

    overlay.querySelector('[data-star-action="star"]')?.addEventListener('click', () => {
      closeWith('starred');
    });
    overlay.querySelectorAll('[data-star-action="later"]').forEach((btn) => {
      btn.addEventListener('click', () => closeWith('later'));
    });
    overlay.querySelector('[data-star-action="dismiss"]')?.addEventListener('click', () => {
      closeWith('dismissed');
    });

    window.addEventListener('keydown', onKeyDown, true);
    requestAnimationFrame(() => {
      overlay.querySelector<HTMLButtonElement>('[data-star-action="star"]')?.focus();
    });
  });

  activePromptPromise = promise;
  return promise;
}
