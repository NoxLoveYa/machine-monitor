// The figures of where the jobs ran (src/engine/figures.mjs): every entry of the window is in one row, and the words fit the case.

import test from 'node:test';
import assert from 'node:assert/strict';
import { demoState } from '../src/demo.mjs';
import { figuresOf } from '../src/engine/figures.mjs';
import { normalizeState } from '../src/model/model.js';

const NOW = 1_700_000_000_000;
const MIN = 60_000;

// The figures by id, of the demo with other entries.
function figures(change = (entries) => entries) {
  const state = demoState(NOW, NOW);
  state.journal.entries = change(state.journal.entries);
  return Object.fromEntries(figuresOf(normalizeState({ generatedAt: NOW, ...state }), NOW).map((f) => [f.id, f]));
}
const count = (rows) => rows.reduce((n, { jobs }) => n + jobs.planned + jobs.other + jobs.none, 0);
const ran = (machine, over = {}) => (e, i) => ({ ...e, id: `x${i}`, key: `workstation/job-journal/x${i}`, ranOn: machine, placement: { ...e.placement, kind: 'fastest', machine, preferred: 'build-box', ...over }, attempts: [{ n: 1, machine, started: NOW - 9 * MIN, ended: NOW - 8 * MIN, outcome: 'ok', link: [] }] });
const done = (n, to) => (entries) => entries.filter((e) => e.id.startsWith('demo-h')).slice(0, n).map(to);

test('the split has every entry of the window in one row, the waiting, the lost and the gates included', () => {
  const { split, kinds, broken } = figures();
  assert.equal(count(split.rows), 76);
  assert.equal(split.facts[0].value, 'Counts the last 68 finished, 7 running or waiting and 1 that nobody follows any more');
  assert.equal(split.sentence, 'Workstation ran 9 of 71 jobs, the other machines 62');
  assert.deepEqual(split.rows.slice(-2).map((r) => [r.label, r.value, r.note, r.jobs]), [
    ['Workstation', '9 jobs, 13 %', '32m busy, 7 as a fallback, 2 asked for there', { planned: 0, other: 9, none: 0 }],
    ['No machine', '5 more', '3 waiting, 1 never ran, 1 gate that only starts other jobs', { planned: 0, other: 0, none: 5 }],
  ]);
  assert.equal(count(kinds.rows), 76 - 4, 'all but the gate and the waiting');
  assert.deepEqual([kinds.rows[0].label, kinds.rows[0].value, kinds.rows[0].note], ['portable', '21 of 25 on Studio Mac', '2 on Build Box, 2 on Workstation, typical wait 24s']);
  assert.deepEqual(broken.rows.map((r) => r.label), ['Studio Mac', 'Build Box']);
});

test('no job yet, or none on a machine: the split says so and nothing divides by zero', () => {
  const none = figures(() => []);
  assert.deepEqual([none.split.sentence, none.split.rows, none.kinds, none.broken], ['No job recorded yet', [], undefined, undefined]);
  const waiting = figures((entries) => entries.filter((e) => e.state === 'waiting'));
  assert.deepEqual([waiting.split.sentence, waiting.kinds], ['No job has run on a machine yet', undefined]);
  assert.deepEqual(waiting.split.rows.map((r) => r.value), ['No job', 'No job', 'No job', '3 more']);
  const left = figures((entries) => entries.filter((e) => e.state === 'waiting').map((e, i) => (i ? e : { ...e, ownerAlive: false, dispatcherGone: true })));
  assert.equal(left.split.rows.at(-1).note, '2 waiting, 1 that nobody follows any more');
});

test('the sentences of the ends: all here, none here, a kind without a preferred machine', () => {
  const here = figures(done(3, ran('workstation')));
  assert.equal(here.split.sentence, 'All jobs ran on Workstation, none on another machine');
  assert.equal(here.kinds.sentence, '0 of 3 jobs ran on the machine their kind prefers');
  assert.equal(here.broken, undefined, 'nothing to say, no figure');
  const away = figures(done(1, ran('build-box')));
  assert.equal(away.split.sentence, 'No job ran on Workstation, 1 on other machines');
  assert.equal(away.kinds.sentence, 'Every job ran on the machine its kind prefers');
  const free = figures(done(2, ran('build-box', { preferred: null })));
  assert.equal(free.kinds.sentence, 'No kind of job prefers a machine');
  assert.ok(free.kinds.rows.every((r) => r.value === '1 job' && r.jobs.planned === 1));
});
