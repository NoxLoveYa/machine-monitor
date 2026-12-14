import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { startShader as startShaderWith, readShaderOn, saveShaderOn, GLSL_HEAD } from '../public/shader.js';
import { BEAMS_FRAG, BEAMS_PERIOD_S } from '../public/bg-beams.js';

// The harness run against stubs: a WebGL context that counts draws, requestAnimationFrame by hand, and the page globals it reads.
// Nothing here needs a GPU or a browser.

let saved = [];
afterEach(() => {
  for (const [k, d] of saved.reverse()) {
    if (d) Object.defineProperty(globalThis, k, d);
    else delete globalThis[k];
  }
  saved = [];
});
const set = (k, v) => {
  saved.push([k, Object.getOwnPropertyDescriptor(globalThis, k)]);
  Object.defineProperty(globalThis, k, { value: v, configurable: true, writable: true });
};
// startShader needs a `period`; most tests do not care which.
const start = (canvas, frag, options = {}) => startShaderWith(canvas, frag, { period: 3600, ...options });

function glStub({ compiles = true } = {}) {
  const gl = { draws: 0, viewport: null, uniforms: {}, VERTEX_SHADER: 1, FRAGMENT_SHADER: 2, COMPILE_STATUS: 3, LINK_STATUS: 4, ARRAY_BUFFER: 5, STATIC_DRAW: 6, FLOAT: 7, TRIANGLES: 8, RGBA: 9, UNSIGNED_BYTE: 10 };
  Object.assign(gl, {
    createShader: () => ({}), shaderSource() {}, compileShader() {}, getShaderParameter: () => compiles, createProgram: () => ({}), attachShader() {}, linkProgram() {}, getProgramParameter: () => true, useProgram() {},
    createBuffer: () => ({}), bindBuffer() {}, bufferData() {}, getAttribLocation: () => 0, enableVertexAttribArray() {}, vertexAttribPointer() {}, getUniformLocation: (_p, name) => name,
    uniform1f(name, v) { gl.uniforms[name] = v; }, uniform2f(name, a, b) { gl.uniforms[name] = [a, b]; }, drawArrays() { gl.draws++; }, readPixels() {},
  });
  gl.viewport = function viewport(x, y, w, h) { gl.size = [w, h]; };
  return gl;
}

// -> { canvas, gl, html, win (window listeners), doc (document listeners), frames(), step(t), page({ hidden, reduced, dpr }) }
function page({ hidden = false, reduced = false, forced = false, dpr = 1, size = [1000, 800], gl = glStub(), ctx = gl } = {}) {
  const classes = new Set();
  const docListeners = {};
  const winListeners = {};
  const canvasListeners = {};
  const queue = new Map();
  let next = 1;
  const html = { classList: { toggle: (c, on) => (on ? classes.add(c) : classes.delete(c)) } };
  const document = { hidden, documentElement: html, addEventListener: (t, fn) => (docListeners[t] ||= []).push(fn) };
  const window = { innerWidth: size[0], innerHeight: size[1], devicePixelRatio: dpr, addEventListener: (t, fn) => (winListeners[t] ||= []).push(fn) };
  const canvasClasses = new Set();
  const canvas = { hidden: true, width: 0, height: 0, getContext: () => (typeof ctx === 'function' ? ctx() : ctx), classList: { toggle: (c, on) => (on ? canvasClasses.add(c) : canvasClasses.delete(c)) }, addEventListener: (t, fn) => (canvasListeners[t] ||= []).push(fn) };
  set('document', document);
  set('window', window);
  const media = (matches) => {
    const m = { matches, listeners: [], addEventListener: (type, fn) => m.listeners.push(fn) };
    return m;
  };
  const mq = media(reduced);
  const forcedMq = media(forced);
  set('matchMedia', (query) => (/forced-colors/.test(query) ? forcedMq : mq));
  set('requestAnimationFrame', (fn) => { queue.set(next, fn); return next++; });
  set('cancelAnimationFrame', (id) => queue.delete(id));
  return {
    canvas, gl, classes, document, window, mq,
    // the user changes "reduce motion" in the system settings while the page is open
    setReduced(value) {
      mq.matches = value;
      for (const fn of mq.listeners) fn({ matches: value });
    },
    // forced colors switched on or off while the page is open
    setForced(value) {
      forcedMq.matches = value;
      for (const fn of forcedMq.listeners) fn({ matches: value });
    },
    pending: () => queue.size,
    // runs the frames asked for so far, with timestamp t
    step(t) {
      const run = [...queue.values()];
      queue.clear();
      for (const fn of run) fn(t);
    },
    fire: (target, type, e = {}) => { for (const fn of (target === 'document' ? docListeners : target === 'window' ? winListeners : canvasListeners)[type] || []) fn(e); },
  };
}

