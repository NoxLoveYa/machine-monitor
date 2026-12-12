import test, { mock, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { installDom, writes } from './support/fake-dom.mjs';
import { openJobs } from '../public/url.js';

// app.js run against the fake DOM: its renders, the hidden tab, and the redraws a click causes.

const quietMedia = { matches: false }; // no reduced motion, never wide: one object for matchMedia in this file (motion.js keeps it)
let dom;
let imports = 0;
let restore = [];
afterEach(() => {
  for (const fn of restore.reverse()) fn();
  restore = [];
  mock.timers.reset();
  openJobs.clear();
});

const job = (id, state, extra = {}) => ({ id, kind: 'build', label: `job ${id}`, state, projectId: 'app', worktree: 'main', elapsedSec: 5, ...(state === 'done' || state === 'failed' ? { finishedAgoSec: 30, durationSec: 20 } : {}), ...extra });

// A raw state: machine "a" (live) with these jobs; `n` is the poll number (updatedAt changes with it, which is what the feed needs).
const raw = (jobs, n = 0) => {
  const now = Date.now();
  return {
    generatedAt: now,
    config: { version: 2, generation: 1 },
    projects: [{ id: 'app', name: 'App', machines: ['a'] }, { id: 'lib', name: 'Lib', machines: ['a'] }],
    machines: [{ id: 'a', name: 'A', os: 'linux', transport: 'local', status: 'online', updatedAt: now - 1000 + n, intervalMs: 3000, health: { cpu: { pct: 10, cores: 4 }, mem: { used: 1, total: 4 } }, jobs }],
  };
};

// Boots the page. -> handles: els by id, the interval callbacks, the fetch log and a way to set the next answer.
async function boot({ hash = '', state = raw([]) } = {}) {
  dom = installDom();
  restore.push(() => dom.restore());
  mock.timers.enable({ apis: ['setTimeout'] });
  const { document, document: { body } } = dom;
  globalThis.matchMedia = () => quietMedia;
  const els = {};
  const make = (tag, id, parent = body) => {
    const el = document.createElement(tag);
    if (id) el.attrs.id = id;
    parent.append(el);
    els[id] = el;
    return el;
  };
  for (const id of ['warns', 'conn', 'conn-text', 'clock', 'banner', 'fleet', 'empty', 'content', 'view-projects', 'view-machines', 'view-activity', 'rail', 'live']) make('div', id);
  make('dialog', 'palette');
  make('button', 'search');
  const tabs = make('div', 'tabs');
  for (const v of ['projects', 'machines', 'activity']) {
    const b = document.createElement('button');
    b.dataset.view = v;
    tabs.append(b);
  }
  const filters = make('div', 'filters');
  for (const f of ['', 'running', 'attention']) {
    const b = document.createElement('button');
    b.dataset.filter = f;
    filters.append(b);
  }
  const bootEl = make('script', 'boot');
  bootEl.own = state ? JSON.stringify(state) : '';
  globalThis.location.hash = hash;

  const calls = { fetch: 0 };
  const answer = { state };
  const saved = { setInterval: globalThis.setInterval, fetch: globalThis.fetch };
  const intervals = [];
  globalThis.setInterval = (fn, ms) => intervals.push({ fn, ms });
  globalThis.fetch = async () => {
    calls.fetch++;
    if (!answer.state) throw new Error('offline');
    return { ok: true, json: async () => answer.state };
  };
  restore.push(() => Object.assign(globalThis, saved));
  await import(`../public/app.js?render${++imports}`);
  return {
    els,
    document,
    calls,
    answer,
    root: document.documentElement,
    tick: () => intervals.find((i) => i.ms === 1000).fn(),
    poll: () => intervals.find((i) => i.ms === 2000).fn(),
    rows: (view = 'projects') => els[`view-${view}`].querySelectorAll('.job:not([data-exit])').map((el) => el.dataset.openKey),
    enters: () => body.querySelectorAll('[data-enter]').length,
    fx: (kind) => body.querySelectorAll('.fx').filter((el) => !kind || el.dataset.fx === kind),
    tab: (view) => tabs.children.find((b) => b.dataset.view === view),
    filter: (f) => filters.children.find((b) => b.dataset.filter === f),
  };
}

const JOBS = [job('j1', 'running'), job('j2', 'failed'), job('j3', 'done', { projectId: 'lib' }), job('j5', 'queued')];

test('a filter change, Esc, a filter button or an opened quiet group redraws rows without an entrance or a sheen; a job that really starts still gets both', async () => {
  const p = await boot({ hash: '#view=projects&f=attention', state: raw(JOBS) });
  assert.deepEqual(p.rows(), ['a/j2'], 'the attention filter shows only the failure');

  dom.fire('keydown', { key: 'Escape' });
  assert.deepEqual(p.rows().sort(), ['a/j1', 'a/j2', 'a/j5']);
  assert.equal(p.enters(), 0, 'Esc: the rows that came back did not enter');
  assert.equal(p.fx().length, 0, 'Esc: no sheen on the running row that was only hidden');

  p.tick(); // a normal render: animations are on again
  const quiet = p.els['view-projects'].querySelectorAll('.qline').find((q) => q.parent.dataset.mode === 'quiet');
  quiet.click(); // expands "Lib / main" with the context of that render
  assert.deepEqual(p.rows().sort(), ['a/j1', 'a/j2', 'a/j3', 'a/j5']);
  assert.equal(p.enters(), 0, 'an expanded group: its rows did not enter');
  assert.equal(p.fx().length, 0);

  p.filter('running').click();
  assert.deepEqual(p.rows().sort(), ['a/j1', 'a/j5'], 'the running filter keeps the running and the queued job');
  p.filter('').click();
  assert.equal(p.rows().length, 4);
  assert.equal(p.enters(), 0, 'a filter button: nothing enters');
  assert.equal(p.fx().length, 0, 'a filter button: no sheen on the running row');

  // a poll: j5 starts (queued -> running) and j6 is new and running; j1 keeps running
  p.answer.state = raw([job('j1', 'running'), job('j2', 'failed'), job('j3', 'done', { projectId: 'lib' }), job('j5', 'running'), job('j6', 'running')], 1);
  await p.poll();
  assert.equal(p.rows().length, 5);
  const row = (key) => p.els['view-projects'].querySelectorAll('.job').find((el) => el.dataset.openKey === key);
  assert.equal('enter' in row('a/j6').dataset, true, 'a new row enters');
  assert.equal(row('a/j6').children.some((c) => c.dataset.fx === 'sheen'), true, 'the feed saw j6 start: it sweeps');
  assert.equal(row('a/j5').children.some((c) => c.dataset.fx === 'sheen'), true, 'queued -> running: it sweeps');
  assert.equal(row('a/j1').children.some((c) => c.dataset.fx === 'sheen'), false, 'a job that was already running does not');
  assert.equal(p.fx('sheen').length, 2);
});

test('a hidden tab: no DOM write, the feed keeps recording, and coming back is one silent render and a poll', async () => {
  const p = await boot({ hash: '#view=projects', state: raw([job('j1', 'running'), job('j2', 'running')]) });
  assert.equal(p.rows().length, 2);
  p.document.hidden = true;
  dom.fire('visibilitychange');
  assert.equal(p.root.dataset.hidden, '', 'the page marks itself hidden (CSS pauses its animations)');

  writes.count = 0;
  const fetches = p.calls.fetch;
  p.answer.state = raw([job('j1', 'done'), job('j2', 'running'), job('j7', 'running')], 1);
  p.tick();
  await p.poll();
  assert.equal(p.calls.fetch, fetches + 1, 'polling goes on while hidden');
  assert.equal(writes.count, 0, 'not one DOM write while the tab is hidden');
  assert.equal(p.rows().length, 2, 'the rows are not redrawn');

  p.document.hidden = false;
  const before = p.calls.fetch;
  dom.fire('visibilitychange');
  assert.equal(p.calls.fetch, before + 1, 'back: the data is asked for at once');
  assert.deepEqual(p.rows().sort(), ['a/j1', 'a/j2', 'a/j7'], 'one render brings the page up to date');
  assert.equal(p.enters(), 0, 'and it is silent: nothing enters');
  assert.equal(p.fx().length, 0, 'no glow for j1 that finished while nobody looked');
  assert.equal('hidden' in p.root.dataset, false);

  p.tab('activity').click();
  const text = p.els['view-activity'].textContent;
  assert.match(text, /job j7 started/, 'the events of the hidden time were recorded');
  assert.match(text, /job j1 done/);
});

test('an activity entry of a job that is gone opens nothing and leaves the address alone; one of a live job opens its row', async () => {
  const p = await boot({ hash: '#view=activity', state: raw([job('j1', 'running')]) });
  p.answer.state = raw([job('j1', 'running'), job('j4', 'running')], 1);
  await p.poll();
  p.answer.state = raw([job('j1', 'running')], 2); // j4 ended
  await p.poll();
  const entries = p.els['view-activity'].querySelectorAll('button.ev');
  const started = entries.find((b) => /job j4 started/.test(b.textContent));
  assert.ok(started, 'the feed still lists the start of j4');
  const hash = globalThis.location.hash;
  started.click();
  assert.equal(openJobs.has('a/j4'), false, 'nothing was opened for a job that no longer exists');
  assert.equal(globalThis.location.hash, hash, 'the address did not change');
  assert.equal(p.root.dataset.view, 'activity', 'the tab did not change either');

  entries.find((b) => /job j1 started/.test(b.textContent)).click();
  assert.equal(openJobs.has('a/j1'), true, 'a job that exists is opened');
  assert.equal(p.root.dataset.view, 'projects');
});

test('the palette lists actions, views and filters before the first data has arrived', async () => {
  const p = await boot({ state: null });
  assert.equal(p.root.dataset.view, undefined, 'no data yet: nothing is drawn');
  dom.fire('keydown', { key: 'k', ctrlKey: true });
  const dialog = p.els.palette;
  assert.equal(dialog.open, true);
  const options = dialog.querySelectorAll('li.opt');
  assert.ok(options.length >= 5, `views and filters are listed, got ${options.length}`);
  assert.ok(options.some((o) => /Machines/.test(o.textContent)));
  assert.ok(options.some((o) => /Show running only/.test(o.textContent)));
});
