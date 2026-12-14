import { describe, expect, it } from 'vitest';
import {
  defaultStarPromptState,
  GITHUB_REPO_URL,
  loadStarPromptState,
  markStarPromptStatus,
  recordStarPromptDocOpened,
  recordStarPromptInteraction,
  recordStarPromptUsage,
  shouldShowStarPrompt,
  STAR_PROMPT_MIN_ACTIVE_MS,
  STAR_PROMPT_QUICK_ACTIVE_MS,
  STAR_PROMPT_REMIND_DELAY_MS,
  STAR_PROMPT_STORAGE_KEY,
  type StorageLike
} from '../src/core/github-star-prompt';

function createMemoryStorage(initial: Record<string, string> = {}): StorageLike {
  const map = new Map<string, string>(Object.entries(initial));
  return {
    getItem(key: string) {
      return map.has(key) ? map.get(key)! : null;
    },
    setItem(key: string, value: string) {
      map.set(key, value);
    }
  };
}

describe('GitHub star prompt eligibility and persistence', () => {
  it('points to the official VEditor GitHub repository', () => {
    expect(GITHUB_REPO_URL).toBe('https://github.com/v3ndettaaa/veditor');
  });

  it('recovers gracefully from corrupt or partial localStorage data', () => {
    const corrupt = createMemoryStorage({ [STAR_PROMPT_STORAGE_KEY]: '{not-valid-json' });
    expect(loadStarPromptState(corrupt)).toEqual(defaultStarPromptState());

    const partial = createMemoryStorage({
      [STAR_PROMPT_STORAGE_KEY]: JSON.stringify({
        status: 'weird',
        activeUsageMs: -50,
        docsOpened: 2.9,
        interactions: 'bad'
      })
    });
    expect(loadStarPromptState(partial)).toEqual({
      status: 'pending',
      activeUsageMs: 0,
      docsOpened: 2,
      interactions: 0,
      lastPromptedAt: null
    });
  });

  it('requires genuine usage before prompting', () => {
    const store = createMemoryStorage();
    expect(shouldShowStarPrompt(loadStarPromptState(store))).toBe(false);

    // 3 minutes with zero docs and < 3 interactions is still not enough
    recordStarPromptUsage(STAR_PROMPT_MIN_ACTIVE_MS, store);
    expect(shouldShowStarPrompt(loadStarPromptState(store))).toBe(false);

    // Opening 1 doc makes it eligible
    recordStarPromptDocOpened(store);
    expect(shouldShowStarPrompt(loadStarPromptState(store))).toBe(true);
  });

  it('triggers via quick multi-doc path or interaction path', () => {
    const multiDocStore = createMemoryStorage();
    recordStarPromptUsage(STAR_PROMPT_QUICK_ACTIVE_MS, multiDocStore);
    recordStarPromptDocOpened(multiDocStore);
    expect(shouldShowStarPrompt(loadStarPromptState(multiDocStore))).toBe(false);
    recordStarPromptDocOpened(multiDocStore);
    expect(shouldShowStarPrompt(loadStarPromptState(multiDocStore))).toBe(true);

    const interactionStore = createMemoryStorage();
    recordStarPromptUsage(STAR_PROMPT_MIN_ACTIVE_MS, interactionStore);
    recordStarPromptInteraction(interactionStore);
    recordStarPromptInteraction(interactionStore);
    expect(shouldShowStarPrompt(loadStarPromptState(interactionStore))).toBe(false);
    recordStarPromptInteraction(interactionStore);
    expect(shouldShowStarPrompt(loadStarPromptState(interactionStore))).toBe(true);
  });

  it('respects the 7-day cooldown for "later" and permanent suppression for "starred"/"dismissed"', () => {
    const store = createMemoryStorage();
    recordStarPromptUsage(STAR_PROMPT_MIN_ACTIVE_MS, store);
    recordStarPromptDocOpened(store);
    expect(shouldShowStarPrompt(loadStarPromptState(store), 1_000_000)).toBe(true);

    markStarPromptStatus('later', 1_000_000, store);
    expect(shouldShowStarPrompt(loadStarPromptState(store), 1_000_000 + STAR_PROMPT_REMIND_DELAY_MS - 1)).toBe(false);
    expect(shouldShowStarPrompt(loadStarPromptState(store), 1_000_000 + STAR_PROMPT_REMIND_DELAY_MS)).toBe(true);

    markStarPromptStatus('starred', 2_000_000, store);
    expect(shouldShowStarPrompt(loadStarPromptState(store), 2_000_000 + STAR_PROMPT_REMIND_DELAY_MS * 10)).toBe(false);

    markStarPromptStatus('dismissed', 3_000_000, store);
    expect(shouldShowStarPrompt(loadStarPromptState(store), 3_000_000 + STAR_PROMPT_REMIND_DELAY_MS * 10)).toBe(false);
  });
});
