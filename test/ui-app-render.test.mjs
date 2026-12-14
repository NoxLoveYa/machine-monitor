import test, { mock, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { installDom, writes, settle } from './support/fake-dom.mjs';
import { dayOf } from '../public/steer-model.js';

// app.js run against the fake DOM: the list, the selection and the address, the detail pane that must not be rebuilt by the clock,
// the search, the hidden tab and the palette.

let dom;
let imports = 0;
let restore = [];
afterEach(() => {
  for (const fn of restore.reverse()) fn();
  restore = [];
  mock.timers.reset();
});

const GB = 1024 ** 3;
const job = (id, state, extra = {}) => ({ id, kind: 'build', label: `job ${id}`, state, projectId: 'app', worktree: 'main', elapsedSec: 5, ...(state === 'done' || state === 'failed' ? { finishedAgoSec: 30, durationSec: 20 } : {}), ...extra });
// The state as /api/state serves it (src/poller.mjs snapshot(): every machine has `persistent`, true or false). `journal`: entries (jobEntry).
const raw = (jobs, n = 0, machines = {}, journal = null) => {
  const now = Date.now();
  return {
    generatedAt: now,
    config: { version: 2, generation: 1 },
    projects: [{ id: 'app', name: 'App', machines: ['a'] }],
    machines: [
      { id: 'a', name: 'Alpha', os: 'linux', transport: 'local', persistent: false, status: 'online', updatedAt: now - 1000 + n, intervalMs: 3000, health: { cpu: { pct: 10, cores: 4 }, mem: { used: GB, total: 4 * GB } }, jobs, ...machines.a },
      { id: 'b', name: 'Beta', os: 'macos', transport: 'ssh', persistent: false, status: 'online', updatedAt: now - 1000 + n, intervalMs: 3000, health: { cpu: { pct: 20, cores: 8 } }, jobs: [], ...machines.b },
    ],
    ...(journal ? { journal: { entries: journal, sources: [{ machine: 'a', name: 'job-journal', ok: true, entries: journal.length, live: journal.filter((e) => ['waiting', 'running'].includes(e.state)).length, skipped: {} }] } } : {}),
  };
};
// A running job-journal entry as the server serves it, dispatched by machine "a" and running on it, started 19 minutes ago.
const jobEntry = (id, over = {}) => {
  const now = Date.now();
  const MIN = 60_000;
  return {
    schema: 'job-journal/1', id, key: `a/job-journal/${id}`, parent: null, kind: 'test', label: `entry ${id}`, command: `entry ${id}`, class: 'win-run', project: 'app', projectId: 'app', worktree: 'main',
    origin: { machine: 'a', pid: 4242, pidStart: now - 90 * MIN }, owner: { pid: 4242, pidStart: now - 90 * MIN }, originMachine: 'a', originStatus: 'online',
    state: 'running', wait: null, placement: { kind: 'fastest', machine: 'a', preferred: 'a', reason: 'fastest free', skipped: [] },
    times: { requested: now - 20 * MIN, started: now - 19 * MIN }, attempts: [{ n: 1, machine: 'a', started: now - 19 * MIN, outcome: 'running', link: [] }],
    exit: null, outcome: null, updated: now - 2000, ranOn: 'a', ranOnStatus: 'online', links: [], folded: [], dispatcherGone: false, ownerAlive: true, originAlive: true, ...over,
  };
};
// A waiting entry: it asked for a slot `min` minutes ago and names machine "a".
const waitingEntry = (id, min, over = {}) => {
  const since = Date.now() - min * 60_000;
  return jobEntry(id, { state: 'waiting', ranOn: null, placement: null, attempts: [], times: { requested: since }, wait: { since, position: 1, of: 3, machines: [{ machine: 'a', why: 'busy flag' }] }, ...over });
};
const JOBS = () => [job('j1', 'running', { elapsedSec: 90, progress: { done: 40, total: 100, label: '40 of 100' }, log: ['one', 'two', 'three'] }), job('j2', 'failed', { finishedAgoSec: 60 }), job('j3', 'done'), job('j4', 'queued')];

// A WebGL context that only keeps the uniforms it was given (the shader module draws into it).
function glStub() {
  const gl = { uniforms: {}, draws: 0 };
  for (const k of ['VERTEX_SHADER', 'FRAGMENT_SHADER', 'COMPILE_STATUS', 'LINK_STATUS', 'ARRAY_BUFFER', 'STATIC_DRAW', 'FLOAT', 'TRIANGLES']) gl[k] = k;
  return Object.assign(gl, {
    createShader: () => ({}), shaderSource() {}, compileShader() {}, getShaderParameter: () => true, createProgram: () => ({}), attachShader() {}, linkProgram() {}, getProgramParameter: () => true, useProgram() {},
    createBuffer: () => ({}), bindBuffer() {}, bufferData() {}, getAttribLocation: () => 0, enableVertexAttribArray() {}, vertexAttribPointer() {}, getUniformLocation: (_p, name) => name, viewport() {},
    uniform1f(name, v) { gl.uniforms[name] = v; }, uniform2f(name, a, b) { gl.uniforms[name] = [a, b]; }, drawArrays() { gl.draws++; },
  });
}

// phone: the small-screen layout (max-width query matches); no reduced motion. gl: the page has a background canvas with a stub
// WebGL context, and "reduce motion" is on for it, so a changed uniform is drawn at once (p.gl.uniforms).
// clock: Date.now is a clock the test moves (p.clock.at, ms; p.clock.advance(ms)), from the real time at boot, until the test ends
async function boot({ hash = '', state = raw(JOBS()), keys = {}, phone = false, gl = false, firstLoad = false, clock = false } = {}) {
  for (const fn of restore.reverse()) fn(); // a test may boot more than once
  restore = [];
  mock.timers.reset();
  const mocked = { at: Date.now(), advance(ms) { this.at += ms; } };
  if (clock) {
    const realNow = Date.now;
    Date.now = () => mocked.at;
    restore.push(() => { Date.now = realNow; });
  }
  dom = installDom();
  if (firstLoad) dom.document.documentElement.dataset.boot = ''; // the page as index.html serves it: html[data-boot]
  restore.push(() => dom.restore());
  mock.timers.enable({ apis: ['setTimeout'] });
  const { document, document: { body } } = dom;
  const queries = [];
  let shaderAsks = false; // the shader module asks for its context, then for the motion setting: that one (and only that one) is "reduce"
  globalThis.matchMedia = (query) => {
    const reduce = /reduced-motion/.test(query) && shaderAsks;
    if (reduce) shaderAsks = false;
    const mq = { matches: /max-width/.test(query) ? phone : reduce, listeners: [], addEventListener: (type, fn) => mq.listeners.push(fn), query };
    queries.push(mq);
    return mq;
  };
  const stubGl = glStub();
  if (gl) {
    dom.window.innerWidth = 1000;
    dom.window.innerHeight = 800;
  }
  const els = {};
  const make = (tag, id, parent = body) => {
    const el = document.createElement(tag);
    if (id) el.attrs.id = id;
    parent.append(el);
    els[id] = el;
    return el;
  };
  const stage = make('main', 'stage');
  const win = make('div', 'win');
  for (const id of ['conn', 'conn-text', 'clock', 'glance', 'list', 'detail', 'live']) make('div', id, id === 'conn-text' ? els.conn : id === 'conn' ? body : id === 'list' || id === 'detail' || id === 'glance' ? win : body);
  make('div', 'banner', win);
  els.list.classList.add('list');
  make('input', 'q', win);
  make('button', 'openBtn', win);
  make('button', 'actBtn', win);
  make('button', 'search', win);
  make('button', 'bell', win).hidden = true;
  make('dialog', 'alerts', win);
  make('div', 'toast').hidden = true;
  make('dialog', 'palette');
  if (gl) make('canvas', 'bg').getContext = () => ((shaderAsks = true), stubGl);
  const bootEl = make('script', 'boot');
  bootEl.own = state ? JSON.stringify(state) : '';
  globalThis.location.hash = hash;
  const store = new Map(Object.entries(keys));
  const saved = { setInterval: globalThis.setInterval, fetch: globalThis.fetch, localStorage: Object.getOwnPropertyDescriptor(globalThis, 'localStorage') };
  const intervals = [];
  const calls = { fetch: 0, history: 0 };
  const answer = { state, history: { generatedAt: 0, windowS: 300, machines: {} } };
  globalThis.setInterval = (fn, ms) => intervals.push({ fn, ms });
  globalThis.fetch = async (url) => {
    if (String(url).includes('/api/history')) {
      calls.history++;
      if (!answer.history) throw new Error('offline');
      return { ok: true, json: async () => answer.history };
    }
    calls.fetch++;
    if (!answer.state) throw new Error('offline');
    return { ok: true, json: async () => answer.state };
  };
  Object.defineProperty(globalThis, 'localStorage', { value: { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v), removeItem: (k) => store.delete(k) }, configurable: true, writable: true });
  restore.push(() => {
    Object.assign(globalThis, { setInterval: saved.setInterval, fetch: saved.fetch });
    if (saved.localStorage) Object.defineProperty(globalThis, 'localStorage', saved.localStorage);
    else delete globalThis.localStorage;
  });
  await import(`../public/app.js?render${++imports}`);
  const rows = () => els.list.querySelectorAll('.row').filter((r) => !r.closest('[data-exit]'));
  return {
    els,
    store,
    calls,
    answer,
    clock: mocked,
    gl: stubGl,
    // the window is resized across the small-screen breakpoint
    setPhone(value) {
      for (const mq of queries.filter((q) => /max-width/.test(q.query))) {
        mq.matches = value;
        for (const fn of mq.listeners) fn({ matches: value });
      }
    },
    root: document.documentElement,
    tick: () => intervals.find((i) => i.ms === 1000).fn(),
    poll: () => intervals.find((i) => i.ms === 2000).fn(),
    rows,
    keys: () => rows().map((r) => r.dataset.key),
    selected: () => rows().filter((r) => r.attrs['aria-selected'] === 'true').map((r) => r.dataset.key),
    title: () => els.detail.querySelector('h2')?.textContent,
    hash: () => globalThis.location.hash,
    row: (sel, section) => rows().find((r) => r.parts.row.sel === sel && (!section || r.dataset.key.startsWith(`${section}:`))),
    press: (key, init = {}) => dom.fire('keydown', { key, ...init }),
  };
}

test('the list is built from the data, the first row is selected and shown, and the address is left alone until the user chooses', async () => {
  const p = await boot();
  assert.deepEqual(p.keys().filter((k) => !k.startsWith('h:')), ['fleet:overview', 'machines:machine:a', 'machines:machine:b', 'running:job:a/j1', 'waiting:job:a/j4', 'projects:project:app/main', 'recent:job:a/j3', 'recent:job:a/j2'], 'no "Needs attention" section (check 19): running and waiting are two sections, the failure is in Recently finished');
  assert.equal(p.rows().filter((r) => r.dataset.key.startsWith('running:')).length, 1, 'the Running section holds as many rows as the Running counter says');
  assert.deepEqual(p.selected(), ['fleet:overview'], 'the first row: the Overview');
  assert.equal(p.title(), 'Overview');
  assert.equal(p.els.detail.querySelector('.lede .hi').textContent, '1 running, 1 waiting.');
  assert.equal(p.els.detail.querySelector('.lede .lo').hidden, true, 'no steering fact to name: the lede is one sentence, and it carries no red');
  assert.match(p.els.clock.textContent, /^\d{1,2}[:.]\d{2}(\s?[AP]M)?$/i, 'the clock is HH:MM: nothing in the bar ticks');
  assert.equal(p.hash(), '', 'a default selection is not written into the address');
  assert.equal(p.els.list.attrs['aria-activedescendant'], p.row('overview').id);
  assert.match(p.els.glance.textContent, /running/);
  assert.equal(p.els.clock.textContent.length > 0, true);
  assert.equal(p.els.conn.dataset.state, 'live');
  assert.equal(p.els.fstat, undefined, 'no footer line says the fleet a second time');
});

test('the list sections are groups named by their headers, and every row is an option inside one', async () => {
  const p = await boot();
  const groups = p.els.list.querySelectorAll('[role="group"]');
  assert.deepEqual(groups.map((g) => g.firstChild.firstChild.textContent), ['Fleet', 'Machines', 'Running', 'Waiting', 'Branches', 'Recently finished']);
  for (const g of groups) {
    const head = g.firstChild;
    assert.equal(g.attrs['aria-labelledby'], head.id, 'named by its header');
    assert.ok(head.id);
    assert.equal(g.querySelectorAll('[role="option"]').length, g.querySelectorAll('.row').length);
  }
  assert.deepEqual(groups.map((g) => g.firstChild.hidden), [true, false, false, false, false, false], 'a section of one row (Overview) has no visible header; it still names its group');
  assert.equal(p.els.list.querySelectorAll('[role="presentation"]').filter((x) => x.classes.has('sec')).length, 0, 'no header is hidden from the screen reader');
  assert.equal(p.rows().length, p.els.list.querySelectorAll('[role="option"]').length);
});

test('click and arrow keys select, write #sel= into the address, and the highlight follows', async () => {
  const p = await boot();
  p.row('job:a/j1', 'running').click();
  assert.equal(p.title(), 'job j1');
  assert.equal(p.hash(), '#sel=job%3Aa%2Fj1');
  assert.deepEqual(p.selected(), ['running:job:a/j1']);
  const e = p.press('ArrowDown');
  assert.equal(e.defaultPrevented, true);
  assert.equal(p.hash(), '#sel=job%3Aa%2Fj4');
  p.press('ArrowDown');
  assert.equal(p.hash(), '#sel=project%3Aapp%2Fmain', 'the branch row follows the waiting ones');
  p.press('ArrowUp');
  p.press('ArrowUp');
  assert.deepEqual(p.selected(), ['running:job:a/j1']);
  p.press('ArrowUp');
  assert.equal(p.title(), 'Beta', 'the machine rows come before the running ones');
  assert.equal(p.hash(), '#sel=machine%3Ab');
  p.press('ArrowUp');
  assert.equal(p.title(), 'Alpha');
  assert.deepEqual(p.selected(), ['machines:machine:a']);
  for (let i = 0; i < 20; i++) p.press('ArrowDown');
  assert.equal(p.title(), 'job j2', 'the list ends at the last row');
  for (let i = 0; i < 20; i++) p.press('ArrowUp');
  assert.equal(p.title(), 'Overview', 'the first row stops it');
});

