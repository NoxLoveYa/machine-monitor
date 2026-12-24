// The steering figures (src/model/steer-model.js): wait, idle capacity, lost time, repeats, the desktop decision. Invented names.

import test from 'node:test';
import assert from 'node:assert/strict';
import { desktopWaitWords, estimateWords, longWait, placementWords, reasonKind, setSteering, STEERING_DEFAULTS, waitReasons, waitWords } from '../src/model/journal-model.js';
import { normalizeState } from '../src/model/model.js';
import { countedEntries, dailyOf, dayLine, dayOf, desktopUse, failedStepOf, figureOf, gateRepeats, idleCapacity, idleOf, idleSignals, idleWords, IDLE_ALERT_MS, lostTime, producerGaps, waitFigures, waitLine } from '../src/model/steer-model.js';

const NOW = 1_800_000_000_000;
const MIN = 60_000;
const nameOf = (k) => ({ laptop: 'Laptop', mac: 'Mac', desk: 'Desktop' })[k] ?? k;
let seq = 0;

// An entry as the models hold it (src/journal.mjs joins it): times in ms, every list a list.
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
  const at = (min) => longWait(waiting({ times: { requested: NOW - min * MIN }, wait: { since: NOW - min * MIN, machines: [{ machine: 'laptop', why: 'exclusive job running' }] } }), nameOf, NOW).overDesktopLimit;
  assert.equal(at(60), false, 'at exactly 60:00 the desktop is not yet told to take it');
  assert.equal(at(60 + 1 / 60), true, 'at 60:01 it is');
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

// --- the audit's repros (R1 to R4) and the lows

const stateWith = (entries, machines, extra = {}) => normalizeState({ generatedAt: NOW, config: { version: 2 }, projects: [], machines, journal: { entries, sources: [] }, ...extra });
const online = (id, over = {}) => machine(id, { updatedAt: NOW - 1000, intervalMs: 3000, ...over });

test('R1: the dispatching machine is no machine for a class after one -Local run: it counts only past the wait limit, or when the wait names no other machine', () => {
  const local = entry({ id: 'l1', placement: { kind: 'owner', machine: 'desk', skipped: [] }, times: { requested: NOW - 120 * MIN, started: NOW - 120 * MIN, ended: NOW - 100 * MIN }, attempts: [{ n: 1, machine: 'desk', started: NOW - 120 * MIN, ended: NOW - 100 * MIN, outcome: 'ok', link: [] }] });
  const busy = running({ id: 'r1', placement: { kind: 'fastest', machine: 'laptop', need: { exclusive: true }, skipped: [] }, times: { requested: NOW - 30 * MIN, started: NOW - 30 * MIN }, attempts: [{ n: 1, machine: 'laptop', started: NOW - 30 * MIN, outcome: 'running', link: [] }] });
  const wait = (min, machines = [{ machine: 'laptop', why: 'exclusive job running' }]) => waiting({ id: 'w1', class: 'win-run', times: { requested: NOW - min * MIN }, wait: { since: NOW - min * MIN, machines } });
  const signals = (w, minMs) => idleSignals(idleCapacity([local, busy, w], [machine('desk'), machine('laptop')], NOW), minMs).map((c) => c.id);
  assert.deepEqual(signals(wait(15)), [], 'a quarter of an hour is under the desktop rule: no signal');
  assert.deepEqual(signals(wait(61)), ['desk'], 'past the limit the desktop is the machine with room');
  const [desk] = idleCapacity([local, busy, wait(75)], [machine('desk')], NOW);
  assert.equal(desk.idleWaitingMs, 15 * MIN, 'it counts from the limit, not from the start of the wait');
  const listed = [{ machine: 'desk', why: '' }, { machine: 'laptop', why: 'exclusive job running' }]; // the producer lists every capable machine
  assert.deepEqual(signals(wait(15, listed)), [], 'a wait that lists the desktop among others is still under the desktop rule');
  assert.deepEqual(signals(wait(61, listed)), ['desk'], 'the same wait past the limit flags the desktop');
  assert.deepEqual(signals(wait(15, [{ machine: 'desk', why: 'asked to wait' }])), ['desk'], 'a wait that names only the desktop (-Local, -Machine desktop, a desktop-only class) counts at once');
});

