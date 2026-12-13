import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, renameSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { loadCollectors } from '../src/collectors.mjs';
import { validateConfig } from '../src/config.mjs';
import { Poller } from '../src/poller.mjs';
import { createReloader, fileStamp } from '../src/reload.mjs';

const { registry } = await loadCollectors();
const dir = mkdtempSync(path.join(tmpdir(), 'mm-reload-'));
after(() => rmSync(dir, { recursive: true, force: true }));

let counter = 0;
const machine = (id, extra = {}) => ({ id, os: 'windows', ...extra });
const v2 = (machines, extra = {}) => ({ version: 2, projects: [{ id: 'app', folder: 'app' }], machines, ...extra });

// A config file in its own folder, a poller that never starts (apply only swaps machines), and a reloader on both.
function setup(raw) {
  const folder = path.join(dir, `case${counter++}`);
  mkdirSync(folder);
  const file = path.join(folder, 'config.json');
  writeFileSync(file, JSON.stringify(raw));
  const config = validateConfig(raw, registry);
  const poller = new Poller(config.machines, registry);
  const logs = [];
  let clock = 1000;
  const reloader = createReloader({ file, registry, poller, config, log: (l) => logs.push(l), now: () => clock++ });
  return { folder, file, poller, reloader, logs, ids: () => poller.machines.map((m) => m.cfg.id) };
}

test('the start state is generation 1 with the config\'s version, projects and no error', () => {
  const { reloader } = setup(v2([machine('a'), machine('b', { projects: { app: false } })]));
  const { config, projects } = reloader.view();
  assert.deepEqual([config.version, config.generation, config.error], [2, 1, null]);
  assert.equal(typeof config.loadedAt, 'number');
  assert.deepEqual(projects, [{ id: 'app', name: 'app', machines: ['a'] }]);
  const v1 = setup({ machines: [machine('a')] }).reloader.view();
  assert.deepEqual([v1.config.version, v1.projects], [1, []]);
});

test('the steering keys of the file are in the served config, and follow an edit; without them there is no key', async () => {
  const { file, reloader } = setup(v2([machine('a')], { steering: { desktopWaitMinutes: 45 } }));
  assert.deepEqual(reloader.view().config.steering, { desktopWaitMinutes: 45 });
  writeFileSync(file, JSON.stringify(v2([machine('a')], { steering: { dispatcherRole: 'workstation' } })));
  assert.equal(await reloader.reload(), true);
  assert.deepEqual(reloader.view().config.steering, { dispatcherRole: 'workstation' });
  writeFileSync(file, JSON.stringify(v2([machine('a')])));
  assert.equal(await reloader.reload(), true);
  assert.equal('steering' in reloader.view().config, false);
});

test('a valid edit raises the generation and reaches the poller', async () => {
  const { file, reloader, ids, logs } = setup(v2([machine('a')]));
  writeFileSync(file, JSON.stringify(v2([machine('a'), machine('b')])));
  assert.equal(await reloader.reload(), true);
  assert.deepEqual(ids(), ['a', 'b']);
  const { config, projects } = reloader.view();
  assert.deepEqual([config.generation, config.error], [2, null]);
  assert.deepEqual(projects[0].machines, ['a', 'b']);
  assert.match(logs.at(-1), /reloaded \(generation 2\)/);
});

test('bad JSON, a bad value and a deleted file keep the running config and set config.error; the next valid save clears it', async () => {
  const { file, folder, reloader, ids } = setup(v2([machine('a')]));
  const generation = () => reloader.view().config.generation;
  for (const [label, write] of [
    ['bad JSON', () => writeFileSync(file, '{ "version": 2, ')],
    ['a bad value', () => writeFileSync(file, JSON.stringify(v2([machine('a', { os: 'beos' })])))],
    ['a deleted file', () => rmSync(file)],
  ]) {
    write();
    assert.equal(await reloader.reload(), false, label);
    const { error } = reloader.view().config;
    assert.ok(error && error.messages.length >= 1 && typeof error.at === 'number', label);
    assert.deepEqual(ids(), ['a'], `${label}: the running config stays`);
    assert.equal(generation(), 1, label);
    assert.equal(JSON.stringify(error).includes(folder), false, `${label}: the message holds no file path`);
  }
  writeFileSync(file, JSON.stringify(v2([machine('a'), machine('c')])));
  assert.equal(await reloader.reload(), true);
  assert.equal(reloader.view().config.error, null);
  assert.deepEqual(ids(), ['a', 'c']);
  assert.equal(generation(), 2);
});

