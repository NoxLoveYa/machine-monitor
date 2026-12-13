import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { loadCollectors } from '../src/collectors.mjs';
import { validateConfig } from '../src/config.mjs';
import * as journal from '../collectors/job-journal.mjs';
import { normalizeResult, mergeResults } from '../src/normalize.mjs';

const EXAMPLES = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'examples', 'collectors');

// A collector nobody has seen before fills a job with the generic schema; the server keeps it, bounded and as text.
test('the job schema: states, progress, stats, sections, log and history survive normalization', () => {
  const { jobs: [j] } = normalizeResult({
    jobs: [{
      label: 'Anything', state: 'queued', summary: 'one line',
      progress: { done: 3, total: 12, unit: 'files', label: 'copying', estimate: true, etaSeconds: 40 },
      stats: [
        { label: 'Files', value: 3, kind: 'number', unit: 'of 12' },
        { label: 'Size', value: 2048, kind: 'bytes' },
        { label: 'Took', value: 61, kind: 'duration' },
        { label: 'CPU', value: 12.5, kind: 'percent' },
        { label: 'Started', value: 1_700_000_000_000, kind: 'time' },
        { label: 'Command', value: 'copy a b', kind: 'code' },
        { label: 'Host', value: 'box' },
      ],
      sections: [{ title: 'Now', stats: [{ label: 'x', value: 1 }], items: ['plain line', { label: 'item', value: '4 s' }] }],
      log: ['a', 'b'],
      history: [{ at: 1_700_000_000_000, text: 'started' }],
    }],
  });
  assert.equal(j.state, 'queued');
  assert.deepEqual(j.progress, { done: 3, total: 12, unit: 'files', label: 'copying', etaSeconds: 40, estimate: true });
  assert.deepEqual(j.stats.map((s) => [s.label, s.kind, s.value]), [['Files', 'number', 3], ['Size', 'bytes', 2048], ['Took', 'duration', 61], ['CPU', 'percent', 12.5], ['Started', 'time', 1_700_000_000_000], ['Command', 'code', 'copy a b'], ['Host', 'text', 'box']]);
  assert.equal(j.stats[0].unit, 'of 12');
  assert.deepEqual(j.sections[0].items.map((i) => [i.label, i.value]), [['plain line', ''], ['item', '4 s']]);
  assert.deepEqual(j.log, ['a', 'b']);
  assert.deepEqual(j.history, [{ at: 1_700_000_000_000, text: 'started' }]);
  for (const state of ['running', 'queued', 'done', 'failed', 'degraded']) assert.equal(normalizeResult({ jobs: [{ state }] }).jobs[0].state, state);
  assert.equal(normalizeResult({ jobs: [{ state: 'exploded' }] }).jobs[0].state, 'running');
});

