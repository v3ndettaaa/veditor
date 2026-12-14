/**
 * GitHub Star Prompt State & Eligibility Tracking
 *
 * Tracks genuine active usage locally and determines when to politely ask
 * satisfied users to star VEditor on GitHub, with permanent suppression on
 * star/dismiss and a 7-day cooldown on "Maybe later".
 */

export const GITHUB_REPO_URL = 'https://github.com/v3ndettaaa/veditor';
export const STAR_PROMPT_STORAGE_KEY = 'veditor_github_star_prompt_v1';
export const STAR_PROMPT_MIN_ACTIVE_MS = 3 * 60 * 1000;
export const STAR_PROMPT_QUICK_ACTIVE_MS = 90 * 1000;
export const STAR_PROMPT_REMIND_DELAY_MS = 7 * 24 * 60 * 60 * 1000;

export type StarPromptStatus = 'pending' | 'starred' | 'dismissed' | 'later';

export interface GitHubStarPromptState {
  status: StarPromptStatus;
  activeUsageMs: number;
  docsOpened: number;
  interactions: number;
  lastPromptedAt: number | null;
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

function resolveStorage(storage?: StorageLike | null): StorageLike | null {
  if (storage !== undefined) return storage;
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      return window.localStorage;
    }
  } catch {
    // Ignore storage access errors in restricted environments.
  }
  return null;
}

export function defaultStarPromptState(): GitHubStarPromptState {
  return {
    status: 'pending',
    activeUsageMs: 0,
    docsOpened: 0,
    interactions: 0,
    lastPromptedAt: null
  };
}

function isValidStatus(value: unknown): value is StarPromptStatus {
  return value === 'pending' || value === 'starred' || value === 'dismissed' || value === 'later';
}

export function loadStarPromptState(storage?: StorageLike | null): GitHubStarPromptState {
  const store = resolveStorage(storage);
  if (!store) return defaultStarPromptState();
  try {
    const raw = store.getItem(STAR_PROMPT_STORAGE_KEY);
    if (!raw) return defaultStarPromptState();
    const parsed = JSON.parse(raw) as Partial<GitHubStarPromptState> | null;
    if (!parsed || typeof parsed !== 'object') return defaultStarPromptState();
    return {
      status: isValidStatus(parsed.status) ? parsed.status : 'pending',
      activeUsageMs:
        typeof parsed.activeUsageMs === 'number' && Number.isFinite(parsed.activeUsageMs) && parsed.activeUsageMs >= 0
          ? parsed.activeUsageMs
          : 0,
      docsOpened:
        typeof parsed.docsOpened === 'number' && Number.isFinite(parsed.docsOpened) && parsed.docsOpened >= 0
          ? Math.floor(parsed.docsOpened)
          : 0,
      interactions:
        typeof parsed.interactions === 'number' && Number.isFinite(parsed.interactions) && parsed.interactions >= 0
          ? Math.floor(parsed.interactions)
          : 0,
      lastPromptedAt:
        typeof parsed.lastPromptedAt === 'number' && Number.isFinite(parsed.lastPromptedAt) && parsed.lastPromptedAt > 0
          ? parsed.lastPromptedAt
          : null
    };
  } catch {
    return defaultStarPromptState();
  }
}

export function saveStarPromptState(state: GitHubStarPromptState, storage?: StorageLike | null): void {
  const store = resolveStorage(storage);
  if (!store) return;
  try {
    store.setItem(STAR_PROMPT_STORAGE_KEY, JSON.stringify(state));
  } catch {
    // Ignore quota/private mode errors.
  }
}

export function shouldShowStarPrompt(state: GitHubStarPromptState, now: number = Date.now()): boolean {
  if (state.status === 'starred' || state.status === 'dismissed') {
    return false;
  }
  if (state.status === 'later') {
    if (state.lastPromptedAt === null || now - state.lastPromptedAt < STAR_PROMPT_REMIND_DELAY_MS) {
      return false;
    }
  }
  const hasStandardUsage =
    state.activeUsageMs >= STAR_PROMPT_MIN_ACTIVE_MS &&
    (state.docsOpened >= 1 || state.interactions >= 3);
  const hasQuickMultiDocUsage =
    state.activeUsageMs >= STAR_PROMPT_QUICK_ACTIVE_MS &&
    state.docsOpened >= 2;
  return hasStandardUsage || hasQuickMultiDocUsage;
}

export function recordStarPromptUsage(deltaMs: number, storage?: StorageLike | null): GitHubStarPromptState {
  const state = loadStarPromptState(storage);
  if (!Number.isFinite(deltaMs) || deltaMs <= 0) return state;
  if (state.status === 'starred' || state.status === 'dismissed') return state;
  const updated: GitHubStarPromptState = {
    ...state,
    activeUsageMs: state.activeUsageMs + deltaMs
  };
  saveStarPromptState(updated, storage);
  return updated;
}

export function recordStarPromptDocOpened(storage?: StorageLike | null): GitHubStarPromptState {
  const state = loadStarPromptState(storage);
  if (state.status === 'starred' || state.status === 'dismissed') return state;
  const updated: GitHubStarPromptState = {
    ...state,
    docsOpened: state.docsOpened + 1
  };
  saveStarPromptState(updated, storage);
  return updated;
}

export function recordStarPromptInteraction(storage?: StorageLike | null): GitHubStarPromptState {
  const state = loadStarPromptState(storage);
  if (state.status === 'starred' || state.status === 'dismissed') return state;
  const updated: GitHubStarPromptState = {
    ...state,
    interactions: state.interactions + 1
  };
  saveStarPromptState(updated, storage);
  return updated;
}

export function markStarPromptStatus(
  status: StarPromptStatus,
  now: number = Date.now(),
  storage?: StorageLike | null
): GitHubStarPromptState {
  const state = loadStarPromptState(storage);
  const updated: GitHubStarPromptState = {
    ...state,
    status,
    lastPromptedAt: now
  };
  saveStarPromptState(updated, storage);
  return updated;
}
