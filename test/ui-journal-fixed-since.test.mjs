import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { badgesOf, commandKey, fixedSinceOf, fixedWords, splitStats, statsOf } from '../public/journal-model.js';
import { buildList, resolveSelection } from '../public/list-model.js';
import { fleetOf, groupJobs, mood, normalizeState, runFailures, runsOf } from '../public/model.js';
import { deriveAlerts } from '../public/notify-model.js';
import { installDom } from './support/fake-dom.mjs';

// "Fixed since": a failure that a later run of the same command in the same worktree (and project) passed has no alert and is no
// part of the red counts, and stays in Recently finished with a neutral badge. Small invented entries; the journal-100 fixture is not touched.

const MIN = 60_000;
const NOW = 1_800_000_000_000;
let dom;
afterEach(() => dom?.restore());

const MACHINES = ['main', 'builder'].map((id) => ({ id, name: id[0].toUpperCase() + id.slice(1), os: 'linux', status: 'online', updatedAt: NOW - 1000, intervalMs: 3000, jobs: [], health: {} }));

// A finished entry as /api/state serves it. `ago`: minutes since it ended. Failed by default; `passed` ends ok.
function entry(id, ago, over = {}) {
  const ended = NOW - ago * MIN;
  return {
    schema: 'job-journal/1', id, key: `main/job-journal/${id}`, parent: null, kind: 'test', label: 'cargo test -p core', command: 'cargo test -p core', class: 'win-run', project: 'app', worktree: 'docs',
    origin: { machine: 'main', pid: 4242, pidStart: NOW - 90 * MIN }, owner: { pid: 4242, pidStart: NOW - 90 * MIN }, originMachine: 'main', originStatus: 'online',
    state: 'failed', wait: null, placement: { kind: 'fastest', machine: 'builder', preferred: 'builder', reason: 'fastest free', skipped: [] },
    times: { requested: ended - 2 * MIN, started: ended - MIN, ended },
    attempts: [{ n: 1, machine: 'builder', started: ended - MIN, ended, outcome: 'failed', exit: 101, link: [] }],
    exit: 101, outcome: 'failed', updated: ended, ranOn: 'builder', ranOnStatus: 'online', links: [], folded: [], dispatcherGone: false, ...over,
  };
}
const passed = (id, ago, over = {}) => entry(id, ago, { state: 'done', outcome: 'ok', exit: 0, attempts: [{ n: 1, machine: 'builder', outcome: 'ok', exit: 0, link: [] }], ...over });
const stateOf = (entries) => normalizeState({ generatedAt: NOW, config: { version: 2 }, projects: [], machines: MACHINES, journal: { entries, sources: [{ machine: 'main', name: 'job-journal', ok: true, entries: entries.length, live: 0, skipped: {} }] } });

// what an open alert is about: the runs of its alerts
const attention = (state) => deriveAlerts(state, NOW).flatMap((a) => a.items);
// What the red counters used to count, now from the alerts: the failed runs behind the open failure alerts (an alert holds one per run).
const failures = (state) => deriveAlerts(state, NOW).filter((a) => ['job-failed', 'gate-failed', 'job-hung'].includes(a.kind)).reduce((n, a) => n + a.count, 0);
const sel = (id) => `run:main/job-journal/${id}`;
const fixedIds = (entries) => [...fixedSinceOf(entries)].map(([e, p]) => `${e.id}<${p.id}`);

test('fail then pass of the same command and worktree: out of Needs attention, not counted anywhere, "fixed since" in Recently finished', () => {
  const state = stateOf([entry('bad', 14), passed('good', 5)]);
  const list = buildList(state, NOW);
  assert.deepEqual(attention(state), []);
  assert.equal(failures(state), 0, 'no failure to count');
  assert.equal(list.sections.find((s) => s.id === 'fleet').rows[0].sub.includes('failed'), false, 'the Overview row');
  assert.equal(fleetOf(state, NOW).find((f) => f.id === 'builder').failed, 0, 'the fleet tile');
  assert.deepEqual(runFailures(state, NOW, 3600), []);
  assert.equal(mood(state, new Set(), NOW), 'ok');
  assert.equal(groupJobs(state).reduce((n, g) => n + g.counts.failed, 0), 0, 'the project groups');
  const stats = statsOf(state.journal.entries);
  assert.equal(stats.machines.builder.failures, 0, 'the Jobs pane machine card');
  assert.equal(stats.classes['win-run'].failures, 0, 'and the class table');
  assert.equal(stats.machines.builder.jobs, 2, 'the failed run is still a job that ran');

  const row = list.sections.find((s) => s.id === 'recent').rows.find((r) => r.sel === sel('bad'));
  assert.ok(row, 'still in Recently finished');
  assert.deepEqual(row.badges, [{ text: fixedWords(state.journal.entries[1]), tone: '' }]);
  assert.match(row.badges[0].text, /^fixed since .+/);
  assert.equal(row.state, 'done');
  assert.equal(row.tone, 'gray');
  assert.equal(row.accTone, '');
  assert.match(row.search, /fixed since/, 'the list search finds it');
  assert.equal(row.accText, 'failed · exit 101', 'the exit code is still said');

  const picked = resolveSelection(state, sel('bad'), NOW);
  assert.equal(picked.fixedBy.id, 'good', 'the pane links to the passing run');
  assert.equal(resolveSelection(state, sel('good'), NOW).fixedBy, null);
});

