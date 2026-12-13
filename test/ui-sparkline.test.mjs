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

// points: [time ms, percent]
const pts = (...rows) => rows.map(([s, v]) => [s * 1000, v]);

test('sparkPaths: the x axis is time (one unit a second, the newest at the right edge, 300 units wide); 0 % sits 3 above the bottom, 100 % 5 below the top', () => {
  assert.deepEqual(sparkPaths([], 52), { line: '', area: '' });
  assert.deepEqual(sparkPaths(pts([0, 50]), 52), { line: '', area: '' }, 'one point is not a line');
  assert.deepEqual(sparkPaths(pts([0, 0], [5, 50], [10, 100]), 52), { line: 'M290,49.0L295,27.0L300,5.0', area: 'M290,49.0L295,27.0L300,5.0L300,52L290,52Z' }, 'a point every 5 s is 5 units apart');
  assert.equal(sparkPaths(pts([0, 0], [1.5, 100]), 52).line, 'M298.5,49.0L300,5.0', 'a fraction of a second is a fraction of a unit');
  const full = sparkPaths(Array.from({ length: 61 }, (_, i) => [i * 5000, 10]), 44).line;
  assert.ok(full.startsWith('M0,37.4L5,37.4') && full.endsWith('L300,37.4'), 'five minutes of points span the whole viewBox of 300 units (10 % of a 44-high frame is y 37.4)');
  assert.equal(sparkPaths(pts([0, -20], [1, 300]), 52).line, 'M299,49.0L300,5.0', 'out-of-range values are clamped to the frame');
  assert.equal(sparkPaths(pts([0, 10], [100, 20]), 52).line, '', 'two points further apart than a gap are two pieces of one point: nothing to draw');
});

test('sparkPaths: a pause of more than the gap breaks the line into pieces; a piece of one point draws nothing; the area is closed per piece', () => {
  const p = pts([0, 0], [5, 50], [10, 100], [60, 0], [65, 100]);
  const { line, area } = sparkPaths(p, 52, { gapMs: 15_000 });
  assert.equal(line, 'M235,49.0L240,27.0L245,5.0M295,49.0L300,5.0', 'two pieces, a gap of 50 s between them');
  assert.equal(area, 'M235,49.0L240,27.0L245,5.0L245,52L235,52ZM295,49.0L300,5.0L300,52L295,52Z');
  assert.equal(sparkPaths(pts([0, 10], [5, 20], [60, 30]), 52, { gapMs: 15_000 }).line, 'M240,44.6L245,40.2', 'the lone point after the gap is not drawn');
  assert.equal(sparkPaths(pts([0, 10], [20, 20]), 52, { gapMs: 30_000 }).line, 'M280,44.6L300,40.2', 'the same pause is no gap for a slower machine');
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
  assert.equal(a.el.attrs.viewBox, '0 0 300 52');
  assert.equal(a.el.attrs.preserveAspectRatio, 'none');
  a.set(pts([0, 10], [5, 20], [10, 30]), 1);
  assert.equal(line.attrs.d, 'M290,44.6L295,40.2L300,35.8');
  assert.equal(area.attrs.d, 'M290,44.6L295,40.2L300,35.8L300,52L290,52Z');
  writes.count = 0;
  a.set(pts([0, 10], [5, 20], [10, 30]), 1);
  a.set(pts([0, 99], [5, 99], [10, 99]), 1);
  assert.equal(writes.count, 0, 'the same revision: not one write');
  a.set(pts([0, 10], [5, 20], [10, 30], [15, 40]), 2);
  assert.equal(writes.count, 2, 'a new point: the line and the area, one write each');
  a.tone('red');
  assert.equal(a.el.dataset.tone, 'red');
  a.hide(true);
  assert.equal(a.el.hidden, true, 'hidden is an attribute (an SVG element has no hidden property)');
  a.hide(false);
  assert.equal(a.el.hidden, false);
});

