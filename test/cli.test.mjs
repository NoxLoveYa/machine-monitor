import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { reportCheck, main } from '../src/cli.mjs';
import { detectOs } from '../src/hostos.mjs';

const machine = (id, status, error = null) => ({ id, status, error, collectorErrors: {}, jobs: [], queues: [], notes: [] });

test('check: exit code 0 when every machine is online, 1 when one is offline or degraded', () => {
  const lines = [];
  const log = (l) => lines.push(l);
  assert.equal(reportCheck([machine('a', 'online'), machine('b', 'online')], log), 0);
  assert.equal(reportCheck([machine('a', 'online'), machine('b', 'offline', 'timed out after 8 s')], log), 1);
  assert.equal(reportCheck([machine('a', 'online'), machine('b', 'degraded', 'timed out after 8 s')], log), 1);
  assert.ok(lines.some((l) => /b\s+degraded .*\(timed out after 8 s\)/.test(l)), 'the reason is printed');
});

const dir = mkdtempSync(path.join(tmpdir(), 'mm-cli-'));
after(() => rmSync(dir, { recursive: true, force: true }));
let counter = 0;

// Runs the command line with console output captured. Tests in this file run one after the other, so console is not shared.
async function run(argv, deps) {
  const out = [];
  const err = [];
  const { log, error } = console;
  console.log = (...a) => out.push(a.join(' '));
  console.error = (...a) => err.push(a.join(' '));
  try {
    const code = await main(argv, deps);
    return { code, out: out.join('\n'), err: err.join('\n') };
  } finally {
    console.log = log;
    console.error = error;
  }
}

const here = detectOs();
const v2 = () => ({
  version: 2,
  defaults: { roots: { windows: 'C:\\work', macos: '~/work', linux: '~/work' } },
  projects: [{ id: 'app', folder: 'app', presets: { 'rust-cargo': {} } }],
  machines: [{ id: 'desk', name: 'Desk', os: here }],
});
const v1 = () => ({ machines: [{ id: 'desk', transport: 'local', os: here }] });

function config(raw = v2()) {
  const file = path.join(dir, `case${counter++}.json`);
  writeFileSync(file, `${JSON.stringify(raw, null, 2)}\n`);
  return file;
}
const text = (file) => readFileSync(file, 'utf8');
const json = (file) => JSON.parse(text(file));
const noTemp = () => assert.deepEqual(readdirSync(dir).filter((f) => f.includes('.tmp-')), []);

test('add --no-probe writes the short ssh entry, keeps the old file as .bak and says what the machine gets', async () => {
  const file = config();
  const before = text(file);
  const r = await run(['add', 'mac', '--no-probe', '--os', 'macos', '--ssh', 'alice@mac', '--config', file]);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(json(file).machines[1], { id: 'mac', os: 'macos', ssh: 'alice@mac' });
  assert.equal(text(file).endsWith('}\n'), true);
  assert.equal(text(`${file}.bak`), before);
  assert.match(r.out, /added mac \(ssh alice@mac, macos\)/);
  assert.match(r.out, /projects:\s+app \(root ~\/work from defaults\.roots\.macos\)/);
  assert.match(r.out, /collectors: health, processes$/m);
  assert.match(r.out, /within 2 s/);
  noTemp();
});

test('add: port and key give the ssh object; name, root and paused are written; a local machine gets this computer\'s os', async () => {
  const file = config();
  const r = await run(['add', 'laptop', '--no-probe', '--os', 'windows', '--ssh', 'alice@mac', '--ssh-port', '2222', '--key', '~/.ssh/monitor_key', '--name', 'Laptop', '--root', 'C:\\work', '--paused', '--config', file]);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(json(file).machines[1], { id: 'laptop', name: 'Laptop', os: 'windows', ssh: { host: 'mac', user: 'alice', port: 2222, identityFile: '~/.ssh/monitor_key' }, root: 'C:\\work', paused: true });
  assert.equal((await run(['add', 'second', '--config', file])).code, 0);
  assert.deepEqual(json(file).machines[2], { id: 'second', os: here });
});

