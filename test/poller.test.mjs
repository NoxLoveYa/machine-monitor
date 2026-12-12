import test from 'node:test';
import assert from 'node:assert/strict';
import { loadCollectors } from '../src/collectors.mjs';
import { validateConfig } from '../src/config.mjs';
import { Poller } from '../src/poller.mjs';
import { normalizeResult } from '../src/normalize.mjs';
import { commandFor } from '../src/runner.mjs';
import { gunzipSync } from 'node:zlib';
import { randomBytes } from 'node:crypto';

const { registry } = await loadCollectors();
const WINDOWS_HEALTH = '{"cpu":10,"cores":4,"memTotal":8000,"memFree":2000,"disks":[],"battery":null,"plan":"Balanced","uptimeSec":5}';
const PROCS = ['100\t1\tcargo.exe\t5.00\t1000\t60\tC:\\tools\\cargo.exe\tcargo build --release', '101\t100\trustc.exe\t4.00\t2000\t50\tC:\\tools\\rustc.exe\trustc'].join('\n');

// A runner that answers the sections the script asks for, with the nonce it finds in the script.
function fakeRunner(answers, calls = []) {
  return async (machine, script) => {
    calls.push(script);
    if (answers.fail) return { ok: false, stdout: '', error: answers.fail };
    const nonce = /@@mm:(\w+):begin/.exec(script)[1];
    let out = '';
    // A section id is "<collector id>.<position>" (or "_procs"); answers are given by the full id or by the collector id.
    for (const [, id] of script.matchAll(/@@mm:\w+:begin:([\w.-]+)@@/g)) {
      const collector = id.replace(/\.\d+$/, '');
      if (answers.skip?.includes(id) || answers.skip?.includes(collector)) continue;
      out += `@@mm:${nonce}:begin:${id}@@\n${answers.sections[id] ?? answers.sections[collector] ?? ''}\n@@mm:${nonce}:end:${id}@@\n`;
    }
    return { ok: true, stdout: out };
  };
}

function config(extra = {}) {
  return validateConfig({
    machines: [{ id: 'box', name: 'Box', transport: 'local', os: 'windows', collectors: ['health', 'processes', { id: 'flag-file', options: { path: 'C:\\flag' } }], ...extra }],
  }, registry).machines;
}

test('one combined call per poll: the sections of all collectors, and the data of each lands in the machine', async () => {
  const calls = [];
  const sections = { _procs: PROCS, health: WINDOWS_HEALTH, 'flag-file': 'present\nnightly run' };
  const poller = new Poller(config(), registry, { runner: fakeRunner({ sections }, calls) });
  await poller.pollOnce(poller.machines[0]);
  assert.equal(calls.length, 1);
  const [s] = poller.snapshot();
  assert.equal(s.status, 'online');
  assert.equal(s.health.cpu.pct, 10);
  assert.equal(s.jobs[0].label, 'cargo build');
  assert.equal(s.jobs[0].children, 1);
  assert.equal(s.notes[0].value, 'present');
  assert.equal(s.notes[0].detail, 'nightly run');
  assert.deepEqual(s.collectorErrors, {});
});

test('a section that is missing marks only that collector, the rest stay', async () => {
  const sections = { _procs: PROCS, health: WINDOWS_HEALTH };
  const poller = new Poller(config(), registry, { runner: fakeRunner({ sections, skip: ['flag-file'] }) });
  await poller.pollOnce(poller.machines[0]);
  const [s] = poller.snapshot();
  assert.equal(s.status, 'online');
  assert.deepEqual(s.collectorErrors, { 'flag-file': 'no data' });
  assert.equal(s.health.cpu.pct, 10);
});

