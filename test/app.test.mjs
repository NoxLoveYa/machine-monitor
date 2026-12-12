import test from 'node:test';
import assert from 'node:assert/strict';
import { prune, duration, bytes } from '../public/app.js';

test('prune drops the entries whose key is no longer present (machines and disks that went away)', () => {
  const cols = new Map([['a', 1], ['b', 2], ['c', 3]]);
  prune(cols, ['b', 'c', 'd']);
  assert.deepEqual([...cols.keys()], ['b', 'c']);
  prune(cols, []);
  assert.equal(cols.size, 0);
});

test('duration and bytes format for the page', () => {
  assert.equal(duration(75), '1m 15s');
  assert.equal(bytes(1536), '1.5 KB');
});