test('add works on a version 1 file too', async () => {
  const file = config(v1());
  const r = await run(['add', 'mac', '--no-probe', '--os', 'macos', '--ssh', 'alice@mac', '--config', file]);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(json(file).machines.map((m) => m.id), ['desk', 'mac']);
  assert.equal(json(file).version, undefined);
});

test('add: a taken id, a bad id, host, user, port, root or name exit 1 and leave the file as it was', async () => {
  const file = config();
  const before = text(file);
  const ok = ['--no-probe', '--os', 'macos', '--ssh', 'alice@mac'];
  const cases = [
    [['add', 'desk', ...ok], /already exists/],
    [['add', 'Mac', ...ok], /id: use lowercase/],
    [['add', 'mac', '--no-probe', '--os', 'macos', '--ssh', 'alice@bad host!'], /--ssh: .* is not a host name/],
    [['add', 'mac', '--no-probe', '--os', 'macos', '--ssh', 'bad$user@mac'], /--ssh: the user name/],
    [['add', 'mac', ...ok, '--ssh-port', '70000'], /--ssh-port: 1-65535/],
    [['add', 'mac', ...ok, '--root', 'relative/dir'], /--root:/],
    [['add', 'mac', ...ok, '--root', '~/a*b'], /--root:/],
    [['add', 'mac', ...ok, '--name', 'x'.repeat(41)], /--name:/],
    [['add', 'mac', '--no-probe', '--ssh', 'alice@mac'], /--no-probe needs --os/],
    [['add', 'mac', '--os', here === 'windows' ? 'linux' : 'windows'], /a local machine is/],
  ];
  for (const [argv, expected] of cases) {
    const r = await run([...argv, '--config', file]);
    assert.equal(r.code, 1, argv.join(' '));
    assert.match(r.err, expected, argv.join(' '));
    assert.equal(text(file), before, argv.join(' '));
  }
  assert.equal(existsSync(`${file}.bak`), false);
  noTemp();
});

test('add: a result that does not validate is refused with "nothing written"', async () => {
  const raw = v2();
  raw.machines.push({ id: 'broken', os: 'beos' });
  const file = config(raw);
  const before = text(file);
  const r = await run(['add', 'mac', '--no-probe', '--os', 'macos', '--ssh', 'alice@mac', '--config', file]);
  assert.equal(r.code, 1);
  assert.match(r.err, /beos|os:/);
  assert.match(r.err, /nothing written/);
  assert.equal(text(file), before);
});

test('add --dry-run shows the entry and writes nothing, not even a backup', async () => {
  const file = config();
  const before = text(file);
  const r = await run(['add', 'mac', '--no-probe', '--os', 'macos', '--ssh', 'alice@mac', '--dry-run', '--config', file]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /would add mac/);
  assert.match(r.out, /"ssh":"alice@mac"/);
  assert.equal(text(file), before);
  assert.equal(existsSync(`${file}.bak`), false);
  noTemp();
});

test('add without --no-probe asks the probe hook for the os of an ssh machine; a probe error carries its exit code', async () => {
  const file = config();
  const seen = [];
  const probe = async (args) => {
    seen.push(args);
    return 'linux';
  };
  const r = await run(['add', 'box', '--ssh', 'alice@mac', '--config', file], { probe });
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(seen, [{ ssh: { host: 'mac', user: 'alice' }, os: 'auto' }]);
  assert.deepEqual(json(file).machines[1], { id: 'box', os: 'linux', ssh: 'alice@mac' });
  const failed = await run(['add', 'other', '--ssh', 'alice@mac', '--config', file], {
    probe: async () => {
      throw Object.assign(new Error('probe failed'), { exitCode: 3 });
    },
  });
  assert.equal(failed.code, 3, 'a probe error carries its own exit code');
});

test('add: usage errors exit 2', async () => {
  const file = config();
  for (const argv of [['add'], ['add', 'a', 'b'], ['add', 'a', '--ssh-port', '22'], ['add', 'a', '--key', 'k'], ['list', 'x'], ['remove']]) {
    assert.equal((await run([...argv, '--config', file])).code, 2, argv.join(' '));
  }
});

