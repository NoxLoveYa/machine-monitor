import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { gunzipSync } from 'node:zlib';
import { randomBytes } from 'node:crypto';
import { quotePs, quoteSh, pathArg, isToken, helpers } from '../src/quote.mjs';
import { combine, splitSections, minify, encodePowerShell, remoteCommand, remotePlan, remoteScript, localCommand, streamPlan } from '../src/script.mjs';
import { sshArgs, commandFor, sshReason } from '../src/runner.mjs';
import { systemExecutable } from '../src/executables.mjs';
import { loadCollectors } from '../src/collectors.mjs';
import { procsScript, PROCS_ID } from '../src/procs.mjs';

test('quotePs doubles quotes, including the typographic ones PowerShell also accepts', () => {
  assert.equal(quotePs("a'b"), "'a''b'");
  assert.equal(quotePs('a\u2019b'), "'a\u2019\u2019b'");
  assert.equal(quotePs('$(Remove-Item x); "y"'), `'$(Remove-Item x); "y"'`);
});

test('quoteSh closes and reopens the quote around a single quote', () => {
  assert.equal(quoteSh("it's"), `'it'\\''s'`);
  assert.equal(quoteSh('$(rm -rf /); `x`'), "'$(rm -rf /); `x`'");
});

test('values with a newline, a NUL or no text are refused', () => {
  for (const bad of ['a\nb', 'a\rb', 'a\0b', '', 'x'.repeat(1001), 42, null]) {
    assert.throws(() => quotePs(bad));
    assert.throws(() => quoteSh(bad));
  }
});

test('pathArg expands a leading ~ with the remote account home, never a local path', () => {
  assert.equal(pathArg('macos', '~/work/out'), `"$HOME"'/work/out'`);
  assert.equal(pathArg('linux', '~'), '"$HOME"');
  assert.equal(pathArg('linux', '/var/x y'), "'/var/x y'");
  assert.equal(pathArg('windows', '~\\logs'), "(Join-Path $HOME 'logs')");
  assert.equal(pathArg('windows', 'C:\\a b'), "'C:\\a b'");
  assert.ok(isToken('cargo.exe') && !isToken('a b') && !isToken('a;b'));
});

test('a relative path that starts with "-" is never read as an option by df, head, node', () => {
  assert.equal(pathArg('linux', '-rf'), "'./-rf'");
  assert.equal(pathArg('macos', '--help'), "'./--help'");
  assert.equal(pathArg('linux', '/-x'), "'/-x'");
  assert.equal(pathArg('linux', '~/-x'), `"$HOME"'/-x'`);
  assert.equal(pathArg('windows', '-x'), "'-x'", 'PowerShell gets it as a value after -LiteralPath');
});

test('minify drops blank lines, indentation and whole-line comments only', () => {
  assert.equal(minify('  # note\n\n  echo "# kept"  \n\techo b\n'), 'echo "# kept"\necho b');
});

test('combine wraps each section in markers and splitSections gives them back', () => {
  for (const os of ['windows', 'linux']) {
    const nonce = 'abc123';
    const text = combine(os, [{ id: 'one', script: 'echo 1' }, { id: 'two', script: 'echo 2' }], nonce);
    assert.match(text, /@@mm:abc123:begin:one@@/);
    assert.match(text, /@@mm:abc123:end:two@@/);
  }
  const out = ['noise', '@@mm:n1:begin:a@@', 'x', 'y', '@@mm:n1:end:a@@', '@@mm:n1:begin:b@@', 'z\r', '@@mm:n1:end:b@@', '@@mm:other:begin:c@@', 'q'].join('\n');
  assert.deepEqual(splitSections(out, 'n1'), { a: { text: 'x\ny', complete: true }, b: { text: 'z', complete: true } });
  const cut = splitSections('@@mm:n1:begin:a@@\npartial', 'n1');
  assert.deepEqual(cut.a, { text: 'partial', complete: false });
});

test('a section cannot be forged by output that does not know the nonce', () => {
  const out = '@@mm:n1:begin:a@@\n@@mm:wrong:end:a@@\n@@mm:wrong:begin:evil@@\n@@mm:n1:end:a@@';
  const s = splitSections(out, 'n1');
  assert.deepEqual(Object.keys(s), ['a']);
  assert.equal(s.a.complete, true);
});

