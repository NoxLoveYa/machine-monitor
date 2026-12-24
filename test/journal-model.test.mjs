import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { clockShort } from '../src/model/format.js';
import { longWait, machineOf, outcomeWords, placementWords, splitStats, timelineOf, waitWords, windowOf } from '../src/model/journal-model.js';
import { buildList } from '../src/model/list-model.js';
import { groupJobs, normalizeState, runFailures, runsOf, visibleJobs } from '../src/model/model.js';
import { deriveAlerts } from './support/alerts.mjs';
import { sels } from './support/sels.mjs';

// The job journal as the engine reads it (src/model/journal-model.js, and its place in model.js and list-model.js), on the shared 100-entry
// fixture (test/fixtures/journal-100: invented names) and on small invented states.

const DIR = new URL('./fixtures/journal-100/', import.meta.url);
const expected = JSON.parse(readFileSync(new URL('expected.json', DIR), 'utf8'));
const files = readdirSync(DIR).filter((f) => f.endsWith('.json') && f !== 'expected.json');
const raw = files.map((f) => JSON.parse(readFileSync(new URL(f, DIR), 'utf8')));
const NOW = Math.max(...raw.map((e) => e.updated)) + 60_000;
const MIN = 60_000;

// An entry of a file as the engine holds it: the key, the machine it ran on, no links.
const served = (e, over = {}) => ({ ...e, key: `main/job-journal/${e.id}`, originMachine: 'main', originStatus: 'online', ranOn: e.attempts.at(-1)?.machine ?? null, ranOnStatus: 'online', links: [], folded: [], dispatcherGone: false, ...over });
const MACHINES = ['main', 'builder', 'mini'].map((id) => ({ id, name: id[0].toUpperCase() + id.slice(1), os: 'linux', status: 'online', updatedAt: NOW - 1000, intervalMs: 3000, jobs: [], health: {} }));
const sources = (entries) => [{ machine: 'main', name: 'job-journal', ok: true, entries: entries.length, live: entries.filter((e) => ['queued', 'waiting', 'running'].includes(e.state)).length, skipped: { unknownSchema: 0, bad: 0, big: 0 } }];
const stateOf = (entries, machines = MACHINES, extra = {}) => normalizeState({ generatedAt: NOW, config: { version: 2 }, projects: [], machines, journal: { entries, sources: sources(entries), ...extra } });
const fixtureState = () => stateOf(raw.map((e) => served(e)));
const strip = ({ byClass, classJobs, ...m }) => m;

// A small entry, live or finished, in the served shape.
function entry(id, over = {}) {
  return {
    schema: 'job-journal/1', id, key: `main/job-journal/${id}`, parent: null, kind: 'test', label: `cargo test ${id}`, class: 'win-run', project: 'app', worktree: 'app-wt-docs',
    origin: { machine: 'main', pid: 4242, pidStart: NOW - 90 * MIN }, owner: { pid: 4242, pidStart: NOW - 90 * MIN }, originMachine: 'main', originStatus: 'online',
    state: 'done', wait: null, placement: { kind: 'fastest', machine: 'builder', preferred: 'builder', reason: 'fastest free', skipped: [{ machine: 'mini', why: 'busy flag' }] },
    times: { requested: NOW - 10 * MIN, started: NOW - 9 * MIN, ended: NOW - 7 * MIN }, attempts: [{ n: 1, machine: 'builder', started: NOW - 9 * MIN, ended: NOW - 7 * MIN, outcome: 'ok', exit: 0, runId: `run-${id}`, link: [`run-${id}`] }],
    exit: 0, outcome: 'ok', updated: NOW - 7 * MIN, ranOn: 'builder', ranOnStatus: 'online', links: [], folded: [], dispatcherGone: false, ...over,
  };
}
const running = (id, over = {}) => entry(id, { state: 'running', exit: null, outcome: null, times: { requested: NOW - 3 * MIN, started: NOW - 2 * MIN }, updated: NOW - 2000, attempts: [{ n: 1, machine: 'builder', started: NOW - 2 * MIN, outcome: 'running', runId: `run-${id}`, link: [`run-${id}`] }], ...over });
const waiting = (id, over = {}) => entry(id, { state: 'waiting', exit: null, outcome: null, placement: null, ranOn: null, times: { requested: NOW - 3 * MIN }, attempts: [], wait: { since: NOW - 3 * MIN, position: 2, of: 3, machines: [{ machine: 'builder', why: 'busy flag' }, { machine: 'mini', why: 'slot taken' }] }, updated: NOW - 4000, ...over });
const failed = (id, over = {}) => entry(id, { state: 'failed', outcome: 'failed', exit: 101, attempts: [{ n: 1, machine: 'builder', started: NOW - 9 * MIN, ended: NOW - 7 * MIN, outcome: 'failed', exit: 101, link: [] }], ...over });

