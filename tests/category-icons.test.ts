import { describe, expect, it } from 'vitest';
import {
  CATEGORY_COLOR_PRESETS,
  CATEGORY_ICONS,
  CATEGORY_ICON_GROUPS,
  filterCategoryIcons,
  getCategoryIconGroupMeta,
  getCategoryIconMeta
} from '../src/ui/category-icons';
import { getIconSvg } from '../src/utils/icons';

describe('Category icon studio library', () => {
  it('provides 72 unique icons organized across 8 valid groups', () => {
    expect(CATEGORY_ICONS.length).toBe(72);
    expect(CATEGORY_ICON_GROUPS.length).toBe(8);
    expect(CATEGORY_COLOR_PRESETS.length).toBe(12);

    const groupIds = new Set(CATEGORY_ICON_GROUPS.map(g => g.id));
    const seenIds = new Set<string>();

    for (const entry of CATEGORY_ICONS) {
      expect(seenIds.has(entry.id)).toBe(false);
      seenIds.add(entry.id);
      expect(groupIds.has(entry.group)).toBe(true);
      expect(entry.labelEn.trim().length).toBeGreaterThan(0);
      expect(entry.labelFa.trim().length).toBeGreaterThan(0);
      expect(getCategoryIconMeta(entry.id)).toBe(entry);
      expect(getCategoryIconGroupMeta(entry.group)?.id).toBe(entry.group);
    }

    // Every group should have icons assigned
    for (const group of CATEGORY_ICON_GROUPS) {
      const count = CATEGORY_ICONS.filter(i => i.group === group.id).length;
      expect(count).toBeGreaterThanOrEqual(8);
    }
  });

  it('renders a distinct, non-fallback SVG for every single category icon', () => {
    const fallbackSvg = getIconSvg('__nonexistent_icon_id__', 20, 1.75);
    expect(fallbackSvg).toContain('<svg');

    for (const entry of CATEGORY_ICONS) {
      const svg = getIconSvg(entry.id, 20, 1.75);
      expect(svg, `Icon "${entry.id}" should return valid SVG`).toContain('<svg');
      // Only 'pen' itself is allowed to match the fallback SVG (which is icons.pen)
      if (entry.id !== 'pen') {
        expect(svg, `Icon "${entry.id}" fell back to default pen icon`).not.toBe(fallbackSvg);
      }
    }
  });

  it('filters icons accurately by group, English/Persian labels, and keywords', () => {
    expect(filterCategoryIcons('', 'all').length).toBe(72);

    const studyIcons = filterCategoryIcons('', 'study');
    expect(studyIcons.length).toBeGreaterThan(0);
    expect(studyIcons.every(i => i.group === 'study')).toBe(true);

    const mathMatches = filterCategoryIcons('math', 'all').map(i => i.id);
    expect(mathMatches).toContain('calculator');
    expect(mathMatches).toContain('ruler');

    const bioMatches = filterCategoryIcons('bio', 'all').map(i => i.id);
    expect(bioMatches).toContain('dna');

    const gymMatches = filterCategoryIcons('gym', 'all').map(i => i.id);
    expect(gymMatches).toContain('dumbbell');

    const persianTravelMatches = filterCategoryIcons('سفر', 'all').map(i => i.id);
    expect(persianTravelMatches).toContain('plane');

    // Group + query narrows together
    const scopedStudy = filterCategoryIcons('book', 'science');
    expect(scopedStudy.length).toBe(0);

    // No match returns empty array
    expect(filterCategoryIcons('zzzz-not-an-icon', 'all')).toEqual([]);
  });
});
