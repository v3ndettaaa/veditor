import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  __resetFullscreenForTests,
  enterWindowFullscreen,
  initFullscreenSync,
  isFullscreen,
  toggleFullscreen,
} from '../src/ui/fullscreen';

function createClassList() {
  const classes = new Set<string>();
  return {
    add: (...names: string[]) => names.forEach((n) => classes.add(n)),
    remove: (...names: string[]) => names.forEach((n) => classes.delete(n)),
    toggle: (name: string, force?: boolean) => {
      if (force === undefined) {
        if (classes.has(name)) {
          classes.delete(name);
          return false;
        }
        classes.add(name);
        return true;
      }
      if (force) classes.add(name);
      else classes.delete(name);
      return force;
    },
    contains: (name: string) => classes.has(name),
  };
}

interface MockDomEnv {
  windowTarget: EventTarget & {
    __VEDITOR_ELECTRON__?: unknown;
    setTimeout: typeof setTimeout;
    clearTimeout: typeof clearTimeout;
  };
  documentTarget: EventTarget & {
    body: { classList: ReturnType<typeof createClassList> };
    documentElement: { requestFullscreen: ReturnType<typeof vi.fn> };
    fullscreenElement: unknown;
    activeElement: null;
    querySelector: ReturnType<typeof vi.fn>;
    getElementById: ReturnType<typeof vi.fn>;
    exitFullscreen: ReturnType<typeof vi.fn>;
  };
  dispatchKey: (init: Partial<KeyboardEvent> & { key: string }) => {
    prevented: boolean;
    stoppedImmediate: boolean;
  };
}