// Runs one second of a 60 Hz display and returns how many frames the shader drew (with a pending frame, as the harness asks for one).
function drawnInOneSecond(p, from = 0) {
  const before = p.gl.draws;
  for (let t = from; t < from + 1000; t += 1000 / 60) p.step(t);
  return p.gl.draws - before;
}

test('no WebGL (no context, a context that throws, a shader that does not compile): no harness, and the CSS fallback class is set', () => {
  for (const ctx of [null, () => { throw new Error('webgl disabled'); }, glStub({ compiles: false })]) {
    const p = page({ ctx });
    assert.equal(start(p.canvas, 'void main(){}'), null);
    assert.equal(p.classes.has('no-webgl'), true);
    assert.equal(p.pending(), 0, 'no frame is asked for');
    assert.equal(p.canvas.hidden, true, 'the canvas stays hidden');
  }
});

test('size: the device pixel ratio is capped at 1.5 and the canvas is half of that, and a resize follows the window', () => {
  const p = page({ dpr: 3, size: [1000, 800] });
  const gfx = start(p.canvas, 'x');
  assert.deepEqual([p.canvas.width, p.canvas.height], [750, 600], '1000 x 1.5 x 0.5');
  assert.equal(gfx.stats.dpr, 1.5);
  p.window.innerWidth = 400;
  p.window.innerHeight = 300;
  p.fire('window', 'resize');
  assert.deepEqual([p.canvas.width, p.canvas.height], [750, 600], 'the resize waits for the frame');
  p.step(100);
  assert.deepEqual([p.canvas.width, p.canvas.height], [300, 225]);
  assert.deepEqual(p.gl.size, [300, 225], 'the viewport follows');
  p.window.devicePixelRatio = 1;
  p.fire('window', 'resize');
  p.step(200);
  assert.deepEqual([p.canvas.width, p.canvas.height], [200, 150], 'the pixel ratio is read at each resize (a window moved to another screen)');
  assert.equal(gfx.stats.dpr, 1);
});

test('resize: a burst of events is one resize, a size that did not change touches nothing, and a resized canvas is drawn at once', () => {
  const p = page();
  start(p.canvas, 'x');
  p.step(0);
  let sets = 0;
  let width = p.canvas.width;
  Object.defineProperty(p.canvas, 'width', { get: () => width, set: (v) => { sets++; width = v; } });
  for (let i = 0; i < 20; i++) p.fire('window', 'resize');
  assert.equal(p.pending(), 2, 'one frame for the loop, one for the resize');
  p.step(50);
  assert.equal(sets, 0, 'the window did not change size: the canvas is not cleared');
  p.window.innerWidth = 600;
  for (let i = 0; i < 20; i++) p.fire('window', 'resize');
  const before = p.gl.draws;
  p.step(60);
  assert.equal(sets, 1, 'a burst is one resize');
  assert.ok(p.gl.draws >= before + 1, 'the blank canvas is drawn in the same frame');
});

// Runs `ms` of a display at `hz` from timestamp `from`; returns the timestamps of the frames the shader drew.
function drawTimes(p, hz, ms, from = 0) {
  const times = [];
  for (let t = from; t < from + ms; t += 1000 / hz) {
    const before = p.gl.draws;
    p.step(t);
    if (p.gl.draws > before) times.push(t);
  }
  return times;
}

