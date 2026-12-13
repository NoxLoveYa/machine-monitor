import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, readdirSync, existsSync, rmSync, statSync, lstatSync, symlinkSync, utimesSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { MAX_CONFIG_BYTES, ConfigFileError, UsageError, profilePath, resolveConfigFile, readRaw, writeConfig, renameWithRetry } from '../src/configfile.mjs';

const dir = mkdtempSync(path.join(tmpdir(), 'mm-configfile-'));
after(() => rmSync(dir, { recursive: true, force: true }));
let counter = 0;
const fresh = (text) => {
  const file = path.join(dir, `c${counter++}.json`);
  writeFileSync(file, text);
  return file;
};

test('profilePath: <name>.json beside the default config; a name outside the id rule is a usage error', () => {
  const base = path.join(dir, 'machine-monitor', 'config.json');
  assert.equal(profilePath('app', base), path.join(dir, 'machine-monitor', 'app.json'));
  for (const bad of ['', 'Upper', '../x', 'a/b', 'a.b', 'x'.repeat(33), '-x']) assert.throws(() => profilePath(bad, base), UsageError, bad);
});

test('resolveConfigFile: --config, --profile or the default; both together is a usage error', () => {
  const base = path.join(dir, 'machine-monitor', 'config.json');
  assert.equal(resolveConfigFile({}, base), base);
  assert.equal(resolveConfigFile({ config: 'x.json' }, base), 'x.json');
  assert.equal(resolveConfigFile({ profile: 'work' }, base), path.join(dir, 'machine-monitor', 'work.json'));
  assert.throws(() => resolveConfigFile({ config: 'x.json', profile: 'work' }, base), (err) => err instanceof UsageError && err.exitCode === 2);
});

test('readRaw: strips a BOM, returns the text it read, and its errors never name the file', () => {
  const file = fresh('﻿{"a":1}');
  const { raw, text } = readRaw(file);
  assert.deepEqual(raw, { a: 1 });
  assert.equal(text, '﻿{"a":1}', 'the text as read, BOM included');
  const cases = [path.join(dir, 'missing.json'), fresh('{ nope'), fresh(' '.repeat(MAX_CONFIG_BYTES + 1)), dir];
  for (const bad of cases) {
    assert.throws(() => readRaw(bad), (err) => err instanceof ConfigFileError && !err.message.includes(dir), bad);
  }
  assert.throws(() => readRaw(cases[0]), /file not found/);
  assert.throws(() => readRaw(cases[2]), /larger than 1 MB/);
});

test('writeConfig: 2-space JSON with a trailing newline, the old file as .bak, no temp file left', () => {
  const old = '{"a":1,"b":[1,2]}';
  const file = fresh(old);
  const { text } = readRaw(file);
  const backup = writeConfig(file, { b: [1, 2], a: 2 }, text);
  assert.equal(backup, `${file}.bak`);
  assert.equal(readFileSync(backup, 'utf8'), old);
  assert.equal(readFileSync(file, 'utf8'), '{\n  "b": [\n    1,\n    2\n  ],\n  "a": 2\n}\n');
  assert.deepEqual(readdirSync(dir).filter((f) => f.includes('.tmp-')), []);
  // The backup is rolling: a second write replaces it with the file as it was before that write.
  writeConfig(file, { c: 3 }, readRaw(file).text);
  assert.equal(JSON.parse(readFileSync(backup, 'utf8')).a, 2);
});

test('writeConfig: a file changed between the read and the rename is left as it is, with no temp file and no new backup', () => {
  const file = fresh('{"a":1}');
  const { text } = readRaw(file);
  writeFileSync(file, '{"a":1,"edited":"by someone else"}');
  assert.throws(() => writeConfig(file, { a: 2 }, text), /changed while editing; run again/);
  assert.equal(readFileSync(file, 'utf8'), '{"a":1,"edited":"by someone else"}');
  assert.equal(existsSync(`${file}.bak`), false);
  assert.deepEqual(readdirSync(dir).filter((f) => f.includes('.tmp-')), []);
  const gone = fresh('{"a":1}');
  const before = readRaw(gone).text;
  rmSync(gone);
  assert.throws(() => writeConfig(gone, { a: 2 }, before), /changed while editing/);
  assert.deepEqual(readdirSync(dir).filter((f) => f.includes('.tmp-')), []);
});