test('arrow keys with the focus in the detail pane or a log scroll it: the selection stays, the key is left to the browser', async () => {
  const p = await boot();
  p.row('job:a/j1', 'running').click();
  const log = dom.document.createElement('div');
  log.attrs.role = 'log';
  log.attrs.tabindex = '0';
  p.els.detail.append(log);
  for (const key of ['ArrowDown', 'ArrowUp']) {
    for (const target of [log, p.els.detail]) {
      const e = p.press(key, { target });
      assert.equal(e.defaultPrevented, false, `${key} in ${target.attrs.role || 'the pane'}`);
    }
  }
  assert.equal(p.hash(), '#sel=job%3Aa%2Fj1', 'the selection did not move');
  assert.deepEqual(p.selected(), ['running:job:a/j1']);
  const e = p.press('ArrowDown', { target: p.els.list });
  assert.equal(e.defaultPrevented, true, 'from the list it still moves');
  assert.equal(p.hash(), '#sel=job%3Aa%2Fj4');
});

test('Esc with the focus in the detail pane (a log, a link) returns it to the list; with the focus in the list it is left alone', async () => {
  const p = await boot();
  p.row('job:a/j1', 'running').click();
  const log = dom.document.createElement('div');
  log.attrs.tabindex = '0';
  p.els.detail.append(log);
  log.focus();
  assert.equal(dom.document.activeElement, log);
  const e = p.press('Escape', { target: log });
  assert.equal(dom.document.activeElement, p.els.list, 'the focus is back on the list');
  assert.equal(e.defaultPrevented, true);
  assert.equal(p.hash(), '#sel=job%3Aa%2Fj1', 'and the selection is the same');
  const again = p.press('Escape', { target: p.els.list });
  assert.equal(again.defaultPrevented, false, 'nothing to do from the list');
  assert.equal(dom.document.activeElement, p.els.list);
});

test('typing "job" from the list: no letter is a shortcut, so the first one reaches the search field', async () => {
  const p = await boot();
  p.els.list.focus();
  for (const letter of 'job') {
    const e = p.press(letter, { target: dom.document.activeElement });
    assert.equal(e.defaultPrevented, false, `${letter} is left to the browser, which types it into the field that took the focus`);
    assert.equal(dom.document.activeElement, p.els.q, `${letter}: the search field has the focus`);
  }
  p.els.q.value = 'job';
  p.els.q.dispatch('input');
  assert.equal(p.title(), 'job j1', 'the first match');
  for (const letter of 'jk') assert.equal(p.press(letter, { target: dom.document.body }).defaultPrevented, false);
});

test('the search field is the combobox of the list: it mirrors the active row, so a screen reader hears the selection move', async () => {
  const p = await boot();
  const q = p.els.q;
  assert.equal(q.attrs['aria-activedescendant'], p.row('overview').id);
  assert.equal(q.attrs['aria-activedescendant'], p.els.list.attrs['aria-activedescendant']);
  for (let i = 0; i < 3; i++) p.press('ArrowDown', { target: q });
  assert.equal(p.title(), 'job j1', 'past the two machines');
  assert.equal(q.attrs['aria-activedescendant'], p.row('job:a/j1').id, 'moved with the arrow key typed in the field');
  q.value = 'zzzz';
  q.dispatch('input');
  assert.equal(q.getAttribute('aria-activedescendant'), null, 'nothing listed: nothing active');
});

test('a selected job that disappears: the row that now has its place is selected, and the address follows', async () => {
  const p = await boot();
  p.row('job:a/j4', 'waiting').click();
  assert.equal(p.hash(), '#sel=job%3Aa%2Fj4');
  const at = p.rows().findIndex((r) => r.parts.row.sel === 'job:a/j4');
  p.answer.state = raw([job('j1', 'running', { elapsedSec: 95, progress: { done: 41, total: 100 } }), job('j2', 'failed', { finishedAgoSec: 61 }), job('j3', 'done')], 1);
  await p.poll();
  assert.equal(p.rows().length, 7);
  assert.deepEqual(p.selected(), [p.rows()[at].dataset.key], 'the row at the same place in the list, not the first one');
  assert.equal(p.title(), 'App / main', 'the branch row took its place');
  assert.equal(p.hash(), '#sel=project%3Aapp%2Fmain', 'the address no longer names the job that is gone');
  p.row('job:a/j3', 'recent').click();
  p.answer.state = raw([job('j1', 'running', { elapsedSec: 95 })], 2);
  await p.poll();
  assert.ok(p.selected().length === 1, 'when the last row goes the one before it is selected (clamped)');
  assert.equal(p.hash().startsWith('#sel='), true);
  const gone = await boot({ hash: '#sel=job%3Aa%2Fnope' });
  assert.equal(gone.hash(), '#sel=overview', 'a first draw with an address that names nothing corrects the address');
});

test('an old #open= link is dropped from the address the first time the page writes it', async () => {
  const p = await boot({ hash: '#open=a%2Fj1&x=1' });
  assert.equal(p.title(), 'job j1');
  assert.equal(p.hash(), '#open=a%2Fj1&x=1', 'reading does not write');
  p.row('machine:a', 'machines').click();
  assert.equal(p.hash(), '#x=1&sel=machine%3Aa');
});

test('a machine with a problem is one row, and keeps the highlight when it is chosen; its alert is behind the bell', async () => {
  const p = await boot({ state: raw(JOBS(), 0, { b: { status: 'degraded', error: 'slow' } }) });
  const rows = p.rows().filter((r) => r.parts.row.sel === 'machine:b');
  assert.equal(rows.length, 1, 'no second row under a "Needs attention" heading');
  rows[0].click();
  assert.deepEqual(p.selected(), ['machines:machine:b']);
  p.tick();
  assert.deepEqual(p.selected(), ['machines:machine:b'], 'a render does not move it');
});

test('the address on load: #sel=, an old #open= link, an old #m= machine, #view= a section; a selection that is gone falls back to the first row', async () => {
  let p = await boot({ hash: '#sel=machine%3Ab' });
  assert.equal(p.title(), 'Beta');
  p = await boot({ hash: '#open=a%2Fj1' });
  assert.equal(p.title(), 'job j1');
  p = await boot({ hash: '#m=b' });
  assert.equal(p.title(), 'Beta');
  p = await boot({ hash: '#view=machines' });
  assert.equal(p.title(), 'Alpha', 'the first row of the Machines section');
  p = await boot({ hash: '#view=activity' });
  assert.equal(p.title(), 'job j3', 'Recently finished');
  p = await boot({ hash: '#sel=job%3Aa%2Fnope' });
  assert.equal(p.title(), 'Overview', 'the first row');
  p = await boot({ hash: '#sel=job%3Aa%2Fj3' });
  assert.equal(p.title(), 'job j3', 'an old finished job that is in the list');
  globalThis.location.hash = '#sel=machine%3Aa';
  dom.fireWindow('hashchange');
  assert.equal(p.title(), 'Alpha', 'the address changed under the page');
});

test('the detail pane is not rebuilt by the clock: same elements, same log lines, only the changed text is written', async () => {
  const p = await boot({ hash: '#sel=job%3Aa%2Fj1' });
  const pane = p.els.detail;
  const view = pane.querySelector('.dv');
  const lines = pane.querySelectorAll('.log div');
  assert.deepEqual(lines.map((l) => l.textContent), ['one', 'two', 'three']);
  const elapsed = () => pane.querySelectorAll('.tile')[0].textContent;
  const before = elapsed();
  const realNow = Date.now;
  const t0 = realNow();
  Date.now = () => t0 + 1000;
  restore.push(() => { Date.now = realNow; });
  p.tick();
  assert.equal(pane.querySelector('.dv'), view, 'the same view element');
  assert.deepEqual(pane.querySelectorAll('.log div'), lines, 'the same log line elements: a selection in the log survives');
  assert.notEqual(elapsed(), before, 'but the elapsed time moved');
  // identical second render: nothing is written into the detail pane at all
  p.tick();
  writes.count = 0;
  p.tick();
  const detailWrites = writes.count;
  p.tick();
  assert.ok(detailWrites < 40, `a render with nothing new writes little, got ${detailWrites}`);

  // a poll with a new log line: one line is added, the old ones stay
  const next = raw([job('j1', 'running', { elapsedSec: 95, progress: { done: 41, total: 100, label: '41 of 100' }, log: ['one', 'two', 'three', 'four'] }), job('j2', 'failed')], 1);
  p.answer.state = next;
  await p.poll();
  const after = pane.querySelectorAll('.log div');
  assert.deepEqual(after.map((l) => l.textContent), ['one', 'two', 'three', 'four']);
  assert.deepEqual(after.slice(0, 3), lines, 'the lines the user may be reading are the same elements');
  assert.equal(pane.querySelector('.dv'), view);
});

test('a selection of another kind builds a new view; going back builds it again, and the pane scrolls to the top', async () => {
  const p = await boot({ hash: '#sel=job%3Aa%2Fj1' });
  const jobView = p.els.detail.querySelector('.dv');
  p.row('machine:a', 'machines').click();
  assert.notEqual(p.els.detail.querySelector('.dv'), jobView);
  assert.match(p.els.detail.textContent, /Hardware|CPU/);
  p.row('project:app/main').click();
  assert.match(p.els.detail.textContent, /Branch/); // the pill: the page's word for a project's worktree is "branch"
  assert.equal(p.title(), 'App / main');
  assert.equal(p.els.detail.querySelectorAll('.jl .row').length, 4, 'the project pane lists its jobs');
});

test('typing filters the list and selects the first match; Esc clears the search', async () => {
  const p = await boot();
  const q = p.els.q;
  p.press('b', { target: dom.document.body });
  assert.equal(dom.document.activeElement, q, 'a letter moves the focus to the search');
  q.value = 'beta';
  q.dispatch('input');
  assert.deepEqual(p.keys().filter((k) => !k.startsWith('h:')), ['machines:machine:b']);
  assert.equal(p.title(), 'Beta', 'the first match is selected');
  q.value = 'zzzz';
  q.dispatch('input');
  assert.equal(p.rows().length, 0);
  assert.match(p.els.list.textContent, /Nothing matches “zzzz”/);
  const esc = p.press('Escape', { target: q });
  assert.equal(esc.defaultPrevented, false, 'Esc in the field is the field\'s own');
  assert.equal(q.value, '');
  assert.equal(p.rows().length > 0, true, 'the full list is back');
});

test('1, 2, 3 jump to a section; typing is not hijacked inside the search field', async () => {
  const p = await boot();
  p.press('2');
  assert.equal(p.title(), 'Alpha');
  p.press('1');
  assert.equal(p.title(), 'App / main');
  p.press('3');
  assert.equal(p.title(), 'job j3');
  p.els.q.focus();
  const e = p.press('2', { target: p.els.q });
  assert.equal(e.defaultPrevented, false, 'a digit typed in the field stays text');
  assert.equal(p.title(), 'job j3');
});

test('a hidden tab: no DOM write, the feed keeps recording, and coming back is one silent render and a poll', async () => {
  const p = await boot();
  const count = p.rows().length;
  dom.document.hidden = true;
  dom.fire('visibilitychange');
  assert.equal(p.root.dataset.hidden, '', 'the page marks itself hidden (CSS pauses its animations)');
  writes.count = 0;
  const fetches = p.calls.fetch;
  p.answer.state = raw([job('j1', 'done'), job('j7', 'running')], 1);
  p.tick();
  await p.poll();
  assert.equal(p.calls.fetch, fetches + 1, 'polling goes on while hidden');
  assert.equal(writes.count, 0, 'not one DOM write while the tab is hidden');
  assert.equal(p.rows().length, count, 'the rows are not redrawn');
  dom.document.hidden = false;
  const before = p.calls.fetch;
  dom.fire('visibilitychange');
  assert.equal(p.calls.fetch, before + 1, 'back: the data is asked for at once');
  assert.ok(p.keys().includes('running:job:a/j7'), 'one render brings the page up to date');
  assert.equal('hidden' in p.root.dataset, false);
});

test('no data yet: the list says so; the first poll fills the page', async () => {
  const p = await boot({ state: null });
  assert.match(p.els.list.textContent, /Waiting for the first data/);
  assert.equal(p.els.conn.dataset.state, 'connecting');
  p.answer.state = raw(JOBS());
  await p.poll();
  assert.equal(p.rows().length > 0, true);
  assert.equal(p.title(), 'Overview');
});

test('no machines: the detail pane explains how to add one', async () => {
  const p = await boot({ state: { generatedAt: Date.now(), config: { version: 2, generation: 1 }, projects: [], machines: [] } });
  assert.equal(p.rows().length, 0);
  assert.match(p.els.detail.textContent, /No machines yet/);
});

