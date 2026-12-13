import { expect, it } from 'vitest';
import { moveGroup, toolbarGroups } from '../src/core/toolbar-groups';
import { exportProfile, importProfile } from '../src/core/toolbar-profiles';

const tools = ['hand', 'select', 'pen', 'highlighter', 'rectangle'];
const initial = toolbarGroups(tools);

it('detaches both selection variants and returns them without duplicates', () => {
  const one = moveGroup(initial, 'lasso', 'pen', 'before', true);
  const both = moveGroup(one, 'text-select', '', 'end', true);
  expect(both[0]).toEqual(['select']);
  expect(both[1]).toEqual(['lasso']);
  const back = moveGroup(both, 'lasso', 'select', 'join');
  expect(moveGroup(back, 'text-select', 'select', 'join')).toEqual(initial);
});

it('moves whole stacks and extracts one member from a menu', () => {
  const pair = moveGroup(initial, 'highlighter', 'pen', 'join');
  expect(pair[1]).toEqual(['pen', 'highlighter']);
  const moved = moveGroup(pair, 'highlighter', 'rectangle', 'after');
  expect(moved[2]).toEqual(pair[1]);
  expect(moveGroup(moved, 'pen', '', 'end', true).slice(1)).toEqual([
    ['rectangle'], ['highlighter'], ['pen'],
  ]);
});

it('preserves groups across profile exchange and rejects invalid members', () => {
  const groups = moveGroup(initial, 'highlighter', 'pen', 'join');
  const raw = JSON.stringify({ name: 'Read', tools, groups });
  expect(importProfile(exportProfile(importProfile(raw))).groups).toEqual(groups);
  for (const bad of [[['pen'], ['pen']], [['unknown']], [null]]) {
    expect(() => importProfile(JSON.stringify({ name: 'Read', tools, groups: bad }))).toThrow();
  }
});
