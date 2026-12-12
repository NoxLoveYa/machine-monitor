import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { main } from '../src/cli.mjs';
import { probeOs, ProbeError, hostKeyHint, UNIX_SCRIPT, WINDOWS_SCRIPT } from '../src/probe.mjs';
import { commandFor, sshArgs } from '../src/runner.mjs';
import { remotePlan } from '../src/script.mjs';

const dir = mkdtempSync(path.join(tmpdir(), 'mm-probe-'));
after(() => rmSync(dir, { recursive: true, force: true }));
let counter = 0;

const ssh = { host: 'mac', user: 'alice' };
const HOST_KEY = 'No ED25519 host key is known for mac and you have requested strict checking.\r\nHost key verification failed.\r\n';
const ok = (stdout) => ({ ok: true, code: 0, stdout, stderr: '' });
const exit = (code, stderr = '') => ({ ok: true, code, stdout: '', stderr });
const unix = (name, kernel = '6.1') => ok(`@@mm-os:${name}:${kernel}@@\n`);

// A fake runner: answers by the machine's os ("linux" = the uname step, "windows" = the stub step) and records every call.
function fake(answers) {
  const calls = [];
  const runner = async (machine, script) => {
    calls.push({ machine, script });
    const answer = answers[machine.os];
    if (!answer) throw new Error(`unexpected ${machine.os} probe`);
    return answer;
  };
  return { runner, calls };
}

test('Darwin and Linux are read from the marker line of uname -s; no second probe', async () => {
  for (const [out, os] of [['Darwin', 'macos'], ['Linux', 'linux']]) {
    const { runner, calls } = fake({ linux: unix(out) });
    assert.equal(await probeOs({ ssh, os: 'auto' }, { runner }), os);
    assert.equal(calls.length, 1);
    assert.match(calls[0].script, /uname -s/);
    assert.ok(calls[0].script.includes('@@mm-os:'));
  }
});

test('no POSIX answer: the Windows stub runs a fixed script that prints windows', async () => {
  const { runner, calls } = fake({ linux: exit(1, "'sh' is not recognized as an internal or external command"), windows: ok('@@mm-os:windows@@\r\n') });
  assert.equal(await probeOs({ ssh, os: 'auto' }, { runner }), 'windows');
  assert.deepEqual(calls.map((c) => [c.machine.os, c.script]), [['linux', UNIX_SCRIPT], ['windows', WINDOWS_SCRIPT]]);
});

test('neither answers: a ProbeError (exit 3) that says to pass --os', async () => {
  const { runner } = fake({ linux: unix('FreeBSD'), windows: exit(1) });
  await assert.rejects(probeOs({ ssh, os: 'auto' }, { runner }), (err) => err instanceof ProbeError && err.exitCode === 3 && err.kind === 'unknown' && /pass --os/.test(err.message));
});

test('probe arguments are the ones a poll uses: sshArgs() and the remote plan, 8 s timeout', async () => {
  const full = { host: 'mac', user: 'alice', port: 2222, identityFile: '~/.ssh/monitor_key' };
  const { runner, calls } = fake({ linux: exit(1), windows: ok('@@mm-os:windows@@\n') });
  await probeOs({ ssh: full, os: 'auto', sshPath: 'my-ssh' }, { runner });
  for (const { machine, script } of calls) {
    assert.equal(machine.transport, 'ssh');
    assert.equal(machine.timeoutMs, 8000);
    assert.equal(machine.sshPath, 'my-ssh');
    const { command, stdin } = remotePlan(machine.os, script, 8000);
    const built = commandFor(machine, script);
    assert.deepEqual(built.args, sshArgs(machine, command));
    assert.equal(built.file, 'my-ssh');
    assert.equal(built.stdin, stdin);
    assert.ok(built.args.includes('StrictHostKeyChecking=yes'));
    assert.ok(built.args.includes('BatchMode=yes'));
  }
});

