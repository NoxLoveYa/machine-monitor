import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { installDom, writes } from './support/fake-dom.mjs';
import { createSpark, sparkPaths } from '../public/sparkline.js';
import { mountSpotlight, zoomOf } from '../public/motion.js';

const motion = { matches: false };
let dom;
before(() => {
  dom = installDom();
  globalThis.matchMedia = () => motion;
});
after(() => dom.restore());

test('sparkPaths: one unit of x per sample, the newest at the right edge; 0 % sits 3 above the bottom, 100 % 5 below the top', () => {
  assert.deepEqual(sparkPaths([], 52), { line: '', area: '' });
  assert.deepEqual(sparkPaths([50], 52), { line: '', area: '' }, 'one sample is not a line');
  assert.deepEqual(sparkPaths([0, 50, 100], 52), { line: 'M87,49.0L88,27.0L89,5.0', area: 'M87,49.0L88,27.0L89,5.0L89,52L87,52Z' });
  const full = sparkPaths(Array.from({ length: 90 }, () => 10), 44).line;
  assert.ok(full.startsWith('M0,37.4L1,37.4') && full.endsWith('L89,37.4'), 'ninety samples span the whole viewBox of 89 units (10 % of a 44-high frame is y 37.4)');
  assert.equal(sparkPaths([-20, 300], 52).line, 'M88,49.0L89,5.0', 'out-of-range values are clamped to the frame');
});

test('createSpark: the same revision writes nothing, a new one writes the line and the area once; the tone is data-tone; the gradient id is its own', () => {
  const a = createSpark(52);
  const b = createSpark(52);
  const id = (s) => s.el.children[0].children[0].attrs.id;
  assert.match(id(a), /^spark-\d+$/);
  assert.notEqual(id(a), id(b));
  const [area, line] = a.el.children[1].children;
  assert.equal(area.attrs.fill, `url(#${id(a)})`);
  assert.equal(a.el.attrs['aria-hidden'], 'true');
  assert.equal(a.el.attrs.viewBox, '0 0 89 52');
  assert.equal(a.el.attrs.preserveAspectRatio, 'none');
  a.set([10, 20, 30], 1);
  assert.equal(line.attrs.d, 'M87,44.6L88,40.2L89,35.8');
  assert.equal(area.attrs.d, 'M87,44.6L88,40.2L89,35.8L89,52L87,52Z');
  writes.count = 0;
  a.set([10, 20, 30], 1);
  a.set([99, 99, 99], 1);
  assert.equal(writes.count, 0, 'the same revision: not one write');
  a.set([10, 20, 30, 40], 2);
  assert.equal(writes.count, 2, 'a new sample: the line and the area, one write each');
  a.tone('red');
  assert.equal(a.el.dataset.tone, 'red');
  a.hide(true);
  assert.equal(a.el.hidden, true, 'hidden is an attribute (an SVG element has no hidden property)');
  a.hide(false);
  assert.equal(a.el.hidden, false);
});

test('createSpark: a new sample glides one unit over a poll with a transform animation; never the first draw, a jump of revisions, reduced motion or a hidden tab', () => {
  const calls = [];
  const spark = createSpark(52);
  const group = spark.el.children[1];
  group.animate = (frames, options) => {
    const call = { frames, options, cancelled: false };
    calls.push(call);
    return { cancel: () => { call.cancelled = true; } };
  };
  spark.set([1, 2], 1);
  assert.equal(calls.length, 0, 'the first draw lands');
  spark.set([1, 2, 3], 2);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].frames, [{ transform: 'translateX(1px)' }, { transform: 'translateX(0)' }]);
  assert.deepEqual(calls[0].options, { duration: 2000, easing: 'linear' });
  spark.set([1, 2, 3, 4], 3);
  assert.equal(calls[0].cancelled, true, 'a sample that arrives early takes over from the glide');
  assert.equal(calls.length, 2);
  spark.set([1, 2, 3, 4], 3);
  assert.equal(calls.length, 2, 'the same revision does not glide again');
  spark.set([1, 2, 3, 4, 5], 9);
  assert.equal(calls.length, 2, 'a jump of several samples (a hidden tab came back) is not a glide');
  motion.matches = true;
  spark.set([1, 2, 3, 4, 5, 6], 10);
  assert.equal(calls.length, 2, 'reduced motion: the end state');
  motion.matches = false;
  dom.document.hidden = true;
  spark.set([1, 2, 3, 4, 5, 6, 7], 11);
  assert.equal(calls.length, 2, 'a hidden tab: nothing to animate');
  dom.document.hidden = false;
  const plain = createSpark(52);
  assert.doesNotThrow(() => { plain.set([1, 2], 1); plain.set([1, 2, 3], 2); }, 'no Web Animations API: no glide, no error');
});

test('zoomOf and the spotlight: the pointer position is divided by the zoom the element is drawn at (currentCSSZoom, else drawn over layout size)', () => {
  assert.equal(zoomOf({ currentCSSZoom: 1.15, offsetWidth: 100 }, { width: 100 }), 1.15);
  assert.equal(zoomOf({ currentCSSZoom: 1, offsetWidth: 100 }, { width: 100 }), 1);
  assert.equal(zoomOf({ offsetWidth: 200 }, { width: 230 }), 1.15, 'a browser without currentCSSZoom: the drawn width over the layout width');
  assert.equal(zoomOf({ offsetWidth: 0 }, { width: 0 }), 1);
  assert.equal(zoomOf({ currentCSSZoom: NaN, offsetWidth: 0 }, { width: 50 }), 1);
  assert.equal(zoomOf({ currentCSSZoom: 0 }, { width: 50 }), 1, 'nonsense falls back to 1');
  assert.equal(zoomOf({ currentCSSZoom: 40, offsetWidth: 1 }, { width: 1 }), 1, 'and so does an absurd zoom');

  const frames = [];
  const savedRaf = globalThis.requestAnimationFrame;
  globalThis.requestAnimationFrame = (fn) => { frames.push(fn); return frames.length; };
  try {
    const doc = dom.document;
    const spot = doc.createElement('div');
    spot.classList.add('spot');
    doc.body.append(spot);
    spot.getBoundingClientRect = () => ({ left: 200, top: 100, width: 230, height: 115 });
    spot.currentCSSZoom = 1.15;
    mountSpotlight(doc);
    dom.fire('pointermove', { target: spot, clientX: 430, clientY: 215 });
    frames.shift()();
    assert.deepEqual([spot.style.props['--mx'], spot.style.props['--my']], ['200px', '100px'], '(430 - 200) / 1.15 and (215 - 100) / 1.15');
    delete spot.currentCSSZoom;
    spot.offsetWidth = 200; // laid out 200, drawn 230: the zoom is 1.15 again
    dom.fire('pointermove', { target: spot, clientX: 315, clientY: 157.5 });
    frames.shift()();
    assert.deepEqual([spot.style.props['--mx'], spot.style.props['--my']], ['100px', '50px'], 'the fallback gives the same answer');
  } finally {
    globalThis.requestAnimationFrame = savedRaf;
  }
});
