// The Overview as data (public/overview-model.js): the lede, the machine lanes, the Today line, and the counters buildList adds for them.
// Invented names; the entries are the shape src/journal.mjs serves (as in steer-model.test.mjs).

import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeState } from '../src/model/model.js';
import { buildList } from '../src/model/list-model.js';
import { fleetLede, lanesOf, todayOf, waitingForOf } from '../src/model/overview-model.js';
import { deriveAlerts } from '../src/model/notify-model.js';
import { slotCap } from '../src/model/steer-model.js';

const NOW = 1_800_000_000_000;
const MIN = 60_000;
const nameOf = (k) => ({ laptop: 'Laptop', mac: 'Mac', desk: 'Desktop' })[k] ?? k;
let seq = 0;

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
const waiting = (min, over = {}) => entry({ state: 'waiting', outcome: null, exit: null, class: 'win-run', times: { requested: NOW - min * MIN }, attempts: [], placement: null, wait: { since: NOW - min * MIN, position: 1, of: 6, machines: [{ machine: 'desk', why: '' }, { machine: 'laptop', why: 'exclusive job running' }, { machine: 'mac', why: 'busy flag' }] }, ...over });
const machine = (id, over = {}) => ({ id, name: nameOf(id), os: 'linux', transport: 'ssh', status: 'online', paused: false, updatedAt: NOW - 1000, intervalMs: 3000, health: { cpu: { pct: 20, cores: 32 }, mem: { used: 1, total: 4 } }, jobs: [], ...over });
const stateWith = (entries, machines) => normalizeState({ generatedAt: NOW, config: { version: 2 }, projects: [], machines, journal: { entries, sources: [{ machine: 'desk', name: 'job-journal', ok: true, entries: entries.length, live: 1, skipped: {} }] } });

// The world of the steering tests: the laptop runs an exclusive job (4 slots, 4 taken), the Mac is idle, a job waits for either.
const full = () => running({ id: 'r1', placement: { kind: 'fastest', machine: 'laptop', need: { exclusive: true }, room: { jobs: 4, cap: 4 }, skipped: [] }, ranOn: 'laptop', times: { requested: NOW - 30 * MIN, started: NOW - 30 * MIN } });
const world = (min = 15) => stateWith([full(), waiting(min, { id: 'w1' })], [machine('desk'), machine('laptop'), machine('mac')]);

test('slotCap: the cap of the newest placement that names the machine; none when no entry says', () => {
  const state = stateWith([entry({ id: 'old', times: { requested: NOW - 90 * MIN, started: NOW - 90 * MIN }, placement: { kind: 'fastest', machine: 'laptop', room: { jobs: 1, cap: 2 }, skipped: [] } }), full()], [machine('laptop'), machine('mac')]);
  assert.equal(slotCap(state.journal.entries, 'laptop'), 4, 'the newest one');
  assert.equal(slotCap(state.journal.entries, 'mac'), null);
  assert.equal(slotCap([], 'laptop'), null, 'no journal');
});

// A machine that runs `n` one-thread jobs under a slot cap of `cap`, with `waiters` jobs waiting for it only.
const packed = (id, n, cap, waiters, over = {}) => [
  ...Array.from({ length: n }, (_, i) => running({ id: `${id}${i}`, ranOn: id, times: { requested: NOW - 20 * MIN, started: NOW - 20 * MIN }, attempts: [{ n: 1, machine: id, started: NOW - 20 * MIN, outcome: 'running', threads: 1, link: [] }], placement: { kind: 'fastest', machine: id, preferred: id, need: { threads: 1 }, room: { jobs: n - 1, cap }, skipped: [] }, updated: NOW - 2000, ...over })),
  ...Array.from({ length: waiters }, (_, i) => waiting(15 + i, { id: `w-${id}${i}`, wait: { since: NOW - (15 + i) * MIN, position: 1, of: waiters, machines: [{ machine: id, why: 'slot cap reached' }] } })),
];