test('time: the clock follows the real time between frames and never jumps after a stall', () => {
  const p = page();
  start(p.canvas, 'x', { still: 0 });
  p.step(10_000);
  assert.equal(p.gl.uniforms.t, 0, 'the first frame starts the clock');
  p.step(10_050);
  assert.ok(Math.abs(p.gl.uniforms.t - 0.05) < 1e-9, `moves by the elapsed time, got ${p.gl.uniforms.t}`);
  p.step(10_050 + 3_600_000); // the tab was stalled for an hour: one capped step, not a jump
  assert.ok(Math.abs(p.gl.uniforms.t - 0.15) < 1e-9, `got ${p.gl.uniforms.t}`);

  const fast = page();
  start(fast.canvas, 'x', { still: 0, speed: () => 2 });
  fast.step(0);
  fast.step(100);
  assert.ok(Math.abs(fast.gl.uniforms.t - 0.2) < 1e-9, 'the speed scales the clock');
});

test('period is required: startShader throws without a positive one, before it touches the page', () => {
  const p = page();
  for (const period of [undefined, 0, -5, NaN]) {
    assert.throws(() => startShaderWith(p.canvas, 'x', period === undefined ? {} : { period }), /period/, `period ${String(period)}`);
  }
  assert.throws(() => startShaderWith(p.canvas, 'x'), /period/);
  assert.equal(p.pending(), 0);
  assert.equal(p.gl.draws, 0);
});

test('time: the clock wraps at `period`, each step still moving it by dt x speed modulo the period', () => {
  for (const period of [3600, 2500]) {
    const limit = period;
    const p = page();
    start(p.canvas, 'x', { still: 0, speed: () => 1e4, period });
    p.step(0);
    let previous = p.gl.uniforms.t;
    let wraps = 0;
    for (let now = 100; now <= 5000; now += 100) {
      p.step(now);
      const t = p.gl.uniforms.t;
      assert.ok(t >= 0 && t < limit, `t ${t} inside [0, ${limit})`);
      const step = (((t - previous) % limit) + limit) % limit;
      assert.ok(Math.abs(step - ((0.1 * 1e4) % limit)) < 1e-6, `moved by dt x speed mod period, got ${step}`);
      if (t < previous) wraps++;
      previous = t;
    }
    assert.ok(wraps >= 1, 'the clock went past the period');
  }
});

test('speed changes the clock rate without moving it: the clock is integrated, never recomputed', () => {
  const p = page();
  const gfx = start(p.canvas, 'x', { still: 0, uniforms: { energy: 0 }, speed: (u) => 1 + u.energy });
  p.step(0);
  for (let now = 16; now <= 1000; now += 16) p.step(now);
  const before = p.gl.uniforms.t;
  gfx.set('energy', 1);
  p.step(1016);
  const jump = p.gl.uniforms.t - before;
  assert.ok(jump > 0 && jump < 0.05, `no jump when the speed changes, moved ${jump}`);
});

test('frame rate: about 60 draws per second at 60, 120 and 144 Hz, evenly spaced, none while hidden', () => {
  // [display Hz, expected draws per second]: every n-th refresh with n = round(Hz / 60), so 144 Hz gives 72
  for (const [hz, expected] of [[60, 60], [120, 60], [144, 72]]) {
    const p = page();
    const gfx = start(p.canvas, 'x', { uniforms: { mood: 0 } });
    const times = drawTimes(p, hz, 4000);
    const settled = times.filter((t) => t >= 1000); // the refresh-rate average needs a moment to settle
    const perSecond = settled.length / 3;
    assert.ok(Math.abs(perSecond - expected) <= 1.5, `${hz} Hz: ${perSecond} draws/s, expected ${expected}`);
    const gaps = settled.slice(1).map((t, i) => t - settled[i]);
    assert.ok(Math.max(...gaps) - Math.min(...gaps) < 1e-6, `${hz} Hz: evenly spaced, gaps ${Math.min(...gaps)}..${Math.max(...gaps)} ms`);
    assert.equal(gfx.stats.frames, p.gl.draws);
    assert.equal(p.canvas.hidden, false, 'the canvas shows once the harness runs');
  }
  const hidden = page({ hidden: true });
  start(hidden.canvas, 'x');
  assert.equal(drawnInOneSecond(hidden), 0, 'no frame while hidden');
});