test('the default runner is the real run(): a missing ssh program is a failed probe, not a crash', async () => {
  await assert.rejects(probeOs({ ssh, os: 'auto', sshPath: path.join(dir, 'no-such-ssh') }), (err) => err instanceof ProbeError && err.kind === 'failed' && /not found/.test(err.message));
});

test('exit 255 with a host key message: the hint, no second probe', async () => {
  const { runner, calls } = fake({ linux: exit(255, HOST_KEY) });
  const err = await probeOs({ ssh: { host: 'mac', user: 'alice', port: 2222, identityFile: '~/.ssh/monitor_key' }, os: 'auto' }, { runner }).catch((e) => e);
  assert.ok(err instanceof ProbeError);
  assert.equal(err.kind, 'hostkey');
  assert.equal(err.exitCode, 3);
  assert.match(err.message, /mac is not in your known_hosts/);
  assert.match(err.message, /\n {2}ssh -p 2222 -i ~\/\.ssh\/monitor_key -l alice mac exit\n/);
  assert.match(err.message, /nothing written/);
  assert.equal(calls.length, 1);
});

test('the hint (POSIX host) quotes values outside [\\w.@~/:-] with single quotes and gives the user as -l', () => {
  const posix = { windows: false };
  assert.equal(hostKeyHint({ host: 'mac', user: 'alice' }, posix), 'ssh -l alice mac exit');
  assert.equal(hostKeyHint({ host: 'mac' }, posix), 'ssh mac exit');
  assert.equal(hostKeyHint({ host: 'mac', user: 'a b', identityFile: "C:\\keys\\it's" }, posix), "ssh -i 'C:\\keys\\it'\\''s' -l 'a b' mac exit");
});

test('the hint on a Windows host uses double quotes (cmd.exe does not read single quotes) and the configured ssh program', () => {
  const win = { windows: true };
  assert.equal(hostKeyHint({ host: 'laptop', user: 'First Last' }, win), 'ssh -l "First Last" laptop exit');
  assert.equal(hostKeyHint({ host: 'laptop', user: 'DOM\\bob', identityFile: 'C:\\keys\\First Last\\k', port: 2222 }, win), 'ssh -p 2222 -i "C:\\keys\\First Last\\k" -l DOM\\bob laptop exit');
  assert.equal(hostKeyHint({ host: 'laptop', identityFile: 'C:\\my keys\\' }, win), 'ssh -i "C:\\my keys\\\\" laptop exit');
  assert.equal(hostKeyHint({ host: 'laptop', user: 'alice' }, { ...win, sshPath: 'C:\\Program Files\\OpenSSH\\ssh.exe' }), '"C:\\Program Files\\OpenSSH\\ssh.exe" -l alice laptop exit');
  assert.equal(hostKeyHint({ host: 'mac', user: 'alice' }, { windows: false, sshPath: 'my-ssh' }), 'my-ssh -l alice mac exit');
});

test('a host key failure shows the hint with the configured sshPath', async () => {
  const { runner } = fake({ linux: exit(255, HOST_KEY) });
  const err = await probeOs({ ssh, os: 'auto', sshPath: 'my-ssh' }, { runner }).catch((e) => e);
  assert.match(err.message, /\n {2}my-ssh .*-l alice mac exit\n/);
});

test('a chatty login (banner before uname, echo in ~/.bashrc) does not break detection', async () => {
  for (const [stdout, os] of [
    ['Welcome to box\nLast login: today\n@@mm-os:Linux:6.1@@\nbye\n', 'linux'],
    ['Linux\n@@mm-os:Darwin:23@@\r\n', 'macos'],
  ]) {
    const { runner, calls } = fake({ linux: ok(stdout) });
    assert.equal(await probeOs({ ssh, os: 'auto' }, { runner }), os);
    assert.equal(calls.length, 1);
  }
  // a banner that is only the word the old probe looked for proves nothing
  const { runner } = fake({ linux: ok('Linux\n'), windows: exit(1) });
  await assert.rejects(probeOs({ ssh, os: 'auto' }, { runner }), (err) => err.kind === 'unknown');
});

