import test from 'node:test';
import assert from 'node:assert/strict';
import { syncList } from '../public/dom.js';
import { duration, bytes, formatStat, formatCores } from '../public/format.js';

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

// A tiny DOM: just what syncList uses.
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


// A fake element that syncList can move and remove, and a list that counts its moves.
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
