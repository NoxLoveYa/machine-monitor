import test from 'node:test';
import assert from 'node:assert/strict';
import { loadCollectors } from '../src/collectors.mjs';
import { validateConfig } from '../src/config.mjs';
import { Poller } from '../src/poller.mjs';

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
    for (const [, id] of script.matchAll(/@@mm:\w+:begin:([\w-]+)@@/g)) {
      if (answers.skip?.includes(id)) continue;
      out += `@@mm:${nonce}:begin:${id}@@\n${answers.sections[id] ?? ''}\n@@mm:${nonce}:end:${id}@@\n`;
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

test('a collector that throws while parsing is isolated', async () => {
  const sections = { _procs: PROCS, health: 'garbage', 'flag-file': 'absent' };
  const poller = new Poller(config(), registry, { runner: fakeRunner({ sections }) });
  await poller.pollOnce(poller.machines[0]);
  const [s] = poller.snapshot();
  assert.equal(s.status, 'online');
  assert.match(s.collectorErrors.health, /no data/);
  assert.equal(s.notes[0].value, 'absent');
});