test('a bad collector cannot break the page: wrong types, unknown kinds, huge lists, control characters', () => {
  const huge = (n, make) => Array.from({ length: n }, (_, i) => make(i));
  const { jobs: [j] } = normalizeResult({
    jobs: [{
      label: 'L',
      progress: { done: 'x', total: -5, label: 'l'.repeat(1000), etaSeconds: -1, estimate: 'yes' },
      stats: [
        { label: 'n', value: 'not a number', kind: 'number' },
        { label: 'b', value: NaN, kind: 'bytes' },
        { label: 'u', value: 5, kind: 'sparkles' },
        { label: 'o', value: { a: 1 } },
        { label: '', value: 1 },
        null, 7, 'text',
        { label: 'long', value: 'v'.repeat(5000), kind: 'text' },
        { label: 'code', value: 'c'.repeat(5000), kind: 'code' },
        ...huge(100, (i) => ({ label: `s${i}`, value: i })),
      ],
      sections: [...huge(50, (i) => ({ title: `t${i}`, items: huge(100, (k) => `item ${k}`) })), { title: 'empty' }, 'bad', null],
      log: huge(500, () => `line\u0000\u0007 with controls\tand a tab ${'x'.repeat(1000)}`),
      history: [...huge(100, (i) => ({ at: i, text: 't'.repeat(1000) })), { at: 'soon', text: 'no time' }, { at: 1 }],
    }],
  });
  assert.equal(j.progress.total, undefined, 'a bar needs a positive total');
  assert.equal(j.progress.done, undefined);
  assert.equal(j.progress.label.length, 100);
  assert.equal(j.progress.etaSeconds, undefined);
  assert.equal(j.progress.estimate, undefined, 'only true means estimate');
  const byLabel = Object.fromEntries(j.stats.map((s) => [s.label, s]));
  assert.deepEqual([byLabel.n.kind, byLabel.n.value], ['text', 'not a number']);
  assert.equal(byLabel.b.kind, 'text');
  assert.equal(byLabel.u.kind, 'text');
  assert.equal(byLabel.u.value, '5');
  assert.equal(byLabel.o.value, '', 'an object is not shown as [object Object]');
  assert.equal(byLabel.long.value.length, 200);
  assert.equal(byLabel.code.value.length, 1500);
  assert.equal(j.stats.length, 26, 'the first 30 entries, minus the 4 that are not stats');
  assert.equal(j.sections.length, 8);
  assert.equal(j.sections[0].items.length, 20);
  assert.equal(j.log.length, 12);
  assert.equal(j.log[0].length <= 240, true);
  assert.equal(/[\u0000\u0007]/.test(j.log[0]), false, 'control characters are dropped, the tab stays');
  assert.match(j.log[0], /\tand a tab/);
  assert.equal(j.history.length, 16);
  assert.equal(j.history[0].text.length, 120);
  assert.equal(JSON.stringify(normalizeResult({ jobs: [{ label: 'x', stats: 'nope', sections: 5, log: 'text', history: {}, progress: 7 }] })).includes('nope'), false);
});

test('job ids stay unique even when a repeat gets the id of a real job', () => {
  const ids = (list) => normalizeResult({ jobs: list.map((id) => ({ id, label: id })) }).jobs.map((j) => j.id);
  const out = ids(['x', 'x', 'x-2']);
  assert.equal(new Set(out).size, 3, `unique, got ${out}`);
  assert.deepEqual(out.slice(0, 2), ['x', 'x-2']);
  assert.deepEqual(ids(['x', 'x', 'x']), ['x', 'x-2', 'x-3']);
  assert.deepEqual(ids(['a', 'b']), ['a', 'b']);
});

test('job projectId must follow the id rule (else dropped); worktree is cut at 80 characters; annotation projectId is cleaned the same way', () => {
  const jobs = normalizeResult({ jobs: [
    { label: 'a', projectId: 'app', worktree: 'wt-x' },
    { label: 'b', projectId: 'App', worktree: 'w'.repeat(200) },
    { label: 'c', projectId: 7 },
    { label: 'd' },
  ] }).jobs;
  assert.deepEqual(jobs.map((j) => [j.projectId, j.worktree?.length ?? j.worktree]), [['app', 4], [undefined, 80], [undefined, undefined], [undefined, undefined]]);
  const a = normalizeResult({ annotations: [{ project: 'main', projectId: 'app' }, { project: 'main', projectId: 'Bad Id' }] }).annotations;
  assert.deepEqual(a.map((x) => x.projectId), ['app', undefined]);
});

test('a plain text item of a section is cleaned like every other text: control characters out, 200 characters, no empty line', () => {
  const { jobs: [j] } = normalizeResult({ jobs: [{ label: 'x', sections: [{ title: 's', items: ['ok\u0000\u001b[31m line\u0007', 'z'.repeat(500), '\u0000\u0001', ''] }] }] });
  assert.deepEqual(j.sections[0].items.map((i) => i.label), ['ok[31m line', 'z'.repeat(200)]);
});

