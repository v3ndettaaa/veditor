// The first group is anchored at Select. Selection variants are UI actions,
// not independent annotation tools, so they never enter the legacy tool order.
export const selectionIds = ['select', 'lasso', 'text-select'];

export function toolbarGroups(ids: string[], raw?: unknown, strict = false): string[][] {
  const remaining = new Set([...selectionIds, ...ids]);
  remaining.delete('hand');
  const groups: string[][] = [];
  if (raw !== undefined && !Array.isArray(raw) && strict) throw Error('Invalid groups');
  for (const group of Array.isArray(raw) ? raw : [selectionIds]) {
    if (!Array.isArray(group) || !group.length) {
      if (strict) throw Error('Invalid group');
      continue;
    }
    const valid: string[] = [];
    for (const id of group) {
      if (typeof id === 'string' && remaining.delete(id)) valid.push(id);
      else if (strict) throw Error('Unknown or duplicate group member');
    }
    if (valid.length) groups.push(valid);
  }
  const index = groups.findIndex((g) => g.includes('select'));
  const nav = index < 0 ? ['select'] : groups.splice(index, 1)[0];
  for (const id of selectionIds) if (!nav.includes(id) && remaining.has(id)) nav.push(id);
  for (const id of remaining) if (!selectionIds.includes(id)) groups.push([id]);
  return [['select', ...nav.filter((id) => id !== 'select')], ...groups];
}

// Dropping a toolbar stack moves it as a unit. A menu drag moves only one member.
export function moveGroup(
  groups: string[][],
  id: string,
  target: string,
  action: 'before' | 'after' | 'join' | 'end',
  single = false
) {
  const source = groups.find((g) => g.includes(id));
  const dest = groups.find((g) => g.includes(target));
  if (
    !source ||
    id === 'select' ||
    (!dest && action !== 'end') ||
    (source === dest && !single) ||
    id === target
  )
    return groups;
  const moving = single || source.includes('select') ? [id] : source;
  const next = groups.map((g) => g.filter((t) => !moving.includes(t))).filter((g) => g.length);
  const index = next.findIndex((g) => g.includes(target));
  if (action === 'end') next.push(moving);
  else if (index < 0) return groups;
  else if (action === 'join') next[index].push(...moving);
  else next.splice(Math.max(1, index + (action === 'after' ? 1 : 0)), 0, moving);
  return next;
}
