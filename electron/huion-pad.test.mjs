import { test } from 'vitest';
import assert from 'node:assert/strict';
import { decodePad, matchesPad } from './huion-pad.cjs';

test('only matches a Huion H610X pad, never pen, keyboard or another shared-PID model', () => {
  const matches = (name) => matchesPad(name, '256c', '0064');
  assert.ok(matches('HUION Huion TabletH610x Pad'));
  assert.ok(matches('HUION_T212 Pad'));
  for (const name of ['Huion TabletH610x Pen', 'Huion TabletH610x Keyboard', 'Huion H640P Pad', 'Touchpad'])
    assert.equal(matches(name), false);
  assert.equal(matchesPad('Huion TabletH610x Pad', '0001', '0064'), false);
});

test('decodes all eight keys across partial reads and ignores repeats and unrelated events', () => {
  const events = [];
  const decode = decodePad((...event) => events.push(event));
  const record = (type, code, value) => {
    const bytes = Buffer.alloc(24);
    bytes.writeUInt16LE(type, 16);
    bytes.writeUInt16LE(code, 18);
    bytes.writeInt32LE(value, 20);
    return bytes;
  };
  const data = [record(1, 30, 1), record(3, 0x100, 1), record(1, 0x108, 1)];
  for (let i = 0; i < 8; i++) for (const value of [1, 2, 0]) data.push(record(1, 0x100 + i, value));
  const bytes = Buffer.concat(data);
  for (let i = 0; i < bytes.length; i += 17) decode(bytes.subarray(i, i + 17));
  assert.deepEqual(
    events,
    Array.from({ length: 8 }, (_, i) => [
      [i + 1, true],
      [i + 1, false],
    ]).flat()
  );
});

test('reads only the H610X pen switches, ignoring tip, pressure, motion and repeat', () => {
  assert.ok(matchesPad('Huion TabletH610x Pen', '256c', '0064', true));
  assert.equal(matchesPad('Huion TabletH610x Keyboard', '256c', '0064', true), false);
  const events = [];
  const decode = decodePad((...e) => events.push(e), true);
  for (const [type, code] of [
    [3, 0],
    [3, 24],
    [1, 0x14a],
    [1, 0x14b],
    [1, 0x14c],
  ]) {
    for (const value of [1, 2, 0]) {
      const data = Buffer.alloc(24);
      data.writeUInt16LE(type, 16);
      data.writeUInt16LE(code, 18);
      data.writeInt32LE(value, 20);
      decode(data);
    }
  }
  assert.deepEqual(events, [
    [-2, true],
    [-2, false],
    [-1, true],
    [-1, false],
  ]);
});
