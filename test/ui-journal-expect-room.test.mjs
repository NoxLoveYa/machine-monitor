import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { cleanEntry } from '../src/journal.mjs';
import { badgesOf, filterEntries, isExpectedFail, isFailure, needWords, NO_FILTER, outcomeTone, outcomeWords, peakOverNeed, roomWords, shortOutcome, splitStats, timelineOf } from '../public/journal-model.js';
import { buildList } from '../public/list-model.js';
import { fleetOf, groupJobs, normalizeState, runFailures } from '../public/model.js';
import { deriveAlerts } from '../public/notify-model.js';
import { installDom } from './support/fake-dom.mjs';

// Fail-first runs (`expect: "fail"`) and the figures of need, room and peak: the entry cleaner, the lists and counts, the job's pane.
// Small invented entries; the shared journal-100 fixture is not touched.

const MIN = 60_000;
const NOW = 1_800_000_000_000;
// What the red counters used to count, now from the alerts: the failed runs behind the open failure alerts (an alert holds one per run).
const failures = (state) => deriveAlerts(state, NOW).filter((a) => ['job-failed', 'gate-failed', 'job-hung'].includes(a.kind)).reduce((n, a) => n + a.count, 0);
let dom;
afterEach(() => dom?.restore());

const MACHINES = ['main', 'builder'].map((id) => ({ id, name: id[0].toUpperCase() + id.slice(1), os: 'linux', status: 'online', updatedAt: NOW - 1000, intervalMs: 3000, jobs: [], health: {} }));

// An entry as /api/state serves it, finished 7 minutes ago on builder.
function entry(id, over = {}) {
  return {
    schema: 'job-journal/1', id, key: `main/job-journal/${id}`, parent: null, kind: 'test', label: `cargo test ${id}`, class: 'win-run', project: 'app', worktree: 'docs',
    origin: { machine: 'main', pid: 4242, pidStart: NOW - 90 * MIN }, owner: { pid: 4242, pidStart: NOW - 90 * MIN }, originMachine: 'main', originStatus: 'online',
    state: 'failed', wait: null, placement: { kind: 'fastest', machine: 'builder', preferred: 'builder', reason: 'fastest free', skipped: [] },
    times: { requested: NOW - 10 * MIN, started: NOW - 9 * MIN, ended: NOW - 7 * MIN },
    attempts: [{ n: 1, machine: 'builder', started: NOW - 9 * MIN, ended: NOW - 7 * MIN, outcome: 'failed', exit: 101, link: [] }],
    exit: 101, outcome: 'failed', updated: NOW - 7 * MIN, ranOn: 'builder', ranOnStatus: 'online', links: [], folded: [], dispatcherGone: false, ...over,
  };
}
const passed = (id, over = {}) => entry(id, { state: 'done', outcome: 'ok', exit: 0, attempts: [{ n: 1, machine: 'builder', started: NOW - 9 * MIN, ended: NOW - 7 * MIN, outcome: 'ok', exit: 0, link: [] }], ...over });
const stateOf = (entries) => normalizeState({ generatedAt: NOW, config: { version: 2 }, projects: [], machines: MACHINES, journal: { entries, sources: [{ machine: 'main', name: 'job-journal', ok: true, entries: entries.length, live: 0, skipped: {} }] } });

const PLAIN = entry('plain');
const EXPECTED = entry('expected', { expect: 'fail' });
const SURPRISE = passed('surprise', { expect: 'fail' });
const ALL = [PLAIN, EXPECTED, SURPRISE, passed('fine')];

test('cleanEntry: expect is "fail" or nothing; need, room, threads and peakMemMb keep numbers and drop the rest', () => {
  const base = { id: 'a', state: 'done', origin: { machine: 'main' } };
  assert.equal(cleanEntry({ ...base, expect: 'fail' }).expect, 'fail');
  for (const bad of ['pass', 'FAIL', true, 1, null, {}]) assert.equal(cleanEntry({ ...base, expect: bad }).expect, undefined, JSON.stringify(bad));
  assert.equal(cleanEntry(base).expect, undefined);
  assert.equal(cleanEntry(base).placement, null);

  const e = cleanEntry({
    ...base,
    placement: { kind: 'fastest', machine: 'builder', need: { memGb: 6, threads: 16, exclusive: true, extra: 1 }, room: { memGb: 14, threads: 20, jobs: 1, cap: 4, memFreeGb: 15.5, junk: 'x' } },
    attempts: [{ n: 1, machine: 'builder', outcome: 'ok', threads: 16, peakMemMb: 3277 }, { n: 2, threads: '16', peakMemMb: -5 }, { n: 3, threads: NaN, peakMemMb: null }],
  });
  assert.deepEqual(e.placement.need, { memGb: 6, threads: 16, exclusive: true });
  assert.deepEqual(e.placement.room, { memGb: 14, threads: 20, jobs: 1, cap: 4, memFreeGb: 15.5 });
  assert.deepEqual(e.attempts.map((a) => [a.threads, a.peakMemMb]), [[16, 3277], [undefined, undefined], [undefined, undefined]]);

  // missing, empty or wrongly typed: nothing is made up
  const none = cleanEntry({ ...base, placement: { kind: 'fastest', need: {}, room: [] } });
  assert.equal(none.placement.need, undefined);
  assert.equal(none.placement.room, undefined);
  assert.deepEqual(cleanEntry({ ...base, placement: { need: { memGb: 'six', threads: 4, exclusive: 'yes' } } }).placement.need, { memGb: undefined, threads: 4, exclusive: undefined });
});