test('Ctrl K opens the palette, with the actions and views even before the first data; a choice selects; the shader action is remembered', async () => {
  const p = await boot({ state: null });
  dom.fire('keydown', { key: 'k', ctrlKey: true });
  const dialog = p.els.palette;
  assert.equal(dialog.open, true);
  let options = dialog.querySelectorAll('li.opt');
  assert.ok(options.some((o) => /Recently finished/.test(o.textContent)));
  const input = dialog.querySelector('.pal-input');
  input.value = '>';
  input.dispatch('input');
  options = dialog.querySelectorAll('li.opt');
  assert.ok(options.some((o) => /background animation off/.test(o.textContent)), 'the actions list the shader switch');
  input.value = 'background';
  input.dispatch('input');
  input.dispatch('keydown', { key: 'Enter' });
  assert.equal(dialog.open, false);
  assert.equal(p.root.dataset.bg, 'off', 'the animation is off');
  assert.equal(p.store.get('mm.shader'), 'off', 'and it is remembered');
  await settle();

  p.answer.state = raw(JOBS());
  await p.poll();
  dom.fire('keydown', { key: 'k', ctrlKey: true });
  input.value = '@beta';
  input.dispatch('input');
  input.dispatch('keydown', { key: 'Enter' });
  assert.equal(p.title(), 'Beta', 'a machine chosen in the palette is selected');
  assert.equal(p.hash(), '#sel=machine%3Ab');
});

test('phone: a row slides the detail in and the focus moves into it; Back and Esc return the focus to the list; the pane off screen is inert', async () => {
  const p = await boot({ phone: true });
  const detail = p.els.detail;
  const back = detail.querySelector('.back');
  assert.equal('inert' in detail.attrs, true, 'closed: the keyboard cannot reach the pane off screen');
  p.row('job:a/j1', 'running').click();
  assert.equal(p.els.win.dataset.detail, '');
  assert.equal('inert' in detail.attrs, false);
  assert.equal('inert' in p.els.list.attrs, true, 'open: the list behind the pane is inert');
  assert.equal(dom.document.activeElement, back, 'the focus is in the pane');
  back.click();
  assert.equal(p.els.win.dataset.detail, undefined);
  assert.equal(dom.document.activeElement, p.els.list, 'back on the list, whose active row is the chosen one');
  assert.equal('inert' in p.els.list.attrs, false);
  assert.equal('inert' in detail.attrs, true);
  p.row('job:a/j1', 'running').click();
  p.press('Escape');
  assert.equal(p.els.win.dataset.detail, undefined, 'Esc closes the pane');
  assert.equal(dom.document.activeElement, p.els.list);
  const wide = await boot();
  assert.equal('inert' in wide.els.detail.attrs, false, 'a wide window has no slide-over: nothing is inert');
});

test('phone: the window resized across the breakpoint with the pane open: no slide-over is left open on a wide window, and a small one starts closed', async () => {
  const p = await boot({ phone: true });
  p.row('job:a/j1', 'running').click();
  assert.equal(p.els.win.dataset.detail, '');
  p.setPhone(false);
  assert.equal(p.els.win.dataset.detail, undefined, 'the pane is no longer a slide-over');
  assert.equal('inert' in p.els.list.attrs, false);
  assert.equal('inert' in p.els.detail.attrs, false);
  p.press('ArrowDown');
  assert.equal(p.title(), 'job j4', 'the arrow keys move the selection again (an open pane would keep them)');
  p.setPhone(true);
  assert.equal('inert' in p.els.detail.attrs, true, 'back to a small window: the pane is closed, off screen and inert');
  assert.equal('inert' in p.els.list.attrs, false);
});

test('the selection strip takes the tone of the selected row (a data attribute, never an inline colour); a project is never the red accent', async () => {
  const p = await boot({ hash: '#sel=job%3Aa%2Fj1' });
  const hl = p.els.list.querySelector('.hl');
  const selected = p.rows().find((r) => r.attrs['aria-selected'] === 'true');
  assert.ok(selected.parts.row.tone, 'the selected row has a tone');
  assert.equal(hl.dataset.tone, selected.parts.row.tone);
  assert.doesNotMatch(String(hl.attrs.style ?? ''), /color|background/, 'the tone reaches the strip through data-tone');
  const projects = p.rows().filter((r) => r.parts.row.type === 'project');
  assert.ok(projects.length > 0);
  assert.deepEqual([...new Set(projects.map((r) => r.parts.row.tone))], ['violet'], 'red is for failures only');
});

test('the sentence beside the percentage has its numbers in <b>, and its nodes stay while the text stays', async () => {
  const p = await boot({ hash: '#sel=job%3Aa%2Fj1' });
  const l1 = p.els.detail.querySelector('.l1');
  assert.equal(l1.textContent, '40 of 100');
  assert.deepEqual(l1.querySelectorAll('b').map((b) => b.textContent), ['40 of 100']);
  const kid = l1.children[0];
  p.answer.state = raw([job('j1', 'running', { elapsedSec: 96, progress: { done: 40, total: 100, label: '40 of 100' }, log: ['one', 'two', 'three'] }), job('j2', 'failed', { finishedAgoSec: 61 }), job('j3', 'done'), job('j4', 'queued')], 1);
  await p.poll();
  assert.equal(l1.children[0], kid, 'the same text writes nothing');
});

test('a job of a machine that is offline reads "last seen", is grey, and keeps its values; its machine pane says so too', async () => {
  const state = raw(JOBS(), 0, { a: { status: 'offline', updatedAt: Date.now() - 300_000, error: 'ssh: timed out' } });
  const p = await boot({ hash: '#sel=job%3Aa%2Fj1', state });
  const pane = p.els.detail;
  assert.equal(pane.querySelector('.pill').textContent, 'Unknown · Alpha not answering', 'not "Building" or "Running"');
  assert.equal(pane.querySelector('.pill').dataset.tone, 'gray');
  assert.equal(pane.querySelector('.dv').dataset.stale, '');
  assert.match(pane.querySelector('.banner').textContent, /Alpha not answering · last seen 5m ago · the job may have finished since/);
  assert.match(pane.textContent, /40%/, 'the frozen numbers stay readable');
  assert.equal(pane.querySelector('.bar.xl').dataset.running, undefined, 'no sheen');
  assert.equal(p.rows().some((r) => r.parts.row.state === 'running'), false, 'it is not in the Running section');
  const m = await boot({ hash: '#sel=machine%3Aa', state });
  const rows = m.els.detail.querySelectorAll('.jl .row');
  assert.equal(rows.find((r) => r.parts.row.sel === 'job:a/j1').parts.text.textContent, 'last seen 5m ago');
  assert.equal(rows.find((r) => r.parts.row.sel === 'job:a/j1').dataset.state, 'stale');
  assert.equal(rows.find((r) => r.parts.row.sel === 'job:a/j1').dataset.dim, '');
  const overview = await boot({ state });
  assert.match(overview.els.detail.textContent, /Nothing is running on the machines that answer\. 2 jobs were running on Alpha/, 'the Overview does not list them as running');
  assert.equal(overview.els.detail.querySelectorAll('.crow').length, 0, 'no row: nothing runs');
  assert.equal(overview.els.detail.querySelector('.quiet').hidden, false, 'the quiet line stands where the rows would');
  assert.equal(overview.els.detail.querySelector('.quiet').dataset.long, '', 'a sentence about machines that do not answer wraps in a box of its own');
  assert.equal(overview.els.detail.querySelector('.quiet .last').textContent, 'Last: job j3 finished 5m ago', 'and says what finished last (counted from the machine\'s own report)');
});

test('a machine that says "online" but has not reported for more than two intervals and the poll limit reads like an offline one (a stalled stream)', async () => {
  const stalled = (age) => raw(JOBS(), 0, { a: { status: 'online', updatedAt: Date.now() - age, intervalMs: 3000, timeoutMs: 1000 } }); // limit: 2 x 3 s + 1 s
  const p = await boot({ hash: '#sel=job%3Aa%2Fj1', state: stalled(9000) });
  assert.equal(p.els.detail.querySelector('.pill').textContent, 'Unknown · Alpha not answering', 'three intervals without a report: not "Building"');
  assert.equal(p.els.detail.querySelector('.dv').dataset.stale, '');
  assert.match(p.els.detail.querySelector('.banner').textContent, /Alpha not answering · last seen 9s ago/);
  assert.equal(p.rows().some((r) => r.parts.row.state === 'running'), false, 'it is not in the Running section');
  const m = await boot({ hash: '#sel=machine%3Aa', state: stalled(9000) });
  const row = m.els.detail.querySelectorAll('.jl .row').find((r) => r.parts.row.sel === 'job:a/j1');
  assert.equal(row.parts.text.textContent, 'last seen 9s ago');
  assert.equal(row.dataset.state, 'stale');
  const fresh = await boot({ hash: '#sel=job%3Aa%2Fj1', state: stalled(6000) });
  assert.notEqual(fresh.els.detail.querySelector('.dv').dataset.stale, '', 'six seconds is inside the limit: the machine is online');
});

test('a paused machine reads like an offline one: its jobs are "Unknown", grey, with no bar and no sheen, in the list and in every pane', async () => {
  const state = raw(JOBS(), 0, { a: { status: 'paused', paused: true, updatedAt: Date.now() - 120_000 } });
  const p = await boot({ hash: '#sel=job%3Aa%2Fj1', state });
  const pane = p.els.detail;
  assert.equal(pane.querySelector('.pill').textContent, 'Unknown · Alpha paused');
  assert.match(pane.querySelector('.banner').textContent, /Alpha paused · last seen 2m ago · the job may have finished since/);
  assert.equal(pane.querySelector('.bar.xl').dataset.running, undefined);
  assert.equal(pane.querySelector('.dv').dataset.stale, '');
  assert.equal(p.rows().filter((r) => r.parts.row.type === 'job').some((r) => r.dataset.state === 'running'), false, 'no row says running');
  assert.equal(p.row('job:a/j1', 'running'), undefined);
  assert.match(p.els.glance.textContent, /0/);
  const m = await boot({ hash: '#sel=machine%3Aa', state });
  const rows = m.els.detail.querySelectorAll('.jl .row');
  assert.deepEqual(rows.filter((r) => r.parts.row.sel !== 'job:a/j3' && r.dataset.state === 'stale').map((r) => r.parts.row.sel), ['job:a/j1', 'job:a/j4']);
  const g = await boot({ hash: '#sel=project%3Aapp%2Fmain', state });
  assert.equal(g.els.detail.querySelectorAll('.jl .row').filter((r) => r.dataset.state === 'running').length, 0);
  assert.match(g.els.detail.textContent, /2 not seen \(machine not answering\)/);
});

test('an unlabelled running job of a paused machine: the hero says when it was last seen, not "Building"; the facts say last report; the load tile says paused', async () => {
  const state = raw([job('j1', 'running', { elapsedSec: 90 })], 0, { a: { status: 'paused', paused: true, updatedAt: Date.now() - 120_000 } });
  const pane = (await boot({ hash: '#sel=job%3Aa%2Fj1', state })).els.detail;
  assert.equal(pane.querySelector('.pill').textContent, 'Unknown · Alpha paused');
  assert.doesNotMatch(pane.textContent, /Building/);
  assert.match(pane.textContent, /last seen 2m ago/);
  assert.match(pane.textContent, /the job may have finished since/);
  assert.equal(pane.querySelector('.kv').parent.hidden, true, 'no facts to list: the block that would repeat the state and the machine the header already names is hidden');
  assert.equal(pane.querySelectorAll('.tile').find((t) => t.querySelector('.tl').textContent === 'Machine').hidden, true, 'no tile that has no value to show: the pill and the banner say paused');
  assert.doesNotMatch(pane.textContent, /Alpha is offline/);
});

test('a finished job counts its age from its machine\'s own report: the old failure of an offline machine is not a fresh failure', async () => {
  const state = raw([job('old', 'failed', { finishedAgoSec: 10 })], 0, { a: { status: 'offline', updatedAt: Date.now() - 4_000_000 } });
  const p = await boot({ state });
  assert.equal(p.row('job:a/old', 'attention'), undefined, 'not under Needs attention');
  assert.equal(p.row('job:a/old', 'recent').parts.text.textContent, 'failed · 1h ago', 'a failure says so in words, not only in red');
  assert.equal(p.root.dataset.mood, undefined, 'the page has no mood: nothing in the window turns red');
  assert.match(p.els.glance.textContent, /alerts/, 'the four counters are there');
  const pane = (await boot({ hash: '#sel=job%3Aa%2Fold', state })).els.detail;
  assert.match(pane.querySelector('.banner').textContent, /Failed 1h ago/, 'the job view says the same');
});

test('Reconnecting: the page does not look alive: the elapsed time and "ago" stop at the last good moment, the beams calm down, the data is dimmed', async (t) => {
  const p = await boot({ hash: '#sel=job%3Aa%2Fj1', gl: true });
  const realNow = Date.now;
  const t0 = realNow();
  restore.push(() => { Date.now = realNow; });
  const elapsed = () => p.els.detail.querySelectorAll('.tile')[0].textContent;
  assert.equal(p.gl.uniforms.energy, 0.2, 'one job runs: the beams drift');
  Date.now = () => t0 + 3000;
  p.tick();
  const live = elapsed();
  assert.equal(p.root.dataset.stale, undefined);
  Date.now = () => t0 + 7000; // no answer for more than 6 s
  p.tick();
  const frozen = elapsed();
  assert.equal(p.root.dataset.stale, '');
  assert.equal(p.els.conn.dataset.state, 'lost');
  assert.match(p.els['conn-text'].textContent, /^Reconnecting · \d+s$/);
  assert.notEqual(frozen, live, 'it stopped a little later than the last live draw');
  assert.equal(p.gl.uniforms.energy, 0, 'the beams are idle');
  for (const s of [20, 60, 600]) {
    Date.now = () => t0 + s * 1000;
    p.tick();
    assert.equal(elapsed(), frozen, `${s}s without an answer: the elapsed time does not move`);
    assert.match(p.els['conn-text'].textContent, new RegExp(`Reconnecting · ${s}s`), 'only the connection line counts');
  }
  p.answer.state = raw(JOBS(), 1);
  Date.now = () => t0 + 601_000;
  await p.poll();
  assert.equal(p.root.dataset.stale, undefined, 'an answer ends it');
  assert.equal(p.gl.uniforms.energy, 0.2);
  t.diagnostic(`frozen at "${frozen.replace(/\s+/g, ' ')}"`);
});