// The shapes a producer writes `wait.machines` in (H2 of the audit): the dispatching machine alone, with the laptop, with the Mac, with both,
// with and without reasons, an empty list and none at all. The same world as R1: the desk (dispatcher) ran one -Local job, the laptop is full.
test('H2: the shapes of wait.machines decide which machine is idle while a job waits, at 15 and at 61 minutes', () => {
  const local = entry({ id: 'l1', placement: { kind: 'owner', machine: 'desk', skipped: [] }, times: { requested: NOW - 120 * MIN, started: NOW - 120 * MIN, ended: NOW - 100 * MIN }, attempts: [{ n: 1, machine: 'desk', started: NOW - 120 * MIN, ended: NOW - 100 * MIN, outcome: 'ok', link: [] }] });
  const busy = running({ id: 'r1', placement: { kind: 'fastest', machine: 'laptop', need: { exclusive: true }, skipped: [] }, times: { requested: NOW - 30 * MIN, started: NOW - 30 * MIN }, attempts: [{ n: 1, machine: 'laptop', started: NOW - 30 * MIN, outcome: 'running', link: [] }] });
  const world = [machine('desk'), machine('laptop'), machine('mac')];
  const signals = (min, wait) => {
    const w = waiting({ id: 'w1', class: 'win-run', times: { requested: NOW - min * MIN }, wait: wait && { since: NOW - min * MIN, ...wait } });
    return idleSignals(idleCapacity([local, busy, w], world, NOW)).map((c) => c.id);
  };
  const on = (...names) => names.map((machine) => ({ machine, why: machine === 'laptop' ? 'exclusive job running' : machine === 'mac' ? 'busy flag' : '' }));
  const bare = (...names) => names.map((machine) => ({ machine }));
  assert.deepEqual([signals(15, { machines: on('desk', 'laptop') }), signals(61, { machines: on('desk', 'laptop') })], [[], ['desk']], 'the desktop and the laptop: the desktop only past the limit');
  assert.deepEqual([signals(15, { machines: on('desk', 'laptop', 'mac') }), signals(61, { machines: on('desk', 'laptop', 'mac') })], [['mac'], ['mac', 'desk']], 'with the Mac named, the Mac is the machine with room from the tenth minute, the desktop joins past the limit');
  assert.deepEqual([signals(15, { machines: on('laptop', 'mac') }), signals(61, { machines: on('laptop', 'mac') })], [['mac'], ['mac', 'desk']], 'the Mac and the laptop: the desktop joins past the limit, since the wait names others');
  assert.deepEqual(signals(15, { machines: bare('desk', 'laptop', 'mac') }), ['mac'], 'no reasons given: the same machines count');
  assert.deepEqual([signals(15, { machines: [] }), signals(61, { machines: [] })], [[], ['desk']], 'an empty list names nobody: only the desktop past the limit');
  assert.deepEqual([signals(15, {}), signals(61, {})], [[], ['desk']], 'no machines key at all: the same as an empty list');
  assert.deepEqual([signals(15, null), signals(61, null)], [[], ['desk']], 'no wait object: the same, and the wait time comes from times.requested');
  assert.deepEqual([signals(15, { machines: on('desk') }), signals(61, { machines: on('desk') })], [['desk'], ['desk']], 'the desktop alone: it counts at once (-Local, a desktop-only class)');
  assert.deepEqual(signals(15, { machines: bare('desk') }), ['desk']);
});