test('PowerShell scripts travel as -EncodedCommand; long ones are gzip-compressed inside', () => {
  const short = encodePowerShell('Write-Output 1');
  assert.equal(Buffer.from(short, 'base64').toString('utf16le'), 'Write-Output 1');
  const long = 'Write-Output "x"\n'.repeat(3000);
  const enc = encodePowerShell(long);
  assert.ok(enc.length < 12000 * 2, 'compressed');
  const stub = Buffer.from(enc, 'base64').toString('utf16le');
  const b64 = /FromBase64String\('([^']+)'\)/.exec(stub)[1];
  assert.equal(gunzipSync(Buffer.from(b64, 'base64')).toString('utf8'), long);
});

test('commands: local runs without a shell string; the remote command holds only base64 and fixed words', () => {
  const l = localCommand('linux', 'echo $HOME; echo "a b"');
  assert.deepEqual(l, { file: '/bin/sh', args: ['-c', 'echo $HOME; echo "a b"'] });
  const r = remoteCommand('linux', "echo 'x'; rm -rf $(whoami)");
  assert.match(r, /^sh -c "\$\(printf %s [A-Za-z0-9+/=]+ \| base64 -d\)"$/);
  assert.match(remoteCommand('windows', 'Get-Date'), /^powershell -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand [A-Za-z0-9+/=]+$/);
});

test('ssh arguments: the user and host are separate arguments, batch mode, key only when set', () => {
  const m = { transport: 'ssh', os: 'windows', ssh: { host: 'host.example', user: 'alice smith', identityFile: '/keys/id_demo', port: 2222 } };
  const args = sshArgs(m, 'CMD');
  assert.deepEqual(args.slice(-6), ['-p', '2222', '-l', 'alice smith', 'host.example', 'CMD']);
  assert.ok(args.includes('BatchMode=yes'));
  assert.ok(args.includes('/keys/id_demo'));
  assert.equal(sshArgs({ ...m, ssh: { host: 'h.example' } }, 'C').includes('-i'), false);
  assert.match(commandFor(m, 'Get-Date').file, /ssh(\.exe)?$/);
});

test('ssh ignores what the user ssh config would add: no forwarding, tunnels, local command, master connection or known_hosts writes', () => {
  const args = sshArgs({ transport: 'ssh', os: 'linux', ssh: { host: 'h.example' } }, 'C');
  for (const flag of ['-a', '-x', '-T']) assert.ok(args.includes(flag), flag);
  for (const opt of ['ClearAllForwardings=yes', 'PermitLocalCommand=no', 'UpdateHostKeys=no', 'StrictHostKeyChecking=yes', 'ControlMaster=no', 'ControlPath=none', 'BatchMode=yes']) {
    assert.equal(args[args.indexOf(opt) - 1], '-o', opt);
  }
  assert.equal(args.includes('-q'), false, '-q would hide the reason a connection failed');
  assert.ok(args.includes('LogLevel=ERROR'));
});

// What a machine gets when every built-in collector is on (the longest real script).
async function allBuiltInSections(os) {
  const { registry } = await loadCollectors();
  const options = { ghidra: { projectsDir: 'C:\\work\\ghidra\\projects' }, 'openchamber-heavy': { node: 'C:\\Apps\\OpenChamber\\Server.exe', script: 'C:\\Apps\\OpenChamber\\heavy.cjs' }, 'flag-file': { path: 'C:\\work\\busy' }, 'job-journal': { dir: 'C:\\work\\jobs\\journal' }, 'job-history': { path: 'C:\\work\\jobs\\history.csv' }, 'progress-log': { path: 'C:\\work\\app*\\target\\dev\\checks.log', stepDone: '^(PASS|FAIL):', total: '^steps: ([0-9]+)' }, processes: { targetDirs: ['C:\\work\\app*\\target\\dev'] } };
  const sections = [{ id: PROCS_ID, script: procsScript(os) }];
  for (const [id, { mod }] of registry) {
    if (!mod.os.includes(os) || !mod.script) continue;
    const text = mod.script(os, options[id] || {}, helpers);
    if (text) sections.push({ id: `${id}.0`, script: text });
  }
  return sections;
}

