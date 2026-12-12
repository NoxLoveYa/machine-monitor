// Motion helpers. The page's motion is one-shot (an entrance, a glow, a number that counts to its new value): CSS draws it, these
// functions only set and clear the marks. Nothing here runs at import time. With reduced motion, a hidden tab, or `animate` off
// (first render, the render after the tab returns) every function writes the end state at once.

import { h, setText } from './dom.js';

const TWEEN_MS = 400;
const ENTER_MS = 450; // --dur-move
const EXIT_FALLBACK_MS = 400;

let motionQuery = null; // one MediaQueryList, made on first use; it stays live, so only `.matches` is read
export const reduced = () => {
  if (!motionQuery && typeof matchMedia === 'function') motionQuery = matchMedia('(prefers-reduced-motion: reduce)');
  return Boolean(motionQuery && motionQuery.matches);
};
export const hiddenNow = () => typeof document !== 'undefined' && document.hidden === true;
const still = () => reduced() || hiddenNow();

// Runs `fn` once, when the element's own animation ends or after `ms`, whichever comes first.
function finish(el, ms, fn) {
  let done = false;
  const end = () => {
    if (done) return;
    done = true;
    clearTimeout(timer);
    if (typeof el.removeEventListener === 'function') el.removeEventListener('animationend', onEnd);
    fn();
  };
  const onEnd = (e) => {
    if (e.target === el && !e.pseudoElement) end(); // not a child's, not a ::before/::after's (the beam, the ring)
  };
  const timer = setTimeout(end, ms);
  el.addEventListener('animationend', onEnd);
}

// A new element fades and rises in once.
export function enter(el) {
  if (still()) return;
  el.dataset.enter = '';
  finish(el, ENTER_MS + 150, () => {
    delete el.dataset.enter;
  });
}

// A removed element fades out, then leaves the DOM. It is out of the key map at once (no key), so a new element with the same key
// can be created while it fades.
export function exit(el) {
  if (still() || !el.isConnected) {
    el.remove();
    return;
  }
  delete el.dataset.key;
  el.dataset.exit = '';
  el.setAttribute('inert', '');
  el.setAttribute('aria-hidden', 'true');
  finish(el, EXIT_FALLBACK_MS, () => el.remove());
}

// A view that was just switched to fades in (160 ms).
export function fade(el) {
  if (still()) return;
  el.dataset.fade = '';
  finish(el, 300, () => {
    delete el.dataset.fade;
  });
}

// What syncList takes as its last argument to animate enters and exits.
export const fx = { enter, exit };

const FLASH_MS = { done: 1300, failed: 1000, tile: 1000, sheen: 1000 };

// The same for job rows. `started`: the row keys (data-open-key) of the jobs the event feed saw start in the poll just taken. Only
// such a job gets the blue sheen: a running row that is new in the DOM (a filter change, a group expanded) did not just start.
export const rowFxFor = (started) => ({
  exit,
  enter(el) {
    enter(el);
    if (el.dataset.state === 'running' && started && started.has(el.dataset.openKey)) flash(el, 'sheen');
  },
});

// After a row was updated: a job that just became done or failed glows once, one the feed saw start sweeps once (see rowFxFor).
// `before` is the row's data-state before the update (undefined for a new row, which enters instead).
export function settled(el, before, started) {
  const now = el.dataset.state;
  if (before === undefined || before === now) return;
  if (now === 'done' || now === 'failed') flash(el, now);
  else if (now === 'running' && started && started.has(el.dataset.openKey)) flash(el, 'sheen');
}

// A one-shot effect on an element: a span that holds the glow (only its opacity moves) and removes itself. kind: done, failed,
// tile (a machine tile: the same, smaller), sheen (a new running row).
export function flash(el, kind) {
  if (still()) return;
  const span = h('span', { class: 'fx', 'data-fx': kind, 'aria-hidden': 'true' });
  el.append(span);
  finish(span, FLASH_MS[kind] || 1000, () => span.remove());
}

// ---- number tickers: one shared requestAnimationFrame loop, stopped when nothing moves ----

const active = new Map(); // element -> { from, to, start, fmt }
let raf = 0;
export const easeOut = (k) => 1 - (1 - k) ** 4;

function frame(t) {
  raf = 0;
  for (const [el, a] of active) {
    if (a.start === null) a.start = t;
    const k = Math.min(1, (t - a.start) / TWEEN_MS);
    el.tweenNow = Math.round(a.from + (a.to - a.from) * easeOut(k));
    setText(el, a.fmt(el.tweenNow));
    if (k >= 1) active.delete(el);
  }
  if (active.size) raf = requestAnimationFrame(frame);
}

// Shows the number `to` as fmt(n) in `el`; when it changed, counts there in 400 ms. `animate` false (first render, a tab that came
// back) or a still page: the text jumps. Asking again for the number already shown or on its way does nothing.
export function tween(el, to, fmt, animate = true) {
  const running = active.get(el);
  if (!animate || still() || typeof requestAnimationFrame !== 'function' || el.tweenNow === undefined || !Number.isFinite(to)) {
    active.delete(el);
    el.tweenNow = Number.isFinite(to) ? to : undefined;
    setText(el, fmt(to));
    return;
  }
  if ((running ? running.to : el.tweenNow) === to) return;
  active.set(el, { from: el.tweenNow, to, start: null, fmt });
  if (!raf) raf = requestAnimationFrame(frame);
}

// Test hook: is a frame scheduled?
export const ticking = () => raf !== 0;
