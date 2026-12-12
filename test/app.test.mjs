import test from 'node:test';
import assert from 'node:assert/strict';
import { prune, duration, bytes, formatStat, formatCores, createJob, updateJob, openJobs, fullValues, jobKey, fullKey, hashFor, toggleJob, settleOpen, openFromHash } from '../public/app.js';
import { normalizeResult } from '../src/normalize.mjs';
import { demoState } from '../src/demo.mjs';
import { syncList } from '../public/dom.js';
import { normalizeState, fleetOf } from '../public/model.js';
import { mount as mountActivity } from '../public/view-activity.js';
import { mount as mountMachines } from '../public/view-machines.js';
import { mount as mountFleet } from '../public/view-fleet.js';

test('prune drops the entries whose key is no longer present (machines and disks that went away)', () => {
  const cols = new Map([['a', 1], ['b', 2], ['c', 3]]);
  prune(cols, ['b', 'c', 'd']);
  assert.deepEqual([...cols.keys()], ['b', 'c']);
  prune(cols, []);
  assert.equal(cols.size, 0);
});

test('duration and bytes format for the page', () => {
  assert.equal(duration(75), '1m 15s');
  assert.equal(bytes(1536), '1.5 KB');
});

test('formatCores: cores, never a bare percent that reads as a share of the machine', () => {
  assert.deepEqual(formatCores(114, 12), { short: '1.1 cores', long: '1.1 of 12 cores · 10% of the machine' });
  assert.deepEqual(formatCores(114), { short: '1.1 cores', long: '1.1 cores' }, 'the core count of the machine is not known');
  assert.equal(formatCores(100, 12).short, '1.0 core');
  assert.equal(formatCores(640, 16).long, '6.4 of 16 cores · 40% of the machine');
  assert.equal(formatCores(0, 8).long, '0.0 of 8 cores · 0% of the machine');
  assert.equal(formatCores(4, 8).short, '0.0 cores');
  assert.equal(formatCores(35, 8).short, '0.4 cores');
  assert.equal(formatCores(1920, 32).long, '19.2 of 32 cores · 60% of the machine');
});

test('formatStat: every kind as text, a bad value never throws', () => {
  assert.equal(formatStat({ kind: 'bytes', value: 2048 }), '2.0 KB');
  assert.equal(formatStat({ kind: 'duration', value: 61 }), '1m 01s');
  assert.equal(formatStat({ kind: 'percent', value: 12.6 }), '13%');
  assert.equal(formatStat({ kind: 'number', value: 1234, unit: 'units' }), '1,234 units');
  assert.equal(formatStat({ kind: 'number', value: 1.26 }), '1.3');
  assert.match(formatStat({ kind: 'time', value: 1_700_000_000_000 }), /\d/);
  assert.equal(formatStat({ kind: 'text', value: 'box' }), 'box');
  assert.equal(formatStat({ kind: 'code', value: 'a b' }), 'a b');
  assert.equal(formatStat({ kind: 'bytes', value: 'oops' }), 'oops');
  assert.equal(formatStat({ kind: 'text', value: undefined }), '');
});

// A tiny DOM: just what createJob / updateJob use. The page itself needs none of it to be tested this way.
class Node_ {
  constructor(tag) {
    Object.assign(this, { tag, children: [], attrs: {}, dataset: {}, listeners: {}, parent: null, hidden: false, title: '', own: '' });
    this.style = { props: {}, setProperty: (name, value) => { this.style.props[name] = String(value); } };
    this.classes = new Set();
    this.classList = { toggle: (c, on) => (on ? this.classes.add(c) : this.classes.delete(c)), contains: (c) => this.classes.has(c) };
  }

  get className() {
    return [...this.classes].join(' ');
  }

  set className(v) {
    this.classes = new Set(String(v).split(/\s+/).filter(Boolean));
  }

  get firstChild() {
    return this.children[0] ?? null;
  }

  get lastChild() {
    return this.children[this.children.length - 1] ?? null;
  }

  get textContent() {
    return this.own + this.children.map((c) => c.textContent).join('');
  }

  set textContent(v) {
    this.children = [];
    this.own = String(v);
  }

  append(...kids) {
    for (const k of kids) {
      const n = typeof k === 'string' ? Object.assign(new Node_('#text'), { own: k }) : k;
      n.parent = this;
      this.children.push(n);
    }
  }

  replaceChildren(...kids) {
    this.children = [];
    this.own = '';
    this.append(...kids);
  }

  setAttribute(k, v) {
    this.attrs[k] = String(v);
  }

  removeAttribute(k) {
    delete this.attrs[k];
  }

  getAttribute(k) {
    return k in this.attrs ? this.attrs[k] : null;
  }

  addEventListener(type, fn) {
    (this.listeners[type] ||= []).push(fn);
  }