// The script a Windows remote receives on stdin: one line of gzip + base64.
const fromStdin = (stdin) => gunzipSync(Buffer.from(stdin.trim(), 'base64')).toString('utf8');

test('Windows over ssh: the command line is a short stub whatever the script; the script travels on stdin, whole', async () => {
  const script = combine('windows', await allBuiltInSections('windows'), 'abcdef012345');
  const plan = remotePlan('windows', script, 8000);
  assert.ok(plan.command.length < 1300, `${plan.command.length} characters`);
  assert.equal(plan.command, remotePlan('windows', 'Get-Date', 8000).command, 'the same stub for every script');
  assert.match(plan.command, /^powershell -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand [A-Za-z0-9+/=]+$/);
  assert.match(plan.stdin, /^[A-Za-z0-9+/=]+\n$/, 'one line');
  assert.ok(fromStdin(plan.stdin).endsWith(script));
  // Random text does not compress: far past what cmd.exe accepts (8191), and still delivered.
  const noise = randomBytes(9000).toString('base64');
  const big = remotePlan('windows', noise, 8000);
  assert.ok(big.command.length < 1300);
  assert.ok(fromStdin(big.stdin).endsWith(noise));
  assert.equal(remotePlan('linux', noise).stdin, undefined, 'POSIX needs no stdin');
});

test('a remote script starts with a watchdog that ends the remote command after the timeout (ssh -T sends no hang-up)', () => {
  const decode = (command) => Buffer.from(/printf %s ([A-Za-z0-9+/=]+) \|/.exec(command)[1], 'base64').toString('utf8');
  const posix = decode(remoteCommand('linux', 'echo hi\n', 8000));
  assert.ok(posix.startsWith("( sleep 10 & s=$!; trap 'kill $s 2>/dev/null; exit 0' TERM; wait $s; kill -KILL 0 ) >/dev/null 2>&1 & w=$!\n"), posix);
  assert.ok(posix.trimEnd().endsWith('kill $w'), posix);
  assert.ok(posix.includes('echo hi'));
  assert.ok(decode(remoteCommand('macos', 'echo hi', 1500)).startsWith('( sleep 4 & s=$!;'), 'seconds are rounded up, plus 2');
  const win = fromStdin(remotePlan('windows', 'Get-Date', 8000).stdin);
  assert.match(win, /^\$w=\[PowerShell\]::Create\(\);\$null=\$w\.AddScript\('Start-Sleep 10;taskkill \/pid '\+\$PID\+' \/t \/f'\)\.BeginInvoke\(\)\nGet-Date$/);
});

