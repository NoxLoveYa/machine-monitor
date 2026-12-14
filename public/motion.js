// Motion helpers. The page's motion is one-shot (an entrance, a glow, a number that counts to its new value): CSS draws it, these
// functions only set and clear the marks. Nothing here runs at import time. With reduced motion, a hidden tab, or `animate` off
// (first render, the render after the tab returns) every function writes the end state at once.

import { h, setData, setText } from './dom.js';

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

const FLASH_MS = { done: 1300, failed: 1000, tile: 1000, sheen: 1000 };

// The same for job rows. `started`: the job keys of the jobs the event feed saw start in the poll just taken; `keyOf(el)` gives the
// job key of a row element. Only such a job gets the blue sheen: a running row that is new in the DOM (a search, a section that
// came back) did not just start.
export const rowFxFor = (started, keyOf = (el) => el.dataset.openKey) => ({
  exit,
  enter(el) {
    enter(el);
    if (el.dataset.state === 'running' && started && started.has(keyOf(el))) flash(el, 'sheen');
  },
});

// A one-shot effect on an element: a span that holds the glow (only its opacity moves) and removes itself. kind: done, failed,
// tile (a machine tile: the same, smaller), sheen (a new running row).
export function flash(el, kind) {
  if (still()) return;
  const span = h('span', { class: 'fx', 'data-fx': kind, 'aria-hidden': 'true' });
  el.append(span);
  finish(span, FLASH_MS[kind] || 1000, () => span.remove());
}

// ---- rolling digits: a big number whose digits roll (a transform in CSS) to the new value ----

const DIGITS = '0123456789'.split('');
const isDigit = (ch) => ch >= '0' && ch <= '9';

// Makes `el` a ticker. set(text): a text of the same shape (digits in the same places) only moves the digit strips; another shape
// is rebuilt. The text is also in a visually hidden span, so a screen reader reads the number, not the strips.
// Two things never roll: the first text (it lands with `data-still` on the element, which the next frame removes), and the seconds
// digit of an elapsed time ("4m 48s": a digit right before a closing "s" is `data-still` for good, it ticks every second and a roll
// that long would never rest). Every other digit rolls to its new value.
// The unit (class `u`, drawn quieter) is what follows the last digit ("%", "s", " GB"); a "." or "/" between digits, and a text
// without digits (a placeholder dash), keep the colour of the digits.
const isSecondsDigit = (chars, i) => isDigit(chars[i]) && chars[i + 1] === 's' && i + 2 === chars.length;
const lastDigit = (chars) => chars.findLastIndex(isDigit);
// "4m 48s", "1h 05m": an elapsed time. It never rolls: every digit of it is still, whatever the ticker is told.
const ELAPSED = /^(?:\d+[dhms] ?)+$/;

// `roll: false` makes a ticker whose digits never roll (they land at once): only the four counters of the page roll.
export function ticker(el, { roll = true } = {}) {
  el.classList.toggle('tk', true);
  let current = null; // the text shown
  let shape = null; // its characters
  let sr = null;
  return {
    // Forget the text shown: the next set() lands as a first text (no roll). For a view that is reused for another subject.
    reset() {
      current = null;
      shape = null;
    },
    set(value) {
      const str = String(value);
      if (str === current) return;
      const chars = [...str];
      if (current === null) {
        el.dataset.still = '';
        if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => delete el.dataset.still);
        else delete el.dataset.still;
      }
      const same = shape !== null && shape.length === chars.length && chars.every((ch, i) => isDigit(ch) === isDigit(shape[i]));
      const fixed = !roll || ELAPSED.test(str); // no digit of it rolls
      if (same) {
        chars.forEach((ch, i) => {
          const node = el.children[i + 1];
          if (isDigit(ch)) {
            setData(node, 'still', fixed || isSecondsDigit(chars, i) ? '' : null);
            node.firstChild.style.setProperty('--d', ch);
          } else setText(node, ch);
        });
        setText(sr, str);
      } else {
        sr = h('span', { class: 'sr-only', text: str });
        const unitFrom = lastDigit(chars) + 1; // 0 when there is no digit: no unit then
        el.replaceChildren(
          sr,
          ...chars.map((ch, i) => {
            if (!isDigit(ch)) return h('span', { class: unitFrom && i >= unitFrom ? 'u' : '', text: ch, 'aria-hidden': 'true' });
            const strip = h('span', { class: 's' }, ...DIGITS.map((n) => h('span', { text: n })));
            strip.style.setProperty('--d', ch);
            return h('span', { class: 'd', 'aria-hidden': 'true', 'data-still': fixed || isSecondsDigit(chars, i) ? '' : null }, strip);
          }),
        );
      }
      current = str;
      shape = chars;
    },
  };
}

// ---- cursor spotlight: one listener, throttled to a frame; `.spot` elements read --mx / --my ----

// The zoom an element is drawn at (CSS `zoom` on the window of a large screen): the pointer position is in viewport pixels, the custom
// property is read in the element's own, zoomed pixels. `currentCSSZoom` where there is one; else the drawn size over the layout size.
export function zoomOf(el, rect) {
  let z = el.currentCSSZoom;
  if (!(z > 0)) z = el.offsetWidth > 0 && rect.width > 0 ? rect.width / el.offsetWidth : 1;
  return Number.isFinite(z) && z > 0.25 && z < 8 ? z : 1;
}

export function mountSpotlight(doc = document) {
  let event = null;
  let raf = 0;
  doc.addEventListener(
    'pointermove',
    (e) => {
      event = e;
      if (raf || reduced()) return;
      raf = requestAnimationFrame(() => {
        raf = 0;
        const el = event.target && typeof event.target.closest === 'function' ? event.target.closest('.spot') : null;
        if (!el) return;
        const r = el.getBoundingClientRect();
        const z = zoomOf(el, r);
        el.style.setProperty('--mx', `${Math.round((event.clientX - r.left) / z)}px`);
        el.style.setProperty('--my', `${Math.round((event.clientY - r.top) / z)}px`);
      });
    },
    { passive: true },
  );
}