test('writeConfig: an edit of the same size and time (content only) is still noticed', () => {
  const file = fresh('{"a":1}');
  const { text } = readRaw(file);
  const { atime, mtime } = statSync(file);
  writeFileSync(file, '{"a":2}'); // same size
  utimesSync(file, atime, mtime); // same mtime
  assert.throws(() => writeConfig(file, { a: 3 }, text), /changed while editing/);
  assert.equal(readFileSync(file, 'utf8'), '{"a":2}');
  assert.equal(existsSync(`${file}.bak`), false);
});

test('writeConfig: a stale temp file of another run is not deleted when this run cannot create its own', () => {
  const file = fresh('{"a":1}');
  const { text } = readRaw(file);
  const stale = `${file}.tmp-${process.pid}`;
  writeFileSync(stale, 'left by an earlier crash');
  assert.throws(() => writeConfig(file, { a: 2 }, text), ConfigFileError);
  assert.equal(readFileSync(stale, 'utf8'), 'left by an earlier crash', 'not ours: left alone');
  assert.equal(readFileSync(file, 'utf8'), '{"a":1}');
  rmSync(stale);
});

test('renameWithRetry: on win32 EPERM and EBUSY are retried (5 tries, 50 ms apart); other codes and other platforms are not', () => {
  const failing = (code, times) => {
    const calls = [];
    return { calls, rename: (a, b) => { calls.push([a, b]); if (calls.length <= times) throw Object.assign(new Error(code), { code }); } };
  };
  const sleeps = [];
  const sleep = (ms) => sleeps.push(ms);
  const two = failing('EPERM', 2);
  renameWithRetry('a', 'b', { platform: 'win32', rename: two.rename, sleep });
  assert.equal(two.calls.length, 3);
  assert.deepEqual(sleeps, [50, 50]);
  const busy = failing('EBUSY', 99);
  assert.throws(() => renameWithRetry('a', 'b', { platform: 'win32', rename: busy.rename, sleep }), { code: 'EBUSY' });
  assert.equal(busy.calls.length, 5);
  for (const [platform, code] of [['linux', 'EPERM'], ['win32', 'EACCES']]) {
    const once = failing(code, 99);
    assert.throws(() => renameWithRetry('a', 'b', { platform, rename: once.rename, sleep }), { code });
    assert.equal(once.calls.length, 1, `${platform} ${code}`);
  }
});

test('writeConfig: a symlinked config stays a symlink; the new text, the temp and the backup go to the real file', { skip: process.platform === 'win32' && 'symlinks need privileges on Windows' }, () => {
  const real = fresh('{"a":1}');
  const link = path.join(dir, `link${counter++}.json`);
  symlinkSync(real, link);
  const { text } = readRaw(link);
  const backup = writeConfig(link, { a: 2 }, text);
  assert.equal(lstatSync(link).isSymbolicLink(), true, 'still a link');
  assert.equal(readFileSync(real, 'utf8'), '{\n  "a": 2\n}\n');
  assert.equal(backup, `${realpathSync(real)}.bak`); // tmpdir() is itself a symlink on macOS
  assert.equal(readFileSync(`${real}.bak`, 'utf8'), '{"a":1}');
  assert.equal(existsSync(`${link}.bak`), false);
  assert.deepEqual(readdirSync(dir).filter((f) => f.includes('.tmp-')), []);
});

test('readRaw: a JSON syntax error says where, never what the file holds', () => {
  const secret = 'secret-host.example';
  const texts = [
    `{"ssh":"alice@${secret}", "os": linux}`, // token error: no position from V8
    `{"ssh":"alice@${secret}","os":"linux"} x`, // position error
    `{"ssh":"alice@${secret}",u}`,
    `{"ssh":"alice@${secret}", "os": undefined}`,
    `{"ssh":"alice@${secret}", "os": "linux"`, // end of input
    `{"ssh":"alice@${secret}", "n": NaN}`,
  ];
  for (const t of texts) {
    assert.throws(() => readRaw(fresh(t)), (err) => err instanceof ConfigFileError && /not valid JSON: \S/.test(err.message) && !/secret|alice|linux|undefined|NaN/.test(err.message), t);
  }
  assert.throws(() => readRaw(fresh(texts[1])), /at line 1, column \d+/);
  assert.throws(() => readRaw(fresh(texts[0])), /unexpected token 'l'/);
});
