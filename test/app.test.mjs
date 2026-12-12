import test from 'node:test';
import assert from 'node:assert/strict';
import { prune, duration, bytes, formatStat, formatCores, createJob, updateJob, openJobs, fullValues, jobKey, fullKey, hashFor, toggleJob, settleOpen, openFromHash } from '../public/app.js';
import { normalizeResult } from '../src/normalize.mjs';
import { demoState } from '../src/demo.mjs';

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
  updateJob(row, job({ elapsedSec: 95 }), 0, key, 8); // new data: rebuilt
  assert.notEqual(body.all((n) => n.tag === 'pre')[0], pre);
  assert.equal(dd()[1], '1m 35s');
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

const IDS = ['search', 'warns', 'conn', 'conn-text', 'clock', 'banner', 'fleet', 'empty', 'content', 'tabs', 'filters', 'view-projects', 'view-machines', 'view-activity', 'rail', 'live'];

test('start-up: app.js boots from the embedded state without throwing, polls and ticks the clock', async () => {
  const saved = Object.fromEntries(['document', 'location', 'history', 'window', 'setInterval'].map((k) => [k, globalThis[k]]));
  const intervals = [];
  const els = new Map(IDS.map((id) => [id, new Page_('div')]));
  const boot = { textContent: JSON.stringify({ generatedAt: Date.now(), machines: demoState(Date.now() - 5000) }) };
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
    assert.doesNotThrow(() => intervals.find((i) => i.ms === 1000).fn(), 'a clock tick renders again');
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete globalThis[k];
      else globalThis[k] = v;
    }
  }
});