// The fixture is shared with the scheduler's own repo (its history report asserts the same table against the same files). This is the
// SHA-256 of the files in the folder: every `*.json` (the entries and expected.json, READMEs left out) in name order, each as its
// name, a NUL, its text with LF line ends, a NUL. The scheduler's repo pins the same constant; change both together.
const FIXTURE_SHA256 = '0eb861bd4387bbb39f2f2608985cdae4552a604511d40f2cf351f1913c99e113';

test('the shared fixture: the files are the ones the other repo has (pinned SHA-256)', () => {
  const hash = createHash('sha256');
  for (const f of [...files, 'expected.json'].sort()) hash.update(`${f}\0${readFileSync(new URL(f, DIR), 'utf8').replace(/\r\n/g, '\n')}\0`);
  assert.equal(hash.digest('hex'), FIXTURE_SHA256, 'fixture changed: update the other repo and the constant');
});

test('the shared fixture: the window, the machines and the classes give the numbers of expected.json, and the window adds up', () => {
  const stats = splitStats(fixtureState().journal.entries);
  assert.deepEqual(stats.window, expected.window);
  assert.deepEqual(Object.fromEntries(Object.entries(stats.machines).map(([k, m]) => [k, strip(m)])), expected.machines);
  assert.deepEqual(stats.classes, expected.classes);
  const w = stats.window;
  const onMachines = Object.values(stats.machines).reduce((n, m) => n + m.jobs, 0);
  assert.deepEqual([w.finished, w.live, w.groups, w.waiting, w.nowhere, onMachines], [100, 3, 4, 1, { jobs: 3, infra: 3 }, 95]);
});

test('busy time: every attempt that ended counts on its own machine, and the classes of a machine add up to it', () => {
  const stats = splitStats(fixtureState().journal.entries);
  for (const [name, m] of Object.entries(stats.machines)) {
    assert.equal(Object.values(m.byClass).reduce((a, b) => a + b, 0), m.busyMs, `${name}: busy time by class adds up`);
    assert.equal(Object.values(m.classJobs).reduce((a, b) => a + b, 0), m.jobs, `${name}: jobs by class add up`);
  }
  // a retried job: the dropped attempt is busy time on the machine that dropped it, and an infra part
  const s = splitStats([entry('r1', { attempts: [{ n: 1, machine: 'mini', started: NOW - 20 * MIN, ended: NOW - 20 * MIN + 12_000, outcome: 'infra', exit: 3, link: [] }, { n: 2, machine: 'builder', started: NOW - 19 * MIN, ended: NOW - 17 * MIN, outcome: 'ok', exit: 0, link: [] }] })]);
  assert.deepEqual([s.machines.mini.busyMs, s.machines.mini.infraMs, s.machines.mini.jobs], [12_000, 12_000, 0]);
  assert.deepEqual([s.machines.builder.busyMs, s.machines.builder.jobs], [120_000, 1]);
});

