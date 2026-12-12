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