  closest(sel) {
    const attr = /^\[(.+)\]$/.exec(sel)?.[1];
    for (let n = this; n; n = n.parent) if (attr in n.attrs) return n;
    return null;
  }

  // Dispatches a click on this node; it bubbles to the ancestors' listeners, like the browser's.
  click() {
    const event = { target: this };
    for (let n = this; n; n = n.parent) for (const fn of n.listeners.click || []) fn(event);
  }

  all(pred, out = []) {
    if (pred(this)) out.push(this);
    for (const c of this.children) c.all(pred, out);
    return out;
  }
}

function installFakeDocument() {
  globalThis.document = { createElement: (tag) => new Node_(tag), createTextNode: (t) => Object.assign(new Node_('#text'), { own: t }) };
}

const hasText = (root, text) => root.all((n) => n.own === text || (n.children.length === 0 && n.textContent === text)).length > 0;

// What a third party's collector returned, after the server cleaned it.
const job = (extra = {}) => normalizeResult({
  jobs: [{
    id: 'sync-1', kind: 'sync', label: 'Photo sync', state: 'running', elapsedSec: 90, cpu: 35, rssBytes: 150 * 1024 * 1024, project: 'album',
    progress: { done: 40, total: 200, unit: 'files', label: 'copying 41 of 200', estimate: true, etaSeconds: 300 },
    stats: [{ label: 'Files copied', value: 40, kind: 'number' }, { label: 'Command', value: 'sync --all '.repeat(40), kind: 'code' }],
    sections: [{ title: 'Folders', items: [{ label: '2024', value: '12 s' }, 'plain item'] }],
    log: ['copied a.jpg', 'copied b.jpg'],
    history: [{ at: 1_700_000_000_000, text: 'started' }],
    ...extra,
  }],
}).jobs[0];

test('a job row from any collector: a bar, a state badge, and a region that opens on click and keeps its state across polls', () => {
  installFakeDocument();
  openJobs.clear();
  fullValues.clear();
  const key = jobKey('desk', 'sync-1');
  const row = createJob();
  updateJob(row, job(), 0, key, 8);
  const [head, more] = row.children;
  const [badge, main] = head.children;
  assert.equal(head.tag, 'button', 'keyboard: a real button, Enter and Space click it');
  assert.equal(head.attrs['aria-expanded'], 'false');
  assert.equal(head.attrs['aria-controls'], more.attrs.id);
  assert.equal('inert' in more.attrs, true, 'closed: its content is out of the tab order');
  assert.equal(more.firstChild.firstChild.children.length, 0, 'closed: nothing built');
  assert.equal(badge.textContent, 'sync', 'a running row shows the kind');
  // the bar: 40 of 200, drawn as an estimate
  const progress = head.children[4];
  assert.equal(progress.hidden, false);
  assert.equal(progress.firstChild.firstChild.style.props['--p'], '0.2');
  assert.equal(progress.attrs['data-estimate'], '');
  assert.equal(progress.children[1].textContent, '≈20%');
  assert.equal(progress.children[2].textContent, 'copying 41 of 200 · estimate · ~5m 00s left');
  assert.equal(head.children[2].children.map((c) => c.textContent).join('|'), '1m 30s|0.4 cores · 150 MB', 'the row says cores, not a percent');

  // click: opens in place
  head.click();
  assert.equal(row.classes.has('open'), true);
  assert.equal(head.attrs['aria-expanded'], 'true');
  assert.equal('inert' in more.attrs, false);
  const body = more.firstChild.firstChild;
  assert.equal(body.all((n) => n.tag === 'dt').map((n) => n.textContent).join('|'), 'Project|Elapsed|CPU|CPU (percent of one core)|Memory|Files copied');
  assert.equal(body.all((n) => n.tag === 'dd').map((n) => n.textContent).join('|'), 'album|1m 30s|0.4 of 8 cores · 4% of the machine|35%|150 MB|40');
  assert.equal(hasText(body, 'Folders'), true, 'a section');
  assert.equal(hasText(body, 'plain item'), true);
  assert.equal(body.all((n) => n.tag === 'pre').some((n) => n.textContent === 'copied a.jpg\ncopied b.jpg'), true, 'the log');
  assert.equal(hasText(body, 'started'), true, 'the history');
  // a long command is cut, with a button
  const code = body.all((n) => n.tag === 'pre')[0];
  assert.equal(code.textContent.endsWith('…'), true);
  assert.equal(code.textContent.length, 241);

  // a poll brings new numbers: the row stays open and shows them
  updateJob(row, job({ elapsedSec: 95, stats: [{ label: 'Files copied', value: 55, kind: 'number' }], progress: { done: 55, total: 200 } }), 2, key, 8);
  assert.equal(row.classes.has('open'), true);
  assert.equal(head.attrs['aria-expanded'], 'true');
  assert.equal(body.all((n) => n.tag === 'dd').map((n) => n.textContent).join('|'), 'album|1m 37s|0.4 of 8 cores · 4% of the machine|35%|150 MB|55');
  assert.equal(progress.firstChild.firstChild.style.props['--p'], '0.275');
  assert.equal(progress.children[1].textContent, '27%', 'not an estimate when the collector does not say so');
  assert.equal('data-estimate' in progress.attrs, false);

  // the row is re-created (the list was rebuilt): the open state comes from the page's memory, not the element
  const again = createJob();
  updateJob(again, job(), 0, key, 8);
  assert.equal(again.classes.has('open'), true);
  assert.equal(again.children[0].attrs['aria-expanded'], 'true');

  // click again: closed, the body is emptied
  again.children[0].click();
  assert.equal(again.classes.has('open'), false);
  assert.equal(again.children[0].attrs['aria-expanded'], 'false');
  assert.equal(again.children[1].firstChild.firstChild.children.length, 0);
});