test('fallbacks, -Local, failures and infra failures are counted on the machine the job ran on; a job that ran nowhere is in no figure', () => {
  const on = (machine, outcome = 'ok') => [{ n: 1, machine, started: NOW - 9 * MIN, ended: NOW - 8 * MIN, outcome, link: [] }];
  const stats = splitStats([
    entry('a', { placement: { kind: 'fallback', machine: 'main', preferred: 'builder', skipped: [] }, attempts: on('main') }),
    entry('b', { placement: { kind: 'owner', machine: 'main', preferred: 'builder', skipped: [] }, attempts: on('main') }),
    failed('c'),
    entry('d', { state: 'failed', outcome: 'limit', exit: 124, attempts: on('builder', 'limit') }),
    entry('e', { state: 'failed', outcome: 'infra', exit: null, attempts: [] }),
  ]);
  assert.deepEqual(strip(stats.machines.main), { jobs: 2, busyMs: 120_000, infraMs: 0, fallbacks: 1, owner: 1, failures: 0, infra: 0 });
  assert.deepEqual([stats.machines.builder.failures, stats.machines.builder.infra], [2, 0], 'failed and limit; the infra failure ran nowhere');
  const c = stats.classes['win-run'];
  assert.deepEqual([c.total, c.ranThere, c.elsewhere, c.nowhere], [4, 2, { main: 2 }, 1]);
});

test('a live entry whose dispatcher is gone stays in the window, and is counted apart', () => {
  const stats = splitStats([running('g', { dispatcherGone: true, ownerAlive: false }), running('r')]);
  assert.deepEqual([stats.window.live, stats.gone, stats.machines.builder.jobs], [2, 1, 2]);
});

test('the window is the newest 100 finished entries and the live ones', () => {
  const old = raw.filter((e) => e.state === 'done').slice(0, 25).map((e, i) => served(e, { id: `old-${i}`, key: `main/job-journal/old-${i}`, times: { ...e.times, ended: e.times.ended - 86_400_000 }, updated: e.updated - 86_400_000 }));
  for (const entries of [fixtureState().journal.entries, [...fixtureState().journal.entries, ...old]]) {
    const w = windowOf(entries);
    assert.equal(w.finished.length, 100);
    assert.equal(w.live.length, 3);
  }
});

test('the words of a placement, a wait and an outcome', () => {
  const nameOf = (k) => ({ builder: 'Laptop', mini: 'Mac' })[k] ?? k;
  assert.equal(placementWords(entry('a')), 'fastest free');
  assert.equal(placementWords(entry('a', { placement: { kind: 'fallback', machine: 'main', preferred: 'builder', reason: 'builder unreachable since 14:02:11', skipped: [] } })), 'fallback: builder unreachable since 14:02:11');
  assert.equal(placementWords(entry('a', { placement: { kind: 'direct', machine: 'mini', skipped: [] } })), 'direct run, no placement');
  assert.equal(waitWords(waiting('w'), nameOf, NOW), '2 of 3 · Laptop busy flag · Mac slot taken');
  const down = waiting('w', { wait: { since: NOW - 12 * MIN, position: 1, of: 1, machines: [{ machine: 'mini', why: 'unreachable', downSince: NOW - 12 * MIN }] } });
  assert.equal(waitWords(down, nameOf, NOW), `1 of 1 · Mac unreachable since ${clockShort(NOW - 12 * MIN)}, 12m`);
  assert.deepEqual([outcomeWords(running('r')), outcomeWords(waiting('w')), outcomeWords(entry('d')), outcomeWords(failed('f')), outcomeWords(entry('x', { outcome: 'limit' })), outcomeWords(entry('x', { outcome: 'infra' })), outcomeWords(entry('x', { outcome: 'stopped' }))], ['Running', 'Waiting', 'Done', 'Failed · exit 101', 'Time limit reached', 'Infra failure', 'Stopped']);
});

