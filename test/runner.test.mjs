import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { run } from '../src/runner.mjs';
import { combine } from '../src/script.mjs';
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
  assert.ok(Date.now() - started < 2500, `took ${Date.now() - started} ms`);
  assert.equal(r.ok, false);
  assert.match(r.error, /timed out after 1 s/);
  const sleeper = Number(r.stdout.trim());
  assert.ok(sleeper > 1, 'the job pid was read before the timeout');
  assert.equal(await gone(sleeper), true, 'the background process is gone');
});

test('local Windows: a timeout frees the poll at once and the process tree is gone', { skip: !isWindows && 'Windows only' }, async () => {
  const started = Date.now();
  // powershell prints its pid, then starts a child powershell that sleeps: taskkill /t must take both.
  const script = '$PID; $c = Start-Process -PassThru -NoNewWindow powershell -ArgumentList "-NoProfile","-Command","Start-Sleep 30"; $c.Id; Start-Sleep 30';
  const r = await run(localWindows(4000), script);
  assert.ok(Date.now() - started < 9000, `took ${Date.now() - started} ms`);
  assert.equal(r.ok, false);
  assert.match(r.error, /timed out after 4 s/);
  const pids = r.stdout.split(/\r?\n/).map((l) => Number(l.trim())).filter((n) => n > 4);
  assert.equal(pids.length, 2, `two pids expected, got: ${r.stdout}`);
  for (const pid of pids) assert.equal(await gone(pid), true, `pid ${pid} is gone`);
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
