// Let paints and input run between batches. scheduler.yield() alone can keep
// prioritizing the next save continuation over the animation in Chromium.
export type SaveCheckpoint = () => Promise<void>;

export function createSaveCheckpoint(): SaveCheckpoint {
  const budgetMs = 8;
  let deadline = performance.now() + budgetMs;
  return async () => {
    if (typeof window === 'undefined' || performance.now() < deadline) return;
    if (typeof scheduler !== 'undefined' && scheduler.postTask) {
      await scheduler.postTask(() => {}, {
        priority: document.hidden ? 'user-visible' : 'background',
      });
    } else {
      await new Promise<void>(resolve => setTimeout(resolve, 0));
    }
    deadline = performance.now() + budgetMs;
  };
}
