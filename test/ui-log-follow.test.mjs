import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { installDom } from './support/fake-dom.mjs';

// The log box (public/detail-parts.js syncLog) is a scroll box: it follows the newest line, and leaves a reader who scrolled up alone.

let dom;
afterEach(() => dom?.restore());

let LINE = 20; // the height of a line; a test raises it to reflow (wrapped lines get taller)
const VIEW = 100; // five lines
let observers = [];
// A log box with the scroll metrics of a browser: the height is the lines, scrollTop is clamped to the end, and a change of it
// fires `scroll` (also when the page sets it). A ResizeObserver stand-in lets a test fire the box's resize.
function box() {
  LINE = 20;
  observers = [];
  dom = installDom();
  const saved = Object.getOwnPropertyDescriptor(globalThis, 'ResizeObserver');
  globalThis.ResizeObserver = class { constructor(fn) { observers.push(fn); } observe() {} disconnect() {} };
  const restore = dom.restore;
  dom.restore = () => {
    restore();
    if (saved) Object.defineProperty(globalThis, 'ResizeObserver', saved);
    else delete globalThis.ResizeObserver;
  };
  const el = dom.document.createElement('div');
  let top = 0;
  Object.defineProperties(el, {
    scrollHeight: { get: () => el.children.length * LINE },
    clientHeight: { get: () => Math.min(VIEW, el.children.length * LINE) },
    scrollTop: {
      get: () => top,
      set: (v) => {
        const next = Math.max(0, Math.min(v, el.scrollHeight - el.clientHeight));
        if (next === top) return;
        top = next;
        el.dispatch('scroll');
      },
    },
  });
  return el;
}
const resize = () => observers.forEach((fn) => fn());
// The text of the first line the view shows.
const firstVisible = (el) => el.children[Math.floor(el.scrollTop / LINE)].textContent;
const lines = (n, from = 0) => Array.from({ length: n }, (_, i) => `line ${from + i}`);
const { syncLog } = await import('../public/detail-parts.js');

test('a new log box shows the newest line: 30 lines, the view ends at the last one', () => {
  const el = box();
  syncLog(el, lines(30));
  assert.equal(el.children.length, 30);
  assert.equal(el.scrollTop, el.scrollHeight - el.clientHeight);
});

test('a box at its end follows the new lines', () => {
  const el = box();
  syncLog(el, lines(12));
  syncLog(el, lines(15));
  assert.equal(el.children.length, 15);
  assert.equal(el.scrollTop, 15 * LINE - VIEW, 'still at the end');
  syncLog(el, lines(30, 10)); // the box is full: the oldest lines go, the end stays the end
  assert.equal(el.children.length, 30);
  assert.equal(el.children[29].textContent, 'line 39');
  assert.equal(el.scrollTop, 30 * LINE - VIEW);
});

test('a box within a few pixels of its end counts as at the end', () => {
  const el = box();
  syncLog(el, lines(12));
  el.scrollTop -= 3;
  syncLog(el, lines(13));
  assert.equal(el.scrollTop, 13 * LINE - VIEW);
});

test('a reflow (taller lines, as after a resize) does not end the follow: the next sync still ends at the newest line', () => {
  const el = box();
  syncLog(el, lines(12));
  assert.equal(el.scrollTop, 12 * LINE - VIEW);
  LINE = 40; // the lines wrap: the end moves away without a scroll event
  assert.ok(el.scrollHeight - el.scrollTop - el.clientHeight > 4, 'the box is no longer at its end');
  syncLog(el, lines(13));
  assert.equal(el.scrollTop, el.scrollHeight - el.clientHeight);
  syncLog(el, lines(14));
  assert.equal(el.scrollTop, el.scrollHeight - el.clientHeight, 'and the one after');
});

test('a resize of the box re-pins a following box to its end, and leaves a reader who scrolled up alone', () => {
  const el = box();
  syncLog(el, lines(12));
  LINE = 40;
  resize();
  assert.equal(el.scrollTop, el.scrollHeight - el.clientHeight);
  el.scrollTop = 60;
  LINE = 60;
  resize();
  assert.equal(el.scrollTop, 60, 'the reader stays');
  syncLog(el, lines(13));
  assert.equal(el.scrollTop, 60);
});

test('the box scrolled back to its end follows again', () => {
  const el = box();
  syncLog(el, lines(12));
  el.scrollTop = 0;
  syncLog(el, lines(13));
  assert.equal(el.scrollTop, 0);
  el.scrollTop = el.scrollHeight;
  syncLog(el, lines(14));
  assert.equal(el.scrollTop, 14 * LINE - VIEW);
});

test('a reader who scrolled up is left where they are', () => {
  const el = box();
  syncLog(el, lines(20));
  el.scrollTop = 100;
  const seen = firstVisible(el);
  syncLog(el, lines(22)); // not full: lines are only appended
  assert.equal(firstVisible(el), seen, 'the view shows the same lines');
  syncLog(el, lines(22));
  assert.equal(firstVisible(el), seen, 'also when nothing changed');
  syncLog(el, lines(30, 10)); // full: the oldest lines drop off the top (a browser keeps the lines in view by scroll anchoring)
  assert.ok(el.scrollTop < el.scrollHeight - el.clientHeight, 'not pinned to the end');
});

test('a log of five lines or fewer has nothing to scroll and stays at the top', () => {
  const el = box();
  syncLog(el, lines(3));
  assert.equal(el.scrollTop, 0);
});

test('the job view\'s log box is focusable, so the keyboard can scroll it', async () => {
  const { readFileSync } = await import('node:fs');
  assert.match(readFileSync(new URL('../public/view-job.js', import.meta.url), 'utf8'), /class: 'log', role: 'log', tabindex: '0'[^)]*'aria-label': 'Log'/);
});
