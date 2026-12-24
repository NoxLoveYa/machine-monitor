// machines.json beside the journal (docs/job-journal.md, "Machines the scheduler switched off"): the collector reads it, the poller
// works out each machine's state at its own clock, and the page raises no machine-down or idle-capacity alert for a machine the
// scheduler switched off.

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadCollectors } from '../src/collectors.mjs';
import { validateConfig } from '../src/config.mjs';
import { Poller } from '../src/poller.mjs';
import { helpers } from '../src/quote.mjs';
import { cleanSnapshot, normalizeSnapshot, queueStateOf } from '../src/queuestate.mjs';
import * as journal from '../collectors/job-journal.mjs';
import { awayState, queueLine, shownStatus } from '../src/model/format.js';
import { createFeed, fleetOf, mood, normalizeState } from '../src/model/model.js';
import { buildList } from '../src/model/list-model.js';
import { deriveAlerts } from '../src/model/notify-model.js';
import { lanesOf } from '../src/model/overview-model.js';
import { idleCapacity, idleOf } from '../src/model/steer-model.js';
import { finished } from './support/journal-fixtures.mjs';

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'machines-snapshot');
const fixture = (name) => readFileSync(path.join(FIXTURES, name), 'utf8').trim();
const AT = new Date(2026, 11, 14, 5, 30).getTime(); // Monday 05:30 local: inside the desktop's window (Mon 05:00, 90 min)
const WINDOW_END = new Date(2026, 11, 14, 6, 30).getTime();
const UNTIL = Date.parse('2026-12-20T14:00:00+01:00');
const { registry } = await loadCollectors();

const snapshot = (name = 'mixed.json') => cleanSnapshot(JSON.parse(fixture(name)));
const byId = (snap, id) => snap.machines.find((m) => m.id === id);

// --- src/queuestate.mjs

test('queueStateOf: disabled shows its reason and the end, maintenance its window, invalid its reason, enabled nothing', () => {
  const snap = snapshot();
  assert.deepEqual(queueStateOf(byId(snap, 'builder'), AT), { state: 'disabled', reason: 'rebuilding the toolchain', until: UNTIL });
  assert.deepEqual(queueStateOf(byId(snap, 'mini'), AT), { state: 'disabled', reason: 'moved to the other desk' }, 'no end: until it is enabled');
  assert.deepEqual(queueStateOf(byId(snap, 'laptop'), AT), { state: 'invalid', reason: 'Root is required (the build root on the machine)' });
  assert.deepEqual(queueStateOf(byId(snap, 'desktop'), AT), { state: 'maintenance', reason: 'weekly restart', until: WINDOW_END });
  assert.equal(queueStateOf(byId(snap, 'mac'), AT), null);
  assert.equal(queueStateOf(undefined, AT), null, 'a machine the file does not list');
});

test('queueStateOf: a maintenance window ends, and the one that began yesterday evening still holds after midnight', () => {
  const desktop = byId(snapshot(), 'desktop');
  assert.equal(queueStateOf(desktop, WINDOW_END), null, 'the end minute is outside');
  assert.equal(queueStateOf(desktop, new Date(2026, 11, 14, 4, 59).getTime()), null);
  assert.equal(queueStateOf(desktop, new Date(2026, 11, 15, 5, 30).getTime()), null, 'Tuesday is not Monday');
  const night = { id: 'x', name: 'x', enabled: true, disabledUntil: null, reason: '', invalid: undefined, maintenance: [{ day: 'Sun', time: '23:30', minutes: 120, reason: undefined }] };
  const after = queueStateOf(night, new Date(2026, 11, 14, 0, 45).getTime()); // Monday 00:45, the window began on Sunday
  assert.deepEqual([after.state, after.reason, after.until], ['maintenance', 'maintenance', new Date(2026, 11, 14, 1, 30).getTime()]);
});

test('queueStateOf: a disable that has expired reads as enabled, also when the file was written before it ended', () => {
  const snap = snapshot();
  assert.equal(queueStateOf(byId(snap, 'old'), AT), null, 'disabledUntil 2026-12-01 is past');
  assert.equal(queueStateOf(byId(snap, 'builder'), UNTIL - 1)?.state, 'disabled');
  assert.equal(queueStateOf(byId(snap, 'builder'), UNTIL), null, 'at the end: enabled');
  assert.equal(queueStateOf(byId(snap, 'builder'), UNTIL + 3_600_000), null);
  // an expired disable of a machine in a maintenance window is in maintenance, not disabled
  const both = { ...byId(snap, 'old'), maintenance: byId(snap, 'desktop').maintenance };
  assert.equal(queueStateOf(both, AT).state, 'maintenance');
});

