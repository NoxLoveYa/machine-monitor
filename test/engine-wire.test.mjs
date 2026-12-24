// The engine's wire: command lines however they arrive, and a reader of stdout that is slow or gone.

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createLineReader, createWriter } from '../src/engine/lines.mjs';

const dir = mkdtempSync(path.join(tmpdir(), 'mm-wire-'));
after(() => rmSync(dir, { recursive: true, force: true }));

test('command lines split over chunks or joined in one are each handed on once; an overlong one is dropped', () => {
  const lines = [];
  const logs = [];
  const feed = createLineReader((l) => lines.push(l), (l) => logs.push(l));
  feed('{"a":');
  feed('1}\n{"b":2}\n\n{"c"');
  feed(':3}\r\n');
  assert.deepEqual(lines.map((l) => JSON.parse(l)), [{ a: 1 }, { b: 2 }, { c: 3 }]);
  feed('x'.repeat(70_000));
  feed('\n{"d":4}\n');
  assert.equal(logs.length, 1);
  assert.deepEqual(lines.slice(3), ['{"d":4}']);
});

// A sink whose writes end when the test says so.
function heldSink() {
  const written = [];
  let done;
  const sink = (line, callback) => {
    written.push(JSON.parse(line));
    done = callback;
  };
  return { sink, written, release: (err) => done(err) };
}

test('a slow reader gets the latest view and job, every notice in order, and no queue of old views', async () => {
  const { sink, written, release } = heldSink();
  const writer = createWriter(sink);
  writer.send({ type: 'view', n: 1 });
  for (let n = 2; n <= 50; n++) writer.send({ type: 'view', n });
  writer.send({ type: 'job', n: 1 });
  writer.send({ type: 'job', n: 2 });
  writer.send({ type: 'notice', n: 1 });
  writer.send({ type: 'notice', n: 2 });
  const flushed = writer.flushed();
  for (let i = 0; i < 5; i++) release();
  await flushed;
  assert.deepEqual(written.map((m) => `${m.type} ${m.n}`), ['view 1', 'notice 1', 'notice 2', 'view 50', 'job 2']);
});

test('a dropped message type is not written, and a reader that is gone is reported once', async () => {
  const { sink, written, release } = heldSink();
  const errors = [];
  const writer = createWriter(sink, (err) => errors.push(err.code));
  writer.send({ type: 'hello' });
  writer.send({ type: 'view' });
  writer.drop('view');
  release();
  writer.send({ type: 'notice' });
  release({ code: 'EPIPE' });
  writer.send({ type: 'view' });
  await writer.flushed();
  assert.deepEqual([written.length, errors], [2, ['EPIPE']]);
});

// Runs `body` (with `w`, a writer on its own stdout) in a child whose stdout the test does not read until it likes.
function child(body) {
  const file = path.join(dir, `child-${Math.random().toString(36).slice(2)}.mjs`);
  const lines = new URL('../src/engine/lines.mjs', import.meta.url).href;
  writeFileSync(file, `import { createWriter, exitAfterFlush, fdSink } from '${lines}';\nconst w = createWriter(fdSink(1));\n${body}\n`);
  return spawn(process.execPath, [file], { stdio: ['ignore', 'pipe', 'pipe'] });
}
const BIG = "w.send({ type: 'view', n: 1, pad: 'x'.repeat(4_000_000) });";

test('a reader that does not read holds up no work of the engine, and then gets the latest view', { timeout: 60_000 }, async () => {
  const proc = child(`${BIG}\nw.send({ type: 'view', n: 2 });\nw.send({ type: 'view', n: 3 });\nsetImmediate(() => process.stderr.write('alive\\n'));\nawait w.flushed();`);
  // the child's event loop goes on while its stdout is full: a blocking write would never let this line out
  await new Promise((resolve) => proc.stderr.once('data', resolve));
  let out = '';
  proc.stdout.setEncoding('utf8').on('data', (d) => (out += d));
  await new Promise((resolve) => proc.on('close', resolve));
  assert.deepEqual(out.trim().split('\n').map((l) => JSON.parse(l).n), [1, 3]);
});

test('a reader that never reads does not keep the process from ending', { timeout: 60_000 }, async () => {
  const proc = child(`${BIG}\nawait exitAfterFlush(w, 100);`);
  await new Promise((resolve) => proc.on('exit', resolve));
  proc.stdout.destroy();
});
