import test from 'node:test';
import assert from 'node:assert/strict';
import { duration, bytes, formatStat, formatCores } from '../src/model/format.js';

test('duration and bytes format as text', () => {
  assert.equal(duration(75), '1m 15s');
  assert.equal(bytes(1536), '1.5 KB');
});

test('formatCores: cores, never a bare percent that reads as a share of the machine', () => {
  assert.deepEqual(formatCores(114, 12), { short: '1.1 cores', long: '1.1 of 12 cores · 10% of the machine' });
  assert.deepEqual(formatCores(114), { short: '1.1 cores', long: '1.1 cores' }, 'the core count of the machine is not known');
  assert.equal(formatCores(100, 12).short, '1.0 core');
  assert.equal(formatCores(640, 16).long, '6.4 of 16 cores · 40% of the machine');
  assert.equal(formatCores(0, 8).long, '0.0 of 8 cores · 0% of the machine');
  assert.equal(formatCores(4, 8).short, '0.0 cores');
  assert.equal(formatCores(35, 8).short, '0.4 cores');
  assert.equal(formatCores(1920, 32).long, '19.2 of 32 cores · 60% of the machine');
});

test('formatStat: every kind as text, a bad value never throws', () => {
  assert.equal(formatStat({ kind: 'bytes', value: 2048 }), '2.0 KB');
  assert.equal(formatStat({ kind: 'duration', value: 61 }), '1m 01s');
  assert.equal(formatStat({ kind: 'percent', value: 12.6 }), '13%');
  assert.equal(formatStat({ kind: 'number', value: 1234, unit: 'units' }), '1,234 units');
  assert.equal(formatStat({ kind: 'number', value: 1.26 }), '1.3');
  assert.match(formatStat({ kind: 'time', value: 1_700_000_000_000 }), /\d/);
  assert.equal(formatStat({ kind: 'text', value: 'box' }), 'box');
  assert.equal(formatStat({ kind: 'code', value: 'a b' }), 'a b');
  assert.equal(formatStat({ kind: 'bytes', value: 'oops' }), 'oops');
  assert.equal(formatStat({ kind: 'text', value: undefined }), '');
});