test('queueStateOf: an invalid config wins over a disable and a window', () => {
  const m = { ...byId(snapshot(), 'builder'), invalid: 'Os is required', maintenance: byId(snapshot(), 'desktop').maintenance };
  assert.deepEqual(queueStateOf(m, AT), { state: 'invalid', reason: 'Os is required' });
});

test('cleanSnapshot: the machine map renames, a name that is no machine id is left out, another schema is no snapshot', () => {
  const raw = JSON.parse(fixture('mixed.json'));
  assert.deepEqual(cleanSnapshot(raw).machines.map((m) => m.id), ['desktop', 'builder', 'mini', 'laptop', 'old', 'mac']);
  const mapped = cleanSnapshot(raw, (n) => (n === 'builder' ? 'win-builder' : n === 'mini' ? 'Not An Id' : n));
  assert.deepEqual(mapped.machines.map((m) => m.id), ['desktop', 'win-builder', 'laptop', 'old', 'mac']);
  assert.equal(cleanSnapshot(JSON.parse(fixture('other-schema.json'))), null);
  for (const bad of [null, [], 'text', 4, {}, { schema: 'mq-machines/1' }, { schema: 'mq-machines/1', machines: 'x' }]) assert.equal(cleanSnapshot(bad), null, JSON.stringify(bad));
  const odd = cleanSnapshot({ schema: 'mq-machines/1', machines: [null, 5, { name: 7 }, { name: 'a', maintenance: [{ day: 'Funday', time: '25:00', minutes: 5 }, { day: 'Mon', time: '05:00', minutes: 90 }], disabledUntil: 'tomorrow', enabled: false, reason: 'r\u0007\n' }] });
  assert.equal(odd.machines.length, 1);
  assert.deepEqual([odd.machines[0].maintenance.length, odd.machines[0].disabledUntil, odd.machines[0].reason], [1, null, 'r'], 'a bad window and a bad time are dropped, control characters are cut');
});

test('normalizeSnapshot: bounded again for a custom collector', () => {
  const machines = Array.from({ length: 100 }, (_, i) => ({ id: `m${i}`, enabled: false, reason: 'x'.repeat(500) }));
  const out = normalizeSnapshot({ machines });
  assert.equal(out.machines.length, 64);
  assert.equal(out.machines[0].reason.length, 200);
  assert.equal(normalizeSnapshot({ machines: [{ id: 'Bad Id' }, { id: 'a' }, { id: 'a' }] }).machines.length, 1);
  assert.equal(normalizeSnapshot('x'), undefined);
  assert.equal(normalizeSnapshot({}), undefined);
});

// --- the collector

const ctx = () => ({ os: 'windows', machine: 'desktop', memory: {}, shared: {}, now: AT });
const out = (...lines) => [`now=${AT}`, ...lines].join('\n');

test('parse: machines.json is read from the @machines line; the journal result and notes are what they were', () => {
  const r = journal.parse(out(`@machines\t${fixture('mixed.json')}`), { dir: 'C:\\j' }, ctx());
  assert.deepEqual(r.queueMachines.machines.map((m) => m.id), ['desktop', 'builder', 'mini', 'laptop', 'old', 'mac']);
  assert.equal(r.notes, undefined, 'the snapshot is no skipped file');
  assert.deepEqual(r.journal.skipped, { unknownSchema: 0, bad: 0, big: 0, more: 0 });
  const mapped = journal.parse(out(`@machines\t${fixture('mixed.json')}`), { dir: 'C:\\j', machines: { builder: 'win-builder' } }, ctx());
  assert.ok(mapped.queueMachines.machines.some((m) => m.id === 'win-builder'));
});

test('parse: an absent, malformed or other-schema machines.json leaves the result exactly as it is without one', () => {
  const plain = journal.parse(out(), { dir: 'C:\\j' }, ctx());
  assert.equal('queueMachines' in plain, false);
  for (const text of [fixture('malformed.json'), fixture('other-schema.json'), '', 'null', '[]']) {
    const r = journal.parse(out(`@machines\t${text}`), { dir: 'C:\\j' }, ctx());
    assert.deepEqual(r, plain, `machines.json: ${text.slice(0, 30)}`);
  }
});