test('H2: the reasons of a wait read as words, and the desktop limit is past 60:00, not at it', () => {
  const w = (machines) => waiting({ id: 'w1', wait: { since: NOW - 15 * MIN, position: 2, of: 3, ...(machines === undefined ? {} : { machines }) }, times: { requested: NOW - 15 * MIN } });
  assert.equal(waitWords(w([{ machine: 'laptop', why: 'busy flag' }, { machine: 'mac', why: 'held for a gate' }]), nameOf, NOW), '2 of 3 · Laptop busy flag · Mac held for a gate');
  assert.equal(waitWords(w([{ machine: 'desk' }]), nameOf, NOW), '2 of 3 · Desktop', 'no reason: the machine alone');
  assert.equal(waitWords(w([]), nameOf, NOW), '2 of 3');
  assert.equal(waitWords(w(undefined), nameOf, NOW), '2 of 3');
  assert.equal(longWait(w([]), nameOf, NOW).text, 'no reason in the journal');
  assert.equal(longWait(w(undefined), nameOf, NOW).text, 'no reason in the journal');
  assert.deepEqual(longWait(w([{ machine: 'laptop', why: 'busy flag' }, { machine: 'mac', why: 'held for a gate' }]), nameOf, NOW).kinds, ['full', 'held']);
  const at = (ms) => waiting({ id: 'w2', times: { requested: NOW - ms }, wait: { since: NOW - ms, machines: [{ machine: 'laptop', why: 'busy flag' }] } });
  assert.equal(longWait(at(10 * MIN - 1), nameOf, NOW), null, 'a second under ten minutes is no long wait');
  assert.equal(longWait(at(10 * MIN), nameOf, NOW).overDesktopLimit, false);
  assert.equal(longWait(at(60 * MIN - 1), nameOf, NOW).overDesktopLimit, false);
  assert.equal(longWait(at(60 * MIN), nameOf, NOW).overDesktopLimit, false, 'exactly 60:00 is not past the limit');
  assert.equal(longWait(at(60 * MIN), nameOf, NOW).waitedSec, 3600);
  assert.equal(longWait(at(60 * MIN + 1), nameOf, NOW).overDesktopLimit, true);
  // the idle rule agrees: the desktop is a candidate only after 60:00
  const local = entry({ id: 'l1', placement: { kind: 'owner', machine: 'desk', skipped: [] }, times: { requested: NOW - 120 * MIN, started: NOW - 120 * MIN, ended: NOW - 100 * MIN }, attempts: [{ n: 1, machine: 'desk', started: NOW - 120 * MIN, ended: NOW - 100 * MIN, outcome: 'ok', link: [] }] });
  const busy = running({ id: 'r1', placement: { kind: 'fastest', machine: 'laptop', need: { exclusive: true }, skipped: [] }, times: { requested: NOW - 30 * MIN, started: NOW - 30 * MIN }, attempts: [{ n: 1, machine: 'laptop', started: NOW - 30 * MIN, outcome: 'running', link: [] }] });
  const idleOnDesk = (ms) => idleCapacity([local, busy, at(ms)], [machine('desk')], NOW)[0].idleWaitingMs;
  assert.equal(idleOnDesk(60 * MIN), 0, 'at exactly 60:00 the desktop has waited for nothing yet');
  assert.equal(idleOnDesk(60 * MIN + 1000), 1000);
});

test('R2: a waiting entry whose dispatcher is gone is no wait: no alert, no idle signal, no pending wait, no load; its running attempts stay', () => {
  const gone = waiting({ id: 'g1', ownerAlive: false, dispatcherGone: true, times: { requested: NOW - 180 * MIN }, wait: { since: NOW - 180 * MIN, machines: [{ machine: 'laptop', why: 'busy flag' }] } });
  assert.equal(longWait(gone, nameOf, NOW), null);
  assert.deepEqual(idleSignals(idleCapacity([gone], [machine('laptop')], NOW)), []);
  assert.equal(waitFigures([gone], NOW).all.pending, 0);
  assert.equal(waitFigures([gone], NOW).all.n, 0);
  // the same entry, dispatcher alive or unknown: it waits
  assert.ok(longWait({ ...gone, ownerAlive: true }, nameOf, NOW));
  assert.ok(longWait({ ...gone, ownerAlive: undefined }, nameOf, NOW), 'not known is not gone');
  // the state's counted entries: the gone waiter and the waiter of a silent dispatcher machine leave, running entries of both stay
  const live = waiting({ id: 'w1', originMachine: 'desk' });
  const silentWaiter = waiting({ id: 'w2', originMachine: 'far', key: 'far/job-journal/w2' });
  const silentRunner = running({ id: 'r2', originMachine: 'far', key: 'far/job-journal/r2' });
  const goneRunner = running({ id: 'r3', ownerAlive: false, dispatcherGone: true });
  const state = stateWith([gone, live, silentWaiter, silentRunner, goneRunner], [online('desk'), online('laptop'), online('far', { status: 'offline' })]);
  assert.deepEqual(countedEntries(state).map((e) => e.id), ['w1', 'r2', 'r3']);
  assert.deepEqual(countedEntries(stateWith([], [])), []);
  assert.equal(idleOf(state, NOW), idleOf(state, NOW), 'worked out once per state and clock reading');
});