test('the timeline: requested, the wait, the attempts with their result, the end; text and durations only', () => {
  const nameOf = (k) => ({ builder: 'Laptop', mini: 'Mac' })[k] ?? k;
  const e = entry('t', {
    times: { requested: NOW - 20 * MIN, started: NOW - 20 * MIN + 40_000, ended: NOW - 17 * MIN },
    attempts: [{ n: 1, machine: 'mini', started: NOW - 20 * MIN + 40_000, ended: NOW - 20 * MIN + 52_000, outcome: 'infra', exit: 3, reason: 'push failed', link: [] }, { n: 2, machine: 'builder', started: NOW - 20 * MIN + 60_000, ended: NOW - 20 * MIN + 162_000, outcome: 'ok', exit: 0, link: [] }],
  });
  const steps = timelineOf(e, nameOf, NOW);
  assert.deepEqual(steps.map((s) => s.text), ['Requested', 'Waited 40s', 'Attempt 1 on Mac · dropped after 12s · infra: push failed', 'Attempt 2 on Laptop · 1m 42s · exit 0', 'Done · 3m 00s from request to end']);
  assert.equal(steps[2].tone, 'orange', 'an infra drop is amber text');
  const live = timelineOf(waiting('w'), nameOf, NOW).map((s) => s.text);
  assert.deepEqual(live, ['Requested', 'Waiting 3m 00s · 2 of 3 · Laptop busy flag · Mac slot taken']);
  assert.match(timelineOf(running('r'), nameOf, NOW).at(-1).text, /^Attempt 1 on Laptop · running 2m 00s$/);
});

test('a long wait is a thing to look at: ten minutes, whatever the reason (an unreachable machine, a busy one)', () => {
  const nameOf = (k) => ({ mini: 'Mac' })[k] ?? k;
  const down = (since, ago) => waiting('w', { wait: { since: NOW - ago, position: 1, of: 1, machines: [{ machine: 'mini', why: 'unreachable', downSince: since }] }, times: { requested: NOW - ago } });
  assert.equal(longWait(down(NOW - 20 * MIN, 5 * MIN), nameOf, NOW), null, 'five minutes is not long');
  const long = longWait(down(NOW - 20 * MIN, 12 * MIN), nameOf, NOW);
  assert.equal(Math.round(long.waitedSec / 60), 12);
  assert.equal(long.text, `Mac unreachable since ${clockShort(NOW - 20 * MIN)}`);
  const busy = longWait(waiting('busy', { times: { requested: NOW - 30 * MIN }, wait: { since: NOW - 30 * MIN, position: 1, of: 1, machines: [{ machine: 'builder', why: 'busy flag' }] } }), nameOf, NOW);
  assert.equal(busy.text, 'builder busy flag', 'a busy machine is a reason too: the journal’s words');
  assert.deepEqual(busy.kinds, ['full']);
});

test('one row per job: a process row linked to an entry and the dispatcher folded into it leave Running and Projects, the counters count the job once', () => {
  const e = running('e1', { links: [{ machine: 'builder', jobId: 'p1' }], folded: [{ machine: 'main', jobId: 'd1' }], class: 'win-run' });
  const machines = MACHINES.map((m) => ({
    ...m,
    jobs: m.id === 'builder' ? [{ id: 'p1', kind: 'test', label: 'cargo test', state: 'running', elapsedSec: 100, progress: { done: 30, total: 60, label: '30 of 60' }, journalId: 'main/job-journal/e1', projectId: 'app', worktree: 'docs' }, { id: 'stray', kind: 'test', label: 'cargo test by hand', state: 'running', elapsedSec: 5 }] : m.id === 'main' ? [{ id: 'd1', kind: 'build', label: 'job.ps1', state: 'running', elapsedSec: 130, foldedInto: 'main/job-journal/e1' }] : [],
  }));
  const state = stateOf([e], machines);
  const list = buildList(state, NOW);
  assert.deepEqual(sels(list.jobs.running), ['run:main/job-journal/e1', 'job:builder/stray'], 'the merged job first, then the process nobody scheduled');
  assert.equal(list.counts.running, 2, 'the job once: the entry and the stray process, not the linked process or the dispatcher');
  assert.equal(visibleJobs(state, machines[1]).length, 1);
  assert.equal(visibleJobs(state, machines[0]).length, 0);
  const groups = groupJobs(state);
  assert.deepEqual(groups.map((g) => g.rows.map((r) => r.key)), [['run:main/job-journal/e1'], ['builder/stray']], 'the entry (a label group) and the stray process (Unassigned), nothing else');
});

