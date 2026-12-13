// Persistent sessions: the loop script, the frames, the reconnect, and how many ssh logins a machine costs (the audit's 733 in 30 min).

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadCollectors } from '../src/collectors.mjs';
import { validateConfig } from '../src/config.mjs';
import { Poller } from '../src/poller.mjs';
import { killAll, stream } from '../src/runner.mjs';
import { frameMarker, newNonce, splitFrames, splitSections, streamPlan, streamScript } from '../src/script.mjs';

const { registry } = await loadCollectors();
const isWindows = process.platform === 'win32';
const HEALTH = '{"cpu":10,"cores":4,"memTotal":8000,"memFree":2000,"disks":[],"battery":null,"plan":"Balanced","uptimeSec":5}';
const MIN = 60_000;

test('splitFrames: complete frames out, the unfinished tail stays, CRLF counts', () => {
  const mark = frameMarker('ab12');
  const a = splitFrames(`one\n${mark}\ntwo\r\n${mark}\r\nthr`, 'ab12');
  assert.deepEqual(a.frames, ['one\n', 'two\r\n']);
  assert.equal(a.rest, 'thr');
  assert.deepEqual(splitFrames('no marker yet', 'ab12'), { frames: [], rest: 'no marker yet' });
  assert.deepEqual(splitFrames(`x\n@@mm:other:frame@@\n`, 'ab12').frames, [], 'another session’s marker is no frame');
});

test('streamScript (POSIX): a loop with a guard per section, the frame marker, a write that ends the loop, the sleep', () => {
  const text = streamScript('linux', [{ id: 'health.0', script: 'echo H', every: [1] }, { id: 'gpu.1', script: 'echo G', every: [3] }, { id: '_procs', script: 'echo P', every: [1, 3] }], 15000, 'n0nce');
  assert.match(text, /^i=0\nwhile :; do\n/);
  assert.match(text, /if \[ \$\(\(i % 3\)\) -eq 0 \]; then/);
  assert.match(text, /if \[ \$\(\(i % 1\)\) -eq 0 \] \|\| \[ \$\(\(i % 3\)\) -eq 0 \]; then/, 'a shared section runs when any of its users is due');
  assert.match(text, /printf '%s\\n' '@@mm:n0nce:frame@@' \|\| exit 0/);
  assert.match(text, /\nsleep 15\ndone\n$/);
});

