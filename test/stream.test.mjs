// Persistent sessions: the loop script, the frames, the reconnect, and how many ssh logins a machine costs (the audit's 733 in 30 min).

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadCollectors } from '../src/collectors.mjs';
import { validateConfig } from '../src/config.mjs';
import { Poller } from '../src/poller.mjs';
import { systemExecutable } from '../src/executables.mjs';
import { killAll, stream } from '../src/runner.mjs';
import { frameMarker, localCommand, newNonce, splitFrames, splitSections, streamPlan, streamScript } from '../src/script.mjs';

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
  assert.match(text, /\$i=0;\$t=\[Diagnostics\.Stopwatch\]::StartNew\(\)\nwhile\(\$t\.Elapsed\.TotalSeconds -lt 3600\)\{\n/, 'a session lives 1 h at most');
  assert.match(text, /if\(\(\$i % 4\) -eq 0\)\{/);
  assert.match(text, /\$mw=\$false;try\{Add-Type /, 'the WriteFile type is compiled once, before the loop');
  assert.match(
    text,
    /GetBytes\('@@mm:n0nce:frame@@'\+\[char\]10\);\$n=0;if\(!\[M\.W\]::WriteFile\([^\n]*\{taskkill \/pid \$PID \/t \/f\}\}else\{\[Console\]::Out\.WriteLine\('@@mm:n0nce:frame@@'\)[^\n]*\n\$i\+\+\nStart-Sleep -Seconds 15\n\}\n\[Environment\]::Exit\(0\)\n$/,
    'a failed write of the frame marker ends the process tree',
  );
  assert.match(streamScript('windows', [{ id: 'a.0', script: '"A"', every: [1] }], 15000, 'n0nce', 8000, 90), /-lt 90\)\{/);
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

// --- no process is left behind: a stand-in for ssh that starts a child and prints nothing, ended by an abort, by killAll and by Poller.stop.
// The stand-in is a node script, started through the `spawn` option of stream(): the same tests run on POSIX (process group) and on
// Windows (taskkill /t), where a script cannot be started as a program.

const STAND_IN = [
  "const { spawn } = require('node:child_process');",
  "const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });",
  "require('node:fs').writeFileSync(process.argv[2], process.pid + '\\n' + child.pid + '\\n');",
  'setInterval(() => {}, 1000);',
].join('\n');

// The stand-in writes its own pid and its child's. Returns { machine, pids(), spawn, cleanup }.
function fakeSsh() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'mm-stream-'));
  const pidFile = path.join(dir, 'pids');
  const program = path.join(dir, 'ssh.cjs');
  writeFileSync(program, STAND_IN);
  const pids = () => {
    try {
      const list = readFileSync(pidFile, 'utf8').split('\n').map((l) => Number(l.trim())).filter((n) => n > 4);
      return list.length === 2 ? list : null;
    } catch {
      return null;
    }
  };
  const start = (file, args, options) => spawn(process.execPath, [program, pidFile], options);
  const machine = { id: 'far', transport: 'ssh', os: 'linux', timeoutMs: 20000, ssh: { host: 'far.example' } };
  return { machine, pids, spawn: start, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

const alive = (pid) => {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  if (isWindows) return true;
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

test('a persistent ssh session: an abort ends the ssh process and what it started', async () => {
  const fake = fakeSsh();
  try {
    const ctl = new AbortController();
    const done = stream(fake.machine, { script: 'true', nonce: 'zz', intervalMs: 1000 }, { signal: ctl.signal, spawn: fake.spawn });
    const pids = await until(fake.pids, 'the fake ssh to start');
    assert.ok(pids.every(alive));
    ctl.abort();
    assert.equal((await done).error, 'aborted');
    await allGone(pids);
  } finally {
    fake.cleanup();
  }
});

test('a persistent ssh session: killAll (the monitor quits) ends the ssh process and what it started', async () => {
  const fake = fakeSsh();
  try {
    const done = stream(fake.machine, { script: 'true', nonce: 'zz', intervalMs: 1000 }, { spawn: fake.spawn });
    const pids = await until(fake.pids, 'the fake ssh to start');
    assert.ok(pids.every(alive));
    killAll();
    await done;
    await allGone(pids);
  } finally {
    fake.cleanup();
  }
});

test('a persistent ssh session that hangs is ended by the stall time: no ssh process stays', async () => {
  const fake = fakeSsh();
  try {
    const hung = { ...fake.machine, timeoutMs: 300 };
    const done = stream(hung, { script: 'true', nonce: 'zz', intervalMs: 100 }, { spawn: fake.spawn });
    const pids = await until(fake.pids, 'the fake ssh to start');
    assert.match((await done).error, /^no answer in/);
    await allGone(pids);
  } finally {
    fake.cleanup();
  }
});

test('Poller.stop() ends the persistent session of every machine, and the loops end', async () => {
  const fake = fakeSsh();
  try {
    const [machine] = validateConfig({ machines: [{ id: 'far', name: 'Far', os: 'linux', ssh: { host: 'far.example' }, persistent: true, collectors: ['health'] }] }, registry).machines;
    const poller = new Poller([machine], registry, { streamer: (m, plan, options) => stream(m, plan, { ...options, spawn: fake.spawn }) });
    const loops = Promise.all(poller.machines.map((m) => poller.run(m)));
    const pids = await until(fake.pids, 'the fake ssh to start');
    poller.stop();
    await loops;
    await allGone(pids);
  } finally {
    fake.cleanup();
  }
});

// --- the loop's own bound: a section that hangs after the reader is gone

// The processes of a process group, as [pid, args]: the session's own group (it is started detached, so its pid is the group's).
const groupMembers = (pgid) =>
  execFileSync('ps', ['-A', '-o', 'pid=,pgid=,args='], { encoding: 'utf8' })
    .split('\n')
    .map((l) => l.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/))
    .filter((m) => m && Number(m[2]) === pgid)
    .map((m) => [Number(m[1]), m[3]]);

// Polls until `done()` holds or `ms` have passed (an event to wait on, not a fixed sleep).
const pollUntil = async (done, ms) => {
  const end = Date.now() + ms;
  while (!done() && Date.now() < end) await new Promise((r) => setTimeout(r, 25));
  return done();
};

test('R6: a POSIX session whose reader is gone ends by itself when the frame watchdog fires, though a section hangs', { skip: isWindows && 'POSIX only' }, async () => {
  const nonce = newNonce();
  const timeoutMs = 1000; // the watchdog of a frame: 1 s + 2 s
  const watchdog = 3;
  const script = streamScript('linux', [{ id: 'a.0', script: 'if [ "$i" -ge 1 ]; then sleep 30; fi; echo A', every: [1] }], 1000, nonce, timeoutMs);
  assert.match(script, new RegExp(`while :; do\\n\\( sleep ${watchdog} & s=\\$!; trap 'kill \\$s 2>/dev/null; exit 0' TERM; wait \\$s; kill -KILL 0 \\) >/dev/null 2>&1 & w=\\$!\\n`), 'a watchdog at the top of every frame');
  assert.match(script, /\nkill \$w 2>\/dev\/null\nprintf '%s\\n' '@@mm:\w+:frame@@' \|\| exit 0\n/, 'cancelled before the frame marker');
  const child = spawn('/bin/sh', ['-c', script], { stdio: ['ignore', 'pipe', 'ignore'], detached: true });
  try {
    await new Promise((resolve) => {
      let buffer = '';
      child.stdout.on('data', (d) => {
        buffer += d;
        const s = splitFrames(buffer, nonce);
        if (s.frames.length && s.rest.includes(':begin:a.0@@')) resolve(); // frame 1 is inside its hung section now
      });
    });
    child.stdout.destroy(); // the stall timer killed ssh and sshd closed the read end
    const closed = Date.now();
    const gone = new Promise((resolve) => child.on('exit', () => resolve(Date.now() - closed)));
    const late = new Promise((resolve) => setTimeout(() => resolve(Infinity), (watchdog + 10) * 1000));
    const took = await Promise.race([gone, late]);
    assert.ok(took <= (watchdog + 1) * 1000, `the loop ended ${took} ms after the reader closed (the watchdog is ${watchdog} s)`);
    // before the cleanup below: the watchdog took the whole group with it, no child (the hung section's sleep, a watchdog's) is left
    assert.ok(await pollUntil(() => groupMembers(child.pid).length === 0, 2000), `left in the session's group: ${JSON.stringify(groupMembers(child.pid))}`);
  } finally {
    try {
      process.kill(-child.pid, 'SIGKILL'); // our own process group, by pid
    } catch {
      /* already gone */
    }
  }
});

test('the frame watchdog is cancelled when its frame is done: the session outlives the watchdog time', { skip: isWindows && 'POSIX only' }, async () => {
  const nonce = newNonce();
  const script = streamScript('linux', [{ id: 'a.0', script: 'echo A', every: [1] }], 1000, nonce, 1000); // the watchdog fires 3 s into a frame
  const ctl = new AbortController();
  let frames = 0;
  let enough;
  const five = new Promise((r) => (enough = r));
  const done = stream({ id: 'x', transport: 'local', os: 'linux', timeoutMs: 1000 }, { script, nonce, intervalMs: 1000 }, {
    signal: ctl.signal,
    onFrame: () => {
      if (++frames === 5) enough();
    },
  });
  await five; // 4 s of frames: past the 3 s of one watchdog
  ctl.abort();
  assert.equal((await done).error, 'aborted', 'the session ended by the abort, not by a watchdog');
});

test('the frame watchdog leaves no sleep behind: after healthy frames the session holds only its own pause between frames', { skip: isWindows && 'POSIX only' }, async () => {
  const nonce = newNonce();
  const timeoutMs = 20000; // the watchdog's sleep is 22 s: a left-over one outlives the test
  const script = streamScript('linux', [{ id: 'a.0', script: 'echo A', every: [1] }], 1000, nonce, timeoutMs);
  const child = spawn('/bin/sh', ['-c', script], { stdio: ['ignore', 'pipe', 'ignore'], detached: true });
  try {
    let buffer = '';
    await new Promise((resolve) => {
      child.stdout.on('data', (d) => {
        buffer += d;
        if (splitFrames(buffer, nonce).frames.length >= 4) resolve();
      });
    });
    const watchdogs = () => groupMembers(child.pid).filter(([, args]) => /^sleep 22\b/.test(args));
    assert.ok(await pollUntil(() => watchdogs().length === 0, 2000), `a watchdog's sleep is left after 4 frames: ${JSON.stringify(groupMembers(child.pid))}`);
  } finally {
    try {
      process.kill(-child.pid, 'SIGKILL'); // our own process group, by pid
    } catch {
      /* already gone */
    }
  }
});

test('splitFrames: the marker counts only as a whole line, as in splitSections', () => {
  const mark = frameMarker('ab12');
  const inside = splitFrames(`echo ${mark}\nreal\n${mark}\nrest`, 'ab12');
  assert.deepEqual(inside.frames, [`echo ${mark}\nreal\n`], 'the same text in the middle of a line is no frame end');
  assert.equal(inside.rest, 'rest');
  assert.deepEqual(splitFrames(`x${mark}\n`, 'ab12'), { frames: [], rest: `x${mark}\n` });
  assert.deepEqual(splitFrames(`${mark}\nnext`, 'ab12'), { frames: [''], rest: 'next' }, 'a marker at the very start is a frame (an empty one)');
  assert.deepEqual(splitFrames(`a\n${mark}`, 'ab12'), { frames: [], rest: `a\n${mark}` }, 'a marker without its line end is not complete yet');
});

// --- Windows: the loop ends when the connection goes, whatever the main thread is doing. Runs in the real PowerShell of the host.

test('the Windows loop ends when its standard input closes, in a hung section too', { skip: !isWindows && 'Windows only' }, async () => {
  const nonce = newNonce();
  const script = streamScript('windows', [{ id: 'a.0', script: 'if ($i -ge 1) { Start-Sleep 60 }; "A"', every: [1] }], 1000, nonce, 2000);
  const { file, args } = localCommand('windows', script);
  const child = spawn(file, args, { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
  const exited = new Promise((resolve) => child.on('exit', () => resolve(true)));
  try {
    await new Promise((resolve) => {
      let buffer = '';
      child.stdout.on('data', (d) => {
        buffer += d;
        const s = splitFrames(buffer, nonce);
        if (s.frames.length && s.rest.includes(':begin:a.0@@')) resolve(); // the second frame is inside its 60 s section
      });
    });
    child.stdin.end(); // the connection closes: the end of standard input is the signal
    const took = await Promise.race([exited, new Promise((resolve) => setTimeout(() => resolve(false), 30000))]);
    assert.equal(took, true, 'the script ended within 30 s of the end of standard input, though a section was still sleeping');
  } finally {
    if (child.exitCode === null) execFileSync(systemExecutable('taskkill'), ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true, stdio: 'ignore' });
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
  // the machine pane says "one session" from this field of /api/state (the snapshot is what the server serves)
  assert.deepEqual([before, byDefault, persistent].map((r) => r.snapshot.persistent), [false, false, true]);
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
  assert.deepEqual(seen[0], { status: 'offline', error: 'connection lost: Connection reset', ms: 15000 }, 'a session that lived is reopened after one interval');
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

// --- the audit's mediums and lows of the persistent session

test('M3: a host that accepts the login and drops it after one frame is not logged in to every interval: fewer than 40 logins in 30 minutes', async () => {
  const w = world(1_000_000 + 30 * MIN);
  const waits = [];
  w.poller = new Poller(laptop({ persistent: true }), registry, {
    now: w.now,
    runner: w.runner,
    streamer: async (machine, { script, nonce }, { onFrame }) => {
      w.logins++;
      onFrame(`${answer(script, nonce)}${frameMarker(nonce)}\n`); // one frame, then the link is cut at once
      await new Promise((r) => setImmediate(r));
      return { frames: 1, error: 'Connection reset by peer' };
    },
    sleep: async (ms) => {
      waits.push(ms);
      await w.sleep(ms);
    },
  });
  await w.poller.run(w.poller.machines[0]);
  assert.ok(w.logins < 40, `${w.logins} logins in 30 minutes (360 at one a 5 s)`);
  assert.deepEqual(waits.slice(0, 5), [15000, 30000, 60000, 60000, 60000], 'a frame or two is no proof of a healthy session: the backoff grows as for a machine that cannot be reached');
  assert.equal(w.poller.snapshot()[0].error, 'connection lost: Connection reset by peer');
});

test('M3: a session that lived three intervals resets the backoff; the reopen waits one interval, never less', async () => {
  const w = world(1_000_000 + 30 * MIN);
  const waits = [];
  let n = 0;
  w.poller = new Poller(laptop({ persistent: true }), registry, {
    now: w.now,
    runner: w.runner,
    streamer: async (machine, { script, nonce, intervalMs }, { onFrame }) => {
      w.logins++;
      const lived = [0, 0, 3, 2][n++] ?? 0; // two short sessions, a healthy one, a short one
      for (let i = 0; i < lived; i++) {
        w.t += intervalMs;
        onFrame(`${answer(script, nonce)}${frameMarker(nonce)}\n`);
        await new Promise((r) => setImmediate(r));
      }
      return { frames: lived, error: 'Connection reset' };
    },
    sleep: async (ms) => {
      waits.push(ms);
      await w.sleep(ms);
    },
  });
  await w.poller.run(w.poller.machines[0]);
  assert.deepEqual(waits.slice(0, 5), [15000, 30000, 15000, 15000, 30000], 'short, short, then three intervals alive: back to one interval; then short ones count again from one');
});

// The frames of a fake session: `sections` is { id: text }, printed as a machine would.
const frameOf = (nonce, sections) => `${Object.entries(sections).map(([id, text]) => `@@mm:${nonce}:begin:${id}@@\n${text}\n@@mm:${nonce}:end:${id}@@\n`).join('')}${frameMarker(nonce)}\n`;
const tick = () => new Promise((r) => setImmediate(r));

test('L1: a frame with no section in it is a heartbeat: the machine stays online with its data', async () => {
  const w = world(1_000_000 + 2 * MIN);
  const seen = [];
  w.poller = new Poller(laptop({ persistent: true }), registry, {
    now: w.now,
    sleep: w.sleep,
    streamer: async (machine, { nonce }, { onFrame }) => {
      onFrame(frameOf(nonce, { 'health.0': HEALTH }));
      await tick();
      w.t += 15000;
      onFrame(frameOf(nonce, {})); // nothing was due in this frame
      await tick();
      const m = w.poller.machines[0];
      seen.push({ status: m.status, error: m.error, updatedAt: m.updatedAt, cpu: m.view.health.cpu.pct });
      w.poller.retire(m);
      return { frames: 2, error: 'done' };
    },
  });
  await w.poller.streamLoop(w.poller.machines[0]);
  assert.deepEqual(seen, [{ status: 'online', error: null, updatedAt: 1_000_000 + 15000, cpu: 10 }], 'no flap to "offline: no data"; the heartbeat says the data is as current as it was');
});

// The process snapshot of a Windows machine (os of laptop()): its own clock on the first line, then a row per process.
const procsText = (now, cpuSec) => `now=${now}\n${[4242, 4, 'cargo.exe', cpuSec.toFixed(2), 1048576, 1000, 'C:\\tools\\cargo.exe', 'cargo build'].join('\t')}\n`;

test('L2: a collector that only reads the shared process snapshot is not run in a frame that has none', async () => {
  const w = world(1_000_000 + 5 * MIN);
  w.poller = new Poller(laptop({ persistent: true, collectors: ['health', { id: 'top', intervalMs: 45000 }] }), registry, {
    now: w.now,
    sleep: w.sleep,
    streamer: async (machine, { nonce }, { onFrame }) => {
      onFrame(frameOf(nonce, { 'health.0': HEALTH, _procs: procsText(1_700_000_000_000, 100) }));
      await tick();
      w.t += 60_000; // a late frame: the time says `top` is due, but this frame has no snapshot
      onFrame(frameOf(nonce, { 'health.0': HEALTH }));
      await tick();
      w.poller.retire(w.poller.machines[0]);
      return { frames: 2, error: 'done' };
    },
  });
  await w.poller.streamLoop(w.poller.machines[0]);
  const [s] = w.poller.snapshot();
  assert.deepEqual(s.collectorErrors, {}, 'no "no process snapshot" error');
  assert.equal(s.notes.find((n) => n.id === 'top').items[0].label, 'cargo', 'the last answer of `top` stays');
});

test('L2: CPU% is a change over the machine\'s own clock: a burst of frames does not inflate or flatten it', async () => {
  const w = world(1_000_000 + 5 * MIN);
  w.poller = new Poller(laptop({ persistent: true, collectors: ['health', 'top'] }), registry, {
    now: w.now,
    sleep: w.sleep,
    streamer: async (machine, { nonce }, { onFrame }) => {
      // both frames reach the monitor at the same instant (a stalled link that catches up); the machine took them 10 s apart
      onFrame(frameOf(nonce, { 'health.0': HEALTH, _procs: procsText(1_700_000_000_000, 100) }));
      onFrame(frameOf(nonce, { 'health.0': HEALTH, _procs: procsText(1_700_000_010_000, 105) }));
      await tick();
      w.poller.retire(w.poller.machines[0]);
      return { frames: 2, error: 'done' };
    },
  });
  await w.poller.streamLoop(w.poller.machines[0]);
  assert.equal(w.poller.snapshot()[0].notes.find((n) => n.id === 'top').items[0].value, '50%', '5 CPU seconds in the 10 s the machine measured');
});
