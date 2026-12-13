import test from 'node:test';
import assert from 'node:assert/strict';
import { parseProcs, parseProcsNow, procsScript, addCpu, parseClock, buildTree, PROCS_ID } from '../src/procs.mjs';
import * as processes from '../collectors/processes.mjs';
import * as top from '../collectors/top.mjs';
import { compile, hasNestedQuantifier } from '../src/template.mjs';

const row = (...f) => f.join('\t');
// pid, ppid, name, cpuSec, rss, elapsed, exe, cmd
const WINDOWS = [
  row(4, 0, 'System', '10.00', 1000, 9999, '', ''),
  row(100, 4, 'powershell.exe', '3.50', 80000000, 600, 'C:\\Windows\\System32\\powershell.exe', 'powershell -File C:\\work\\demo-wt-fix\\scripts\\checks.ps1'),
  row(200, 100, 'cargo.exe', '12.00', 40000000, 300, 'C:\\tools\\cargo.exe', 'cargo test --workspace --manifest-path C:\\work\\demo-wt-fix\\Cargo.toml'),
  row(201, 200, 'rustc.exe', '90.25', 900000000, 250, 'C:\\tools\\rustc.exe', 'rustc --out-dir C:\\work\\demo-wt-fix\\target\\dev\\deps'),
  row(202, 200, 'conhost.exe', '0.10', 5000000, 250, 'C:\\Windows\\System32\\conhost.exe', 'conhost.exe 0x4'),
  row(203, 200, 'unit-tests-1a2b.exe', '40.00', 100000000, 20, 'C:\\work\\demo-wt-fix\\target\\dev\\deps\\unit-tests-1a2b.exe', 'unit-tests-1a2b.exe --test-threads=2'),
  row(300, 1, 'bench-host.exe', '55.00', 30000000, 120, 'C:\\work\\demo\\target\\release\\bench-host.exe', 'bench-host.exe'),
  row(400, 1, 'chrome.exe', '1000.00', 500000000, 5000, 'C:\\Apps\\chrome.exe', 'chrome.exe'),
].join('\r\n');

test('windows snapshot parses to typed rows', () => {
  const list = parseProcs(WINDOWS, 'windows');
  assert.equal(list.length, 8);
  const rustc = list.find((p) => p.pid === 201);
  assert.deepEqual({ ppid: rustc.ppid, base: rustc.base, cpuSec: rustc.cpuSec, rssBytes: rustc.rssBytes, elapsedSec: rustc.elapsedSec }, { ppid: 200, base: 'rustc', cpuSec: 90.25, rssBytes: 900000000, elapsedSec: 250 });
});

const UNIX = `  PID  PPID    RSS      TIME     ELAPSED ARGS
    1     0   1000   0:01.00 10-02:03:04 /sbin/init
  500     1   2000   0:00.50       12:30 bash /home/alice/run.sh
  501   500 900000   3:20.25       12:20 /usr/bin/cargo build --release
  502   501 800000   2:00.00       12:00 rustc --crate-name demo --out-dir /work/demo/target/release/deps
  700     1  50000   0:00.10       00:05 [kworker/0:1]`;

test('unix snapshot (ps) parses, including day-hour-minute clocks', () => {
  const list = parseProcs(UNIX, 'linux');
  assert.equal(list.length, 5);
  assert.equal(list[0].elapsedSec, 10 * 86400 + 2 * 3600 + 3 * 60 + 4);
  assert.equal(list.find((p) => p.pid === 501).name, 'cargo');
  assert.equal(list.find((p) => p.pid === 501).cpuSec, 200.25);
  assert.equal(list.find((p) => p.pid === 501).rssBytes, 900000 * 1024);
  assert.equal(parseClock('12:30'), 750);
  assert.equal(parseClock('not a clock'), null);
});

