import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { startShader, readShaderOn, saveShaderOn } from '../public/shader.js';
import { BEAMS_FRAG } from '../public/bg-beams.js';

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
function page({ hidden = false, reduced = false, dpr = 1, size = [1000, 800], gl = glStub(), ctx = gl } = {}) {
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
  const mq = { matches: reduced, listeners: [], addEventListener: (type, fn) => mq.listeners.push(fn) };
  set('matchMedia', () => mq);
  set('requestAnimationFrame', (fn) => { queue.set(next, fn); return next++; });
  set('cancelAnimationFrame', (id) => queue.delete(id));
  return {
    canvas, gl, classes, document, window, mq,
    // the user changes "reduce motion" in the system settings while the page is open
    setReduced(value) {
      mq.matches = value;
      for (const fn of mq.listeners) fn({ matches: value });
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
    assert.equal(startShader(p.canvas, 'void main(){}'), null);
    assert.equal(p.classes.has('no-webgl'), true);
    assert.equal(p.pending(), 0, 'no frame is asked for');
    assert.equal(p.canvas.hidden, true, 'the canvas stays hidden');
  }
});

test('size: the device pixel ratio is capped at 1.5 and the canvas is half of that, and a resize follows the window', () => {
  const p = page({ dpr: 3, size: [1000, 800] });
  const gfx = startShader(p.canvas, 'x');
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
  startShader(p.canvas, 'x');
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

test('time: the clock follows the real time between frames, keeps its precision (wrapped to an hour) and never jumps after a stall', () => {
  const p = page();
  startShader(p.canvas, 'x', { still: 0 });
  p.step(10_000);
  assert.equal(p.gl.uniforms.t, 0, 'the first frame starts the clock');
  p.step(10_050);
  assert.ok(Math.abs(p.gl.uniforms.t - 0.05) < 1e-9, `moves by the elapsed time, got ${p.gl.uniforms.t}`);
  p.step(10_050 + 3_600_000); // the tab was stalled for an hour: one capped step, not a jump
  assert.ok(Math.abs(p.gl.uniforms.t - 0.15) < 1e-9, `got ${p.gl.uniforms.t}`);
  for (let now = 3_700_000, i = 0; i < 40; i++, now += 100) p.step(now);
  assert.ok(p.gl.uniforms.t < 3600 && p.gl.uniforms.t >= 0);

  const fast = page();
  startShader(fast.canvas, 'x', { still: 0, speed: () => 2 });
  fast.step(0);
  fast.step(100);
  assert.ok(Math.abs(fast.gl.uniforms.t - 0.2) < 1e-9, 'the speed scales the clock');
});

test('speed changes the clock rate without moving it: the clock is integrated, never recomputed', () => {
  const p = page();
  const gfx = startShader(p.canvas, 'x', { still: 0, uniforms: { energy: 0 }, speed: (u) => 1 + u.energy });
  p.step(0);
  for (let now = 16; now <= 1000; now += 16) p.step(now);
  const before = p.gl.uniforms.t;
  gfx.set('energy', 1);
  p.step(1016);
  const jump = p.gl.uniforms.t - before;
  assert.ok(jump > 0 && jump < 0.05, `no jump when the speed changes, moved ${jump}`);
});

test('frame rate: one frame per display refresh while visible (60 Hz and 144 Hz alike), none while hidden', () => {
  for (const hz of [60, 144]) {
    const p = page();
    const gfx = startShader(p.canvas, 'x', { uniforms: { mood: 0 } });
    let refreshes = 0;
    const before = p.gl.draws;
    for (let t = 0; t < 1000; t += 1000 / hz) {
      p.step(t);
      refreshes++;
    }
    assert.equal(p.gl.draws - before, refreshes, `a frame for each of ${refreshes} refreshes at ${hz} Hz`);
    assert.equal(gfx.stats.frames, p.gl.draws);
    assert.equal(p.canvas.hidden, false, 'the canvas shows once the harness runs');
  }
  const hidden = page({ hidden: true });
  startShader(hidden.canvas, 'x');
  assert.equal(drawnInOneSecond(hidden), 0, 'no frame while hidden');
});

test('a hidden tab: no frame is asked for, a pending one is cancelled, and the loop resumes when the tab is shown', () => {
  const p = page({ hidden: true });
  startShader(p.canvas, 'x');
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
  const gfx = startShader(p.canvas, 'x', { uniforms: { mood: 0 } });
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
  startShader(p.canvas, 'x', { uniforms: { mood: 0.5 } });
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
  startShader(still.canvas, 'x');
  assert.equal(still.pending(), 0);
  still.setReduced(false);
  assert.equal(still.pending(), 1, 'a page that started still starts moving');
});

test('a lost context is rebuilt when the browser gives it back: the program is made again and the loop resumes', () => {
  const p = page();
  startShader(p.canvas, 'x');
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
  const gfx = startShader(p.canvas, 'x', { on: false });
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
  const inert = startShader(broken.canvas, 'x', { on: false });
  inert.enable(true);
  assert.equal(broken.classes.has('no-webgl'), true, 'no WebGL when it is asked for: the fallback');
  assert.equal(broken.canvas.hidden, true);
});

test('uniforms ease towards their target while the loop runs', () => {
  const p = page();
  const gfx = startShader(p.canvas, 'x', { uniforms: { mood: 0, energy: 0.5 } });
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
  const gfx = startShader(p.canvas, 'x');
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
  startShader(off.canvas, 'x', { on: false });
  assert.equal(off.pending(), 0);
  assert.equal(off.gl.draws, 0);
  assert.equal(off.canvas.hidden, true);
});

test('a lost context stops the loop and leaves the CSS gradient', () => {
  const p = page();
  startShader(p.canvas, 'x');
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

test('the beams shader: a string with the uniforms the page sets', () => {
  assert.equal(typeof BEAMS_FRAG, 'string');
  assert.match(BEAMS_FRAG, /uniform float mood/);
  assert.match(BEAMS_FRAG, /uniform float energy/);
  assert.match(BEAMS_FRAG, /void main\(/);
});