test('the Windows stub is found behind a CLIXML preamble', async () => {
  const clixml = '#< CLIXML\r\n<Objs Version="1.1" xmlns="http://schemas.microsoft.com/powershell/2004/04"><Obj S="progress"/></Objs>\r\n@@mm-os:windows@@\r\n';
  const { runner } = fake({ linux: exit(1), windows: ok(clixml) });
  assert.equal(await probeOs({ ssh, os: 'auto' }, { runner }), 'windows');
});

test('a WSL login shell (uname -r names Microsoft or WSL) is refused: it answers Linux for a Windows host', async () => {
  for (const kernel of ['6.6-microsoft-standard-WSL2', '4.4-Microsoft']) {
    const { runner, calls } = fake({ linux: unix('Linux', kernel) });
    const err = await probeOs({ ssh, os: 'auto' }, { runner }).catch((e) => e);
    assert.ok(err instanceof ProbeError && err.exitCode === 3 && err.kind === 'wsl', kernel);
    assert.match(err.message, /WSL shell detected: pass --os windows or --os linux/);
    assert.equal(calls.length, 1);
  }
  const { runner } = fake({ linux: unix('Linux', '6.8.0-generic') });
  assert.equal(await probeOs({ ssh, os: 'auto' }, { runner }), 'linux');
});

test('add: a WSL shell exits 3 and writes nothing; --os windows writes the entry with a warning', async () => {
  const file = config();
  const before = text(file);
  const wsl = () => withRunner({ linux: unix('Linux', '6.6-microsoft-standard-WSL2') }).deps;
  const r = await run(['add', 'pc', '--ssh', 'alice@mac', '--config', file], wsl());
  assert.equal(r.code, 3);
  assert.match(r.err, /--os windows or --os linux/);
  assert.equal(text(file), before);
  const forced = await run(['add', 'pc', '--ssh', 'alice@mac', '--os', 'windows', '--config', file], wsl());
  assert.equal(forced.code, 0, forced.err);
  assert.match(forced.out, /warning: WSL shell detected/);
  assert.equal(json(file).machines[1].os, 'windows');
});

test('add --root on a version 1 file is refused before anything is probed or written', async () => {
  const file = config({ machines: [{ id: 'desk', os: 'windows', transport: 'local' }] });
  const before = text(file);
  const { deps, calls } = withRunner({ linux: unix('Darwin') });
  const r = await run(['add', 'mac', '--ssh', 'alice@mac', '--root', '~/work', '--config', file], deps);
  assert.equal(r.code, 1);
  assert.match(r.err, /--root needs version 2: run migrate first/);
  assert.equal(text(file), before);
  assert.equal(calls.length, 0);
  assert.equal((await run(['add', 'mac', '--ssh', 'alice@mac', '--root', '~/work', '--config', config()], deps)).code, 0, 'a version 2 file takes --root');
});

test('another ssh failure (exit 255, timeout) is a failed probe with the reason', async () => {
  const refused = await probeOs({ ssh }, { runner: fake({ linux: exit(255, 'ssh: connect to host mac port 22: Connection refused\r\n') }).runner }).catch((e) => e);
  assert.equal(refused.kind, 'failed');
  assert.match(refused.message, /Connection refused/);
  const slow = await probeOs({ ssh }, { runner: fake({ linux: { ok: false, stdout: '', stderr: '', error: 'timed out after 8 s' } }).runner }).catch((e) => e);
  assert.equal(slow.kind, 'failed');
  assert.match(slow.message, /timed out after 8 s/);
});

test('--os that contradicts the probe is a plain error (exit 1); a matching one passes', async () => {
  const { runner } = fake({ linux: unix('Darwin') });
  await assert.rejects(probeOs({ ssh, os: 'windows' }, { runner }), (err) => !(err instanceof ProbeError) && /--os windows contradicts .* macos/.test(err.message));
  assert.equal(await probeOs({ ssh, os: 'macos' }, { runner }), 'macos');
});

