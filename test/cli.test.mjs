import test from 'node:test';
import assert from 'node:assert/strict';
import { reportCheck } from '../src/cli.mjs';

const machine = (id, status, error = null) => ({ id, status, error, collectorErrors: {}, jobs: [], queues: [], notes: [] });

test('check: exit code 0 when every machine is online, 1 when one is offline or degraded', () => {
  const lines = [];
  const log = (l) => lines.push(l);
  assert.equal(reportCheck([machine('a', 'online'), machine('b', 'online')], log), 0);
  assert.equal(reportCheck([machine('a', 'online'), machine('b', 'offline', 'timed out after 8 s')], log), 1);
  assert.equal(reportCheck([machine('a', 'online'), machine('b', 'degraded', 'timed out after 8 s')], log), 1);
  assert.ok(lines.some((l) => /b\s+degraded .*\(timed out after 8 s\)/.test(l)), 'the reason is printed');
});