test('an open row is not rebuilt for the same data: a later clock only moves the time text, the body nodes stay', () => {
  installFakeDocument();
  openJobs.clear();
  fullValues.clear();
  const key = jobKey('desk', 'sync-1');
  const row = createJob();
  toggleJob(key);
  const j = job();
  updateJob(row, j, 0, key, 8);
  const body = row.children[1].firstChild.firstChild;
  const pre = body.all((n) => n.tag === 'pre')[0];
  const dd = () => body.all((n) => n.tag === 'dd').map((n) => n.textContent);
  assert.equal(dd()[1], '1m 30s');
  updateJob(row, j, 10, key, 8); // the tick: same job object, ten seconds later
  assert.equal(body.all((n) => n.tag === 'pre')[0], pre, 'same node: a text selection in the body survives');
  assert.equal(dd()[1], '1m 40s', 'Elapsed moved');
  updateJob(row, job(), 12, key, 8); // a poll with identical data: still no rebuild
  assert.equal(body.all((n) => n.tag === 'pre')[0], pre);
  assert.equal(dd()[1], '1m 42s');
  updateJob(row, job({ elapsedSec: 95 }), 0, key, 8); // a moving fact: written in place, no rebuild
  assert.equal(body.all((n) => n.tag === 'pre')[0], pre);
  assert.equal(dd()[1], '1m 35s');
  updateJob(row, job({ log: ['other line'] }), 0, key, 8); // new log: rebuilt
  assert.notEqual(body.all((n) => n.tag === 'pre')[0], pre);
  assert.equal(dd()[1], '1m 30s');
  openJobs.clear();
});

test('the machine chip sits inside the label, an offline machine dims the row and says when it was last seen', () => {
  installFakeDocument();
  openJobs.clear();
  const row = createJob();
  updateJob(row, job({ project: 'album' }), 0, 'k', 8, { chip: 'Desktop', dim: true, lastSeenSec: 245 });
  const [head] = row.children;
  const label = head.children[1].firstChild;
  assert.equal(label.children.length, 3, 'dot, title, chip');
  assert.equal(label.children[1].textContent, 'Photo sync');
  assert.equal(label.children[2].textContent, 'Desktop');
  assert.equal(label.children[2].hidden, false);
  assert.equal(head.children.length, 5, 'the chip does not add a child to the head');
  assert.equal(row.classes.has('dim'), true);
  assert.equal(head.children[1].children[1].textContent.includes('album'), false, 'the group already says the project');
  assert.equal(head.children[2].children[1].textContent, 'last seen 4m 05s ago');
  updateJob(row, job(), 0, 'k', 8);
  assert.equal(label.children[2].hidden, true, 'no chip in the Machines view');
  assert.equal(row.classes.has('dim'), false);
});

test('"Show more" on a long command toggles it and survives a poll', () => {
  installFakeDocument();
  openJobs.clear();
  fullValues.clear();
  const key = jobKey('desk', 'sync-1');
  const row = createJob();
  toggleJob(key);
  updateJob(row, job(), 0, key);
  const body = row.children[1].firstChild.firstChild;
  const more = body.all((n) => n.tag === 'button')[0];
  assert.equal(more.textContent, 'Show more');
  more.click();
  assert.equal(body.all((n) => n.tag === 'pre')[0].textContent.length, 'sync --all '.repeat(40).length);
  updateJob(row, job({ elapsedSec: 99 }), 3, key);
  assert.equal(body.all((n) => n.tag === 'button')[0].textContent, 'Show less');
  body.all((n) => n.tag === 'button')[0].click();
  assert.equal(body.all((n) => n.tag === 'pre')[0].textContent.endsWith('…'), true);
});