test('the stale look is in the stylesheet: dimmed data, no sweep on the bars, no glow', async () => {
  const { readFile } = await import('node:fs/promises');
  const css = await readFile(new URL('../public/style.css', import.meta.url), 'utf8');
  assert.match(css, /html\[data-stale\] \.glance, html\[data-stale\] \.split \{ opacity: \.66; \}/);
  assert.match(css, /html\[data-stale\] \.bar\[data-running\] > i::after, html\[data-stale\] \.fx \{ animation: none; display: none; \}/);
});

test('the detail pane\'s job lists are lists of buttons (not a listbox with nothing selected), and choosing one puts the focus on the new title', async () => {
  const p = await boot({ hash: '#sel=machine%3Aa' });
  const list = p.els.detail.querySelector('.jl');
  assert.equal(list.attrs.role, 'list');
  assert.equal(p.els.detail.querySelectorAll('[role="listbox"], [role="option"]').length, 0, 'no listbox or option in the pane');
  const items = list.children;
  assert.ok(items.length >= 3);
  for (const item of items) {
    assert.equal(item.attrs.role, 'listitem');
    assert.equal(item.children.length, 1);
    assert.equal(item.children[0].tag, 'button', 'a native button: one tab stop, Enter and Space for free');
    assert.equal(item.children[0].attrs.tabindex, undefined);
    assert.equal(item.children[0].attrs['aria-selected'], undefined);
  }
  const button = items.find((i) => i.parts.row.sel === 'job:a/j1').children[0];
  button.focus();
  assert.equal(dom.document.activeElement, button);
  button.click();
  assert.equal(p.title(), 'job j1');
  const heading = p.els.detail.querySelector('h2');
  assert.equal(dom.document.activeElement, heading, 'the focus is on the title of the new view, not lost to the page');
  assert.equal(heading.attrs.tabindex, '-1');

  const overview = await boot();
  const lane = overview.els.detail.querySelectorAll('.lane').find((c) => /Beta/.test(c.textContent));
  lane.focus();
  lane.click();
  assert.equal(dom.document.activeElement, overview.els.detail.querySelector('h2'), 'a machine lane too');

  const list2 = await boot();
  list2.row('machine:a', 'machines').click();
  assert.notEqual(dom.document.activeElement, list2.els.detail.querySelector('h2'), 'a choice in the main list leaves the focus where it is');
});

test('the job tiles: a tile with no value is not drawn (no "—", no "no data", no "not running")', async () => {
  const shown = (p) => p.els.detail.querySelectorAll('.tile').filter((t) => !t.hidden).map((t) => t.querySelector('.tl').textContent);
  const run = await boot({ hash: '#sel=job%3Aa%2Fj1' });
  assert.deepEqual(shown(run), ['Elapsed', 'Machine'], 'a running job whose collector gives no CPU or memory: those two tiles are left out');
  assert.equal(run.els.detail.querySelector('.tiles').dataset.n, '2');
  assert.doesNotMatch(run.els.detail.querySelectorAll('.tile').filter((t) => !t.hidden).map((t) => t.textContent).join(' '), /no data|not running|—/);
  const withData = await boot({ hash: '#sel=job%3Aa%2Fj1', state: raw([job('j1', 'running', { cpu: 150, rssBytes: 2 * GB, children: 3 })]) });
  assert.deepEqual(shown(withData), ['Elapsed', 'CPU', 'Memory', 'Machine']);
  const [, cpu2, mem2] = withData.els.detail.querySelectorAll('.tile');
  assert.match(cpu2.querySelector('.ts').textContent, /^of 4 cores$/, 'one short line under the number');
  assert.match(mem2.querySelector('.ts').textContent, /3 child processes/);
  const done = await boot({ hash: '#sel=job%3Aa%2Fj3' });
  assert.deepEqual(shown(done), ['Elapsed', 'Machine'], 'a finished job has no CPU or memory of its own');
});

test('thirteen failures are thirteen alerts behind the bell, none in the list but Recently finished; Open selects the job and reads the alert', async () => {
  const failures = Array.from({ length: 13 }, (_, i) => job(`f${i}`, 'failed', { finishedAgoSec: 10 + i }));
  const p = await boot({ state: raw(failures) });
  assert.equal(p.rows().some((r) => /^(?:attention|notice):/.test(r.dataset.key)), false, 'no "Needs attention" rows, no "+N more"');
  assert.equal(p.rows().filter((r) => r.dataset.key.startsWith('recent:')).length, 6);
  assert.equal(p.els.bell.hidden, false);
  assert.equal(p.els.bell.querySelector('.n').textContent, '13');
  assert.equal(p.els.bell.attrs['aria-label'], 'Alerts, 13 unread alerts');
  assert.equal(p.els.bell.dataset.sev, 'error', 'red only for an unread error');
  p.els.bell.click();
  assert.equal(p.els.alerts.open, true);
  assert.equal(p.hash(), '#sel=alerts');
  assert.equal(p.els.bell.attrs['aria-expanded'], 'true');
  const alerts = () => p.els.alerts.querySelectorAll('.al:not(.hist)');
  assert.equal(alerts().length, 13);
  assert.match(p.els.alerts.querySelector('.tab[aria-selected="true"]').textContent, /^Unread 13$/);
  assert.equal(alerts()[0].querySelector('.t').textContent, 'job f0 failed on Alpha', 'the newest first, in words, not a command line');
  alerts()[0].querySelector('.al-open').click();
  assert.equal(p.els.alerts.open, false, 'opening the target closes the panel');
  assert.equal(p.title(), 'job f0');
  assert.equal(p.hash(), '#sel=job%3Aa%2Ff0');
  assert.equal(p.els.bell.querySelector('.n').textContent, '12', 'the alert was read by opening its job');
  assert.equal(p.els.bell.attrs['aria-label'], 'Alerts, 12 unread alerts');
});

test('the panel: Read marks one alert read, Mark all read the rest; the state is kept in this browser, and a reload keeps it', async () => {
  const failures = Array.from({ length: 3 }, (_, i) => job(`f${i}`, 'failed', { finishedAgoSec: 10 + i }));
  const p = await boot({ state: raw(failures) });
  p.els.bell.click();
  p.els.alerts.querySelectorAll('.al:not(.hist)')[1].querySelector('.al-read').click();
  assert.equal(p.els.bell.querySelector('.n').textContent, '2');
  assert.equal(p.els.alerts.querySelectorAll('.al:not(.hist)').length, 2, 'the Unread tab drops it');
  assert.equal(JSON.parse(p.store.get('mm.alerts.v1')).v, 1);
  assert.equal(Object.keys(JSON.parse(p.store.get('mm.alerts.v1')).read).length, 1);
  p.els.alerts.querySelector('.tab[data-tab="all"]').click();
  assert.equal(p.els.alerts.querySelectorAll('.al:not(.hist)').length, 3, 'All holds the read one, muted');
  assert.equal(p.els.alerts.querySelectorAll('.al[data-read]').length, 1);
  const q = await boot({ state: raw(failures), keys: Object.fromEntries(p.store) });
  assert.equal(q.els.bell.querySelector('.n').textContent, '2', 'a reload keeps what was read');
  q.els.bell.click();
  q.els.alerts.querySelector('.read-all').click();
  assert.equal(q.els.bell.dataset.sev, undefined);
  assert.equal(q.els.bell.querySelector('.n').hidden, true, 'nothing unread: no count');
  assert.equal(q.els.bell.attrs['aria-label'], 'Alerts, none unread');
});

test('#sel=alerts opens the panel, the old #f=attention too (and is dropped from the address); n opens it, Esc closes it, r is a letter outside it', async () => {
  const state = raw([job('f0', 'failed', { finishedAgoSec: 10 })]);
  const p = await boot({ hash: '#sel=alerts', state });
  assert.equal(p.els.alerts.open, true);
  assert.equal(p.title(), 'Overview', 'the pane stays on its default');
  p.press('Escape');
  assert.equal(p.els.alerts.open, false);
  assert.equal(p.hash(), '', 'closing the panel restores the address');
  const old = await boot({ hash: '#f=attention', state });
  assert.equal(old.els.alerts.open, true);
  assert.equal(old.hash(), '#sel=alerts', 'the old filter is gone from the address (the open panel is in it): the list is not filtered');
  assert.equal(old.rows().length > 3, true, 'and nothing is filtered away');
  const k = await boot({ state });
  assert.equal(k.press('n').defaultPrevented, true);
  assert.equal(k.els.alerts.open, true);
  assert.equal(k.press('Escape').defaultPrevented, true);
  assert.equal(k.els.alerts.open, false);
  k.els.list.focus();
  assert.equal(k.press('r', { target: dom.document.activeElement }).defaultPrevented, false, 'r with the panel closed starts a search');
  assert.equal(dom.document.activeElement, k.els.q);
  const withOpen = await boot({ state });
  withOpen.els.bell.click();
  assert.equal(withOpen.press('R', { shiftKey: true, target: dom.document.activeElement }).defaultPrevented, true, 'Shift+R reads all while the panel is open');
  assert.equal(withOpen.els.bell.querySelector('.n').hidden, true);
});

test('invalid JSON in mm.alerts.v1: the page renders, the store resets, nothing reaches the console', async () => {
  const errors = mock.method(console, 'error', () => {});
  const warns = mock.method(console, 'warn', () => {});
  try {
    const p = await boot({ state: raw([job('f0', 'failed', { finishedAgoSec: 10 })]), keys: { 'mm.alerts.v1': '{not json' } });
    assert.equal(p.title(), 'Overview');
    assert.equal(p.els.bell.querySelector('.n').textContent, '1');
    assert.deepEqual(JSON.parse(p.store.get('mm.alerts.v1')).read, {}, 'reset to a valid, empty state');
    const other = await boot({ keys: { 'mm.alerts.v1': JSON.stringify({ v: 2, read: 1 }) } });
    assert.equal(other.title(), 'Overview', 'another version: reset too');
    assert.equal(errors.mock.callCount() + warns.mock.callCount(), 0);
  } finally {
    errors.mock.restore();
    warns.mock.restore();
  }
});

test('a new error is a toast of 8 seconds that does not read anything; a read alert is not a toast; several are one', async () => {
  const p = await boot({ state: raw(JOBS()) });
  assert.equal(p.els.toast.hidden, true, 'what was open when the page loaded is no news');
  p.answer.state = raw([...JOBS(), job('boom', 'failed', { finishedAgoSec: 1 })], 1);
  await p.poll();
  assert.equal(p.els.toast.hidden, false);
  assert.match(p.els.toast.textContent, /ERROR job boom failed on Alpha/);
  assert.equal(p.els.bell.querySelector('.n').textContent, '2', 'showing it read nothing');
  assert.equal(p.els.live.textContent.includes('error: job boom failed on Alpha'), true, 'announced through the live region');
  mock.timers.tick(8000);
  assert.equal(p.els.toast.hidden, true);
  p.answer.state = raw([...JOBS(), job('boom', 'failed', { finishedAgoSec: 1 }), job('b1', 'failed', { finishedAgoSec: 1 }), job('b2', 'failed', { finishedAgoSec: 1 })], 2);
  await p.poll();
  assert.equal(p.els.toast.textContent, '2 new alerts');
});

test('Failed tile of a project counts the last hour, like the list', async () => {
  const p = await boot({ hash: '#sel=project%3Aapp%2Fmain', state: raw([job('j2', 'failed', { finishedAgoSec: 60 }), job('j9', 'failed', { finishedAgoSec: 7200 })]) });
  const tile = p.els.detail.querySelectorAll('.tile').find((t) => /Failed/.test(t.querySelector('.tl').textContent));
  assert.equal(tile.querySelector('.sr-only').textContent, '1');
  assert.match(tile.querySelector('.ts').textContent, /in the last hour/);
});

test('a config error shows a strip inside the window that opens the notice; no error, no strip', async () => {
  const p = await boot();
  assert.equal(p.els.banner.hidden, true);
  const bad = raw(JOBS());
  bad.config.error = { at: Date.now(), messages: ['machines.b.host: not a host'] };
  p.answer.state = bad;
  await p.poll();
  assert.equal(p.els.banner.hidden, false);
  assert.match(p.els.banner.textContent, /Config not applied: machines\.b\.host: not a host/);
  p.els.banner.querySelector('button').click();
  assert.equal(p.title(), 'Config not applied');
  assert.equal(p.hash(), '#sel=notice%3Aconfig-error');
  p.answer.state = raw(JOBS());
  await p.poll();
  assert.equal(p.els.banner.hidden, true, 'the error is gone');
});

test('Overview: a machine lane selects that machine; with no machines the list and the pane explain how to add one', async () => {
  const p = await boot();
  const lane = p.els.detail.querySelectorAll('.lane').find((c) => /Beta/.test(c.textContent));
  lane.click();
  assert.equal(p.title(), 'Beta');
  assert.equal(p.hash(), '#sel=machine%3Ab');
  const none = await boot({ state: { generatedAt: Date.now(), config: { version: 2, generation: 1 }, projects: [], machines: [] } });
  assert.match(none.els.list.textContent, /No machines yet/);
  assert.match(none.els.detail.textContent, /machine-monitor add laptop/);
});