test('createSpark: a new point glides over the time since the one before, linearly, with a transform animation; never the first draw, a gap, no time passed, reduced motion or a hidden tab', () => {
  const calls = [];
  const spark = createSpark(52);
  const group = spark.el.children[1];
  group.animate = (frames, options) => {
    const call = { frames, options, cancelled: false };
    calls.push(call);
    return { cancel: () => { call.cancelled = true; } };
  };
  spark.set(pts([0, 1], [5, 2]), 1);
  assert.equal(calls.length, 0, 'the first draw lands');
  spark.set(pts([0, 1], [5, 2], [10, 3]), 2);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].frames, [{ transform: 'translateX(5px)' }, { transform: 'translateX(0)' }], 'the line moved 5 units left: it glides those 5 units');
  assert.deepEqual(calls[0].options, { duration: 5000, easing: 'linear' }, 'over the 5 s the machine took for it: the pace of the clock');
  spark.set(pts([0, 1], [5, 2], [10, 3], [12, 4]), 3);
  assert.equal(calls[0].cancelled, true, 'a point that arrives early takes over from the glide');
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1].options, { duration: 2000, easing: 'linear' }, 'a machine that reports every 2 s glides 2 s');
  spark.set(pts([0, 1], [5, 2], [10, 3], [12, 4]), 3);
  assert.equal(calls.length, 2, 'the same revision does not glide again');
  spark.set(pts([0, 1], [5, 2], [10, 3], [12, 4], [100, 5]), 4);
  assert.equal(calls.length, 2, 'after a pause longer than the gap (a hidden tab came back): a jump, not a glide');
  spark.set(pts([-60, 9], [0, 1], [5, 2], [10, 3], [12, 4], [100, 5]), 5);
  assert.equal(calls.length, 2, 'older points arriving (the history of the server) move nothing at the right edge: no glide');
  motion.matches = true;
  spark.set(pts([0, 1], [100, 5], [105, 6]), 6);
  assert.equal(calls.length, 2, 'reduced motion: the end state');
  motion.matches = false;
  dom.document.hidden = true;
  spark.set(pts([0, 1], [100, 5], [105, 6], [110, 7]), 7);
  assert.equal(calls.length, 2, 'a hidden tab: nothing to animate');
  dom.document.hidden = false;
  const plain = createSpark(52);
  assert.doesNotThrow(() => { plain.set(pts([0, 1], [5, 2]), 1); plain.set(pts([0, 1], [5, 2], [10, 3]), 2); }, 'no Web Animations API: no glide, no error');
  // the gap of a slow machine (3 intervals of 20 s): its 40 s report is a glide, not a jump
  const slow = createSpark(52);
  slow.el.children[1].animate = (frames, options) => { calls.push({ frames, options }); return { cancel() {} }; };
  const before = calls.length;
  slow.set(pts([0, 1], [40, 2]), 1, { gapMs: 60_000 });
  slow.set(pts([0, 1], [40, 2], [80, 3]), 2, { gapMs: 60_000 });
  assert.equal(calls.length, before + 1);
  assert.deepEqual(calls.at(-1).options, { duration: 40_000, easing: 'linear' });
});

test('createSpark: a glide cut short hands its remaining offset to the next one, and older points arriving do not touch the glide in progress', () => {
  motion.matches = false;
  const calls = [];
  const spark = createSpark(52);
  spark.el.children[1].animate = (frames, options) => {
    const call = { frames, options, cancelled: false, currentTime: 0 };
    calls.push(call);
    return { get currentTime() { return call.currentTime; }, cancel: () => { call.cancelled = true; } };
  };
  spark.set(pts([0, 1], [5, 2]), 1);
  spark.set(pts([0, 1], [5, 2], [10, 3]), 2);
  assert.deepEqual(calls[0].frames[0], { transform: 'translateX(5px)' });
  calls[0].currentTime = 2000; // 2 of the 5 s have gone: 3 units are left
  spark.set(pts([0, 1], [5, 2], [10, 3], [12, 4]), 3);
  assert.equal(calls[0].cancelled, true);
  assert.deepEqual(calls[1].frames, [{ transform: 'translateX(5px)' }, { transform: 'translateX(0)' }], '2 units for the new point and the 3 that were left: the line is where it was drawn, it does not jump');
  assert.deepEqual(calls[1].options, { duration: 2000, easing: 'linear' });
  calls[1].currentTime = 500;
  spark.set(pts([-60, 9], [0, 1], [5, 2], [10, 3], [12, 4]), 4); // the history of the server: only older points
  assert.equal(calls.length, 2, 'no new glide');
  assert.equal(calls[1].cancelled, false, 'and the one in progress is not cancelled: no jump');
  calls[1].currentTime = 2000; // finished: nothing is left
  spark.set(pts([-60, 9], [0, 1], [5, 2], [10, 3], [12, 4], [14, 5]), 5);
  assert.deepEqual(calls[2].frames[0], { transform: 'translateX(2px)' }, 'a finished glide leaves nothing over');
  calls[2].currentTime = null; // not started yet (or already cancelled)
  spark.set(pts([-60, 9], [0, 1], [5, 2], [10, 3], [12, 4], [14, 5], [16, 6]), 6);
  assert.deepEqual(calls[3].frames[0], { transform: 'translateX(2px)' }, 'an unknown position counts as nothing left');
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
