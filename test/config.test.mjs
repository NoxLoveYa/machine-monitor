import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { defaultConfigPath, expandHome, initConfig, starterConfig, validateConfig, readConfigFile, ConfigError } from '../src/config.mjs';
import { loadCollectors } from '../src/collectors.mjs';

const { registry } = await loadCollectors();
const ssh = { host: 'host.example', user: 'alice', identityFile: '~/.ssh/id_demo' };
const machine = (extra = {}) => ({ id: 'box', name: 'Box', transport: 'ssh', os: 'macos', ssh, ...extra });
const errorsOf = (raw) => {
  try {
    validateConfig(raw, registry);
  } catch (err) {
    assert.ok(err instanceof ConfigError);
    return err.errors.join('\n');
  }
  return '';
};

test('steering: the optional keys are checked and kept as given; no key, no steering in the result', () => {
  const ok = validateConfig({ steering: { desktopWaitMinutes: 90, dispatcherRole: ' workstation ', waitEstimateLabel: 'builder wait' }, machines: [machine()] }, registry);
  assert.deepEqual(ok.steering, { desktopWaitMinutes: 90, dispatcherRole: 'workstation', waitEstimateLabel: 'builder wait' });
  assert.equal('steering' in validateConfig({ machines: [machine()] }, registry), false, 'the page has the defaults');
  assert.deepEqual(validateConfig({ steering: {}, machines: [machine()] }, registry).steering, {});
  for (const [bad, why] of [[{ desktopWaitMinutes: 0 }, /desktopWaitMinutes/], [{ desktopWaitMinutes: '60' }, /desktopWaitMinutes/], [{ desktopWaitMinutes: 2000 }, /desktopWaitMinutes/], [{ dispatcherRole: '' }, /dispatcherRole/], [{ waitEstimateLabel: 'x'.repeat(31) }, /waitEstimateLabel/], [{ dispatcherRole: 'a\nb' }, /dispatcherRole/], [{ desktopWait: 5 }, /unknown key/], ['60', /must be an object/]]) {
    assert.match(errorsOf({ steering: bad, machines: [machine()] }), why, JSON.stringify(bad));
  }
});

test('default config path: APPDATA on Windows, XDG_CONFIG_HOME or ~/.config elsewhere', () => {
  assert.equal(defaultConfigPath({ APPDATA: 'C:\\Roaming' }, 'win32', 'C:\\home'), 'C:\\Roaming\\machine-monitor\\config.json');
  assert.equal(defaultConfigPath({}, 'win32', 'C:\\home'), 'C:\\home\\AppData\\Roaming\\machine-monitor\\config.json');
  assert.equal(defaultConfigPath({ XDG_CONFIG_HOME: '/xdg' }, 'linux', '/home/alice'), '/xdg/machine-monitor/config.json');
  assert.equal(defaultConfigPath({}, 'darwin', '/home/alice'), '/home/alice/.config/machine-monitor/config.json');
});

test('~ expands to the home folder only at the start', () => {
  assert.equal(expandHome('~/x', '/h'), path.join('/h', 'x'));
  assert.equal(expandHome('a~/x', '/h'), 'a~/x');
  assert.equal(expandHome('~', '/h'), '/h');
});

test('a valid config is normalised: defaults, limits, expanded key path, disabled collectors dropped', () => {
  const c = validateConfig({ machines: [machine({ collectors: ['health', { id: 'top', options: { count: 2 } }, { id: 'processes', enabled: false }] }), { id: 'here', transport: 'local', os: 'windows' }] }, registry);
  const [m, local] = c.machines;
  assert.equal(m.intervalMs, 15000, 'an ssh poll is a new login: every 15 s by default');
  assert.equal(m.timeoutMs, 8000);
  assert.equal(m.ssh.identityFile, path.join(os.homedir(), '.ssh', 'id_demo'));
  assert.deepEqual(m.collectors.map((x) => x.id), ['health', 'top']);
  assert.equal(local.intervalMs, 5000);
  assert.deepEqual(local.collectors.map((x) => x.id), ['health', 'processes']);
  assert.equal(local.name, 'here');
});

