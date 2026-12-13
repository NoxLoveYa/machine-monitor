// A sparkline: the last 5 minutes of one load as an inline SVG (a line and a faded area under it), built with createElementNS and
// attributes only (no style attribute, no HTML). The x axis is time: the viewBox is WINDOW_S units wide, one unit a second, and the
// newest point sits at the right edge (x = WINDOW_S - (newest - t) / 1000), so a machine that reports every 5 s has a point every 5
// units and a pause (a jump of more than `gapMs` between points) is a gap in the line. The path `d` is written once per new point
// (`n` of history.js: the series' own count) and not at all between points. A new point moves the whole line left by the time since the
// one before: with motion allowed the chart glides that distance over that time (a Web Animations transform on the group, linear, so
// the line keeps the pace of the clock: the compositor does it, the DOM is not written). The left edge fades out (CSS mask). The colour
// is `data-tone` on the svg (CSS: --c); the gradient of the area has an id of its own (spark-N), its stops take --c from the stylesheet.

import { setAttr, setData } from './dom.js';
import { hiddenNow, reduced } from './motion.js';
import { WINDOW_MS } from './history.js';

const NS = 'http://www.w3.org/2000/svg';
const W = WINDOW_MS / 1000; // the viewBox is 300 units wide: one unit a second
const PAD_TOP = 5;
const PAD_BOTTOM = 3;
const GAP_MS = 15_000; // no interval known: a pause of more than this breaks the line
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

const round = (v) => String(Math.round(v * 10) / 10);

// The path data of a series of [time ms, percent] points in time order, for a viewBox `height` high: { line, area } (empty strings for
// fewer than two points). 0 % is PAD_BOTTOM above the bottom, 100 % PAD_TOP below the top, so the stroke is never cut at the edge.
// `gapMs`: a jump in time of more than this starts a new piece of the line; a piece of one point draws nothing.
export function sparkPaths(points, height, { gapMs = GAP_MS } = {}) {
  if (points.length < 2) return { line: '', area: '' };
  const newest = points[points.length - 1][0];
  const span = height - PAD_TOP - PAD_BOTTOM;
  const place = ([t, v]) => `${round(Math.max(0, W - (newest - t) / 1000))},${(height - PAD_BOTTOM - (Math.max(0, Math.min(100, v)) / 100) * span).toFixed(1)}`;
  const pieces = [];
  for (const p of points) {
    const last = pieces[pieces.length - 1];
    if (last && p[0] - last[last.length - 1][0] <= gapMs) last.push(p);
    else pieces.push([p]);
  }
  let line = '';
  let area = '';
  for (const piece of pieces) {
    if (piece.length < 2) continue;
    const d = `M${piece.map(place).join('L')}`;
    const from = place(piece[0]).split(',')[0];
    const to = place(piece[piece.length - 1]).split(',')[0];
    line += d;
    area += `${d}L${to},${height}L${from},${height}Z`;
  }
  return { line, area };
}

// -> { el, set(points, rev, { gapMs }), tone, hide }. `height`: the viewBox height (the CSS height of the element is the stylesheet's).
export function createSpark(height = 52) {
  const id = `spark-${++seq}`;
  const gradient = svg('linearGradient', { id, x1: '0', y1: '0', x2: '0', y2: '1' }, svg('stop', { offset: '0', 'stop-opacity': '.28' }), svg('stop', { offset: '1', 'stop-opacity': '0' }));
  const area = svg('path', { class: 'ar', fill: `url(#${id})`, d: '' });
  const line = svg('path', { class: 'ln', d: '' });
  const group = svg('g', {}, area, line);
  const el = svg('svg', { class: 'spark', viewBox: `0 0 ${W} ${height}`, preserveAspectRatio: 'none', 'aria-hidden': 'true', focusable: 'false' }, svg('defs', {}, gradient), group);
  let shown = null; // the revision drawn
  let newest = null; // the time of the newest point drawn (null: nothing that looked like a line yet)
  let glide = null;
  return {
    el,
    // points: the series; rev: its revision (a new point, a new number). The same revision writes nothing.
    set(points, rev, { gapMs = GAP_MS } = {}) {
      if (rev === shown) return;
      shown = rev;
      const { line: l, area: a } = sparkPaths(points, height, { gapMs });
      setAttr(line, 'd', l);
      setAttr(area, 'd', a);
      const before = newest;
      newest = points.length >= 2 ? points[points.length - 1][0] : null;
      // Older points only (the server's history arriving): the right edge has not moved, so a glide in progress goes on untouched.
      if (glide && newest !== null && newest === before) return;
      // A glide that is cut short leaves the line `left` units from its place: the next one starts from there, so nothing jumps.
      const ct = glide?.anim.currentTime;
      const left = glide && Number.isFinite(ct) ? Math.max(0, glide.ms - ct) / 1000 : 0;
      glide?.anim.cancel();
      glide = null;
      const dt = before !== null && newest !== null ? newest - before : 0;
      if (dt > 0 && dt <= gapMs && typeof group.animate === 'function' && !reduced() && !hiddenNow()) {
        glide = { anim: group.animate([{ transform: `translateX(${round(dt / 1000 + left)}px)` }, { transform: 'translateX(0)' }], { duration: dt, easing: 'linear' }), ms: dt };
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