test('a failing machine goes offline and keeps its last good data; it recovers', async () => {
  const good = { sections: { _procs: PROCS, health: WINDOWS_HEALTH, 'flag-file': 'absent' } };
  let answers = good;
  const poller = new Poller(config(), registry, { runner: (m, s) => fakeRunner(answers)(m, s) });
  const m = poller.machines[0];
  await poller.pollOnce(m);
  const firstUpdate = poller.snapshot()[0].updatedAt;
  answers = { fail: 'timed out after 8 s' };
  await poller.pollOnce(m);
  const [off] = poller.snapshot();
  assert.equal(off.status, 'offline');
  assert.equal(off.error, 'timed out after 8 s');
  assert.equal(off.health.cpu.pct, 10, 'last good data is kept');
  assert.equal(off.updatedAt, firstUpdate);
  answers = good;
  await poller.pollOnce(m);
  assert.equal(poller.snapshot()[0].status, 'online');
  assert.equal(poller.snapshot()[0].error, null);
});

test('one slow or failing machine does not stall another', async () => {
  const machines = validateConfig({
    machines: [
      { id: 'slow', transport: 'local', os: 'windows', collectors: ['health'] },
      { id: 'fast', transport: 'local', os: 'windows', collectors: ['health'] },
    ],
  }, registry).machines;
  let release;
  const gate = new Promise((r) => (release = r));
  const runner = async (machine, script) => {
    if (machine.id === 'slow') await gate;
    return fakeRunner({ sections: { health: WINDOWS_HEALTH } })(machine, script);
  };
  const poller = new Poller(machines, registry, { runner });
  const slow = poller.pollOnce(poller.machines[0]);
  await poller.pollOnce(poller.machines[1]);
  assert.equal(poller.snapshot()[1].status, 'online');
  assert.equal(poller.snapshot()[0].status, 'connecting');
  release();
  await slow;
  assert.equal(poller.snapshot()[0].status, 'online');
});

test('a paused machine is never polled; collectors with an interval are not re-run on every poll', async () => {
  const calls = [];
  const [m] = config({ paused: true });
  const poller = new Poller([m], registry, { runner: fakeRunner({ sections: {} }, calls) });
  poller.start();
  poller.stop();
  assert.equal(calls.length, 0);
  assert.equal(poller.snapshot()[0].status, 'paused');

  let clock = 1_000_000;
  const heavyCalls = [];
  const heavy = validateConfig({
    machines: [{ id: 'h', transport: 'local', os: 'windows', collectors: [{ id: 'health' }, { id: 'openchamber-heavy', options: { node: 'C:\\n.exe', script: 'C:\\h.cjs' } }] }],
  }, registry).machines;
  const p2 = new Poller(heavy, registry, { runner: fakeRunner({ sections: { health: WINDOWS_HEALTH, 'openchamber-heavy': 'No heavy runs.' } }, heavyCalls), now: () => clock });
  await p2.pollOnce(p2.machines[0]);
  clock += 1000;
  await p2.pollOnce(p2.machines[0]);
  assert.match(heavyCalls[0], /begin:openchamber-heavy/);
  assert.doesNotMatch(heavyCalls[1], /begin:openchamber-heavy/, 'heavy runs at most every 4 s');
  assert.equal(p2.snapshot()[0].queues.length, 1, 'its last result is kept between runs');
  clock += 4000;
  await p2.pollOnce(p2.machines[0]);
  assert.match(heavyCalls[2], /begin:openchamber-heavy/);
});

