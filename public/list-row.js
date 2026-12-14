// One row of the list (also used for the jobs inside a machine, project, Overview or attention pane): built once, then updated in
// place, every write only when the value changed. Machine data is only ever set as text.

import { h, setAttr, setData, setHidden, setText, setVar } from './dom.js';
import { icon, setIcon } from './icons.js';
import { flash, ticker } from './motion.js';
import { ratioOf } from './format.js';

let seq = 0;

// host: { select(row, event) } called when the row is clicked. The rows of the main list are options of its listbox, reached through
// the list's aria-activedescendant. `inPane` (the jobs in a detail pane): the row is a <button> inside a list item, so it is a
// normal tab stop, Enter and Space choose it, and a screen reader hears a list of buttons, not a listbox with nothing selected.
// The element returned is the one syncList keeps (the option, or the list item); `parts.rowEl` is the one that looks like a row.
export function createRow(host, { inPane = false } = {}) {
  const svg = icon('job');
  const ico = h('span', { class: 'ico' }, svg);
  const title = h('span', { class: 't' });
  const sub = h('span', { class: 's' });
  const label = h('span', { class: 'lbl' });
  const bar = h('span', { class: 'bar mini' }, h('i'));
  const pc = h('span', { class: 'pc' });
  const text = h('span', { class: 'tx' });
  const badges = h('span', { class: 'bds', hidden: true }); // the word badges of a journal job (fallback, -Local, retried, infra)
  const kids = [ico, h('span', { class: 'rt' }, h('span', { class: 'tt' }, title, badges), sub), h('span', { class: 'acc' }, label, bar, pc, text)];
  const rowEl = inPane ? h('button', { class: 'row', type: 'button' }, ...kids) : h('div', { class: 'row', role: 'option', 'aria-selected': 'false', id: `row-${++seq}` }, ...kids);
  const el = inPane ? h('div', { class: 'li', role: 'listitem' }, rowEl) : rowEl;
  el.parts = { ico, svg, title, sub, label, bar, pc, text, badges, ticker: ticker(pc, { roll: false }), row: null, state: undefined, rowEl };
  rowEl.parts = el.parts;
  rowEl.addEventListener('click', (e) => host.select(el.parts.row, e));
  return el;
}

// The badges of a row: words (`fallback`, `-Local`, `retried`, `infra`), rebuilt only when they change. A tone only repeats the word.
function syncBadges(el, badges) {
  const sig = badges.map((b) => `${b.text}|${b.tone}`).join(',');
  if (el.sig === sig) return;
  el.sig = sig;
  el.replaceChildren(...badges.map((b) => h('span', { class: 'bd', 'data-tone': b.tone || null, text: b.text })));
  setHidden(el, badges.length === 0);
}

// row: an item of list-model.js. `animate`: a change of state glows once.
export function updateRow(el, row, animate = false) {
  const p = el.parts;
  const r = p.rowEl;
  const before = p.state;
  p.row = row;
  p.state = row.state;
  setData(r, 'type', row.type);
  setData(r, 'state', row.state);
  setData(p.ico, 'tone', row.iconTone || row.tone); // the tint says what kind of thing it is; the corner dot says how it is doing
  setData(p.ico, 'st', row.st || null);
  setData(r, 'dim', row.dim ? '' : null);
  setIcon(p.svg, row.icon);
  setText(p.title, row.title);
  setText(p.sub, row.sub);
  if (p.sub.title !== row.sub) p.sub.title = row.sub;
  if (p.title.title !== row.title) p.title.title = row.title; // both lines are clipped to one line; the tooltip has the whole text
  syncBadges(p.badges, row.badges || []);
  const bar = (row.type === 'job' || row.type === 'run') && (row.state === 'running' || row.state === 'degraded') && row.ratio !== null;
  const cpu = row.type === 'machine' && row.cpu !== null && row.cpu !== undefined;
  setHidden(p.bar, !bar);
  setHidden(p.pc, !(bar || cpu));
  setHidden(p.label, !cpu);
  setHidden(p.text, bar || cpu || !row.accText);
  if (cpu) setText(p.label, 'CPU');
  if (bar) {
    setVar(p.bar.firstChild, '--p', ratioOf(row.ratio * 100));
    setData(p.bar, 'estimate', row.estimate ? '' : null);
    setData(p.bar, 'running', row.state === 'running' ? '' : null);
    setData(p.bar, 'tone', row.tone);
    p.ticker.set(`${row.pct}%`);
  } else if (cpu) p.ticker.set(`${Math.round(row.cpu)}%`);
  else {
    setText(p.text, row.accText);
    setData(p.text, 'tone', row.accTone || null);
  }
  if (animate && before !== undefined && before !== row.state) flash(r, row.type === 'machine' ? (row.state === 'online' ? 'done' : 'tile') : row.state === 'failed' ? 'failed' : row.state === 'done' ? 'done' : 'sheen');
}

// The selected look of a row, for the list's roving selection.
export const markRow = (el, selected) => setAttr(el, 'aria-selected', selected ? 'true' : 'false');
