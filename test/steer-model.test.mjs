// The steering figures (public/steer-model.js): wait, idle capacity, lost time, repeats, the desktop decision. Invented names.

import test from 'node:test';
import assert from 'node:assert/strict';
import { estimateWords, longWait, placementWords, reasonKind, waitReasons } from '../public/journal-model.js';
import { dailyOf, dayLine, dayOf, desktopUse, failedStepOf, figureOf, gateRepeats, idleCapacity, idleSignals, idleWords, lostTime, producerGaps, waitFigures, waitLine } from '../public/steer-model.js';

const NOW = 1_800_000_000_000;
const MIN = 60_000;
const nameOf = (k) => ({ laptop: 'Laptop', mac: 'Mac', desk: 'Desktop' })[k] ?? k;
let seq = 0;

// An entry as the page holds it (src/journal.mjs serves it): times in ms, every list a list.
function entry(over = {}) {
  const id = over.id ?? `e${++seq}`;
  return {
    key: `desk/job-journal/${id}`, id, parent: null, kind: 'test', label: `cargo test ${id}`, class: 'win-run', project: 'app', worktree: 'app-wt-a', originMachine: 'desk',
    state: 'done', outcome: 'ok', exit: 0, wait: null, placement: { kind: 'fastest', machine: 'laptop', preferred: 'laptop', skipped: [] },
    times: { requested: NOW - 30 * MIN, started: NOW - 30 * MIN + 5000, ended: NOW - 20 * MIN }, attempts: [{ n: 1, machine: 'laptop', started: NOW - 30 * MIN + 5000, ended: NOW - 20 * MIN, outcome: 'ok', link: [] }],
    links: [], related: [], folded: [], updated: NOW - 20 * MIN, ...over,
  };
}
const running = (over = {}) => entry({ state: 'running', outcome: null, exit: null, times: { requested: NOW - 90 * MIN, started: NOW - 90 * MIN, ended: undefined }, attempts: [{ n: 1, machine: 'laptop', started: NOW - 90 * MIN, outcome: 'running', link: [] }], ...over });
const waiting = (over = {}) => entry({ state: 'waiting', outcome: null, exit: null, class: 'win-build', times: { requested: NOW - 40 * MIN, started: undefined, ended: undefined }, attempts: [], wait: { since: NOW - 40 * MIN, position: 1, of: 6, machines: [{ machine: 'laptop', why: 'held for a gate' }] }, placement: null, ...over });
const machine = (id, over = {}) => ({ id, name: nameOf(id), status: 'online', paused: false, health: { cpu: { cores: 32 } }, jobs: [], ...over });

// --- the wait

test('a median of 3 s beside hours lost: the total, the p90 and the long waits say it', () => {
  const waits = [...Array(17).fill(3000), 2_000_000, 2_000_000, 2_000_000];
  const f = figureOf(waits);
  assert.equal(f.medianMs, 3000, 'the median hides the tail');
  assert.equal(f.totalMs, 6_051_000);
  assert.equal(f.p90Ms, 2_000_000);
  assert.equal(f.slow, 3);
  assert.equal(waitLine(f), '1h 40m in all · p90 33m · 3 over 5m');
  assert.deepEqual(figureOf([]), { n: 0, totalMs: 0, medianMs: null, p90Ms: null, maxMs: null, slow: 0, pending: 0 });
  assert.equal(waitLine(figureOf([])), '');
});

test('waitFigures: per class and per machine, a job that still waits counts as its wait so far', () => {
  const entries = [
    entry({ class: 'win-run', times: { requested: NOW - 60 * MIN, started: NOW - 60 * MIN + 3000, ended: NOW - 50 * MIN } }),
    entry({ class: 'win-run', times: { requested: NOW - 60 * MIN, started: NOW - 60 * MIN + 400 * 1000, ended: NOW - 50 * MIN }, attempts: [{ n: 1, machine: 'mac', started: NOW - 60 * MIN + 400_000, ended: NOW - 50 * MIN, outcome: 'ok', link: [] }] }),
    waiting({ times: { requested: NOW - 40 * MIN } }),
  ];
  const f = waitFigures(entries, NOW);
  assert.equal(f.all.n, 3);
  assert.equal(f.all.pending, 1);
  assert.equal(f.all.slow, 2, 'the 400 s one and the 40 min one');
  assert.equal(f.classes['win-run'].n, 2);
  assert.equal(f.classes['win-run'].totalMs, 403_000);
  assert.equal(f.classes['win-build'].totalMs, 40 * MIN, 'the waiting job: now minus requested');
  assert.equal(f.machines.laptop.n, 1);
  assert.equal(f.machines.mac.slow, 1);
  assert.equal(f.machines['undefined'], undefined, 'a job on no machine is in no machine’s figure');
});

