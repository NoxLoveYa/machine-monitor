import test from 'node:test';
import assert from 'node:assert/strict';
import { gunzipSync } from 'node:zlib';
import { quotePs, quoteSh, pathArg, isToken } from '../src/quote.mjs';
import { combine, splitSections, minify, encodePowerShell, remoteCommand, localCommand } from '../src/script.mjs';
import { sshArgs, commandFor } from '../src/runner.mjs';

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
  assert.match(r, /^sh -c "\$\(printf %s [A-Za-z0-9+/=]+ \| base64 --decode\)"$/);
  assert.match(remoteCommand('windows', 'Get-Date'), /^powershell -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand [A-Za-z0-9+/=]+$/);
});

test('ssh arguments: the user and host are separate arguments, batch mode, key only when set', () => {
  const m = { transport: 'ssh', os: 'windows', ssh: { host: 'host.example', user: 'alice smith', identityFile: '/keys/id_demo', port: 2222 } };
  const args = sshArgs(m, 'CMD');
  assert.deepEqual(args.slice(-6), ['-p', '2222', '-l', 'alice smith', 'host.example', 'CMD']);
  assert.ok(args.includes('BatchMode=yes'));
  assert.ok(args.includes('/keys/id_demo'));
  assert.equal(sshArgs({ ...m, ssh: { host: 'h.example' } }, 'C').includes('-i'), false);
  assert.equal(commandFor(m, 'Get-Date').file, 'ssh');
});