// A display at `hz` whose refresh timestamps wobble by +-`jitter` ms (a fixed pseudo-random sequence) and that stalls for 120 ms every
// `jankEvery` refreshes. Returns the refreshes (not milliseconds) between drawn frames after `settle` ms, and every `stats.every` seen
// on a drawn frame after it.
function runDisplay(p, gfx, hz, ms, { jitter = 0, jankEvery = 0, settle = 2000 } = {}) {
  let seed = 7;
  const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const everies = new Set();
  const gaps = new Set();
  let last = null;
  let refresh = 0;
  for (let t = 0; t < ms; t += 1000 / hz + (random() - 0.5) * 2 * jitter) {
    refresh++;
    if (jankEvery && refresh % jankEvery === 0) t += 120;
    const before = p.gl.draws;
    p.step(t);
    if (p.gl.draws === before || t < settle) continue;
    everies.add(gfx.stats.every);
    if (last !== null) gaps.add(refresh - last);
    last = refresh;
  }
  return { everies: [...everies], gaps: [...gaps] };
}

test('frame skip does not judder near x.5 ratios: 90 Hz with timing jitter keeps one gap size', () => {
  const p = page();
  const gfx = start(p.canvas, 'x');
  const { everies, gaps } = runDisplay(p, gfx, 90, 12_000, { jitter: 0.3 });
  assert.equal(everies.length, 1, `every stays put, saw ${everies}`);
  assert.equal(gaps.length, 1, `one gap size, saw ${gaps}`);
});

test('frame skip on battery: 75 Hz (2.5 refreshes per frame) keeps one gap size; a new target moves n at once', async () => {
  const listeners = [];
  const battery = { charging: false, addEventListener: (type, fn) => type === 'chargingchange' && listeners.push(fn) };
  set('navigator', { getBattery: () => Promise.resolve(battery) });
  const p = page();
  const gfx = start(p.canvas, 'x');
  await Promise.resolve();
  const { everies, gaps } = runDisplay(p, gfx, 75, 12_000, { jitter: 0.3 });
  assert.equal(everies.length, 1, `every stays put, saw ${everies}`);
  assert.equal(gaps.length, 1, `one gap size, saw ${gaps}`);

  // 60 Hz: 60 fps target -> n = 1; unplugged -> 30 fps -> n = 2, and plugged in again -> 1
  const q = page();
  const slow = start(q.canvas, 'x');
  await Promise.resolve();
  battery.charging = true;
  for (const fn of listeners) fn();
  drawTimes(q, 60, 3000);
  assert.equal(slow.stats.every, 1);
  battery.charging = false;
  for (const fn of listeners) fn();
  assert.equal(slow.stats.every, 2, 'the target switch sets n at once');
  drawTimes(q, 60, 1000, 3000);
  assert.equal(slow.stats.every, 2);
  battery.charging = true;
  for (const fn of listeners) fn();
  assert.equal(slow.stats.every, 1);
});

test('a long rAF gap (jank) is dropped, not averaged: 144 Hz with a 120 ms stall every 2 s keeps n at 2', () => {
  const p = page();
  const gfx = start(p.canvas, 'x');
  const { everies } = runDisplay(p, gfx, 144, 14_000, { jankEvery: 288 });
  assert.deepEqual(everies, [2]);
});

test('frame rate on battery: 30 draws per second, 60 again when the charger is plugged in; no Battery API or a refusal: 60', async () => {
  const listeners = [];
  const battery = { charging: false, addEventListener: (type, fn) => type === 'chargingchange' && listeners.push(fn) };
  set('navigator', { getBattery: () => Promise.resolve(battery) });
  for (const hz of [60, 120]) {
    const p = page();
    start(p.canvas, 'x');
    await Promise.resolve();
    const perSecond = drawTimes(p, hz, 4000).filter((t) => t >= 1000).length / 3;
    assert.ok(Math.abs(perSecond - 30) <= 1.5, `${hz} Hz on battery: ${perSecond} draws/s`);
  }
  const p = page();
  start(p.canvas, 'x');
  await Promise.resolve();
  drawTimes(p, 60, 1000);
  battery.charging = true;
  for (const fn of listeners) fn();
  const plugged = drawTimes(p, 60, 3000, 1000).length / 3;
  assert.ok(Math.abs(plugged - 60) <= 1.5, `plugged in: ${plugged} draws/s`);

  set('navigator', { getBattery: () => Promise.reject(new Error('denied')) });
  const refused = page();
  start(refused.canvas, 'x');
  await Promise.resolve();
  assert.ok(drawTimes(refused, 60, 1000).length >= 59, 'a refusal keeps 60');
  set('navigator', {});
  const none = page();
  start(none.canvas, 'x');
  assert.ok(drawTimes(none, 60, 1000).length >= 59, 'no getBattery keeps 60');
});

