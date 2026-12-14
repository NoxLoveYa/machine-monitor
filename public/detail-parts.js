// Building blocks of the detail pane (job, machine, group): a metric tile, a key/value list, the collector's sections, a log, a
// history. Each is built once and then updated in place, so a poll that changes nothing writes nothing and a text selection
// inside the pane survives. Machine data is only ever set as text.

import { h, setData, setHidden, setText, setVar, syncList } from './dom.js';
import { formatStat, pctTone, ratioOf } from './format.js';
import { icon, setIcon } from './icons.js';
import { ticker } from './motion.js';
import { createSpark } from './sparkline.js';

const LOG_LINES = 30;

// A metric tile: label, a big value (rolling digits) with a unit, a line under it, and optionally a gauge: a bar, or (`spark`) the
// last minutes of that load as a sparkline bled to the tile's edges in a row of its own under the text.
export function tile(label, { gauge = false, spark = false } = {}) {
  const value = h('span');
  const unit = h('small');
  const sub = h('div', { class: 'ts' });
  const name = h('span', { text: label });
  const chart = spark ? createSpark(44) : null;
  const bar = gauge && !spark ? h('div', { class: 'bar' }, h('i')) : null;
  const el = h('div', { class: 'tile spot' }, h('div', { class: 'tl' }, name), h('div', { class: 'tv' }, value, unit), sub, bar, chart && chart.el);
  return { el, name, unit, sub, bar, chart, value: ticker(value, { roll: false }) };
}

// Fills a tile: `big` (text), `unit`, `sub`, and for a gauge the percentage (null: no bar). A sparkline tile takes its tone from the
// percentage too; the series itself goes through `t.chart.set`.
export function setTile(t, big, unit, sub, pct) {
  t.value.set(big);
  setText(t.unit, unit);
  setText(t.sub, sub);
  if (t.sub.title !== sub) t.sub.title = sub; // the subtitle is clipped to one line; the tooltip has all of it
  if (t.chart) t.chart.tone(Number.isFinite(pct) ? pctTone(pct) : 'gray');
  if (t.bar) {
    setHidden(t.bar, pct === null || pct === undefined);
    if (Number.isFinite(pct)) {
      setVar(t.bar.firstChild, '--p', ratioOf(pct));
      setData(t.bar, 'tone', pctTone(pct));
    }
  }
}

// The icon at the head of a detail pane: the same kind, tint and state dot as the row that was chosen. -> { el, set(name, tone, st) }.
export function headIcon() {
  const svg = icon('grid');
  const el = h('span', { class: 'ico lg', 'aria-hidden': 'true' }, svg);
  return {
    el,
    set(name, tone, st = null) {
      setIcon(svg, name);
      setData(el, 'tone', tone);
      setData(el, 'st', st);
    },
  };
}

// The rows of a facts list that say something: a row with no value, or "—", is left out (metadata, not a form with blanks).
export const factRows = (rows) => rows.filter(([, v]) => v && v !== '—');

// A number (with its unit, or a duration "4m 48s"): the facts list shows it brighter than the words around it.
const NUMBERISH = /^~?\d[\d.,]*(?:\s?[A-Za-z%°]{1,4})?(?:\s\d+[a-z]+)*$/;

// A <dl> of [label, text] rows: rebuilt only when the labels change, otherwise only the values are written. A number is marked
// (data-num) for the stylesheet; the label carries its text as a tooltip (it is clipped to one line).
export function syncKv(dl, rows) {
  const sig = rows.map(([k]) => k).join('\n');
  if (dl.sig !== sig) {
    dl.sig = sig;
    dl.replaceChildren(...rows.flatMap(([k]) => [h('dt', { text: k, title: k }), h('dd')]));
  }
  rows.forEach(([, v], i) => {
    const dd = dl.children[i * 2 + 1];
    setText(dd, v);
    setData(dd, 'num', NUMBERISH.test(v) ? '' : null);
  });
}

// Keeps a list of `.item` rows (label left, value right) in step with `rows` ([{ label, value, sub }]), by position.
export function syncItems(root, rows) {
  syncList(
    root,
    rows.map((r, i) => ({ ...r, i })),
    (r) => r.i,
    () => {
      const el = h('div', { class: 'item' }, h('span', { class: 'l' }), h('span', { class: 'r' }, h('b'), h('span')));
      return el;
    },
    (el, r) => {
      setText(el.firstChild, r.label);
      setText(el.lastChild.firstChild, r.value);
      setText(el.lastChild.lastChild, r.sub ? ` ${r.sub}` : '');
    },
  );
}

const itemOf = (x) => ({ label: x.label, value: x.value === '' || x.value === undefined ? '' : formatStat(x), sub: x.sub || '' });

// The collector's `sections` ([{ title, stats, items }]) as titled blocks. `root` holds them; the first call builds, the rest update.
export function syncSections(root, sections) {
  syncList(
    root,
    (sections || []).map((s, i) => ({ s, i })),
    ({ i }) => i,
    () => h('div', { class: 'dsec' }, h('h3'), h('div', { class: 'items' })),
    (el, { s }) => {
      setText(el.firstChild, s.title || '');
      setHidden(el.firstChild, !s.title);
      syncItems(el.lastChild, [...(s.stats || []).map(itemOf), ...(s.items || []).map(itemOf)]);
    },
  );
}

