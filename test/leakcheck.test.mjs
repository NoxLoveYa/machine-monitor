import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { scan, formatHits, PATTERNS } from '../src/leakcheck.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

test('the tracked and untracked-but-not-ignored files hold no IP address, e-mail address, home folder or deny-listed word', () => {
  const hits = scan(ROOT);
  assert.deepEqual(hits, [], `private values found:\n${formatHits(hits)}`);
});

// The detection itself, on a scratch folder. The sample values are built from pieces so this file stays clean.
test('the scanner finds each kind of value, reports the line and never prints a deny-list word', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'mm-leak-'));
  try {
    mkdirSync(path.join(dir, 'sub'));
    const ip = ['10', '1', '2', '3'].join('.');
    writeFileSync(path.join(dir, 'a.txt'), `fine\nhost ${ip} here\nmail: bob${'@'}site.example\nC:${'\\'}Users${'\\'}bob\npath ${'/'}Users${'/'}bob\nok 127.0.0.1 and 0.0.0.0\n`);
    writeFileSync(path.join(dir, 'sub', 'b.txt'), 'the Secret-Project is here\n');
    writeFileSync(path.join(dir, 'clean.txt'), 'version 1.2.3 and 22.0.0\n');
    const hits = scan(dir, { files: ['a.txt', path.join('sub', 'b.txt'), 'clean.txt'], deny: ['secret-project'] });
    assert.deepEqual(hits.map((h) => `${h.file}:${h.line}:${h.what}`), [
      'a.txt:2:IPv4 address',
      'a.txt:3:e-mail address',
      'a.txt:4:Windows home folder',
      'a.txt:5:macOS home folder',
      'sub/b.txt:1:deny-list entry #1',
    ]);
    assert.doesNotMatch(formatHits(hits), /secret/i);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a deny-listed word in a file NAME is found too', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'mm-leak-'));
  try {
    writeFileSync(path.join(dir, 'notes-for-acme.txt'), 'clean');
    const hits = scan(dir, { files: ['notes-for-acme.txt'], deny: ['acme'] });
    assert.equal(hits.length, 1);
    assert.equal(hits[0].line, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the built-in patterns are the four documented ones', () => {
  assert.deepEqual(PATTERNS.map((p) => p[0]), ['IPv4 address', 'e-mail address', 'Windows home folder', 'macOS home folder']);
});