test('streamScript (Windows): the loop, the guards, the frame marker, a runspace that ends the process when stdin ends', () => {
  const text = streamScript('windows', [{ id: 'health.0', script: '"H"', every: [1] }, { id: 'gpu.1', script: '"G"', every: [4] }], 15000, 'n0nce');
  assert.match(text, /\$w=\[PowerShell\]::Create\(\);\$null=\$w\.AddScript\('\[void\]\[Console\]::In\.Read\(\);taskkill/);
  assert.match(text, /\$i=0\nwhile\(\$true\)\{\n/);
  assert.match(text, /if\(\(\$i % 4\) -eq 0\)\{/);
  assert.match(text, /'@@mm:n0nce:frame@@'\n\[Console\]::Out\.Flush\(\)\n\$i\+\+\nStart-Sleep -Seconds 15\n\}\n$/);
  const plan = streamPlan('windows', text);
  assert.equal(plan.keepStdin, true, 'standard input stays open: its end is the signal to stop');
  assert.match(plan.command, /^powershell /);
  assert.equal(streamPlan('linux', text).keepStdin, false);
});

// --- the real session, on a local POSIX shell

test('a session prints a frame per interval, and a section with a larger k comes only in every k-th frame', { skip: isWindows && 'POSIX only' }, async () => {
  const nonce = newNonce();
  const script = streamScript('linux', [{ id: 'a.0', script: 'echo A', every: [1] }, { id: 'b.1', script: 'echo B', every: [2] }], 1000, nonce);
  const ctl = new AbortController();
  const frames = [];
  let enough;
  const three = new Promise((r) => (enough = r));
  const done = stream({ id: 'x', transport: 'local', os: 'linux', timeoutMs: 5000 }, { script, nonce, intervalMs: 1000 }, {
    signal: ctl.signal,
    onFrame: (text) => {
      frames.push(Object.fromEntries(Object.entries(splitSections(text, nonce)).map(([id, s]) => [id, s.complete ? s.text : null])));
      if (frames.length === 3) enough();
    },
  });
  await three;
  ctl.abort();
  const res = await done;
  assert.deepEqual(frames, [{ 'a.0': 'A', 'b.1': 'B' }, { 'a.0': 'A' }, { 'a.0': 'A', 'b.1': 'B' }]);
  assert.equal(res.error, 'aborted');
  assert.ok(res.frames >= 3);
});

test('a session that never prints a frame ends by itself when the stall time has passed', { skip: isWindows && 'POSIX only' }, async () => {
  const res = await stream({ id: 'x', transport: 'local', os: 'linux', timeoutMs: 1000 }, { script: 'sleep 30', nonce: 'zz', intervalMs: 100 }, { onFrame: () => assert.fail('no frame') });
  assert.match(res.error, /^no answer in 1 s/);
  assert.equal(res.frames, 0);
});

test('a session whose process ends reports why, and an aborted signal ends it before it starts', { skip: isWindows && 'POSIX only' }, async () => {
  const ended = await stream({ id: 'x', transport: 'local', os: 'linux', timeoutMs: 5000 }, { script: 'echo boom >&2; exit 3', nonce: 'zz', intervalMs: 1000 });
  assert.equal(ended.code, 3);
  assert.equal(ended.error, 'boom');
  const ctl = new AbortController();
  ctl.abort();
  assert.equal((await stream({ id: 'x', transport: 'local', os: 'linux', timeoutMs: 5000 }, { script: 'sleep 30', nonce: 'zz', intervalMs: 1000 }, { signal: ctl.signal })).error, 'aborted');
});

// --- no process is left behind: a fake ssh program that starts a child and prints nothing, ended by an abort, by killAll and by Poller.stop

// The fake ssh writes its own pid and its child's, then waits for the child. Returns { machine, pids(), cleanup }.
function fakeSsh() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'mm-stream-'));
  const pidFile = path.join(dir, 'pids');
  const program = path.join(dir, 'ssh');
  writeFileSync(program, `#!/bin/sh\necho $$ > '${pidFile}'\nsleep 60 &\necho $! >> '${pidFile}'\nwait\n`, { mode: 0o755 });
  const pids = () => {
    try {
      const list = readFileSync(pidFile, 'utf8').split('\n').map((l) => Number(l.trim())).filter((n) => n > 4);
      return list.length === 2 ? list : null;
    } catch {
      return null;
    }
  };
  const machine = { id: 'far', transport: 'ssh', os: 'linux', timeoutMs: 20000, sshPath: program, ssh: { host: 'far.example' } };
  return { machine, pids, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

const alive = (pid) => {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  try {
    return !/^Z/.test(execFileSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).trim());
  } catch {
    return false;
  }
};

// Polls `check` until it returns something truthy (an event to wait on, with a generous limit).
async function until(check, what, limitMs = 15000) {
  const end = Date.now() + limitMs;
  for (;;) {
    const v = check();
    if (v) return v;
    if (Date.now() > end) assert.fail(`${what} did not happen in ${limitMs} ms`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

const allGone = (pids) => until(() => pids.every((p) => !alive(p)), `the processes ${pids.join(', ')} to end`);

test('a persistent ssh session: an abort ends the ssh process and what it started', { skip: isWindows && 'POSIX only' }, async () => {
  const fake = fakeSsh();
  try {
    const ctl = new AbortController();
    const done = stream(fake.machine, { script: 'true', nonce: 'zz', intervalMs: 1000 }, { signal: ctl.signal });
    const pids = await until(fake.pids, 'the fake ssh to start');
    assert.ok(pids.every(alive));
    ctl.abort();
    assert.equal((await done).error, 'aborted');
    await allGone(pids);
  } finally {
    fake.cleanup();
  }
});

test('a persistent ssh session: killAll (the monitor quits) ends the ssh process and what it started', { skip: isWindows && 'POSIX only' }, async () => {
  const fake = fakeSsh();
  try {
    const done = stream(fake.machine, { script: 'true', nonce: 'zz', intervalMs: 1000 });
    const pids = await until(fake.pids, 'the fake ssh to start');
    killAll();
    await done;
    await allGone(pids);
  } finally {
    fake.cleanup();
  }
});

test('a persistent ssh session that hangs is ended by the stall time: no ssh process stays', { skip: isWindows && 'POSIX only' }, async () => {
  const fake = fakeSsh();
  try {
    const hung = { ...fake.machine, timeoutMs: 300 };
    const done = stream(hung, { script: 'true', nonce: 'zz', intervalMs: 100 });
    const pids = await until(fake.pids, 'the fake ssh to start');
    assert.match((await done).error, /^no answer in/);
    await allGone(pids);
  } finally {
    fake.cleanup();
  }
});

test('Poller.stop() ends the persistent session of every machine, and the loops end', { skip: isWindows && 'POSIX only' }, async () => {
  const fake = fakeSsh();
  try {
    const [machine] = validateConfig({ machines: [{ id: 'far', name: 'Far', os: 'linux', ssh: { host: 'far.example' }, persistent: true, collectors: ['health'] }], sshPath: fake.machine.sshPath }, registry).machines;
    assert.equal(machine.sshPath, fake.machine.sshPath);
    const poller = new Poller([machine], registry);
    const loops = Promise.all(poller.machines.map((m) => poller.run(m)));
    const pids = await until(fake.pids, 'the fake ssh to start');
    poller.stop();
    await loops;
    await allGone(pids);
  } finally {
    fake.cleanup();
  }
});

// --- the poller on a fake transport and a fake clock: how many ssh logins in 30 minutes

// The sections a script asks for, answered the way a machine would.
const answer = (script, nonce) =>
  [...script.matchAll(/@@mm:\w+:begin:([\w.-]+)@@/g)]
    .map(([, id]) => `@@mm:${nonce}:begin:${id}@@\n${id === '_procs' ? '' : id.startsWith('health') ? HEALTH : ''}\n@@mm:${nonce}:end:${id}@@\n`)
    .join('');

function laptop(extra = {}) {
  return validateConfig({ machines: [{ id: 'laptop', name: 'Laptop', os: 'windows', ssh: { host: 'laptop.example', user: 'tester' }, collectors: ['health', 'processes'], ...extra }] }, registry).machines;
}

// A clock that only the poller's sleeps and the fake session move; the poller is stopped when it passes `end`.
function world(end) {
  const w = { t: 1_000_000, end, logins: 0, poller: null };
  w.now = () => w.t;
  w.sleep = async (ms) => {
    w.t += ms;
    if (w.t >= w.end) w.poller.stop();
  };
  w.runner = async (machine, script) => {
    w.logins++;
    const nonce = /@@mm:(\w+):begin/.exec(script)[1];
    return { ok: true, stdout: answer(script, nonce) };
  };
  // dropAfter: frames before the link is cut (Infinity: never)
  w.streamer = (dropAfter = Infinity) => async (machine, { script, nonce, intervalMs }, { onFrame }) => {
    w.logins++;
    let frames = 0;
    while (w.t + intervalMs < w.end && frames < dropAfter) {
      w.t += intervalMs;
      onFrame(`${answer(script, nonce)}${frameMarker(nonce)}\n`);
      frames++;
      await new Promise((r) => setImmediate(r));
    }
    if (frames < dropAfter) {
      // the half hour is over: the monitor stops, and that ends the session
      w.t = w.end;
      w.poller.stop();
      return { frames, error: 'aborted' };
    }
    return { frames, error: 'Connection reset' };
  };
  return w;
}

async function loginsOver30Minutes(machines, { persistent = false, dropAfter } = {}) {
  const w = world(1_000_000 + 30 * MIN);
  w.poller = new Poller(machines, registry, { now: w.now, sleep: w.sleep, runner: w.runner, streamer: w.streamer(dropAfter) });
  await Promise.all(w.poller.machines.map((m) => w.poller.run(m)));
  assert.equal(machines[0].persistent === true, persistent);
  return { logins: w.logins, snapshot: w.poller.snapshot()[0] };
}

test('ssh logins in 30 minutes: 360 at the old 5 s, 120 at the new 15 s default, 1 with a persistent session', async () => {
  const before = await loginsOver30Minutes(laptop({ intervalMs: 5000 }));
  const byDefault = await loginsOver30Minutes(laptop());
  const persistent = await loginsOver30Minutes(laptop({ persistent: true }), { persistent: true });
  assert.equal(before.logins, 360, 'the old default: a login every 5 s');
  assert.equal(byDefault.logins, 120, 'the default for ssh machines is 15 s now');
  assert.equal(persistent.logins, 1, 'one login for the whole half hour');
  for (const r of [before, byDefault, persistent]) assert.equal(r.snapshot.health.cpu.pct, 10, 'the data arrives the same way');
});

test('a persistent session that drops is reopened: two logins for one drop, and the machine shows the loss meanwhile', async () => {
  const w = world(1_000_000 + 30 * MIN);
  const seen = [];
  w.poller = new Poller(laptop({ persistent: true }), registry, {
    now: w.now,
    runner: w.runner,
    streamer: w.streamer(80),
    sleep: async (ms) => {
      seen.push({ status: w.poller.machines[0].status, error: w.poller.machines[0].error, ms });
      await w.sleep(ms);
    },
  });
  await w.poller.run(w.poller.machines[0]);
  assert.equal(w.logins, 2, '80 frames (20 minutes), a drop, a new session for the rest');
  assert.deepEqual(seen[0], { status: 'offline', error: 'connection lost: Connection reset', ms: 1000 }, 'a link that carried frames is reopened after a second');
});

test('a machine that cannot be reached backs off: 15 s, 30 s, 60 s, then once a minute', async () => {
  const w = world(1_000_000 + 30 * MIN);
  const waits = [];
  w.poller = new Poller(laptop({ persistent: true }), registry, {
    now: w.now,
    runner: w.runner,
    streamer: async () => {
      w.logins++;
      return { frames: 0, error: 'Connection timed out' };
    },
    sleep: async (ms) => {
      waits.push(ms);
      await w.sleep(ms);
    },
  });
  await w.poller.run(w.poller.machines[0]);
  assert.deepEqual(waits.slice(0, 5), [15000, 30000, 60000, 60000, 60000]);
  assert.ok(w.logins < 35, `${w.logins} tries in 30 minutes, not 360`);
  assert.equal(w.poller.snapshot()[0].error, 'cannot connect: Connection timed out');
});

test('a section that is not in a frame does not clear the collector: only the due ones are parsed', async () => {
  const w = world(1_000_000 + 2 * MIN);
  const machines = laptop({ persistent: true, collectors: [{ id: 'health', intervalMs: 5000 }, { id: 'flag-file', options: { path: 'C:\\flag' }, intervalMs: 60000 }] });
  w.poller = new Poller(machines, registry, {
    now: w.now,
    sleep: w.sleep,
    streamer: async (machine, { script, nonce, intervalMs }, { onFrame }) => {
      const only = (id) => `@@mm:${nonce}:begin:${id}@@\n${id === 'health.0' ? HEALTH : 'present\nnote'}\n@@mm:${nonce}:end:${id}@@\n`;
      onFrame(`${only('health.0')}${only('flag-file.1')}${frameMarker(nonce)}\n`);
      await new Promise((r) => setImmediate(r));
      onFrame(`${only('health.0')}${frameMarker(nonce)}\n`); // the flag file is not due in this frame
      await new Promise((r) => setImmediate(r));
      w.poller.retire(w.poller.machines[0]); // ends the loop after this session
      return { frames: 2, error: 'done' };
    },
  });
  await w.poller.streamLoop(w.poller.machines[0]);
  const [s] = w.poller.snapshot();
  assert.equal(s.notes[0].value, 'present', 'the last answer of the slow collector stays');
  assert.deepEqual(s.collectorErrors, {});
});