test('expected failure: no alert, not in the failed counters, in Recently finished, with a neutral badge', () => {
  const state = stateOf(ALL);
  const list = buildList(state, NOW);
  const sel = (section) => list.sections.find((s) => s.id === section)?.rows.map((r) => r.sel) ?? [];
  assert.deepEqual(deriveAlerts(state, NOW).map((a) => a.items[0]).sort(), ['run:main/job-journal/plain', 'run:main/job-journal/surprise'], 'the plain failure and the fail-first run that passed: an expected failure raises no alert');
  assert.deepEqual(sel('recent').sort(), ['run:main/job-journal/expected', 'run:main/job-journal/fine', 'run:main/job-journal/plain', 'run:main/job-journal/surprise']);
  assert.equal(failures(state), 1, 'the plain failure only: the expected one is no failure');
  assert.equal(list.sections.find((s) => s.id === 'fleet').rows[0].sub.includes('failed'), false, 'failures are alerts: the Overview row does not say them');
  assert.equal(fleetOf(state, NOW).find((f) => f.id === 'builder').failed, 1, 'the fleet tile');

  const stats = splitStats(state.journal.entries);
  assert.equal(stats.machines.builder.failures, 1, 'the Jobs pane\'s machine card');
  assert.equal(stats.classes['win-run'].failures, 1, 'and the class table');
  assert.equal(stats.machines.builder.jobs, 4, 'the expected failure is still a job that ran');

  const row = list.sections.find((s) => s.id === 'recent').rows.find((r) => r.sel === 'run:main/job-journal/expected');
  assert.deepEqual(row.badges, [{ text: 'failed as expected', tone: '' }]);
  assert.equal(row.state, 'done');
  assert.notEqual(row.accTone, 'red');
  assert.equal(row.accText.startsWith('failed as expected · exit 101'), true, 'the exit code is still said');
  assert.equal(row.tone, outcomeTone(EXPECTED), 'the row reads in the tone the doc says: grey');
  assert.equal(row.tone, 'gray');
});

// A gate that failed because its only failing job failed as expected is an expected failure too: no red anywhere.
const GATE = entry('g1', { kind: 'group', class: 'gate', label: 'gate on builder', state: 'failed', outcome: 'failed', exit: 1, attempts: [], ranOn: null, placement: { kind: 'pinned', machine: 'builder', skipped: [] } });

test('a gate with one expected-fail child is no failure: not in runFailures, not in the counts, not red', () => {
  const child = entry('c1', { parent: 'g1', expect: 'fail' });
  const state = stateOf([GATE, child]);
  assert.deepEqual(runFailures(state, NOW, 3600), []);
  const list = buildList(state, NOW);
  assert.equal(failures(state), 0);
  assert.deepEqual(deriveAlerts(state, NOW), [], 'no alert either');
  assert.equal(fleetOf(state, NOW).find((f) => f.id === 'builder').failed, 0);
  assert.equal(groupJobs(state).reduce((n, g) => n + g.counts.failed, 0), 0, 'the project groups count no failed job');
  const row = list.sections.find((s) => s.id === 'recent').rows.find((r) => r.sel === 'run:main/job-journal/g1');
  assert.notEqual(row.accTone, 'red');
  // with one child that failed for real beside it, the child is the failure and the gate is not listed again
  const real = entry('c2', { parent: 'g1' });
  assert.deepEqual(runFailures(stateOf([GATE, child, real]), NOW, 3600).map((r) => r.e.id), ['c2']);
  // a child that could not start (exit 127) is a real failure
  assert.deepEqual(runFailures(stateOf([GATE, entry('c3', { parent: 'g1', expect: 'fail', exit: 127 })]), NOW, 3600).map((r) => r.e.id), ['c3']);
});

