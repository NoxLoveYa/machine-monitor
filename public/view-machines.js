// The Machines view: one column per machine (card with meters, its jobs, its queues). Built once per machine, then updated in place.

import { h, setText, setAttr, setData, setHidden, syncList, prune } from './dom.js';
import { duration, bytes, STATUS, OS_NAME, degrees, watts } from './format.js';
import { gpusOf, isLive, matchesFilter } from './model.js';
import { settled } from './motion.js';
import { createJob, updateJob, meter, setMeter } from './rows.js';
import { jobKey } from './url.js';
import { mountNoMatch } from './view-empty.js';

function pill(text, tone) {
  return h('span', { class: tone ? 'badge' : 'badge plain', 'data-tone': tone, text });
}

function textSpan(cls) {
  const el = h('span', { class: cls });
  el.hidden = true;
  return el;
}

function createColumn(m) {
  const root = h('article', { class: 'machine', 'data-id': m.id });
  const name = h('h2', { class: 'name' });
  const sub = h('div', { class: 'sub' });
  const status = h('span', { class: 'badge' });
  const age = textSpan('age-t');
  const err = textSpan('err');
  const noData = textSpan('err');
  const ageLine = h('div', { class: 'age' }, age, err, noData);
  const cpu = meter('CPU');
  const mem = meter('Memory');
  const gpus = h('div', { class: 'gpus meters' });
  const disks = h('div', { class: 'disks meters' });
  const power = h('div', { class: 'pills' });
  const notes = h('div', { class: 'notes' });
  const body = h('div', { class: 'card-body' }, h('div', { class: 'meters' }, cpu.el, mem.el, gpus, disks), power, notes);
  const card = h('div', { class: 'card machine-card' }, h('div', { class: 'card-head' }, h('div', {}, name, sub), status), ageLine, body);
  const hint = h(
    'div',
    { class: 'hint card', hidden: true },
    h('b', { text: 'Host key not trusted. ' }),
    "This machine's ssh host key is not in your known_hosts. Run ",
    h('code', { text: 'ssh' }),
    ' to it once by hand (same user, key and port as the config), check the fingerprint and accept it. The monitor never adds host keys. ',
    h('code', { text: 'machine-monitor list' }),
    ' shows the host.',
  );
  const jobsTitle = h('div', { class: 'section-title', text: 'Jobs' });
  const jobs = h('div', { class: 'jobs card' });
  const queues = h('div', { class: 'queues-col' });
  root.append(card, hint, jobsTitle, jobs, queues);
  return { root, card, name, sub, status, age, err, noData, body, cpu, mem, gpus, disks, power, notes, hint, jobs, queues, diskMeters: new Map(), gpuMeters: new Map() };
}

// One GPU: the load meter (named by the GPU), VRAM as a second meter or, without a total, as text, then temperature, power, encoder.
function createGpu() {
  const load = meter('GPU');
  const vram = meter('VRAM');
  const facts = h('div', { class: 'gpu-facts' });
  const el = h('div', { class: 'gpu' }, load.el, vram.el, facts);
  return { el, load, vram, facts };
}

function updateGpu(g, info, index, count) {
  // A GPU without a name (gpusOf calls it "GPU <n>") is not shown as "GPU 0 · GPU 0".
  const unnamed = info.name === `GPU ${index}`;
  setText(g.load.name, count > 1 && !unnamed ? `GPU ${index} · ${info.name}` : info.name);
  setAttr(g.load.name, 'title', info.name);
  setMeter(g.load, info.util ?? NaN, `${Math.round(info.util ?? 0)}%`, '');
  const hasVram = info.memPct !== null;
  setHidden(g.vram.el, !hasVram);
  if (hasVram) setMeter(g.vram, info.memPct, `${Math.round(info.memPct)}%`, `${bytes(info.memUsed)} of ${bytes(info.memTotal)}`);
  const facts = [
    !hasVram && info.memUsed !== null ? `${info.vendor === 'apple' ? 'Unified memory' : 'VRAM'} ${bytes(info.memUsed)} used` : '',
    degrees(info.temp),
    watts(info.powerW, info.powerLimitW),
    info.encUtil > 0 ? `enc ${Math.round(info.encUtil)}%` : '',
    info.decUtil > 0 ? `dec ${Math.round(info.decUtil)}%` : '',
  ].filter(Boolean);
  setHidden(g.facts, facts.length === 0);
  setText(g.facts, facts.join(' · '));
}