test('the Windows stub starts a read watchdog before it reads stdin, with a bound; the read clears it (no leak when stdin stalls)', () => {
  const stubOf = (command) => Buffer.from(/-EncodedCommand ([A-Za-z0-9+/=]+)$/.exec(command)[1], 'base64').toString('utf16le');
  // one-shot: the poll's watchdog (timeout 8000 -> 10 s) plus a margin of 10 s
  const one = stubOf(remotePlan('windows', 'Get-Date', 8000).command);
  const watchdog = one.indexOf("AddScript('Start-Sleep 20;if(![AppDomain]::CurrentDomain.GetData(''m'')){taskkill /pid '+$PID+' /t /f}').BeginInvoke()");
  const read = one.indexOf('[Console]::In.ReadLine()');
  const done = one.indexOf("[AppDomain]::CurrentDomain.SetData('m',1)");
  assert.ok(watchdog > 0 && read > watchdog, `watchdog starts before the read: ${one}`);
  assert.ok(done > read, 'the flag is set once the read returned');
  assert.doesNotMatch(one, /\$env:/, 'the flag is no environment variable: every child the script starts would inherit it');
  assert.ok(one.endsWith('iex $r.ReadToEnd()'));
  assert.match(stubOf(remotePlan('windows', 'Get-Date', 1500).command), /Start-Sleep 14;/, 'bound follows the timeout: ceil(1.5)+2+10');
  // persistent session: the same bound, from the machine's timeout
  assert.match(stubOf(streamPlan('windows', '"x"', 8000).command), /Start-Sleep 20;if\(!\[AppDomain\]/);
  assert.match(stubOf(streamPlan('windows', '"x"', 1500).command), /Start-Sleep 14;/);
  // stays far below cmd.exe's 8191 characters
  assert.ok(remotePlan('windows', 'x', 8000).command.length < 1300);
});

test('the one-shot watchdog leaves no sleep behind once the script is done', { skip: process.platform === 'win32' && 'POSIX only' }, async () => {
  const timeoutMs = 20000; // the watchdog's sleep is 22 s: a left-over one outlives the test
  // the script runs long enough for the subshell to be waiting on its sleep (a script that ends within a millisecond of the start is a
  // race of the pattern itself, see remoteScript): a few runs, one after the other
  for (const script of ['echo hi; sleep 0.3', 'sleep 0.3; echo bye', 'sleep 0.3']) {
    const child = spawn('/bin/sh', ['-c', remoteScript('linux', script, timeoutMs)], { stdio: ['ignore', 'ignore', 'ignore'], detached: true });
    try {
      await new Promise((resolve) => child.on('exit', resolve));
      const members = () =>
        execFileSync('ps', ['-A', '-o', 'pid=,pgid=,args='], { encoding: 'utf8' })
          .split('\n')
          .map((l) => l.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/))
          .filter((m) => m && Number(m[2]) === child.pid)
          .map((m) => m[3]);
      // an event to wait on, not a fixed sleep: the TERM of `kill $w` is handled asynchronously, and on a busy machine a little late. The
      // sleep itself lives 22 s, so a leftover one is still there when this gives up.
      const end = Date.now() + 10_000;
      while (members().length && Date.now() < end) await new Promise((r) => setTimeout(r, 25));
      assert.deepEqual(members(), [], `the watchdog and its sleep are gone with the script: ${script}`);
    } finally {
      try {
        process.kill(-child.pid, 'SIGKILL'); // our own process group, by pid
      } catch {
        /* already gone */
      }
    }
  }
});

test('system programs are taken from System32 by full path on Windows; the ssh path can come from the config', () => {
  const win = { platform: 'win32', env: { SystemRoot: 'C:\\Windows' }, exists: () => true };
  assert.equal(systemExecutable('powershell', win), 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
  assert.equal(systemExecutable('taskkill', win), 'C:\\Windows\\System32\\taskkill.exe');
  assert.equal(systemExecutable('rundll32', win), 'C:\\Windows\\System32\\rundll32.exe');
  assert.equal(systemExecutable('ssh', win), 'C:\\Windows\\System32\\OpenSSH\\ssh.exe');
  assert.equal(systemExecutable('ssh', { ...win, exists: () => false }), 'ssh', 'no built-in OpenSSH: ssh from PATH');
  assert.equal(systemExecutable('ssh', { ...win, sshPath: 'D:\\tools\\ssh.exe' }), 'D:\\tools\\ssh.exe');
  assert.equal(systemExecutable('ssh', { platform: 'linux' }), 'ssh');
  assert.equal(systemExecutable('ssh', { platform: 'linux', sshPath: '/opt/bin/ssh' }), '/opt/bin/ssh');
  assert.equal(systemExecutable('rundll32', { platform: 'darwin' }), 'rundll32');
  assert.equal(localCommand('windows', 'Get-Date', (n) => `<${n}>`).file, '<powershell>');
  assert.equal(commandFor({ transport: 'ssh', os: 'linux', sshPath: '/opt/bin/ssh', ssh: { host: 'h.example' } }, 'x').file, '/opt/bin/ssh');
});

test('ssh failures show the real reason; a host key that is not trusted says how to fix it', () => {
  const m = { transport: 'ssh', ssh: { host: 'h.example' } };
  assert.equal(sshReason(m, 255, 'ssh: connect to host h.example port 22: Connection timed out\n'), 'ssh: connect to host h.example port 22: Connection timed out');
  assert.equal(sshReason(m, 255, 'Permission denied (publickey).\n'), 'Permission denied (publickey).');
  assert.match(sshReason(m, 255, '@@@@@@@@@@\n@ WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED! @\n@@@@@@@@@@\nHost key verification failed.\n'), /run "ssh h\.example" once by hand/);
  assert.equal(sshReason(m, 255, ''), 'ssh connection failed');
  assert.equal(sshReason({ transport: 'local' }, 3, 'oops\nmore'), 'oops');
});
