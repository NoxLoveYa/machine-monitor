// `machine-monitor engine` as the app runs it: a child process with JSON lines on stdin and stdout.

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadCollectors } from '../src/collectors.mjs';
import { validateConfig } from '../src/config.mjs';
import { Poller } from '../src/poller.mjs';
import { errorOf, problemOf } from '../src/engine/problem.mjs';
import { normalizeState } from '../src/model/model.js';

const BIN = fileURLToPath(new URL('../bin/machine-monitor.mjs', import.meta.url));
const dir = mkdtempSync(path.join(tmpdir(), 'mm-engine-'));
after(() => rmSync(dir, { recursive: true, force: true }));

// The engine with its own config folder. `next(type)` resolves with the next message of that type.
function start(args, t) {
  const env = { ...process.env, APPDATA: dir, XDG_CONFIG_HOME: dir };
  const proc = spawn(process.execPath, [BIN, 'engine', ...args], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  t.after(() => proc.kill('SIGKILL'));
  const messages = [];
  const waiting = [];
  let buffer = '';
  let stderr = '';
  proc.stderr.setEncoding('utf8').on('data', (d) => (stderr += d));
  proc.stdout.setEncoding('utf8').on('data', (d) => {
    const lines = (buffer + d).split('\n');
    buffer = lines.pop();
    for (const line of lines) messages.push(JSON.parse(line)); // only protocol lines are on stdout
    for (const w of waiting.splice(0)) w();
  });
  const exit = new Promise((resolve) => proc.on('close', resolve));
  let taken = 0;
  async function next(type) {
    for (;;) {
      while (taken < messages.length) {
        const message = messages[taken++];
        if (message.type === type) return message;
      }
      await new Promise((resolve) => waiting.push(resolve));
    }
  }
  return { proc, next, exit, stderr: () => stderr, send: (text) => proc.stdin.write(text) };
}

test('demo: hello, then a view; commands split over writes work, a bad line is logged, and closing stdin ends it', { timeout: 60_000 }, async (t) => {
  const e = start(['--demo', '--scenario', 'away'], t);
  const hello = await e.next('hello');
  assert.deepEqual([hello.protocol, hello.demo, typeof hello.version], [1, true, 'string']);
  assert.equal((await e.next('view')).machines.length, 3);
  e.send('oops\n{"type":"op');
  e.send('en","id":"job:studio-mac/h"}\n');
  assert.equal((await e.next('job')).found, true);
  e.proc.stdin.end();
  assert.equal(await e.exit, 0);
  assert.match(e.stderr(), /not JSON/);
});

test('live: the config is polled, and closing stdin ends the poll processes', { timeout: 120_000 }, async (t) => {
  const collectors = path.join(dir, 'collectors');
  const pidFile = path.join(dir, 'pid.txt');
  mkdirSync(collectors);
  // a poll that says which process it is and then never ends; the module also writes to the console, which is not the protocol's
  writeFileSync(
    path.join(collectors, 'slow.mjs'),
    `console.log('noise from a collector');
export const id = 'slow'; export const title = 'Slow'; export const os = ['windows', 'macos', 'linux'];
const file = ${JSON.stringify(pidFile)};
export const script = (os) => (os === 'windows' ? "$PID | Set-Content -LiteralPath '" + file + "'; Start-Sleep -Seconds 90" : "echo $$ > '" + file + "'; sleep 90");
export const parse = () => ({});
`,
  );
  const config = path.join(dir, 'config.json');
  writeFileSync(config, JSON.stringify({ version: 2, collectorPaths: [collectors], machines: [{ id: 'here', timeoutMs: 60_000, collectors: [{ id: 'slow' }] }] }));
  const e = start(['--config', config], t);
  assert.equal((await e.next('hello')).demo, false);
  const view = await e.next('view');
  assert.deepEqual(view.machines.map((m) => [m.id, m.words]), [['here', 'Connecting']]);
  let pid = 0;
  while (!pid) {
    if (existsSync(pidFile)) pid = Number(/^(\d+)\r?\n/.exec(readFileSync(pidFile, 'utf8'))?.[1] ?? 0);
    if (!pid) await new Promise((resolve) => setTimeout(resolve, 50));
  }
  e.send('{"type":"mute","target":{"kind":"alerts"},"until":4000000000}\n');
  e.proc.stdin.end();
  assert.equal(await e.exit, 0);
  const alive = () => {
    try {
      return process.kill(pid, 0);
    } catch {
      return false;
    }
  };
  while (alive()) await new Promise((resolve) => setTimeout(resolve, 50)); // the test's timeout is the failure
  assert.match(e.stderr(), /noise from a collector/);
  assert.equal(existsSync(path.join(dir, 'machine-monitor', 'engine-state.json')), true);
});

test('a config that is missing or wrong is a problem line with its path', { timeout: 60_000 }, async (t) => {
  const wrong = path.join(dir, 'wrong.json');
  writeFileSync(wrong, '{');
  for (const [file, title] of [[path.join(dir, 'none.json'), 'No machines yet'], [wrong, 'The config file has an error']]) {
    const e = start(['--config', file], t);
    const problem = await e.next('problem');
    assert.deepEqual([problem.title, problem.path], [title, file]);
    e.send('{"type":"quit"}\n');
    assert.equal(await e.exit, 0);
  }
});

test('it waits for a config that is missing: a wrong one is told, and a good one starts it', { timeout: 60_000 }, async (t) => {
  const file = path.join(mkdtempSync(path.join(dir, 'late-')), 'config.json');
  const e = start(['--config', file], t);
  assert.equal((await e.next('problem')).starter, true);
  writeFileSync(file, '{');
  assert.equal((await e.next('problem')).errors.length, 1);
  writeFileSync(file, JSON.stringify({ version: 2, machines: [{ id: 'here', paused: true, collectors: [{ id: 'health' }] }] }));
  assert.deepEqual((await e.next('view')).machines.map((m) => m.id), ['here']);
  e.send('{"type":"quit"}\n');
  assert.equal(await e.exit, 0);
});

test('every error of the config is told, with its place, and a running monitor tells them in its view', { timeout: 60_000 }, async (t) => {
  const file = path.join(mkdtempSync(path.join(dir, 'errors-')), 'config.json');
  const write = (os) => writeFileSync(file, JSON.stringify({ version: 2, machines: Array.from({ length: 30 }, (_, i) => ({ id: `m${i}`, os, paused: true })) }));
  const errors = Array.from({ length: 30 }, (_, i) => ({ place: `machines[${i}].os`, text: 'must be "windows", "macos" or "linux"' }));
  write('beos');
  const e = start(['--config', file], t);
  assert.deepEqual((await e.next('problem')).errors, errors);
  write('linux');
  assert.equal((await e.next('view')).problem, undefined);
  const nextWith = async (ok) => {
    for (;;) {
      const view = await e.next('view');
      if (ok(view.problem)) return view;
    }
  };
  write('beos');
  const view = await nextWith((p) => p);
  assert.deepEqual([view.machines.length, view.problem.path, view.problem.errors], [30, file, errors]);
  rmSync(file);
  assert.equal((await nextWith((p) => p?.title !== view.problem.title)).problem.title, 'The config file is gone');
  write('linux');
  await nextWith((p) => !p);
});

test('starter writes the first config and begins', { timeout: 60_000 }, async (t) => {
  const file = path.join(mkdtempSync(path.join(dir, 'first-')), 'sub', 'config.json');
  const e = start(['--config', file], t);
  await e.next('problem');
  e.send('{"type":"starter"}\n');
  assert.deepEqual((await e.next('view')).machines.map((m) => m.id), ['this-machine']);
  assert.equal(existsSync(file), true);
});

test('the place of an error is told from its text', () => {
  for (const [message, place, text] of [
    ['steering.desktopWaitMinutes: a number', 'steering.desktopWaitMinutes', 'a number'],
    ['machines[3] (mac).projects.web: unknown project (known: a, b)', 'machines[3] (mac).projects.web', 'unknown project (known: a, b)'],
    ['machines[0] (a), entry "x: y", options: count: a number', 'machines[0] (a), entry "x: y", options', 'count: a number'],
    ['the config cannot be expanded: x', '', 'the config cannot be expanded: x'],
    ['version must be the number 1 or 2', '', 'version must be the number 1 or 2'],
    ["C:\\a b\\config.json is not valid JSON: unexpected token 'x' at line 3, column 5", 'line 3, column 5', "The file is not valid JSON: unexpected token 'x'"],
    ['the file is not valid JSON: unexpected end of the file', '', 'The file is not valid JSON: unexpected end of the file'],
  ]) assert.deepEqual(errorOf(message), { place, text });
});

test('with no config, the words say that the machine files of the machine queue are not read', () => {
  const home = mkdtempSync(path.join(dir, 'home-'));
  const file = path.join(home, 'config.json');
  assert.doesNotMatch(problemOf(file, new Error('x'), home).text, /machine queue/);
  mkdirSync(path.join(home, '.machine-queue', 'machines'), { recursive: true });
  assert.match(problemOf(file, new Error('x'), home).text, /machine queue are not read/);
});

test('a hidden window polls a quarter as often: one interval at a time', async () => {
  const { registry } = await loadCollectors();
  const { machines } = validateConfig({ version: 2, machines: [{ id: 'a', os: 'windows', collectors: [{ id: 'health' }] }] }, registry);
  const sleeps = [];
  let polls = 0;
  const poller = new Poller(machines, registry, {
    now: () => 0,
    runner: async () => ({ ok: false, stdout: '', error: 'x', polls: ++polls }),
    sleep: async (ms) => {
      sleeps.push(ms);
      if (sleeps.length === 4) poller.pace = 1; // shown again: the next round is one interval
      if (sleeps.length === 5) poller.stop();
    },
  });
  poller.pace = 4;
  await poller.loop(poller.machines[0]);
  assert.deepEqual([polls, sleeps.length], [2, 5]);
});

test('a hidden window does not make a machine read as not answering, and showing it polls at once', async () => {
  const { registry } = await loadCollectors();
  const { machines } = validateConfig({ version: 2, machines: [{ id: 'a', os: 'linux', transport: 'ssh', ssh: 'a', collectors: [{ id: 'health' }] }] }, registry);
  let clock = 0;
  let sleeps = 0;
  const seen = [];
  const poller = new Poller(machines, registry, {
    now: () => clock,
    sleep: (ms) => {
      clock += ms;
      if (++sleeps !== 4) return Promise.resolve();
      queueMicrotask(() => poller.setPace(1)); // the last hidden wait never ends by itself: only showing the window ends it
      return new Promise(() => {});
    },
  });
  const status = () => normalizeState({ ...poller.state(), generatedAt: clock }).machines[0].status;
  poller.pollOnce = async (m) => {
    if (!m.updatedAt) return void Object.assign(m, { status: 'online', updatedAt: clock || 1 });
    seen.push(clock, status()); // when the poll starts, and what a view built at that moment says
    poller.stop();
  };
  poller.setPace(4);
  await poller.loop(poller.machines[0]);
  assert.deepEqual(seen, [60_000, 'online']);
});