// --- idle capacity

function idleWorld(over = {}) {
  const earlier = entry({ class: 'win-build', times: { requested: NOW - 3 * 60 * MIN, started: NOW - 3 * 60 * MIN + 2000, ended: NOW - 100 * MIN }, attempts: [{ n: 1, machine: 'laptop', started: NOW - 3 * 60 * MIN + 2000, ended: NOW - 100 * MIN, outcome: 'ok', link: [] }] });
  const long = running({ class: 'win-run', attempts: [{ n: 1, machine: 'laptop', started: NOW - 90 * MIN, outcome: 'running', threads: 1, link: [] }] });
  const queue = Array.from({ length: 6 }, (_, i) => waiting({ id: `w${i}` }));
  return [earlier, long, ...queue, ...(over.extra ?? [])];
}

test('idle capacity: "Laptop 31 of 32 threads idle for 39m, held for a gate, 6 waiting"', () => {
  const [laptop] = idleCapacity(idleWorld(), [machine('laptop')], NOW);
  assert.equal(laptop.idle, true);
  assert.equal(laptop.freeThreads, 31);
  assert.equal(laptop.waitingNow, 6);
  assert.deepEqual(laptop.reasons, [{ why: 'held for a gate', kind: 'held', n: 6 }]);
  assert.equal(laptop.idleWaitingMs, 40 * MIN - 30_000, 'the first 30 s of a wait are the dispatch');
  assert.equal(idleWords(laptop, nameOf), 'Laptop 31 of 32 threads idle for 39m, held for a gate, 6 waiting (win-build 6)');
  assert.deepEqual(idleSignals([laptop]).map((c) => c.id), ['laptop']);
  assert.ok(laptop.lostMs >= 39 * MIN, 'the window lost the time too');
});

test('idle capacity: a busy machine, a machine that is down and a machine with nobody waiting are no signal', () => {
  const busy = idleWorld({ extra: [running({ class: 'win-run', placement: { kind: 'fastest', machine: 'laptop', need: { threads: 16, exclusive: true }, skipped: [] } })] });
  assert.equal(idleCapacity(busy, [machine('laptop')], NOW)[0].idle, false, 'an exclusive job holds the whole machine');
  assert.deepEqual(idleCapacity(idleWorld(), [machine('laptop', { status: 'offline' })], NOW), [], 'a machine that does not answer is not idle, it is down (another alert)');
  const quiet = idleWorld().filter((e) => e.state !== 'waiting');
  assert.deepEqual(idleSignals(idleCapacity(quiet, [machine('laptop')], NOW)), []);
});

test('idle capacity: the Mac is free while win-build waits, though the wait does not name it (it ran that class)', () => {
  const onMac = entry({ class: 'win-build', times: { requested: NOW - 200 * MIN, started: NOW - 200 * MIN + 1000, ended: NOW - 190 * MIN }, attempts: [{ n: 1, machine: 'mac', started: NOW - 200 * MIN + 1000, ended: NOW - 190 * MIN, outcome: 'ok', link: [] }] });
  const [mac] = idleCapacity([onMac, waiting({ id: 'w1' })], [machine('mac', { health: {} })], NOW);
  assert.equal(mac.idle, true);
  assert.equal(mac.freeThreads, null, 'no thread count: the words say what is known');
  assert.deepEqual(mac.reasons, []);
  assert.equal(idleWords(mac, nameOf), 'Mac idle, no job running for 39m, 1 waiting (win-build 1)');
});

// --- the wait alert