test('a bad value of an option exits 1 (a wrong command line exits 2): add --os bogus leaves the file as it was', async () => {
  const file = config();
  const before = text(file);
  const r = await run(['add', 'a', '--os', 'bogus', '--config', file]);
  assert.equal(r.code, 1);
  assert.match(r.err, /--os: use auto, windows, macos, linux/);
  assert.equal(text(file), before);
});

test('an option the command does not take is a usage error (exit 2) and nothing is written', async () => {
  const file = config();
  const before = text(file);
  const ok = ['--no-probe', '--os', 'macos', '--ssh', 'alice@mac'];
  const cases = [
    ['add', 'mac', ...ok, '--history'],
    ['add', 'mac', ...ok, '--json'],
    ['add', 'mac', ...ok, '--in-place'],
    ['remove', 'desk', '--ssh', 'alice@mac'],
    ['remove', 'desk', '--name', 'x'],
    ['list', '--dry-run'],
    ['list', '--history'],
    ['expand', '--json'],
    ['migrate', '--ssh', 'alice@mac'],
    ['migrate', '--json'],
    ['init', '--dry-run'],
    ['check', '--demo'],
    ['engine', '--dry-run'],
    ['engine', '--json'],
    ['leakcheck', '--json'],
  ];
  for (const argv of cases) {
    const r = await run([...argv, '--config', file]);
    assert.equal(r.code, 2, argv.join(' '));
    assert.match(r.err, /is not an option of this command/, argv.join(' '));
  }
  assert.equal(text(file), before);
  assert.equal(existsSync(`${file}.bak`), false);
  noTemp();
});

test('no command says what there is; the web page\'s command and options are gone', async () => {
  for (const argv of [[], ['--help']]) {
    const r = await run(argv);
    assert.equal(r.code, 0, argv.join(' '));
    assert.match(r.out, /Usage: machine-monitor <init\|check/);
    assert.doesNotMatch(r.out, /serve|--port|--lan|--no-browser/);
  }
  const serve = await run(['serve']);
  assert.equal(serve.code, 2);
  assert.match(serve.err, /unknown command "serve"/);
  for (const option of ['--port=1', '--lan', '--no-browser']) assert.equal((await run([option])).code, 2, option);
});

test('the options a command takes still work, with the global --config and --profile', async () => {
  const file = config();
  assert.equal((await run(['list', '--json', '--config', file])).code, 0);
  assert.equal((await run(['remove', 'desk', '--dry-run', '--config', file])).code, 0);
  assert.equal((await run(['migrate', '--dry-run', '--config', config(v1())])).code, 0);
  assert.equal((await run(['add', 'mac', '--ssh', 'alice@mac', '--ssh-port', '22', '--key', 'k', '--os', 'macos', '--name', 'Mac', '--root', '~/work', '--paused', '--no-probe', '--dry-run', '--config', file])).code, 0);
});

test('a "version" written as text is a clear config error, not a version 1 file', async () => {
  const file = config({ version: '2', machines: [{ id: 'desk', transport: 'local', os: here }] });
  const r = await run(['list', '--config', file]);
  assert.equal(r.code, 1);
  assert.match(r.err, /version must be the number 1 or 2/);
});

test('remove: deletes the machine with a backup; an unknown id exits 1; --dry-run writes nothing', async () => {
  const raw = v2();
  raw.machines.push({ id: 'mac', os: 'macos', ssh: 'alice@mac' });
  const file = config(raw);
  const before = text(file);
  assert.equal((await run(['remove', 'mac', '--dry-run', '--config', file])).code, 0);
  assert.equal(text(file), before);
  const unknown = await run(['remove', 'nope', '--config', file]);
  assert.equal(unknown.code, 1);
  assert.match(unknown.err, /no machine "nope"/);
  assert.equal(text(file), before);
  const r = await run(['remove', 'mac', '--config', file]);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(json(file).machines.map((m) => m.id), ['desk']);
  assert.equal(text(`${file}.bak`), before);
  assert.match(r.out, /removed mac/);
  noTemp();
});