test('the failure with no later pass stays a failure; one that is fixed leaves the other alone', () => {
  const state = stateOf([entry('bad', 14), entry('bad2', 12, { command: 'cargo test -p net', label: 'cargo test -p net' }), passed('good', 5, { command: 'cargo test -p net', label: 'cargo test -p net' })]);
  assert.deepEqual(attention(state), [sel('bad')]);
  assert.equal(failures(state), 1);
  assert.equal(fleetOf(state, NOW).find((f) => f.id === 'builder').failed, 1);
  assert.equal(statsOf(state.journal.entries).machines.builder.failures, 1);
});

test('a pass of a different command, worktree or project never clears; a pass before the failure or at the same end time does not either', () => {
  const bad = entry('bad', 30, { command: 'cargo test -p a', label: 'cargo test -p a' });
  const cases = {
    'different package': passed('p', 5, { command: 'cargo test -p b', label: 'cargo test -p b' }),
    'a prefix of the command': passed('p', 5, { command: 'cargo test -p', label: 'cargo test -p' }),
    'the command with more': passed('p', 5, { command: 'cargo test -p a --release', label: 'cargo test -p a --release' }),
    'different case': passed('p', 5, { command: 'Cargo test -p a', label: 'Cargo test -p a' }),
    'different worktree': passed('p', 5, { command: 'cargo test -p a', worktree: 'main' }),
    'different project': passed('p', 5, { command: 'cargo test -p a', project: 'tools' }),
    'a pass before the failure': passed('p', 40, { command: 'cargo test -p a' }),
    'a pass that ended at the same time': passed('p', 30, { command: 'cargo test -p a' }),
    'a run that failed later': entry('p', 5, { command: 'cargo test -p a' }),
    'a run that was stopped later': entry('p', 5, { command: 'cargo test -p a', state: 'stopped', outcome: 'stopped' }),
    'a live run': entry('p', 5, { command: 'cargo test -p a', state: 'running', outcome: null, times: { requested: NOW - MIN, started: NOW - MIN, ended: null } }),
    'a pass with no end time': passed('p', 5, { command: 'cargo test -p a', times: { requested: NOW - 3 * MIN, started: NOW - 2 * MIN } }),
  };
  for (const [name, other] of Object.entries(cases)) {
    const entries = [bad, other];
    assert.deepEqual(fixedIds(entries), [], name);
    const state = stateOf(entries);
    assert.equal(failures(state), other.outcome === 'failed' ? 2 : 1, name);
    assert.ok(attention(state).includes(sel('bad')), name);
  }
  assert.deepEqual(fixedIds([bad, passed('p', 5, { command: 'cargo test -p a' })]), ['bad<p'], 'the same command does clear');
});

test('whitespace is the only difference that is ignored; the label stands in for a missing command', () => {
  const bad = entry('bad', 30, { command: '  cargo   test\t-p  a\n' });
  assert.equal(commandKey(bad), 'cargo test -p a');
  assert.deepEqual(fixedIds([bad, passed('p', 5, { command: 'cargo test -p a' })]), ['bad<p']);
  const noCommand = { command: undefined, label: 'cargo  test   -p a' };
  assert.deepEqual(fixedIds([entry('bad', 30, noCommand), passed('p', 5, { command: undefined, label: 'cargo test -p a' })]), ['bad<p'], 'the label is the fallback for both');
  assert.deepEqual(fixedIds([entry('bad', 30, noCommand), passed('p', 5, { command: 'cargo test -p a' })]), ['bad<p'], 'a label that equals the command is the same text');
  assert.deepEqual(fixedIds([entry('bad', 30, { command: undefined, label: 'one' }), passed('p', 5, { command: undefined, label: 'two' })]), []);
  // nothing to compare: no command and no label
  assert.deepEqual(fixedIds([entry('bad', 30, { command: '', label: '' }), passed('p', 5, { command: '', label: '' })]), []);
});