test('Overview: a machine lane is a button of spans only; a machine that does not answer says so in place of its figures', async () => {
  const offline = raw(JOBS(), 0, { a: { status: 'offline', updatedAt: Date.now() - 300_000, error: 'ssh: timed out' } });
  const p = await boot({ state: offline });
  const lanes = p.els.detail.querySelectorAll('.lane');
  assert.equal(lanes.length, 2);
  for (const lane of lanes) assert.equal(lane.querySelectorAll('div').length, 0, 'phrasing content inside a <button>');
  const alpha = lanes.find((c) => /Alpha/.test(c.textContent));
  assert.equal(alpha.querySelector('.ln').textContent, 'Alpha');
  assert.equal(alpha.querySelector('.la').hidden, false);
  assert.equal(alpha.querySelector('.la').textContent, 'not answering · last seen 5m ago', 'Alpha not answering · last seen 5m ago');
  assert.deepEqual(alpha.querySelectorAll('.lm').map((m) => m.hidden), [true, true], 'its CPU and memory are not shown: they are last values of a machine that does not answer');
  assert.equal(alpha.querySelector('.ls').hidden, true);
  assert.equal(alpha.querySelector('.ld').dataset.tone, 'gray', 'its dot is grey');
  const beta = lanes.find((c) => /Beta/.test(c.textContent));
  assert.deepEqual(beta.querySelectorAll('.lm').map((m) => m.hidden), [false, false]);
  assert.equal(beta.querySelector('.la').hidden, true);
  assert.match(beta.querySelector('.lm b').textContent, /^20%$/);
});

test('palette: "Overview" is a view; choosing it from another selection shows the Overview', async () => {
  const p = await boot({ hash: '#sel=machine%3Ab' });
  assert.equal(p.title(), 'Beta');
  dom.fire('keydown', { key: 'k', ctrlKey: true });
  const input = p.els.palette.querySelector('.pal-input');
  input.value = 'overview';
  input.dispatch('input');
  input.dispatch('keydown', { key: 'Enter' });
  assert.equal(p.title(), 'Overview');
  assert.deepEqual(p.selected(), ['fleet:overview']);
});

test('phone: the window narrowed with the focus inside the open detail pane: the focus goes to the list, not to <body>', async () => {
  const p = await boot();
  p.els.detail.querySelector('.back').focus();
  assert.equal(p.els.detail.contains(dom.document.activeElement), true);
  p.setPhone(true);
  assert.equal(dom.document.activeElement, p.els.list);
});

test('the counters never read the layout: they are a 2 x 2 grid on a small screen, not a scroller', async () => {
  const wide = await boot();
  let reads = 0;
  Object.defineProperty(wide.els.glance, 'scrollWidth', { get: () => (reads++, 400), configurable: true });
  wide.tick();
  wide.answer.state = raw(JOBS());
  await wide.poll();
  wide.setPhone(true);
  wide.tick();
  assert.equal(reads, 0, 'nothing is measured, wide or small');
});

test('300 jobs: a render with nothing new writes next to nothing; a poll that changes one job writes a handful', async (t) => {
  const many = () => Array.from({ length: 300 }, (_, i) => job(`k${i}`, i < 100 ? 'running' : i < 180 ? 'queued' : i < 250 ? 'done' : 'failed', { label: `job ${i}`, worktree: `wt-${i % 12}`, progress: i < 100 ? { done: i, total: 200 } : undefined, finishedAgoSec: i >= 180 ? 7200 + i : undefined }));
  const p = await boot({ state: raw(many()) });
  p.tick();
  p.tick();
  writes.count = 0;
  p.tick();
  const steady = writes.count;
  t.diagnostic(`steady render, 300 jobs, the Overview pane: ${steady} DOM writes`);
  assert.ok(steady <= 1, `a steady render writes next to nothing (the footer's "updated Ns ago" is the one that ticks), got ${steady}`);
  const changed = many();
  // 30/200 -> 60/200 keeps every ticker's shape (the digit strips only move); a changed digit count rebuilds one ticker, measured apart.
  changed[30] = job('k30', 'running', { label: 'job 30', worktree: 'wt-6', progress: { done: 60, total: 200 } });
  p.answer.state = raw(changed);
  writes.count = 0;
  await p.poll();
  const oneJob = writes.count;
  t.diagnostic(`a poll that moves one job's progress: ${oneJob} DOM writes`);
  assert.ok(oneJob <= 20, `one changed job is a handful of writes, got ${oneJob}`);
  changed[3] = job('k3', 'running', { label: 'job 3', worktree: 'wt-3', progress: { done: 120, total: 200 } }); // 1 -> 3 digits
  p.answer.state = raw(changed);
  await p.poll();
  const tickers = [...p.els.list.querySelectorAll('.tk'), ...p.els.detail.querySelectorAll('.tk')].filter((tk) => tk.querySelector('.sr-only')); // one never set has no text yet
  assert.ok(tickers.length > 0);
  for (const tk of tickers) assert.equal(tk.children.length, 1 + [...tk.querySelector('.sr-only').textContent].length, `ticker "${tk.querySelector('.sr-only').textContent}" has one child per character plus the hidden text`);
  t.diagnostic(`the list holds ${p.rows().length} rows (180 jobs run or wait; the finished ones are capped at 6)`);
});

// ---- round 2: the Overview as a landing, sparklines, job cards, the swap direction ----

const withHealth = (n, cpu) => raw(JOBS(), n, { a: { health: { cpu: { pct: cpu, cores: 4 }, mem: { used: GB, total: 4 * GB } } } });

test('a machine pane: a sparkline is drawn once per new sample and not at all between samples', async () => {
  const p = await boot({ hash: '#sel=machine%3Aa' });
  const marks = new Map();
  const watch = () => {
    for (const el of p.els.detail.querySelectorAll('.spark path')) {
      if (marks.has(el)) continue;
      const n = { d: 0 };
      const set = el.setAttribute.bind(el);
      el.setAttribute = (k, v) => { if (k === 'd') n.d++; set(k, v); };
      marks.set(el, n);
    }
  };
  assert.equal(p.els.detail.querySelectorAll('.spark').length, 3, 'one chart each for CPU, memory and GPU: the Overview lanes carry none');
  assert.equal(p.els.detail.querySelector('.spark .ln').attrs.d, '', 'one sample is not a line yet');
  for (const n of [1, 2]) {
    p.answer.state = withHealth(n, 10 + n);
    await p.poll();
  }
  const line = p.els.detail.querySelectorAll('.spark .ln')[0];
  assert.match(line.attrs.d, /^M[\d.,L]+$/);
  assert.equal(line.attrs.d.split('L').length, 3, 'three samples, three points');
  watch();
  for (let i = 0; i < 4; i++) p.tick();
  assert.equal([...marks.values()].reduce((s, m) => s + m.d, 0), 0, 'renders without a new poll write no path');
  const same = withHealth(3, 20);
  p.answer.state = same;
  await p.poll();
  const afterOne = [...marks.values()].reduce((s, m) => s + m.d, 0);
  assert.ok(afterOne >= 4 && afterOne % 2 === 0, `a new sample: the line and the area of each chart that has data, once (${afterOne})`);
  await p.poll();
  p.tick();
  assert.equal([...marks.values()].reduce((s, m) => s + m.d, 0), afterOne, 'the same report again adds no sample');
  assert.equal(p.els.detail.querySelectorAll('.spark')[0].attrs['aria-hidden'], 'true', 'the chart is decoration: the values stay as text');
  assert.equal(p.els.detail.querySelectorAll('.spark')[0].dataset.tone, 'blue');
  p.answer.state = withHealth(4, 95);
  await p.poll();
  assert.equal(p.els.detail.querySelectorAll('.spark')[0].dataset.tone, 'red', 'the tone is the load\'s: red from 90 %');
  const ids = p.els.detail.querySelectorAll('linearGradient').map((g) => g.attrs.id);
  assert.equal(new Set(ids).size, ids.length, 'every gradient has an id of its own');
  assert.ok(ids.every((id) => /^spark-\d+$/.test(id)));
});

// ---- round 3: the charts are full on load (history from the server), the quiet Overview, the footer that does not tick ----

test('the server\'s history is asked once at load and once after a reconnect, merged with the live samples, never on a steady poll (the charts are in the machine pane)', async () => {
  const p = await boot({ hash: '#sel=machine%3Aa' });
  await settle();
  assert.equal(p.calls.history, 1, 'asked once at load');
  const t0 = p.answer.state.machines[0].updatedAt;
  const rows = Array.from({ length: 12 }, (_, i) => [t0 - (12 - i) * 5000, 10 + i, 25, null]);
  p.answer.history = { generatedAt: t0, windowS: 300, machines: { a: rows, ghost: [[1, 1, 1, 1]] } };
  for (let i = 0; i < 3; i++) {
    p.answer.state = withHealth(i + 1, 11);
    await p.poll();
    p.tick();
  }
  assert.equal(p.calls.history, 1, 'steady polls and renders never ask again');
  // a reconnect: the server did not answer for more than 6 s
  const realNow = Date.now;
  const t = realNow();
  restore.push(() => { Date.now = realNow; });
  Date.now = () => t + 8000;
  p.answer.state = null;
  await p.poll();
  p.tick();
  assert.equal(p.root.dataset.stale, '');
  assert.equal(p.calls.history, 1, 'still down: nothing asked');
  p.answer.state = withHealth(9, 12);
  await p.poll();
  await settle();
  assert.equal(p.calls.history, 2, 'an answer after the silence: the missed minutes are asked for');
  const line = p.els.detail.querySelectorAll('.spark .ln')[0].attrs.d;
  assert.ok(line.split('L').length >= 12, `the chart holds the history: ${line.split('L').length} points`);
  const xs = line.replace('M', '').split('L').map((pt) => Number(pt.split(',')[0]));
  assert.deepEqual(xs, [...xs].sort((a, b) => a - b), 'placed by time, in order');
  assert.ok(xs[0] < 250 && xs.at(-1) === 300, 'the newest point at the right edge, the history reaching back from it');
  p.answer.history = null; // the history route fails: nothing breaks
  p.answer.state = null;
  Date.now = () => t + 20_000;
  await p.poll();
  p.tick();
  p.answer.state = withHealth(10, 12);
  await p.poll();
  await settle();
  assert.equal(p.calls.history, 3);
  assert.equal(p.root.dataset.stale, undefined);
});

test('a tab hidden for longer than 10 s asks for the server\'s history when it is shown again, even though it never saw a silence (a hidden page does not render); a short absence does not', async () => {
  const p = await boot();
  await settle();
  assert.equal(p.calls.history, 1);
  const realNow = Date.now;
  const t = realNow();
  restore.push(() => { Date.now = realNow; });
  const clock = { at: 0 };
  const away = async (ms) => {
    Date.now = () => t + clock.at;
    dom.document.hidden = true;
    dom.fire('visibilitychange');
    clock.at += ms - 500;
    await p.poll(); // throttled, but it answers: the page is never "stale"
    clock.at += 500;
    dom.document.hidden = false;
    dom.fire('visibilitychange');
    await settle();
  };
  await away(4000);
  assert.equal(p.calls.history, 1, 'a short absence: the polls that ran kept the charts whole');
  await away(10_000);
  assert.equal(p.calls.history, 1, 'exactly 10 s is still short');
  await away(11_000);
  assert.equal(p.root.dataset.stale, undefined, 'the page did not see a reconnect');
  assert.equal(p.calls.history, 2, 'a long absence: the history is asked once, after the poll');
  assert.equal(p.calls.fetch >= 4, true);
});

test('the first-load entrance (html[data-boot]) is over after 1.2 s and never comes back', async () => {
  const p = await boot({ firstLoad: true });
  assert.equal(p.root.dataset.boot, '', 'the page starts in its first-load state');
  mock.timers.tick(1199);
  assert.equal(p.root.dataset.boot, '', 'still staggering');
  mock.timers.tick(1);
  assert.equal('boot' in p.root.dataset, false, 'the entrance is over');
  await p.poll();
  assert.equal('boot' in p.root.dataset, false, 'and a later render does not bring it back');
});

test('the footer holds the brand and the key hints, no fleet line; a steady render writes at most one thing (the clock)', async () => {
  const p = await boot();
  assert.equal(p.els.fstat, undefined, 'no footer line, no badge above the window: the fleet is said once, in the counters');
  const realNow = Date.now;
  const t = realNow();
  restore.push(() => { Date.now = realNow; });
  Date.now = () => t + 4000;
  p.tick();
  p.tick();
  writes.count = 0;
  p.tick();
  assert.ok(writes.count <= 1, `a steady render writes at most one thing (the clock): ${writes.count}`);
});

test('a quiet Overview: one line "Nothing running. Last: <job> failed 1h ago" (the job selects itself), "All quiet." with no steering fact, zero counters are quiet', async () => {
  const state = raw([job('old', 'failed', { finishedAgoSec: 7200, label: 'Ghidra · old-sample' }), job('ok', 'done', { finishedAgoSec: 300 })], 0);
  const p = await boot({ state });
  const pane = p.els.detail;
  assert.equal(pane.querySelector('.lede .hi').textContent, 'All quiet.');
  assert.equal(pane.querySelector('.lede .lo').hidden, true, 'nothing to name: no second line');
  const quiet = pane.querySelector('.quiet');
  assert.equal(quiet.hidden, false);
  assert.equal(quiet.dataset.long, undefined);
  assert.equal(quiet.querySelector('.say').textContent, 'Nothing running.');
  assert.equal(quiet.querySelector('.last').textContent, 'Last: job ok finished 5m ago');
  assert.equal(quiet.querySelector('.last button').textContent, 'job ok');
  const chips = p.els.glance.querySelectorAll('.chip');
  assert.deepEqual(chips.map((c) => c.dataset.zero), ['', '', '', undefined], 'running, waiting and idle are zeros; the old failure is an unread alert (an error, 2 h old: it lasts 8 h)');
  quiet.querySelector('.last button').click();
  assert.equal(p.title(), 'job ok', 'the job in the line selects it');
  assert.equal(p.hash(), '#sel=job%3Aa%2Fok');
  // the old failure is quiet text in the list, its dot stays red
  const old = p.row('job:a/old', 'recent');
  assert.equal(old.parts.text.dataset.tone, 'muted');
  assert.equal(old.parts.ico.dataset.st, 'bad');
  // something runs: no quiet line, the zero counter is bright again
  p.answer.state = raw([job('r', 'running', { elapsedSec: 10 })], 1);
  await p.poll();
  p.row('overview').click();
  assert.equal(p.els.detail.querySelector('.quiet').hidden, true);
  assert.equal(p.els.glance.querySelectorAll('.chip')[0].dataset.zero, undefined);
});