test('a wait over ten minutes alerts for any reason, and says which: held, full, exclusive, none given', () => {
  const held = waiting({ times: { requested: NOW - 31 * MIN }, wait: { since: NOW - 31 * MIN, position: 1, of: 1, machines: [{ machine: 'laptop', why: 'held for a gate' }, { machine: 'mac', why: 'slot taken' }] } });
  const alert = longWait(held, nameOf, NOW);
  assert.equal(Math.round(alert.waitedSec / 60), 31);
  assert.equal(alert.text, 'Laptop held for a gate · Mac slot taken');
  assert.deepEqual(alert.kinds, ['held', 'full']);
  assert.equal(alert.overDesktopLimit, false);
  assert.equal(longWait(waiting({ times: { requested: NOW - 9 * MIN }, wait: { since: NOW - 9 * MIN, machines: [] } }), nameOf, NOW), null, 'nine minutes is not long');
  const none = longWait(waiting({ times: { requested: NOW - 12 * MIN }, wait: null }), nameOf, NOW);
  assert.equal(none.text, 'no reason in the journal');
  assert.equal(longWait(waiting({ times: { requested: NOW - 61 * MIN }, wait: { since: NOW - 61 * MIN, machines: [{ machine: 'laptop', why: 'exclusive job running' }] } }), nameOf, NOW).overDesktopLimit, true, 'past an hour the desktop should take it');
  assert.equal(longWait(running(), nameOf, NOW), null, 'a running job does not wait');
  assert.deepEqual(['unreachable', 'exclusive job', 'held for a gate', 'cpu 85 %', 'busy flag', 'whatever'].map(reasonKind), ['unreachable', 'exclusive', 'held', 'full', 'full', 'other']);
  assert.deepEqual(waitReasons(waiting({ wait: { machines: [{ machine: 'mac', why: 'x', downSince: NOW - 20 * MIN }] } }), nameOf).kinds, ['unreachable']);
});

// --- time lost

test('lost time: a failed gate with its step, hangs and limits, stops; a gate’s jobs are not counted twice', () => {
  const gate = entry({ id: 'g1', kind: 'group', class: 'gate', outcome: 'failed', state: 'failed', exit: 1, times: { requested: NOW - 80 * MIN, started: NOW - 80 * MIN, ended: NOW - 50 * MIN }, attempts: [] });
  const kid = entry({ id: 'k1', parent: 'g1', key: 'desk/job-journal/k1', label: 'cargo clippy --workspace', outcome: 'failed', state: 'failed', exit: 101, attempts: [{ n: 1, machine: 'laptop', started: NOW - 75 * MIN, ended: NOW - 55 * MIN, outcome: 'failed', link: [] }] });
  const kidLimit = entry({ id: 'k2', parent: 'g1', outcome: 'limit', state: 'failed', attempts: [{ n: 1, machine: 'laptop', started: NOW - 70 * MIN, ended: NOW - 60 * MIN, outcome: 'limit', link: [] }] });
  const hung = entry({ id: 'h1', outcome: 'limit', state: 'failed', attempts: [{ n: 1, machine: 'mac', started: NOW - 40 * MIN, ended: NOW - 25 * MIN, outcome: 'limit', reason: 'hung: no output for 10 min', link: [] }] });
  const stopped = entry({ id: 's1', outcome: 'stopped', state: 'stopped', attempts: [{ n: 1, machine: 'mac', started: NOW - 20 * MIN, ended: NOW - 17 * MIN, outcome: 'stopped', reason: 'stopped by the user', link: [] }] });
  const wanted = entry({ id: 'x1', expect: 'fail', outcome: 'failed', state: 'failed', exit: 1 });
  const l = lostTime([gate, kid, kidLimit, hung, stopped, wanted]);
  assert.equal(l.gates.n, 1);
  assert.equal(l.gates.ms, 30 * MIN);
  assert.deepEqual(l.gates.items[0].step, { step: 'cargo clippy --workspace', from: 'job' }, 'no log line in the journal: the failing job stands for the step');
  assert.equal(l.hangs.n, 1, 'the limit job of the failed gate is inside the gate’s time');
  assert.equal(l.hangs.ms, 15 * MIN);
  assert.equal(l.hangs.items[0].why, 'hung: no output for 10 min');
  assert.equal(l.stops.n, 1);
  assert.equal(l.stops.ms, 3 * MIN);
  assert.equal(l.totalMs, 48 * MIN);
});

test('the step a gate failed at: a "FAILED: <step>" line of an attempt reason says it, in the gate or in its job', () => {
  const gate = entry({ kind: 'group', outcome: 'failed', attempts: [] });
  const kid = entry({ parent: gate.id, outcome: 'failed', attempts: [{ n: 1, machine: 'laptop', outcome: 'failed', reason: 'FAILED: clippy; tests', link: [] }] });
  assert.deepEqual(failedStepOf(gate, [kid]), { step: 'clippy; tests', from: 'reason' });
  assert.deepEqual(failedStepOf(entry({ attempts: [{ n: 1, outcome: 'failed', reason: 'failed at step "locate tests"', link: [] }] })), { step: 'locate tests', from: 'reason' });
  assert.equal(failedStepOf(gate, []), null);
  const gaps = producerGaps([entry({ id: 'g', kind: 'group', outcome: 'failed', state: 'failed', exit: 1, attempts: [] })]).map((g) => g.id);
  assert.deepEqual(gaps, ['failed-step', 'step-times', 'wave'], 'a failed gate with no step name asks the producer for one; the step times and the wave are always missing');
  assert.deepEqual(producerGaps([gate, kid].map((e) => ({ ...e, state: 'failed' }))).map((g) => g.id), ['step-times', 'wave'], 'a step in a reason: nothing to ask for');
});