test('a pause resets the clock step: the first frame after hidden, turned off or reduced motion does not advance the clock', () => {
  const resumes = [
    ['hidden then shown', (p) => { p.document.hidden = true; p.fire('document', 'visibilitychange'); }, (p) => { p.document.hidden = false; p.fire('document', 'visibilitychange'); }],
    ['enable(false) then enable(true)', (p, gfx) => gfx.enable(false), (p, gfx) => gfx.enable(true)],
    ['reduced then normal', (p) => p.setReduced(true), (p) => p.setReduced(false)],
    ['forced colors then normal', (p) => p.setForced(true), (p) => p.setForced(false)],
  ];
  for (const [name, pause, resume] of resumes) {
    const p = page();
    const gfx = start(p.canvas, 'x', { still: 0 });
    for (let now = 0; now <= 200; now += 20) p.step(now);
    const before = p.gl.uniforms.t;
    assert.ok(before > 0, `${name}: the clock runs`);
    pause(p, gfx);
    resume(p, gfx);
    p.step(60_200); // a minute later
    assert.equal(p.gl.uniforms.t, before, `${name}: the first frame does not advance t`);
    p.step(60_220);
    assert.ok(Math.abs(p.gl.uniforms.t - before - 0.02) < 1e-9, `${name}: then it moves by the real step`);
  }
});

test('forced colors: no frame while the stylesheet hides the canvas, the loop returns when it is shown again', () => {
  const p = page({ forced: true });
  start(p.canvas, 'x');
  assert.equal(p.pending(), 0, 'starting under forced colors asks for nothing');
  assert.equal(p.gl.draws, 0);
  p.setForced(false);
  assert.equal(p.pending(), 1, 'forced colors off: the loop starts');
  p.step(0);
  p.step(16);
  assert.ok(p.gl.draws >= 2);
  p.setForced(true);
  assert.equal(p.pending(), 0, 'forced colors on: the pending frame is cancelled');
  const draws = p.gl.draws;
  p.window.innerWidth = 500;
  p.fire('window', 'resize');
  p.step(32);
  assert.equal(p.gl.draws, draws, 'not even a resize draws while it is hidden');
  p.document.hidden = false;
  p.fire('document', 'visibilitychange');
  assert.equal(p.pending(), 0, 'showing the tab does not start it either');

  const still = page({ reduced: true });
  start(still.canvas, 'x');
  still.setForced(true);
  const drawn = still.gl.draws;
  still.setForced(false);
  assert.equal(still.gl.draws, drawn + 1, 'reduced motion: one still frame when the canvas is back');
  assert.equal(still.pending(), 0);
});

test('a hidden tab: no frame is asked for, a pending one is cancelled, and the loop resumes when the tab is shown', () => {
  const p = page({ hidden: true });
  start(p.canvas, 'x');
  assert.equal(p.pending(), 0, 'starting hidden asks for nothing');
  assert.equal(p.gl.draws, 0, 'and draws nothing');
  p.document.hidden = false;
  p.fire('document', 'visibilitychange');
  assert.equal(p.pending(), 1, 'shown: the loop starts');
  p.step(100);
  assert.equal(p.gl.draws, 1);
  p.document.hidden = true;
  p.fire('document', 'visibilitychange');
  assert.equal(p.pending(), 0, 'hidden: the pending frame is cancelled');
  const draws = p.gl.draws;
  p.step(200);
  assert.equal(p.gl.draws, draws, 'not one frame while hidden');
  p.document.hidden = false;
  p.fire('document', 'visibilitychange');
  p.fire('document', 'visibilitychange'); // a second event does not start a second loop
  assert.equal(p.pending(), 1);
});

