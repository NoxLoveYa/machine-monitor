// The demo's scenarios: what each is for, held to what the engine makes of it.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { demoState } from '../src/demo.mjs';
import { main } from '../src/cli.mjs';
import { normalizeResult } from '../src/normalize.mjs';
import { groupJobs, normalizeState } from '../src/model/model.js';
import { buildList } from '../src/model/list-model.js';
import { buildView } from '../src/engine/view.mjs';

const START = 1_700_000_000_000;
const NOW = START + 5000;
const of = (scenario) => {
  const state = normalizeState({ generatedAt: NOW, ...demoState(START, NOW, scenario) });
  return { state, list: buildList(state, NOW) };
};
const projectsOf = (state) => new Set(groupJobs(state).filter((g) => g.active).map((g) => g.name));

test('busy: five projects run on three machines at once, two of them known only from the journal; one failed, some wait', () => {
  const { state, list } = of('busy');
  assert.equal(projectsOf(state).size, 5, [...projectsOf(state)].join(', '));
  assert.deepEqual(state.projects.map((p) => p.id), ['workspace']);
  for (const name of ['atlas-web', 'game-tools']) assert.ok(groupJobs(state).some((g) => g.type === 'label' && g.name === name), `${name} is its own group`);
  assert.deepEqual(new Set(list.jobs.running.map((x) => x.m.id)), new Set(['workstation', 'build-box', 'studio-mac']));
  assert.ok(list.counts.waiting >= 3);
  assert.ok(buildView(state, NOW).jobs.some((j) => j.state === 'failed'));
});

test('idle: nothing runs, nothing waits, every machine answers', () => {
  const { state, list } = of('idle');
  assert.equal(list.counts.running + list.counts.waiting, 0);
  assert.ok(state.machines.every((m) => m.status === 'online'));
});

test('away: one machine is disabled in the scheduler with a reason, one does not answer', () => {
  const { list } = of('away');
  const lane = Object.fromEntries(list.counts.lanes.map((l) => [l.id, l]));
  assert.match(lane['studio-mac'].sched, /^disabled until .+: travelling with it$/);
  assert.equal(lane['build-box'].status, 'offline');
  assert.equal(lane.workstation.live, true);
});

test('every scenario passes the cleaning a real journal goes through', () => {
  for (const scenario of ['busy', 'idle', 'away']) {
    const { journal } = demoState(START, NOW, scenario);
    assert.equal(normalizeResult({ journal: { origin: 'workstation', entries: journal.entries } }).journal.entries.length, journal.entries.length, scenario);
  }
});

test('--scenario: an unknown name, or one without --demo, is a usage error', async () => {
  const say = console.error;
  console.error = () => {};
  try {
    assert.equal(await main(['engine', '--demo', '--scenario', 'nope']), 2);
    assert.equal(await main(['engine', '--scenario', 'idle']), 2);
  } finally {
    console.error = say;
  }
});