test('the example collector (a third party\'s) fills a job with progress, stats and a section', async () => {
  const { registry, problems } = await loadCollectors([EXAMPLES]);
  assert.deepEqual(problems, []);
  const { mod } = registry.get('load-average');
  const quiet = mod.parse('10:00  up 3 days,  2:11, 4 users,  load averages: 1.50 2.25 3.00');
  assert.equal(quiet.jobs, undefined, 'a quiet machine has no job');
  const busy = normalizeResult(mod.parse('10:00  up 3 days,  2:11, 4 users,  load averages: 9.50 6.25 3.00'));
  const [j] = busy.jobs;
  assert.equal(j.id, 'load-average');
  assert.equal(j.state, 'running');
  assert.deepEqual([j.progress.done, j.progress.total, j.progress.estimate], [9.5, 16, true]);
  assert.deepEqual(j.stats.map((s) => s.label), ['1 minute', '5 minutes', '15 minutes', 'Command']);
  assert.equal(j.sections[0].title, 'Trend');
  assert.equal(j.log.length, 1);
  assert.equal(normalizeResult(mod.parse('x  load averages: 20.00 6.25 3.00')).jobs[0].state, 'degraded');
});

test('mergeResults: job ids that two collectors share are made unique, in collector order and the same on every poll', () => {
  const parts = () => [normalizeResult({ jobs: [{ id: 'build', label: 'cargo', state: 'running' }] }), normalizeResult({ jobs: [{ id: 'build', label: 'make', state: 'running' }, { id: 'other', label: 'x', state: 'done' }] })];
  const first = mergeResults(parts()).jobs;
  assert.deepEqual(first.map((j) => j.id), ['build', 'build-2', 'other']);
  assert.deepEqual(first.map((j) => j.label), ['cargo', 'make', 'x']);
  assert.deepEqual(mergeResults(parts()).jobs.map((j) => j.id), ['build', 'build-2', 'other'], 'stable across polls');
});

// The public schema doc (docs/job-journal.md): its example must be a file the collector reads, and its config snippet must load.
const DOC = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'docs', 'job-journal.md'), 'utf8');
const jsonBlocks = [...DOC.matchAll(/```json\n([\s\S]*?)\n```/g)].map((m) => JSON.parse(m[1]));

test('docs/job-journal.md: the example is a valid job-journal/1 file, compact enough and in the collector\'s cleaned form', () => {
  const [example] = jsonBlocks;
  assert.equal(example.schema, 'job-journal/1');
  const text = JSON.stringify(example);
  assert.ok(text.length < 16 * 1024);
  const now = example.updated + 5000;
  const r = journal.parse(`now=${now}\n>${example.id}.json\t${text}`, { dir: '/jobs/journal' }, { machine: 'main', memory: {}, shared: {}, now });
  assert.deepEqual(r.journal.skipped, { unknownSchema: 0, bad: 0, big: 0, more: 0 });
  const [e] = r.journal.entries;
  assert.deepEqual([e.id, e.kind, e.state, e.attempts.length, e.attempts[1].outcome, e.placement.kind, e.placement.skipped[0].machine], [example.id, 'test', 'running', 2, 'running', 'fastest', 'mac-mini']);
  assert.equal(e.times.requested, example.times.requested, 'the clock is the monitor\'s own here');
  assert.deepEqual(e.attempts.map((a) => a.link), example.attempts.map((a) => a.link));
});

test('docs/job-journal.md: the config snippet loads, and every private-looking value is invented', async () => {
  const { registry } = await loadCollectors();
  const machine = jsonBlocks.find((b) => b.collectors);
  const { machines } = validateConfig({ machines: [{ ...machine, transport: 'local', os: 'linux' }] }, registry);
  assert.deepEqual(machines[0].collectors.map((c) => c.id), ['health', 'processes', 'job-journal']);
  assert.equal(machines[0].collectors[2].options.keep, 100);
  assert.doesNotMatch(DOC, /[A-Za-z]:\\|\/home\/|\/Users\//, 'no real path');
});