// A log: one line per element, keyed by the text (and how often it came before), so a new line adds one element and the lines
// the user is reading stay. `failed` lines are red. The box follows the tail: a new box, or one scrolled to its end, ends at the
// newest line after the sync; a reader who scrolled up is left where they are. Whether the reader is at the end is kept on the
// box and changed only by its `scroll` events (a reflow, as a resize or a font swap, moves the end without one), and a resize
// of the box pins it to the end again while it follows. The `scroll` event of a pin made by the page arrives a frame later, and
// a reflow (a font swap) may have moved the end by then, even moved the box itself (scroll anchoring keeps the lines in view):
// `tail.top` is where the box was put, and while following, an event that is not a move up from there is the page's own (or a
// reflow's) and pins again instead of ending the follow. Only a move up, the reader's, ends it.
const pin = (root) => {
  root.scrollTop = root.scrollHeight;
  root.tail.top = root.scrollTop;
};

export function syncLog(root, lines) {
  if (!root.tail) {
    root.tail = { on: true, top: 0 };
    root.addEventListener('scroll', () => {
      if (root.tail.on && root.scrollTop >= root.tail.top - 1) pin(root);
      else {
        root.tail.top = root.scrollTop;
        root.tail.on = root.scrollHeight - root.scrollTop - root.clientHeight < 4;
      }
    }, { passive: true });
    if (typeof ResizeObserver === 'function') new ResizeObserver(() => { if (root.tail.on) pin(root); }).observe(root);
  }
  const follow = !root.children.length || root.tail.on;
  const shown = lines.slice(-LOG_LINES);
  const seen = new Map();
  const items = shown.map((t) => {
    const n = seen.get(t) || 0;
    seen.set(t, n + 1);
    return { t, k: `${t}\u0000${n}` };
  });
  syncList(
    root,
    items,
    (x) => x.k,
    (x) => logLine(x.t),
    () => {},
  );
  if (follow) pin(root);
}

// A leading timestamp ("2026-01-02 03:04:01", "[03:04:01.250]", an ISO one with a zone) and a level word ("INFO", "[WARN]"), each in
// pieces so that the line can be put back together exactly: [1] what comes before the clock (bracket, date), [2] HH:MM:SS, [3] what
// follows it (fraction, zone, bracket), [4] the blanks, then [5] [6] [7] [8]: the level with its brackets and the blanks after it.
const LOG_LINE = /^(\[?(?:\d{4}-\d{2}-\d{2}[ T])?)(\d{2}:\d{2}:\d{2})((?:[.,]\d+)?(?:Z|[+-]\d{2}:?\d{2})?\]?)([ \t]+)(?:(\[?)(TRACE|DEBUG|INFO|NOTICE|WARN|WARNING|ERROR|FATAL|SEVERE)\b(\]?)([ \t]*))?/;

// Text that is only for copying and for a screen reader (clipped, no width): the line keeps every character it was given.
const hiddenText = (text) => (text ? h('span', { class: 'sr-only', text }) : null);

// One log line: the time (`.ts`, shown as HH:MM:SS, the whole stamp in its tooltip) and the level (`.lv`) are quiet, the message is the
// bright part. What the quiet parts do not show (date, fraction, zone, brackets) is there as hidden text, so the line's textContent is
// the line as it was written. A line that does not start with a time is the message alone. Every piece is a text node or a span with text.
function logLine(text) {
  const m = LOG_LINE.exec(text);
  const err = /error|fail|panic|fatal/i.test(text);
  if (!m) return h('div', { class: err ? 'err' : '', text: text || ' ' });
  const [head, before, clock, after, blank, open, level, close, blank2] = m;
  const stamp = `${before}${clock}${after}`.replace(/^\[|\]$/g, '');
  const kids = [h('span', { class: 'ts', title: stamp === clock ? null : stamp }, hiddenText(before), clock, hiddenText(after)), blank];
  if (level) kids.push(h('span', { class: 'lv', 'data-level': /^WARN/.test(level) ? 'warn' : level.toLowerCase() }, hiddenText(open), level, hiddenText(close)), blank2);
  kids.push(text.slice(head.length));
  return h('div', { class: err ? 'err' : '' }, ...kids);
}

// The history of a job: time and text per line.
export function syncHistory(root, history, clock) {
  syncList(
    root,
    (history || []).map((e, i) => ({ ...e, i })),
    (e) => `${e.at}:${e.text}`,
    (e) => h('div', { class: 'ev' }, h('time', { text: clock(e.at) }), h('span', { text: e.text })),
    () => {},
  );
}

// A titled block (`.dsec`) with a heading and a body.
export function block(title, ...body) {
  const heading = h('h3', { text: title });
  const el = h('div', { class: 'dsec' }, heading, ...body);
  return { el, heading };
}

// A coloured notice across the pane: icon, text.
export function banner() {
  const text = h('span');
  const svg = icon('warn');
  const el = h('div', { class: 'banner', hidden: true }, svg, text);
  return {
    el,
    set(message, tone, iconName = 'warn') {
      setHidden(el, !message);
      if (!message) return;
      setText(text, message);
      setData(el, 'tone', tone);
      setIcon(svg, iconName);
    },
  };
}
