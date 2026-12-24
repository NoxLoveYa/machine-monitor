// The engine's alert state file: read marks and mutes survive a restart, and a broken file is set aside.

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createAlertBook, targetOf } from '../src/engine/alerts.mjs';
import { normalizeState } from '../src/model/model.js';

const dir = mkdtempSync(path.join(tmpdir(), 'mm-alerts-'));
after(() => rmSync(dir, { recursive: true, force: true }));

const NOW = 1_700_000_000_000;
const stateOf = (status) =>
  normalizeState({
    generatedAt: NOW,
    config: { warnings: [] },
    projects: [],
    machines: [{ id: 'alpha', name: 'Alpha', os: 'linux', status, jobs: [], queues: [], notes: [], health: {}, collectorErrors: {}, intervalMs: 2000, updatedAt: NOW - 60_000 }],
  });
const open = (file, now = () => NOW) => createAlertBook({ file, now });

test('a new failure is news; read, it stays read after a restart', () => {
  const file = path.join(dir, 'read', 'engine-state.json');
  const first = open(file);
  first.refresh(stateOf('online'), NOW);
  const { alerts, news } = first.refresh(stateOf('offline'), NOW);
  assert.equal(news.length, 1);
  assert.equal(first.isRead(alerts[0]), false);
  first.read('all');
  assert.equal(first.isRead(alerts[0]), true);

  const second = open(file);
  const again = second.refresh(stateOf('offline'), NOW + 1000);
  assert.deepEqual([again.alerts[0].id, second.isRead(again.alerts[0]), again.news.length], [alerts[0].id, true, 0]);
  assert.deepEqual(readdirSync(path.dirname(file)), ['engine-state.json'], 'no temp file is left');
});

test('a mute survives a restart and ends at its time; a command without a target or a time changes nothing', () => {
  const file = path.join(dir, 'mute.json');
  let clock = NOW;
  const now = () => clock;
  const [alert] = open(file, now).refresh(stateOf('offline'), NOW).alerts;
  const book = open(file, now);
  assert.equal(book.mute({ kind: 'machine', id: 'alpha' }, NOW / 1000 + 60), true);
  assert.equal(book.mute({ kind: 'planet', id: 'x' }, NOW / 1000 + 60), false);
  assert.equal(book.mute({ kind: 'machine', id: 'alpha' }), false);
  assert.equal(open(file, now).muted(alert), true);
  clock += 61_000;
  assert.equal(open(file, now).muted(alert), false);
  clock = NOW;
  // what a view says, also in a later run: the id may hold colons itself
  book.mute({ kind: 'machine', id: 'alpha' }, 0);
  book.mute({ kind: 'job', id: 'run:alpha/x' }, NOW / 1000 + 90);
  assert.deepEqual(open(file, now).mutes(), [{ target: { kind: 'job', id: 'run:alpha/x' }, until: NOW / 1000 + 90 }]);
  book.mute({ kind: 'job', id: 'run:alpha/x' }, 0);
  book.mute({ kind: 'alerts' }, NOW / 1000 + 60);
  book.mute({ kind: 'machine', id: 'alpha' }, 0);
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(file, 'utf8')).mutes), ['alerts:']);
  assert.equal(book.muted(alert), true);
});

test('a muted job, machine or project covers the alerts about its jobs', () => {
  const alert = { id: 'a1', target: 'run:x/j/1', items: ['run:x/j/1'] };
  const jobs = new Map([['run:x/j/1', { id: 'run:x/j/1', machine: 'alpha', project: 'app' }]]);
  for (const target of [{ kind: 'job', id: 'run:x/j/1' }, { kind: 'machine', id: 'alpha' }, { kind: 'project', id: 'app' }, { kind: 'alerts', id: 'a1' }]) {
    const book = createAlertBook({ now: () => NOW });
    assert.equal(book.muted(alert, jobs), false);
    book.mute(target, NOW / 1000 + 60);
    assert.equal(book.muted(alert, jobs), true, target.kind);
  }
});

test('a state file that is not readable is set aside and a new one is written', () => {
  for (const [name, text] of [['text', 'not json'], ['shape', '{"v":1,"alerts":[],"mutes":[]}']]) {
    const file = path.join(dir, `broken-${name}.json`);
    writeFileSync(file, text);
    const logs = [];
    const book = createAlertBook({ file, now: () => NOW, log: (l) => logs.push(l) });
    assert.equal(readFileSync(`${file}.broken`, 'utf8'), text);
    assert.equal(logs.length, 1);
    book.mute({ kind: 'alerts' }, NOW / 1000 + 60);
    assert.equal(existsSync(file), true);
  }
});

test('an alert\'s target is a job, a machine, a project or the alert itself', () => {
  const of = (target) => targetOf({ id: 'a1', target });
  assert.deepEqual(of('job:alpha/j'), { kind: 'job', id: 'job:alpha/j' });
  assert.deepEqual(of('run:alpha/j/1'), { kind: 'job', id: 'run:alpha/j/1' });
  assert.deepEqual(of('machine:alpha'), { kind: 'machine', id: 'alpha' });
  assert.deepEqual(of('project:app/docs'), { kind: 'project', id: 'app' });
  assert.deepEqual(of('label:tools'), { kind: 'project', id: 'name:tools' });
  assert.deepEqual(of('jobs'), { kind: 'alerts', id: 'a1' });
  assert.deepEqual(of('notice:config-error'), { kind: 'alerts', id: 'a1' });
});