test('R3: an attempt left "running" in a finished entry holds no machine', () => {
  const dangling = entry({ id: 'd1', state: 'stopped', outcome: 'stopped', times: { requested: NOW - 240 * MIN, started: NOW - 240 * MIN, ended: NOW - 230 * MIN }, attempts: [{ n: 1, machine: 'laptop', started: NOW - 240 * MIN, outcome: 'running', link: [] }] });
  const wait = waiting({ id: 'w1', class: 'win-run', times: { requested: NOW - 20 * MIN }, wait: { since: NOW - 20 * MIN, machines: [{ machine: 'laptop', why: 'busy flag' }] } });
  const [c] = idleCapacity([dangling, wait], [machine('laptop', { health: { cpu: { pct: 1 } } })], NOW);
  assert.equal(c.running, 0, 'nothing runs: the entry ended 230 minutes ago');
  assert.equal(c.idle, true);
  assert.equal(c.idleWaitingMs, 20 * MIN - 30_000);
  const live = running({ id: 'l1', class: 'win-run', attempts: [{ n: 1, machine: 'laptop', started: NOW - 90 * MIN, outcome: 'running', link: [] }] });
  assert.equal(idleCapacity([live], [machine('laptop')], NOW)[0].running, 1, 'a live entry\'s running attempt is load');
});

test('R4 and M5: a failed job that is in no gate is lost time, in its own bucket; a gate\'s failing job is not counted twice', () => {
  const f = entry({ id: 'f1', state: 'failed', outcome: 'failed', exit: 1, times: { requested: NOW - 60 * MIN, started: NOW - 60 * MIN, ended: NOW - 20 * MIN }, attempts: [{ n: 1, machine: 'laptop', started: NOW - 60 * MIN, ended: NOW - 20 * MIN, outcome: 'failed', link: [] }] });
  const l = lostTime([f]);
  assert.equal(l.totalMs, 40 * MIN);
  assert.deepEqual([l.failed.n, l.failed.ms, l.failed.items[0].e.id], [1, 40 * MIN, 'f1']);
  const gate = entry({ id: 'g1', kind: 'group', class: 'gate', outcome: 'failed', state: 'failed', exit: 1, times: { requested: NOW - 80 * MIN, started: NOW - 80 * MIN, ended: NOW - 50 * MIN }, attempts: [] });
  const kid = entry({ id: 'k1', parent: 'g1', outcome: 'failed', state: 'failed', exit: 101, attempts: [{ n: 1, machine: 'laptop', started: NOW - 75 * MIN, ended: NOW - 55 * MIN, outcome: 'failed', link: [] }] });
  const both = lostTime([gate, kid, f]);
  assert.deepEqual([both.gates.n, both.failed.n, both.totalMs], [1, 1, 70 * MIN], 'the kid is inside the gate\'s 30 minutes');
  assert.equal(lostTime([entry({ outcome: 'failed', state: 'failed', expect: 'fail', exit: 1 })]).totalMs, 0, 'a fail-first run that failed as wanted is no loss');
});

test('L6: a fail-first run that hung or was stopped is still lost time; one that could not start (exit 127) is a failure', () => {
  const hung = entry({ id: 'h1', expect: 'fail', outcome: 'limit', state: 'failed', attempts: [{ n: 1, machine: 'mac', started: NOW - 40 * MIN, ended: NOW - 25 * MIN, outcome: 'limit', reason: 'hung: no output', link: [] }] });
  const stopped = entry({ id: 's1', expect: 'fail', outcome: 'stopped', state: 'stopped', attempts: [{ n: 1, machine: 'mac', started: NOW - 20 * MIN, ended: NOW - 17 * MIN, outcome: 'stopped', link: [] }] });
  const missing = entry({ id: 'x1', expect: 'fail', outcome: 'failed', state: 'failed', exit: 127, attempts: [{ n: 1, machine: 'mac', started: NOW - 12 * MIN, ended: NOW - 10 * MIN, outcome: 'failed', link: [] }] });
  const l = lostTime([hung, stopped, missing]);
  assert.deepEqual([l.hangs.ms, l.stops.ms, l.failed.ms], [15 * MIN, 3 * MIN, 2 * MIN]);
});