test('a machine pane has sparklines for CPU, memory and GPU (not the disk), hidden until there is a line to draw', async () => {
  const state = (n) => raw(JOBS(), n, { a: { health: { cpu: { pct: 30 }, mem: { used: GB, total: 4 * GB }, gpus: [{ name: 'g', util: 50 }], disks: [{ name: 'C:', total: 100, free: 40 }] } } });
  const p = await boot({ hash: '#sel=machine%3Aa', state: state(0) });
  const tiles = p.els.detail.querySelectorAll('.tile');
  assert.deepEqual(tiles.map((t) => Boolean(t.querySelector('.spark'))), [true, true, true, false], 'CPU, memory, GPU; the disk keeps its bar');
  assert.ok(tiles[3].querySelector('.bar'));
  assert.deepEqual(tiles.slice(0, 3).map((t) => t.querySelector('.spark').hidden), [true, true, true], 'one sample: nothing to draw');
  p.answer.state = state(1);
  await p.poll();
  assert.deepEqual(p.els.detail.querySelectorAll('.tile').slice(0, 3).map((t) => t.querySelector('.spark').hidden), [false, false, false]);
});

test('Overview: running jobs are compact rows (at most six, then "N more →"), a total gives a percentage and a bar, none no bar', async () => {
  const jobs = Array.from({ length: 8 }, (_, i) => job(`r${i}`, 'running', { label: `run ${i}`, elapsedSec: 200 - i, progress: i === 0 ? { done: 58, total: 100, etaSeconds: 160 } : undefined }));
  const p = await boot({ state: raw(jobs) });
  const rows = p.els.detail.querySelector('.crows.rn').querySelectorAll('.crow');
  assert.equal(rows.length, 6);
  const more = p.els.detail.querySelectorAll('.more').filter((m) => !m.hidden);
  assert.deepEqual(more.map((m) => m.textContent), ['2 more →']);
  const first = rows.find((r) => r.querySelector('.ct').textContent === 'run 0');
  assert.equal(first.querySelector('.cr').textContent, '58%');
  assert.equal(first.querySelector('.bar').hidden, false);
  const plain = rows.find((r) => r.querySelector('.ct').textContent === 'run 1');
  assert.equal(plain.querySelector('.bar').hidden, true, 'no total: no bar');
  assert.equal(plain.querySelectorAll('div').length, 0, 'a row is a button: phrasing content only');
  assert.equal(plain.querySelectorAll('.tk').length, 0, 'no rolling digit in a row');
  plain.click();
  assert.equal(p.title(), 'run 1', 'a row opens the job');
});

test('Overview: with 30 running and 8 waiting jobs the Running rows stop at six, the Waiting rows at five, and the headings count like the lede', async () => {
  const jobs = [...Array.from({ length: 30 }, (_, i) => job(`r${i}`, 'running', { label: `run ${i}`, elapsedSec: 200 })), ...Array.from({ length: 8 }, (_, i) => job(`q${i}`, 'queued', { label: `wait ${i}` }))];
  const p = await boot({ state: raw(jobs) });
  const pane = p.els.detail;
  assert.equal(pane.querySelector('.crows.rn').querySelectorAll('.crow').length, 6);
  assert.equal(pane.querySelector('.crows.wt').querySelectorAll('.crow').length, 5);
  assert.deepEqual(pane.querySelectorAll('.more').filter((m) => !m.hidden).map((m) => m.textContent), ['3 more →', '24 more →'], 'Waiting, then Running');
  assert.equal(pane.querySelector('.lede .hi').textContent, '30 running, 8 waiting.');
  const headings = pane.querySelectorAll('h3').map((h) => h.textContent);
  assert.ok(headings.some((t) => t.startsWith('Running (30)')) && headings.some((t) => t.startsWith('Waiting (8)')), headings.join(' | '));
});

test('the job card and the Overview line stay put while the clock runs: a second tick writes nothing but the footer', async () => {
  const p = await boot({ state: raw([job('r0', 'running', { elapsedSec: 200, progress: { done: 58, total: 100, etaSeconds: 160 } })]) });
  p.tick();
  const realNow = Date.now;
  const t0 = realNow();
  Date.now = () => t0 + 1000;
  restore.push(() => { Date.now = realNow; });
  p.tick();
  writes.count = 0;
  Date.now = () => t0 + 2000;
  p.tick();
  assert.ok(writes.count <= 1, `one write at most (the footer), got ${writes.count}`);
});

test('the detail pane rises from the side the arrow key went: data-dir down moving down the list, up moving up', async () => {
  const p = await boot();
  assert.equal(p.els.detail.dataset.dir, 'down', 'the first pane');
  p.press('ArrowDown');
  assert.equal(p.els.detail.dataset.dir, 'down');
  p.press('ArrowDown');
  p.press('ArrowUp');
  assert.equal(p.els.detail.dataset.dir, 'up');
  p.press('ArrowUp');
  assert.equal(p.els.detail.dataset.dir, 'up');
  p.row('machine:b', 'machines').click();
  assert.equal(p.els.detail.dataset.dir, 'down', 'a click further down');
});

test('a finished job shows no CPU or memory tiles (Elapsed and Machine fill the row) and its log is "Last lines"; a running one with numbers has all four and "Log"', async () => {
  const state = raw([job('j1', 'running', { log: ['one'], cpu: 120, rssBytes: GB }), job('j3', 'done', { log: ['built it', 'done'] })]);
  const done = (await boot({ hash: '#sel=job%3Aa%2Fj3', state })).els.detail;
  const tiles = done.querySelector('.tiles');
  assert.equal(tiles.dataset.n, '2');
  assert.deepEqual(done.querySelectorAll('.tile').map((t) => t.hidden), [false, true, true, false]);
  assert.equal(done.querySelectorAll('.dsec h3').find((h3) => /Last lines|Log/.test(h3.textContent)).textContent, 'Last lines');
  const run = (await boot({ hash: '#sel=job%3Aa%2Fj1', state })).els.detail;
  assert.equal(run.querySelector('.tiles').dataset.n, '4');
  assert.deepEqual(run.querySelectorAll('.tile').map((t) => t.hidden), [false, false, false, false]);
  assert.equal(run.querySelectorAll('.dsec h3').find((h3) => /Last lines|Log/.test(h3.textContent)).textContent, 'Log');
  const head = done.querySelector('.d-head .ico.lg');
  assert.ok(head, 'the pane leads with the icon of the row');
  assert.equal(head.dataset.tone, 'blue', 'the kind tints it');
});

test('a project with no failures and nothing finished has two tiles, and a zero is quiet (no label under it)', async () => {
  const quiet = await boot({ hash: '#sel=project%3Aapp%2Fmain', state: raw([job('j1', 'running')]) });
  const tiles = quiet.els.detail.querySelector('.tiles');
  assert.equal(tiles.dataset.two, '');
  assert.deepEqual(quiet.els.detail.querySelectorAll('.tile').map((t) => t.hidden), [false, false, true, true]);
  const [running, queued] = quiet.els.detail.querySelectorAll('.tile');
  assert.equal(running.dataset.zero, undefined);
  assert.equal(queued.dataset.zero, '');
  assert.equal(queued.querySelector('.ts').textContent, '', 'no "waiting for a slot" under a zero');
  const busy = await boot({ hash: '#sel=project%3Aapp%2Fmain' });
  assert.equal(busy.els.detail.querySelector('.tiles').dataset.two, undefined);
  assert.deepEqual(busy.els.detail.querySelectorAll('.tile').map((t) => t.hidden), [false, false, false, false]);
});

test('the beams are anchored to the window: its top centre goes to the shader as ax and ay (viewport-height units, y up), on resize (once a frame) and when the entrance ends', async () => {
  const p = await boot({ gl: true }); // the viewport is 1000 x 800
  const saved = globalThis.requestAnimationFrame;
  const frames = [];
  globalThis.requestAnimationFrame = (fn) => frames.push(fn); // the shader's own resize handling asks for a frame too
  restore.push(() => { globalThis.requestAnimationFrame = saved; });
  const flush = () => frames.splice(0).forEach((fn) => fn(0));
  let measures = 0;
  const place = (box) => { p.els.win.getBoundingClientRect = () => (measures++, box); };
  assert.deepEqual([p.gl.uniforms.ax, p.gl.uniforms.ay], [0, 0.33], 'until the window is measured the beams are where they were drawn');
  place({ left: 100, top: 40, width: 800, height: 700 });
  for (let i = 0; i < 5; i++) dom.fireWindow('resize');
  assert.equal(measures, 0, 'a resize event measures nothing by itself: it forces a layout');
  flush();
  assert.equal(measures, 1, 'a burst of resize events is one measure, in the next frame');
  assert.deepEqual([p.gl.uniforms.ax, p.gl.uniforms.ay], [0, 0.45], 'centred: ax 0; 40px below the top of an 800px viewport: (400 - 40) / 800');
  place({ left: 300, top: 140, width: 800, height: 700 });
  p.els.win.dispatch('animationend', { target: p.els.win });
  flush();
  assert.deepEqual([p.gl.uniforms.ax, p.gl.uniforms.ay], [0.25, 0.325], 'the entrance ended: the window is where it stays');
  p.els.win.dispatch('animationend', { target: p.els.list });
  flush();
  assert.equal(measures, 2, 'the end of another animation inside it is not a reason to measure');
});

test('the beams are not measured while the palette is open (the page is drawn at .985), and are again when the page is back at full size', async () => {
  const p = await boot({ gl: true });
  const saved = globalThis.requestAnimationFrame;
  const frames = [];
  globalThis.requestAnimationFrame = (fn) => frames.push(fn);
  restore.push(() => { globalThis.requestAnimationFrame = saved; });
  const flush = () => frames.splice(0).forEach((fn) => fn(0));
  let measures = 0;
  p.els.win.getBoundingClientRect = () => (measures++, { left: 100, top: 40, width: 800, height: 700 });
  const dialog = p.els.palette;
  p.els.search.click();
  assert.equal(dialog.open, true);
  dom.fireWindow('resize');
  flush();
  assert.equal(measures, 0, 'a resize with the palette open measures nothing');
  p.els.stage.dispatch('transitionend', { target: p.els.stage, propertyName: 'transform' });
  flush();
  assert.equal(measures, 0, 'nor does the end of the page stepping back');
  dialog.close();
  await settle();
  p.els.stage.dispatch('transitionend', { target: p.els.stage, propertyName: 'transform' });
  flush();
  assert.equal(measures, 1, 'the page is back at full size: measured again');
  assert.deepEqual([p.gl.uniforms.ax, p.gl.uniforms.ay], [0, 0.45]);
  p.els.stage.dispatch('transitionend', { target: p.els.stage, propertyName: 'opacity' });
  flush();
  assert.equal(measures, 1, 'only the transform of the stage counts');
});

// --- the alert panel's keys, focus and sheet (docs/ux-redesign/alerts.md, "The bell panel")
const failures = (n) => Array.from({ length: n }, (_, i) => job(`f${i}`, 'failed', { finishedAgoSec: 10 + i }));
const panelRows = (p) => p.els.alerts.querySelectorAll('.al:not(.hist)');
const focusedAlertId = () => dom.document.activeElement.closest('li')?.dataset.id;