test('script: machines.json is read once beside the entries and is never listed as an entry', () => {
  const win = journal.script('windows', { dir: 'C:\\jobs' }, helpers);
  assert.match(win, /\$names -cne 'machines\.json'/);
  assert.match(win, /'machines\.json'\), 'Open', 'Read', 'ReadWrite,Delete'/);
  assert.doesNotMatch(win, /Set-Content|Out-File|Remove-Item|Move-Item|New-Item/);
  const sh = journal.script('linux', { dir: '/jobs' }, helpers);
  assert.match(sh, /grep -vx 'machines\\\.json'/);
  assert.match(sh, /wc -c < machines\.json/);
});

test('script: the POSIX script prints machines.json on its own line and leaves it out of the entries', { skip: process.platform === 'win32' }, () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'mm-queue-state-'));
  try {
    const entry = finished('20261214000000-1-abc');
    writeFileSync(path.join(dir, `${entry.id}.json`), JSON.stringify(entry));
    const run = () => journal.parseOutput(spawnSync('sh', ['-c', journal.script('linux', { dir }, helpers)], { encoding: 'utf8' }).stdout);
    assert.equal(run().machines, undefined, 'no machines.json: no line');
    writeFileSync(path.join(dir, 'machines.json'), fixture('mixed.json') + '\n');
    const r = run();
    assert.equal(r.machines, fixture('mixed.json'));
    assert.deepEqual(r.files.map((f) => f.name), [`${entry.id}.json`], 'not an entry');
    writeFileSync(path.join(dir, 'machines.json'), ' '.repeat(70 * 1024));
    assert.equal(run().machines, undefined, 'a file over 64 KB is not read');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- the poller

const ID_LIST = ['desktop', 'builder', 'mini', 'laptop', 'old', 'mac'];
function config() {
  return validateConfig({
    machines: ID_LIST.map((id) => ({ id, name: id, transport: 'local', os: 'windows', collectors: id === 'desktop' ? [{ id: 'job-journal', options: { dir: 'C:\\jobs' } }] : ['health'] })),
  }, registry).machines;
}
function runnerAnswering(journalText) {
  return async (machine, script) => {
    const nonce = /@@mm:(\w+):begin/.exec(script)[1];
    let text = '';
    for (const [, id] of script.matchAll(/@@mm:\w+:begin:([\w.-]+)@@/g)) {
      const body = id.startsWith('job-journal') ? journalText() : '';
      text += `@@mm:${nonce}:begin:${id}@@\n${body}\n@@mm:${nonce}:end:${id}@@\n`;
    }
    return { ok: true, stdout: text };
  };
}
async function polled(files, clock = { t: AT }) {
  let text = out(files === null ? '' : `@machines\t${files}`);
  const poller = new Poller(config(), registry, { now: () => clock.t, runner: runnerAnswering(() => text) });
  await poller.pollOnce(poller.machines[0]);
  return { poller, clock, answer: (next) => { text = out(next === null ? '' : `@machines\t${next}`); } };
}
const queueOf = (poller) => Object.fromEntries(poller.snapshot().map((m) => [m.id, m.queue]));

test('poller: each machine of machines.json gets its state; the file itself is not served', async () => {
  const { poller } = await polled(fixture('mixed.json'));
  assert.deepEqual(queueOf(poller), {
    desktop: { state: 'maintenance', reason: 'weekly restart', until: WINDOW_END },
    builder: { state: 'disabled', reason: 'rebuilding the toolchain', until: UNTIL },
    mini: { state: 'disabled', reason: 'moved to the other desk' },
    laptop: { state: 'invalid', reason: 'Root is required (the build root on the machine)' },
    old: undefined,
    mac: undefined,
  });
  const served = JSON.parse(JSON.stringify(poller.state()));
  assert.equal(JSON.stringify(served).includes('queueMachines'), false);
  assert.deepEqual(served.machines.find((m) => m.id === 'desktop').collectorErrors, {});
  assert.equal(served.machines.find((m) => m.id === 'desktop').notes.length, 0);
  assert.deepEqual(served.journal.sources.map((s) => [s.machine, s.ok, s.entries]), [['desktop', true, 0]]);
});

test('poller: a disable that ends between two polls reads as enabled at the monitor\'s clock', async () => {
  const { poller, clock } = await polled(fixture('mixed.json'));
  assert.equal(queueOf(poller).builder.state, 'disabled');
  clock.t = UNTIL + 1000; // no new poll: the same file, a later clock
  const later = queueOf(poller);
  assert.equal(later.builder, undefined);
  assert.equal(later.mini.state, 'disabled', 'no end: still disabled');
  assert.equal(later.desktop, undefined, 'a day and a half later the window is over');
});

test('poller: a machines.json that is absent, malformed or of another schema changes nothing', async () => {
  const plain = JSON.parse(JSON.stringify((await polled(null)).poller.snapshot()));
  for (const files of [null, fixture('malformed.json'), fixture('other-schema.json')]) {
    const { poller } = await polled(files);
    assert.deepEqual(queueOf(poller), { desktop: undefined, builder: undefined, mini: undefined, laptop: undefined, old: undefined, mac: undefined });
    assert.deepEqual(JSON.parse(JSON.stringify(poller.snapshot())), plain);
    assert.equal(poller.snapshot().some((m) => 'queue' in m), false);
  }
});

test('poller: the file going away brings the machines back to what the polls say', async () => {
  const { poller, clock, answer } = await polled(fixture('mixed.json'));
  assert.equal(queueOf(poller).builder.state, 'disabled');
  answer(null);
  clock.t += 10_000;
  await poller.pollOnce(poller.machines[0]);
  assert.equal(queueOf(poller).builder, undefined);
  answer(fixture('malformed.json'));
  clock.t += 10_000;
  await poller.pollOnce(poller.machines[0]);
  assert.equal(queueOf(poller).mini, undefined);
});

// --- the page

const T = 1_700_000_000_000;
const machine = (id, name, extra = {}) => ({ id, name, os: 'linux', transport: 'ssh', status: 'online', updatedAt: T - 1000, health: { cpu: { pct: 5, cores: 8 } }, jobs: [], ...extra });
const page = (machines) => normalizeState({ generatedAt: T, config: { version: 2, generation: 1 }, projects: [], machines });
const DISABLED = { state: 'disabled', reason: 'rebuilding', until: T + 86_400_000 };
const alertsOf = (state) => deriveAlerts(state, T).map((a) => a.key);

test('normalizeState: a machine\'s queue is kept when it is a state the page knows, else dropped', () => {
  const s = page([machine('a', 'A', { queue: DISABLED }), machine('b', 'B', { queue: { state: 'exploded', reason: 'x' } }), machine('c', 'C', { queue: 'disabled' }), machine('d', 'D')]);
  assert.deepEqual(s.machines.map((m) => m.queue?.state), ['disabled', undefined, undefined, undefined]);
  assert.equal(s.machines[0].queue.until, T + 86_400_000);
  assert.equal(fleetOf(s, T)[0].sched.state, 'disabled');
  assert.equal(fleetOf(s, T)[3].sched, null);
});

test('the status word: disabled and maintenance replace online/offline, paused wins, invalid is a warning and no status', () => {
  const s = page([
    machine('a', 'A', { queue: DISABLED, status: 'offline' }),
    machine('b', 'B', { queue: { state: 'maintenance', reason: 'weekly restart' } }),
    machine('c', 'C', { queue: { state: 'invalid', reason: 'Root is required' } }),
    machine('d', 'D', { queue: DISABLED, paused: true }),
    machine('e', 'E'),
  ]);
  assert.deepEqual(s.machines.map(shownStatus), ['disabled', 'maintenance', 'online', 'paused', 'online']);
  assert.deepEqual(s.machines.map(awayState), ['disabled', 'maintenance', '', 'disabled', '']);
});

test('queueLine: one line for the state', () => {
  assert.match(queueLine({ state: 'disabled', reason: 'rebuilding', until: T + 3_600_000 }, T), /^disabled until \S.*: rebuilding$/);
  assert.equal(queueLine({ state: 'disabled', reason: 'moved' }, T), 'disabled: moved');
  assert.match(queueLine({ state: 'maintenance', reason: 'weekly restart', until: T + 1_800_000 }, T), /^maintenance until \S+.*: weekly restart$/);
  assert.match(queueLine({ state: 'maintenance', reason: 'maintenance', until: T + 1_800_000 }, T), /^maintenance until [^:]*\d\d?:\d\d[^:]*$/, 'the default reason is not said twice');
  assert.equal(queueLine({ state: 'invalid', reason: 'Root is required' }, T), 'invalid config: Root is required');
  assert.equal(queueLine(null), '');
});

test('alerts: a disabled machine that is down raises no machine-down alert; the same machine enabled does', () => {
  const down = { status: 'offline', updatedAt: T - 600_000, error: 'ssh: timed out' };
  assert.deepEqual(alertsOf(page([machine('b', 'Beta', down)])), ['machine:b']);
  for (const queue of [DISABLED, { state: 'maintenance', reason: 'weekly restart', until: T + 600_000 }]) {
    const s = page([machine('b', 'Beta', { ...down, queue })]);
    assert.deepEqual(alertsOf(s), [], queue.state);
    assert.equal(lanesOf(s, T)[0].down, false, 'the lede does not say "Beta is not answering"');
    assert.match(lanesOf(s, T)[0].sched, /^(disabled|maintenance) until /);
  }
  // the machine row says why it is quiet
  const row = buildList(page([machine('b', 'Beta', { ...down, queue: DISABLED })]), T).rows.find((r) => r.key === 'machines:machine:b');
  assert.equal(row.state, 'disabled');
  assert.match(row.sub, /disabled until .*: rebuilding/);
  // a disabled machine that is degraded raises nothing either
  assert.deepEqual(alertsOf(page([machine('b', 'Beta', { status: 'degraded', error: 'slow', queue: DISABLED })])), []);
});

test('alerts: an invalid config is a warning with the scheduler\'s reason, and the machine keeps its own status', () => {
  const s = page([machine('c', 'Gamma', { queue: { state: 'invalid', reason: 'Root is required (the build root on the machine)' } })]);
  const rows = deriveAlerts(s, T);
  assert.deepEqual(rows.map((r) => [r.key, r.title, r.sev, r.target]), [['queue:c', 'Gamma: machine config invalid', 'warning', 'machine:c']]);
  assert.match(rows[0].sub, /Root is required/);
  assert.equal(shownStatus(s.machines[0]), 'online');
  assert.match(buildList(s, T).rows.find((r) => r.key === 'machines:machine:c').sub, /invalid config: Root is required/);
});

test('alerts: a disabled or maintenance machine is no idle capacity, an enabled idle one is', () => {
  const s = page([machine('a', 'A'), machine('b', 'B', { queue: DISABLED }), machine('c', 'C', { queue: { state: 'maintenance', reason: 'restart', until: T + 1000 } }), machine('d', 'D', { queue: { state: 'invalid', reason: 'x' } })]);
  assert.deepEqual(idleCapacity([], s.machines, T).map((c) => c.id), ['a', 'd'], 'an invalid config does not stop the machine from answering');
  assert.deepEqual(idleOf(s, T).map((c) => c.id), ['a', 'd']);
});

test('alerts: no offline event and no bad mood while the scheduler has the machine disabled; they come back when it is enabled', () => {
  const up = page([machine('b', 'Beta')]);
  const feed = (queue) => {
    const f = createFeed();
    f.step(up);
    return f.step(page([machine('b', 'Beta', { status: 'offline', error: 'ssh: timed out', ...(queue ? { queue } : {}) })]));
  };
  assert.deepEqual(feed(null).map((e) => e.type), ['offline']);
  assert.deepEqual(feed(DISABLED).map((e) => e.type), []);
  assert.deepEqual(feed({ state: 'maintenance', reason: 'restart', until: T + 1 }).map((e) => e.type), []);
  const down = page([machine('b', 'Beta', { status: 'offline', queue: DISABLED })]);
  assert.equal(mood(down, new Set(['b']), T), 'ok');
  assert.equal(mood(page([machine('b', 'Beta', { status: 'offline' })]), new Set(['b']), T), 'bad');
  // back online after being disabled and down: no "back online" event for an offline event that was never raised
  const f = createFeed();
  f.step(page([machine('b', 'Beta', { status: 'offline', queue: DISABLED })]));
  assert.deepEqual(f.step(page([machine('b', 'Beta')])).map((e) => e.type), []);
});