test('state badges: finished, failed, queued and degraded rows say so; no bar without a total', () => {
  installFakeDocument();
  openJobs.clear();
  const row = createJob();
  const tones = {};
  for (const state of ['done', 'failed', 'queued', 'degraded', 'running']) {
    updateJob(row, job({ state, progress: { label: 'phase 2' }, finishedAgoSec: 30, durationSec: 100 }), 0, 'k');
    tones[state] = [row.children[0].children[0].textContent, row.children[0].children[0].dataset.tone];
    assert.equal(row.dataset.state, state);
  }
  assert.deepEqual(tones, { done: ['done', 'green'], failed: ['failed', 'red'], queued: ['queued', 'gray'], degraded: ['degraded', 'orange'], running: ['sync', 'gray'] });
  const progress = row.children[0].children[4];
  assert.equal(progress.firstChild.hidden, true, 'a label only: no bar');
  assert.equal(progress.children[2].textContent, 'phase 2');
  updateJob(row, job({ progress: undefined }), 0, 'k');
  assert.equal(progress.hidden, true);
  updateJob(row, job({ state: 'failed', finishedAgoSec: 30, durationSec: 100 }), 0, 'k');
  assert.deepEqual(row.children[0].children[2].children.map((c) => c.textContent), ['failed 30s ago', 'after 1m 40s']);
});

test('open rows: kept while on the page, forgotten after five minutes away, restored from the address', () => {
  openJobs.clear();
  fullValues.clear();
  const t = 1_000_000;
  toggleJob('a/1', t);
  toggleJob('a/2', t);
  fullValues.add(fullKey('a/1', 'Command'));
  fullValues.add(fullKey('a/2', 'Command'));
  settleOpen(new Set(['a/1']), t + 4 * 60_000);
  assert.deepEqual([...openJobs.keys()], ['a/1', 'a/2'], 'gone for 4 minutes: still remembered');
  settleOpen(new Set(['a/1']), t + 6 * 60_000);
  assert.deepEqual([...openJobs.keys()], ['a/1'], 'gone for 6 minutes: forgotten');
  assert.deepEqual([...fullValues], [fullKey('a/1', 'Command')], 'and so are its expanded values');
  assert.equal(toggleJob('a/1'), false);
  openJobs.clear();
  openFromHash('#open=desktop%2Fproc-1,mac/ghidra-x&other=1');
  assert.deepEqual([...openJobs.keys()].sort(), ['desktop/proc-1', 'mac/ghidra-x']);
  openJobs.clear();
  openFromHash('#nothing');
  openFromHash('#open=%E0%A4%A');
  assert.equal(openJobs.size, 0, 'a malformed address is ignored');
});

// The page writes the open rows into the address (history.replaceState) and reads them back after a reload.
function fakeAddress(initialHash = '') {
  const calls = [];
  globalThis.location = { pathname: '/', search: '', hash: initialHash };
  globalThis.history = { replaceState: (state, title, url) => { calls.push(url); globalThis.location.hash = url.slice(url.indexOf('#') >= 0 ? url.indexOf('#') : url.length); } };
  return calls;
}
const dropAddress = () => { delete globalThis.location; delete globalThis.history; };

