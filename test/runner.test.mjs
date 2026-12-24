import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { run, killAll, killTree } from '../src/runner.mjs';
import { gzipSync } from 'node:zlib';
import { combine, newNonce, remotePlan, splitFrames, splitSections, streamPlan, streamScript, stubCommand } from '../src/script.mjs';
import { systemExecutable } from '../src/executables.mjs';
import * as heavy from '../collectors/openchamber-heavy.mjs';
import { helpers } from '../src/quote.mjs';

const isWindows = process.platform === 'win32';
const localLinux = (timeoutMs = 5000) => ({ id: 'here', transport: 'local', os: 'linux', timeoutMs });
const localWindows = (timeoutMs = 20000) => ({ id: 'here', transport: 'local', os: 'windows', timeoutMs });

// Is a process still running? (A zombie that only waits to be reaped counts as gone.)
function alive(pid) {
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
}

// Waits (polling, with a generous limit) until the process is gone.
async function gone(pid, limitMs = 10000) {
  const end = Date.now() + limitMs;
  while (alive(pid)) {
    if (Date.now() > end) return false;
    await new Promise((r) => setTimeout(r, 50));
  }
  return true;
}

test('a command that cannot be started resolves { ok: false } instead of crashing the server', async () => {
  // A NUL byte makes spawn() throw at once, before any timer exists.
  const r = await run(localLinux(), 'a\0b');
  assert.equal(r.ok, false);
  assert.match(r.error, /cannot start/);
  const missing = await run({ id: 'x', transport: 'ssh', os: 'linux', timeoutMs: 5000, sshPath: path.join(os.tmpdir(), 'no-such-ssh-program'), ssh: { host: 'h.example' } }, 'echo');
  assert.equal(missing.ok, false);
  assert.match(missing.error, /not found/);
});

test('local Linux/macOS: a timeout frees the poll at once and kills the shell and what it started', { skip: isWindows && 'POSIX only' }, async () => {
  const started = Date.now();
  // The child writes the pid of its background job, then waits for it. `sleep` keeps the pipes open after the shell is killed.
  const r = await run(localLinux(1000), 'sleep 30 & echo $!; wait');
  assert.ok(Date.now() - started < 15000, `took ${Date.now() - started} ms (it must not wait for the 30 s sleep)`);
  assert.equal(r.ok, false);
  assert.match(r.error, /timed out after 1 s/);
  const sleeper = Number(r.stdout.trim());
  assert.ok(sleeper > 1, 'the job pid was read before the timeout');
  assert.equal(await gone(sleeper), true, 'the background process is gone');
});

test('local Windows: a timeout frees the poll at once and the process tree is gone', { skip: !isWindows && 'Windows only' }, async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'mm-run-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const started = path.join(dir, 'started');
  // The poll's clock stands until the test moves it: powershell can take as long as it likes to start, however loaded the machine.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  // powershell prints its pid, then starts a child powershell that sleeps: taskkill /t must take both.
  const script = `$PID; $c = Start-Process -PassThru -NoNewWindow powershell -ArgumentList "-NoProfile","-Command","Start-Sleep 90"; $c.Id; Set-Content -LiteralPath '${started}' x; Start-Sleep 90`;
  let settled = false;
  const pending = run(localWindows(4000), script).finally(() => (settled = true));
  // a look more after the file is there: by then what was written to the pipe before it has been read
  for (let seen = 0; seen < 2 && !settled; seen += existsSync(started)) await new Promise((resolve) => { const i = setInterval(() => resolve(clearInterval(i)), 50); });
  t.mock.timers.tick(3999);
  await new Promise(setImmediate);
  assert.equal(settled, false, 'not before its time');
  t.mock.timers.tick(1);
  await new Promise(setImmediate);
  assert.equal(settled, true, 'at once: it does not wait for what keeps the pipes open');
  t.mock.timers.reset();
  const r = await pending;
  assert.equal(r.ok, false);
  assert.match(r.error, /timed out after 4 s/);
  const pids = r.stdout.split(/\r?\n/).map((l) => Number(l.trim())).filter((n) => n > 4);
  assert.equal(pids.length, 2, `two pids expected, got: ${r.stdout}`);
  for (const pid of pids) assert.equal(await gone(pid), true, `pid ${pid} is gone`);
});