test('a machine at its job-slot cap is full, not "idle while waiting": the lane, the Idle counter, the lede and the alert agree (12 of 12 on 32 threads, 8 of 8 on 24)', () => {
  for (const [id, cap, cores] of [['laptop', 12, 32], ['mac', 8, 24]]) {
    const at = (n) => stateWith(packed(id, n, cap, 3), [machine('desk'), machine(id, { health: { cpu: { pct: 30, cores } } })]);
    const state = at(cap);
    const list = buildList(state, NOW);
    const lane = list.counts.lanes.find((l) => l.id === id);
    assert.deepEqual([lane.running, lane.cap, lane.free], [cap, cap, 0], `${id}: no free slot`);
    assert.equal(lane.idleMs, 0, `${id}: not idle while it has no free slot`);
    assert.deepEqual(list.counts.idle, [], `${id}: the Idle counter is empty`);
    const lede = fleetLede({ running: list.counts.running, waiting: list.counts.waiting, lanes: list.counts.lanes });
    assert.match(lede.lo, new RegExp(`${nameOf(id)} is full`));
    assert.doesNotMatch(lede.lo, /idle/);
    assert.ok(!deriveAlerts(state, NOW).some((a) => a.key === `idle:${id}`), `${id}: no idle-capacity alert`);
    // one slot short of the cap and the same threads: it has room, so it is idle while the three wait
    const roomy = buildList(at(cap - 1), NOW);
    assert.ok(roomy.counts.lanes.find((l) => l.id === id).idleMs > 10 * MIN, `${id}: with a slot free it is idle while jobs wait`);
    assert.deepEqual(roomy.counts.idle.map((i) => i.id), [id]);
    assert.ok(deriveAlerts(at(cap - 1), NOW).some((a) => a.key === `idle:${id}`));
  }
});

test('"is full" names only a machine that jobs wait for', () => {
  const entries = [...packed('mac', 8, 8, 0), waiting(3, { id: 'w9', wait: { since: NOW - 3 * MIN, position: 1, of: 1, machines: [{ machine: 'laptop', why: 'slot cap reached' }] } })];
  const state = stateWith(entries, [machine('desk'), machine('laptop', { health: { cpu: { pct: 80, cores: 32 } } }), machine('mac', { health: { cpu: { pct: 80, cores: 10 } } })]);
  const list = buildList(state, NOW);
  assert.equal(list.counts.lanes.find((l) => l.id === 'mac').waitingFor, 0);
  assert.doesNotMatch(fleetLede({ running: list.counts.running, waiting: list.counts.waiting, lanes: list.counts.lanes }).lo, /Mac is full/);
  const forMac = stateWith([...packed('mac', 8, 8, 1)], [machine('desk'), machine('mac', { health: { cpu: { pct: 80, cores: 10 } } })]);
  const l2 = buildList(forMac, NOW);
  assert.match(fleetLede({ running: l2.counts.running, waiting: l2.counts.waiting, lanes: l2.counts.lanes }).lo, /Mac is full/, 'a job that waits for it: it is a steering fact');
});

test('the lede says "not answering" when the machine-down alert does, "connecting" before the first answer, nothing for one missed poll', () => {
  const lede = (machines) => {
    const state = stateWith([], machines);
    const { counts } = buildList(state, NOW);
    return fleetLede({ running: counts.running, waiting: counts.waiting, lanes: counts.lanes }).lo;
  };
  const answers = machine('desk');
  assert.equal(lede([answers, machine('laptop', { status: 'connecting', updatedAt: undefined, health: {} })]), 'Laptop is connecting.');
  // offline for exactly one poll (3 s): the alert waits for 30 s, so the lede does too
  assert.equal(lede([answers, machine('laptop', { status: 'offline', updatedAt: NOW - 3000, error: 'timeout' })]), '', 'one missed poll');
  assert.equal(lede([answers, machine('laptop', { status: 'offline', updatedAt: NOW - 29_000 })]), '', 'just under the alert\'s wait');
  assert.equal(lede([answers, machine('laptop', { status: 'offline', updatedAt: NOW - 30_000 })]), 'Laptop is not answering.');
  assert.equal(lede([answers, machine('laptop', { status: 'offline', updatedAt: NOW - 30_000, intervalMs: 20_000 })]), '', 'the alert waits for two polls of a slow machine too');
  assert.equal(lede([answers, machine('laptop', { status: 'offline', updatedAt: NOW - 40_000, paused: true })]), '', 'a paused machine is not "not answering"');
  for (const m of [machine('laptop', { status: 'connecting', updatedAt: undefined, health: {} }), machine('laptop', { status: 'offline', updatedAt: NOW - 3000 }), machine('laptop', { status: 'offline', updatedAt: NOW - 30_000 })]) {
    const state = stateWith([], [answers, m]);
    const lane = lanesOf(state, NOW).find((l) => l.id === 'laptop');
    assert.equal(lane.down, deriveAlerts(state, NOW).some((a) => a.kind === 'machine-down'), `${m.status} ${NOW - m.updatedAt}: the lane's down is the alert's rule`);
  }
});

