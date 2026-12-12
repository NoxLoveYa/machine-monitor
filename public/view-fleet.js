// The fleet strip: one tile per machine, always visible. A tile is a button: click jumps to the machine's column.

import { h, setText, setAttr, setData, setHidden, syncList } from './dom.js';
import { duration, agoShort, pctTone, ratioOf, STATUS, OS_NAME } from './format.js';
import { flash, tween } from './motion.js';

// One bar row of a tile: label, 4 px bar (--p moves the fill), percent. `display: contents` in CSS lets the three cells share the grid.
function barRow(label) {
  const fill = h('i');
  const value = h('b');
  const el = h('span', { class: 'mrow' }, h('span', { text: label }), h('span', { class: 'mini' }, fill), value);
  return { el, fill, value };
}

function setBar(row, pct, animate) {
  const known = Number.isFinite(pct);
  row.fill.style.setProperty('--p', ratioOf(pct));
  setData(row.fill, 'tone', pctTone(known ? pct : 0));
  tween(row.value, known ? Math.round(pct) : NaN, (n) => (Number.isFinite(n) ? `${n}%` : '—'), animate);
}

function createTile() {
  const dot = h('span', { class: 'dot' });
  const name = h('span', { class: 'name' });
  const os = h('span', { class: 'os' });
  const cpu = barRow('CPU');
  const mem = barRow('Mem');
  const gpu = barRow('GPU');
  gpu.el.hidden = true;
  const bars = h('span', { class: 'bars' }, cpu.el, mem.el, gpu.el);
  const run = h('span', { class: 'run' });
  const bad = h('span', { class: 'bad' });
  const queue = h('span', { class: 'queue-sum' });
  const why = h('span', { class: 'why' });
  const power = h('span', { class: 'pw' });
  const root = h('button', { class: 'tile card', type: 'button' }, h('span', { class: 'l1' }, dot, name, os), bars, h('span', { class: 'l3' }, run, bad, queue, why, power));
  return { root, dot, name, os, bars, cpu, mem, gpu, run, bad, queue, why, power };
}

const powerText = (p) => {
  if (!p) return { text: '', tone: '' };
  if (p.source === 'battery') return { text: `Battery${p.percent != null ? ` ${p.percent}%` : ''}`, tone: p.percent != null && p.percent < 20 ? 'red' : '' };
  if (p.source === 'ac') return { text: p.percent != null ? `AC · ${p.percent}%` : 'AC', tone: '' };
  return { text: '', tone: '' };
};

// Offline: "Offline · 4m 05s · <ssh message>"; degraded: the reason; paused: "Paused".
// `coarse` (the accessible name) says "4m ago" instead of "4m 05s", so the name does not change every second.
function whyText(f, now, coarse = false) {
  if (f.paused) return 'Paused';
  if (f.status === 'offline') {
    const sec = f.updatedAt ? Math.max(0, (now - f.updatedAt) / 1000) : null;
    return [coarse ? '' : 'Offline', sec === null ? '' : coarse ? agoShort(sec) : duration(sec), f.error].filter(Boolean).join(' · ');
  }
  if (f.status === 'connecting') return 'Connecting…';
  if (f.status === 'degraded') return f.reason;
  return '';
}

// The name for assistive tech: "Desktop, online, CPU 62 percent, memory 41 percent, GPU 47 percent, 2 running, 1 failed".
function labelOf(f, now) {
  const [, word] = STATUS[f.paused ? 'paused' : f.status] || STATUS.offline;
  const parts = [f.name, word.toLowerCase()];
  if (f.live) {
    if (f.cpu !== null) parts.push(`CPU ${Math.round(f.cpu)} percent`);
    if (f.mem !== null) parts.push(`memory ${Math.round(f.mem)} percent`);
    if (f.gpu && f.gpu.util !== null) parts.push(`GPU ${Math.round(f.gpu.util)} percent`);
    if (f.running) parts.push(`${f.running} running`);
    if (f.failed) parts.push(`${f.failed} failed`);
  } else if (!f.paused) {
    const why = whyText(f, now, true);
    if (why) parts.push(why);
  }
  return parts.join(', ');
}

function updateTile(t, f, now, animate) {
  const status = f.paused ? 'paused' : f.status;
  const [tone] = STATUS[status] || STATUS.offline;
  // A change of state, running count or failed count: the tile glows once (never on the first draw).
  const sig = `${status}|${f.running}|${f.failed}`;
  if (animate && t.sig !== undefined && t.sig !== sig) flash(t.root, 'tile');
  t.sig = sig;
  setData(t.root, 'status', status);
  setData(t.dot, 'tone', tone);
  setText(t.name, f.name);
  setText(t.os, OS_NAME[f.os] || f.os || '');
  const showBars = !f.paused && status !== 'connecting';
  setHidden(t.bars, !showBars);
  setData(t.bars, 'dim', f.live ? '' : '1');
  if (showBars) {
    setBar(t.cpu, f.cpu ?? NaN, animate);
    setBar(t.mem, f.mem ?? NaN, animate);
    const g = f.gpu && f.gpu.util !== null ? f.gpu : null;
    setHidden(t.gpu.el, !g);
    if (g) {
      setBar(t.gpu, g.util, animate);
      // The busiest GPU's name as a tooltip on the row (the title is read up the tree from each cell).
      setAttr(t.gpu.el, 'title', f.gpu.count > 1 ? `${g.name} (busiest of ${f.gpu.count} GPUs)` : g.name);
    }
  }
  const running = f.live && f.running > 0;
  setHidden(t.run, !running);
  tween(t.run, f.running, (n) => `${n} running`, animate);
  setHidden(t.bad, !(f.live && f.failed > 0));
  tween(t.bad, f.failed, (n) => `${n} failed`, animate);
  setHidden(t.queue, !(f.live && f.queue));
  setText(t.queue, f.queue);
  const why = whyText(f, now);
  setHidden(t.why, !why);
  setText(t.why, why);
  setAttr(t.why, 'title', why && why.length > 28 ? why : null);
  const pw = f.live ? powerText(f.power) : { text: '', tone: '' };
  setHidden(t.power, !pw.text);
  setText(t.power, pw.text);
  setData(t.power, 'tone', pw.tone || null);
  setAttr(t.root, 'aria-label', labelOf(f, now));
}

// Three skeleton tiles with a loader line, before the first data.
function skeleton() {
  return Array.from({ length: 3 }, () => h('span', { class: 'tile card skeleton', 'aria-hidden': 'true' }, h('span', { class: 'sk-line' }), h('span', { class: 'sk-line short' }), h('span', { class: 'loader' })));
}

// root: the #fleet element.
export function mount(root) {
  const tiles = new Map();
  let ctx = null;
  let loading = false;
  return {
    update(model, c) {
      ctx = c;
      if (!model.state) {
        if (!loading) root.replaceChildren(...skeleton());
        loading = true;
        return;
      }
      if (loading) {
        root.replaceChildren();
        loading = false;
      }
      syncList(
        root,
        model.fleet,
        (f) => f.id,
        (f) => {
          const t = createTile();
          t.root.addEventListener('click', () => ctx.jumpToMachine(f.id));
          tiles.set(f.id, t);
          return t.root;
        },
        (el, f) => updateTile(tiles.get(f.id), f, c.now, c.animate),
        c.fx,
      );
      for (const id of [...tiles.keys()]) if (!model.fleet.some((f) => f.id === id)) tiles.delete(id);
    },
  };
}