test('a fail-first run that could not start (exit 126, 127) is a failure; one that failed with another exit is expected', () => {
  for (const exit of [126, 127]) {
    const e = entry('x', { expect: 'fail', exit });
    assert.equal(isExpectedFail(e), false, `exit ${exit}`);
    assert.equal(isFailure(e), true);
    assert.equal(outcomeTone(e), 'red');
    assert.deepEqual(badgesOf(e), []);
    assert.equal(shortOutcome(e), `failed · exit ${exit}`);
  }
  for (const exit of [1, 101, 2]) assert.equal(isExpectedFail(entry('x', { expect: 'fail', exit })), true, `exit ${exit}`);
  assert.equal(isExpectedFail(entry('x', { exit: 1 })), false, 'no expect: a plain failure');
  assert.equal(failures(stateOf([entry('x', { expect: 'fail', exit: 127 })])), 1);
});

test('an entry without the field behaves as before: a failure is red, an error alert, and in the totals', () => {
  const state = stateOf([PLAIN]);
  assert.deepEqual(deriveAlerts(state, NOW).map((a) => [a.sev, a.items]), [['error', ['run:main/job-journal/plain']]]);
  assert.equal(failures(state), 1);
  assert.equal(outcomeTone(PLAIN), 'red');
  assert.equal(outcomeWords(PLAIN), 'Failed · exit 101');
  assert.deepEqual(badgesOf(PLAIN), []);
  // a time limit with `expect` is still a failure: only a plain `failed` is the wanted result
  assert.equal(outcomeTone(entry('slow', { expect: 'fail', outcome: 'limit' })), 'red');
});

test('fail-first run that passed: a warning alert for a day, amber in its row, with its own words', () => {
  const state = stateOf([SURPRISE]);
  const list = buildList(state, NOW);
  const row = list.sections.find((s) => s.id === 'recent').rows[0];
  assert.equal(row.sel, 'run:main/job-journal/surprise');
  assert.equal(row.accTone, 'orange');
  assert.deepEqual(row.badges, [{ text: 'fail-first run passed', tone: 'orange' }]);
  assert.equal(failures(state), 0, 'a warning is not a failure');
  assert.equal(outcomeWords(SURPRISE), 'Fail-first run passed');
  assert.equal(outcomeTone(SURPRISE), 'orange');
  const [alert] = deriveAlerts(state, NOW);
  assert.deepEqual([alert.sev, alert.kind, alert.sub], ['warning', 'failpass', 'the new test did not catch the bug']);
  // old news after the hour: still in Recently finished, with its badge; its alert lasts 24 hours from the run
  const later = buildList(state, NOW + 3 * 3600_000);
  assert.equal(later.sections.find((s) => s.id === 'recent').rows[0].sel, 'run:main/job-journal/surprise');
  assert.equal(deriveAlerts(state, NOW + 3 * 3600_000).length, 1);
  assert.equal(deriveAlerts(state, NOW + 25 * 3600_000).length, 0, 'expired');
});

test('expected failure: words, tone, timeline and the failed filter', () => {
  assert.equal(outcomeWords(EXPECTED), 'Failed as expected · exit 101');
  assert.equal(outcomeTone(EXPECTED), 'gray');
  assert.equal(shortOutcome(EXPECTED), 'failed as expected · exit 101');
  assert.equal(shortOutcome(entry('e2', { expect: 'fail', exit: undefined })), 'failed as expected');
  const steps = timelineOf(EXPECTED, (k) => k, NOW);
  assert.equal(steps.at(-1).tone, 'gray');
  assert.ok(steps.every((s) => s.tone !== 'red'), 'the failed attempt is not red either');
  assert.ok(timelineOf(PLAIN, (k) => k, NOW).some((s) => s.tone === 'red'));
  const found = filterEntries(stateOf(ALL).journal.entries, { ...NO_FILTER, o: 'failed' }).map((e) => e.id);
  assert.deepEqual(found.sort(), ['expected', 'plain'], 'the outcome filter still finds it: it did fail');
});