test('a time limit and an infra failure are fixed since too; the first later pass is the link', () => {
  const limit = entry('limit', 40, { outcome: 'limit' });
  const infra = entry('infra', 35, { outcome: 'infra', exit: null, placement: { kind: 'fastest', skipped: [] }, attempts: [] });
  const entries = [limit, infra, passed('late', 3), passed('first', 20)];
  assert.deepEqual(fixedIds(entries).sort(), ['infra<first', 'limit<first']);
  const state = stateOf(entries);
  assert.deepEqual(attention(state), []);
  assert.equal(failures(state), 0);
  const row = buildList(state, NOW).sections.find((s) => s.id === 'recent').rows.find((r) => r.sel === sel('infra'));
  assert.deepEqual(row.badges.map((b) => b.tone), [''], 'one chip, the fixed-since words: the infra chip is gone, and it is no longer amber');
  assert.notEqual(row.accTone, 'orange');
  assert.notEqual(row.st, 'warn');
});

test('an expect "fail" entry is unchanged: failed as expected, or a warning when it passed, and it is never a pass either', () => {
  const expected = entry('expected', 30, { expect: 'fail' });
  const later = passed('later', 5);
  assert.deepEqual(fixedIds([expected, later]), [], 'a failed-as-expected run is not "fixed since"');
  const state = stateOf([expected, later]);
  const row = buildList(state, NOW).sections.find((s) => s.id === 'recent').rows.find((r) => r.sel === sel('expected'));
  assert.deepEqual(row.badges, [{ text: 'failed as expected', tone: '' }]);
  assert.equal(resolveSelection(state, sel('expected'), NOW).fixedBy, null);

  // the fail-first run that passed is still an amber warning, and its pass clears nothing
  const surprise = passed('surprise', 5, { expect: 'fail' });
  const bad = entry('bad', 30);
  assert.deepEqual(fixedIds([bad, surprise]), []);
  const warn = stateOf([bad, surprise]);
  assert.deepEqual(attention(warn).sort(), [sel('bad'), sel('surprise')]);
  const sr = buildList(warn, NOW).sections.find((s) => s.id === 'recent').rows.find((r) => r.sel === sel('surprise'));
  assert.deepEqual(sr.badges, [{ text: 'fail-first run passed', tone: 'orange' }]);
  assert.equal(failures(warn), 1);

  // a fail-first run that could not start (exit 127) is a failure with no "expect" words: the rule leaves it as it is
  const noStart = entry('nostart', 30, { expect: 'fail', exit: 127 });
  assert.deepEqual(fixedIds([noStart, later]), []);
  assert.equal(failures(stateOf([noStart, later])), 1);
  assert.deepEqual(badgesOf(expected), [{ text: 'failed as expected', tone: '' }]);
});

const GATE = (over = {}) => entry('g1', 30, { kind: 'group', class: 'gate', label: 'gate on builder', command: 'gate.ps1 -Machine builder', exit: 1, attempts: [], ranOn: null, placement: { kind: 'pinned', machine: 'builder', skipped: [] }, ...over });
const child = (id, ago, over = {}) => entry(id, ago, { parent: 'g1', command: `cargo test -p ${id}`, label: `cargo test -p ${id}`, ...over });
const fix = (id, ago, over = {}) => passed(`${id}-fix`, ago, { command: `cargo test -p ${id}`, label: `cargo test -p ${id}`, ...over });

test('a gate with one fixed child (and nothing failing for real) is fixed since: no attention, no count, a badge on the gate', () => {
  const entries = [GATE(), child('c1', 29), fix('c1', 5)];
  const state = stateOf(entries);
  assert.deepEqual(attention(state), []);
  const list = buildList(state, NOW);
  assert.equal(failures(state), 0);
  assert.deepEqual(runFailures(state, NOW, 3600), []);
  assert.equal(fleetOf(state, NOW).find((f) => f.id === 'builder').failed, 0);
  const gate = runsOf(state).find((r) => r.e.id === 'g1');
  assert.equal(gate.fixedBy.id, 'c1-fix', 'the gate links to the run that fixed its job');
  assert.equal(gate.j.state, 'done');
  const row = list.sections.find((s) => s.id === 'recent').rows.find((r) => r.sel === sel('g1'));
  assert.equal(row.badges[0].text, fixedWords(gate.fixedBy));
  // fixed and expected children together: still fixed (the gate is not "expected" alone: a child was fixed)
  const mixed = stateOf([GATE(), child('c1', 29), fix('c1', 5), child('c2', 28, { expect: 'fail' })]);
  assert.deepEqual(attention(mixed), []);
  assert.ok(runsOf(mixed).find((r) => r.e.id === 'g1').fixedBy);
  // the latest passing run of its children is the link
  const two = stateOf([GATE(), child('c1', 29), child('c2', 28), fix('c1', 20), fix('c2', 5)]);
  assert.equal(runsOf(two).find((r) => r.e.id === 'g1').fixedBy.id, 'c2-fix');
});