function updatePills(c, p) {
  const pills = [];
  if (p) {
    if (p.source === 'battery') pills.push(pill(`Battery${p.percent != null ? ` ${p.percent}%` : ''}`, p.percent != null && p.percent < 20 ? 'red' : 'orange'));
    else if (p.source === 'ac') pills.push(pill(p.percent != null ? `AC power · ${p.percent}%${p.charging ? ' charging' : ''}` : 'AC power', 'green'));
    if (p.mode) pills.push(pill(p.mode));
    if (p.sleepDisabled) pills.push(pill('Sleep disabled'));
  }
  const sig = pills.map((x) => `${x.dataset.tone || ''}:${x.textContent}`).join('|');
  if (c.pillSig === sig) return;
  c.pillSig = sig;
  c.power.replaceChildren(...pills);
}

function updateNote(el, n) {
  const sig = JSON.stringify(n);
  if (el.noteSig === sig) return;
  el.noteSig = sig;
  const [k, v] = el.firstChild.children;
  setText(k, n.label);
  setText(v, n.value || '');
  setData(v, 'tone', n.tone || null);
  const d = el.children[1];
  setText(d, n.detail || '');
  setHidden(d, !n.detail);
  el.children[2].replaceChildren(...(n.items || []).map((i) => h('div', { class: 'item' }, h('span', { class: 'l', text: i.label }), h('span', { class: 'r' }, h('b', { text: i.value || '' }), i.sub || ''))));
}

function updateQueue(el, q) {
  const sig = JSON.stringify(q.queue);
  setText(el.firstChild.lastChild, q.machineName);
  if (el.queueSig === sig) return;
  el.queueSig = sig;
  setText(el.firstChild.firstChild, q.queue.title);
  const body = el.lastChild;
  const items = q.queue.items || [];
  if (!items.length) {
    body.replaceChildren(h('div', { class: 'q-empty', text: 'No runs' }));
    return;
  }
  body.replaceChildren(
    ...items.map((i) =>
      h('div', { class: 'qrow' }, h('span', { class: 'n', text: i.n != null ? `#${i.n}` : '' }), h('span', { class: 'badge', 'data-tone': i.state === 'running' ? 'blue' : i.state === 'unknown' ? 'orange' : 'gray', text: i.state }), h('span', { class: 'label', text: i.label, title: i.label })),
    ),
  );
}