test('an aborted signal ends the poll at once with { ok: false }, before and during the run', { skip: isWindows && 'POSIX only (the Windows variant is below)' }, async () => {
  const before = new AbortController();
  before.abort();
  const never = await run(localLinux(), 'echo hi', { signal: before.signal });
  assert.deepEqual([never.ok, never.error, never.stdout], [false, 'aborted', ''], 'an aborted signal spawns nothing');
  const during = new AbortController();
  const started = Date.now();
  const pending = run(localLinux(30000), 'sleep 30; echo late', { signal: during.signal }); // the shell is spawned: abort at once
  during.abort();
  const r = await pending;
  assert.equal(r.ok, false);
  assert.equal(r.error, 'aborted');
  assert.ok(Date.now() - started < 15000, 'it did not wait for the 30 s timeout');
});

test('local Windows: an abort frees the poll at once and its process is killed', { skip: !isWindows && 'Windows only' }, async () => {
  const controller = new AbortController();
  const started = Date.now();
  const pending = run(localWindows(60000), 'Start-Sleep 30', { signal: controller.signal });
  controller.abort();
  const r = await pending;
  assert.deepEqual([r.ok, r.error], [false, 'aborted']);
  assert.ok(Date.now() - started < 15000, 'it did not wait for the 60 s timeout');
});

test('local Windows: a successful run returns the output and the exit code', { skip: !isWindows && 'Windows only' }, async () => {
  const r = await run(localWindows(), 'Write-Output hello');
  assert.deepEqual([r.ok, r.code, r.stdout.trim()], [true, 0, 'hello']);
});