test('error and warning lists are capped at 20 entries of 300 characters', async () => {
  const { file, reloader } = setup(v2([machine('a')]));
  writeFileSync(file, JSON.stringify(v2(Array.from({ length: 40 }, (_, i) => machine(`m${i}`, { os: 'x'.repeat(500) })))));
  await reloader.reload();
  const { messages } = reloader.view().config.error;
  assert.equal(messages.length, 20);
  assert.ok(messages.every((m) => m.length <= 300));
});

test('a changed port or collectorPaths warns "needs a restart" and imports nothing; the rest applies', async () => {
  const { file, folder, reloader, ids } = setup(v2([machine('a')], { port: 8787 }));
  const evil = path.join(folder, 'collectors');
  mkdirSync(evil);
  globalThis.__mmReloadImported = false;
  writeFileSync(path.join(evil, 'evil.mjs'), 'globalThis.__mmReloadImported = true;\nexport default {};\n');
  writeFileSync(file, JSON.stringify(v2([machine('a'), machine('b')], { port: 9999, collectorPaths: [evil] })));
  assert.equal(await reloader.reload(), true);
  const { config } = reloader.view();
  assert.ok(config.warnings.some((w) => /^port .*needs a restart/.test(w)), config.warnings.join('|'));
  assert.ok(config.warnings.some((w) => /^collectorPaths .*needs a restart/.test(w)));
  assert.equal(globalThis.__mmReloadImported, false, 'no collector code was loaded');
  assert.deepEqual(ids(), ['a', 'b']);
  // Back to the started values: the warnings go away.
  writeFileSync(file, JSON.stringify(v2([machine('a')], { port: 8787 })));
  await reloader.reload();
  assert.deepEqual(reloader.view().config.warnings, []);
});

