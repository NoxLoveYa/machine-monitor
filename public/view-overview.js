// The detail pane of "Overview": the whole fleet at a glance (every machine with its CPU, memory and GPU meters and its trouble) and
// what is running now. The default selection when nothing else is chosen. Built once, then updated in place every second.

import { h, setData, setHidden, setText, setVar, syncList } from './dom.js';
import { block, iconBox } from './detail-parts.js';
import { OS_NAME, pctTone, ratioOf, STATUS } from './format.js';
import { machineIcon } from './icons.js';
import { fleetText, overviewJobRows } from './list-model.js';
import { createRow, updateRow } from './list-row.js';
import { fleetOf, isStale, lastSeen } from './model.js';
import { ticker } from './motion.js';

const METERS = ['CPU', 'Memory', 'GPU'];

// One machine card: name, status, three meters and a line on what it is doing. A <button> holds phrasing content only: spans.
function createCard(host, f) {
  const ico = iconBox('desktop', 'gray');
  const name = h('b');
  const os = h('span', { class: 'os' });
  const pill = h('span', { class: 'pill' });
  const meters = METERS.map((label) => {
    const bar = h('span', { class: 'bar' }, h('i'));
    const value = h('b');
    return { bar, value: ticker(value), el: h('span', { class: 'mrow' }, h('span', { text: label }), bar, value) };
  });
  const why = h('span', { class: 'why' });
  const el = h('button', { class: 'mcard tile spot', type: 'button' }, h('span', { class: 'top' }, ico.el, h('span', { class: 'nm' }, name, os), pill), ...meters.map((m) => m.el), why);
  el.parts = { ico, name, os, pill, meters, why };
  el.addEventListener('click', (e) => host.select({ sel: `machine:${f.id}`, key: '' }, e));
  return el;
}

function updateCard(el, f, m, now) {
  const p = el.parts;
  const [tone, word] = STATUS[f.paused ? 'paused' : f.status] || STATUS.offline;
  p.ico.set(machineIcon({ os: f.os, health: { power: f.power } }), tone);
  setText(p.name, f.name);
  setText(p.os, OS_NAME[f.os] || f.os || '');
  setData(p.pill, 'tone', tone);
  setText(p.pill, word);
  setData(el, 'dim', f.live ? null : '');
  [f.cpu, f.mem, f.gpu ? f.gpu.util : null].forEach((v, i) => {
    const meter = p.meters[i];
    const shown = f.live && Number.isFinite(v);
    setHidden(meter.el, (f.live && !Number.isFinite(v)) || (i === 2 && f.gpu === null)); // a meter the machine does not report (no GPU) is left out, live or not
    setVar(meter.bar.firstChild, '--p', ratioOf(shown ? v : 0));
    setData(meter.bar, 'tone', shown ? pctTone(v) : 'gray');
    meter.value.set(shown ? `${Math.round(v)}%` : '-');
  });
  const doing = f.live ? [f.running ? `${f.running} running` : 'idle', f.failed ? `${f.failed} failed` : '', f.queue].filter(Boolean).join(' · ') : (f.paused ? 'Paused in the config' : ['Offline', lastSeen(m, now)].join(' · '));
  setText(p.why, f.reason && f.live ? `${f.reason} · ${doing}` : f.reason ? `${f.reason} · ${lastSeen(m, now)}` : doing);
  setData(p.why, 'tone', f.live ? (f.reason ? 'orange' : null) : 'gray');
}

// host: { select(row) } for a click on a machine or one of its jobs.
export function mountOverview(host) {
  const icoBox = iconBox('grid', 'accent', true);
  const crumbs = h('p', { class: 'crumbs' });
  const cards = h('div', { class: 'mcards' });
  const jobs = h('div', { class: 'jl', role: 'list', 'aria-label': 'Jobs running now' });
  const nothing = h('p', { class: 'muted' });
  const jobsBlock = block('Running now', jobs, nothing);
  const el = h('div', { class: 'dv' }, h('div', { class: 'd-head' }, icoBox.el, h('div', { class: 'hx' }, h('h2', { text: 'Overview' }), crumbs)), block('Machines', cards).el, jobsBlock.el);

  function update(data, ctx) {
    const { state, now, counts } = ctx;
    icoBox.set('grid', counts.trouble ? (counts.trouble.status === 'offline' ? 'gray' : 'orange') : counts.failed ? 'red' : 'accent');
    setText(crumbs, fleetText(counts));
    const fleet = fleetOf(state, now);
    syncList(cards, fleet, (f) => f.id, (f) => createCard(host, f), (card, f) => updateCard(card, f, state.machines.find((m) => m.id === f.id), now));
    const rows = overviewJobRows(state, now, ctx.running);
    // Jobs of a machine that does not answer are not running as far as the page knows: it says so instead of showing them here.
    const unseen = state.machines.flatMap((m) => m.jobs.filter((j) => isStale(m, j)).map(() => m.name || m.id));
    const names = [...new Set(unseen)];
    const n = unseen.length;
    setText(nothing, n ? `Nothing is running on the machines that answer. ${n} ${n === 1 ? 'job was' : 'jobs were'} running on ${names.join(', ')} when ${names.length === 1 ? 'it' : 'they'} last reported.` : 'Nothing is running right now.');
    setHidden(nothing, rows.length > 0);
    syncList(jobs, rows, (r) => r.key, () => createRow(host, { inPane: true }), (rowEl, r) => updateRow(rowEl, r, false));
  }

  return { el, update };
}