test('need, room and peak: the words, only for the figures the entry has', () => {
  const need = { memGb: 6, threads: 16, exclusive: true };
  assert.equal(needWords(entry('a', { placement: { need } })), 'needs 6 GB · 16 threads · exclusive');
  assert.equal(needWords(entry('a', { placement: { need: { memGb: 2.25, threads: 1 } } })), 'needs 2.3 GB · 1 thread');
  assert.equal(roomWords(entry('a', { placement: { room: { memGb: 14, threads: 20, jobs: 1, cap: 4 } } })), 'room 14 GB · 20 threads · 1 of 4 jobs');
  assert.equal(roomWords(entry('a', { placement: { room: { memGb: 14 } } })), 'room 14 GB');
  for (const placement of [null, {}, { need: {}, room: {} }, { need: { memGb: 'x' }, room: { memGb: -1 } }]) {
    assert.equal(needWords(entry('a', { placement })), '');
    assert.equal(roomWords(entry('a', { placement })), '');
  }
  const timeline = (e) => timelineOf(e, (k) => k, NOW).filter((s) => /Attempt/.test(s.text));
  const att = (over) => ({ n: 1, machine: 'builder', started: NOW - 9 * MIN, ended: NOW - 7 * MIN, outcome: 'ok', exit: 0, link: [], ...over });
  const [ok] = timeline(passed('a', { placement: { need }, attempts: [att({ threads: 16, peakMemMb: 3277 })] }));
  assert.match(ok.text, /· 16 threads · peak 3\.2 GB$/);
  assert.equal(ok.tone, '', 'peak under its need: no mark');
  const [over] = timeline(passed('a', { placement: { need: { memGb: 2 } }, attempts: [att({ peakMemMb: 3277 })] }));
  assert.match(over.text, /· peak 3\.2 GB \(above its 2 GB need\)$/);
  assert.equal(over.tone, 'orange');
  const [mb] = timeline(passed('a', { placement: { need }, attempts: [att({ peakMemMb: 512 })] }));
  assert.match(mb.text, /· peak 512 MB$/);
  const [bare] = timeline(passed('a', { attempts: [att({})] }));
  assert.doesNotMatch(bare.text, /peak|threads/, 'no figure, nothing said');
  assert.equal(timeline(passed('a', { placement: { need }, attempts: [att({ peakMemMb: 9999 })] }))[0].text.includes('above'), true);
  assert.equal(timeline(passed('a', { attempts: [att({ peakMemMb: 9999 })] }))[0].text.includes('above'), false, 'no need recorded: nothing to compare with');
  // the scheduler rounds a small need to 0 GB: that is no need, so no amber and no "above"
  const [zero] = timeline(passed('a', { placement: { need: { memGb: 0, threads: 2 } }, attempts: [att({ peakMemMb: 500 })] }));
  assert.match(zero.text, /· peak 500 MB$/);
  assert.equal(zero.tone, '');
  assert.equal(peakOverNeed(passed('a', { placement: { need: { memGb: 0 } } }), att({ peakMemMb: 500 })), false);
});

async function paneOf(e) {
  dom = installDom();
  const { mountRun } = await import('../public/view-run.js');
  const view = mountRun({ select() {} });
  view.update({ entry: e, link: undefined }, { now: NOW, state: stateOf([e]) });
  const text = (cls) => view.el.querySelector(cls).textContent;
  const rows = Object.fromEntries(view.el.querySelectorAll('dl.why dt').map((dt, i) => [dt.textContent, view.el.querySelectorAll('dl.why dd')[i]]));
  return { view, text, rows };
}

test('the job pane: Capacity row and attempt lines show need, room, threads and peak; an entry without them shows none', async () => {
  const full = passed('full', { placement: { kind: 'fastest', machine: 'builder', need: { memGb: 2, threads: 16 }, room: { memGb: 14 } }, attempts: [{ n: 1, machine: 'builder', started: NOW - 9 * MIN, ended: NOW - 7 * MIN, outcome: 'ok', exit: 0, link: [], threads: 16, peakMemMb: 3277 }] });
  const { view, rows } = await paneOf(full);
  assert.equal(rows.Capacity.textContent, 'needs 2 GB · 16 threads · room 14 GB');
  assert.equal(rows.Capacity.hidden, false);
  const steps = view.el.querySelectorAll('.steps .ev').map((s) => s.textContent);
  assert.ok(steps.some((s) => s.includes('16 threads · peak 3.2 GB (above its 2 GB need)')), steps.join('\n'));
  dom.restore();

  const bare = await paneOf(passed('bare'));
  assert.equal(bare.rows.Capacity.hidden, true, 'a missing field shows nothing');
  assert.equal(bare.rows.Capacity.textContent, '');
  assert.doesNotMatch(bare.view.el.textContent, /peak|needs|room/);
});

test('the job pane: a fail-first run that passed says so in an amber banner, one that failed as expected has a grey pill', async () => {
  const warn = await paneOf(SURPRISE);
  assert.equal(warn.text('.pill'), 'Fail-first run passed');
  assert.equal(warn.view.el.querySelector('.pill').dataset.tone, 'orange');
  assert.match(warn.view.el.textContent, /did not\./);
  dom.restore();
  const quiet = await paneOf(EXPECTED);
  assert.equal(quiet.text('.pill'), 'Failed as expected · exit 101');
  assert.equal(quiet.view.el.querySelector('.pill').dataset.tone, 'gray');
});