test('open rows survive a reload: toggling writes #open=..., a new page reads it back', () => {
  const calls = fakeAddress();
  try {
    openJobs.clear();
    const keys = [jobKey('desk top', 'proc-1'), jobKey('mac', 'ghidra, x&y'), jobKey('mac', 'a|b')];
    for (const k of keys) toggleJob(k);
    assert.equal(calls.length, 3, 'one replaceState per toggle');
    const hash = globalThis.location.hash;
    assert.match(hash, /^#open=/);
    assert.doesNotMatch(hash, /\s|\||&.*&/, 'a key is encoded: no space, "|" or "&" of its own');
    openJobs.clear(); // the reload
    openFromHash(hash);
    assert.deepEqual([...openJobs.keys()].sort(), [...keys].sort());
    toggleJob(keys[0]);
    assert.equal(globalThis.location.hash.includes(encodeURIComponent(keys[0])), false, 'closing a row takes it out of the address');
    toggleJob(keys[1]);
    toggleJob(keys[2]);
    assert.equal(calls.at(-1), '/', 'no open row: no fragment');
  } finally {
    dropAddress();
  }
});

test('the address keeps other fragment parts, forgetting a row updates it, and at most 50 rows travel in it', () => {
  fakeAddress('#view=compact&open=old%2F1');
  try {
    openJobs.clear();
    const t = 1_000_000;
    toggleJob('a/1', t);
    assert.equal(globalThis.location.hash, '#open=a%2F1&view=compact');
    settleOpen(new Set(), t + 6 * 60_000);
    assert.equal(globalThis.location.hash, '#view=compact', 'a forgotten row leaves the address');
    assert.equal(hashFor([], ''), '');
    const many = Array.from({ length: 80 }, (_, i) => `m/${i}`);
    assert.equal(hashFor(many).split(',').length, 50);
    openJobs.clear();
    openFromHash(`#open=${many.map(encodeURIComponent).join(',')}`);
    assert.equal(openJobs.size, 50, 'a long address cannot open hundreds of rows');
  } finally {
    dropAddress();
    openJobs.clear();
  }
});

test('"Show more" keys: a job id or a label with "|" does not mix up two rows', () => {
  openJobs.clear();
  fullValues.clear();
  toggleJob('m/a|b');
  toggleJob('m/a');
  fullValues.add(fullKey('m/a|b', 'Command'));
  fullValues.add(fullKey('m/a', 'x|y'));
  settleOpen(new Set(['m/a|b', 'm/a']));
  assert.equal(fullValues.size, 2, 'both belong to an open row');
  toggleJob('m/a|b');
  settleOpen(new Set(['m/a']));
  assert.deepEqual([...fullValues], [fullKey('m/a', 'x|y')]);
  openJobs.clear();
  fullValues.clear();
});

// The page's start-up: app.js run against a fake document that has every element of index.html and the embedded #boot state.
class Page_ extends Node_ {
  get isConnected() {
    return true;
  }

  get hidden() {
    return this.isHidden ?? false;
  }

  set hidden(v) {
    this.isHidden = v;
  }

  insertBefore(kid, before) {
    this.children = this.children.filter((c) => c !== kid);
    const at = before ? this.children.indexOf(before) : -1;
    kid.parent = this;
    this.children.splice(at < 0 ? this.children.length : at, 0, kid);
  }

  remove() {
    if (this.parent) this.parent.children = this.parent.children.filter((c) => c !== this);
    this.parent = null;
  }

  focus() {}

  scrollIntoView() {}

  querySelector() {
    return null;
  }

  querySelectorAll() {
    return [];
  }
}

const IDS = ['palette', 'search', 'warns', 'conn', 'conn-text', 'clock', 'banner', 'fleet', 'empty', 'content', 'tabs', 'filters', 'view-projects', 'view-machines', 'view-activity', 'rail', 'live'];

test('start-up: app.js boots from the embedded state without throwing, polls and ticks the clock', async () => {
  const saved = Object.fromEntries(['document', 'location', 'history', 'window', 'setInterval'].map((k) => [k, globalThis[k]]));
  const intervals = [];
  const els = new Map(IDS.map((id) => [id, new Page_('div')]));
  const boot = { textContent: JSON.stringify({ generatedAt: Date.now(), ...demoState(Date.now() - 5000) }) };
  Object.assign(globalThis, {
    document: {
      createElement: (tag) => new Page_(tag),
      createTextNode: (t) => Object.assign(new Page_('#text'), { own: t }),
      getElementById: (id) => (id === 'boot' ? boot : els.get(id)),
      documentElement: new Page_('html'),
      addEventListener() {},
      querySelectorAll: () => [],
      hidden: false,
      activeElement: null,
    },
    window: { addEventListener() {} },
    location: { pathname: '/', search: '', hash: '' },
    history: { replaceState() {} },
    setInterval: (fn, ms) => intervals.push({ fn, ms }),
  });
  try {
    await import('../public/app.js?boot');
    assert.deepEqual(intervals.map((i) => i.ms).sort((a, b) => a - b), [1000, 2000], 'the clock and the poll are registered');
    assert.ok(els.get('clock').textContent.length > 0, 'the clock shows a time');
    assert.equal(els.get('conn').dataset.state, 'live', 'the embedded state counts as an answer');
    assert.ok(els.get('fleet').children.length > 0, 'the fleet strip is drawn from the embedded state');
    assert.equal(globalThis.document.documentElement.dataset.view, 'projects', 'the demo has a project: Projects is the default tab');
    assert.doesNotThrow(() => intervals.find((i) => i.ms === 1000).fn(), 'a clock tick renders again');
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete globalThis[k];
      else globalThis[k] = v;
    }
  }
});
// ---- keyed lists, open bodies, and the views that use them (step 3-4 audit) ----

// A document whose elements can be moved and removed (what syncList needs), and a list that counts its moves.
function installPageDocument() {
  globalThis.document = { createElement: (tag) => new Page_(tag), createTextNode: (t) => Object.assign(new Page_('#text'), { own: t }), activeElement: null };
}
function countMoves(parent) {
  const counter = { inserts: 0 };
  const insert = parent.insertBefore.bind(parent);
  parent.insertBefore = (kid, before) => {
    counter.inserts++;
    return insert(kid, before);
  };
  return counter;
}
const dropDocument = () => { delete globalThis.document; };

