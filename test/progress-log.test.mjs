import test from 'node:test';
import assert from 'node:assert/strict';
import * as pl from '../collectors/progress-log.mjs';
import { helpers } from '../src/quote.mjs';
import { normalizeResult, mergeResults } from '../src/normalize.mjs';

const OPTIONS = {
  path: 'C:\\work\\app*\\target\\dev\\checks.log',
  project: { match: 'app(?:-wt-(?<wt>[\\w-]+))?\\\\target', label: '{wt|main}' },
  jobMatch: 'checks\\.ps1',
  stepDone: '^(PASS|FAIL):',
};

// What the script prints for two worktrees: the main one is mid-run, "old" finished an earlier, longer run.
const file = (path, age, count, done, steps, tail = ['  took 1.2 s']) => `##file\t${path}\t${age}\n##count\n${count}\n##steps\n${steps.map((s) => `>${s}`).join('\n')}\n##donecount\n${done}\n##tail\n${tail.map((l) => `>${l}`).join('\n')}\n`;
const MAIN = file('C:\\work\\app\\target\\dev\\checks.log', 12, 3, 2, ['=== fmt: cargo fmt --check', '=== clippy: workspace', '=== build: debug']);
const OLD = file('C:\\work\\app-wt-old\\target\\dev\\checks.log', 4000, 5, 5, ['=== a', '=== b', '=== c', '=== d', '=== e']);
const run = (text, options = OPTIONS, memory = {}) => pl.parse(text, options, { memory }).annotations;

test('step progress: step N of ~M, the title of the current step, the steps so far', () => {
  const [a] = run(MAIN + OLD);
  assert.equal(a.project, 'main');
  assert.equal(a.jobMatch, 'checks\\.ps1');
  assert.deepEqual([a.progress.done, a.progress.total, a.progress.unit, a.progress.estimate], [2, 5, 'steps', true]);
  assert.equal(a.progress.label, 'step 3 of ~5: build: debug');
  assert.deepEqual(a.sections[0].items.map((i) => i.label), ['1. fmt: cargo fmt --check', '2. clippy: workspace', '3. build: debug']);
  assert.deepEqual(a.log, ['  took 1.2 s']);
  assert.equal(a.ageSec, 12);
});

test('the estimate is the longest finished log; a log longer than that has no total', () => {
  const [a] = run(MAIN.replace('\n3\n', '\n9\n'));
  assert.equal(a.progress.total, undefined, 'only itself: nothing to compare with');
  assert.equal(a.progress.label, 'step 9: build: debug');
  const [b] = run(MAIN + OLD.replace('\n5\n##steps', '\n2\n##steps'));
  assert.equal(b.progress.total, undefined, 'the finished log has only 2 steps, fewer than this run already has');
});

test('the count a log reached before it was started again is remembered', () => {
  const memory = {};
  run(file('C:\\work\\app\\target\\dev\\checks.log', 5, 7, 6, ['=== x']), OPTIONS, memory);
  const [again] = run(file('C:\\work\\app\\target\\dev\\checks.log', 2, 1, 0, ['=== fmt']), OPTIONS, memory);
  assert.deepEqual([again.progress.done, again.progress.total], [0, 7]);
  assert.equal(again.progress.label, 'step 1 of ~7: fmt');
});

test('a stated total makes the bar exact; old logs are not shown', () => {
  const text = file('C:\\work\\app\\target\\dev\\checks.log', 5, 3, 2, ['=== a', '=== b', '=== c']).replace('##tail', '##total\n>steps: 12\n##tail');
  const [a] = run(text, { ...OPTIONS, total: '^steps: ([0-9]+)' });
  assert.deepEqual([a.progress.total, a.progress.estimate], [12, false]);
  assert.match(a.progress.label, /^step 3 of 12: c$/);
  assert.deepEqual(run(MAIN.replace('\t12\n', '\t7200\n')), [], 'older than activeMinutes (60)');
  assert.equal(run(MAIN.replace('\t12\n', '\t7200\n'), { ...OPTIONS, activeMinutes: 300 }).length, 1);
});

