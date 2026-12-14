import test, { mock, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { installDom } from './support/fake-dom.mjs';
import { coarse, duration } from '../public/format.js';
import { jobTitle } from '../public/label.js';
import { dayOf } from '../public/steer-model.js';

// The Jobs pane, a journal job's pane, the Overview line and the machine line: public/app.js run against the fake DOM on the shared
// 100-entry fixture (invented names), at the width of a desktop window (1440 px) and of a phone (360 px: the small-screen layout).

let dom;
let imports = 0;
let restore = [];
afterEach(() => {
  for (const fn of restore.reverse()) fn();
  restore = [];
  mock.timers.reset();
});

const DIR = new URL('./fixtures/journal-100/', import.meta.url);
const files = readdirSync(DIR).filter((f) => f.endsWith('.json') && f !== 'expected.json');
const fixture = files.map((f) => JSON.parse(readFileSync(new URL(f, DIR), 'utf8')));
const ANCHOR = Math.max(...fixture.map((e) => e.updated));
const K = (id) => `main/job-journal/${id}`;

// The wait figures worked out from the files by a plain reference: sum, sort, nearest rank. (Never read off the page.) A job's wait is
// its start minus its request; a group has none, and a job that never started has none.
const startedAt = (e) => e.times.started ?? e.attempts[0]?.started;
const ranOn = (e) => (e.state === 'running' ? e.attempts.findLast((a) => a.outcome === 'running')?.machine : e.state === 'waiting' ? undefined : e.attempts.at(-1)?.machine);
const waitsOf = (pick) => fixture.filter((e) => e.kind !== 'group' && pick(e) && Number.isFinite(startedAt(e))).map((e) => startedAt(e) - e.times.requested).sort((a, b) => a - b);
const sum = (list) => list.reduce((a, b) => a + b, 0);
const rank = (list, p) => list[Math.ceil(list.length * p) - 1];
const medianOf = (list) => (list.length % 2 ? list[(list.length - 1) / 2] : Math.floor((list[list.length / 2 - 1] + list[list.length / 2]) / 2));

// The fixture's entries as /api/state serves them, moved so that the newest write was 30 s ago on the page's clock.
function served(now, over = (e) => e) {
  const delta = now - 30_000 - ANCHOR;
  const t = (v) => (Number.isFinite(v) ? v + delta : v);
  return fixture.map((e) => over({
    ...e,
    key: K(e.id), originMachine: 'main', originStatus: 'online', ranOn: e.kind === 'group' ? null : e.attempts.at(-1)?.machine ?? null, ranOnStatus: 'online', links: [], folded: [], dispatcherGone: false, ownerAlive: true, originAlive: true,
    updated: t(e.updated),
    times: Object.fromEntries(Object.entries(e.times).map(([k, v]) => [k, t(v)])),
    origin: { ...e.origin, pidStart: t(e.origin.pidStart) },
    owner: { ...e.owner, pidStart: t(e.owner.pidStart) },
    attempts: e.attempts.map((a) => ({ ...a, started: t(a.started), ended: t(a.ended) })),
    wait: e.wait ? { ...e.wait, since: t(e.wait.since), machines: e.wait.machines.map((m) => ({ ...m, downSince: t(m.downSince) })) } : null,
  }));
}
function raw(now = Date.now(), { journal = true, entries = served(now), machines = {} } = {}) {
  const machine = (id, name, os) => ({ id, name, os, transport: 'local', status: 'online', updatedAt: now - 1000, intervalMs: 3000, health: { cpu: { pct: 10, cores: 8 }, mem: { used: 1, total: 4 } }, jobs: [], ...machines[id] });
  return {
    generatedAt: now,
    config: { version: 2, generation: 1 },
    projects: [],
    machines: [machine('main', 'Main', 'windows'), machine('builder', 'Builder', 'linux'), machine('mini', 'Mini', 'macos')],
    ...(journal ? { journal: { entries, sources: [{ machine: 'main', name: 'job-journal', ok: true, entries: entries.length, live: 3, skipped: { unknownSchema: 0, bad: 0, big: 0, more: 0 } }] } } : {}),
  };
}

async function boot({ hash = '', state = raw(), phone = false, storage = new Map() } = {}) {
  for (const fn of restore.reverse()) fn();
  restore = [];
  mock.timers.reset();
  dom = installDom();
  restore.push(() => dom.restore());
  mock.timers.enable({ apis: ['setTimeout'] });
  const { document, document: { body } } = dom;
  globalThis.matchMedia = (query) => ({ matches: /max-width/.test(query) ? phone : false, addEventListener() {}, query });
  const els = {};
  const make = (tag, id, parent = body) => {
    const el = document.createElement(tag);
    if (id) el.attrs.id = id;
    parent.append(el);
    els[id] = el;
    return el;
  };
  make('main', 'stage');
  const win = make('div', 'win');
  for (const id of ['conn', 'conn-text', 'clock', 'glance', 'list', 'detail', 'fstat', 'live']) make('div', id, id === 'conn-text' ? els.conn : id === 'conn' ? body : id === 'list' || id === 'detail' || id === 'glance' || id === 'fstat' ? win : body);
  make('div', 'banner', win);
  els.list.classList.add('list');
  make('input', 'q', win);
  make('button', 'openBtn', win);
  make('button', 'actBtn', win);
  make('button', 'search', win);
  make('dialog', 'palette');
  make('script', 'boot').own = JSON.stringify(state);
  globalThis.location.hash = hash;
  const saved = { setInterval: globalThis.setInterval, fetch: globalThis.fetch, localStorage: Object.getOwnPropertyDescriptor(globalThis, 'localStorage') };
  const intervals = [];
  globalThis.setInterval = (fn, ms) => intervals.push({ fn, ms });
  globalThis.fetch = async (url) => ({ ok: true, json: async () => (String(url).includes('/api/history') ? { generatedAt: 0, windowS: 300, machines: {} } : state) });
  Object.defineProperty(globalThis, 'localStorage', { value: { getItem: (k) => storage.get(k) ?? null, setItem: (k, v) => storage.set(k, String(v)), removeItem: (k) => storage.delete(k) }, configurable: true, writable: true });
  restore.push(() => {
    Object.assign(globalThis, { setInterval: saved.setInterval, fetch: saved.fetch });
    if (saved.localStorage) Object.defineProperty(globalThis, 'localStorage', saved.localStorage);
    else delete globalThis.localStorage;
  });
  await import(`../public/app.js?jobs${++imports}`);
  const pane = () => els.detail.querySelector('.dv');
  return {
    els,
    win,
    tick: () => intervals.find((i) => i.ms === 1000).fn(),
    poll: () => intervals.find((i) => i.ms === 2000).fn(), // the page asks /api/state again: it gets `state` as it is by then
    hash: () => globalThis.location.hash,
    title: () => els.detail.querySelector('h2')?.textContent,
    pane,
    lists: () => pane().querySelectorAll('.jpanel').find((x) => !x.hidden)?.querySelectorAll('.jgroup .jl') ?? [], // the lists of the tab in view: one per group (one when not grouped)
    chips: (name = 'Machine') => pane().querySelectorAll('.seg').find((s) => s.attrs['aria-label'] === name).querySelectorAll('.jchip'),
    tab: (name) => pane().querySelectorAll('.jtab').find((b) => b.textContent.startsWith(name)),
    tabs: () => pane().querySelectorAll('.jtab').map((b) => b.textContent),
    storage,
    selects: () => pane().querySelectorAll('.jsel'), // branch, class, project, (wave), sort, group
    select: (name) => pane().querySelectorAll('.jsel').find((s) => s.attrs['aria-label'] === name),
    row: (sel) => els.list.querySelectorAll('.row').find((r) => r.parts.row.sel === sel),
    rows: (list) => list.querySelectorAll('.row'),
    sub: (row) => row.querySelector('.s').textContent,
    acc: (row) => row.querySelector('.tx').textContent,
  };
}
const pressed = (chips) => chips.filter((b) => b.attrs['aria-pressed'] === 'true').map((b) => b.textContent);
const label = (b) => b.textContent;

test('the Job split row is in the list with the split in a line; it opens the Jobs pane, which draws the figures of the fixture', async () => {
  const p = await boot();
  const row = p.row('jobs');
  assert.ok(row, 'a Job split row under Overview');
  assert.equal(row.querySelector('.t').textContent, 'Jobs', 'the pane is called Jobs everywhere');
  assert.equal(p.sub(row), 'last 100 finished + 3 live · Mini 46 · Builder 44 · Main 5 (4 fallback, 1 -Local) · 3 ran nowhere · 1 waiting · 4 gates');
  row.click();
  assert.equal(p.title(), 'Jobs');
  assert.equal(p.hash(), '#sel=jobs');
  assert.deepEqual(p.tabs(), ['Queue 3', 'History 100', 'Split', 'Steering'], 'the Queue is the first tab: the live jobs (two run, one waits)');
  p.tab('Split').click();
  assert.equal(p.hash(), '#sel=jobs&t=split');
  // the split: one card per machine, jobs and busy time in text
  const cards = p.pane().querySelectorAll('.jm');
  assert.deepEqual(cards.map((c) => c.querySelector('.nm').textContent), ['Mini', 'Builder', 'Main']);
  assert.equal(cards[0].querySelector('.jn').textContent, '46 jobs · 41m 12s busy');
  assert.match(cards[0].querySelector('.jleg').textContent, /compile \d+m/, 'the legend names the classes in words');
  const dots = cards[0].querySelectorAll('.jleg .jdot');
  assert.equal(dots.length, cards[0].querySelectorAll('.jbar i').length, 'a dot before each class name, in the colour of its layer');
  assert.deepEqual(dots.map((d) => d.dataset.c).sort(), cards[0].querySelectorAll('.jbar i').map((s) => s.dataset.c).sort());
  assert.ok(dots.every((d) => d.attrs['aria-hidden'] === 'true'), 'the dot is decoration: the name and the time beside it say it');
  // what is in no machine's count: said under the cards, in words
  const splitNote = p.pane().querySelector('.jsplit').parent.querySelector('.jnote'); // the note under the cards (the first .jnote of the pane is the skipped-files note)
  assert.match(splitNote.textContent, /^3 jobs ran nowhere \(infra\) · 4 gates\. Busy time is/);
  assert.match(splitNote.textContent, /The figures are the whole window; the filters narrow the queue and the history\.$/);
  assert.equal(p.pane().querySelector('.jbody').attrs.role, 'rowgroup');
  const main = waitsOf((e) => ranOn(e) === 'main');
  assert.equal(main.length, 5, 'the Main card: five jobs ran there');
  assert.equal(cards[2].querySelector('.jfig').textContent, `4 fallback · 1 -Local · 0 failed · 0 infra · waited ${coarse(sum(main) / 1000)} in all · p90 ${coarse(rank(main, 0.9) / 1000)} · ${main.filter((w) => w > 5 * 60_000).length} over 5m`, 'the wait figure: the total, the p90 and the long waits, beside the median (worked out from the files)');
  // the bar repeats the numbers: layers scaled to where each class ends (Builder, the busiest machine, is the full length)
  const ends = (card) => card.querySelectorAll('.jbar i').map((s) => Number(s.style.getPropertyValue('--p')));
  assert.ok(ends(cards[0]).every((v, i, all) => i === 0 || v < all[i - 1]), 'the longest layer is at the bottom');
  assert.ok(Math.abs(ends(cards[0])[0] - 2472 / 4099) < 0.002, 'Mini busy 41m 12s of the 1h 08m of Builder');
  assert.equal(ends(cards[1])[0], 1);
  assert.equal(cards[0].querySelector('.jbar').attrs['aria-hidden'], 'true', 'the legend says it in words: the bar is not read out');
  // by class: "ran there 30 of 39"
  const byClass = Object.fromEntries(p.pane().querySelectorAll('.jbody .jrow').map((r) => [r.querySelector('[role="cell"]').textContent, r.querySelectorAll('[role="cell"]').map((c) => c.textContent)]));
  assert.deepEqual(Object.keys(byClass), ['compile', 'heavy-test', 'portable-test', 'bash-test', 'gate']);
  // the wait columns (median, total, p90, over 5 minutes) are worked out from the files: sum, sort, nearest rank; fewer than 5 waits have no p90
  const waitCells = (list) => [duration(medianOf(list) / 1000), duration(sum(list) / 1000), list.length < 5 ? '—' : duration(rank(list, 0.9) / 1000), String(list.filter((w) => w > 5 * 60_000).length)];
  const compile = waitsOf((e) => e.class === 'compile');
  assert.deepEqual([compile.length, sum(compile)], [39, 803_000], 'the fixture: 39 compile jobs started, 1 failed before it');
  assert.deepEqual(byClass.compile, ['compile', 'Mini', '30 of 39 · 1 never ran', 'Builder 7 · Main 2', '2', '0', ...waitCells(compile)]); // expected.json counts 3 failures here; the page leaves out those fixed since (a later pass of the same command)
  assert.equal(byClass['heavy-test'][2], '28 of 31 · 2 never ran');
  assert.equal(byClass.gate[2], '4 of 4', 'nothing to say when everything ran');
  const gate = waitsOf((e) => e.class === 'gate');
  assert.equal(gate.length, 4, 'four gate jobs (the four groups have no wait of their own)');
  assert.deepEqual(byClass.gate, ['gate', 'Builder', '4 of 4', 'none', '0', '0', ...waitCells(gate)], 'all ten cells; its 1 failure in expected.json is fixed since; four waits: no p90');
  assert.equal(waitCells(gate)[2], '—');
  // the queue (the two running entries, then the waiting one with its reasons) and the history (the 100 finished)
  p.tab('Queue').click();
  const queue = p.lists()[0];
  assert.equal(p.rows(queue).length, 3);
  assert.equal(p.sub(p.rows(queue).at(-1)), 'heavy-test · 2 of 3 · Builder busy flag · Mini slot taken', 'the default sort: the waiting one after the running ones');
  p.tab('History').click();
  assert.equal(p.rows(p.lists()[0]).length, 100);
  assert.equal(p.pane().querySelector('.jtab[aria-selected="true"]').textContent, 'History 100');
});

test('filters: a chip, a select, the outcome and a text each narrow the queue and the history, and each is written into the address', async () => {
  const p = await boot({ hash: '#sel=jobs&t=history' });
  const history = () => p.rows(p.lists()[0]);
  assert.deepEqual(p.chips('Machine').map(label), ['All', 'Builder', 'Main', 'Mini']);
  assert.deepEqual(pressed(p.chips('Machine')), ['All']);
  p.chips('Machine').find((b) => label(b) === 'Mini').click();
  assert.equal(p.hash(), '#sel=jobs&t=history&m=mini');
  assert.deepEqual(pressed(p.chips('Machine')), ['Mini']);
  assert.ok(history().length > 0 && history().every((r) => p.sub(r).startsWith('Mini')), 'only what ran on Mini');
  p.chips('Outcome').find((b) => label(b) === 'failed').click();
  assert.equal(p.hash(), '#sel=jobs&t=history&m=mini&o=failed');
  assert.ok(history().length > 0 && history().every((r) => /^(failed|time limit)/.test(p.acc(r))), 'failed ones (or past their time limit), with the word');
  const [branch, cls, project] = p.selects();
  assert.deepEqual(branch.children.map((o) => o.textContent), ['All branches', 'app/app-wt-a', 'app/app-wt-b']);
  assert.deepEqual(cls.children.map((o) => o.textContent), ['All classes', 'bash-test', 'compile', 'gate', 'heavy-test', 'portable-test']);
  assert.deepEqual(project.children.map((o) => o.textContent), ['All projects', 'app']);
  cls.value = 'compile';
  cls.dispatch('change');
  assert.equal(p.hash(), '#sel=jobs&t=history&m=mini&o=failed&c=compile');
  assert.ok(history().every((r) => p.sub(r).includes('compile')), 'only the class');
  const search = p.pane().querySelector('.jq');
  search.value = 'cargo check';
  search.dispatch('input');
  assert.match(p.hash(), /&q=cargo%20check$/);
  // the whole window again: the figures of the Split tab do not follow the filters
  p.tab('Split').click();
  assert.equal(p.pane().querySelectorAll('.jm').length, 3);
  p.tab('History').click();
  // clear
  p.chips('Machine').find((b) => label(b) === 'All').click();
  p.chips('Outcome').find((b) => label(b) === 'Any outcome').click();
  assert.equal(p.hash(), '#sel=jobs&t=history&c=compile&q=cargo%20check');
});

test('an empty result names the filters and offers to clear them', async () => {
  const p = await boot({ hash: '#sel=jobs&t=history' });
  const search = p.pane().querySelector('.jq');
  search.value = 'zzzz';
  search.dispatch('input');
  const box = p.pane().querySelector('.jpanel[aria-label="History"] .jempty-box');
  assert.equal(box.hidden, false);
  assert.equal(box.querySelector('.jempty').textContent, 'No job matches text “zzzz”.');
  const clear = box.querySelector('.link');
  assert.equal(clear.hidden, false);
  assert.equal(p.rows(p.lists()[0]).length, 0);
  clear.click();
  assert.equal(p.hash(), '#sel=jobs&t=history');
  assert.equal(p.rows(p.lists()[0]).length, 100);
  assert.equal(box.hidden, true);
});

test('the filters come back from the address on load, and a link to the pane from another place sets them: "All jobs on Builder"', async () => {
  const p = await boot({ hash: '#sel=jobs&t=history&m=mini&o=failed' });
  assert.deepEqual(pressed(p.chips('Machine')), ['Mini']);
  assert.deepEqual(pressed(p.chips('Outcome')), ['failed']);
  assert.ok(p.rows(p.lists()[0]).length > 0);
  // the machine pane: one line of the window, and the link
  const q = await boot({ hash: '#sel=machine%3Abuilder' });
  const line = q.els.detail.querySelectorAll('.jsum').map((n) => n.textContent).filter(Boolean);
  assert.equal(line.length, 1, 'a machine that dispatches nothing has the one line');
  assert.equal(line[0], 'Last 100: 44 jobs here, 1h 08m busy; heavy-test 28 · compile 7 · gate 4 · portable-test 4');
  const link = q.els.detail.querySelector('.jline .link');
  assert.equal(link.textContent, 'All jobs on Builder');
  link.click();
  assert.equal(q.hash(), '#sel=jobs&m=builder&t=history', 'a machine\'s jobs are its finished ones: the History, not the Queue');
  assert.equal(q.title(), 'Jobs');
  assert.match(q.pane().querySelector('.jtab[aria-selected="true"]').textContent, /^History \d+$/);
  assert.deepEqual(pressed(q.chips('Machine')), ['Builder']);
  // the Overview: one muted line with the split and a link
  const o = await boot({ hash: '#sel=overview' });
  const overview = o.els.detail.querySelector('.jline');
  assert.equal(overview.hidden, false);
  assert.equal(overview.textContent, 'Jobs: last 100 finished + 3 live · Mini 46 · Builder 44 · Main 5 (4 fallback, 1 -Local) · 3 ran nowhere · 1 waiting · 4 gates. Open Jobs');
  overview.querySelector('.link').click();
  assert.equal(o.title(), 'Jobs');
  assert.equal(o.hash(), '#sel=jobs&t=split', 'the link is to the split of the jobs');
  assert.equal(o.pane().querySelector('.jtab[aria-selected="true"]').textContent, 'Split');
});

test('at 360 px: the same pane, the table\'s cells carry their labels so a row is a two-line card, the chips scroll sideways, the touch targets are 44 px', async () => {
  const p = await boot({ hash: '#sel=jobs&t=split', phone: true });
  assert.equal(p.title(), 'Jobs');
  const head = p.pane().querySelector('.jhead');
  const columns = ['Class', 'Preferred', 'Ran there', 'Elsewhere', 'Fallbacks', 'Failures', 'Median wait', 'Total wait', 'p90 wait', 'Over 5m'];
  assert.deepEqual(head.querySelectorAll('[role="columnheader"]').map((c) => c.textContent), columns);
  const first = p.pane().querySelector('.jbody .jrow');
  assert.deepEqual(first.querySelectorAll('[role="cell"]').map((c) => c.attrs['data-label']), columns);
  const css = readFileSync(new URL('../public/style.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  const narrow = /@container \(max-width: 560px\) \{([\s\S]*?)\n\}/.exec(css)?.[1] ?? '';
  assert.match(narrow, /\.jt \.jhead \{ display: none; \}/, 'no header row: each cell has its label');
  assert.match(narrow, /\.jt \.jrow:not\(\.jhead\) \{ display: flex; flex-wrap: wrap;/, 'a row is a card');
  assert.match(narrow, /\.jt \.jrow:not\(\.jhead\)::after \{ content: ""; order: 2; flex-basis: 100%;/, 'two lines: the class and "ran there" first, the rest under it');
  assert.match(narrow, /attr\(data-label\)/, 'the labels come from the cells');
  assert.match(narrow, /\.jsplit \{ grid-template-columns: minmax\(0, 1fr\); \}/);
  assert.match(css, /@media \(max-width: 900px\) \{\s*\.jobs \.seg \{ flex-wrap: nowrap; overflow-x: auto;/, 'one row of chips that scrolls sideways');
  assert.match(css, /@media \(pointer: coarse\) \{\s*\.jchip, \.jsel, \.jq \{ min-height: 44px; \}/, 'a finger gets 44 px');
});

test('no job journal: no Job split row; the pane (reached by its address) says how to add the collector and shows no filters', async () => {
  const p = await boot({ hash: '#sel=jobs', state: raw(Date.now(), { journal: false }) });
  assert.equal(p.row('jobs'), undefined);
  assert.equal(p.title(), 'Jobs');
  const howto = p.pane().querySelector('.dsec');
  assert.equal(howto.hidden, false);
  assert.match(howto.textContent, /No job journal connected/);
  assert.match(howto.querySelector('pre').textContent, /"id": "job-journal"/);
  assert.equal(p.pane().querySelector('.jf').hidden, true);
  assert.equal(p.pane().querySelector('.jtabs').hidden, true, 'no tabs without a journal');
  assert.equal(p.pane().querySelector('.jsplit').parent.parent.hidden, true);
});

test('an empty journal: "No jobs recorded yet." and nothing to clear', async () => {
  const p = await boot({ hash: '#sel=jobs', state: raw(Date.now(), { entries: [] }) });
  assert.equal(p.row('jobs').querySelector('.s').textContent, 'No jobs recorded yet.');
  assert.equal(p.pane().querySelector('.jempty').textContent, 'No jobs recorded yet.');
  assert.equal(p.pane().querySelector('.jempty-box .link').hidden, true);
});

test('a source that left files out says so in a note: skipped files, and a read that stopped at its budget', async () => {
  const state = raw();
  state.journal.sources[0].skipped = { unknownSchema: 1, bad: 2, big: 0, more: 1 };
  const p = await boot({ hash: '#sel=jobs', state });
  const note = p.pane().querySelector('.jsrc');
  assert.equal(note.hidden, false);
  assert.equal(note.textContent, 'job-journal: files skipped (2 unreadable, 1 of an unknown schema). job-journal: the read hit its time budget, so older jobs may be missing from this view.');
});

test('the collector\'s notes on its machine (an origin no machine maps, a pidStart that is no time) show in the machine pane like any note and in the Jobs pane\'s note', async () => {
  const origin = { id: 'job-journal-origin', label: 'Job journal', value: "2 live entries name origin 'desk', not this machine: map it with `machines`", tone: 'orange' };
  const start = { id: 'job-journal-start', label: 'Job journal', value: '1 live entry has a pidStart that is not epoch milliseconds of the last year: liveness is not checked', tone: 'orange' };
  const state = raw(Date.now(), { machines: { main: { notes: [origin, start] } } });
  const p = await boot({ hash: '#sel=jobs', state });
  const note = p.pane().querySelector('.jsrc');
  assert.equal(note.hidden, false);
  assert.equal(note.textContent, `Main: ${origin.value}. Main: ${start.value}.`);
  const q = await boot({ hash: '#sel=machine%3Amain', state });
  const shown = q.els.detail.querySelectorAll('.note').map((n) => n.querySelector('.note-row .k').textContent); // the machine pane's own note layout: the text is the first cell
  assert.deepEqual(shown, [origin.value, start.value]);
  assert.equal(q.els.detail.querySelector('.note .note-row').dataset.tone, 'orange');
});

test('a journal job\'s pane: where and why, who dispatched it, the timeline of its wait and attempts, the live numbers of its process; the process row opens it', async () => {
  const now = Date.now();
  const entries = served(now);
  const live = entries.find((e) => e.id === '20261213082903808-4103-637'); // running on builder after an infra drop on mini
  live.links = [{ machine: 'builder', jobId: 'p1' }];
  const state = raw(now, { entries, machines: { builder: { jobs: [{ id: 'p1', kind: 'build', label: 'cargo check', state: 'running', elapsedSec: 40, cpu: 240, rssBytes: 2 ** 30, children: 3, journalId: live.key, progress: { done: 5, total: 10, label: '5 of 10' }, log: ['compiling a', 'compiling b'] }] } } });
  const p = await boot({ hash: `#sel=run%3A${encodeURIComponent(live.key)}`, state });
  assert.equal(p.title(), 'cargo check core');
  const kv = p.pane().querySelector('.why');
  const cells = kv.querySelectorAll('dd').map((d) => d.textContent);
  assert.equal(cells[0], 'Builder (preferred: Mini)');
  assert.equal(cells[1], 'fastest free (mini busy flag) · passed over: Mini busy flag');
  assert.match(cells[2], /^Main · pid 4103 · dispatcher running$/);
  assert.equal(kv.querySelectorAll('dt')[3].hidden, true, 'no parent: no row');
  const steps = p.pane().querySelectorAll('.steps .ev').map((s) => s.querySelector('span').textContent);
  assert.equal(steps[0], 'Requested');
  assert.ok(steps.includes('Attempt 1 on Mini · dropped after 8s · infra: push failed'), steps.join('\n'));
  assert.match(steps.at(-1), /^Attempt 2 on Builder · running/);
  const tiles = p.pane().querySelectorAll('.tile');
  assert.equal(tiles.length, 4);
  assert.equal(tiles[1].querySelector('.ts').textContent, 'on Builder', 'the numbers of the linked process (CPU in cores)');
  assert.match(p.pane().querySelector('.log').textContent, /compiling b/);
  // the process row is linked: it is not in the Running list, the entry is
  assert.equal(p.row('job:builder/p1'), undefined);
  assert.ok(p.row(`run:${live.key}`));
  // and its own pane points at the scheduler's job
  const q = await boot({ hash: '#sel=job%3Abuilder%2Fp1', state });
  assert.equal(q.els.detail.querySelector('.placed').hidden, false);
  assert.match(q.els.detail.querySelector('.placed').textContent, /^The scheduler placed this job: cargo check -p core · where and why$/);
  q.els.detail.querySelector('.placed .link').click();
  assert.equal(q.title(), 'cargo check core');
  // a row the server only annotated with the worktree of the job was not placed by the scheduler: the pane says where it runs
  const byTree = raw(now, { entries, machines: { builder: { jobs: [{ id: 'p1', kind: 'build', label: 'cargo check', state: 'running', elapsedSec: 40, inWorktreeOf: live.key }] } } });
  const w = await boot({ hash: '#sel=job%3Abuilder%2Fp1', state: byTree });
  assert.match(w.els.detail.querySelector('.placed').textContent, /^Runs in the worktree of: cargo check -p core · where and why$/);
  w.els.detail.querySelector('.placed .link').click();
  assert.equal(w.title(), 'cargo check core', 'the link opens the job');
  // the job lists the annotated row apart from its own process: no live numbers are borrowed from it, and the row is a row of the list
  // the list is built from the rows' own `inWorktreeOf` (the entry's `related` is empty here, as it is while the row's machine does not answer)
  const related = entries.map((e) => (e === live ? { ...e, links: [], related: [] } : e));
  const r = await boot({ hash: `#sel=run%3A${encodeURIComponent(live.key)}`, state: raw(now, { entries: related, machines: { builder: { jobs: [{ id: 'p1', kind: 'build', label: 'cargo check', state: 'running', elapsedSec: 40, cpu: 240, inWorktreeOf: live.key }] } } }) });
  const relatedBlock = (page) => page.pane().querySelectorAll('.dsec').find((b) => b.querySelector('h3')?.textContent === 'Related processes');
  const block = relatedBlock(r);
  assert.equal(block.hidden, false);
  assert.match(block.textContent, /cargo check/);
  // the entry's own list does not make a row related: only the row's annotation does
  const unlisted = await boot({ hash: `#sel=run%3A${encodeURIComponent(live.key)}`, state: raw(now, { entries: entries.map((e) => (e === live ? { ...e, links: [], related: [{ machine: 'builder', jobId: 'p1' }] } : e)), machines: { builder: { jobs: [{ id: 'p1', kind: 'build', label: 'cargo check', state: 'running', elapsedSec: 40 }] } } }) });
  assert.equal(relatedBlock(unlisted).hidden, true);
  assert.ok(r.row('job:builder/p1'), 'the annotated row is in the list, beside the entry');
  assert.ok(r.row(`run:${live.key}`));
  assert.equal(r.pane().querySelector('.tiles').hidden, true, 'no numbers of the job from the annotated row');
});

test('the Overview\'s "N jobs were running on X" counts the jobs of a machine that does not answer once: not the merged rows, not the annotated ones of a counted job', async () => {
  const now = Date.now();
  const entries = served(now);
  const live = entries.find((e) => e.id === '20261213082903808-4103-637'); // running on builder
  const row = (id, extra = {}) => ({ id, kind: 'build', label: id, state: 'running', elapsedSec: 40, ...extra });
  const jobs = [row('plain'), row('merged', { journalId: K('20261213082903808-4103-637') }), row('tree', { inWorktreeOf: live.key })];
  const o = await boot({ hash: '#sel=overview', state: raw(now, { entries, machines: { mini: { status: 'offline', updatedAt: now - 300_000, jobs } } }) });
  assert.match(o.els.detail.querySelector('.quiet .say').textContent, /^Nothing is running on the machines that answer\. 1 job was running on Mini when it last reported\.$/);
});

test('a gate lists its jobs; a job of it links back to the gate', async () => {
  const now = Date.now();
  const entries = served(now);
  const gate = entries.find((e) => e.kind === 'group');
  const child = entries.find((e) => e.kind !== 'group' && e.state === 'done');
  for (const e of entries) e.parent = null;
  child.parent = gate.id;
  const p = await boot({ hash: `#sel=run%3A${encodeURIComponent(gate.key)}`, state: raw(now, { entries }) });
  assert.equal(p.title(), 'gate', 'a gate is "gate": its branch and flags are in the lines under it');
  const kids = p.pane().querySelectorAll('.jl .row');
  assert.equal(kids.length, 1);
  assert.equal(kids[0].querySelector('.t').textContent, jobTitle(child));
  const q = await boot({ hash: `#sel=run%3A${encodeURIComponent(child.key)}`, state: raw(now, { entries }) });
  const parent = q.els.detail.querySelector('.why .link');
  assert.equal(parent.textContent, 'gate');
  assert.equal(parent.hidden, false);
  parent.click();
  assert.equal(q.title(), 'gate');
});

test('"dispatcher gone" is a banner in words and an amber row; a dispatcher that cannot be told is "not known", never "gone"', async () => {
  const now = Date.now();
  const entries = served(now);
  const gone = entries.find((e) => e.state === 'running');
  const unknown = entries.filter((e) => e.state === 'running')[1];
  gone.dispatcherGone = true;
  gone.ownerAlive = false;
  gone.originAlive = false;
  delete unknown.ownerAlive;
  delete unknown.originAlive;
  const p = await boot({ hash: `#sel=run%3A${encodeURIComponent(gone.key)}`, state: raw(now, { entries }) });
  const banner = p.els.detail.querySelector('.banner');
  assert.equal(banner.hidden, false);
  assert.match(banner.textContent, /^Dispatcher gone · the process on Main that started this job \(pid \d+\) is not running\./);
  assert.match(p.els.detail.querySelectorAll('.why dd')[2].textContent, /dispatcher gone$/);
  const row = p.row(`run:${gone.key}`);
  assert.match(p.acc(row), /^written \d+m ago$/, 'its own small section: when it was last written');
  assert.equal(row.dataset.key.startsWith('gone:'), true, 'never in Running or Waiting');
  assert.equal(p.els.list.querySelectorAll('.row').some((r) => /^(?:running|waiting|uncounted):/.test(r.dataset.key) && r.parts.row.sel === `run:${gone.key}`), false);
  assert.equal(p.els.list.querySelectorAll('.row').some((r) => r.dataset.key.startsWith('attention:')), false, 'it is no list section: the alert is behind the bell');
  const q = await boot({ hash: `#sel=run%3A${encodeURIComponent(unknown.key)}`, state: raw(now, { entries }) });
  assert.equal(q.els.detail.querySelector('.banner').hidden, true, 'no banner for an unknown dispatcher');
  assert.match(q.els.detail.querySelectorAll('.why dd')[2].textContent, /dispatcher not known$/);
  assert.notEqual(q.acc(q.row(`run:${unknown.key}`)), 'dispatcher gone');
});

test('the "Dispatcher gone (will be closed)" section: collapsed with its count, a Show button opens it, Hide closes it, and a link to one of its rows shows it', async () => {
  const now = Date.now();
  const entries = served(now);
  const goneIds = entries.filter((e) => e.state === 'running' || e.state === 'waiting').slice(0, 2).map((e) => e.id);
  for (const e of entries) if (goneIds.includes(e.id)) Object.assign(e, { dispatcherGone: true, ownerAlive: false, originAlive: false });
  const state = raw(now, { entries });
  const p = await boot({ state });
  const head = () => p.els.list.querySelector('#sec-gone');
  const group = () => head().parent;
  const rows = () => p.els.list.querySelectorAll('.row').filter((r) => r.dataset.key.startsWith('gone:'));
  assert.match(head().textContent, /^Dispatcher gone \(will be closed\)2/);
  assert.equal('collapsed' in group().dataset, true);
  assert.equal(group().parts.list.hidden, true, 'the rows are not shown');
  const toggle = head().querySelector('.sec-toggle');
  assert.equal(toggle.textContent, 'Show');
  assert.equal(toggle.attrs['aria-expanded'], 'false');
  toggle.click();
  assert.equal('collapsed' in group().dataset, false);
  assert.equal(group().parts.list.hidden, false);
  assert.equal(rows().length, 2);
  assert.equal(head().querySelector('.sec-toggle').textContent, 'Hide');
  head().querySelector('.sec-toggle').click();
  assert.equal(group().parts.list.hidden, true);
  // an address that names one of them (a link from the alert) opens the section
  const q = await boot({ hash: `#sel=run%3A${encodeURIComponent(K(goneIds[0]))}`, state });
  const qGroup = () => q.els.list.querySelector('#sec-gone').parent;
  assert.equal('collapsed' in qGroup().dataset, false);
  // Hide closes it though one of its rows is the selection, and it stays closed on the next draw
  q.els.list.querySelector('#sec-gone').querySelector('.sec-toggle').click();
  assert.equal('collapsed' in qGroup().dataset, true, 'Hide works with a gone row selected');
  assert.equal(qGroup().parts.list.hidden, true);
  assert.equal(q.els.list.querySelector('#sec-gone').querySelector('.sec-toggle').textContent, 'Show');
  q.tick();
  assert.equal('collapsed' in qGroup().dataset, true, 'and stays closed');
  q.els.list.querySelector('#sec-gone').querySelector('.sec-toggle').click();
  assert.equal('collapsed' in qGroup().dataset, false, 'Show opens it again');
  // no gone entry: no section
  const none = await boot({ state: raw(now) });
  assert.equal(none.els.list.querySelector('#sec-gone'), null);
});

test('the steering block\'s "Gates running" lists a running gate, and leaves out one whose dispatcher is gone', async () => {
  const now = Date.now();
  const template = served(now).find((e) => e.state === 'running');
  const gate = (id, over = {}) => ({ ...template, id, key: K(id), kind: 'group', class: 'gate', label: `gate on ${id}`, command: `checks ${id}`, attempts: [], ranOn: null, ...over });
  const text = async (entries) => (await boot({ hash: '#sel=jobs&t=steering', state: raw(now, { entries: [...served(now), ...entries] }) })).pane().querySelector('.jsteer').textContent;
  assert.match(await text([gate('alive')]), /gate on alive/);
  const gone = await text([gate('lost', { dispatcherGone: true, ownerAlive: false, originAlive: false })]);
  assert.doesNotMatch(gone, /gate on lost/);
});

test('the Jobs pane is built once: a tick keeps its elements and rewrites nothing that did not change', async () => {
  const p = await boot({ hash: '#sel=jobs&t=history&g=machine' });
  const pane = p.pane();
  const rows = p.rows(p.lists()[0]);
  const lists = p.lists();
  const chip = p.chips('Machine')[1];
  const select = p.selects()[0];
  p.tick();
  assert.equal(p.pane(), pane);
  assert.deepEqual(p.rows(p.lists()[0]).map((r) => r.dataset.key), rows.map((r) => r.dataset.key));
  assert.deepEqual(p.lists(), lists, 'the group lists are the same elements');
  assert.equal(p.chips('Machine')[1], chip);
  assert.equal(p.selects()[0], select);
  assert.equal(p.rows(p.lists()[0])[0], rows[0]);
});

test('a machine that does not answer: its journal job is grey "<machine> not answering" in the pane too', async () => {
  const now = Date.now();
  const entries = served(now);
  const running = entries.find((e) => e.state === 'running' && e.ranOn === 'builder') || entries.find((e) => e.state === 'running');
  const state = raw(now, { entries, machines: { [running.ranOn]: { status: 'offline' } } });
  const p = await boot({ hash: `#sel=run%3A${encodeURIComponent(running.key)}`, state });
  const banner = p.els.detail.querySelector('.banner');
  assert.equal(banner.hidden, false);
  assert.match(banner.textContent, /is not answering · showing the last known state/);
  const row = p.row(`run:${running.key}`);
  assert.match(p.acc(row), /not answering$/);
});

// --- the Jobs pane's tabs, sort, group, Save view and Wave filter (UX brief 3)

const MIN = 60_000;
const idOf = (row) => /run:main\/job-journal\/(.+)$/.exec(row.parts.row.sel)[1];

test('27: s=wait puts the waiting entry with the oldest times.requested first; the default sort puts running, waiting, then finished', async () => {
  const now = Date.now();
  const template = served(now).find((e) => e.state === 'waiting');
  const waiter = (id, minutes) => ({ ...template, id, key: K(id), times: { ...template.times, requested: now - minutes * MIN }, wait: { ...template.wait, since: now - minutes * MIN } });
  const state = raw(now, { entries: [...served(now), waiter('w-5', 5), waiter('w-50', 50), waiter('w-20', 20), waiter('w-35', 35)] }); // not in the order of their age
  const waiters = (p) => p.rows(p.lists()[0]).map(idOf).filter((id) => id.startsWith('w-'));
  assert.deepEqual(waiters(await boot({ hash: '#sel=jobs&s=wait', state })), ['w-50', 'w-35', 'w-20', 'w-5'], 'the longest wait first');
  assert.deepEqual(waiters(await boot({ hash: '#sel=jobs&s=newest', state })), ['w-5', 'w-20', 'w-35', 'w-50'], 'the newest request first');
  // the default: the running ones (longest elapsed first), then the waiting ones (longest wait first)
  const d = await boot({ hash: '#sel=jobs', state });
  const rows = d.rows(d.lists()[0]);
  const states = rows.map((r) => (d.acc(r).startsWith('waiting') ? 'waiting' : 'running'));
  assert.deepEqual(states, [...states].sort((a, b) => (a === b ? 0 : a === 'running' ? -1 : 1)), 'running before waiting');
  assert.deepEqual(waiters(d), ['w-50', 'w-35', 'w-20', 'w-5']);
  // the sort select writes `s` into the address; Default writes it too (so a saved view can be left)
  d.select('Sort').value = 'duration';
  d.select('Sort').dispatch('change');
  assert.equal(d.hash(), '#sel=jobs&s=duration');
  d.select('Sort').value = 'default';
  d.select('Sort').dispatch('change');
  assert.equal(d.hash(), '#sel=jobs&s=default');
});

test('tabs: Queue is the first and holds the live jobs, History the finished ones; the tab is in the address and the toolbar is the two lists\'', async () => {
  const p = await boot({ hash: '#sel=jobs' });
  assert.deepEqual(p.tabs(), ['Queue 3', 'History 100', 'Split', 'Steering']);
  const shown = () => p.pane().querySelectorAll('.jpanel').filter((x) => !x.hidden).map((x) => x.attrs['aria-label']);
  assert.deepEqual(shown(), ['Queue']);
  assert.equal(p.pane().querySelector('.jf').hidden, false);
  assert.equal(p.chips('Outcome')[0].parent.hidden, true, 'the outcome chips are the History\'s');
  p.tab('History').click();
  assert.equal(p.hash(), '#sel=jobs&t=history');
  assert.deepEqual(shown(), ['History']);
  assert.equal(p.chips('Outcome')[0].parent.hidden, false);
  assert.equal(p.pane().querySelector('.jtab[aria-selected="true"]').textContent, 'History 100');
  p.tab('Steering').click();
  assert.deepEqual(shown(), ['Steering']);
  assert.equal(p.pane().querySelector('.jf').hidden, true, 'no toolbar where the figures are the whole window');
  assert.equal(p.pane().querySelector('.jsteer').hidden, false);
  p.tab('Split').click();
  assert.deepEqual(shown(), ['Split']);
  assert.equal(p.hash(), '#sel=jobs&t=split');
  // a link with a tab opens it; one with a tab that is none opens the Queue
  assert.deepEqual((await boot({ hash: '#sel=jobs&t=steering' })).pane().querySelector('.jtab[aria-selected="true"]').textContent, 'Steering');
  assert.equal((await boot({ hash: '#sel=jobs&t=nope' })).pane().querySelector('.jtab[aria-selected="true"]').textContent, 'Queue 3');
  // the outcome chips are the History's: an outcome in the address does not empty the Queue
  const q = await boot({ hash: '#sel=jobs&o=failed' });
  assert.equal(q.rows(q.lists()[0]).length, 3);
});

test('state filter and groups: the state chips name Running, Waiting, Failed and Done; a group header says how many jobs and the wait p90', async () => {
  // the fixture's 11 failures are all fixed since (a later pass of the same command): one more failure that nothing fixed
  const now = Date.now();
  const template = served(now).find((e) => e.state === 'done' && e.kind !== 'group');
  const failure = { ...template, id: 'unfixed', key: K('unfixed'), label: 'cargo test unfixed', command: 'cargo test unfixed', state: 'failed', outcome: 'failed', exit: 1, updated: now - 5000, times: { ...template.times, ended: now - 5000 } }; // the newest finished: the window (100) drops the oldest
  const p = await boot({ hash: '#sel=jobs&t=history', state: raw(now, { entries: [...served(now), failure] }) });
  assert.deepEqual(p.chips('State').map(label), ['All', 'Failed', 'Done'], 'the History shows the states a finished job can have');
  p.chips('State').find((b) => label(b) === 'Failed').click();
  assert.equal(p.hash(), '#sel=jobs&t=history&st=failed');
  assert.deepEqual(p.rows(p.lists()[0]).map(idOf), ['unfixed'], 'not the 11 failures that a later run fixed');
  assert.match(p.acc(p.rows(p.lists()[0])[0]), /^failed/);
  p.chips('State').find((b) => label(b) === 'Done').click();
  assert.equal(p.rows(p.lists()[0]).length, 99, 'the window holds 100 finished: the fixed failures are done, the unfixed one is not');
  p.chips('State').find((b) => label(b) === 'All').click();
  p.select('Group').value = 'machine';
  p.select('Group').dispatch('change');
  assert.equal(p.hash(), '#sel=jobs&t=history&g=machine');
  const names = p.pane().querySelectorAll('.jgn').map((n) => n.textContent);
  assert.deepEqual(names, ['Builder', 'Main', 'Mini', 'ran nowhere'], 'the groups are in the order of their names, the jobs that ran nowhere last (a finished job is not "yet" anywhere)');
  const figures = p.pane().querySelectorAll('.jgf').map((n) => n.textContent);
  assert.match(figures[0], /^(\d+) jobs · 4 gates · wait p90 \S+$/, 'Builder: its jobs and gates, and the p90 of their waits');
  assert.equal(p.lists().length, 4, 'one list per group');
  assert.equal(p.lists().reduce((n, l) => n + p.rows(l).length, 0), 100, 'every finished job is in one group');
  assert.ok(p.rows(p.lists()[2]).every((r) => p.sub(r).startsWith('Mini')));
  // no group: no header
  p.select('Group').value = 'none';
  p.select('Group').dispatch('change');
  assert.equal(p.pane().querySelectorAll('.jgh').filter((x) => !x.hidden).length, 0);
  assert.equal(p.lists().length, 1);
  // state groups in the Queue: Running before Waiting
  const q = await boot({ hash: '#sel=jobs&g=state' });
  assert.deepEqual(q.pane().querySelectorAll('.jgn').map((n) => n.textContent), ['Running', 'Waiting']);
  assert.equal(q.pane().querySelectorAll('.jgf')[0].textContent, '2 jobs');
  assert.deepEqual(q.chips('State').map(label), ['All', 'Running', 'Waiting'], 'the Queue shows the states a live job can have');
  // a live job that waits has no machine yet: it is placed later
  const byMachine = await boot({ hash: '#sel=jobs&g=machine' });
  assert.ok(byMachine.pane().querySelectorAll('.jgn').map((n) => n.textContent).includes('no machine yet'));
});

test('"dispatcher gone": its own greyed section in the Queue; no filter, group or count takes it for a running or waiting job', async () => {
  const now = Date.now();
  const entries = served(now);
  const live = entries.filter((e) => e.state === 'running' || e.state === 'waiting');
  const gone = [live.find((e) => e.state === 'running'), live.find((e) => e.state === 'waiting')];
  for (const e of gone) Object.assign(e, { dispatcherGone: true, ownerAlive: false, originAlive: false });
  const state = raw(now, { entries });
  const p = await boot({ hash: '#sel=jobs', state });
  assert.deepEqual(p.tabs()[0], 'Queue 1', 'one live job is left');
  // the pill and the line under the title count the same: a job whose dispatcher is gone is not live
  assert.equal(p.pane().querySelector('.d-head .pill').textContent, '100 finished + 1 live · 2 dispatcher gone');
  assert.match(p.pane().querySelector('.crumbs').textContent, /^last 100 finished \+ 1 live · .* · 2 dispatcher gone$/);
  assert.equal(p.rows(p.lists()[0]).length, 1);
  const section = p.pane().querySelector('.dsec[data-gone]');
  assert.equal(section.hidden, false);
  assert.match(section.querySelector('h3').textContent, /^Dispatcher gone/);
  assert.deepEqual(section.querySelectorAll('.row').map((r) => r.parent.dataset.key.split(':')[0]), ['gone', 'gone']);
  assert.equal(p.pane().querySelector('.jtab[aria-selected="true"]').textContent, 'Queue 1');
  // State: Running holds the one that runs, Waiting none; All keeps the section
  p.chips('State').find((b) => label(b) === 'Running').click();
  assert.equal(p.rows(p.lists()[0]).length, 1);
  assert.equal(p.pane().querySelector('.dsec[data-gone]').hidden, true, 'a state filter is no state of theirs');
  p.chips('State').find((b) => label(b) === 'Waiting').click();
  assert.equal(p.rows(p.lists()[0]).length, 0, 'the waiting one is gone: nothing waits');
  assert.equal(p.pane().querySelector('.jempty-box').hidden, false);
  // groups never hold them
  const g = await boot({ hash: '#sel=jobs&g=state', state });
  assert.deepEqual(g.pane().querySelectorAll('.jgn').map((n) => n.textContent), ['Running']);
  assert.equal(g.pane().querySelector('.jgf').textContent, '1 job');
  // the wait line of the Queue does not count the waiter that nobody will place
  assert.equal(g.pane().querySelector('.jqfig').hidden, true);
});

test('28: Save view keeps the tab, filters, sort and group in this browser (mm.jobs.view); an empty address opens it; Reset clears it', async () => {
  const storage = new Map();
  const a = await boot({ hash: '#sel=jobs&t=history&st=failed&m=mini&s=duration&g=class', storage });
  assert.equal(storage.has('mm.jobs.view'), false, 'nothing is saved until asked');
  assert.equal(a.pane().querySelector('.jsave').textContent, 'Save view');
  a.pane().querySelector('.jsave').click();
  assert.deepEqual(JSON.parse(storage.get('mm.jobs.view')), { t: 'history', st: 'failed', m: 'mini', s: 'duration', g: 'class' });
  assert.equal(a.pane().querySelector('.jsave').textContent, 'View saved');
  // the list row opens the pane with no setting in the address: the saved view applies, and is written to the address
  const b = await boot({ hash: '', storage });
  b.row('jobs').click();
  assert.deepEqual(readSettings(b.hash()), { sel: 'jobs', t: 'history', st: 'failed', m: 'mini', s: 'duration', g: 'class' });
  assert.equal(b.pane().querySelector('.jtab[aria-selected="true"]').textContent.startsWith('History'), true);
  assert.deepEqual(pressed(b.chips('State')), ['Failed']);
  assert.deepEqual(pressed(b.chips('Machine')), ['Mini']);
  assert.equal(b.select('Sort').value, 'duration');
  assert.equal(b.select('Group').value, 'class');
  // a reload on #sel=jobs (no Jobs setting) too; a link that names a setting wins over it
  const c = await boot({ hash: '#sel=jobs', storage });
  assert.equal(c.select('Sort').value, 'duration');
  const d = await boot({ hash: '#sel=jobs&m=builder', storage });
  assert.equal(d.select('Sort').value, 'default');
  assert.deepEqual(pressed(d.chips('State')), ['All']);
  // Reset: the saved view is gone, the pane is at its defaults (a fresh instance: the ones above were replaced by the later boots)
  const r = await boot({ hash: '#sel=jobs', storage });
  assert.equal(r.select('Sort').value, 'duration', 'it opens with the saved view');
  r.pane().querySelector('.jreset').click();
  assert.equal(storage.has('mm.jobs.view'), false);
  assert.equal(r.hash(), '#sel=jobs');
  assert.equal(r.select('Sort').value, 'default');
  assert.deepEqual(pressed(r.chips('State')), ['All']);
  assert.equal(r.pane().querySelector('.jtab[aria-selected="true"]').textContent, 'Queue 3');
  assert.equal(r.pane().querySelector('.jsave').attrs.disabled, '', 'nothing is set: nothing to save');
  const e = await boot({ hash: '#sel=jobs', storage });
  assert.equal(e.select('Sort').value, 'default', 'after the reload: nothing saved');
  // a saved value that is no setting (a hand-edited store) is dropped
  storage.set('mm.jobs.view', JSON.stringify({ t: 'nope', st: 'running', s: 'x', g: 5 }));
  const f = await boot({ hash: '#sel=jobs', storage });
  assert.deepEqual(pressed(f.chips('State')), ['Running']);
  assert.equal(f.select('Sort').value, 'default');
  storage.set('mm.jobs.view', '{not json');
  assert.equal((await boot({ hash: '#sel=jobs', storage })).pane().querySelector('.jtab[aria-selected="true"]').textContent, 'Queue 3');
});

test('29: the Wave filter is hidden when no entry has a wave; with waves it lists them and narrows the jobs', async () => {
  const none = await boot({ hash: '#sel=jobs&t=history' });
  assert.equal(none.select('Wave').parent.hidden, true);
  const now = Date.now();
  const waves = ['alpha', 'alpha', 'beta'];
  let n = 0;
  const entries = served(now, (e) => (e.state === 'done' && n < waves.length ? { ...e, wave: waves[n++] } : e));
  const p = await boot({ hash: '#sel=jobs&t=history', state: raw(now, { entries }) });
  assert.equal(p.select('Wave').parent.hidden, false);
  assert.deepEqual(p.select('Wave').children.map((o) => o.textContent), ['All waves', 'alpha', 'beta']);
  p.select('Wave').value = 'alpha';
  p.select('Wave').dispatch('change');
  assert.equal(p.hash(), '#sel=jobs&t=history&w=alpha');
  assert.equal(p.rows(p.lists()[0]).length, 2);
  // a wave in the address that no entry has still shows (so it can be cleared), and the page says what it filtered
  const q = await boot({ hash: '#sel=jobs&t=history&w=gone-wave', state: raw(now, { entries }) });
  assert.equal(q.select('Wave').parent.hidden, false);
  assert.equal(q.pane().querySelector('.jpanel[aria-label="History"] .jempty').textContent, 'No job matches wave gone-wave.');
});

// the settings of an address, in a map (their order is the order they were written in)
function readSettings(hash) {
  return Object.fromEntries(hash.replace(/^#/, '').split('&').map((p) => p.split('=')));
}

test('a branch pane says "Gates today: N" (more than 3 is a repeat); other days and other branches are not in it', async () => {
  const now = Date.now();
  const template = served(now).find((e) => e.kind === 'group');
  const gate = (id, worktree, requested) => ({ ...template, id, key: K(id), projectId: 'app', worktree, times: { ...template.times, requested }, updated: requested });
  const leaf = (id, worktree) => ({ ...served(now).find((e) => e.state === 'done' && e.kind !== 'group'), id, key: K(id), projectId: 'app', worktree });
  const today = Math.max(new Date(now).setHours(0, 0, 0, 0), now - 60_000); // a minute ago, but never before this midnight: the first minute of the day is still today
  const entries = [...served(now), leaf('l1', 'docs'), leaf('l2', 'core'), ...['g1', 'g2', 'g3'].map((id) => gate(id, 'docs', today)), gate('old', 'docs', now - 3 * 86_400_000), gate('other', 'core', today)];
  const state = raw(now, { entries });
  state.projects = [{ id: 'app', name: 'App', patterns: [], worktrees: [] }];
  const pane = async (sel, entriesOf = entries) => (await boot({ hash: `#sel=${encodeURIComponent(sel)}`, state: { ...state, journal: { ...state.journal, entries: entriesOf } } })).els.detail.querySelector('.jgates');
  const docs = await pane('project:app/docs');
  assert.equal(docs.hidden, false);
  assert.equal(docs.textContent, 'Gates today: 3');
  assert.equal((await pane('project:app/docs', [...entries, gate('g4', 'docs', now - 1000)])).textContent, 'Gates today: 4 (more than 3: a repeat)');
  assert.equal((await pane('project:app/core')).textContent, 'Gates today: 1');
});
// --- the audit of UX brief 3: keyboard tabs, link targets, state per tab, branch length, ...

const shapeOf = (el) => JSON.stringify([el.attrs, el.hidden, el.children.length ? el.children.map(shapeOf) : el.textContent]); // what is on screen of a subtree

test('H1: the tabs answer ← → (wrapping), Home and End, move the focus with the choice, and name their panels', async () => {
  const p = await boot({ hash: '#sel=jobs' });
  const key = (tab, k, extra = {}) => p.tab(tab).dispatch('keydown', { key: k, ...extra });
  const focused = () => dom.document.activeElement;
  assert.deepEqual(p.pane().querySelectorAll('.jtab').map((b) => b.attrs.tabindex), ['0', '-1', '-1', '-1'], 'one tab stop: the selected tab');
  const e = key('Queue', 'ArrowRight');
  assert.equal(e.defaultPrevented, true);
  assert.equal(p.hash(), '#sel=jobs&t=history');
  assert.equal(focused(), p.tab('History'), 'the focus is on the tab that was chosen');
  assert.equal(p.tab('History').attrs.tabindex, '0');
  assert.equal(p.tab('Queue').attrs.tabindex, '-1');
  key('History', 'ArrowRight');
  assert.equal(p.hash(), '#sel=jobs&t=split');
  key('Split', 'End');
  assert.equal(p.hash(), '#sel=jobs&t=steering');
  assert.equal(focused(), p.tab('Steering'));
  key('Steering', 'ArrowRight');
  assert.equal(p.hash(), '#sel=jobs&t=queue', 'after the last, the first');
  assert.equal(focused(), p.tab('Queue'));
  key('Queue', 'ArrowLeft');
  assert.equal(p.hash(), '#sel=jobs&t=steering', 'before the first, the last');
  assert.equal(focused(), p.tab('Steering'));
  key('Steering', 'Home');
  assert.equal(p.hash(), '#sel=jobs&t=queue');
  // a key that is no tab key, or a chord, leaves the tab as it is
  const before = p.hash();
  assert.equal(key('Queue', 'a').defaultPrevented, false);
  assert.equal(key('Queue', 'ArrowRight', { ctrlKey: true }).defaultPrevented, false);
  assert.equal(key('Queue', 'ArrowRight', { altKey: true }).defaultPrevented, false);
  assert.equal(p.hash(), before);
  // the tab names its panel, and the panel its tab
  for (const tab of p.pane().querySelectorAll('.jtab')) {
    const panel = p.pane().querySelectorAll('.jpanel').find((x) => x.attrs.id === tab.attrs['aria-controls']);
    assert.ok(panel, `${tab.attrs.id} controls a panel`);
    assert.equal(panel.attrs['aria-labelledby'], tab.attrs.id);
    assert.equal(panel.attrs.role, 'tabpanel');
  }
});

test('H2: a link into Jobs lands on the tab it is about (Overview: Split, a machine\'s jobs: History); the palette\'s "Show Jobs" opens the Split', async () => {
  const o = await boot({ hash: '#sel=overview' });
  o.els.detail.querySelector('.jline .link').click();
  assert.equal(o.hash(), '#sel=jobs&t=split');
  const m = await boot({ hash: '#sel=machine%3Abuilder' });
  m.els.detail.querySelector('.jline .link').click();
  assert.equal(m.hash(), '#sel=jobs&m=builder&t=history');
  // the list row is the pane's own door: the saved view or the Queue
  const row = await boot({ hash: '' });
  row.row('jobs').click();
  assert.equal(row.hash(), '#sel=jobs');
});

test('M2: the pill and the line under the title leave a job whose dispatcher is gone out of "live", and say how many there are', async () => {
  const now = Date.now();
  const entries = served(now);
  const lost = entries.filter((e) => e.state === 'running' || e.state === 'waiting').slice(0, 1);
  for (const e of lost) Object.assign(e, { dispatcherGone: true, ownerAlive: false, originAlive: false });
  const p = await boot({ hash: '#sel=jobs', state: raw(now, { entries }) });
  assert.equal(p.pane().querySelector('.d-head .pill').textContent, '100 finished + 2 live · 1 dispatcher gone');
  assert.equal(p.row('jobs').querySelector('.s').textContent.startsWith('last 100 finished + 2 live · '), true);
  const clean = await boot({ hash: '#sel=jobs' });
  assert.equal(clean.pane().querySelector('.d-head .pill').textContent, '100 finished + 3 live', 'none gone: no words about it');
});

test('M3: a state of the other tab is none: the Queue and the History each show only their own states, and never come up empty from the other\'s', async () => {
  const p = await boot({ hash: '#sel=jobs&st=waiting&t=history' });
  assert.equal(p.rows(p.lists()[0]).length, 100, 'the History ignores "waiting"');
  assert.deepEqual(pressed(p.chips('State')), ['All']);
  assert.deepEqual(p.tabs().slice(0, 2), ['Queue 1', 'History 100'], 'the Queue counts the waiting one: the state is its own');
  assert.equal(p.hash(), '#sel=jobs&st=waiting&t=history', 'the choice stays in the address');
  p.tab('Queue').click();
  assert.deepEqual(pressed(p.chips('State')), ['Waiting'], 'back in the Queue, it applies again');
  assert.equal(p.rows(p.lists()[0]).length, 1);
  const q = await boot({ hash: '#sel=jobs&st=done' });
  assert.equal(q.rows(q.lists()[0]).length, 3, 'the Queue ignores "done"');
  assert.deepEqual(pressed(q.chips('State')), ['All']);
  assert.equal(q.pane().querySelector('.jpanel[aria-label="Queue"] .jempty-box').hidden, true);
  const f = await boot({ hash: '#sel=jobs&st=failed&t=history' });
  assert.equal(f.rows(f.lists()[0]).length, 0, 'the History: the fixture\'s failures are all fixed since');
  assert.equal(f.pane().querySelector('.jpanel[aria-label="History"] .jempty').textContent, 'No job matches state failed.');
  const r = await boot({ hash: '#sel=jobs&st=running&t=history' });
  assert.equal(r.rows(r.lists()[0]).length, 100);
  assert.equal(r.pane().querySelector('.jpanel[aria-label="History"] .jempty-box').hidden, true);
});

test('L1: the Queue\'s empty text names what the Queue filters on, not an outcome it ignores', async () => {
  const p = await boot({ hash: '#sel=jobs&o=failed&m=nomachine' });
  assert.equal(p.pane().querySelector('.jpanel[aria-label="Queue"] .jempty').textContent, 'No live job matches machine nomachine.');
  const h = await boot({ hash: '#sel=jobs&t=history&o=failed&m=nomachine' });
  assert.equal(h.pane().querySelector('.jpanel[aria-label="History"] .jempty').textContent, 'No job matches machine nomachine, outcome failed.');
});

test('M1: a branch of 161 characters (80 + "/" + 80) is a filter: the address and the saved view keep it', async () => {
  const now = Date.now();
  const P = 'p'.repeat(80);
  const W = 'w'.repeat(80);
  const state = raw(now, { entries: served(now, (e) => ({ ...e, project: P, worktree: W })) });
  const storage = new Map();
  const p = await boot({ hash: '#sel=jobs&t=history', state, storage });
  p.select('Branch').value = `${P}/${W}`;
  p.select('Branch').dispatch('change');
  assert.match(p.hash(), /&b=p{80}%2Fw{80}$/);
  p.pane().querySelector('.jsave').click();
  assert.equal(JSON.parse(storage.get('mm.jobs.view')).b, `${P}/${W}`);
  const q = await boot({ hash: p.hash(), state, storage });
  assert.equal(q.select('Branch').value, `${P}/${W}`);
  assert.equal(q.rows(q.lists()[0]).length, 100);
  const s = await boot({ hash: '#sel=jobs', state, storage });
  assert.equal(s.select('Branch').value, `${P}/${W}`, 'the saved view opens with it');
});

test('L4: "Gates today" counts the gates of this project only when two projects have a branch of the same name', async () => {
  const now = Date.now();
  const template = served(now).find((e) => e.kind === 'group');
  const today = Math.max(new Date(now).setHours(0, 0, 0, 0), now - 60_000);
  const gate = (id, projectId, worktree) => ({ ...template, id, key: K(id), projectId, worktree, times: { ...template.times, requested: today }, updated: today });
  const leaf = (id, projectId) => ({ ...served(now).find((e) => e.state === 'done' && e.kind !== 'group'), id, key: K(id), projectId, worktree: 'docs' }); // a job is what makes the branch exist in the list
  const entries = [...served(now), leaf('la', 'app'), leaf('lw', 'web'), gate('a1', 'app', 'docs'), gate('a2', 'app', 'docs'), gate('w1', 'web', 'docs')];
  const state = raw(now, { entries });
  state.projects = [{ id: 'app', name: 'App', patterns: [], worktrees: [] }, { id: 'web', name: 'Web', patterns: [], worktrees: [] }];
  // the history.csv of the machine says 9 gates on "docs" today: whose? its rows are by worktree alone
  state.machines[0].history = { days: [{ day: dayOf(now), jobs: 9, busySec: 0, failed: 0, abandoned: 0, byClass: {}, byMachine: {}, gates: { docs: 9 } }], rows: 9, bad: 0, missing: false };
  const gates = async (sel, s = state) => (await boot({ hash: `#sel=${encodeURIComponent(sel)}`, state: s })).els.detail.querySelector('.jgates').textContent;
  assert.equal(await gates('project:app/docs'), 'Gates today: 2', 'the journal\'s own gates of the project');
  assert.equal(await gates('project:web/docs'), 'Gates today: 1');
  // with one project the history's rows are that project's
  const one = { ...state, projects: [state.projects[0]], journal: { ...state.journal, entries: entries.filter((e) => e.projectId !== 'web') } };
  assert.equal(await gates('project:app/docs', one), 'Gates today: 9 (more than 3: a repeat)');
});

test('N3: a tick on the Queue leaves the Steering panel as it was', async () => {
  const p = await boot({ hash: '#sel=jobs&t=steering' });
  const steering = p.pane().querySelector('.jsteer');
  p.tab('Queue').click();
  const before = shapeOf(steering);
  const realNow = Date.now;
  Date.now = () => realNow() + 4000; // the clock moves on: what is waiting has waited longer
  restore.push(() => { Date.now = realNow; });
  p.tick();
  assert.equal(shapeOf(steering), before, 'not redrawn while it is not the tab in view');
});

test('N4: Save view is off while nothing is set (the default sort and "no group" are nothing), and says "View saved" when the view is the saved one', async () => {
  const storage = new Map();
  const none = await boot({ hash: '#sel=jobs', storage });
  assert.equal(none.pane().querySelector('.jsave').attrs.disabled, '');
  assert.equal(none.pane().querySelector('.jsave').textContent, 'Save view');
  const said = await boot({ hash: '#sel=jobs&s=default&g=none', storage });
  assert.equal(said.pane().querySelector('.jsave').attrs.disabled, '', 'the defaults said out loud are nothing');
  said.pane().querySelector('.jsave').click();
  assert.equal(storage.has('mm.jobs.view'), false, 'nothing was saved');
  const set = await boot({ hash: '#sel=jobs&m=mini&s=default', storage });
  assert.equal(set.pane().querySelector('.jsave').attrs.disabled, undefined);
  set.pane().querySelector('.jsave').click();
  assert.deepEqual(JSON.parse(storage.get('mm.jobs.view')), { m: 'mini' }, 'the default sort is not written');
  assert.equal(set.pane().querySelector('.jsave').textContent, 'View saved');
  const again = await boot({ hash: '#sel=jobs&m=mini&g=none', storage });
  assert.equal(again.pane().querySelector('.jsave').textContent, 'View saved', '"none" is as if it were not there');
});

test('N5: a poll that adds a branch adds its option: the open select keeps its elements and its choice', async () => {
  const now = Date.now();
  const state = raw(now);
  const p = await boot({ hash: '#sel=jobs&t=history', state });
  const select = p.select('Branch');
  select.value = 'app/app-wt-b';
  select.dispatch('change');
  const options = [...select.children];
  assert.deepEqual(options.map((o) => o.textContent), ['All branches', 'app/app-wt-a', 'app/app-wt-b']);
  const done = state.journal.entries.find((e) => e.state === 'done' && e.kind !== 'group');
  const extra = { ...done, id: 'new-branch', key: K('new-branch'), project: 'app', worktree: 'app-wt-0', updated: now, times: { ...done.times, ended: now } }; // the newest finished: inside the window
  state.journal = { ...state.journal, entries: [...state.journal.entries, extra] };
  await p.poll();
  assert.equal(p.select('Branch'), select, 'the same element');
  assert.deepEqual(select.children.map((o) => o.textContent), ['All branches', 'app/app-wt-0', 'app/app-wt-a', 'app/app-wt-b'], 'the new one is in its place');
  assert.deepEqual(options.map((o) => select.children.includes(o)), [true, true, true], 'the old options are the same elements');
  assert.equal(select.value, 'app/app-wt-b', 'the choice is kept');
  assert.equal(p.hash().includes('b=app%2Fapp-wt-b'), true);
});