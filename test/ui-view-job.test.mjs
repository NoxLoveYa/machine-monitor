import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { installDom } from './support/fake-dom.mjs';

// The job view (public/view-job.js) run against the fake DOM.

let dom;
afterEach(() => dom?.restore());

const machine = (now) => ({ id: 'a', name: 'Alpha', os: 'linux', status: 'online', updatedAt: now - 1000, intervalMs: 3000, health: { cpu: { pct: 10, cores: 4 } } });
const job = (id, done) => ({ id, kind: 'build', label: `job ${id}`, state: 'running', elapsedSec: 5, progress: { done, total: 100, label: `${done} of 100` } });

test('the big percentage rolls while one job advances, and lands without a roll when the view is handed another job', async () => {
  dom = installDom();
  const frames = [];
  const saved = globalThis.requestAnimationFrame;
  globalThis.requestAnimationFrame = (fn) => frames.push(fn);
  try {
    const { mountJob } = await import('../public/view-job.js');
    const view = mountJob();
    const now = Date.now();
    const ctx = { now, state: { projects: [] } };
    const big = view.el.querySelector('.big');
    const strips = () => big.querySelectorAll('.s');
    view.update({ job: job('j1', 40), machine: machine(now) }, ctx);
    frames.splice(0).forEach((fn) => fn());
    const first = strips();
    assert.equal(first.length, 2);
    view.update({ job: job('j1', 41), machine: machine(now) }, ctx);
    assert.deepEqual(strips(), first, 'the same job: the strips roll');
    assert.equal('still' in big.dataset, false);
    view.update({ job: job('j2', 87), machine: machine(now) }, ctx);
    assert.notDeepEqual(strips(), first, 'another job: new strips, no roll from 41 to 87');
    assert.equal('still' in big.dataset, true, 'and they land still');
  } finally {
    if (saved) globalThis.requestAnimationFrame = saved;
    else delete globalThis.requestAnimationFrame;
  }
});