test('lanesOf: CPU, memory, running and free slots, what waits for it, the idle flag; a machine that does not answer has its last-seen words', () => {
  const state = stateWith([full(), waiting(15, { id: 'w1' })], [machine('desk'), machine('laptop'), machine('mac'), machine('gone', { status: 'offline', updatedAt: NOW - 7 * MIN })]);
  const lanes = Object.fromEntries(lanesOf(state, NOW).map((l) => [l.id, l]));
  assert.deepEqual([lanes.laptop.running, lanes.laptop.cap, lanes.laptop.free], [1, 4, 3], 'one runs of four slots');
  assert.equal(lanes.laptop.waitingFor, 1);
  assert.equal(lanes.mac.waitingFor, 1);
  assert.ok(lanes.mac.idleMs >= 10 * MIN && lanes.mac.idleWaiting === 1, 'the Mac has room while the job waits');
  assert.equal(lanes.laptop.idleMs, 0);
  assert.equal(lanes.mac.free, null, 'no entry names its slots: left out');
  assert.deepEqual([lanes.gone.live, lanes.gone.cpu, lanes.gone.away], [false, null, 'last seen 7m ago']);
});

test('waitingForOf: a waiter whose dispatcher is gone waits for nobody', () => {
  const state = stateWith([waiting(15, { id: 'w1' }), waiting(20, { id: 'w2', ownerAlive: false })], [machine('desk'), machine('laptop'), machine('mac')]);
  assert.deepEqual(waitingForOf(state), { desk: 1, laptop: 1, mac: 1 });
});

test('fleetLede: the counters in words, then the steering facts in order (a machine down, idle capacity while jobs wait, a full machine), two at most, no red', () => {
  const lane = (over) => ({ id: 'x', name: 'Laptop', live: true, paused: false, down: false, connecting: false, running: 0, free: null, waitingFor: 0, idleMs: 0, idleWaiting: 0, ...over });
  assert.deepEqual(fleetLede({ running: 0, waiting: 0 }), { hi: 'All quiet.', lo: '' });
  assert.deepEqual(fleetLede({ running: 6, waiting: 14 }), { hi: '6 running, 14 waiting.', lo: '' }, 'busy but nothing to name: no "All quiet."');
  assert.deepEqual(fleetLede({ running: 3, waiting: 0 }), { hi: '3 running, none waiting.', lo: '' });
  assert.deepEqual(fleetLede({ running: 0, waiting: 2 }), { hi: 'nothing running, 2 waiting.', lo: '' });
  const down = lane({ id: 'b', name: 'Builder', live: false, down: true });
  const idle = lane({ id: 'm', name: 'Mac', idleMs: 12 * MIN, idleWaiting: 3 });
  const fullLane = lane({ id: 'l', name: 'Laptop', running: 4, free: 0, waitingFor: 3 });
  assert.equal(fleetLede({ running: 4, waiting: 3, lanes: [fullLane, idle, down] }).lo, 'Builder is not answering; Mac has been idle 12m while 3 jobs wait.', 'down first, then idle; the full machine is third and cut');
  assert.equal(fleetLede({ running: 4, waiting: 3, lanes: [fullLane, idle] }).lo, 'Mac has been idle 12m while 3 jobs wait; Laptop is full.');
  assert.equal(fleetLede({ running: 4, waiting: 3, lanes: [fullLane] }).lo, 'Laptop is full.');
  assert.equal(fleetLede({ running: 4, waiting: 0, lanes: [fullLane] }).lo, '', 'full with nothing waiting is not a steering fact');
  assert.deepEqual(fleetLede({ running: 0, waiting: 0, lanes: [down] }), { hi: 'Nothing running.', lo: 'Builder is not answering.' });
  assert.equal(fleetLede({ running: 1, waiting: 1, lanes: [lane({ idleMs: 60 * MIN, idleWaiting: 1, name: 'Mac' })] }).lo, 'Mac has been idle 1h 00m while 1 job waits.');
});

