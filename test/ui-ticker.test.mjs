import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { installDom, writes } from './support/fake-dom.mjs';
import { ticker } from '../public/motion.js';

let dom;
afterEach(() => dom && dom.restore());

const strips = (el) => el.querySelectorAll('.s').map((s) => s.style.props['--d']);

test('ticker: digits become strips that roll by --d; the text is in a hidden span for screen readers', () => {
  dom = installDom();
  const el = dom.document.createElement('span');
  const tk = ticker(el);
  tk.set('4m 29s');
  assert.equal(el.classes.has('tk'), true);
  assert.deepEqual(strips(el), ['4', '2', '9']);
  assert.equal(el.querySelector('.sr-only').textContent, '4m 29s');
  assert.deepEqual(el.querySelectorAll('.d').map((d) => d.attrs['aria-hidden']), ['true', 'true', 'true']);
});

test('ticker: the same shape only moves the strips (the same elements), another shape is rebuilt, the same text writes nothing', () => {
  dom = installDom();
  const el = dom.document.createElement('span');
  const tk = ticker(el);
  tk.set('59s');
  const first = el.querySelectorAll('.s');
  tk.set('58s');
  assert.deepEqual(el.querySelectorAll('.s'), first, 'the same strip elements');
  assert.deepEqual(strips(el), ['5', '8']);
  assert.equal(el.querySelector('.sr-only').textContent, '58s');
  writes.count = 0;
  tk.set('58s');
  assert.equal(writes.count, 0, 'nothing changed, nothing written');
  tk.set('1m 00s');
  assert.deepEqual(strips(el), ['1', '0', '0'], 'a new shape: rebuilt');
  tk.set('100%');
  assert.deepEqual(strips(el), ['1', '0', '0']);
  assert.equal(el.textContent.endsWith('%'), true);
  tk.set('—');
  assert.deepEqual(strips(el), [], 'a value without digits has no strips');
  assert.equal(el.querySelector('.sr-only').textContent, '—');
});

test('ticker: the first text lands without a roll (data-still on the element until the next frame); later texts roll', () => {
  dom = installDom();
  const frames = [];
  const saved = globalThis.requestAnimationFrame;
  globalThis.requestAnimationFrame = (fn) => frames.push(fn);
  try {
    const el = dom.document.createElement('span');
    const tk = ticker(el);
    tk.set('58%');
    assert.equal('still' in el.dataset, true, 'the first text is written still');
    assert.equal(frames.length, 1);
    frames.shift()();
    assert.equal('still' in el.dataset, false, 'the next frame lets the strips roll again');
    tk.set('59%');
    assert.equal('still' in el.dataset, false, 'a later text rolls');
    assert.equal(frames.length, 0);
    tk.set('100%');
    assert.equal('still' in el.dataset, false, 'a new shape is rebuilt, never marked still after the first text');
  } finally {
    if (saved) globalThis.requestAnimationFrame = saved;
    else delete globalThis.requestAnimationFrame;
  }
});

test('ticker: an elapsed time never rolls (every digit is data-still, whether it is the seconds or the minutes); a percentage rolls', () => {
  dom = installDom();
  const el = dom.document.createElement('span');
  const tk = ticker(el);
  const stills = () => el.querySelectorAll('.d').map((d) => 'still' in d.dataset);
  tk.set('4m 29s');
  assert.deepEqual(stills(), [true, true, true]);
  tk.set('4m 30s');
  assert.deepEqual(strips(el), ['4', '3', '0']);
  assert.deepEqual(stills(), [true, true, true], 'the same shape keeps the mark');
  tk.set('59s');
  assert.deepEqual(stills(), [true, true]);
  tk.set('1h 04m');
  assert.deepEqual(stills(), [true, true, true], 'the minutes of an elapsed time do not roll either');
  tk.set('47%');
  assert.deepEqual(stills(), [false, false], 'only the counters and their percentages roll');
});

test('ticker: { roll: false } never rolls any text (only the four counters of the page roll)', () => {
  dom = installDom();
  const el = dom.document.createElement('span');
  const tk = ticker(el, { roll: false });
  const stills = () => el.querySelectorAll('.d').map((d) => 'still' in d.dataset);
  tk.set('47%');
  assert.deepEqual(stills(), [true, true]);
  tk.set('48%');
  assert.deepEqual(strips(el), ['4', '8']);
  assert.deepEqual(stills(), [true, true]);
});

test('ticker: only what follows the last digit is the unit (class u); a "." or "/" between digits and a text without digits are not', () => {
  dom = installDom();
  const el = dom.document.createElement('span');
  const tk = ticker(el);
  const units = () => el.children.filter((c) => !c.classes.has('sr-only')).map((c) => c.classes.has('u'));
  tk.set('58%');
  assert.deepEqual(units(), [false, false, true]);
  tk.set('3.8 GB');
  assert.deepEqual(el.children.filter((c) => c.classes.has('u')).map((c) => c.textContent).join(''), ' GB', 'the unit only; the "." is part of the number');
  tk.set('2/3');
  assert.deepEqual(units(), [false, false, false], 'a "/" is not a unit');
  tk.set('4m 48s');
  assert.deepEqual(el.children.filter((c) => c.classes.has('u')).map((c) => c.textContent), ['s']);
  tk.set('�');
  assert.deepEqual(units(), [false], 'a placeholder keeps the colour of the digits');
});

test('ticker: reset() makes the next text a first one: rebuilt and still (no roll from the old text to the new)', () => {
  dom = installDom();
  const frames = [];
  const saved = globalThis.requestAnimationFrame;
  globalThis.requestAnimationFrame = (fn) => frames.push(fn);
  try {
    const el = dom.document.createElement('span');
    const tk = ticker(el);
    tk.set('58%');
    frames.shift()();
    const first = el.querySelectorAll('.s');
    tk.set('59%');
    assert.equal('still' in el.dataset, false, 'without a reset it rolls');
    assert.deepEqual(el.querySelectorAll('.s'), first);
    tk.reset();
    tk.set('12%');
    assert.equal('still' in el.dataset, true, 'after a reset the text lands still');
    assert.notDeepEqual(el.querySelectorAll('.s'), first, 'on new strips');
    assert.deepEqual(strips(el), ['1', '2']);
    frames.shift()();
    assert.equal('still' in el.dataset, false);
  } finally {
    if (saved) globalThis.requestAnimationFrame = saved;
    else delete globalThis.requestAnimationFrame;
  }
});