function updateColumn(c, m, ctx, filter) {
  const [tone, label] = STATUS[m.paused ? 'paused' : m.status] || STATUS.offline;
  const live = isLive(m);
  setData(c.root, 'status', m.paused ? 'paused' : m.status);
  setText(c.name, m.name || m.id);
  setText(c.sub, `${OS_NAME[m.os] || m.os || ''} · ${m.transport === 'ssh' ? 'remote' : 'this machine'}`);
  setText(c.status, label);
  setData(c.status, 'tone', tone);
  const ageSec = m.updatedAt ? (ctx.now - m.updatedAt) / 1000 : null;
  const ageText = m.paused ? 'Paused in the config' : m.updatedAt ? `Updated ${duration(Math.max(0, ageSec))} ago` : 'Waiting for the first data';
  setHidden(c.age, false);
  setText(c.age, ageText);
  setHidden(c.err, !m.error);
  setText(c.err, m.error ? ` · ${m.error}` : '');
  const noData = live ? Object.keys(m.collectorErrors || {}) : [];
  setHidden(c.noData, noData.length === 0);
  setText(c.noData, noData.length ? ` · no data: ${noData.join(', ')}` : '');
  setHidden(c.hint, !(typeof m.error === 'string' && /host key/i.test(m.error)));
  setHidden(c.body, m.paused);

  const hl = m.health || {};
  const cpu = hl.cpu || {};
  setMeter(c.cpu, cpu.pct, `${Math.round(cpu.pct)}%`, cpu.cores ? `${cpu.cores} cores` : '');
  const mem = hl.mem || {};
  const memPct = mem.total ? (mem.used / mem.total) * 100 : NaN;
  setMeter(c.mem, memPct, `${Math.round(memPct)}%`, mem.total ? `${bytes(mem.used)} of ${bytes(mem.total)}` : '');

  const gpus = gpusOf(hl).map((info, i, all) => ({ key: String(i), info, i, count: all.length }));
  prune(c.gpuMeters, gpus.map((g) => g.key));
  syncList(
    c.gpus,
    gpus,
    (g) => g.key,
    (g) => {
      const gm = createGpu();
      c.gpuMeters.set(g.key, gm);
      return gm.el;
    },
    (el, g) => updateGpu(c.gpuMeters.get(g.key), g.info, g.i, g.count),
  );

  const disks = (hl.disks || []).filter((d) => d.total);
  prune(c.diskMeters, disks.map((d) => d.name));
  syncList(
    c.disks,
    disks,
    (d) => d.name,
    (d) => {
      const dm = meter(`Disk ${d.name}`);
      c.diskMeters.set(d.name, dm);
      return dm.el;
    },
    (el, d) => {
      const used = ((d.total - d.free) / d.total) * 100;
      setMeter(c.diskMeters.get(d.name), used, `${Math.round(used)}%`, `${bytes(d.free)} free`);
    },
  );
  updatePills(c, hl.power);
  // Notes may share an id (normalize gives an id-less note the id "note"): the key is the id and the count of that id so far.
  const noteSeen = new Map();
  const notes = m.notes.map((n) => {
    const at = noteSeen.get(n.id) || 0;
    noteSeen.set(n.id, at + 1);
    return { n, key: `${n.id}#${at}` };
  });
  syncList(c.notes, notes, (x) => x.key, () => h('div', { class: 'note' }, h('div', { class: 'note-row' }, h('span', { class: 'k' }), h('span', { class: 'v' })), h('div', { class: 'note-detail' }), h('div', { class: 'items' })), (el, x) => updateNote(el, x.n));

  const since = live ? Math.max(0, ageSec || 0) : 0;
  const extraSec = (ctx.now - ctx.state.generatedAt) / 1000;
  const jobs = m.jobs.filter((j) => matchesFilter(filter, { job: j, machine: m }, extraSec));
  const opts = { dim: !live, lastSeenSec: !live && m.updatedAt ? ageSec : undefined };
  syncList(
    c.jobs,
    jobs,
    (j) => j.id,
    () => createJob(),
    (el, j) => {
      const before = el.dataset.state;
      updateJob(el, j, since, jobKey(m.id, j.id), hl.cpu ? hl.cpu.cores : undefined, opts);
      if (ctx.animate) settled(el, before);
    },
    ctx.rowFx,
  );

  const queues = m.queues.map((queue, i) => ({ key: `${m.id}-${i}`, queue, machineName: m.name || m.id }));
  syncList(c.queues, queues, (q) => q.key, () => h('div', { class: 'queue card' }, h('div', { class: 'queue-head' }, h('h2'), h('span')), h('div', { class: 'qbody' })), updateQueue);
}

// root: the #view-machines element. `reveal(id)` -> the machine's card element (or null) for a jump.
export function mount(root) {
  const grid = h('div', { class: 'machines' });
  const noMatch = mountNoMatch(root);
  root.append(grid);
  const cols = new Map();
  return {
    update(model, ctx) {
      const { state, filter } = ctx;
      const extraSec = (ctx.now - state.generatedAt) / 1000;
      const shown = state.machines.filter((m) => matchesFilter(filter, { machine: m }, extraSec));
      prune(cols, shown.map((m) => m.id));
      syncList(
        grid,
        shown,
        (m) => m.id,
        (m) => {
          const c = createColumn(m);
          cols.set(m.id, c);
          return c.root;
        },
        (el, m) => updateColumn(cols.get(m.id), m, ctx, filter),
        ctx.fx,
      );
      noMatch.update(shown.length, filter, ctx);
    },
    reveal(id) {
      return cols.get(id)?.card ?? null;
    },
  };
}
