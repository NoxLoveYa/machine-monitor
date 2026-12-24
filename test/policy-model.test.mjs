import test from 'node:test';
import assert from 'node:assert/strict';
import { fleetOf, normalizeState, policyOf, policyWords } from '../src/model/model.js';
import { deriveAlerts } from './support/alerts.mjs';

// The job policy in the engine (the server's `job.policy`, see src/policy.mjs): words, the alerts and the counts.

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

test('a machine with warned jobs (not fallbacks) is one alert that opens the first of them; the count says how many (the Overview\'s lede is about steering, not policy)', () => {
  const s = state([machine('main', [job('warned', WARN), job('fell-back', FALLBACK), job('plain')]), machine('builder', [job('other', WARN)])]);
  const alerts = deriveAlerts(s, T);
  assert.deepEqual(alerts.map((a) => [a.key, a.sev, a.title, a.items]), [
    ['policy:builder', 'warning', '1 job should run on another machine', ['job:builder/other']],
    ['policy:main', 'warning', '1 job should run on another machine', ['job:main/warned']],
  ]);
  // no warning: nothing about it
  const calmState = state([machine('main', [job('plain'), job('fell-back', FALLBACK)])]);
  assert.deepEqual(deriveAlerts(calmState, T), []);
});

test('many warnings are one alert: an offline machine and the config error (critical) come first', () => {
  const warned = Array.from({ length: 11 }, (_, i) => job(`w${i}`, WARN));
  const s = normalizeState({
    generatedAt: T,
    config: { version: 2, generation: 1, error: { at: T, messages: ['bad key'] }, warnings: [] },
    projects: [],
    machines: [machine('main', warned), machine('builder', [], { status: 'offline', updatedAt: T - 600_000 })],
  });
  const alerts = deriveAlerts(s, T);
  assert.deepEqual(alerts.map((a) => [a.key, a.sev]), [['config:error', 'critical'], ['machine:builder', 'critical'], ['policy:main', 'warning']], 'criticals first, then the policy alert');
  assert.equal(alerts[2].title, '11 jobs should run on another machine');
  assert.equal(alerts[2].items.length, 11, 'the alert lists all of them');
});

test('a warning of a machine that does not answer is not shown: its jobs are stale', () => {
  const s = state([machine('main', [job('warned', WARN)], { status: 'offline' })]);
  assert.deepEqual(deriveAlerts(s, T).filter((a) => a.kind === 'policy'), [], 'no policy alert either');
});

test('the machine summary counts the warnings (fallbacks are not warnings)', () => {
  const s = state([machine('main', [job('a', WARN), job('b', WARN), job('c', FALLBACK)]), machine('builder', [job('d')])]);
  assert.deepEqual(fleetOf(s, T).map((f) => f.policy), [2, 0]);
});