test('every problem is listed: bad id, duplicate, transport, os, missing ssh', () => {
  const text = errorsOf({ machines: [{ id: 'Bad Id', transport: 'telnet', os: 'amiga' }, { id: 'a', transport: 'ssh', os: 'linux' }, { id: 'a', transport: 'local', os: 'linux' }] });
  assert.match(text, /machines\[0\]\.id/);
  assert.match(text, /machines\[0\]\.transport/);
  assert.match(text, /machines\[0\]\.os/);
  assert.match(text, /machines\[1\]\.ssh: required/);
  assert.match(text, /"a" is used twice/);
});

test('ssh fields are validated: host, user, port, interval floor, timeout', () => {
  assert.match(errorsOf({ machines: [machine({ ssh: { host: '-oProxyCommand=x' } })] }), /ssh\.host/);
  assert.match(errorsOf({ machines: [machine({ ssh: { host: 'h.example', user: '-x' } })] }), /ssh\.user/);
  assert.match(errorsOf({ machines: [machine({ ssh: { host: 'h.example', user: 'a;b' } })] }), /ssh\.user/);
  assert.match(errorsOf({ machines: [machine({ ssh: { host: 'h.example', port: 70000 } })] }), /ssh\.port/);
  assert.match(errorsOf({ machines: [machine({ intervalMs: 1000 })] }), /at least 5000/);
  assert.match(errorsOf({ machines: [machine({ timeoutMs: 10 })] }), /timeoutMs/);
  assert.equal(errorsOf({ machines: [machine({ ssh: { host: 'h.example', user: 'alice smith' } })] }), '');
});

test('persistent: ssh machines only, a boolean; the interval is then the frame interval', () => {
  const c = validateConfig({ machines: [machine({ persistent: true, intervalMs: 20000 })] }, registry);
  assert.equal(c.machines[0].persistent, true);
  assert.equal(c.machines[0].intervalMs, 20000);
  assert.equal(validateConfig({ machines: [machine()] }, registry).machines[0].persistent, undefined, 'off unless asked for');
  assert.match(errorsOf({ machines: [machine({ persistent: 'yes' })] }), /persistent: true or false/);
  assert.match(errorsOf({ machines: [machine({ transport: 'local', ssh: undefined, persistent: true })] }), /persistent: only for ssh machines/);
});

test('local Windows machines poll every 5 s by default (a poll costs about half a second of CPU); other local ones every 3 s', () => {
  const c = validateConfig({ machines: [{ id: 'w', transport: 'local', os: 'windows' }, { id: 'l', transport: 'local', os: 'linux' }, { id: 'f', transport: 'local', os: 'windows', intervalMs: 1000 }] }, registry);
  assert.deepEqual(c.machines.map((m) => m.intervalMs), [5000, 3000, 1000]);
});

test('per-collector intervalMs: a whole number of at least the machine floor', () => {
  const at = (intervalMs, extra = {}) => errorsOf({ machines: [machine({ ...extra, collectors: [{ id: 'health', intervalMs }] })] });
  for (const bad of [0, -5, 1.5, 'fast', null, 4999, NaN]) assert.match(at(bad), /collectors\[0\]\.intervalMs/, String(bad));
  assert.equal(at(5000), '');
  assert.equal(at(60000), '');
  assert.match(at(999, { transport: 'local', ssh: undefined }), /at least 1000/);
  assert.equal(at(1000, { transport: 'local', ssh: undefined }), '');
  const c = validateConfig({ machines: [machine({ collectors: [{ id: 'health', intervalMs: 9000 }, 'top'] })] }, registry);
  assert.deepEqual(c.machines[0].collectors.map((x) => x.intervalMs), [9000, 0]);
});

test('sshPath is checked and given to ssh machines only', () => {
  const c = validateConfig({ sshPath: '~/bin/ssh', machines: [machine(), { id: 'here', transport: 'local', os: 'linux' }] }, registry);
  assert.equal(c.machines[0].sshPath, path.join(os.homedir(), 'bin', 'ssh'));
  assert.equal(c.machines[1].sshPath, undefined);
  assert.match(errorsOf({ sshPath: '', machines: [machine()] }), /sshPath/);
  assert.match(errorsOf({ sshPath: 5, machines: [machine()] }), /sshPath/);
});