test('remove: the last machine of a version 1 file is refused; a version 2 file may end up empty', async () => {
  const one = config(v1());
  const before = text(one);
  const r = await run(['remove', 'desk', '--config', one]);
  assert.equal(r.code, 1);
  assert.match(r.err, /at least one machine/);
  assert.equal(text(one), before);
  const two = config();
  assert.equal((await run(['remove', 'desk', '--config', two])).code, 0);
  assert.deepEqual(json(two).machines, []);
});

test('list: one row per machine with projects and collector names; --json has the documented fields', async () => {
  const raw = v2();
  raw.machines.push({ id: 'mac', name: 'Mac mini', os: 'macos', ssh: 'alice@mac', paused: true, collectors: [{ id: 'top' }] });
  const file = config(raw);
  const table = await run(['list', '--config', file]);
  assert.equal(table.code, 0, table.err);
  const lines = table.out.split('\n');
  assert.match(lines[0], /^id\s+name\s+transport\s+os\s+host\s+projects\s+collectors/);
  assert.match(lines.find((l) => l.startsWith('mac')), /^mac\s+Mac mini\s+ssh\s+macos\s+alice@mac\s+app\s+health, processes, top\s+\[paused\]$/);
  const j = JSON.parse((await run(['list', '--json', '--config', file])).out);
  assert.equal(j.version, 2);
  assert.deepEqual(j.warnings, []);
  assert.deepEqual(j.machines[1], { id: 'mac', name: 'Mac mini', transport: 'ssh', os: 'macos', host: 'mac', user: 'alice', paused: true, projects: ['app'], collectors: j.machines[1].collectors });
  assert.deepEqual(j.machines[1].collectors.slice(0, 3), ['health', 'processes', 'top']);
  assert.deepEqual([j.machines[0].host, j.machines[0].user, j.machines[0].transport], [null, null, 'local']);
  assert.equal((await run(['list', '--config', path.join(dir, 'missing.json')])).code, 1);
});

test('expand: the entries a machine runs after defaults and projects; one id or all; unknown id exits 1', async () => {
  const raw = v2();
  raw.machines.push({ id: 'mac', os: 'macos', ssh: 'alice@mac' });
  const file = config(raw);
  const one = JSON.parse((await run(['expand', 'mac', '--config', file])).out);
  assert.deepEqual(one.machines.map((m) => m.id), ['mac']);
  const processes = one.machines[0].collectors.find((c) => c.name === 'processes');
  assert.deepEqual(processes.options.targetDirs, ['~/work/app*/target']);
  assert.ok(processes.options.projectPatterns.some((p) => p.projectId === 'app'));
  assert.deepEqual(one.machines[0].skipped, []);
  assert.equal(JSON.parse((await run(['expand', '--config', file])).out).machines.length, 2);
  assert.equal((await run(['expand', 'nope', '--config', file])).code, 1);
});

test('--profile: reads <name>.json beside the default config; with --config or a bad name it exits 2', async () => {
  const home = path.join(dir, 'profile-home');
  const saved = { APPDATA: process.env.APPDATA, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME };
  process.env.APPDATA = home;
  process.env.XDG_CONFIG_HOME = home;
  try {
    // The default config folder is <APPDATA|XDG_CONFIG_HOME>/machine-monitor: put the profile there.
    mkdirSync(path.join(home, 'machine-monitor'), { recursive: true });
    writeFileSync(path.join(home, 'machine-monitor', 'work.json'), JSON.stringify(v2()));
    const ok = await run(['list', '--json', '--profile', 'work']);
    assert.equal(ok.code, 0, ok.err);
    assert.equal(JSON.parse(ok.out).machines[0].id, 'desk');
    assert.equal((await run(['list', '--profile', 'work', '--config', config()])).code, 2);
    for (const bad of ['Work', '../work', 'a b', '']) assert.equal((await run(['list', '--profile', bad])).code, 2, bad);
    assert.equal((await run(['list', '--profile', 'absent'])).code, 1, 'a missing profile file is a file error');
    const created = await run(['init', '--profile', 'fresh']);
    assert.equal(created.code, 0, created.err);
    assert.equal(JSON.parse(readFileSync(path.join(home, 'machine-monitor', 'fresh.json'), 'utf8')).version, 2);
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});