test('without stepDone a step is done when the next one starts; without a project option the folder names the project', () => {
  const [a] = run(MAIN.replace(/##donecount\n2\n/, ''), { path: OPTIONS.path });
  assert.equal(a.progress.done, 2);
  assert.equal(a.project, 'dev');
});

test('files and lines that look like markers are data', () => {
  const text = `##file\tC:\\work\\app\\target\\dev\\checks.log\t5\n##count\n2\n##steps\n>##file\tC:\\evil\t1\n>=== real\n##tail\n>##count`;
  const f = pl.parseFiles(text);
  assert.equal(f.length, 1);
  assert.deepEqual(f[0].steps, ['##file\tC:\\evil\t1', '=== real']);
  assert.deepEqual(f[0].tail, ['##count']);
  assert.deepEqual(pl.parseFiles('tail: nothing\n'), []);
});

test('the job gets the progress only when project, job text and age fit', () => {
  const annotation = run(MAIN + OLD)[0];
  const job = (extra) => ({ id: 'proc-1', kind: 'build', label: 'cargo test', project: 'main', detail: 'via checks.ps1', state: 'running', elapsedSec: 300, ...extra });
  const merge = (jobs) => mergeResults([normalizeResult({ jobs }), normalizeResult({ annotations: [annotation] })]).jobs;
  const [hit] = merge([job()]);
  assert.equal(hit.progress.label, 'step 3 of ~5: build: debug');
  assert.equal(hit.sections[0].title, 'Steps');
  assert.deepEqual(hit.log, ['  took 1.2 s']);
  const miss = merge([job({ project: 'other' }), job({ detail: 'via other.ps1' }), job({ state: 'done' })]);
  assert.equal(miss.every((j) => j.progress === undefined), true, 'wrong project, wrong script, finished');
  // a log last written 500 s ago belongs to an earlier run when the job started 100 s ago
  const stale = mergeResults([normalizeResult({ jobs: [job({ elapsedSec: 100 })] }), normalizeResult({ annotations: [{ ...annotation, ageSec: 500 }] })]).jobs[0];
  assert.equal(stale.progress, undefined);
  assert.equal(mergeResults([normalizeResult({ jobs: [job()] }), normalizeResult({ annotations: [{ ...annotation, jobMatch: '(a+)+$' }] })]).jobs[0].progress, undefined, 'a bad pattern is ignored');
});

test('scripts read only and quote the path; * is the only wildcard', () => {
  const ps = pl.script('windows', { path: "C:\\it's*\\checks.log", stepDone: '^(PASS|FAIL):' }, helpers);
  assert.match(ps, /Get-ChildItem -Path 'C:\\it''s\*\\checks\.log' -File/);
  assert.match(ps, /Select-String -LiteralPath \$f -Pattern '\^=== '/);
  assert.match(ps, /'##donecount'/);
  const sh = pl.script('macos', { path: '~/work/app*/target/dev/checks.log' }, helpers);
  assert.match(sh, /ls -t -- "\$HOME"'\/work\/app'\*'\/target\/dev\/checks\.log' 2>\/dev\/null/);
  assert.match(sh, /grep -c -i -E '\^=== ' "\$f"/);
  assert.doesNotMatch(sh, /donecount|##total/, 'only what is configured');
  for (const os of pl.os) assert.doesNotMatch(pl.script(os, { path: '/p/*/x.log', total: '^t: ([0-9]+)' }, helpers), /\b(rm|Remove-Item|Set-Content|Out-File|mv|kill|Stop-Process)\b/);
  assert.throws(() => pl.script('linux', { path: '/p/[ab]/x' }, helpers), /only \*/);
});

test('validate: patterns must work in grep and Select-String too', () => {
  assert.deepEqual(pl.validate(OPTIONS), []);
  assert.equal(pl.validate({}).length, 1);
  assert.match(pl.validate({ path: '/x', step: '^\\d+ ' })[0], /\[0-9\]/);
  assert.match(pl.validate({ path: '/x', stepDone: '^(?:PASS|FAIL)' })[0], /plain groups/);
  assert.equal(pl.validate({ path: '/x', total: '(?<total>[0-9]+) steps' }).length, 0, 'the named group is read here only');
  assert.equal(pl.validate({ path: '/x', step: '(a+)+$' }).length, 1);
  assert.equal(pl.validate({ path: '/x?' }).length, 1);
  assert.equal(pl.validate({ path: '/x', activeMinutes: 0 }).length, 1);
});