test('collector problems: unknown id, wrong os, bad options', () => {
  assert.match(errorsOf({ machines: [machine({ collectors: ['nope'] })] }), /unknown collector "nope"/);
  assert.match(errorsOf({ machines: [machine({ collectors: [{ id: 'ghidra', options: {} }] })] }), /projectsDir is required/);
  assert.match(errorsOf({ machines: [machine({ collectors: [{ id: 'processes', options: { rules: [{ name: '(' }] } }] })] }), /invalid pattern/);
  assert.match(errorsOf({ machines: [machine({ collectors: [{ id: 'top', options: [] }] })] }), /options: must be an object/);
  assert.match(errorsOf({ machines: [] }), /machines: a non-empty list/);
  assert.match(errorsOf([]), /JSON object/);
});

test('a "port" left from the web page is ignored: no error, no warning', () => {
  for (const [version, port] of [[1, 8787], [2, 8787], [2, 'x']]) {
    const c = validateConfig({ version, port, machines: [{ id: 'here', transport: 'local', os: 'linux' }] }, registry);
    assert.deepEqual([c.warnings, c.port, c.machines.length], [[], undefined, 1], `version ${version}, port ${port}`);
  }
});

test('init writes the starter config once and never overwrites it', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'mm-config-'));
  try {
    const file = path.join(dir, 'nested', 'config.json');
    assert.equal(initConfig(file, 'linux').created, true);
    const written = JSON.parse(readFileSync(file, 'utf8'));
    assert.deepEqual(written, starterConfig('linux'));
    assert.deepEqual(written.machines.map((m) => [m.transport, m.os]), [['local', 'linux']]);
    writeFileSync(file, '{"mine":true}');
    assert.equal(initConfig(file, 'linux').created, false);
    assert.equal(readFileSync(file, 'utf8'), '{"mine":true}');
    assert.doesNotThrow(() => validateConfig(starterConfig('windows'), registry));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('reading: a missing file and bad JSON give readable errors; a BOM is accepted', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'mm-config-'));
  try {
    assert.throws(() => readConfigFile(path.join(dir, 'none.json')), /init/);
    const bad = path.join(dir, 'bad.json');
    writeFileSync(bad, '{ nope');
    assert.throws(() => readConfigFile(bad), /not valid JSON/);
    const bom = path.join(dir, 'bom.json');
    writeFileSync(bom, '\uFEFF{"a":1}');
    assert.deepEqual(readConfigFile(bom), { a: 1 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const example = (name) => JSON.parse(readFileSync(new URL(`../examples/${name}`, import.meta.url), 'utf8'));

test('the shipped version 1 example config is valid and its project pattern compiles', () => {
  const c = validateConfig(example('config.v1.example.json'), registry);
  assert.deepEqual(c.machines.map((m) => m.id), ['workstation', 'laptop', 'mac-mini']);
});

test('a version 1 file normalises as before: same machine and entry fields, version 1, no projects, no warnings', () => {
  const c = validateConfig(example('config.v1.example.json'), registry);
  assert.deepEqual([c.version, c.projects, c.warnings, c.collectorPaths], [1, [], [], []]);
  const [workstation, laptop] = c.machines;
  assert.deepEqual(Object.keys(workstation), ['id', 'name', 'transport', 'os', 'paused', 'intervalMs', 'timeoutMs', 'collectors']);
  assert.deepEqual(workstation.collectors.map((e) => Object.keys(e)), Array(5).fill(['id', 'options', 'intervalMs']));
  assert.deepEqual(workstation.collectors.map((e) => [e.id, e.intervalMs]), [['health', 0], ['processes', 0], ['progress-log', 4000], ['ghidra', workstation.collectors[3].intervalMs], ['openchamber-heavy', workstation.collectors[4].intervalMs]]);
  assert.deepEqual(workstation.collectors[1].options.targetDirs, ['C:\\work\\*\\target'], 'options are passed on untouched');
  assert.deepEqual(laptop.ssh, { host: 'laptop.example', user: 'alice', identityFile: path.join(os.homedir(), '.ssh', 'monitor_key'), port: undefined });
  assert.deepEqual(laptop.collectors.map((e) => e.id), ['health', 'processes', 'flag-file', 'top']);
});

test('the shipped version 2 example loads: projects, expanded collectors, no warnings', () => {
  const c = validateConfig(example('config.example.json'), registry, { hostOs: 'windows' });
  assert.deepEqual([c.version, c.warnings], [2, []]);
  assert.deepEqual(c.projects, [{ id: 'app', name: 'App', machines: ['desktop', 'mac', 'laptop'] }]);
  assert.deepEqual(c.machines.map((m) => [m.id, m.transport, m.os]), [['desktop', 'local', 'windows'], ['mac', 'ssh', 'macos'], ['laptop', 'ssh', 'windows']]);
  const desktop = c.machines[0];
  assert.deepEqual(desktop.collectors.map((e) => e.name), ['health', 'gpu', 'processes', 'top', 'progress-log@app', 'ghidra', 'openchamber-heavy']);
  assert.deepEqual(desktop.collectors.find((e) => e.name === 'progress-log@app'), { name: 'progress-log@app', id: 'progress-log', project: 'app', options: desktop.collectors[4].options, intervalMs: 4000 });
  assert.equal(desktop.collectors.find((e) => e.id === 'ghidra').project, 'app');
  assert.deepEqual(desktop.projects, ['app']);
  assert.deepEqual(c.machines[2].collectors.map((e) => e.name), ['health', 'gpu', 'processes', 'top', 'busy']);
  assert.equal(c.machines[1].ssh.host, 'mac');
});

test('"version": a file without it is version 1, 2 turns on the new rules, anything else is an error', () => {
  for (const bad of [3, 0, '2', '1', null, 2.5]) assert.match(errorsOf({ version: bad, machines: [machine()] }), /version must be the number 1 or 2/, String(bad));
  assert.equal(validateConfig({ version: 2, machines: [machine()] }, registry).version, 2);
  assert.equal(validateConfig({ machines: [machine()] }, registry).version, 1);
  // an explicit 1 is the same file as one without "version": v1 rules, projects ignored with the warning
  const one = validateConfig({ version: 1, projects: [{ id: 'app', folder: 'app' }], machines: [machine({ collectors: ['health'] })] }, registry);
  assert.deepEqual([one.version, one.machines[0].collectors.map((e) => e.id), one.warnings], [1, ['health'], ['"projects" is ignored: it needs "version": 2']]);
});

test('version 1 ignores projects and defaults with a warning that names the missing version', () => {
  const c = validateConfig({ projects: [{ id: 'app', folder: 'app' }], defaults: { roots: {} }, machines: [machine({ collectors: ['health'] })] }, registry);
  assert.deepEqual(c.warnings, ['"projects" is ignored: it needs "version": 2', '"defaults" is ignored: it needs "version": 2']);
  assert.deepEqual(c.projects, []);
  assert.deepEqual(c.machines[0].collectors.map((e) => e.id), ['health'], 'a listed collectors still replaces [health, processes] in version 1');
});

test('shorthand (both versions): string ssh, inferred transport, local os', () => {
  for (const version of [undefined, 2]) {
    const c = validateConfig({ version, machines: [{ id: 'mac', os: 'macos', ssh: 'alice@mac' }, { id: 'here' }, { id: 'bare', os: 'linux', ssh: 'host.example' }] }, registry, { hostOs: 'macos' });
    const [mac, here, bare] = c.machines;
    assert.deepEqual([mac.transport, mac.ssh], ['ssh', { host: 'mac', user: 'alice', identityFile: undefined, port: undefined }], String(version));
    assert.deepEqual([here.transport, here.os, here.intervalMs], ['local', 'macos', 3000]);
    assert.deepEqual([bare.transport, bare.ssh.user], ['ssh', undefined]);
    assert.deepEqual(bare.collectors.map((e) => e.id), ['health', 'processes']);
  }
  assert.match(errorsOf({ machines: [{ id: 'a', os: 'linux', ssh: '@host' }] }), /machines\[0\]\.ssh: use "\[user@\]host"/);
  for (const version of [undefined, 2]) {
    const errors = (() => { try { validateConfig({ version, machines: [{ id: 'a', os: 'linux', ssh: '@mac' }] }, registry); } catch (err) { return err.errors; } })();
    assert.equal(errors.filter((e) => /ssh/.test(e)).length, 1, `a bad ssh string is reported once (version ${version}): ${errors}`);
  }
  assert.match(errorsOf({ machines: [{ id: 'a', os: 'linux', ssh: 'alice@-oProxyCommand=x' }] }), /ssh\.host/);
  assert.match(errorsOf({ machines: [{ id: 'a', ssh: 'alice@mac' }] }), /machines\[0\]\.os/, 'an ssh machine must say its os');
  assert.match(errorsOf({ machines: [{ id: 'a', os: 'linux', transport: 'ssh' }] }), /machines\[0\]\.ssh: required/);
});

test('a transport that contradicts the ssh fields is an error in version 2; version 1 keeps loading such a file', () => {
  const m = { id: 'a', os: 'linux', transport: 'local', ssh: 'alice@mac' };
  assert.match(errorsOf({ version: 2, machines: [m] }), /machines\[0\]\.transport: "local" contradicts the ssh field/);
  assert.equal(errorsOf({ machines: [m] }), '');
});

test('machines: a non-empty list in version 1, any list (also empty or missing) in version 2', () => {
  assert.match(errorsOf({ machines: [] }), /machines: a non-empty list/);
  assert.match(errorsOf({}), /machines: a non-empty list/);
  assert.deepEqual(validateConfig({ version: 2, machines: [] }, registry).machines, []);
  assert.deepEqual(validateConfig({ version: 2 }, registry).machines, []);
  assert.match(errorsOf({ version: 2, machines: 'x' }), /machines: must be a list/);
});

test('version 2 errors name their source: project, machine and entry', () => {
  const raw = (step) => ({ version: 2, defaults: { roots: { linux: '/work' } }, projects: [{ id: 'app', folder: 'app', presets: { 'step-log': { log: 'c.log', step } } }], machines: [{ id: 'a', os: 'linux' }, { id: 'b', os: 'linux', collectors: [{ id: 'top', options: { count: 99 } }] }] });
  assert.equal(errorsOf(raw('^=== ')).includes('top'), true, 'b: count 99');
  assert.match(errorsOf(raw('^=== ')), /machines\[1\] \(b\), entry "top", options: count must be/);
  assert.match(errorsOf(raw('^\\d')), /machines\[0\] \(a\), entry "progress-log@app", options: .*\[0-9\]/);
  assert.match(errorsOf({ version: 2, projects: [{ id: 'app', folder: 'a*' }], machines: [] }), /projects\[0\]\.folder/);
  assert.match(errorsOf({ version: 2, machines: [{ id: 'a', os: 'linux', collectors: ['nope'] }] }), /machines\[0\] \(a\), entry "nope": unknown collector "nope"/);
  assert.match(errorsOf({ version: 2, machines: [{ id: 'a', os: 'linux', collectors: [{ id: 'health', intervalMs: 10 }] }] }), /entry "health", intervalMs: a whole number of at least 1000/);
  assert.match(errorsOf({ version: 2, machines: [{ id: 'a', os: 'linux' }, { id: 'a', os: 'linux' }] }), /"a" is used twice/);
  assert.match(errorsOf({ version: 2, machines: [5] }), /machines\[0\]: must be an object/);
});

test('version 2: a machine\'s own entry the OS cannot run is an error; a default entry it cannot run is skipped', () => {
  const only = new Map([...registry, ['winonly', { mod: { id: 'winonly', os: ['windows'], parse: () => ({}) } }]]);
  const skipped = validateConfig({ version: 2, defaults: { collectors: ['health', 'winonly'] }, machines: [{ id: 'a', os: 'linux' }] }, only);
  assert.deepEqual([skipped.machines[0].collectors.map((e) => e.id), skipped.machines[0].skipped], [['health'], ['winonly']]);
  assert.throws(() => validateConfig({ version: 2, machines: [{ id: 'a', os: 'linux', collectors: ['winonly'] }] }, only), /does not support linux/);
});

test('the starter config is version 2 and loads: defaults plus top', () => {
  const starter = starterConfig('linux');
  assert.equal(starter.version, 2);
  const c = validateConfig(starter, registry);
  assert.deepEqual(c.machines[0].collectors.map((e) => e.name), ['health', 'processes', 'top']);
  assert.equal(c.machines[0].collectors[2].options.count, 3);
});