test('L7: fewer than five waits have no p90: the line says how many there are', () => {
  assert.equal(figureOf([3000, 4000, 5000, 6000]).p90Ms, null);
  assert.equal(waitLine(figureOf([60_000, 120_000, 180_000])), '6m in all · n=3 · 0 over 5m');
  assert.equal(figureOf([1, 2, 3, 4, 5]).p90Ms, 5, 'five are enough: the nearest rank');
  assert.equal(waitLine(figureOf([60_000, 120_000, 180_000, 240_000, 300_000])), '15m in all · p90 5m · 0 over 5m');
});

test('L8: a machine whose CPU is busy now is not idle, whatever the journal says it runs', () => {
  const wait = waiting({ id: 'w1', class: 'win-build', wait: { since: NOW - 40 * MIN, machines: [{ machine: 'laptop', why: 'held for a gate' }] } });
  const calm = idleCapacity([wait], [machine('laptop', { health: { cpu: { cores: 32, pct: 49 } } })], NOW)[0];
  const hot = idleCapacity([wait], [machine('laptop', { health: { cpu: { cores: 32, pct: 50 } } })], NOW)[0];
  assert.deepEqual([calm.idle, calm.idleWaitingMs > 0], [true, true]);
  assert.deepEqual([hot.idle, hot.idleWaitingMs, hot.waitingNow], [false, 0, 1]);
  assert.ok(hot.lostMs > 0, 'the window still lost the time before now');
});

// A brute-force reading of the same rules, to hold the single sweep to: for every stretch between two change points, the machine's
// state at its middle.
function referenceIdle(entries, key, cap, now) {
  const runs = entries.flatMap((e) => e.attempts.filter((a) => a.machine === key && a.outcome !== 'running' && Number.isFinite(a.ended)).map((a) => ({ from: a.started, to: a.ended, threads: a.threads })));
  const waits = entries.filter((e) => e.state === 'waiting').map((e) => ({ from: e.times.requested + 30_000, to: now }));
  const points = [...new Set([now, ...runs.flatMap((r) => [r.from, r.to]), ...waits.map((w) => w.from)])].filter((t) => t <= now).sort((a, b) => a - b);
  let lost = 0;
  let trailing = 0;
  let still = true;
  for (let i = points.length - 2; i >= 0; i--) {
    const mid = (points[i] + points[i + 1]) / 2;
    const used = runs.filter((r) => r.from <= mid && mid < r.to).reduce((s, r) => s + r.threads, 0);
    const hit = used <= cap / 2 && waits.some((w) => w.from <= mid && mid < w.to);
    if (hit) {
      lost += points[i + 1] - points[i];
      if (still) trailing += points[i + 1] - points[i];
    } else still = false;
  }
  return { lost, trailing };
}

test('L12: the sweep gives what a stretch-by-stretch reading gives, on many runs and waits', () => {
  let seed = 7;
  const rand = (n) => ((seed = (seed * 1103515245 + 12345) % 2147483648) % n);
  const entries = [];
  for (let i = 0; i < 70; i++) {
    const from = NOW - 600 * MIN + rand(580 * MIN);
    const threads = 1 + rand(10);
    entries.push(entry({ id: `p${i}`, class: 'win-run', times: { requested: from, started: from, ended: from + (1 + rand(40)) * MIN }, attempts: [{ n: 1, machine: 'laptop', started: from, ended: from + (1 + rand(40)) * MIN, outcome: 'ok', threads, link: [] }] }));
  }
  for (let i = 0; i < 60; i++) {
    const since = NOW - (1 + rand(300)) * MIN;
    entries.push(waiting({ id: `q${i}`, class: 'win-run', times: { requested: since }, wait: { since, machines: [{ machine: 'laptop', why: 'held for a gate' }] } }));
  }
  const [c] = idleCapacity(entries, [machine('laptop')], NOW, 1000);
  const ref = referenceIdle(entries, 'laptop', 32, NOW);
  assert.equal(c.lostMs, ref.lost);
  assert.equal(c.idleWaitingMs, ref.trailing);
  assert.ok(c.lostMs > 0 && c.lostMs < 300 * MIN, 'the case holds both idle and busy stretches');
});