test('two entries of the same collector on one machine keep their own sections and values', async () => {
  const machines = validateConfig({
    machines: [{ id: 'box', transport: 'local', os: 'windows', collectors: [{ id: 'flag-file', options: { path: 'C:\\flag-a', label: 'A' } }, { id: 'flag-file', options: { path: 'C:\\flag-b', label: 'B' } }] }],
  }, registry).machines;
  const calls = [];
  const sections = { 'flag-file.0': 'present\nnightly run', 'flag-file.1': 'absent' };
  const poller = new Poller(machines, registry, { runner: fakeRunner({ sections }, calls) });
  await poller.pollOnce(poller.machines[0]);
  assert.match(calls[0], /begin:flag-file\.0@@/);
  assert.match(calls[0], /begin:flag-file\.1@@/);
  const [s] = poller.snapshot();
  assert.deepEqual(s.notes.map((n) => [n.label, n.value, n.detail]), [['A', 'present', 'nightly run'], ['B', 'absent', undefined]]);
  // A missing section is reported for the right entry.
  const p2 = new Poller(machines, registry, { runner: fakeRunner({ sections, skip: ['flag-file.1'] }) });
  await p2.pollOnce(p2.machines[0]);
  assert.deepEqual(p2.snapshot()[0].collectorErrors, { 'flag-file.1': 'no data' });
  assert.deepEqual(p2.snapshot()[0].notes.map((n) => n.label), ['A']);
});

test('a runner that throws, or a loop body that fails, does not stop the machine: it shows offline and polls again', async () => {
  const answers = { sections: { _procs: PROCS, health: WINDOWS_HEALTH, 'flag-file': 'absent' } };
  const nextTick = () => new Promise((r) => setImmediate(r));
  // The runner throws or rejects: pollOnce turns that into an offline machine.
  let mode = 'throw';
  const runner = (m, s) => {
    if (mode === 'throw') throw new TypeError('spawn exploded');
    if (mode === 'reject') return Promise.reject(new Error('and rejected'));
    return fakeRunner(answers)(m, s);
  };
  const poller = new Poller(config(), registry, { runner, sleep: nextTick });
  const m = poller.machines[0];
  await poller.pollOnce(m);
  assert.deepEqual([poller.snapshot()[0].status, poller.snapshot()[0].error], ['offline', 'spawn exploded']);
  mode = 'reject';
  await poller.pollOnce(m);
  assert.equal(poller.snapshot()[0].error, 'and rejected');
  mode = 'ok';
  await poller.pollOnce(m);
  assert.equal(poller.snapshot()[0].status, 'online');

  // Something unexpected inside pollOnce is caught by the loop, which goes on polling.
  const looped = new Poller(config(), registry, { runner, sleep: nextTick });
  let polls = 0;
  let second;
  const reached = new Promise((r) => (second = r));
  looped.pollOnce = async () => {
    if (++polls === 1) throw new ReferenceError('Cannot access timer before initialization');
    second();
  };
  looped.start();
  await reached;
  looped.stop();
  assert.deepEqual([looped.snapshot()[0].status, looped.snapshot()[0].error], ['offline', 'Cannot access timer before initialization']);
});

test('a timeout that still produced sections shows "degraded" with the reason, not a silent "online"; the next good poll clears it', async () => {
  const good = { sections: { _procs: PROCS, health: WINDOWS_HEALTH, 'flag-file': 'absent' } };
  let timedOut = true;
  const poller = new Poller(config(), registry, {
    runner: async (m, s) => {
      const r = await fakeRunner(good)(m, s);
      return timedOut ? { ...r, ok: false, error: 'timed out after 8 s' } : r;
    },
  });
  await poller.pollOnce(poller.machines[0]);
  const [s] = poller.snapshot();
  assert.equal(s.status, 'degraded');
  assert.equal(s.error, 'timed out after 8 s');
  assert.equal(s.health.cpu.pct, 10, 'the partial data is still shown');
  timedOut = false;
  await poller.pollOnce(poller.machines[0]);
  assert.equal(poller.snapshot()[0].status, 'online');
  assert.equal(poller.snapshot()[0].error, null);
});

test('a job without an id keeps the same id from poll to poll', async () => {
  const noId = { jobs: [{ kind: 'build', label: 'make' }, { kind: 'build', label: 'make' }, { kind: 'test', label: 'make' }] };
  const a = normalizeResult(noId, 'box').jobs.map((j) => j.id);
  const b = normalizeResult(noId, 'box').jobs.map((j) => j.id);
  assert.deepEqual(a, b);
  assert.equal(new Set(a).size, 3, 'two equal jobs still get two rows');
  assert.notEqual(normalizeResult(noId, 'other').jobs[0].id, a[0], 'the machine is part of the id');
  assert.equal(normalizeResult({ jobs: [{ id: 'mine', label: 'x' }] }).jobs[0].id, 'mine');
});

