import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { installDom } from './support/fake-dom.mjs';
import { fleetOf, normalizeState, policyOf, policyWords } from '../public/model.js';
import { attentionRows, buildList, fleetLede, machineJobRows } from '../public/list-model.js';

// The job policy on the page (the server's `job.policy`, see src/policy.mjs): words, a corner dot, the attention list and the counts.

const T = 1_700_000_000_000;
const machine = (id, jobs, extra = {}) => ({ id, name: id === 'main' ? 'Main' : 'Builder', os: 'linux', transport: 'local', status: 'online', updatedAt: T - 1000, health: { cpu: { pct: 10, cores: 4 } }, jobs, ...extra });
const job = (id, policy, extra = {}) => ({ id, kind: 'build', label: id, state: 'running', elapsedSec: 60, ...(policy ? { policy } : {}), ...extra });
const state = (machines) => normalizeState({ generatedAt: T, config: { version: 2, generation: 1 }, projects: [], machines });
const WARN = { state: 'warn' };
const FALLBACK = { state: 'fallback', reason: 'remotes offline' };

test('policyOf: only a running job of a machine that answers carries a verdict', () => {
  const live = machine('main', []);
  assert.equal(policyOf(live, job('a', WARN)), 'warn');
  assert.equal(policyOf(live, job('a', FALLBACK)), 'fallback');
  assert.equal(policyOf(live, job('a')), '');
  assert.equal(policyOf(live, job('a', WARN, { state: 'done' })), '', 'a finished job');
  assert.equal(policyOf({ ...live, status: 'offline' }, job('a', WARN)), '', 'a machine that does not answer');
  assert.equal(policyOf(live, job('a', { state: 'nonsense' })), '');
});

test('policyWords: short for a row, whole for the banner; the reason is part of a fallback', () => {
  assert.equal(policyWords(job('a', WARN)), 'should run on another machine');
  assert.equal(policyWords(job('a', WARN), true), 'This build should run on another machine');
  assert.equal(policyWords(job('a', { state: 'fallback' }), true), 'Runs here as a fallback');
  assert.equal(policyWords(job('a', FALLBACK)), 'runs here as a fallback: remotes offline');
  assert.equal(policyWords(job('a', FALLBACK), true), 'Runs here as a fallback — remotes offline');
});

test('a flagged job row says it in words and with the warn dot; a fallback says it in words only', () => {
  const s = state([machine('main', [job('warned', WARN), job('fell-back', FALLBACK), job('plain')])]);
  const rows = Object.fromEntries(machineJobRows(s, s.machines[0], T).map((r) => [r.title, r]));
  assert.match(rows.warned.sub, /should run on another machine$/);
  assert.equal(rows.warned.st, 'warn');
  assert.match(rows['fell-back'].sub, /runs here as a fallback: remotes offline$/);
  assert.equal(rows['fell-back'].st, null);
  assert.doesNotMatch(rows.plain.sub, /another machine|fallback/);
  assert.match(rows.warned.search, /another machine/);
});

test('Needs attention lists the warned jobs (not fallbacks); the counts and the lede say how many', () => {
  const s = state([machine('main', [job('warned', WARN), job('fell-back', FALLBACK), job('plain')]), machine('builder', [job('other', WARN)])]);
  const list = buildList(s, T);
  assert.deepEqual(list.sections.find((x) => x.id === 'attention').rows.map((r) => r.sel), ['job:main/warned', 'job:builder/other']);
  assert.equal(list.counts.policy, 2);
  assert.equal(attentionRows(s, T).length, 2);
  const lede = fleetLede(list.counts);
  assert.ok(lede.lo.some((p) => p.text === '2 jobs should run on another machine'), JSON.stringify(lede.lo));
  assert.ok(fleetLede({ ...list.counts, policy: 1 }).lo.some((p) => p.text === '1 job should run on another machine'));
  // no warning: nothing about it
  const calm = buildList(state([machine('main', [job('plain'), job('fell-back', FALLBACK)])]), T);
  assert.equal(calm.counts.policy, 0);
  assert.equal(calm.sections.find((x) => x.id === 'attention'), undefined);
  assert.ok(!fleetLede(calm.counts).lo.some((p) => /another machine/.test(p.text)));
});

test('a warning of a machine that does not answer is not shown: its jobs are stale', () => {
  const s = state([machine('main', [job('warned', WARN)], { status: 'offline' })]);
  const list = buildList(s, T);
  assert.equal(list.counts.policy, 0);
  assert.doesNotMatch(machineJobRows(s, s.machines[0], T)[0].sub, /another machine/);
});

test('the machine summary counts the warnings (fallbacks are not warnings)', () => {
  const s = state([machine('main', [job('a', WARN), job('b', WARN), job('c', FALLBACK)]), machine('builder', [job('d')])]);
  assert.deepEqual(fleetOf(s, T).map((f) => f.policy), [2, 0]);
});

// --- the job pane and the machine pane

let dom;
afterEach(() => dom?.restore());

async function mountJob(j, m = machine('main', [j])) {
  dom = installDom();
  const { mountJob: mount } = await import('../public/view-job.js');
  const view = mount();
  view.update({ job: j, machine: m }, { now: T, state: { projects: [] } });
  return view;
}

test('the job pane: an amber banner for a warning, a grey one for a fallback, none otherwise', async () => {
  const warned = await mountJob(job('w', WARN));
  const banner = warned.el.querySelector('.banner');
  assert.equal(banner.hidden, false);
  assert.equal(banner.dataset.tone, 'orange');
  assert.equal(banner.textContent, 'This build should run on another machine');
  const fallback = await mountJob(job('f', FALLBACK));
  assert.equal(fallback.el.querySelector('.banner').dataset.tone, 'gray');
  assert.equal(fallback.el.querySelector('.banner').textContent, 'Runs here as a fallback — remotes offline');
  const plain = await mountJob(job('p'));
  assert.equal(plain.el.querySelector('.banner').hidden, true);
});

test('the machine pane says how many jobs should run elsewhere when nothing else needs the banner', async () => {
  dom = installDom();
  const { mountMachine } = await import('../public/view-machine.js');
  const view = mountMachine({ select() {} });
  const m = { ...machine('main', [job('a', WARN), job('b', WARN), job('c')]), queues: [], notes: [] };
  const history = { get: () => ({ cpu: [], mem: [], gpu: [], n: { cpu: 0, mem: 0, gpu: 0 } }) };
  view.update({ machine: m }, { now: T, state: state([m]), history });
  const banner = view.el.querySelector('.banner');
  assert.equal(banner.hidden, false);
  assert.equal(banner.textContent, '2 jobs running here should run on another machine');
});
