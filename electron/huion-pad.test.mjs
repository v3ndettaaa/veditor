import { test } from 'vitest';
import assert from 'node:assert/strict';
import { decodePad, matchesPad } from './huion-pad.cjs';

test('matches tablet Pad and Pen nodes across major vendors and rejects keyboards/mice/touchpads', () => {
  assert.ok(matchesPad('HUION Huion TabletH610x Pad', '256c', '0064'));
  assert.ok(matchesPad('HUION_T212 Pad', '256c', '0064'));
  assert.ok(matchesPad('Huion H640P Pad', '256c', '006d'));
  assert.ok(matchesPad('Huion H950P Pad', '256c', '006e'));
  assert.ok(matchesPad('Wacom Intuos S Pad', '056a', '0374'));
  assert.ok(matchesPad('XP-Pen Deco 01 V2 Pad', '28bd', '0905'));

  assert.ok(matchesPad('Huion TabletH610x Pen', '256c', '0064', true));
  assert.ok(matchesPad('Wacom Intuos S Pen', '056a', '0374', true));

  for (const name of [
    'Huion TabletH610x Pen',
    'Huion TabletH610x Keyboard',
    'Huion TabletH610x Mouse',
    'Huion TabletH610x Consumer Control',
    'Touchpad',
  ]) {
    assert.equal(matchesPad(name, '256c', '0064', false), false);
  }
  assert.equal(matchesPad('Huion TabletH610x Pad', '0001', '0064'), false);
  assert.equal(matchesPad('Huion TabletH610x Keyboard', '256c', '0064', true), false);
});

test('decodes up to 16 pad keys (0x100..0x10f and 0x130..0x135) and ignores repeats/unrelated events', () => {
  const events = [];
  const decode = decodePad((...event) => events.push(event));
  const record = (type, code, value) => {
    const bytes = Buffer.alloc(24);
    bytes.writeUInt16LE(type, 16);
    bytes.writeUInt16LE(code, 18);
    bytes.writeInt32LE(value, 20);
    return bytes;
  };
  const data = [record(1, 30, 1), record(3, 0x100, 1)];
  for (let i = 0; i < 16; i++) for (const value of [1, 2, 0]) data.push(record(1, 0x100 + i, value));
  for (const code of [0x130, 0x131]) for (const value of [1, 0]) data.push(record(1, code, value));
  const bytes = Buffer.concat(data);
  for (let i = 0; i < bytes.length; i += 17) decode(bytes.subarray(i, i + 17));
  assert.deepEqual(events, [
    ...Array.from({ length: 16 }, (_, i) => [
      [i + 1, true],
      [i + 1, false],
    ]).flat(),
    [11, true],
    [11, false],
    [12, true],
    [12, false],
  ]);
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