// Polls the condition with a generous limit: the watcher runs on its own timers. fs.watchFile takes its first stat on a worker
// thread, so a change made right after watch() can already be part of the baseline and never fire. `nudge` changes the file again
// every 8th poll (200 ms, longer than the test debounces, so it never starves them) until the watcher reacts.
const until = async (check, nudge) => {
  for (let i = 0; i < 400; i++) {
    if (check()) return;
    if (nudge && i % 8 === 0) nudge();
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.fail('the watcher did not react within 10 s');
};

test('config.error holds the position of a JSON error, never the text around it', async () => {
  const { file, reloader } = setup(v2([machine('a')]));
  for (const broken of [
    '{"version":2,"machines":[{"id":"a","ssh":"alice@secret-host","os":linux}]}',
    '{"version":2,"machines":[{"id":"a","ssh":"alice@secret-host","os":"linux"}]} x',
  ]) {
    writeFileSync(file, broken);
    assert.equal(await reloader.reload(), false);
    const shown = JSON.stringify(reloader.view());
    assert.match(shown, /not valid JSON/);
    assert.equal(/secret|alice|linux/.test(shown), false, shown);
  }
});

test('the watcher: deleting the file, then recreating it, shows an error and then applies the new file', async () => {
  const { file, reloader, ids } = setup(v2([machine('a')]));
  reloader.watch({ interval: 25, debounceMs: 10 });
  try {
    // Remove the file; when the baseline already saw it missing, bring it back and remove it again (a change either way).
    await until(() => reloader.view().config.error, () => (existsSync(file) ? rmSync(file) : writeFileSync(file, JSON.stringify(v2([machine('a')])))));
    assert.deepEqual(ids(), ['a'], 'the running config stays while the file is gone');
    writeFileSync(file, JSON.stringify(v2([machine('b')])));
    await until(() => ids().join() === 'b' && !reloader.view().config.error);
  } finally {
    reloader.stop();
  }
});

test('the watcher: a file renamed over the config (an editor\'s atomic save) is applied', async () => {
  const { file, folder, reloader, ids } = setup(v2([machine('a')]));
  reloader.watch({ interval: 25, debounceMs: 10 });
  try {
    const other = path.join(folder, 'config.json.new');
    let n = 0;
    await until(() => ids().join() === 'a,renamed', () => {
      writeFileSync(other, JSON.stringify(v2([machine('a'), machine('renamed')]), null, 4) + ' '.repeat(++n));
      renameSync(other, file);
    });
  } finally {
    reloader.stop();
  }
});

test('the watcher: after stop() a change of the file is not reloaded', async () => {
  // Two reloaders on one file (the stat watcher fires both in the same turn): the stopped one has the shorter debounce, so it would
  // reload first. When the other one has reloaded, the stopped one had every chance to.
  const stopped = setup(v2([machine('a')]));
  const sentinel = setup(v2([machine('a')]));
  const file = stopped.file;
  const sentinelWatch = createReloader({ file, registry, poller: sentinel.poller, config: validateConfig(v2([machine('a')]), registry) });
  stopped.reloader.watch({ interval: 25, debounceMs: 10 });
  stopped.reloader.stop();
  sentinelWatch.watch({ interval: 25, debounceMs: 150 });
  try {
    let n = 0;
    await until(() => sentinel.ids().join() === 'a,later', () => writeFileSync(file, JSON.stringify(v2([machine('a'), machine('later')])) + ' '.repeat(++n)));
    assert.equal(stopped.reloader.view().config.generation, 1, 'no reload after stop()');
    assert.deepEqual(stopped.ids(), ['a']);
  } finally {
    sentinelWatch.stop();
  }
});

test('fileStamp: equal while the file is untouched, different after an edit, null when the file is missing', () => {
  const { file } = setup(v2([machine('a')]));
  const stamp = fileStamp(file);
  assert.deepEqual(fileStamp(file), stamp);
  writeFileSync(file, `${JSON.stringify(v2([machine('a')]))} `);
  assert.notDeepEqual(fileStamp(file), stamp);
  rmSync(file);
  assert.equal(fileStamp(file), null);
});

test('watch({ since }): a file saved between the startup read and the watch is reloaded; so is a deleted one', async () => {
  const { file, reloader, ids } = setup(v2([machine('a')]));
  const since = fileStamp(file);
  writeFileSync(file, JSON.stringify(v2([machine('a'), machine('between')]), null, 2)); // another size: the stamp differs
  reloader.watch({ interval: 25, debounceMs: 10, since });
  try {
    await until(() => ids().join() === 'a,between');
    assert.equal(reloader.view().config.generation, 2);
  } finally {
    reloader.stop();
  }
  const gone = setup(v2([machine('a')]));
  const stamp = fileStamp(gone.file);
  rmSync(gone.file);
  gone.reloader.watch({ interval: 25, debounceMs: 10, since: stamp });
  try {
    await until(() => gone.reloader.view().config.error);
  } finally {
    gone.reloader.stop();
  }
});

test('the file watcher applies a save and reports a broken one, without a restart', async () => {
  const { file, reloader, ids } = setup(v2([machine('a')]));
  reloader.watch({ interval: 25, debounceMs: 10 });
  try {
    let n = 0;
    await until(() => ids().length === 2, () => writeFileSync(file, JSON.stringify(v2([machine('a'), machine('w')])) + ' '.repeat(++n)));
    assert.equal(reloader.view().config.generation, 2);
    writeFileSync(file, '{ broken');
    await until(() => reloader.view().config.error);
    assert.deepEqual(ids(), ['a', 'w']);
    writeFileSync(file, JSON.stringify(v2([machine('z')]), null, 4));
    await until(() => !reloader.view().config.error);
    assert.deepEqual(ids(), ['z']);
  } finally {
    reloader.stop();
  }
});