test('a gate is not fixed while a child still fails; its own later pass of the same command fixes it', () => {
  const real = stateOf([GATE(), child('c1', 29), fix('c1', 5), child('c2', 28)]);
  assert.deepEqual(attention(real), [sel('g1'), sel('c2'), 'label:app'], 'one alert, the gate\'s, with the failing child as an item (not an alert of its own), then its branch');
  assert.equal(deriveAlerts(real, NOW).length, 1);
  assert.equal(runsOf(real).find((r) => r.e.id === 'g1').fixedBy, null);
  assert.equal(failures(real), 1);
  // children gone from the window: the gate's own later pass is what fixes it
  const alone = stateOf([GATE(), passed('g2', 5, { kind: 'group', class: 'gate', label: 'gate on builder', command: 'gate.ps1  -Machine builder', attempts: [] })]);
  assert.deepEqual(attention(alone), []);
  assert.equal(runsOf(alone).find((r) => r.e.id === 'g1').fixedBy.id, 'g2');
  // a gate with only expected failures keeps its own words (no "fixed since")
  const wanted = stateOf([GATE(), child('c1', 29, { expect: 'fail' })]);
  assert.equal(runsOf(wanted).find((r) => r.e.id === 'g1').fixedBy, null);
  assert.deepEqual(attention(wanted), []);
});

test('the totals agree everywhere: one fixed and one open failure', () => {
  const entries = [entry('a', 40, { command: 'cargo test -p a' }), passed('a-fix', 10, { command: 'cargo test -p a' }), entry('b', 12, { command: 'cargo test -p b' })];
  const state = stateOf(entries);
  const list = buildList(state, NOW);
  assert.equal(failures(state), 1);
  assert.deepEqual(attention(state), [sel('b')]);
  assert.doesNotMatch(list.sections.find((s) => s.id === 'fleet').rows[0].sub, /failed/, 'failures are alerts: the Overview row does not say them');
  assert.equal(fleetOf(state, NOW).find((f) => f.id === 'builder').failed, 1);
  assert.equal(groupJobs(state).reduce((n, g) => n + g.counts.failed, 0), 1);
  const stats = statsOf(state.journal.entries);
  assert.equal(stats.machines.builder.failures, 1);
  assert.equal(stats.classes['win-run'].failures, 1);
  assert.equal(runFailures(state, NOW, 3600).length, 1);
  assert.equal(mood(state, new Set(), NOW), 'bad');
  // splitStats alone keeps the plain counting rules (the shared fixture's table); the page passes the fixed map
  assert.equal(splitStats(state.journal.entries).machines.builder.failures, 2);
  assert.equal(splitStats(state.journal.entries, 100, fixedSinceOf(state.journal.entries)).machines.builder.failures, 1);
});

test('the job pane: a fixed failure has a grey pill, a note and a link to the run that passed', async () => {
  const bad = entry('bad', 30);
  const good = passed('good', 5);
  const state = stateOf([bad, good]);
  dom = installDom();
  const { mountRun } = await import('../public/view-run.js');
  const picked = [];
  const view = mountRun({ select: (row) => picked.push(row.sel) });
  view.update({ entry: bad, link: undefined, fixedBy: good }, { now: NOW, state });
  assert.equal(view.el.querySelector('.pill').textContent, 'Failed · exit 101');
  assert.equal(view.el.querySelector('.pill').dataset.tone, 'gray');
  assert.match(view.el.querySelector('.banner').textContent, /^fixed since .+ · a later run of the same command/);
  const dd = view.el.querySelectorAll('dl.why dd')[view.el.querySelectorAll('dl.why dt').findIndex((dt) => dt.textContent === 'Fixed by')];
  assert.equal(dd.hidden, false);
  dd.firstChild.click?.();
  assert.deepEqual(picked, [sel('good')]);
  view.update({ entry: good, link: undefined, fixedBy: null }, { now: NOW, state });
  assert.equal(dd.hidden, true);
  assert.equal(view.el.querySelector('.pill').dataset.tone, 'green');
});
