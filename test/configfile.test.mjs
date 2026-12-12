import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, readdirSync, existsSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { MAX_CONFIG_BYTES, ConfigFileError, UsageError, profilePath, resolveConfigFile, readRaw, writeConfig } from '../src/configfile.mjs';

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

test('readRaw: strips a BOM, returns the stat, and its errors never name the file', () => {
  const file = fresh('﻿{"a":1}');
  const { raw, stat } = readRaw(file);
  assert.deepEqual(raw, { a: 1 });
  assert.deepEqual(stat, { mtimeMs: statSync(file).mtimeMs, size: statSync(file).size });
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
  const { stat } = readRaw(file);
  const backup = writeConfig(file, { b: [1, 2], a: 2 }, stat);
  assert.equal(backup, `${file}.bak`);
  assert.equal(readFileSync(backup, 'utf8'), old);
  assert.equal(readFileSync(file, 'utf8'), '{\n  "b": [\n    1,\n    2\n  ],\n  "a": 2\n}\n');
  assert.deepEqual(readdirSync(dir).filter((f) => f.includes('.tmp-')), []);
  // The backup is rolling: a second write replaces it with the file as it was before that write.
  writeConfig(file, { c: 3 }, readRaw(file).stat);
  assert.equal(JSON.parse(readFileSync(backup, 'utf8')).a, 2);
});

test('writeConfig: a file changed between the read and the rename is left as it is, with no temp file and no new backup', () => {
  const file = fresh('{"a":1}');
  const { stat } = readRaw(file);
  writeFileSync(file, '{"a":1,"edited":"by someone else"}');
  assert.throws(() => writeConfig(file, { a: 2 }, stat), /changed while editing; run again/);
  assert.equal(readFileSync(file, 'utf8'), '{"a":1,"edited":"by someone else"}');
  assert.equal(existsSync(`${file}.bak`), false);
  assert.deepEqual(readdirSync(dir).filter((f) => f.includes('.tmp-')), []);
  const gone = fresh('{"a":1}');
  const before = readRaw(gone).stat;
  rmSync(gone);
  assert.throws(() => writeConfig(gone, { a: 2 }, before), /changed while editing/);
  assert.deepEqual(readdirSync(dir).filter((f) => f.includes('.tmp-')), []);
});