test('reduced motion: one still frame, never a loop; a changed uniform draws one more', () => {
  const p = page({ reduced: true });
  const gfx = start(p.canvas, 'x', { uniforms: { mood: 0 } });
  assert.equal(p.gl.draws, 1, 'one still frame');
  assert.equal(p.pending(), 0, 'no loop');
  gfx.set('mood', 1);
  assert.equal(p.gl.draws, 2, 'a new state redraws the still image');
  assert.equal(p.gl.uniforms.mood, 1, 'at once, without easing');
  gfx.set('mood', 1);
  assert.equal(p.gl.draws, 2, 'the same value draws nothing');
  p.window.innerWidth = 500;
  p.fire('window', 'resize');
  p.step(16);
  assert.equal(p.gl.draws, 3, 'a resize blanks the canvas, so the still frame is drawn again');
  p.document.hidden = false;
  p.fire('document', 'visibilitychange');
  assert.equal(p.pending(), 0, 'showing the tab does not start a loop either');
});

test('reduced motion changed while the page is open: the loop stops and one still frame is drawn; turned off again, the loop returns', () => {
  const p = page();
  start(p.canvas, 'x', { uniforms: { mood: 0.5 } });
  p.step(0);
  assert.equal(p.pending(), 1, 'the loop runs');
  const draws = p.gl.draws;
  p.setReduced(true);
  assert.equal(p.pending(), 0, 'the pending frame is cancelled');
  assert.equal(p.gl.draws, draws + 1, 'one still frame');
  p.step(100);
  assert.equal(p.gl.draws, draws + 1, 'and no more');
  p.setReduced(false);
  assert.equal(p.pending(), 1, 'the loop is back');
  p.step(200);
  assert.ok(p.gl.draws > draws + 1);

  const still = page({ reduced: true });
  start(still.canvas, 'x');
  assert.equal(still.pending(), 0);
  still.setReduced(false);
  assert.equal(still.pending(), 1, 'a page that started still starts moving');
});

test('a lost context is rebuilt when the browser gives it back: the program is made again and the loop resumes', () => {
  const p = page();
  start(p.canvas, 'x');
  let programs = 0;
  const create = p.gl.createProgram;
  p.gl.createProgram = () => (programs++, create());
  p.fire('canvas', 'webglcontextlost', { preventDefault() {} });
  assert.equal(p.classes.has('no-webgl'), true);
  p.fire('canvas', 'webglcontextrestored');
  assert.equal(programs, 1, 'a new program');
  assert.equal(p.classes.has('no-webgl'), false, 'the beams are back');
  assert.equal(p.pending(), 1, 'and the loop runs');
  const draws = p.gl.draws;
  p.step(1000);
  assert.ok(p.gl.draws > draws);
});

test('started "off": no WebGL context is made until it is turned on', () => {
  let asked = 0;
  const gl = glStub();
  const p = page({ ctx: () => (asked++, gl) });
  const gfx = start(p.canvas, 'x', { on: false });
  assert.ok(gfx, 'a harness comes back, and the CSS gradient stays');
  assert.equal(asked, 0, 'no context');
  assert.equal(p.classes.has('no-webgl'), false);
  p.fire('window', 'resize');
  p.step(0);
  assert.equal(asked, 0, 'a resize does not make one either');
  gfx.enable(true);
  assert.equal(asked, 1);
  assert.equal(p.canvas.hidden, false);
  assert.equal(p.pending(), 1);
  assert.ok(gl.draws >= 1, 'the first frame is drawn at once');

  const broken = page({ ctx: null });
  const inert = start(broken.canvas, 'x', { on: false });
  inert.enable(true);
  assert.equal(broken.classes.has('no-webgl'), true, 'no WebGL when it is asked for: the fallback');
  assert.equal(broken.canvas.hidden, true);
});

test('uniforms ease towards their target while the loop runs', () => {
  const p = page();
  const gfx = start(p.canvas, 'x', { uniforms: { mood: 0, energy: 0.5 } });
  p.step(0);
  assert.equal(p.gl.uniforms.mood, 0);
  gfx.set('mood', 1);
  p.step(40);
  const first = p.gl.uniforms.mood;
  assert.ok(first > 0 && first < 0.1, `a small step, got ${first}`);
  for (let t = 80; t < 4000; t += 40) p.step(t);
  assert.ok(p.gl.uniforms.mood > 0.9, 'it gets there');
  assert.equal(p.gl.uniforms.energy, 0.5);
  assert.deepEqual(p.gl.uniforms.r, [p.canvas.width, p.canvas.height], 'the shader is told the canvas size');
});