test('L9: a gate that still runs or waits is counted on a day the history covers; the history\'s finished gates are not counted twice', () => {
  const day = dayOf(NOW - 30 * MIN, 0);
  const finished = entry({ kind: 'group', class: 'gate', worktree: 'app-wt-docs', attempts: [] });
  const live = entry({ kind: 'group', class: 'gate', state: 'running', outcome: null, worktree: 'app-wt-docs', times: { requested: NOW - 5 * MIN, started: NOW - 5 * MIN }, attempts: [] });
  const waits = entry({ kind: 'group', class: 'gate', state: 'waiting', outcome: null, worktree: 'app-wt-new', times: { requested: NOW - 2 * MIN }, attempts: [] });
  const r = gateRepeats([finished, live, waits], [{ day, gates: { 'app-wt-docs': 3 } }], { tz: 0 });
  assert.deepEqual(r.rows.map((x) => [x.worktree, x.n, x.source]), [['app-wt-docs', 4, 'history'], ['app-wt-new', 1, 'history']]);
  assert.equal(r.flagged.length, 1, 'three finished plus one running is more than three');
});

test('L11: the limit and the words of the steering figures come from the config, with the defaults when it says nothing', () => {
  const held = waiting({ times: { requested: NOW - 31 * MIN }, wait: { since: NOW - 31 * MIN, machines: [{ machine: 'laptop', why: 'held for a gate' }] } });
  const estimate = entry({ placement: { kind: 'fallback', machine: 'desk', preferred: 'laptop', skipped: [], waitEstimateMin: 20, reason: 'builder busy' } });
  try {
    assert.deepEqual(STEERING_DEFAULTS, { desktopWaitMinutes: 60, dispatcherRole: 'desktop', waitEstimateLabel: 'laptop wait' });
    assert.equal(longWait(held, nameOf, NOW).overDesktopLimit, false);
    assert.equal(desktopWaitWords(), 'an hour');
    assert.equal(estimateWords(estimate), 'laptop wait ~20 min');
    setSteering({ desktopWaitMinutes: 30, dispatcherRole: 'workstation', waitEstimateLabel: 'builder wait' });
    assert.equal(longWait(held, nameOf, NOW).overDesktopLimit, true, '31 minutes is past a 30-minute limit');
    assert.equal(desktopWaitWords(), '30 min');
    assert.equal(estimateWords(estimate), 'builder wait ~20 min');
    assert.equal(desktopUse([entry({ placement: { kind: 'fallback', machine: 'desk', waitEstimateMin: 45 }, attempts: [{ n: 1, machine: 'desk', started: NOW - 20 * MIN, ended: NOW - 10 * MIN, outcome: 'ok', link: [] }] })]).backed, 1, '45 minutes backs a 30-minute limit');
    setSteering({ desktopWaitMinutes: 'x', dispatcherRole: '', waitEstimateLabel: 5 });
    assert.deepEqual(longWait(held, nameOf, NOW).overDesktopLimit, false, 'bad values fall back to the defaults');
    setSteering({ desktopWaitMinutes: 120 });
    assert.equal(desktopWaitWords(), '2 hours');
  } finally {
    setSteering(undefined);
  }
  assert.equal(estimateWords(estimate), 'laptop wait ~20 min');
});

test('lost time: a stopped gate counts as one stop, and its jobs are not counted again', () => {
  const gate = entry({ id: 'sg', kind: 'group', class: 'gate', outcome: 'stopped', state: 'stopped', times: { requested: NOW - 30 * MIN, started: NOW - 30 * MIN, ended: NOW - 20 * MIN }, attempts: [] });
  const kid = entry({ id: 'sk', parent: 'sg', outcome: 'stopped', state: 'stopped', attempts: [{ n: 1, machine: 'laptop', started: NOW - 28 * MIN, ended: NOW - 20 * MIN, outcome: 'stopped', link: [] }] });
  const l = lostTime([gate, kid]);
  assert.deepEqual([l.stops.n, l.stops.ms, l.totalMs], [1, 10 * MIN, 10 * MIN]);
});