test('todayOf: hidden without a job journal; else the day\'s jobs and busy time, wait p90 and the time lost', () => {
  assert.equal(todayOf(normalizeState({ generatedAt: NOW, config: { version: 2 }, machines: [machine('desk')] }), NOW), '');
  const waits = Array.from({ length: 6 }, (_, i) => entry({ id: `d${i}`, times: { requested: NOW - 60 * MIN, started: NOW - 60 * MIN + (i + 1) * 60_000, ended: NOW - 50 * MIN } }));
  const failed = entry({ id: 'bad', state: 'failed', outcome: 'failed', exit: 101, times: { requested: NOW - 40 * MIN, started: NOW - 40 * MIN, ended: NOW - 30 * MIN }, attempts: [{ n: 1, machine: 'laptop', started: NOW - 40 * MIN, ended: NOW - 30 * MIN, outcome: 'failed', link: [] }] });
  const day = new Date(NOW);
  const today = `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, '0')}-${String(day.getDate()).padStart(2, '0')}`;
  const history = { days: [{ day: today, jobs: 212, busySec: 24_000, failed: 9, abandoned: 2, byMachine: {} }], rows: 1, bad: 0, missing: false };
  const state = stateWith([...waits, failed], [machine('desk', { history }), machine('laptop')]);
  assert.equal(todayOf(state, NOW), '212 jobs · 6h 40m busy · wait p90 6m · 10m lost to failures and hangs');
  const noHistory = stateWith([...waits, failed], [machine('desk'), machine('laptop')]);
  assert.equal(todayOf(noHistory, NOW), 'wait p90 6m · 10m lost to failures and hangs', 'no history.csv: the figures the journal has');
});

test('todayOf counts today\'s jobs only: the journal window reaches back days, the wait p90 and the lost time do not', () => {
  const NOON = new Date(2027, 0, 15, 12, 0, 0).getTime(); // local noon: "today" is the same day for any time zone the tests run in
  const DAY = 24 * 60 * MIN;
  const at = (ago) => NOON - ago;
  const done = (id, ago, waitMin) => entry({ id, times: { requested: at(ago), started: at(ago) + waitMin * MIN, ended: at(ago) + (waitMin + 5) * MIN }, attempts: [{ n: 1, machine: 'laptop', started: at(ago) + waitMin * MIN, ended: at(ago) + (waitMin + 5) * MIN, outcome: 'ok', link: [] }] });
  const failed = (id, ago) => entry({ id, state: 'failed', outcome: 'failed', exit: 1, times: { requested: at(ago), started: at(ago), ended: at(ago) + 30 * MIN }, attempts: [{ n: 1, machine: 'laptop', started: at(ago), ended: at(ago) + 30 * MIN, outcome: 'failed', link: [] }] });
  const world = (entries) => normalizeState({ generatedAt: NOON, config: { version: 2 }, projects: [], machines: [machine('desk'), machine('laptop')], journal: { entries, sources: [{ machine: 'desk', name: 'job-journal', ok: true, entries: entries.length, live: 0, skipped: {} }] } });
  // nothing ran today: failures three days ago are not "lost today"
  const old = Array.from({ length: 6 }, (_, i) => failed(`old${i}`, 3 * DAY + i * MIN));
  assert.equal(todayOf(world(old), NOON), '');
  // a mix: six jobs today that waited 1 to 6 minutes (p90 6m), one failure today (30m lost), and old ones that waited an hour and failed
  const todays = [...Array.from({ length: 6 }, (_, i) => done(`t${i}`, 60 * MIN + i * MIN, i + 1)), failed('today-bad', 3 * 60 * MIN)];
  const older = [...Array.from({ length: 6 }, (_, i) => done(`o${i}`, 2 * DAY + i * MIN, 60)), ...old];
  assert.equal(todayOf(world([...todays, ...older]), NOON), 'wait p90 6m · 30m lost to failures and hangs', 'only today\'s entries are in the figures');
  assert.equal(todayOf(world(todays), NOON), todayOf(world([...todays, ...older]), NOON), 'the old ones change nothing');
});

test('buildList counts for the counters: running per machine, the longest wait and the p90, the machines idle while jobs wait', () => {
  const list = buildList(world(15), NOW);
  const { counts } = list;
  assert.deepEqual(counts.runningBy, [{ id: 'laptop', name: 'Laptop', n: 1 }]);
  assert.equal(counts.waiting, 1);
  assert.equal(counts.waitLongestSec, 15 * 60);
  assert.equal(counts.waitP90Sec, null, 'fewer than five waits: no p90');
  assert.deepEqual(counts.idle.map((i) => [i.id, i.waiting]), [['mac', 1]]);
  assert.equal(counts.targets.idle, 'machine:mac');
  const machines = list.sections.find((s) => s.id === 'machines').rows;
  assert.equal(machines.find((r) => r.sel === 'machine:mac').sub, 'Linux · 0 running · ▲ idle 14m', 'the machine row: running count and the idle flag');
  assert.equal(machines.find((r) => r.sel === 'machine:laptop').sub, 'Linux · 1 running · 1 waiting for it');
});

