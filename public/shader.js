// The WebGL background: one full-screen triangle drawn by a fragment shader (bg-beams.js), cheap on purpose.
//   - the device pixel ratio is capped at 1.5 and the canvas is `scale` of the CSS size, smoothly upscaled by CSS;
//   - while the tab is visible, every n-th requestAnimationFrame is drawn, n = round(refresh rate / target), so the picture runs at
//     about 60 fps (30 fps when the device is on battery) on any display, evenly spaced; the refresh rate is a running average of
//     the rAF intervals (gaps over MAX_GAP_MS are dropped; n only changes when the ratio moves 0.6 away from it). The clock `t` advances by the real time between drawn frames (times `speed(uniforms)`), so frame timing
//     never makes it stutter;
//   - no frame while the tab is hidden or while the canvas is hidden by forced colors; one still frame under prefers-reduced-motion;
//   - without WebGL (or after a lost context) the page keeps its CSS gradient: <html class="no-webgl">;
//   - it can be turned off for good (`enable(false)`, the choice is kept in localStorage).
// The shader gets `r` (size), `t` (seconds), `m` (smoothed pointer, 0..1) and the numeric uniforms given to startShader / set().
// Nothing runs at import time.

const STORE_KEY = 'mm.shader';
const MAX_DPR = 1.5;
const EASE_S = 0.5; // time constant (seconds) of a uniform following its target
const POINTER_EASE_S = 0.25;
const MAX_DT_S = 0.1; // a longer gap (a stalled tab) does not make the beams jump
const TARGET_FPS = 60;
const BATTERY_FPS = 30;
const MAX_GAP_MS = 100; // a longer rAF gap (jank, a stall) is not a sample of the refresh rate: it is dropped
const EVERY_HYSTERESIS = 0.6; // `every` only changes when the measured ratio is further than this from it (no flip-flop near x.5)

export function readShaderOn() {
  try {
    return localStorage.getItem(STORE_KEY) !== 'off';
  } catch {
    return true; // private mode: the choice only lasts until the page closes
  }
}

export function saveShaderOn(on) {
  try {
    if (on) localStorage.removeItem(STORE_KEY);
    else localStorage.setItem(STORE_KEY, 'off');
  } catch {
    /* storage that is blocked only loses the choice */
  }
}

// GLSL shared by the shaders: precision, the standard uniforms, hash and noise.
export const GLSL_HEAD = `precision highp float;
uniform vec2 r; uniform float t; uniform vec2 m;
float hash(vec2 p){p=fract(p*vec2(123.34,456.21));p+=dot(p,p+45.32);return fract(p.x*p.y);}
`;

// The cost HUD of `?perf`: size, frame-rate target (and every how many display refreshes a frame is drawn), frames drawn, frames per
// second measured over the last second, the CPU time to submit one frame and (once, 1.5 s after the start) a benchmark of
// 300 frames each followed by a GPU wait. `gfx`: what startShader returned.
export function mountPerf(gfx) {
  const el = document.createElement('div');
  el.className = 'perf';
  document.body.append(el);
  let bench = '';
  let lastFrames = 0;
  setTimeout(() => {
    bench = `bench ${gfx.bench(300).toFixed(2)} ms/frame (300 frames, GPU finish)`;
  }, 1500);
  setInterval(() => {
    const s = gfx.stats;
    el.textContent = `shader ${s.width}x${s.height} (dpr ${s.dpr}, scale ${s.scale}) target ${s.target} fps, one frame per ${s.every} display refresh${s.every === 1 ? '' : 'es'}\nframes ${s.frames}  now ${s.frames - lastFrames} fps  cpu submit ${s.cpuMs.toFixed(3)} ms\n${bench}`;
    lastFrames = s.frames;
  }, 1000);
}

const VERTEX = 'attribute vec2 a;void main(){gl_Position=vec4(a,0.,1.);}';

