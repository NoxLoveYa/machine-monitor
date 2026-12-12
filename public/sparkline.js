// A sparkline: the last minutes of one load as an inline SVG (a line and a faded area under it), built with createElementNS and
// attributes only (no style attribute, no HTML). The path `d` is written once per new sample (`n` of history.js: the series' own sample count) and not at all
// between samples. One unit of x is one sample and the newest is at the right edge, so a new sample moves the whole line one unit
// to the left: with motion allowed the chart glides that unit over a poll (a Web Animations transform on the group: the compositor
// does it, the DOM is not written), instead of jumping. The colour is `data-tone` on the svg (CSS: --c); the gradient of the area
// has an id of its own (spark-N), its stops take --c from the stylesheet.

import { setAttr, setData } from './dom.js';
import { hiddenNow, reduced } from './motion.js';
import { MAX_SAMPLES } from './history.js';

const NS = 'http://www.w3.org/2000/svg';
const W = MAX_SAMPLES - 1; // the viewBox is 89 units wide: 90 samples, one unit apart
const PAD_TOP = 5;
const PAD_BOTTOM = 3;
let seq = 0;

const svg = (tag, attrs = {}, ...kids) => {
  const el = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') el.classList.add(v);
    else el.setAttribute(k, v);
  }
  for (const kid of kids) el.append(kid);
  return el;
};

// The path data of a series of percentages for a viewBox `height` high: { line, area } (empty strings for fewer than two samples).
// 0 % is PAD_BOTTOM above the bottom, 100 % PAD_TOP below the top, so the stroke is never cut at the edge.
export function sparkPaths(values, height) {
  const n = values.length;
  if (n < 2) return { line: '', area: '' };
  const span = height - PAD_TOP - PAD_BOTTOM;
  const point = (v, i) => `${W - (n - 1 - i)},${(height - PAD_BOTTOM - (Math.max(0, Math.min(100, v)) / 100) * span).toFixed(1)}`;
  const line = `M${values.map(point).join('L')}`;
  return { line, area: `${line}L${W},${height}L${W - (n - 1)},${height}Z` };
}

// -> { el, set(values, rev, { glideMs }) }. `height`: the viewBox height (the CSS height of the element is the stylesheet's).
export function createSpark(height = 52) {
  const id = `spark-${++seq}`;
  const gradient = svg('linearGradient', { id, x1: '0', y1: '0', x2: '0', y2: '1' }, svg('stop', { offset: '0', 'stop-opacity': '.28' }), svg('stop', { offset: '1', 'stop-opacity': '0' }));
  const area = svg('path', { class: 'ar', fill: `url(#${id})`, d: '' });
  const line = svg('path', { class: 'ln', d: '' });
  const group = svg('g', {}, area, line);
  const el = svg('svg', { class: 'spark', viewBox: `0 0 ${W} ${height}`, preserveAspectRatio: 'none', 'aria-hidden': 'true', focusable: 'false' }, svg('defs', {}, gradient), group);
  let shown = null; // the revision drawn
  let glide = null;
  return {
    el,
    // values: the series; rev: its revision (a new sample, a new number). The same revision writes nothing.
    set(values, rev, { glideMs = 2000 } = {}) {
      if (rev === shown) return;
      const before = shown;
      shown = rev;
      const { line: l, area: a } = sparkPaths(values, height);
      setAttr(line, 'd', l);
      setAttr(area, 'd', a);
      if (glide) glide.cancel();
      glide = null;
      if (before !== null && rev === before + 1 && values.length >= 2 && typeof group.animate === 'function' && !reduced() && !hiddenNow()) {
        glide = group.animate([{ transform: 'translateX(1px)' }, { transform: 'translateX(0)' }], { duration: glideMs, easing: 'linear' });
      }
    },
    tone(tone) {
      setData(el, 'tone', tone);
    },
    // An SVG element has no `hidden` property (setHidden would write one nobody reads): it is the attribute.
    hide(flag) {
      setAttr(el, 'hidden', flag);
    },
  };
}