test('cpu% is the change between snapshots; the first sight uses the lifetime average', () => {
  const memory = {};
  const a = addCpu(parseProcs(WINDOWS, 'windows'), memory, 1_000_000);
  assert.equal(Math.round(a.find((p) => p.pid === 201).cpuPct), Math.round((90.25 / 250) * 100));
  const next = parseProcs(WINDOWS.replace('90.25', '92.25'), 'windows');
  const b = addCpu(next, memory, 1_004_000);
  assert.equal(Math.round(b.find((p) => p.pid === 201).cpuPct), 50);
});

test('tree: descendants and ancestors, a recycled parent pid is ignored', () => {
  const list = parseProcs(WINDOWS, 'windows');
  const tree = buildTree(list);
  assert.deepEqual(tree.descendants(tree.byPid.get(200)).map((p) => p.pid).sort(), [201, 202, 203]);
  assert.deepEqual(tree.ancestors(tree.byPid.get(201)).map((p) => p.pid), [200, 100, 4]);
  const odd = buildTree(parseProcs(row(10, 20, 'a.exe', 1, 1, 100, '', '') + '\n' + row(20, 1, 'b.exe', 1, 1, 5, '', ''), 'windows'));
  assert.deepEqual(odd.ancestors(odd.byPid.get(10)), []);
});

test('the snapshot prints its own clock first; the parser skips that line and parseProcsNow reads it', () => {
  for (const os of ['windows', 'linux', 'macos']) {
    const script = procsScript(os);
    const lines = script.trim().split('\n');
    assert.match(lines.find((l) => /now=/.test(l)), os === 'windows' ? /^'now=' \+ \$clock\.ToUnixTimeMilliseconds\(\)$/ : /^echo "now=\$\(date \+%s\)000"$/, os);
  }
  assert.match(procsScript('windows'), /\$now = \$clock\.UtcDateTime/);
  assert.match(procsScript('windows'), /\$_\.CreationDate\.ToUniversalTime\(\)/, 'both times in UTC: a change of the clock\'s offset does not shift an elapsed time');
  assert.equal(parseProcsNow(`now=1800000000123\n${WINDOWS}`), 1_800_000_000_123);
  assert.equal(parseProcsNow(UNIX), undefined);
  assert.equal(parseProcsNow(''), undefined);
  assert.equal(parseProcs(`now=1800000000123\n${WINDOWS}`, 'windows').length, 8);
  assert.equal(parseProcs(`now=1800000000123\n${UNIX}`, 'linux').length, 5);
});

test('a job knows its ancestors: nearest first, at most 16', () => {
  const jobs = jobsFrom(WINDOWS, 'windows');
  assert.deepEqual(jobs.find((j) => j.id === 'proc-200').ancestorPids, [100, 4]);
  const chain = [];
  for (let i = 0; i < 30; i++) chain.push(row(1000 + i, i ? 999 + i : 1, i === 29 ? 'cargo.exe' : 'sh.exe', '1.00', 1000, 1000 - i, '', i === 29 ? 'cargo build' : 'sh'));
  const deep = jobsFrom(chain.join('\n'), 'windows').find((j) => j.id === 'proc-1029');
  assert.equal(deep.ancestorPids.length, 16);
  assert.deepEqual(deep.ancestorPids.slice(0, 2), [1028, 1027]);
});

function jobsFrom(text, os, options = {}, now) {
  const memory = {};
  const shared = { [PROCS_ID]: addCpu(parseProcs(text, os), memory, 1_000_000) };
  return processes.parse('', options, { os, shared, now }).jobs;
}

test('a job carries when its process started, by the clock of the parse (internal: the policy removes it)', () => {
  const jobs = jobsFrom(WINDOWS, 'windows', {}, 1_800_000_000_000);
  const cargo = jobs.find((j) => j.id === 'proc-200');
  assert.equal(cargo.startedAt, 1_800_000_000_000 - cargo.elapsedSec * 1000);
  assert.equal(Number.isFinite(jobsFrom(WINDOWS, 'windows').find((j) => j.id === 'proc-200').startedAt), false, 'no clock, no start');
});

