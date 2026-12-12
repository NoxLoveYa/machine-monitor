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
  assert.equal(c.port, 8787);
  const [m, local] = c.machines;
  assert.equal(m.intervalMs, 5000);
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
  assert.match(errorsOf({ port: 99999, machines: [machine()] }), /port/);
  assert.match(errorsOf([]), /JSON object/);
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

test('the shipped example config is valid and its project pattern compiles', () => {
  const raw = JSON.parse(readFileSync(new URL('../examples/config.example.json', import.meta.url), 'utf8'));
  const c = validateConfig(raw, registry);
  assert.deepEqual(c.machines.map((m) => m.id), ['workstation', 'laptop', 'mac-mini']);
});