test('no job journal: the lists are the process rows as before', () => {
  const state = normalizeState({ generatedAt: NOW, config: { version: 2 }, projects: [], machines: MACHINES.map((m) => ({ ...m, jobs: m.id === 'builder' ? [{ id: 'p', kind: 'build', label: 'cargo build', state: 'running', elapsedSec: 4 }] : [] })) });
  assert.deepEqual(sels(buildList(state, NOW).jobs.running), ['job:builder/p']);
  assert.deepEqual(runsOf(state), []);
});

test('a gate whose job failed is not a second failure; one with no failing job in the window is', () => {
  const gate = entry('g1', { kind: 'group', class: 'gate', label: 'gate on builder', state: 'failed', outcome: 'failed', exit: 1, attempts: [], ranOn: null, times: { requested: NOW - 20 * MIN, started: NOW - 20 * MIN, ended: NOW - 5 * MIN }, placement: { kind: 'pinned', machine: 'builder', skipped: [] } });
  const child = failed('c1', { parent: 'g1', times: { requested: NOW - 19 * MIN, started: NOW - 18 * MIN, ended: NOW - 6 * MIN } });
  assert.deepEqual(runFailures(stateOf([gate, child]), NOW, 3600).map((r) => r.e.id), ['c1']);
  assert.deepEqual(runFailures(stateOf([gate]), NOW, 3600).map((r) => r.e.id), ['g1']);
  assert.deepEqual(runFailures(stateOf([gate, child]), NOW, 60), [], 'only the last hour, or what is asked');
});

test('"dispatcher gone", a long wait on an unreachable machine and a source that cannot be read are alerts, in words', () => {
  const gone = running('gone1', { ownerAlive: false, originAlive: false, dispatcherGone: true, updated: NOW - 5 * MIN });
  const stuck = waiting('stuck1', { label: 'gate waiting', wait: { since: NOW - 12 * MIN, position: 1, of: 1, machines: [{ machine: 'mini', why: 'unreachable', downSince: NOW - 20 * MIN }] }, times: { requested: NOW - 12 * MIN } });
  const state = stateOf([gone, stuck]);
  state.journal.sources.push({ machine: 'builder', name: 'job-journal', ok: false, error: 'folder missing', entries: 0, live: 0, skipped: {} });
  // the page has seen the flag and the unreadable source for a while (`watch`): both wait before they are an alert
  const byKey = Object.fromEntries(deriveAlerts(state, NOW, {}, { 'gone:main/4242': NOW - 3 * MIN, 'journal:builder': NOW - 3 * MIN }).map((a) => [a.key, a]));
  assert.equal(byKey['gone:main/4242'].title, 'cargo test · gone1 lost its dispatcher', 'the title is the readable one, not the command line');
  assert.equal(byKey['gone:main/4242'].sev, 'warning');
  assert.equal(byKey['wait:mini:unreachable'].sub, `Mini unreachable since ${clockShort(NOW - 20 * MIN)} · longest 12m`);
  assert.equal(byKey['journal:builder'].sub, 'Builder: folder missing');
  assert.equal(byKey['journal:builder'].sev, 'critical');
  // the job itself may be fine: a warning, never an error
  assert.notEqual(byKey['gone:main/4242'].sev, 'error');
});

test('a waiting entry whose dispatcher process is gone is an alert about its dispatcher and nothing else: no wait alert, no idle alert', () => {
  const gone = waiting('g1', { ownerAlive: false, dispatcherGone: true, updated: NOW - 5 * MIN, times: { requested: NOW - 180 * MIN }, wait: { since: NOW - 180 * MIN, position: 1, of: 1, machines: [{ machine: 'builder', why: 'busy flag' }] } });
  const alive = waiting('w1', { ownerAlive: true, times: { requested: NOW - 180 * MIN }, wait: { since: NOW - 180 * MIN, position: 1, of: 1, machines: [{ machine: 'builder', why: 'busy flag' }] } });
  const keys = (entries) => deriveAlerts(stateOf(entries), NOW, {}, { 'gone:main/4242': NOW - 3 * MIN }).map((a) => a.key).sort();
  assert.deepEqual(keys([gone]), ['gone:main/4242']);
  assert.deepEqual(keys([gone, alive]), ['gone:main/4242', 'idle:builder', 'idle:main', 'wait:builder:full'], 'the one that still waits keeps its alerts: the machine it names, and the dispatching machine, past its hour');
  const wait = deriveAlerts(stateOf([gone, alive]), NOW).find((a) => a.kind === 'long-wait');
  assert.deepEqual(wait.items, ['run:main/job-journal/w1'], 'the gone one is not in it');
  assert.equal(wait.sev, 'error', 'three hours is past the desktop limit');
  assert.match(wait.sub, /Builder busy flag · longest 3h 00m$/);
});