test('turned off: the loop stops and the canvas hides; turned on again it resumes; "off" at the start draws nothing', () => {
  const p = page();
  const gfx = start(p.canvas, 'x');
  p.step(0);
  gfx.enable(false);
  assert.equal(p.pending(), 0);
  assert.equal(p.canvas.hidden, true);
  const draws = p.gl.draws;
  p.step(100);
  assert.equal(p.gl.draws, draws);
  gfx.enable(true);
  assert.equal(p.canvas.hidden, false);
  assert.equal(p.pending(), 1);

  const off = page();
  start(off.canvas, 'x', { on: false });
  assert.equal(off.pending(), 0);
  assert.equal(off.gl.draws, 0);
  assert.equal(off.canvas.hidden, true);
});

test('a lost context stops the loop and leaves the CSS gradient', () => {
  const p = page();
  start(p.canvas, 'x');
  assert.equal(p.pending(), 1);
  let prevented = false;
  p.fire('canvas', 'webglcontextlost', { preventDefault: () => { prevented = true; } });
  assert.equal(prevented, true);
  assert.equal(p.pending(), 0);
  assert.equal(p.classes.has('no-webgl'), true);
});

test('the preference survives in localStorage, and a storage that throws (private mode) only loses it', () => {
  const store = new Map();
  set('localStorage', { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v), removeItem: (k) => store.delete(k) });
  assert.equal(readShaderOn(), true, 'on by default');
  saveShaderOn(false);
  assert.equal(readShaderOn(), false);
  saveShaderOn(true);
  assert.equal(readShaderOn(), true);
  set('localStorage', { getItem() { throw new Error('denied'); }, setItem() { throw new Error('denied'); }, removeItem() { throw new Error('denied'); } });
  assert.equal(readShaderOn(), true);
  assert.doesNotThrow(() => saveShaderOn(false));
  assert.doesNotThrow(() => saveShaderOn(true));
});

// Check 23, as the owner changed it (2026-12-14): the page drops its mood (html[data-mood], the glow and the spill: ui-app-render.test.mjs), but the
// beams stay exactly as they are: on by default, the same shader, with the `mood` uniform they always had. This pin passes on the commit before
// the redesign by design: it guards what must not change.
test('23: the beams are unchanged: on with an empty localStorage, and the shader keeps its mood, energy and anchor uniforms and its colour lines', () => {
  globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
  try {
    assert.equal(readShaderOn(), true, 'no key means on');
  } finally {
    delete globalThis.localStorage;
  }
  for (const line of ['uniform float mood; uniform float energy; uniform float ax; uniform float ay;', 'acc*=1.3+.15*mood;', 'vec3 crimson=mix(vec3(.9,.1,.22),vec3(.95,.3,.12),mood*.5), hot=vec3(1.,.5,.58), blue=vec3(.22,.24,.95);', 'col+=blue*g*(1.-core)*(1.-core)*.16*(1.-.4*mood);']) assert.ok(BEAMS_FRAG.includes(line), line);
});