test('L1: an alert whose id holds a quote and a backslash is found, selected and focused from its address (the id never goes into a selector)', async () => {
  const state = raw([job('f1', 'failed', { label: 'run "x\\y" now', finishedAgoSec: 10 })]);
  const first = await boot({ state });
  first.els.bell.click();
  const id = panelRows(first)[0].dataset.id;
  assert.match(id, /"/);
  assert.match(id, /\\/);
  const p = await boot({ hash: `#sel=alert%3A${encodeURIComponent(id)}`, state });
  assert.equal(p.els.alerts.open, true);
  assert.equal(focusedAlertId(), id, 'the Open button of that alert has the focus');
  assert.equal(dom.document.activeElement.className, 'al-open');
});

test('r reads the alert the focus is on, only while the panel is open; Shift+R reads all; "R" with Caps Lock reads nothing', async () => {
  const state = raw(failures(3));
  const first = await boot({ state });
  first.els.bell.click();
  const ids = panelRows(first).map((r) => r.dataset.id);
  const p = await boot({ hash: `#sel=alert%3A${encodeURIComponent(ids[1])}`, state });
  assert.equal(p.els.bell.querySelector('.n').textContent, '3');
  const e = p.press('r', { target: dom.document.activeElement });
  assert.equal(e.defaultPrevented, true);
  assert.equal(p.els.bell.querySelector('.n').textContent, '2');
  assert.deepEqual(Object.keys(JSON.parse(p.store.get('mm.alerts.v1')).read), [ids[1]], 'that alert, and no other');
  const inPanel = p.els.alerts.querySelector('.tab'); // the focus left the row that was read: the keys come from the panel
  assert.equal(p.press('R', { target: inPanel }).defaultPrevented, false, 'Caps Lock "R" is not Shift+R');
  assert.equal(p.els.bell.querySelector('.n').textContent, '2');
  assert.equal(p.press('R', { shiftKey: true, target: inPanel }).defaultPrevented, true);
  assert.equal(p.els.bell.querySelector('.n').hidden, true, 'Shift+R: all of them');
  // with the panel closed r is a letter: it starts a search and reads nothing
  const closed = await boot({ state });
  const k = closed.press('r', { target: dom.document.body });
  assert.equal(k.defaultPrevented, false);
  assert.equal(closed.els.bell.querySelector('.n').textContent, '3');
});

test('n with the single-key shortcuts turned off is a letter: it starts a search and the panel stays shut; Ctrl K and the bell still work', async () => {
  const p = await boot({ state: raw(failures(1)), keys: { 'mm.keys': 'off' } });
  const e = p.press('n', { target: dom.document.body });
  assert.equal(e.defaultPrevented, false);
  assert.equal(p.els.alerts.open, false);
  assert.equal(dom.document.activeElement, p.els.q, 'the first letter of a search');
  p.els.bell.click();
  assert.equal(p.els.alerts.open, true, 'the bell is no shortcut');
});

test('L5: Read moves the focus to the next alert (else the one before, else the tab), and the Read button of a row that stays keeps it', async () => {
  const p = await boot({ state: raw(failures(3)) });
  p.els.bell.click();
  const ids = panelRows(p).map((r) => r.dataset.id);
  panelRows(p)[0].querySelector('.al-read').click();
  assert.equal(focusedAlertId(), ids[1], 'the next one');
  assert.equal(dom.document.activeElement.className, 'al-main');
  panelRows(p)[1].querySelector('.al-read').click(); // the last of the two left
  assert.equal(focusedAlertId(), ids[1], 'the one before, as there is none after');
  panelRows(p)[0].querySelector('.al-read').click();
  assert.equal(dom.document.activeElement.className, 'tab', 'nothing left: the tab');
  assert.equal(p.els.bell.querySelector('.n').hidden, true);
  // in All a read row stays: the focus stays on it
  p.els.alerts.querySelector('.tab[data-tab="all"]').click();
  const all = panelRows(p);
  assert.equal(all.length, 3);
  assert.equal(all[0].querySelector('.al-read').hidden, true, 'a read alert has no Read button');
});

test('L5: on a small screen the panel is a modal sheet; the browser closing it (Esc) puts the page back in step', async () => {
  const wide = await boot({ state: raw(failures(1)) });
  let modal = 0;
  let plain = 0;
  const instrument = (p) => {
    const dialog = p.els.alerts;
    const showModal = dialog.showModal.bind(dialog);
    const show = dialog.show.bind(dialog);
    dialog.showModal = () => { modal++; showModal(); };
    dialog.show = () => { plain++; show(); };
  };
  instrument(wide);
  wide.els.bell.click();
  assert.deepEqual([modal, plain], [0, 1], 'a wide window: a popover beside the page');
  const p = await boot({ state: raw(failures(1)), phone: true });
  instrument(p);
  p.els.bell.focus();
  p.els.bell.click();
  assert.deepEqual([modal, plain], [1, 1], '900 px or less: a modal sheet');
  assert.equal(p.els.bell.attrs['aria-expanded'], 'true');
  assert.equal(p.hash(), '#sel=alerts');
  p.els.alerts.close(); // the browser's own Esc on a modal dialog
  await settle();
  assert.equal(p.els.bell.attrs['aria-expanded'], 'false');
  assert.equal(p.hash(), '', 'the address is restored');
  assert.equal(dom.document.activeElement, p.els.bell, 'and the focus goes back to the bell');
});

test('L5: Esc in the search field closes the open panel first, and the query stays; the next Esc clears it', async () => {
  const p = await boot({ state: raw(failures(1)) });
  p.els.q.focus();
  p.els.q.value = 'job';
  p.els.q.dispatch('input');
  p.els.bell.click();
  assert.equal(p.els.alerts.open, true);
  p.els.q.focus();
  p.press('Escape', { target: p.els.q });
  assert.equal(p.els.alerts.open, false, 'the panel first');
  assert.equal(p.els.q.value, 'job', 'the query stays');
  p.press('Escape', { target: p.els.q });
  assert.equal(p.els.q.value, '');
});

test('the toast is announced at most once in 5 seconds: a second error 2 s later waits in the queue and is said at 5 s', async () => {
  const p = await boot({ state: raw(JOBS()), clock: true });
  const said = () => p.els.live.textContent;
  p.answer.state = raw([...JOBS(), job('boom1', 'failed', { finishedAgoSec: 1 })], 1);
  await p.poll();
  assert.match(p.els.toast.textContent, /ERROR job boom1 failed on Alpha/);
  assert.match(said(), /error: job boom1 failed on Alpha/);
  p.clock.advance(2000);
  p.answer.state = raw([...JOBS(), job('boom1', 'failed', { finishedAgoSec: 1 }), job('boom2', 'failed', { finishedAgoSec: 1 })], 2);
  await p.poll();
  assert.match(p.els.toast.textContent, /ERROR job boom2 failed on Alpha/, 'the toast itself shows the new one at once');
  assert.match(said(), /boom1/, 'but the live region still holds the first sentence');
  assert.doesNotMatch(said(), /boom2/);
  p.clock.advance(2900); // 4.9 s after the first sentence
  p.tick();
  assert.doesNotMatch(said(), /boom2/, 'not yet');
  p.clock.advance(100); // 5 s
  p.tick();
  assert.match(said(), /error: job boom2 failed on Alpha/, 'now');
});

// ---- UX round 2: the Overview as a steering page, words, counters, visuals (checks 19-21, 23-25) ----

const countOf = (chip) => chip.querySelector('.sr-only').textContent;
const ancestorsHidden = (el, stop) => {
  for (let n = el; n && n !== stop; n = n.parent) if (n.attrs && n.attrs['aria-hidden'] === 'true') return true;
  return false;
};

test('19: no list section "attention"; Running and Waiting are two sections whose row counts are the Running and Waiting counters, with process rows and journal entries (running, waiting, origin not answering, dispatcher gone)', async () => {
  const jobs = [...Array.from({ length: 3 }, (_, i) => job(`r${i}`, 'running', { label: `run ${i}` })), ...Array.from({ length: 2 }, (_, i) => job(`q${i}`, 'queued', { label: `wait ${i}` })), job('bad', 'failed', { finishedAgoSec: 30 })];
  const journal = [
    jobEntry('run'),
    waitingEntry('wait', 15),
    jobEntry('silent', { originMachine: 'b', originStatus: 'offline', origin: { machine: 'b', pid: 9, pidStart: 1 }, owner: { pid: 9, pidStart: 1 } }), // its dispatcher's machine does not answer: unknown, not counted
    jobEntry('gone', { dispatcherGone: true, ownerAlive: false, originAlive: false, updated: Date.now() - 5 * 60_000 }), // its dispatcher process is gone: in no counter
  ];
  for (const [name, state] of [['process rows only', raw(jobs)], ['and journal entries', raw(jobs, 0, { b: { status: 'offline', updatedAt: Date.now() - 600_000 } }, journal)]]) {
    const p = await boot({ state });
    assert.equal(p.rows().some((r) => r.dataset.key.startsWith('attention:')), false);
    const [running, waiting] = p.els.glance.querySelectorAll('.chip');
    assert.equal(p.rows().filter((r) => r.dataset.key.startsWith('running:')).length, Number(countOf(running)), `${name}: running rows`);
    assert.equal(p.rows().filter((r) => r.dataset.key.startsWith('waiting:')).length, Number(countOf(waiting)), `${name}: waiting rows`);
    if (name === 'process rows only') assert.deepEqual([countOf(running), countOf(waiting)], ['3', '2']);
    else {
      assert.deepEqual([countOf(running), countOf(waiting)], ['4', '3'], 'three processes and the running entry; two waiting processes and the waiting entry');
      const keys = p.keys();
      assert.ok(keys.includes('running:run:a/job-journal/run') && keys.includes('waiting:run:a/job-journal/wait'));
      assert.ok(keys.includes('uncounted:run:a/job-journal/silent'), 'the entry of a dispatcher that does not answer is listed, not counted');
      assert.equal(keys.some((k) => /^(?:running|waiting|uncounted):.*job-journal\/gone$/.test(k)), false, 'the entry whose dispatcher is gone is in none of the sections the counters count (its own collapsed one)');
    }
  }
});

test('20: no rendered text says "queued": the list, the counters, the Overview, a machine, a waiting job and the palette say "waiting"', async () => {
  const seen = [];
  for (const hash of ['', '#sel=machine%3Aa', '#sel=job%3Aa%2Fj4', '#sel=job%3Aa%2Fj1']) {
    const p = await boot({ hash });
    seen.push([hash, [p.els.list, p.els.glance, p.els.detail].map((e) => e.textContent).join('\n')]);
  }
  const p = await boot();
  dom.fire('keydown', { key: 'k', ctrlKey: true });
  const input = p.els.palette.querySelector('.pal-input');
  input.value = 'job';
  input.dispatch('input');
  seen.push(['the palette', p.els.palette.textContent]);
  for (const [where, text] of seen) assert.doesNotMatch(text, /queued/i, where);
  assert.match(seen[0][1], /waiting/);
});

test('21: a row\'s sub-line has at most three parts, a row at most one chip, in the list and in the Overview rows', async () => {
  const jobs = [job('j1', 'running', { elapsedSec: 90, policy: { state: 'warn' }, inWorktreeOf: 'x' }), job('j2', 'running'), job('j4', 'queued'), job('j3', 'done'), job('j5', 'failed', { finishedAgoSec: 10 })];
  const p = await boot({ state: raw(jobs) });
  const rows = p.rows().filter((r) => r.parts.row.type !== 'overview');
  assert.ok(rows.length >= 6);
  for (const r of rows) {
    assert.ok(r.parts.sub.textContent.split(' · ').length <= 3, `${r.dataset.key}: "${r.parts.sub.textContent}"`);
    assert.ok(r.parts.badges.children.length <= 1, `${r.dataset.key}: one chip at most`);
  }
  for (const r of p.els.detail.querySelectorAll('.crow')) assert.ok(r.querySelector('.cb').textContent.split(' · ').length <= 3);
});

test('23: with an empty localStorage the page has no mood (html has no data-mood) and the beams still start, as before', async () => {
  const p = await boot({ gl: true });
  assert.equal(p.store.has('mm.shader'), false, 'no shader choice stored: the defaults');
  assert.equal(p.root.dataset.mood, undefined, 'no mood on the page: the window is one colour whatever the fleet does');
  assert.equal(p.els.bg.hidden, false, 'the beams are on by default (owner: they stay as they are)');
  assert.ok(p.gl.draws > 0);
  p.answer.state = raw([job('bad', 'failed', { finishedAgoSec: 10 })], 1);
  await p.poll();
  assert.equal(p.root.dataset.mood, undefined, 'a failure does not tint the page; only the beams read it');
  assert.equal(p.gl.uniforms.mood, 1, 'the beams show it as they always did');
});

test('24: the digit strips of a counter are inside aria-hidden elements, and the counter\'s name is its value and its words ("6 running")', async () => {
  const p = await boot({ state: raw(Array.from({ length: 6 }, (_, i) => job(`r${i}`, 'running', { label: `run ${i}` }))) });
  const chips = p.els.glance.querySelectorAll('.chip');
  assert.equal(chips.length, 4);
  assert.deepEqual(chips.map((c) => c.attrs['aria-label']), ['6 running', '0 waiting', '0 idle while waiting', '0 alerts']);
  assert.deepEqual(chips.map((c) => c.attrs.title), ['Alpha 6', 'none waiting', 'none idle', 'none unread'], 'the tooltip is the line under the number, not the name said again');
  for (const chip of chips) {
    const strips = chip.querySelectorAll('.s');
    assert.ok(strips.length > 0);
    for (const strip of strips) assert.ok(ancestorsHidden(strip, chip), 'a strip is read by no screen reader');
    assert.equal(chip.querySelector('.sr-only').textContent, chip.attrs['aria-label'].split(' ')[0], 'the value is in text');
  }
  assert.equal(p.els.detail.querySelectorAll('.tk').length, 0, 'no other rolling digit on the Overview');
});

// A check of the CSS TEXT only: no browser lays the page out here, so the widths (the four counters in two columns at 390 px, no scroller)
// are what the rules say, not what was measured. Whether four counters fit in 390 px is a look in a browser at that width.
test('25: at 390 x 844 the four counters are a 2 x 2 grid (no sideways scroll) and the bell stays (CSS text only)', async () => {
  const { readFile } = await import('node:fs/promises');
  const css = await readFile(new URL('../public/style.css', import.meta.url), 'utf8');
  const narrow = [...css.matchAll(/@media \(max-width: 900px\) \{\n([\s\S]*?)\n\}\n/g)].map((m) => m[1]).join('\n');
  const glance = /\n\s*\.glance \{([^}]*)\}/.exec(narrow)?.[1] ?? '';
  assert.match(glance, /grid-template-columns:\s*repeat\(2, minmax\(0, 1fr\)\)/, 'two columns, two rows: all four show');
  assert.doesNotMatch(narrow, /\.glance \{[^}]*overflow-x/, 'no scroller');
  assert.doesNotMatch(narrow, /data-more/, 'no edge fades for a scroller that is gone');
  assert.doesNotMatch(narrow, /\.bell \{[^}]*display:\s*none/, 'the bell is there');
  assert.match(narrow, /\.clock \{ display: none; \}/, 'the clock gives its room to the bell');
  assert.match(narrow, /\.ny:nth-child\(n\+3\) \{ display: none; \}/, '"Needs you" shows 2 cards');
  assert.doesNotMatch(css, /overflow-x: auto; scrollbar-width: none; scroll-snap-type: x proximity/, 'the counters\' scroller is gone');
});