test('syncList: a key that repeats gets its own element, and a second identical sync moves nothing', () => {
  installPageDocument();
  try {
    const parent = new Page_('div');
    const make = () => new Page_('div');
    const sync = (items) => syncList(parent, items, (i) => i.id, make, (el, i) => { el.own = i.text; });
    sync([{ id: 'a', text: '1' }, { id: 'a', text: '2' }, { id: 'b', text: '3' }, { id: 'a', text: '4' }]);
    assert.deepEqual(parent.children.map((c) => c.dataset.key), ['a', 'a#2', 'b', 'a#3']);
    assert.deepEqual(parent.children.map((c) => c.own), ['1', '2', '3', '4'], 'no item lost');
    const before = [...parent.children];
    const moves = countMoves(parent);
    sync([{ id: 'a', text: '1' }, { id: 'a', text: '2' }, { id: 'b', text: '3' }, { id: 'a', text: '4' }]);
    assert.equal(moves.inserts, 0, 'an identical sync does not touch the list');
    assert.deepEqual(parent.children, before, 'the same elements, in the same order');
    sync([{ id: 'a', text: '1' }, { id: 'b', text: '3' }]); // the repeats go away
    assert.deepEqual(parent.children.map((c) => c.dataset.key), ['a', 'b']);
    assert.equal(parent.children[0], before[0]);
  } finally {
    dropDocument();
  }
});

test('syncList: a real key that looks like a numbered repeat ("a#2") does not collide with it', () => {
  installPageDocument();
  try {
    const parent = new Page_('div');
    const sync = (items) => syncList(parent, items, (i) => i.id, () => new Page_('div'), (el, i) => { el.own = i.text; });
    const items = [{ id: 'a', text: '1' }, { id: 'a', text: '2' }, { id: 'a#2', text: '3' }];
    sync(items);
    const keys = parent.children.map((c) => c.dataset.key);
    assert.equal(new Set(keys).size, 3, `unique keys, got ${keys}`);
    assert.deepEqual(parent.children.map((c) => c.own), ['1', '2', '3']);
    const before = [...parent.children];
    const moves = countMoves(parent);
    sync(items);
    assert.equal(moves.inserts, 0);
    assert.deepEqual(parent.children, before);
    assert.deepEqual(parent.children.map((c) => c.dataset.key), keys, 'keys are stable');
  } finally {
    dropDocument();
  }
});

test('syncList with fx: a new element is handed to enter, a removed one to exit and ignored until it is gone, order stays right', () => {
  installPageDocument();
  try {
    const parent = new Page_('div');
    const entered = [];
    const exiting = [];
    // exit() as motion.js does it: out of the key map at once, still in the DOM
    const fx = { enter: (el) => entered.push(el.own), exit: (el) => { delete el.dataset.key; el.dataset.exit = ''; exiting.push(el); } };
    const sync = (ids) => syncList(parent, ids, (i) => i, () => new Page_('div'), (el, i) => { el.own = i; }, fx);
    sync(['a', 'b', 'c']);
    assert.deepEqual(entered, ['a', 'b', 'c']);
    sync(['a', 'c']);
    assert.equal(exiting.length, 1);
    assert.equal(exiting[0].own, 'b');
    assert.equal(parent.children.includes(exiting[0]), true, 'it stays in the DOM until its exit ends');
    sync(['c', 'b', 'a']); // b comes back while the old b fades: a new element, the faded one is not reused
    assert.deepEqual(entered, ['a', 'b', 'c', 'b']);
    const live = parent.children.filter((c) => !('exit' in c.dataset));
    assert.deepEqual(live.map((c) => c.own), ['c', 'b', 'a']);
    assert.notEqual(live[1], exiting[0]);
    const moves = countMoves(parent);
    sync(['c', 'b', 'a']);
    assert.equal(moves.inserts, 0, 'an identical sync moves nothing, whatever fades in between');
    exiting[0].remove();
    assert.deepEqual(parent.children.map((c) => c.own), ['c', 'b', 'a']);
  } finally {
    dropDocument();
  }
});

const ev = (id, type, at, extra = {}) => ({ id, type, at, label: `job ${id}`, machineId: 'a', machineName: 'A', ...extra });

test('activity: live and seeded events of one day get separate headers, none is lost, and a second render moves nothing', () => {
  installPageDocument();
  try {
    const now = Date.now();
    const root = new Page_('div');
    const feed = mountActivity(root);
    const model = { events: [ev('l1', 'done', now - 1000), ev('l2', 'started', now - 2000)], seeded: [ev('s1', 'started', now - 60_000, { seeded: true })], openedAt: now - 5000 };
    const ctx = { now, jumpToJob() {} };
    feed.update(model, ctx);
    const list = root.all((n) => n.classes.has('events'))[0];
    assert.deepEqual(list.children.map((c) => c.dataset.key), ['day:l:Today', 'l1', 'l2', 'opened', 'day:s:Today', 's1']);
    assert.deepEqual(list.children.filter((c) => c.classes.has('day')).map((c) => c.textContent), ['Today', 'Today']);
    const moves = countMoves(list);
    const before = [...list.children];
    feed.update({ ...model }, { ...ctx, now: now + 1000 });
    assert.equal(moves.inserts, 0);
    assert.deepEqual(list.children, before);
  } finally {
    dropDocument();
  }
});

