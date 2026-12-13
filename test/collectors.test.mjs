import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadCollectors, checkModule } from '../src/collectors.mjs';
import { normalizeResult, mergeResults } from '../src/normalize.mjs';

const EXAMPLES = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'examples', 'collectors');

test('the built-in collectors all load and are valid', async () => {
  const { registry, problems } = await loadCollectors();
  assert.deepEqual(problems, []);
  assert.deepEqual([...registry.keys()].sort(), ['flag-file', 'ghidra', 'gpu', 'health', 'job-history', 'job-journal', 'openchamber-heavy', 'processes', 'progress-log', 'top']);
  for (const { mod } of registry.values()) assert.deepEqual(checkModule(mod), []);
});

test('an external collector folder adds collectors (the documented example)', async () => {
  const { registry, problems } = await loadCollectors([EXAMPLES]);
  assert.deepEqual(problems, []);
  const entry = registry.get('load-average');
  assert.equal(entry.source, 'collectorPaths');
  const result = entry.mod.parse('10:00  up 3 days,  2:11, 4 users,  load averages: 1.50 2.25 3.00');
  assert.equal(result.notes[0].value, '1.50  2.25  3.00');
  assert.throws(() => entry.mod.parse('garbage'), /no load average/);
});

test('bad external collectors are reported, good ones still load, ids cannot clash with built-ins', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'mm-coll-'));
  try {
    writeFileSync(path.join(dir, 'good.mjs'), "export const id='good'; export const title='Good'; export const os=['linux']; export function parse(){ return {} }");
    writeFileSync(path.join(dir, 'broken.mjs'), 'export const id = ;');
    writeFileSync(path.join(dir, 'shape.mjs'), "export const id='Bad Id'; export const os=['beos'];");
    writeFileSync(path.join(dir, 'clash.mjs'), "export const id='health'; export const title='x'; export const os=['linux']; export function parse(){ return {} }");
    writeFileSync(path.join(dir, 'ignored.txt'), 'not a module');
    const { registry, problems } = await loadCollectors([dir]);
    assert.ok(registry.has('good'));
    assert.equal(problems.length, 3);
    assert.ok(problems.some((p) => p.includes('shape.mjs') && /id.*lowercase/.test(p) && /parse/.test(p)));
    assert.ok(problems.some((p) => p.includes('clash.mjs') && /already taken/.test(p)));
    assert.ok(problems.some((p) => p.includes('broken.mjs')));
    const missing = await loadCollectors([path.join(dir, 'nope')]);
    assert.match(missing.problems[0], /cannot read/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('normalizeResult bounds and cleans what a collector returns', () => {
  const r = normalizeResult({
    health: { cpu: { pct: 'x', cores: 4 }, power: { source: 'weird' }, disks: [{ name: 'C:', total: 10, free: 4 }] },
    jobs: [{ id: 'j', kind: 'build', label: 'L'.repeat(500), elapsedSec: 'soon', state: 'whatever' }, ...Array.from({ length: 300 }, () => ({}))],
    queue: { items: [{ n: 1, state: 'running', label: 'a' }] },
    notes: [{ id: 'n', label: 'N', value: 5, tone: 'purple', items: [{ label: 'a', value: 'b' }] }],
    evil: '<script>',
  });
  assert.equal(r.health.cpu.pct, null);
  assert.equal(r.health.power.source, 'unknown');
  assert.equal(r.jobs.length, 100);
  assert.equal(r.jobs[0].label.length, 200);
  assert.equal(r.jobs[0].elapsedSec, undefined);
  assert.equal(r.jobs[0].state, 'running');
  assert.equal(r.queue.title, 'Queue');
  assert.equal(r.notes[0].tone, undefined);
  assert.equal(r.notes[0].value, '5');
  assert.equal('evil' in r, false);
  assert.deepEqual(normalizeResult(null), {});
});

test('mergeResults combines the parts of several collectors', () => {
  const m = mergeResults([{ health: { cpu: { pct: 1 } }, jobs: [{ id: 'a' }] }, { health: { mem: { used: 1 } }, queue: { title: 'Q', items: [] }, notes: [{ id: 'n' }] }, { jobs: [{ id: 'b' }] }]);
  assert.deepEqual(Object.keys(m.health), ['cpu', 'mem']);
  assert.equal(m.jobs.length, 2);
  assert.equal(m.queues.length, 1);
  assert.equal(m.notes.length, 1);
});