test('local Windows: the heavy helper sees ELECTRON_RUN_AS_NODE and the next section does not', { skip: !isWindows && 'Windows only' }, async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'mm-heavy-'));
  try {
    const helper = path.join(dir, 'heavy.cjs');
    writeFileSync(helper, 'console.log("helper sees " + process.env.ELECTRON_RUN_AS_NODE + " " + process.argv[2]);');
    const first = heavy.script('windows', { node: process.execPath, script: helper }, helpers);
    const second = '"next section sees [" + $env:ELECTRON_RUN_AS_NODE + "]"';
    const r = await run(localWindows(), combine('windows', [{ id: 'openchamber-heavy.0', script: first }, { id: 'later.1', script: second }], 'abc123'));
    assert.match(r.stdout, /helper sees 1 status/);
    assert.match(r.stdout, /next section sees \[\]/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Polls until fn() returns something truthy (generous limit, no fixed sleep).
async function waitFor(fn, limitMs = 20000) {
  const end = Date.now() + limitMs;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('waitFor: timed out');
    await new Promise((r) => setTimeout(r, 50));
  }
}

const readPids = (file) => () => {
  try {
    const pids = readFileSync(file, 'utf8').split(/\r?\n/).map((l) => Number(l.trim())).filter((n) => n > 4);
    return pids.length ? pids : null;
  } catch {
    return null;
  }
};

test('killAll (Ctrl+C / SIGTERM of the monitor) ends a running poll and what it started, on Linux/macOS', { skip: isWindows && 'POSIX only' }, async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'mm-killall-'));
  try {
    const file = path.join(dir, 'pid');
    const poll = run(localLinux(30000), `sleep 30 & echo $! > '${file}'; wait`);
    const [sleeper] = await waitFor(readPids(file));
    assert.equal(alive(sleeper), true);
    killAll();
    const r = await poll;
    assert.notEqual(r.error, undefined, 'the poll ended without its output');
    assert.equal(await gone(sleeper), true, 'the background process is gone');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('killAll (Ctrl+C / SIGTERM of the monitor) ends a running poll and its process tree, on Windows', { skip: !isWindows && 'Windows only' }, async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'mm-killall-'));
  try {
    const file = path.join(dir, 'pids');
    const script = `$c = Start-Process -PassThru -NoNewWindow powershell -ArgumentList "-NoProfile","-Command","Start-Sleep 30"; Set-Content -LiteralPath '${file}' -Value $PID,$c.Id; Start-Sleep 30`;
    const started = Date.now();
    const poll = run(localWindows(60000), script);
    const pids = await waitFor(() => {
      const p = readPids(file)();
      return p && p.length === 2 ? p : null;
    });
    killAll();
    await poll;
    assert.ok(Date.now() - started < 40000, 'the poll did not wait for the sleep');
    for (const pid of pids) assert.equal(await gone(pid), true, `pid ${pid} is gone`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('killTree leaves a process alone that has already exited and closed its output (its pid may be reused)', async () => {
  const real = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore', detached: !isWindows, windowsHide: true });
  try {
    const stale = { pid: real.pid, exitCode: 0, stdout: { destroyed: true }, kill: (sig) => real.kill(sig) };
    killTree(stale);
    // Give a kill that was wrongly sent time to arrive (taskkill is asynchronous).
    await new Promise((r) => setTimeout(r, 1000));
    assert.equal(alive(real.pid), true, 'not killed');
    killTree({ pid: real.pid, exitCode: null, stdout: { destroyed: false }, kill: (sig) => real.kill(sig) });
    assert.equal(await gone(real.pid), true, 'a running one is killed');
  } finally {
    real.kill('SIGKILL');
  }
});

// What the remote machine does with a ssh command: cmd.exe /c <command>, with the plan's stdin.
function runWindowsRemote(plan, limitMs = 60000, { silentStdin = false } = {}) {
  return new Promise((resolve) => {
    const started = Date.now();
    const cmd = path.join(process.env.SystemRoot, 'System32', 'cmd.exe');
    const child = spawn(cmd, ['/d', '/s', '/c', plan.command], { windowsVerbatimArguments: true, windowsHide: true });
    let stdout = '';
    let err = '';
    child.stderr.on('data', (d) => (err += d));
    const guard = setTimeout(() => execFileSync(systemExecutable('taskkill'), ['/pid', String(child.pid), '/t', '/f'], { stdio: 'ignore' }), limitMs);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d) => (stdout += d));
    child.stdin.on('error', () => {});
    if (!silentStdin) child.stdin.end(plan.stdin); // silentStdin: the stdin of a stalled sshd, open and empty
    child.on('close', (code) => {
      clearTimeout(guard);
      resolve({ code, stdout, err: err.replace(/<Objs[\s\S]*?<\/Objs>/g, ''), ms: Date.now() - started });
    });
  });
}

test('Windows over ssh (cmd /c, PowerShell 5.1): a script far beyond the 8191 character limit arrives whole through stdin', { skip: !isWindows && 'Windows only' }, async () => {
  // Random base64 does not compress: the command line could never hold this.
  const noise = randomBytes(9000).toString('base64');
  assert.ok(noise.length > 8191);
  const accents = 'éü€ ok'; // non-ASCII text must survive the gzip and UTF-8 round trip
  const script = combine('windows', [{ id: 'big.0', script: `$x='${noise}'\n$x.Length\n$x.Substring(0,12)\n'${accents}'` }], 'abcdef012345');
  const plan = remotePlan('windows', script, 8000);
  assert.ok(plan.command.length < 1300);
  const r = await runWindowsRemote(plan);
  assert.equal(r.code, 0, r.stdout + r.err);
  assert.deepEqual(splitSections(r.stdout, 'abcdef012345')['big.0'], { text: `${noise.length}\n${noise.slice(0, 12)}\n${accents}`, complete: true });
});

test('Windows over ssh (cmd /c, PowerShell 5.1): the stub ends itself when its stdin line never arrives', { skip: !isWindows && 'Windows only' }, async () => {
  // timeout 1000 -> read bound 3 + 10 = 13 s; the guard (taskkill of the tree) is at 40 s
  const r = await runWindowsRemote(remotePlan('windows', "'never'", 1000), 40000, { silentStdin: true });
  assert.ok(r.ms >= 10000 && r.ms < 30000, `took ${r.ms} ms: ended by the stub's own bound, not by the guard`);
  assert.doesNotMatch(r.stdout, /never/);
});