test('the beams shader: a string with the uniforms the page sets', () => {
  assert.equal(typeof BEAMS_FRAG, 'string');
  assert.match(BEAMS_FRAG, /uniform float mood/);
  assert.match(BEAMS_FRAG, /uniform float energy/);
  assert.match(BEAMS_FRAG, /void main\(/);
});

// The clock wraps at BEAMS_PERIOD_S. That is only invisible if the picture repeats exactly then: tt = t*.05 and every sin() of tt has a
// frequency that is a multiple of .1, so the period in tt is 20π, and in t 20π/.05 = 400π.
// Every use of `tt` (the declaration `float tt=t*.05;` already removed from `body`) must be one term of a sin()/cos() argument, written
// `[...+]tt` or `[...+]tt*<decimal>`, followed by `+` or `)`: a frequency we can read. Returns the frequencies and what is wrong.
const TT_TERM = /\b(?:sin|cos)\((?:[^()]*\+)?tt(?:\*(\d+\.?\d*|\.\d+))?(?=[+)])/g;
function ttFrequencies(body) {
  const problems = [];
  const terms = [...body.matchAll(TT_TERM)].map((m) => (m[1] === undefined ? 1 : Number(m[1])));
  const uses = body.match(/\btt\b/g)?.length ?? 0;
  if (terms.length !== uses) problems.push(`${uses} uses of tt, only ${terms.length} are a sin()/cos() term of the form [...+]tt(*decimal)`);
  if (/[*/]\s*tt\b|=\s*tt\b|\btt\s*\//.test(body)) problems.push('tt is scaled, divided or copied outside a sin()/cos() term');
  for (const f of terms) if (!(Math.abs(f * 10 - Math.round(f * 10)) < 1e-9)) problems.push(`tt frequency ${f} is not a multiple of .1`);
  return { terms, problems };
}

test('the beams shader repeats every BEAMS_PERIOD_S: tt = t*.05 and each tt frequency is a multiple of .1', () => {
  assert.equal(BEAMS_PERIOD_S, 400 * Math.PI);
  assert.ok(BEAMS_FRAG.includes('float tt=t*.05;'), 'tt = t*.05, the scale BEAMS_PERIOD_S assumes');
  const body = BEAMS_FRAG.slice(GLSL_HEAD.length).replace('float tt=t*.05;', '');
  assert.doesNotMatch(body, /\bt\b/, 'only tt reads the clock');
  const { terms, problems } = ttFrequencies(body);
  assert.ok(terms.length >= 6, `found the tt terms, got ${terms.length}`);
  assert.deepEqual(problems, []);
});

test('the period check catches what would break the repeat: aliasing, scaling outside sin(), divisions, unknown or odd frequencies', () => {
  for (const ok of ['sin(tt*2.3+fi*1.9)', 'sin(fi*2.1+tt*1.3)', 'sin(fi*1.7+tt)', 'x*sin(fi*1.7+1.+tt*1.1)+cos(tt*.9)']) {
    assert.deepEqual(ttFrequencies(ok).problems, [], ok);
  }
  for (const bad of ['sin(.35*tt)', 'sin(tt/3.)', 'sin(tt*k)', 'fract(tt*.1)', 'float u=tt;sin(u*.35)', 'sin(tt*1.25)', 'sin(tt*.35)', 'sin(fi*tt)', 'sin(pow(tt,2.))', 'sin(tt)*tt', 'sin(1./tt)']) {
    assert.notDeepEqual(ttFrequencies(bad).problems, [], `${bad} must fail the check`);
  }
});

test('hold: the last frame stays and the loop stops (the palette is open over it); released, the loop returns; a hidden tab or reduced motion stay still', () => {
  const p = page();
  const gfx = start(p.canvas, 'x');
  p.step(100);
  const draws = p.gl.draws;
  assert.equal(p.pending(), 1, 'running');
  gfx.hold(true);
  assert.equal(p.pending(), 0, 'held: the pending frame is cancelled');
  p.step(200);
  p.step(300);
  assert.equal(p.gl.draws, draws, 'not one frame while held');
  gfx.hold(true);
  gfx.hold(false);
  assert.equal(p.pending(), 1, 'released: the loop starts again');
  gfx.hold(false);
  assert.equal(p.pending(), 1, 'a second release starts no second loop');
  p.step(400);
  assert.ok(p.gl.draws > draws, 'and draws');
  const reduced = page({ reduced: true });
  const still = start(reduced.canvas, 'x');
  still.hold(true);
  still.hold(false);
  assert.equal(reduced.pending(), 0, 'reduced motion never gets a loop from a release');
});

test('the beams are placed by the window: the anchor uniforms move the beams and the vignette, and (0, .33) is the picture drawn before it was a uniform', () => {
  assert.match(BEAMS_FRAG, /uniform float ax; uniform float ay;/);
  assert.match(BEAMS_FRAG, /vec2 anchor=vec2\(ax,ay\);/);
  assert.match(BEAMS_FRAG, /\+dot\(anchor-vec2\(0\.,\.33\),vec2\(\.7071\)\);/, 'the beams shift along their normal with the window');
  assert.match(BEAMS_FRAG, /length\(p-anchor-vec2\(\.22,\.1\)\)/, 'and the vignette centre follows');
  assert.equal(BEAMS_FRAG.match(/\banchor\b/g).length, 3, 'the anchor is declared once and used by those two lines only');
  // the anchor is not a time: ax and ay never meet tt, so the period check above still holds, and nothing here is added to the colour
  assert.doesNotMatch(BEAMS_FRAG, /\b(?:ax|ay)\b[^;]*\btt\b|\btt\b[^;]*\b(?:ax|ay)\b/);
});