test('a job on a machine that does not answer is not counted as running', () => {
  const down = MACHINES.map((m) => (m.id === 'builder' ? { ...m, status: 'offline' } : m));
  const state = stateOf([running('r1'), waiting('w1')], down);
  const list = buildList(state, NOW);
  assert.equal(list.counts.running, 0, 'it is not known to be running');
  assert.equal(list.counts.waiting, 1);
});

test('a running job whose dispatcher machine does not answer is not counted, and not a thing to look at', () => {
  const down = MACHINES.map((m) => (m.id === 'main' ? { ...m, status: 'offline', updatedAt: NOW - 5 * MIN } : m));
  const gone = running('gone1', { ownerAlive: false, dispatcherGone: true, updated: NOW - 5 * MIN });
  const stuck = waiting('stuck1', { wait: { since: NOW - 12 * MIN, position: 1, of: 1, machines: [{ machine: 'mini', why: 'unreachable', downSince: NOW - 20 * MIN }] }, times: { requested: NOW - 12 * MIN } });
  const state = stateOf([running('r1'), gone, stuck], down);
  assert.equal(runsOf(state).find((r) => r.e.id === 'r1').originLive, false);
  const list = buildList(state, NOW);
  assert.equal(list.counts.running, 0, 'nothing says it runs');
  assert.equal(list.counts.waiting, 0, 'nor that it waits');
  assert.deepEqual(deriveAlerts(state, NOW).map((a) => a.key), ['machine:main'], 'the machine is the thing to look at: no alert for a wait or a gone dispatcher read from its old file');
  const group = groupJobs(state).find((g) => g.rows.some((r) => r.key === 'run:main/job-journal/r1'));
  assert.deepEqual([group.counts.running, group.counts.stale], [0, 3]);
  // a dispatcher that answers again: back to normal, the other jobs too
  const back = stateOf([running('r1'), gone, stuck]);
  assert.equal(runsOf(back).find((r) => r.e.id === 'r1').originLive, true);
  assert.equal(buildList(back, NOW).counts.running, 1, 'the one whose dispatcher is gone is not running');
  const alerts = deriveAlerts(back, NOW, {}, { 'gone:main/4242': NOW - 3 * MIN });
  assert.deepEqual(alerts.map((a) => a.kind).sort(), ['dispatcher-gone', 'idle-capacity', 'long-wait'], 'the gone dispatcher, the long wait, and the machine with room that the wait names');
  assert.ok(alerts.some((a) => a.key === 'idle:mini'));
});

test('a finished entry does not depend on its dispatcher machine', () => {
  const down = MACHINES.map((m) => (m.id === 'main' ? { ...m, status: 'offline' } : m));
  const state = stateOf([entry('ok1')], down);
  assert.equal(runsOf(state)[0].originLive, true);
});

