// The Overview as data (public/overview-model.js): the lede, the machine lanes, the Today line, and the counters buildList adds for them.
// Invented names; the entries are the shape src/journal.mjs serves (as in steer-model.test.mjs).

import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeState } from '../public/model.js';
import { buildList } from '../public/list-model.js';
import { fleetLede, lanesOf, slotCap, todayOf, waitingForOf } from '../public/overview-model.js';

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
  assert.equal(slotCap(state, 'laptop'), 4, 'the newest one');
  assert.equal(slotCap(state, 'mac'), null);
  assert.equal(slotCap(stateWith([], [machine('laptop')]), 'laptop'), null, 'no journal');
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
  const lane = (over) => ({ id: 'x', name: 'Laptop', live: true, paused: false, running: 0, free: null, idleMs: 0, idleWaiting: 0, ...over });
  assert.deepEqual(fleetLede({ running: 0, waiting: 0 }), { hi: 'All quiet.', lo: '' });
  assert.deepEqual(fleetLede({ running: 6, waiting: 14 }), { hi: '6 running, 14 waiting.', lo: '' }, 'busy but nothing to name: no "All quiet."');
  assert.deepEqual(fleetLede({ running: 3, waiting: 0 }), { hi: '3 running, none waiting.', lo: '' });
  assert.deepEqual(fleetLede({ running: 0, waiting: 2 }), { hi: 'nothing running, 2 waiting.', lo: '' });
  const down = lane({ id: 'b', name: 'Builder', live: false });
  const idle = lane({ id: 'm', name: 'Mac', idleMs: 12 * MIN, idleWaiting: 3 });
  const fullLane = lane({ id: 'l', name: 'Laptop', running: 4, free: 0 });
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