test('a cargo tree is one job: kind from the rule, project from the path, children counted without conhost, via the script', () => {
  const jobs = jobsFrom(WINDOWS, 'windows', { projectPatterns: [{ match: 'demo(?:-wt-(?<wt>[\\w-]+))?', label: '{wt|main}' }] });
  const cargo = jobs.find((j) => j.id === 'proc-200');
  assert.ok(cargo);
  assert.equal(cargo.kind, 'test');
  assert.equal(cargo.label, 'cargo test');
  assert.equal(cargo.project, 'fix');
  assert.equal(cargo.children, 2);
  assert.equal(cargo.detail, 'via checks.ps1');
  assert.equal(cargo.elapsedSec, 300);
  assert.equal(cargo.rssBytes, 40000000 + 900000000 + 5000000 + 100000000);
  assert.equal(jobs.some((j) => j.id === 'proc-201'), false, 'children are not separate jobs');
});

test('a pattern with projectId gives its jobs projectId and worktree ("main" without a suffix); a plain pattern gives neither', () => {
  const pattern = { match: 'demo(?:-wt-(?<wt>[\\w-]+))?', label: '{wt|main}' };
  const jobs = jobsFrom(WINDOWS, 'windows', { projectPatterns: [{ ...pattern, projectId: 'demo', worktree: '{wt|main}' }] });
  const byId = (id) => jobs.find((j) => j.id === id);
  assert.deepEqual([byId('proc-200').project, byId('proc-200').projectId, byId('proc-200').worktree], ['fix', 'demo', 'fix']);
  assert.deepEqual([byId('proc-300').project, byId('proc-300').projectId, byId('proc-300').worktree], ['main', 'demo', 'main']);
  const plain = jobsFrom(WINDOWS, 'windows', { projectPatterns: [pattern] });
  for (const j of plain) assert.deepEqual([j.projectId, j.worktree], [undefined, undefined]);
  // the worktree template defaults to the label
  assert.equal(jobsFrom(WINDOWS, 'windows', { projectPatterns: [{ ...pattern, projectId: 'demo' }] }).find((j) => j.id === 'proc-200').worktree, 'fix');
});

test('projectPatterns: a bad projectId or worktree fails validation', () => {
  const at = (extra) => processes.validate({ projectPatterns: [{ match: 'demo', label: 'x', ...extra }] });
  assert.deepEqual(at({ projectId: 'demo', worktree: '{wt|main}' }), []);
  for (const bad of ['Demo', '', 'a b', 'x'.repeat(33), 5, null]) assert.match(at({ projectId: bad })[0] || '', /projectPatterns\[0\]\.projectId/, String(bad));
  for (const bad of ['w'.repeat(81), 5]) assert.match(at({ projectId: 'demo', worktree: bad })[0] || '', /projectPatterns\[0\]\.worktree/);
});

test('a test executable under target/ with no cargo parent is a test job; the default project is the folder above target', () => {
  const jobs = jobsFrom(WINDOWS, 'windows');
  const bench = jobs.find((j) => j.id === 'proc-300');
  assert.equal(bench.kind, 'test');
  assert.equal(bench.label, 'bench-host');
  assert.equal(bench.project, 'demo');
  assert.equal(jobs.length, 2, 'chrome and System are not jobs');
});

test('unix: cargo build tree, no project when no pattern matches', () => {
  const jobs = jobsFrom(UNIX, 'linux');
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].label, 'cargo build');
  assert.equal(jobs[0].kind, 'build');
  assert.equal(jobs[0].project, 'demo');
  assert.equal(jobs[0].children, 1);
  assert.equal(jobs[0].detail, 'via run.sh');
});

test('groupChildren: false lists each matching process on its own', () => {
  const jobs = jobsFrom(WINDOWS, 'windows', { groupChildren: false });
  assert.ok(jobs.find((j) => j.id === 'proc-201'));
  assert.equal(jobs.find((j) => j.id === 'proc-200').children, 0);
});

