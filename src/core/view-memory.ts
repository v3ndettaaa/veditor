// Browser memory hints are coarse and optional. Never raise cache ceilings
// above the desktop defaults, even on devices reporting lots of memory.
export function viewMemoryBudget(gib?: number) {
  const low = gib !== undefined && gib > 0 && gib <= 4;
  return {
    stashTabs: low ? 1 : 4,
    stashPixels: (low ? 8 : 24) * 1024 * 1024,
    inactiveSessions: low ? 1 : 2,
    inactiveHeavy: low ? 0 : 1,
    bitmapScale: low ? 0.5 : 1,
    previewAhead: low ? 2 : 4,
  };
}

export const viewBudget = viewMemoryBudget(
  typeof navigator === 'undefined' ? undefined : (navigator as Navigator & { deviceMemory?: number }).deviceMemory
);