function setupMockDom(): MockDomEnv {
  const windowTarget = Object.assign(new EventTarget(), {
    setTimeout,
    clearTimeout,
  }) as MockDomEnv['windowTarget'];

  const documentElement = {
    requestFullscreen: vi.fn(async () => {
      documentTarget.fullscreenElement = documentElement;
    }),
  };

  const documentTarget = Object.assign(new EventTarget(), {
    body: { classList: createClassList() },
    documentElement,
    fullscreenElement: null as unknown,
    activeElement: null,
    querySelector: vi.fn(() => null),
    getElementById: vi.fn(() => null),
    exitFullscreen: vi.fn(async () => {
      documentTarget.fullscreenElement = null;
    }),
  }) as MockDomEnv['documentTarget'];

  (globalThis as Record<string, unknown>).window = windowTarget;
  (globalThis as Record<string, unknown>).document = documentTarget;

  const dispatchKey = (init: Partial<KeyboardEvent> & { key: string }) => {
    let prevented = false;
    let stoppedImmediate = false;
    const event = new Event('keydown', { cancelable: true }) as Event & {
      key: string;
      ctrlKey: boolean;
      metaKey: boolean;
      altKey: boolean;
      shiftKey: boolean;
      repeat: boolean;
      defaultPrevented: boolean;
      preventDefault: () => void;
      stopImmediatePropagation: () => void;
    };
    event.key = init.key;
    event.ctrlKey = Boolean(init.ctrlKey);
    event.metaKey = Boolean(init.metaKey);
    event.altKey = Boolean(init.altKey);
    event.shiftKey = Boolean(init.shiftKey);
    event.repeat = Boolean(init.repeat);
    Object.defineProperty(event, 'defaultPrevented', {
      get: () => prevented,
    });
    event.preventDefault = () => {
      prevented = true;
    };
    event.stopImmediatePropagation = () => {
      stoppedImmediate = true;
    };
    windowTarget.dispatchEvent(event);
    return { prevented, stoppedImmediate };
  };

  return { windowTarget, documentTarget, dispatchKey };
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

describe('Fullscreen F11 shortcut & toggle', () => {
  const origWindow = (globalThis as Record<string, unknown>).window;
  const origDocument = (globalThis as Record<string, unknown>).document;
  let env: MockDomEnv;

  beforeEach(() => {
    __resetFullscreenForTests();
    env = setupMockDom();
  });

  afterEach(() => {
    __resetFullscreenForTests();
    if (origWindow === undefined) delete (globalThis as Record<string, unknown>).window;
    else (globalThis as Record<string, unknown>).window = origWindow;
    if (origDocument === undefined) delete (globalThis as Record<string, unknown>).document;
    else (globalThis as Record<string, unknown>).document = origDocument;
  });

  it('toggles DOM fullscreen on F11 press and exit', async () => {
    initFullscreenSync();

    const first = env.dispatchKey({ key: 'F11' });
    await flushMicrotasks();

    expect(first.prevented).toBe(true);
    expect(first.stoppedImmediate).toBe(true);
    expect(env.documentTarget.documentElement.requestFullscreen).toHaveBeenCalledTimes(1);
    expect(isFullscreen()).toBe(true);
    expect(env.documentTarget.body.classList.contains('is-fullscreen')).toBe(true);

    const second = env.dispatchKey({ key: 'F11' });
    await flushMicrotasks();

    expect(second.prevented).toBe(true);
    expect(env.documentTarget.exitFullscreen).toHaveBeenCalledTimes(1);
    expect(isFullscreen()).toBe(false);
    expect(env.documentTarget.body.classList.contains('is-fullscreen')).toBe(false);
  });

  it('toggles Electron native fullscreen via IPC when F11 is pressed', async () => {
    let electronFs = false;
    const setFullscreen = vi.fn(async (active: boolean) => {
      electronFs = active;
      return active;
    });
    env.windowTarget.__VEDITOR_ELECTRON__ = {
      isElectron: true,
      platform: 'linux',
      isFullscreen: vi.fn(async () => electronFs),
      setFullscreen,
      onFullscreenChanged: vi.fn(() => () => {}),
    };

    initFullscreenSync();
    await flushMicrotasks();

    env.dispatchKey({ key: 'F11' });
    await flushMicrotasks();

    expect(setFullscreen).toHaveBeenCalledWith(true);
    expect(isFullscreen()).toBe(true);

    env.dispatchKey({ key: 'F11' });
    await flushMicrotasks();

    expect(setFullscreen).toHaveBeenCalledWith(false);
    expect(isFullscreen()).toBe(false);
  });

  it('exits Full screen (in window) cleanly when F11 is pressed', async () => {
    initFullscreenSync();
    enterWindowFullscreen();

    expect(isFullscreen()).toBe(true);
    expect(env.documentTarget.body.classList.contains('window-fullscreen')).toBe(true);

    const res = env.dispatchKey({ key: 'F11' });
    await flushMicrotasks();

    expect(res.prevented).toBe(true);
    expect(isFullscreen()).toBe(false);
    expect(env.documentTarget.body.classList.contains('window-fullscreen')).toBe(false);
    expect(env.documentTarget.documentElement.requestFullscreen).not.toHaveBeenCalled();
  });

  it('ignores F11 with modifiers or auto-repeat', async () => {
    initFullscreenSync();

    for (const combo of [
      { key: 'F11', ctrlKey: true },
      { key: 'F11', altKey: true },
      { key: 'F11', shiftKey: true },
      { key: 'F11', metaKey: true },
      { key: 'F11', repeat: true },
    ]) {
      const res = env.dispatchKey(combo);
      await flushMicrotasks();
      expect(res.prevented).toBe(false);
    }

    expect(env.documentTarget.documentElement.requestFullscreen).not.toHaveBeenCalled();
    expect(isFullscreen()).toBe(false);
  });

  it('ignores overlapping toggleFullscreen calls while a toggle is in flight', async () => {
    let resolveReq!: () => void;
    env.documentTarget.documentElement.requestFullscreen.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveReq = resolve;
        })
    );

    const p1 = toggleFullscreen();
    const p2 = toggleFullscreen();

    expect(env.documentTarget.documentElement.requestFullscreen).toHaveBeenCalledTimes(1);
    resolveReq();
    await Promise.all([p1, p2]);
    expect(isFullscreen()).toBe(true);
  });
});