test('custom rules and templates; a bad pattern is reported by validate()', () => {
  const jobs = jobsFrom(WINDOWS, 'windows', { rules: [{ name: '^bench-host$', kind: 'benchmark', label: 'bench {pid|?}' }] });
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].kind, 'benchmark');
  assert.equal(jobs[0].label, 'bench 300');
  assert.equal(processes.validate({ rules: [{ name: '(' }] }).length, 1);
  assert.equal(processes.validate({ rules: 'x' }).length >= 1, true);
});

test('a pattern that repeats a repeated group (catastrophic backtracking) is refused; the defaults and normal patterns are not', () => {
  for (const bad of ['(a+)+$', '(a*)*', '(\\w+\\s?)+x', '(?:a|b+)+', '((a+)b)*', '(a+){2,}', '(a+)+']) {
    for (const key of ['name', 'path', 'cmd']) assert.match(processes.validate({ rules: [{ [key]: bad }] })[0] || '', /freeze the monitor/, `${key}: ${bad}`);
  }
  assert.throws(() => compile('(x+)*y', 'p'), /freeze the monitor/);
  for (const ok of ['a+b+', '(a|b)c+', '(?:\\+\\S+\\s+)?x', '[(a+)+]', '\\(a+\\)+', '(?<project>[^\\\\/\\s"=]+)[\\\\/]target', '(ab){2}', 'a(b)?c+']) assert.doesNotThrow(() => compile(ok, 'p'), ok);
  assert.deepEqual(processes.validate({}), []);
  assert.equal(hasNestedQuantifier('(a+)+$'), true);
  assert.equal(hasNestedQuantifier('^(?:foo|bar)\\d+$'), false);
});

test('a rule tries name, then path, then the command line, and stops at the first miss', () => {
  const calls = [];
  const spy = (label, hit) => ({ exec: () => (calls.push(label), hit ? [''] : null) });
  const proc = { pid: 1, base: 'x', exe: '/a/x', cmd: 'x --long' };
  const rule = (name, path, cmd) => [{ name: spy('name', name), path: spy('path', path), cmd: spy('cmd', cmd), kind: 'k', label: 'L' }];
  assert.equal(processes.matchRule(rule(false, true, true), proc), null);
  assert.deepEqual(calls.splice(0), ['name']);
  assert.equal(processes.matchRule(rule(true, false, true), proc), null);
  assert.deepEqual(calls.splice(0), ['name', 'path']);
  assert.deepEqual(processes.matchRule(rule(true, true, true), proc), { kind: 'k', label: 'L' });
  assert.deepEqual(calls.splice(0), ['name', 'path', 'cmd']);
});

test('the default ignore list has no duplicates once ".exe" is dropped', () => {
  const names = processes.defaults.ignoreChildren.map((n) => n.toLowerCase().replace(/\.exe$/, ''));
  assert.deepEqual(names, [...new Set(names)]);
});

test('top: the busiest processes by CPU, with exclusions and the idle process left out', () => {
  const memory = {};
  const list = parseProcs(WINDOWS + '\r\n' + row(0, 0, 'System Idle Process', '99999.00', 0, 100, '', ''), 'windows');
  const shared = { [PROCS_ID]: addCpu(list, memory, 1_000_000) };
  const note = top.parse('', { count: 2 }, { shared }).notes[0];
  assert.deepEqual(note.items.map((i) => i.label), ['unit-tests-1a2b', 'bench-host']);
  assert.equal(note.items[0].value, '200%');
  const without = top.parse('', { count: 5, exclude: ['bench-host.exe'] }, { shared }).notes[0];
  assert.equal(without.items.some((i) => i.label === 'bench-host'), false);
  assert.equal(without.items.some((i) => /idle/i.test(i.label)), false);
  assert.equal(top.validate({ count: 99 }).length, 1);
});