test('a process row that is folded or linked stays one row when its machine does not answer (the engine keeps the links): one row in Projects', () => {
  const e = running('e1', { links: [{ machine: 'builder', jobId: 'p1' }], folded: [{ machine: 'main', jobId: 'd1' }], ranOnStatus: 'offline' });
  const machines = MACHINES.map((m) => (m.id === 'main' || m.id === 'builder' ? { ...m, status: 'offline', updatedAt: NOW - 3 * MIN } : m)).map((m) => ({
    ...m,
    jobs: m.id === 'builder' ? [{ id: 'p1', kind: 'test', label: 'cargo test', state: 'running', elapsedSec: 100, journalId: 'main/job-journal/e1' }] : m.id === 'main' ? [{ id: 'd1', kind: 'build', label: 'job.ps1', state: 'running', elapsedSec: 130, foldedInto: 'main/job-journal/e1' }] : [],
  }));
  const state = stateOf([e], machines);
  assert.deepEqual(groupJobs(state).map((g) => g.rows.map((r) => r.key)), [['run:main/job-journal/e1']], 'one row, not the entry and the process rows beside it');
  assert.deepEqual(machines.flatMap((m) => visibleJobs(state, m)), []);
});

test('a hand-run process that ended where and when an attempt did is a row of its own: nothing guesses it is the entry\'s', () => {
  const ok = entry('ok2', { attempts: [{ n: 1, machine: 'builder', started: NOW - 11 * MIN, ended: NOW - 9 * MIN, outcome: 'ok', exit: 0, link: [] }] });
  const machines = MACHINES.map((m) => ({ ...m, jobs: m.id === 'builder' ? [{ id: 'hand', kind: 'test', label: 'cargo test by hand', state: 'done', finishedAgoSec: 9 * 60 }] : [] }));
  const state = stateOf([ok], machines);
  assert.deepEqual(groupJobs(state).flatMap((g) => g.rows.map((r) => r.key)).sort(), ['builder/hand', 'run:main/job-journal/ok2']);
});

test('a live entry between two attempts is on no machine: it waits', () => {
  const between = waiting('b1', { attempts: [{ n: 1, machine: 'mini', started: NOW - 3 * MIN, ended: NOW - 2 * MIN, outcome: 'infra', exit: 3, link: [] }], times: { requested: NOW - 4 * MIN, started: NOW - 3 * MIN } });
  assert.equal(machineOf(between), null);
  assert.equal(machineOf(running('r1', { attempts: [{ n: 1, machine: 'mini', started: NOW - 5 * MIN, ended: NOW - 4 * MIN, outcome: 'infra', link: [] }, { n: 2, machine: 'builder', started: NOW - 2 * MIN, outcome: 'running', link: [] }] })), 'builder', 'the running attempt');
  assert.equal(machineOf(failed('f1', { attempts: [{ n: 1, machine: 'mini', started: NOW - 5 * MIN, ended: NOW - 4 * MIN, outcome: 'infra', link: [] }, { n: 2, machine: 'builder', started: NOW - 3 * MIN, ended: NOW - 2 * MIN, outcome: 'failed', link: [] }] })), 'builder', 'a finished entry: the last attempt');
  const state = stateOf([between]);
  assert.deepEqual(sels(buildList(state, NOW).jobs.waiting), ['run:main/job-journal/b1']);
  const { window, machines } = splitStats([between]);
  assert.deepEqual([window.waiting, machines.mini.jobs, machines.mini.busyMs], [1, 0, 60_000], 'no job of the machine that dropped it, whose time it still cost');
});

test('an attempt that hit its limit or was stopped says so; an entry with an unknown outcome is named by its state', () => {
  const attempt = (outcome, over = {}) => ({ n: 1, machine: 'builder', started: NOW - 9 * MIN, ended: NOW - 7 * MIN, outcome, link: [], ...over });
  const step = (a) => timelineOf(entry('t', { state: 'failed', outcome: a.outcome, attempts: [a] }), (id) => id, NOW).find((s) => s.text.startsWith('Attempt'));
  assert.deepEqual([step(attempt('limit')).text, step(attempt('limit')).tone], ['Attempt 1 on builder · 2m 00s · time limit reached', 'red']);
  assert.equal(step(attempt('stopped', { reason: 'stopped by the user' })).text, 'Attempt 1 on builder · stopped after 2m 00s · stopped by the user');
  assert.deepEqual(['done', 'stopped', 'failed'].map((state) => outcomeWords(entry('u', { state, outcome: 'other' }))), ['Done', 'Stopped', 'Failed']);
});