// --- through `add` ---

const here = () => ({ version: 2, machines: [{ id: 'desk', os: 'windows' }] });
function config(raw = here()) {
  const file = path.join(dir, `case${counter++}.json`);
  writeFileSync(file, `${JSON.stringify(raw, null, 2)}\n`);
  return file;
}
const text = (file) => readFileSync(file, 'utf8');
const json = (file) => JSON.parse(text(file));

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
const withRunner = (answers) => {
  const { runner, calls } = fake(answers);
  return { deps: { probe: (args) => probeOs(args, { runner }) }, calls };
};

test('add over ssh writes the probed os and says what was probed', async () => {
  const file = config();
  const { deps } = withRunner({ linux: unix('Darwin') });
  const r = await run(['add', 'mac', '--ssh', 'alice@mac', '--config', file], deps);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(json(file).machines[1], { id: 'mac', os: 'macos', ssh: 'alice@mac' });
  assert.match(r.out, /probing mac over ssh \(read-only: uname -s\) \.\.\. macos/);
  assert.equal(readdirSync(dir).some((f) => f.includes('known_hosts')), false);
});

test('add: an unknown host key prints the hint, writes nothing and exits 3', async () => {
  const file = config();
  const before = text(file);
  const { deps, calls } = withRunner({ linux: exit(255, HOST_KEY) });
  const r = await run(['add', 'mac', '--ssh', 'alice@mac', '--key', '~/.ssh/monitor_key', '--config', file], deps);
  assert.equal(r.code, 3);
  assert.match(r.err, /mac is not in your known_hosts/);
  assert.match(r.err, /ssh -i ~\/\.ssh\/monitor_key -l alice mac exit/);
  assert.match(r.err, /nothing written/);
  assert.equal(text(file), before);
  assert.equal(calls.length, 1);
});

test('add --os with an unknown host key writes the entry anyway, with the hint as a warning', async () => {
  const file = config();
  const { deps } = withRunner({ linux: exit(255, HOST_KEY) });
  const r = await run(['add', 'mac', '--ssh', 'alice@mac', '--os', 'macos', '--config', file], deps);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /warning: mac is not in your known_hosts/);
  assert.match(r.out, /ssh -l alice mac exit/);
  assert.deepEqual(json(file).machines[1], { id: 'mac', os: 'macos', ssh: 'alice@mac' });
});

test('add: neither OS answers -> exit 3 asking for --os; with --os it is written with a warning', async () => {
  const file = config();
  const before = text(file);
  const none = withRunner({ linux: unix('FreeBSD'), windows: exit(1) });
  const r = await run(['add', 'box', '--ssh', 'alice@mac', '--config', file], none.deps);
  assert.equal(r.code, 3);
  assert.match(r.err, /pass --os/);
  assert.equal(text(file), before);
  const forced = await run(['add', 'box', '--ssh', 'alice@mac', '--os', 'linux', '--config', file], withRunner({ linux: unix('FreeBSD'), windows: exit(1) }).deps);
  assert.equal(forced.code, 0, forced.err);
  assert.match(forced.out, /warning: could not tell the OS/);
  assert.equal(json(file).machines[1].os, 'linux');
});

test('add: --os that contradicts the probe exits 1 and writes nothing', async () => {
  const file = config();
  const before = text(file);
  const r = await run(['add', 'mac', '--ssh', 'alice@mac', '--os', 'windows', '--config', file], withRunner({ linux: unix('Darwin') }).deps);
  assert.equal(r.code, 1);
  assert.match(r.err, /--os windows contradicts/);
  assert.equal(text(file), before);
});

test('add: the config\'s sshPath reaches the probe', async () => {
  const file = config({ ...here(), sshPath: 'my-ssh' });
  const { deps, calls } = withRunner({ linux: unix('Linux') });
  assert.equal((await run(['add', 'box', '--ssh', 'alice@mac', '--config', file], deps)).code, 0);
  assert.equal(calls[0].machine.sshPath, 'my-ssh');
});