test('activity: no "page opened" separator when the rail is full of live events; a filter that matches nothing says so', () => {
  installPageDocument();
  try {
    const now = Date.now();
    const rail = new Page_('div');
    const feed = mountActivity(rail, { rail: true });
    const live = Array.from({ length: 45 }, (_, i) => ev(`l${i}`, 'done', now - i * 1000));
    feed.update({ events: live, seeded: [ev('s1', 'started', now - 99_000, { seeded: true })], openedAt: now }, { now, jumpToJob() {} });
    const keys = rail.all((n) => n.classes.has('events'))[0].children.map((c) => c.dataset.key);
    assert.equal(keys.length, 40, 'the rail shows the newest 40');
    assert.equal(keys.includes('opened'), false, 'nothing seeded fits: no separator');

    const tab = new Page_('div');
    const full = mountActivity(tab);
    full.update({ events: [ev('l1', 'done', now)], seeded: [], openedAt: now }, { now, jumpToJob() {} });
    const [list, empty, none] = tab.children.slice(-3);
    assert.equal(none.hidden, true, 'something is listed');
    tab.all((n) => n.attrs['data-filter'] === 'failures')[0].click();
    assert.equal(list.children.length, 0);
    assert.equal(none.hidden, false);
    assert.equal(none.textContent, 'Nothing matches "Failures"');
    assert.equal(empty.hidden, true, 'the "nothing has happened" text is for an empty feed only');
    tab.all((n) => n.attrs['data-filter'] === 'all')[0].click();
    assert.equal(none.hidden, true);
    assert.equal(list.children.length, 2, 'a day header and the event');
  } finally {
    dropDocument();
  }
});

const machineState = (machine, now = Date.now()) => normalizeState({ generatedAt: now, machines: [{ id: 'a', name: 'A', os: 'linux', transport: 'local', status: 'online', updatedAt: now, jobs: [], queues: [], notes: [], collectorErrors: {}, ...machine }] });

test('machine notes with the same id are all shown, each in its own element, stable across renders', () => {
  installPageDocument();
  try {
    const now = Date.now();
    const root = new Page_('div');
    const view = mountMachines(root);
    const state = machineState({ notes: [{ id: 'note', label: 'First', value: '1' }, { id: 'note', label: 'Second', value: '2' }, { id: 'x', label: 'Third', value: '3' }] }, now);
    const ctx = { now, state, filter: '' };
    view.update({ state }, ctx);
    const notes = root.all((n) => n.classes.has('notes'))[0];
    assert.deepEqual(notes.children.map((c) => c.dataset.key), ['note', 'note#2', 'x']);
    assert.deepEqual(notes.children.map((c) => c.firstChild.firstChild.textContent), ['First', 'Second', 'Third']);
    const before = [...notes.children];
    const moves = countMoves(notes);
    view.update({ state }, { ...ctx, now: now + 1000 });
    assert.equal(moves.inserts, 0);
    assert.deepEqual(notes.children, before);
  } finally {
    dropDocument();
  }
});

test('two disks with the same name each keep their own meter across renders', () => {
  installPageDocument();
  try {
    const now = Date.now();
    const root = new Page_('div');
    const view = mountMachines(root);
    const disks = (a, b) => ({ health: { cpu: { pct: 1, cores: 2 }, mem: { used: 1, total: 2 }, disks: [{ name: 'data', total: 100, free: 100 - a }, { name: 'data', total: 100, free: 100 - b }] } });
    const render = (a, b, t) => {
      const state = machineState(disks(a, b), t);
      view.update({ state }, { now: t, state, filter: '' });
      return root.all((n) => n.classes.has('disks'))[0];
    };
    const pcts = (list) => list.children.map((c) => c.textContent);
    let list = render(10, 80, now);
    assert.equal(list.children.length, 2);
    const before = [...list.children];
    const first = pcts(list);
    assert.ok(first[0].includes('10%') && first[1].includes('80%'), first.join(' | '));
    list = render(30, 60, now + 1000);
    assert.deepEqual(list.children, before, 'the same elements');
    const second = pcts(list);
    assert.ok(second[0].includes('30%') && second[1].includes('60%'), second.join(' | '));
  } finally {
    dropDocument();
  }
});