test('Windows over ssh (cmd /c, PowerShell 5.1): the stub is disarmed by the read: a script that outlives the read bound still runs to its end', { skip: !isWindows && 'Windows only' }, async () => {
  // read bound 2 s, the script sleeps 5 s: a watchdog that stayed armed would end the process at 2 s
  const plan = { command: stubCommand(2), stdin: `${gzipSync(Buffer.from("Start-Sleep 5; 'alive'", 'utf8')).toString('base64')}\n` };
  const r = await runWindowsRemote(plan, 60000);
  assert.equal(r.code, 0, r.stdout + r.err);
  assert.match(r.stdout, /alive/);
  assert.ok(r.ms >= 5000, `took ${r.ms} ms`);
});

// A session whose stdin handle is held open by something else never sees the end of file: it must still end by itself.
function startWindowsSession(script) {
  const plan = streamPlan('windows', script);
  const cmd = path.join(process.env.SystemRoot, 'System32', 'cmd.exe');
  const child = spawn(cmd, ['/d', '/s', '/c', plan.command], { windowsVerbatimArguments: true, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
  child.stdin.on('error', () => {});
  child.stdin.write(plan.stdin); // and stays open
  return child;
}

// Resolves true when the process exits, false after limitMs.
const exitsWithin = (child, limitMs) => new Promise((resolve) => {
  const guard = setTimeout(() => resolve(false), limitMs);
  child.on('exit', () => {
    clearTimeout(guard);
    resolve(true);
  });
});

const killWindowsTree = (child) => {
  if (child.exitCode === null) execFileSync(systemExecutable('taskkill'), ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true, stdio: 'ignore' });
};

test('Windows session (cmd /c): the process ends when the reader of its standard output is gone, though standard input stays open', { skip: !isWindows && 'Windows only' }, async () => {
  const nonce = newNonce();
  const child = startWindowsSession(streamScript('windows', [{ id: 'a.0', script: '"A"', every: [1] }], 1000, nonce));
  const exited = exitsWithin(child, 40000);
  try {
    await new Promise((resolve) => {
      let buffer = '';
      child.stdout.on('data', (d) => {
        buffer += d;
        if (splitFrames(buffer, nonce).frames.length) resolve();
      });
    });
    child.stdout.destroy(); // the reader goes, standard input is still held open
    assert.equal(await exited, true, 'the process ended within 40 s of the failed write of a frame marker');
  } finally {
    killWindowsTree(child);
  }
});

test('Windows session (cmd /c): the process ends by itself after its maximum lifetime, standard input still open', { skip: !isWindows && 'Windows only' }, async () => {
  const nonce = newNonce();
  const child = startWindowsSession(streamScript('windows', [{ id: 'a.0', script: '"A"', every: [1] }], 1000, nonce, 8000, 4));
  child.stdout.resume();
  const started = Date.now();
  try {
    assert.equal(await exitsWithin(child, 40000), true, 'the process ended within 40 s though standard input and output stayed open');
    assert.ok(Date.now() - started >= 4000, 'not before its lifetime of 4 s');
  } finally {
    killWindowsTree(child);
  }
});

test('Windows over ssh (cmd /c, PowerShell 5.1): the watchdog ends a remote command that outlives its timeout', { skip: !isWindows && 'Windows only' }, async () => {
  const r = await runWindowsRemote(remotePlan('windows', "'start'\nStart-Sleep 60\n'never'", 1000));
  assert.ok(r.ms < 30000, `took ${r.ms} ms, not the 60 s of the sleep`);
  assert.match(r.stdout, /start/);
  assert.doesNotMatch(r.stdout, /never/);
  // A command that finishes in time still ends at once and exits 0 (the watchdog thread does not hold the process).
  const ok = await runWindowsRemote(remotePlan('windows', "'fine'", 20000));
  assert.deepEqual([ok.code, ok.stdout.trim()], [0, 'fine']);
  assert.ok(ok.ms < 15000, `took ${ok.ms} ms`);
});