test('the Waiting section lists the longest wait first', () => {
  const state = stateWith([waiting(5, { id: 'short' }), waiting(40, { id: 'long' }), waiting(20, { id: 'mid' })], [machine('desk'), machine('laptop'), machine('mac')]);
  const rows = buildList(state, NOW).sections.find((s) => s.id === 'waiting').rows.map((r) => r.sel.split('/').pop());
  assert.deepEqual(rows, ['long', 'mid', 'short']);
});

// The slot figure and the idle check count the same jobs: the journal's running attempts (steer-model.js idleCapacity).
test('a lane\'s free slots are the cap less the journal jobs the idle check counts: process rows with no entry are not slots in use', () => {
  const old = entry({ id: 'old', placement: { kind: 'fastest', machine: 'laptop', room: { jobs: 0, cap: 12 }, skipped: [] } });
  const jobs = Array.from({ length: 12 }, (_, i) => ({ id: `p${i}`, kind: 'test', label: `proc ${i}`, state: 'running', elapsedSec: 60 }));
  const state = stateWith([old, ...[0, 1, 2].map((i) => waiting(15 + i, { id: `w${i}`, wait: { since: NOW - (15 + i) * MIN, position: 1, of: 3, machines: [{ machine: 'laptop', why: 'slot cap reached' }] } }))], [machine('desk'), machine('laptop', { jobs })]);
  const lane = buildList(state, NOW).counts.lanes.find((l) => l.id === 'laptop');
  assert.equal(lane.running, 12, 'twelve process rows run');
  assert.equal(lane.cap, 12);
  // the journal knows of no running job here: its slots are all free and it is idle while three wait, both from the same count
  assert.deepEqual([lane.free, lane.idleMs > 0], [12, true]);
  assert.ok(!(lane.free === 0 && lane.idleMs > 0), 'never both full and idle');
});

test('a lane\'s slots count running entries whose dispatcher machine does not answer: they hold their slots, so the machine is full, not "12 free"', () => {
  const run = (i) => running({ id: `r${i}`, ranOn: 'laptop', originMachine: 'desk', times: { requested: NOW - 20 * MIN, started: NOW - 20 * MIN }, attempts: [{ n: 1, machine: 'laptop', started: NOW - 20 * MIN, outcome: 'running', threads: 1, link: [] }], placement: { kind: 'fastest', machine: 'laptop', preferred: 'laptop', need: { threads: 1 }, room: { jobs: 11, cap: 12 }, skipped: [] }, updated: NOW - 2000 });
  const waiters = [0, 1, 2].map((i) => waiting(15 + i, { id: `w${i}`, originMachine: 'mac', wait: { since: NOW - (15 + i) * MIN, position: 1, of: 3, machines: [{ machine: 'laptop', why: 'slot cap reached' }] } }));
  const state = stateWith([...Array.from({ length: 12 }, (_, i) => run(i)), ...waiters], [machine('desk', { status: 'offline', updatedAt: NOW - 30 * MIN }), machine('mac'), machine('laptop')]);
  const list = buildList(state, NOW);
  const lane = list.counts.lanes.find((l) => l.id === 'laptop');
  assert.deepEqual([lane.cap, lane.free], [12, 0], 'twelve of twelve slots are held');
  assert.equal(lane.idleMs, 0, 'and a full machine is not idle');
  assert.deepEqual(list.counts.idle, []);
  assert.ok(!deriveAlerts(state, NOW).some((a) => a.key === 'idle:laptop'));
});

test('slotCap: the cap is the room of the machine the scheduler placed the job on, even when a retry ran it on another machine', () => {
  const retried = entry({
    id: 'moved',
    placement: { kind: 'fastest', machine: 'laptop', preferred: 'laptop', room: { jobs: 3, cap: 12 }, skipped: [] },
    attempts: [{ n: 1, machine: 'laptop', started: NOW - 30 * MIN, ended: NOW - 25 * MIN, outcome: 'infra', link: [] }, { n: 2, machine: 'mac', started: NOW - 24 * MIN, ended: NOW - 20 * MIN, outcome: 'ok', link: [] }],
  });
  const state = stateWith([retried], [machine('laptop'), machine('mac')]);
  assert.equal(slotCap(state.journal.entries, 'laptop'), 12, 'the room was the laptop\'s');
  assert.equal(slotCap(state.journal.entries, 'mac'), null, 'the mac ran the retry, but no room of it is known');
});