// -> { set(name, value), enable(bool), bench(frames), stats } or null when there is no WebGL (the class is set).
// `speed(shownUniforms)` -> how fast the clock `t` runs (1 = real time); the clock is integrated, so a changing speed never jumps it.
// `period` (required, > 0): the clock `t` wraps to 0 after this many seconds (a float that grows for days loses its precision). The
// shader must repeat exactly with this period, or the wrap is a visible jump (see BEAMS_PERIOD_S in bg-beams.js). It throws without
// one: a default would be a wrap that jumps for any shader that does not repeat with it.
// The WebGL context is made when the shader is first turned on, so a page that starts with it "off" never makes one. A lost context
// is rebuilt (program, buffer) when the browser gives it back.
export function startShader(canvas, frag, { scale = 0.5, still = 7.5, speed = () => 1, uniforms = {}, on = true, period } = {}) {
  if (!(period > 0)) throw new TypeError('startShader: `period` (seconds the shader repeats in, > 0) is required');
  const root = document.documentElement;
  const fallback = () => {
    root.classList.toggle('no-webgl', true);
    return null;
  };
  let gl = null;
  let program = null;
  const place = new Map();
  const where = (name) => {
    if (!place.has(name)) place.set(name, gl.getUniformLocation(program, name));
    return place.get(name);
  };

  // The context, the program and the triangle. false: no WebGL, or a shader that does not build.
  function build() {
    let ctx = null;
    try {
      ctx = canvas.getContext('webgl', { antialias: false, alpha: false, depth: false, stencil: false, premultipliedAlpha: false, powerPreference: 'low-power' });
    } catch {
      ctx = null;
    }
    if (!ctx) return false;
    const compile = (type, src) => {
      const s = ctx.createShader(type);
      ctx.shaderSource(s, src);
      ctx.compileShader(s);
      return ctx.getShaderParameter(s, ctx.COMPILE_STATUS) ? s : null;
    };
    const vs = compile(ctx.VERTEX_SHADER, VERTEX);
    const fs = compile(ctx.FRAGMENT_SHADER, frag);
    if (!vs || !fs) return false;
    const p = ctx.createProgram();
    ctx.attachShader(p, vs);
    ctx.attachShader(p, fs);
    ctx.linkProgram(p);
    if (!ctx.getProgramParameter(p, ctx.LINK_STATUS)) return false;
    ctx.useProgram(p);
    ctx.bindBuffer(ctx.ARRAY_BUFFER, ctx.createBuffer());
    ctx.bufferData(ctx.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), ctx.STATIC_DRAW);
    const at = ctx.getAttribLocation(p, 'a');
    ctx.enableVertexAttribArray(at);
    ctx.vertexAttribPointer(at, 2, ctx.FLOAT, false, 0, 0);
    gl = ctx;
    program = p;
    place.clear();
    return true;
  }

  if (on && !build()) return fallback();
  const query = (q) => (typeof matchMedia === 'function' ? matchMedia(q) : { matches: false });
  const motion = query('(prefers-reduced-motion: reduce)');
  const reduced = () => motion.matches === true;
  // forced colors: the stylesheet hides the canvas, so there is nothing to draw
  const forcedColors = query('(forced-colors: active)');
  const forced = () => forcedColors.matches === true;
  const target = { ...uniforms };
  let keys = Object.keys(target);
  const shown = {};
  const pointer = [0.5, 0.6];
  const pointerTo = [0.5, 0.6];
  const stats = { frames: 0, cpuMs: 0, width: 0, height: 0, dpr: 1, scale, target: TARGET_FPS, every: 1 };
  let width = 0;
  let height = 0;
  let enabled = on;
  let lost = false;
  let raf = 0;
  let resizeRaf = 0;
  let tick = null; // the timestamp of the previous rAF callback; null after a pause
  let prev = null; // the timestamp of the previous drawn frame; null after a pause
  let skip = 0; // rAF callbacks still to skip before the next drawn frame
  let frameMs = 1000 / 60; // running average of the rAF interval (the display's refresh)
  let measured = false;
  let targetFps = TARGET_FPS;
  let clock = still; // seconds the beams have drifted
  const ratio = () => 1000 / frameMs / targetFps; // display refreshes per wanted frame
  const everyFor = () => Math.max(1, Math.round(ratio()));

  // On battery the target drops to 30 fps. A browser without the Battery API (or a refusal) stays at 60.
  try {
    navigator.getBattery().then((battery) => {
      const apply = () => {
        targetFps = battery.charging === false ? BATTERY_FPS : TARGET_FPS;
        stats.target = targetFps;
        stats.every = everyFor(); // a new target: start from the plain rounding, not from the old n
        skip = Math.min(skip, stats.every - 1);
      };
      apply();
      if (typeof battery.addEventListener === 'function') battery.addEventListener('chargingchange', apply);
    }).catch(() => {});
  } catch {
    /* no Battery API */
  }

  // The eased state for a frame `dt` seconds after the last one (0: no easing, for a redraw in place).
  function ease(dt) {
    const toPointer = 1 - Math.exp(-dt / POINTER_EASE_S);
    const toUniform = 1 - Math.exp(-dt / EASE_S);
    pointer[0] += (pointerTo[0] - pointer[0]) * toPointer;
    pointer[1] += (pointerTo[1] - pointer[1]) * toPointer;
    const snap = reduced();
    for (const k of keys) {
      const v = target[k];
      shown[k] = shown[k] === undefined || snap ? v : shown[k] + (v - shown[k]) * toUniform;
    }
  }

  // Draws with the state `ease` left; `seconds` is the value of `t`.
  function paint(seconds) {
    const t0 = performance.now();
    gl.uniform2f(where('r'), width, height);
    gl.uniform1f(where('t'), seconds);
    gl.uniform2f(where('m'), pointer[0], pointer[1]);
    for (const k of keys) gl.uniform1f(where(k), shown[k]);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    stats.frames++;
    stats.cpuMs = stats.cpuMs * 0.95 + (performance.now() - t0) * 0.05;
    canvas.classList.toggle('ready', true);
  }

  function draw(seconds, dt) {
    ease(dt);
    paint(seconds);
  }

  const usable = () => enabled && !lost && gl !== null && !forced();
  let held = false; // hold(true): the last frame stays on the canvas, nothing is drawn (the command palette is open over it)
  const shouldRun = () => usable() && !document.hidden && !reduced() && !held;
  const halt = () => {
    if (raf) cancelAnimationFrame(raf);
    raf = 0;
    tick = null;
    prev = null;
    skip = 0;
  };
  // Every n-th rAF callback is drawn (n from the measured refresh rate and the target fps). The clock moves by the time since the
  // last drawn frame, so uneven frames still give an even drift.
  function loop(now) {
    raf = 0;
    if (!shouldRun()) return;
    raf = requestAnimationFrame(loop);
    if (tick !== null) {
      const gap = now - tick;
      if (gap > 0 && gap <= MAX_GAP_MS) {
        const sample = Math.max(gap, 2);
        frameMs = measured ? frameMs + (sample - frameMs) * 0.05 : sample;
        measured = true;
      }
    }
    tick = now;
    if (skip > 0) {
      skip--;
      return;
    }
    if (Math.abs(ratio() - stats.every) > EVERY_HYSTERESIS) stats.every = everyFor();
    skip = stats.every - 1;
    const dt = prev === null ? 0 : Math.min(Math.max((now - prev) / 1000, 0), MAX_DT_S);
    prev = now;
    ease(dt);
    clock = (clock + dt * (speed(shown) || 0)) % period;
    paint(clock);
  }
  const kick = () => {
    if (!raf && shouldRun()) raf = requestAnimationFrame(loop);
  };
  const drawStill = () => {
    if (usable()) draw(still, 0);
  };

  // Sizes the canvas to the window; a size that did not change touches nothing (setting canvas.width clears it). A resized canvas
  // is blank until it is drawn, so it is drawn at once: by the loop, or here for a still page and for a loop that is between frames.
  function resize(force = false) {
    if (!gl) return;
    const dpr = Math.min(window.devicePixelRatio || 1, MAX_DPR);
    const w = Math.max(2, Math.round(window.innerWidth * dpr * scale));
    const h = Math.max(2, Math.round(window.innerHeight * dpr * scale));
    stats.dpr = dpr;
    if (!force && w === width && h === height) return;
    width = w;
    height = h;
    canvas.width = width;
    canvas.height = height;
    gl.viewport(0, 0, width, height);
    stats.width = width;
    stats.height = height;
    if (usable() && !document.hidden) draw(reduced() ? still : clock, 0);
  }

  // A window being dragged fires many resize events: one resize per frame.
  const onResize = () => {
    if (resizeRaf) return;
    resizeRaf = requestAnimationFrame(() => {
      resizeRaf = 0;
      resize();
    });
  };

  window.addEventListener('pointermove', (e) => {
    pointerTo[0] = e.clientX / window.innerWidth;
    pointerTo[1] = 1 - e.clientY / window.innerHeight;
  }, { passive: true });
  window.addEventListener('resize', onResize);
  document.addEventListener('visibilitychange', () => (document.hidden ? halt() : kick()));
  // The user changed "reduce motion" while the page was open: stop the loop and show one still frame, or start the loop again.
  if (typeof motion.addEventListener === 'function') {
    motion.addEventListener('change', () => {
      if (reduced()) {
        halt();
        drawStill();
      } else kick();
    });
  }
  // Forced colors turned on or off: the canvas is hidden by the stylesheet, so stop drawing; shown again, draw again.
  if (typeof forcedColors.addEventListener === 'function') {
    forcedColors.addEventListener('change', () => {
      if (forced()) halt();
      else if (reduced()) drawStill();
      else kick();
    });
  }
  canvas.addEventListener('webglcontextlost', (e) => {
    e.preventDefault();
    lost = true;
    halt();
    fallback();
  });
  canvas.addEventListener('webglcontextrestored', () => {
    if (!build()) return;
    lost = false;
    root.classList.toggle('no-webgl', false);
    for (const k of Object.keys(shown)) delete shown[k];
    resize(true);
    if (reduced()) drawStill();
    kick();
  });
  canvas.hidden = !enabled;
  resize();
  kick();

  return {
    stats,
    // A uniform changed: the loop eases towards it; a still page draws it at once.
    set(name, value) {
      if (target[name] === value) return;
      if (!(name in target)) keys = [...keys, name];
      target[name] = value;
      if (reduced()) drawStill();
    },
    // Stops the loop and keeps the last frame (true), or lets it run again (false). A resize while held still redraws once.
    hold(value) {
      if (held === value) return;
      held = value;
      if (value) halt();
      else kick();
    },
    enable(value) {
      if (enabled === value) return;
      enabled = value;
      canvas.hidden = !value;
      if (value) {
        if (!gl && !build()) {
          enabled = false;
          canvas.hidden = true;
          fallback();
          return;
        }
        resize(true); // the window may have changed size while it was off
        kick();
      } else halt();
    },
    // Milliseconds per frame over `frames` draws, each followed by a 1-pixel read that waits for the GPU (for the cost check).
    bench(frames = 300) {
      if (!gl) return 0;
      const px = new Uint8Array(4);
      const a = performance.now();
      for (let i = 0; i < frames; i++) {
        draw(1 + i * 0.016, 0);
        gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
      }
      return (performance.now() - a) / frames;
    },
  };
}