test('a GPU without a name is "GPU 0", not "GPU 0 · GPU 0"; a named one keeps its index prefix', () => {
  installPageDocument();
  try {
    const now = Date.now();
    const root = new Page_('div');
    const view = mountMachines(root);
    const state = machineState({ health: { cpu: { pct: 1, cores: 2 }, mem: { used: 1, total: 2 }, gpus: [{ util: 5 }, { name: 'RTX 4090', util: 6 }] } }, now);
    view.update({ state }, { now, state, filter: '' });
    const labels = root.all((n) => n.classes.has('gpu')).map((g) => g.firstChild.firstChild.firstChild.textContent);
    assert.deepEqual(labels, ['GPU 0', 'GPU 1 · RTX 4090']);
  } finally {
    dropDocument();
  }
});

test('fleet tile: the accessible name of an offline machine does not change every second', () => {
  installPageDocument();
  try {
    const now = Date.now();
    const root = new Page_('div');
    const tiles = mountFleet(root);
    const state = machineState({ status: 'offline', updatedAt: now - 125_000, error: 'timed out' }, now);
    const draw = (t) => tiles.update({ state, fleet: fleetOf(state, t) }, { now: t, jumpToMachine() {} });
    draw(now);
    const tile = root.children[0];
    const label = tile.attrs['aria-label'];
    assert.equal(label, 'A, offline, 2m ago · timed out');
    draw(now + 1000);
    draw(now + 2000);
    assert.equal(tile.attrs['aria-label'], label);
    assert.match(tile.all((n) => n.classes.has('why'))[0].textContent, /^Offline · 2m 0\ds · timed out$/, 'the visible line still counts the seconds');
  } finally {
    dropDocument();
  }
});

test('an open running job keeps its body nodes while only time-dependent facts move, and shows the new values', () => {
  installFakeDocument();
  openJobs.clear();
  fullValues.clear();
  const key = jobKey('desk', 'sync-1');
  const row = createJob();
  toggleJob(key);
  const run = (extra, live = 0) => updateJob(row, job({ progress: undefined, ...extra }), live, key, 8);
  run({ elapsedSec: 90, cpu: 35, rssBytes: 150 * 1024 * 1024, quietSec: 10, children: 2 });
  const body = row.children[1].firstChild.firstChild;
  const nodes = body.all(() => true);
  const dl = body.all((n) => n.tag === 'dl')[0];
  const dd = () => body.all((n) => n.tag === 'dd').map((n) => n.textContent).join('|');
  const first = dd();
  run({ elapsedSec: 92, cpu: 180, rssBytes: 300 * 1024 * 1024, quietSec: 12, children: 3, progress: { done: 10, total: 100 } }, 1);
  run({ elapsedSec: 94, cpu: 90, rssBytes: 310 * 1024 * 1024, quietSec: 14, children: 3, progress: { done: 20, total: 100 } }, 2);
  assert.deepEqual(body.all(() => true), nodes, 'every body node is the same one');
  assert.equal(body.all((n) => n.tag === 'dl')[0], dl);
  assert.notEqual(dd(), first);
  assert.match(dd(), /1m 36s/, 'elapsed 94 s + 2 s');
  assert.match(dd(), /310 MB/);
  assert.match(dd(), /(^|\|)3(\||$)/, 'child processes');
  openJobs.clear();
});

test('"Show more" on one row is not stale on another row of the same job (the Projects and the Machines view)', () => {
  installFakeDocument();
  openJobs.clear();
  fullValues.clear();
  const key = jobKey('desk', 'sync-1');
  toggleJob(key);
  const a = createJob();
  const b = createJob();
  updateJob(a, job(), 0, key);
  updateJob(b, job(), 0, key);
  a.children[1].firstChild.firstChild.all((n) => n.tag === 'button')[0].click();
  updateJob(b, job(), 0, key); // the other view's next poll
  const text = b.children[1].firstChild.firstChild.all((n) => n.tag === 'pre')[0].textContent;
  assert.equal(text.length, 'sync --all '.repeat(40).length, 'b shows the long value, like a');
  assert.equal(b.children[1].firstChild.firstChild.all((n) => n.tag === 'button')[0].textContent, 'Show less');
  openJobs.clear();
  fullValues.clear();
});

test('updateJob writes nothing when nothing changed (no attribute, data or text write for the same values)', () => {
  installFakeDocument();
  openJobs.clear();
  fullValues.clear();
  const row = createJob();
  const j = job();
  updateJob(row, j, 0, 'k', 8, { chip: 'Desktop' });
  let writes = 0;
  const watch = (n) => {
    for (const name of ['setAttribute', 'removeAttribute']) {
      const orig = n[name].bind(n);
      n[name] = (...a) => { writes++; return orig(...a); };
    }
    let data = n.dataset;
    n.dataset = new Proxy(data, { set(t, k, v) { writes++; t[k] = v; return true; }, deleteProperty(t, k) { writes++; delete t[k]; return true; } });
  };
  row.all(() => true).forEach(watch);
  updateJob(row, j, 0, 'k', 8, { chip: 'Desktop' });
  updateJob(row, j, 0, 'k', 8, { chip: 'Desktop' });
  assert.equal(writes, 0);
});