// --- repeats

test('gates per worktree and day: more than three is flagged; a day the history covers is counted from it', () => {
  const gates = [...Array(4).fill(0).map(() => entry({ kind: 'group', class: 'gate', worktree: 'app-wt-docs', attempts: [] })), entry({ kind: 'group', worktree: 'app-wt-other', attempts: [] }), entry({ class: 'gate', worktree: 'app-wt-solo' })];
  const r = gateRepeats(gates, [], { tz: 0 });
  assert.deepEqual(r.rows.map((x) => [x.worktree, x.n, x.flagged]), [['app-wt-docs', 4, true], ['app-wt-other', 1, false], ['app-wt-solo', 1, false]], 'a gate job with no group counts too');
  assert.equal(r.flagged.length, 1);
  const day = dayOf(NOW - 30 * MIN, 0);
  const merged = gateRepeats(gates, [{ day, gates: { 'app-wt-docs': 9, 'app-wt-new': 2 } }, { day: '2000-01-01', gates: { old: 5 } }], { tz: 0 });
  assert.deepEqual(merged.rows.map((x) => [x.day === day ? 'today' : x.day, x.worktree, x.n, x.source]), [['today', 'app-wt-docs', 9, 'history'], ['today', 'app-wt-new', 2, 'history'], ['2000-01-01', 'old', 5, 'history']], 'the history replaces the journal’s count for its days');
  assert.equal(dayOf(Date.UTC(2026, 11, 13, 23, 30), 120), '2026-12-13', 'two hours behind UTC: still the 13th');
  assert.equal(dayOf(Date.UTC(2026, 11, 13, 23, 30), -120), '2026-12-14');
});

// --- the desktop decision

test('the desktop decision: the estimate and the reason, and whether the estimate backs it', () => {
  const on = (over) => entry({ placement: { kind: 'fallback', machine: 'desk', preferred: 'laptop', skipped: [], ...over }, attempts: [{ n: 1, machine: 'desk', started: NOW - 20 * MIN, ended: NOW - 10 * MIN, outcome: 'ok', link: [] }] });
  const backed = on({ reason: 'laptop wait ~75 min > 60: desktop', waitEstimateMin: 75 });
  const short = on({ reason: 'laptop wait ~40 min: desktop', waitEstimateMin: 40 });
  const unknown = on({ reason: 'builder unreachable' });
  const asked = on({ kind: 'owner' });
  const d = desktopUse([backed, short, unknown, asked, entry()]);
  assert.deepEqual([d.n, d.backed, d.short, d.unknown, d.asked], [4, 1, 1, 1, 1]);
  assert.equal(placementWords(backed), 'fallback: laptop wait ~75 min > 60: desktop', 'the reason already says the estimate: not repeated');
  assert.equal(placementWords(on({ reason: 'builder busy', waitEstimateMin: 20 })), 'fallback: builder busy · laptop wait ~20 min');
  assert.equal(estimateWords(entry()), '');
  assert.deepEqual(producerGaps([unknown, asked]).map((g) => g.id), ['step-times', 'wave', 'wait-estimate']);
  assert.equal(producerGaps([backed]).some((g) => g.id === 'wait-estimate'), false);
});

// --- the days of the history

test('the daily view: the first machine with a history, a day in a line', () => {
  const hist = { days: [{ day: '2026-12-13', jobs: 212, busySec: 24000, failed: 9, abandoned: 2, byClass: {}, byMachine: {}, gates: {} }], rows: 212, bad: 0, missing: false };
  assert.equal(dailyOf([machine('laptop'), machine('desk', { history: hist })]).machine, 'desk');
  assert.equal(dailyOf([machine('laptop')]), null);
  assert.equal(dayLine(hist.days[0]), '212 jobs · 6h 40m busy · 9 failed · 2 abandoned');
});