test('a collector that throws while parsing is isolated', async () => {
  const sections = { _procs: PROCS, health: 'garbage', 'flag-file': 'absent' };
  const poller = new Poller(config(), registry, { runner: fakeRunner({ sections }) });
  await poller.pollOnce(poller.machines[0]);
  const [s] = poller.snapshot();
  assert.equal(s.status, 'online');
  assert.match(s.collectorErrors.health, /no data/);
  assert.equal(s.notes[0].value, 'absent');
});

test('a non-zero exit with only some sections back (ssh dropped) shows "degraded" with ssh\'s reason; with every section back it stays online', async () => {
  const good = { sections: { _procs: PROCS, health: WINDOWS_HEALTH, 'flag-file': 'absent' } };
  let mode = 'dropped';
  const poller = new Poller(config(), registry, {
    runner: async (m, s) => {
      const r = await fakeRunner(mode === 'dropped' ? { ...good, skip: ['flag-file'] } : good)(m, s);
      return { ...r, code: 255, error: 'Connection reset by peer' };
    },
  });
  await poller.pollOnce(poller.machines[0]);
  const [s] = poller.snapshot();
  assert.deepEqual([s.status, s.error], ['degraded', 'Connection reset by peer']);
  assert.equal(s.health.cpu.pct, 10, 'the sections that arrived are shown');
  mode = 'complete';
  await poller.pollOnce(poller.machines[0]);
  assert.deepEqual([poller.snapshot()[0].status, poller.snapshot()[0].error], ['online', null]);
});

test('Windows over ssh: a collector with a script far past the old 8191 character limit keeps the machine online, the whole script delivered', async () => {
  const noise = randomBytes(9000).toString('base64');
  const big = { id: 'big', title: 'Big', os: ['windows'], script: () => `$x='${noise}'; $x.Length`, parse: (text) => ({ notes: [{ id: 'len', label: 'Length', value: text.trim() }] }) };
  const reg = new Map([...registry, ['big', { mod: big }]]);
  const machines = validateConfig({ machines: [{ id: 'win', transport: 'ssh', os: 'windows', ssh: { host: 'h.example' }, collectors: ['health', 'big'] }] }, reg).machines;
  // The fake remote receives exactly what ssh would: the command line and stdin. It answers from the script it was sent.
  const runner = async (machine, script) => {
    const { args, stdin } = commandFor(machine, script);
    assert.ok(args.at(-1).length < 1200, 'the command line stays a small fixed stub');
    const sent = gunzipSync(Buffer.from(stdin.trim(), 'base64')).toString('utf8');
    assert.ok(sent.includes(noise), 'the whole script is delivered');
    const nonce = /@@mm:(\w+):begin/.exec(sent)[1];
    const answer = { health: WINDOWS_HEALTH, 'big.1': String(noise.length) };
    let out = '';
    for (const [, id] of sent.matchAll(/@@mm:\w+:begin:([\w.-]+)@@/g)) out += `@@mm:${nonce}:begin:${id}@@\n${answer[id] ?? answer[id.replace(/\.\d+$/, '')] ?? ''}\n@@mm:${nonce}:end:${id}@@\n`;
    return { ok: true, code: 0, stdout: out };
  };
  const poller = new Poller(machines, reg, { runner });
  await poller.pollOnce(poller.machines[0]);
  const [s] = poller.snapshot();
  assert.deepEqual([s.status, s.error, s.collectorErrors], ['online', null, {}]);
  assert.equal(s.notes.find((n) => n.label === 'Length').value, String(noise.length));
});