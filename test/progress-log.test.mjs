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

test('without stepDone a step is done when the next one starts; without a project option the folder above "target" names the project', () => {
  const [a] = run(MAIN.replace(/##donecount\n2\n/, ''), { path: OPTIONS.path });
  assert.equal(a.progress.done, 2);
  assert.equal(a.project, 'app');
  const [b] = run(file('/var/log/builds/nightly.log', 5, 2, 1, ['=== a', '=== b']), { path: '/var/log/builds/*.log' });
  assert.equal(b.project, 'builds', "no \"target\" folder in the path: the file's own folder");
});

// Two worktrees whose logs are two runs of one project: what one log reached says nothing about the other.
const twoLogs = (a, b) => file('/w/app1/target/dev/checks.log', 3, a, 0, ['=== step a']) + file('/w/app2/target/dev/checks.log', 5, b, 0, ['=== step b']);

test('two worktrees get their own project and their own totals: no log is compared with the other one', () => {
  const memory = {};
  for (const [a, b] of [[10, 3], [12, 4], [15, 5]]) {
    const out = run(twoLogs(a, b), { path: '/w/app*/target/dev/checks.log' }, memory);
    assert.deepEqual(out.map((x) => x.project), ['app1', 'app2']);
    assert.deepEqual(out.map((x) => x.progress.total), [undefined, undefined], 'nothing has finished: there is no total to invent');
    assert.deepEqual(out.map((x) => x.progress.estimate), [false, false]);
  }
});

test('files that share a project label (own project pattern): only the newest log is the job\'s; rising counts invent no total', () => {
  const memory = {};
  const options = { path: '/w/app*/target/dev/checks.log', project: { match: '(?<project>dev)', label: '{project}' } };
  for (const [a, b] of [[10, 3], [12, 4], [15, 5]]) {
    const out = run(twoLogs(a, b), options, memory);
    assert.equal(out.length, 1);
    assert.equal(out[0].progress.label, `step ${a}: step a`);
    assert.equal(out[0].progress.total, undefined);
  }
  // the newest log starts again: the count it had reached is that file's final, the other file does not take part
  const [again] = run(twoLogs(1, 5), options, memory);
  assert.deepEqual([again.progress.total, again.progress.label], [15, 'step 1 of ~15: step a']);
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

test('an annotation with projectId reaches only the job with the same projectId and label: two "main" worktrees stay apart', () => {
  const options = { ...OPTIONS, project: { ...OPTIONS.project, projectId: 'app', worktree: '{wt|main}' } };
  const [annotation] = run(MAIN, options);
  assert.equal(annotation.projectId, 'app');
  const job = (extra) => ({ id: 'proc-1', kind: 'build', label: 'cargo test', project: 'main', detail: 'via checks.ps1', state: 'running', elapsedSec: 300, ...extra });
  const [same, other, none] = mergeResults([
    normalizeResult({ jobs: [job({ projectId: 'app' }), job({ id: 'proc-2', projectId: 'lib' }), job({ id: 'proc-3' })] }),
    normalizeResult({ annotations: [annotation] }),
  ]).jobs;
  assert.equal(same.progress.label, 'step 3: build: debug', 'no finished log in this run: no total');
  assert.equal(other.progress, undefined, 'same label, other project');
  assert.equal(none.progress, undefined, 'same label, no project id');
  // without a projectId the label alone decides, as before
  const [plain] = run(MAIN);
  assert.equal(plain.projectId, undefined);
  assert.ok(mergeResults([normalizeResult({ jobs: [job({ projectId: 'lib' })] }), normalizeResult({ annotations: [plain] })]).jobs[0].progress);
  assert.deepEqual(pl.validate({ ...options }), []);
  assert.match(pl.validate({ ...OPTIONS, project: { ...OPTIONS.project, projectId: 'Bad Id' } })[0], /project\.projectId/);
  assert.match(pl.validate({ ...OPTIONS, project: { ...OPTIONS.project, worktree: 'w'.repeat(81) } })[0], /project\.worktree/);
});

test('scripts read only and quote the path; * is the only wildcard', () => {
  const ps = pl.script('windows', { path: "C:\\it's*\\checks.log", stepDone: '^(PASS|FAIL):' }, helpers);
  assert.match(ps, /Get-ChildItem -Path 'C:\\it''s\*\\checks\.log' -File/);
  assert.match(ps, /Select-String -LiteralPath \$f -Pattern '\^=== '/);
  assert.match(ps, /'##donecount'/);
  const sh = pl.script('macos', { path: '~/work/app*/target/dev/checks.log' }, helpers);
  assert.match(sh, /ls -t -- "\$HOME"'\/work\/app'\*'\/target\/dev\/checks\.log' 2>\/dev\/null/);
  assert.match(sh, /grep -c -i -E -e '\^=== ' -- "\$f"/, 'the pattern is given with -e: a pattern that starts with "-" is not an option');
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

test('validate: escapes that grep and Select-String read differently from JS are refused', () => {
  for (const bad of ['^\\t[0-9]', 'a\\nb', '^\\x41', '^\\u0041', '(a)\\1', '\\d', '\\bword', '\\w+']) assert.equal(pl.validate({ path: '/x', step: bad }).length, 1, bad);
  for (const good of ['^=== ', '^[0-9]+\\. ', 'a\\.b', '^\\(x\\)', 'a\\\\d', '^(PASS|FAIL):']) assert.deepEqual(pl.validate({ path: '/x', step: good }), [], good);
});

test('globArg: a relative path piece that starts with "-" is never an option, a wildcard in front is left to the shell', () => {
  assert.equal(helpers.globArg('linux', '-x*/log'), `'./-x'*'/log'`);
  assert.equal(helpers.globArg('linux', '*-x.log'), `*'-x.log'`);
  assert.equal(helpers.globArg('linux', 'a-*'), `'a-'*`);
});

test('scripts only count a log older than activeMinutes: no steps, no tail', () => {
  const sh = pl.script('linux', { path: '/p/*.log', activeMinutes: 5 }, helpers);
  assert.match(sh, /\[ "\$age" -gt 300 \] && continue/);
  assert.match(pl.script('windows', { path: 'C:\\p\\*.log' }, helpers), /if \(\$age -gt 3600\) \{ return \}/);
});