test('Overview: "Needs you" shows at most three unread alerts, Read takes one away, Open selects its job and reads it, and with none there is one muted line', async () => {
  const failures = Array.from({ length: 5 }, (_, i) => job(`f${i}`, 'failed', { finishedAgoSec: 10 + i, label: `check ${i}` }));
  const p = await boot({ state: raw(failures) });
  const need = () => p.els.detail.querySelectorAll('.ny');
  assert.equal(need().length, 3, 'five unread failures: three cards');
  assert.match(p.els.detail.querySelector('.meta').textContent, /^5 unread · All alerts →$/);
  assert.equal(p.els.detail.querySelector('.nys-none').hidden, true);
  const first = need()[0];
  assert.equal(first.querySelector('.sev b').textContent, 'ERROR');
  assert.match(first.querySelector('.t').textContent, /failed on Alpha/);
  first.querySelector('.ny-read').click();
  assert.equal(need().length, 3, 'a fourth takes its place');
  assert.match(p.els.detail.querySelector('.meta').textContent, /^4 unread/);
  const open = need()[0];
  const title = open.querySelector('.t').textContent;
  open.querySelector('.ny-open').click();
  assert.match(p.hash(), /^#sel=job/);
  assert.equal(p.title(), title.replace(/ failed on Alpha$/, ''), 'the job of the alert');
  const calm = await boot({ state: raw([job('ok', 'done', { finishedAgoSec: 20 })]) });
  assert.equal(calm.els.detail.querySelectorAll('.ny').length, 0);
  assert.equal(calm.els.detail.querySelector('.nys-none').hidden, false);
  assert.equal(calm.els.detail.querySelector('.nys-none').textContent, 'Nothing needs you.');
});

const nameOfFocus = (a) => (a === dom.document.body ? '<body>' : `${a.tag}.${[...a.classes].join('.')}`);

test('Overview "Needs you": Read leaves the keyboard focus in the block: the next card\'s Read, else the previous one\'s, else "All alerts →", never <body>', async () => {
  const failures = Array.from({ length: 5 }, (_, i) => job(`f${i}`, 'failed', { finishedAgoSec: 10 + i, label: `check ${i}` }));
  const p = await boot({ state: raw(failures) });
  const cards = () => p.els.detail.querySelectorAll('.ny');
  const titleOf = (card) => card.querySelector('.t').textContent;
  const [first, second] = cards();
  const secondTitle = titleOf(second);
  // the first card: the focus goes to the Read of the card that follows it
  first.querySelector('.ny-read').focus();
  first.querySelector('.ny-read').click();
  let at = dom.document.activeElement;
  assert.ok(at !== dom.document.body, `focus after Read on the first card: ${nameOfFocus(at)}`);
  assert.equal(at.className, 'ny-read');
  assert.equal(titleOf(at.parent), secondTitle, 'the card that was next');
  // the last card of the block: nothing follows it, so the card before it
  const last = cards().at(-1);
  const beforeLast = titleOf(cards().at(-2));
  last.querySelector('.ny-read').focus();
  last.querySelector('.ny-read').click();
  at = dom.document.activeElement;
  assert.equal(at.className, 'ny-read');
  assert.equal(titleOf(at.parent), beforeLast, 'the card before it');
  // the block runs out: the focus goes to "All alerts →", still there
  for (let i = 0; i < 6 && cards().length; i++) {
    const card = cards()[0];
    card.querySelector('.ny-read').focus();
    card.querySelector('.ny-read').click();
    assert.ok(dom.document.activeElement !== dom.document.body, `read ${i + 1}: ${nameOfFocus(dom.document.activeElement)}`);
  }
  assert.equal(cards().length, 0, 'everything is read');
  assert.equal(dom.document.activeElement.textContent, 'All alerts →');
});

test('Overview "Needs you": Open puts the focus on the title of the pane it opens, as a job row of a pane does', async () => {
  const failures = Array.from({ length: 2 }, (_, i) => job(`f${i}`, 'failed', { finishedAgoSec: 10 + i, label: `check ${i}` }));
  const p = await boot({ state: raw(failures) });
  const open = p.els.detail.querySelector('.ny-open');
  open.focus();
  open.click();
  // ok(a === b), never equal(a, b): a failed equal() on two nodes of the fake DOM spends minutes inspecting the whole document
  assert.ok(dom.document.activeElement === p.els.detail.querySelector('h2'), `the focus is on the new title, not ${nameOfFocus(dom.document.activeElement)}`);
  assert.match(p.hash(), /^#sel=job/);
});

test('Overview "Needs you": the buttons of a card have the names of their action and alert, and the keyboard has one stop per action', async () => {
  const failures = Array.from({ length: 3 }, (_, i) => job(`f${i}`, 'failed', { finishedAgoSec: 10 + i, label: `check ${i}` }));
  const p = await boot({ state: raw(failures) });
  const cards = p.els.detail.querySelectorAll('.ny');
  assert.equal(cards.length, 3);
  const names = (cls) => cards.map((c) => c.querySelector(cls).attrs['aria-label']);
  for (const cls of ['.ny-open', '.ny-read']) assert.equal(new Set(names(cls)).size, 3, `${cls}: three different names`);
  for (const c of cards) {
    const title = c.querySelector('.t').textContent;
    assert.equal(c.querySelector('.ny-open').attrs['aria-label'], `Open: ${title}`);
    assert.equal(c.querySelector('.ny-read').attrs['aria-label'], `Read: ${title}`);
    assert.equal(c.querySelector('.ny-main').attrs.tabindex, '-1', 'the wide button is for the mouse: Open does the same for the keyboard');
    assert.equal(c.querySelector('.ny-open').attrs.tabindex, undefined);
    assert.equal(c.querySelector('.ny-read').attrs.tabindex, undefined);
  }
  cards[0].querySelector('.ny-main').click();
  assert.match(p.hash(), /^#sel=job/, 'a click on the card still opens it');
});

test('Overview: Waiting lists the longest wait first (real waits, in the opposite order in the data); a lane says what runs and waits for it', async () => {
  const p = await boot({ state: raw([job('j1', 'running'), job('w1', 'queued', { label: 'first' }), job('w2', 'queued', { label: 'second' })]) });
  const wait = p.els.detail.querySelector('.crows.wt');
  assert.deepEqual(wait.querySelectorAll('.ct').map((c) => c.textContent), ['first', 'second'], 'a stable order where no wait is known');
  assert.equal(p.els.detail.querySelector('.lane .ln').textContent, 'Alpha');
  assert.equal(p.els.detail.querySelector('.lane .ls').textContent, '1 running');
  // entries with waits of 5, 40 and 20 minutes, newest first in the data: the pane puts the longest first
  const waits = [waitingEntry('newest', 5, { label: 'newest' }), waitingEntry('oldest', 40, { label: 'oldest' }), waitingEntry('middle', 20, { label: 'middle' })];
  const real = await boot({ state: raw([], 0, {}, waits) });
  assert.deepEqual(real.els.detail.querySelector('.crows.wt').querySelectorAll('.ct').map((c) => c.textContent), ['oldest', 'middle', 'newest']);
  assert.match(real.els.detail.querySelector('.lane .lw').textContent, /3 waiting for it|idle/, 'the lane says what waits for it');
});

test('Overview: the machine lanes are list items, and a degraded machine says "degraded" in its line, not only by the colour of its dot', async () => {
  const p = await boot({ state: raw(JOBS(), 0, { a: { status: 'degraded', error: 'slow reply' } }) });
  const lanes = p.els.detail.querySelector('.lanes');
  assert.equal(lanes.attrs.role, 'list');
  assert.ok(lanes.children.length === 2 && lanes.children.every((c) => c.attrs.role === 'listitem' && c.querySelector('button.lane')), 'a listitem around every lane, as around every compact row');
  const alpha = lanes.children[0];
  assert.match(alpha.querySelector('.ls').textContent, /^degraded · 1 running/);
  assert.doesNotMatch(lanes.children[1].querySelector('.ls').textContent, /degraded/);
});

test('Overview: a machine still connecting says "connecting", and one that missed a poll says nothing yet; "not answering" is the alert\'s word, after the alert\'s wait', async () => {
  const now = Date.now();
  const lede = async (b) => {
    const p = await boot({ state: raw([], 0, { b }) });
    return [p.els.detail.querySelector('.lede .lo').textContent, p.els.detail.querySelectorAll('.lane')[1].querySelector('.la').textContent];
  };
  assert.deepEqual(await lede({ status: 'connecting', updatedAt: undefined, health: {} }), ['Beta is connecting.', 'connecting']);
  assert.deepEqual(await lede({ status: 'offline', updatedAt: now - 3000 }), ['', 'no answer yet · last seen just now']);
  assert.deepEqual(await lede({ status: 'offline', updatedAt: now - 120_000 }), ['Beta is not answering.', 'not answering · last seen 2m ago']);
});

test('a machine pane says how the monitor reaches it, and what waits for it', async () => {
  const p = await boot({ hash: '#sel=machine%3Ab' });
  const kv = p.els.detail.querySelectorAll('.kv').find((k) => /Connection/.test(k.textContent));
  assert.ok(kv, 'a Connection fact');
  assert.match(kv.textContent, /ssh · every 3s · last answer [\d.]+ s ago/);
  assert.doesNotMatch(kv.textContent, /one session/, 'the state says persistent: false');
  const persistent = await boot({ hash: '#sel=machine%3Ab', state: raw(JOBS(), 0, { b: { persistent: true } }) });
  assert.match(persistent.els.detail.textContent, /ssh · one session · every 3s · last answer [\d.]+ s ago/);
  const local = await boot({ hash: '#sel=machine%3Aa' });
  assert.match(local.els.detail.textContent, /this machine · every 3s/);
});

// The gate-repeats alert ("4 gates on docs today") opens the branch pane when there is one, else the Jobs pane: never an empty
// selection that the page turns into #sel=overview. A gate makes no branch pane; only a job does.
test('the gate-repeats alert opens its branch pane when the branch has a job, and the Jobs pane when it has none (gates only, history.csv only)', async () => {
  const now = Date.now();
  const MIN = 60_000;
  const entry = (id, over = {}) => ({
    schema: 'job-journal/1', id, key: `a/job-journal/${id}`, parent: null, kind: 'test', label: 'cargo test', command: 'cargo test', class: 'win-run', projectId: 'app', worktree: 'docs',
    origin: { machine: 'a', pid: 4242, pidStart: now - 600 * MIN }, owner: { pid: 4242, pidStart: now - 600 * MIN }, originMachine: 'a', originStatus: 'online', ownerAlive: true, originAlive: true,
    state: 'done', outcome: 'ok', exit: 0, wait: null, placement: null, times: { requested: now - 3 * MIN, started: now - 2 * MIN, ended: now - MIN },
    attempts: [{ n: 1, machine: 'a', started: now - 2 * MIN, ended: now - MIN, outcome: 'ok', exit: 0, link: [] }], updated: now - MIN, ranOn: 'a', ranOnStatus: 'online', links: [], folded: [], dispatcherGone: false, ...over,
  });
  const today = Math.max(new Date(now).setHours(0, 0, 0, 0), now - 60_000);
  const gate = (id, over = {}) => entry(id, { kind: 'group', class: 'gate', attempts: [], ranOn: null, times: { requested: today, ended: today }, updated: today, ...over });
  const gates = (over) => ['g1', 'g2', 'g3', 'g4'].map((id) => gate(id, over));
  const stateOf = (entries) => ({
    ...raw([]),
    journal: { entries, sources: [{ machine: 'a', name: 'job-journal', ok: true, entries: entries.length, live: 0, skipped: { unknownSchema: 0, bad: 0, big: 0, more: 0 } }] },
  });
  const withHistory = (state, gatesOf) => {
    state.machines[0].history = { days: [{ day: dayOf(now), jobs: 9, busySec: 0, failed: 0, abandoned: 0, byClass: {}, byMachine: {}, gates: gatesOf }], rows: 9, bad: 0, missing: false };
    return state;
  };
  // the bell, the Alerts tab "All", the repeat alert, "Open"
  const open = async (state) => {
    const p = await boot({ state });
    p.els.bell.click();
    p.els.alerts.querySelector('.tab[data-tab="all"]').click();
    const al = p.els.alerts.querySelectorAll('.al:not(.hist)').find((a) => /gates on .* today/.test(a.querySelector('.t').textContent));
    assert.ok(al, 'the repeat alert is listed');
    al.querySelector('.al-open').click();
    assert.equal(p.els.alerts.open, false, 'opening the target closes the panel');
    return p;
  };
  const jobsPane = async () => {
    const p = await boot({ hash: '#sel=jobs' });
    return p.title();
  };
  const jobs = await jobsPane();
  assert.ok(jobs && jobs !== (await boot({ hash: '#sel=overview' })).title(), 'the Jobs pane has a title of its own');

  // the branch has a job: the alert opens its pane (and says "Gates today")
  const branch = await open(stateOf([...gates(), entry('l1')]));
  assert.equal(branch.hash(), '#sel=project%3Aapp%2Fdocs');
  assert.equal(branch.els.detail.querySelector('.jgates').textContent, 'Gates today: 4 (more than 3: a repeat)');

  // gates only: no branch pane, so the Jobs pane
  const only = await open(stateOf(gates()));
  assert.equal(only.hash(), '#sel=jobs');
  assert.equal(only.title(), jobs);

  // gates with no worktree, none of the project's jobs: the only project's "main" is its idle pane, and it exists
  const main = await open(stateOf(gates({ worktree: undefined })));
  assert.equal(main.hash(), '#sel=project%3Aapp%2Fmain');

  // the history.csv counts 5 gates on a worktree that has no job and no gate of the journal
  const csv = await open(withHistory(stateOf([]), { 'other-wt': 5 }));
  assert.equal(csv.hash(), '#sel=jobs');
  assert.equal(csv.title(), jobs);
});
