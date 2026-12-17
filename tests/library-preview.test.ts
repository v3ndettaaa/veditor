import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { renderLibraryPreview } from '../src/io/library-preview';
import { dequeueHiddenThumbnail, enqueueVisibleThumbnail, setThumbnailScrollPaused, stopBackgroundThumbnailQueue } from '../src/io/library-sync';
import { folderStatistics } from '../src/ui/library-state';

vi.mock('../src/io/library-preview', () => ({ renderLibraryPreview: vi.fn() }));
vi.mock('../src/io/storage', async importOriginal => ({
  ...await importOriginal<typeof import('../src/io/storage')>(),
  updateRecentThumbnail: vi.fn(),
  getStorageSafe: () => ({ getItem: () => '/books' })
}));

const render = vi.mocked(renderLibraryPreview);
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('window', { setTimeout });
  render.mockReset().mockResolvedValue('image');
});
afterEach(() => {
  stopBackgroundThumbnailQueue();
  setThumbnailScrollPaused(false);
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('cancels a previous folder and immediately drains newly visible work', async () => {
  const ready = vi.fn();
  let finish!: (value: string) => void;
  render.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  enqueueVisibleThumbnail('a', 'a.pdf', ready);
  enqueueVisibleThumbnail('b', 'b.pdf', ready);
  await vi.runAllTimersAsync();
  stopBackgroundThumbnailQueue();
  expect(render.mock.calls[0][1].aborted).toBe(true);
  enqueueVisibleThumbnail('c', 'c.pdf', ready);
  finish('late image');
  await vi.runAllTimersAsync();
  expect(render.mock.calls.map(call => call[0])).toEqual(['a.pdf', 'c.pdf']);
  expect(ready.mock.calls).toEqual([['c', 'image']]);
});

it('ignores hidden cards and resumes only visible work after scrolling', async () => {
  const ready = vi.fn();
  enqueueVisibleThumbnail('a', 'a.pdf', ready);
  setThumbnailScrollPaused(true);
  dequeueHiddenThumbnail('a');
  enqueueVisibleThumbnail('b', 'b.pdf', ready);
  await vi.runAllTimersAsync();
  expect(render).not.toHaveBeenCalled();
  setThumbnailScrollPaused(false);
  await vi.runAllTimersAsync();
  expect(ready.mock.calls).toEqual([['b', 'image']]);
});

it('counts nested documents and immediate child folders separately', () => {
  const folders = ['a', 'b', 'c'].map((id, index) => ({
    id, name: id, parentId: index ? 'ab'[index - 1] : null, createdAt: 1, color: 'blue', icon: 'book'
  }));
  const stats = folderStatistics(folders, { a: 1, b: 2, c: 4 });
  expect(stats.children.get('a')).toBe(1);
  expect([...stats.totals.values()]).toEqual([7, 6, 4]);
});
