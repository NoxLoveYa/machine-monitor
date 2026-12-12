// The WebGL background: one full-screen triangle drawn by a fragment shader (bg-beams.js), cheap on purpose.
//   - the device pixel ratio is capped at 1.5 and the canvas is `scale` (0.5) of the CSS size, upscaled by CSS;
//   - at most 30 frames a second, 15 while nothing runs (`setActive(false)`);
//   - no frame while the tab is hidden; one still frame under prefers-reduced-motion;
//   - without WebGL (or after a lost context) the page keeps its CSS gradient: <html class="no-webgl">;
//   - it can be turned off for good (`enable(false)`, the choice is kept in localStorage).
// The shader gets `r` (size), `t` (seconds), `m` (smoothed pointer, 0..1) and the numeric uniforms given to startShader / set().
// Nothing runs at import time.

const STORE_KEY = 'mm.shader';
const MAX_DPR = 1.5;
const FRAME_SLACK_MS = 2;
const EASE = 0.04; // per frame, how fast a uniform follows its target
const POINTER_EASE = 0.06;
const WRAP_S = 3600;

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

// The cost HUD of `?perf`: size, frames drawn, frames per second measured over the last second, the CPU time to submit one frame
// and (once, 1.5 s after the start) a benchmark of 300 frames each followed by a GPU wait. `gfx`: what startShader returned.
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
    el.textContent = `shader ${s.width}x${s.height} (dpr ${s.dpr}, scale ${s.scale}) cap ${s.fps}/${s.idleFps} fps\nframes ${s.frames}  now ${s.frames - lastFrames} fps  cpu submit ${s.cpuMs.toFixed(3)} ms\n${bench}`;
    lastFrames = s.frames;
  }, 1000);
}

const VERTEX = 'attribute vec2 a;void main(){gl_Position=vec4(a,0.,1.);}';

// -> { set(name, value), setActive(bool), enable(bool), bench(frames), stats } or null when there is no WebGL (the class is set).
// The WebGL context is made when the shader is first turned on, so a page that starts with it "off" never makes one. A lost context
// is rebuilt (program, buffer) when the browser gives it back.
export function startShader(canvas, frag, { scale = 0.5, fps = 30, idleFps = 15, still = 7.5, uniforms = {}, on = true } = {}) {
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
  const motion = typeof matchMedia === 'function' ? matchMedia('(prefers-reduced-motion: reduce)') : { matches: false };
  const reduced = () => motion.matches === true;
  const target = { ...uniforms };
  const shown = {};
  const pointer = [0.5, 0.6];
  const pointerTo = [0.5, 0.6];
  const stats = { frames: 0, cpuMs: 0, width: 0, height: 0, fps, idleFps, dpr: 1, scale };
  let width = 0;
  let height = 0;
  let enabled = on;
  let active = true;
  let lost = false;
  let raf = 0;
  let resizeRaf = 0;
  let last = -Infinity;
  let lastT = 0;

  function draw(t) {
    const t0 = performance.now();
    pointer[0] += (pointerTo[0] - pointer[0]) * POINTER_EASE;
    pointer[1] += (pointerTo[1] - pointer[1]) * POINTER_EASE;
    gl.uniform2f(where('r'), width, height);
    gl.uniform1f(where('t'), (t / 1000) % WRAP_S); // a float that grows for days loses its precision: the beams restart once an hour
    gl.uniform2f(where('m'), pointer[0], pointer[1]);
    for (const [k, v] of Object.entries(target)) {
      shown[k] = shown[k] === undefined || reduced() ? v : shown[k] + (v - shown[k]) * EASE;
      gl.uniform1f(where(k), shown[k]);
    }
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    stats.frames++;
    stats.cpuMs = stats.cpuMs * 0.95 + (performance.now() - t0) * 0.05;
    canvas.classList.toggle('ready', true);
  }

  const usable = () => enabled && !lost && gl !== null;
  const shouldRun = () => usable() && !document.hidden && !reduced();
  const halt = () => {
    if (raf) cancelAnimationFrame(raf);
    raf = 0;
  };
  function loop(t) {
    raf = 0;
    if (!shouldRun()) return;
    raf = requestAnimationFrame(loop);
    if (t - last < 1000 / (active ? fps : idleFps) - FRAME_SLACK_MS) return;
    last = t;
    lastT = t;
    draw(t);
  }
  const kick = () => {
    if (!raf && shouldRun()) raf = requestAnimationFrame(loop);
  };
  const drawStill = () => {
    if (usable()) draw(still * 1000);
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
    if (usable() && !document.hidden) draw(reduced() ? still * 1000 : lastT);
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
      target[name] = value;
      if (reduced()) drawStill();
    },
    // Something is running: 30 fps, else 15.
    setActive(value) {
      active = value;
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
        draw(1000 + i * 33);
        gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
      }
      return (performance.now() - a) / frames;
    },
  };
}
