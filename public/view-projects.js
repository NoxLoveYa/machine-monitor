// The Projects view: one card per (project, worktree) with the jobs of all machines. Active groups first, then Quiet ones (one line,
// expand in place), then idle projects. A group is built once, then updated in place.

import { h, setText, setAttr, setData, setHidden, syncList, prune, keepFocus } from './dom.js';
import { agoShort } from './format.js';
import { groupSentence, isLive, matchesFilter } from './model.js';
import { settled, tween } from './motion.js';
import { createJob, updateJob } from './rows.js';
import { mountNoMatch } from './view-empty.js';

const COUNT_TONE = { running: 'blue', queued: 'gray', degraded: 'orange', failed: 'red', done: 'green', stale: 'gray' };
let groupSeq = 0;

// "Desktop", "Desktop and Mac", "Desktop, Mac and Laptop", each name bold.
function names(list) {
  const out = [];
  list.forEach((name, i) => {
    if (i > 0) out.push(i === list.length - 1 ? ' and ' : ', ');
    out.push(h('b', { text: name }));
  });
  return out;
}

function clauseNode(c, i) {
  const parts = [];
  if (i > 0) parts.push(' · ');
  if (c.more) return [...parts, c.verb];
  const on = c.machines.length ? [`${c.verb} on `, ...names(c.machines)] : [c.verb];
  if (c.verb === 'failed') return [...parts, h('span', { class: 'f' }, ...on, c.agoSec === undefined ? '' : ` ${agoShort(c.agoSec)}`)];
  return [...parts, ...on];
}

function fillName(el, g) {
  if (g.type === 'project') el.replaceChildren(h('span', { text: g.name }), h('span', { class: 'slash', text: '/' }), h('span', { class: 'wt', text: g.worktree }));
  else el.replaceChildren(g.name);
  el.classList.toggle('bylabel', g.type === 'label');
  setAttr(el, 'title', g.type === 'label' ? 'Grouped by the jobs\' project label' : null);
}

function createGroup(toggle) {
  const id = `group-rows-${++groupSeq}`;
  const name = h('span', { class: 'gname' });
  const counts = h('span', { class: 'counts' });
  const ghead = h('div', { class: 'ghead' }, name, counts);
  const sentence = h('div', { class: 'sentence' });
  const qname = h('span', { class: 'gname' });
  const last = h('span', { class: 'last' });
  const qline = h('button', { class: 'qline', type: 'button', 'aria-expanded': 'false', 'aria-controls': id }, qname, last, h('i', { class: 'chev', 'aria-hidden': 'true' }));
  const idle = h('div', { class: 'idle' });
  const rows = h('div', { class: 'grows', id });
  const root = h('article', { class: 'group card' }, ghead, sentence, qline, idle, rows);
  qline.addEventListener('click', toggle);
  return { root, name, counts, ghead, sentence, qname, last, qline, idle, rows };
}

function lastFinished(rows, extraSec) {
  let best = null;
  for (const r of rows) {
    const j = r.job;
    if ((j.state !== 'done' && j.state !== 'failed') || !Number.isFinite(j.finishedAgoSec)) continue;
    if (!best || j.finishedAgoSec < best.job.finishedAgoSec) best = r;
  }
  return best && { state: best.job.state, ago: agoShort(best.job.finishedAgoSec + extraSec), machine: best.machineName };
}

// root: the #view-projects element.
export function mount(root) {
  const activeTitle = h('div', { class: 'section-title', text: 'Active' });
  const activeEl = h('div', { class: 'groups' });
  const quietTitle = h('div', { class: 'section-title', text: 'Quiet' });
  const quietEl = h('div', { class: 'quiet' });
  root.append(activeTitle, activeEl, quietTitle, quietEl);
  const noMatch = mountNoMatch(root);
  const uis = new Map();
  const open = new Set();
  const rowGroup = new Map();
  let cur = null;

  // A redraw the user caused (a group opened) is silent: the rows it adds did not just happen, so nothing enters or sweeps.
  const redraw = () => {
    if (cur) api.update(cur.model, { ...cur.ctx, animate: false, fx: null, rowFx: null });
  };

  const uiFor = (key) => {
    let ui = uis.get(key);
    if (!ui) {
      ui = createGroup(() => {
        if (!open.delete(key)) open.add(key);
        redraw();
      });
      uis.set(key, ui);
    }
    return ui;
  };

  function updateGroup(ui, it, ctx, byId) {
    const { g, rows } = it;
    const mode = g.idle ? 'idle' : g.active ? 'active' : 'quiet';
    const extraSec = (ctx.now - g.asOf) / 1000;
    ui.root.classList.toggle('accent', mode === 'active' && g.type === 'project');
    setData(ui.root, 'mode', mode);
    setHidden(ui.ghead, mode !== 'active');
    if (mode !== 'active') setHidden(ui.sentence, true);
    setHidden(ui.qline, mode !== 'quiet');
    setHidden(ui.idle, mode !== 'idle');
    const expanded = mode === 'active' || (mode === 'quiet' && (open.has(g.key) || Boolean(ctx.filter)));
    setHidden(ui.rows, !expanded);
    setAttr(ui.qline, 'aria-expanded', expanded ? 'true' : 'false');
    const sigName = `${g.type}\0${g.name}\0${g.worktree}`;
    if (mode === 'active') {
      if (ui.nameSig !== sigName) fillName(ui.name, g);
      ui.nameSig = sigName;
      syncList(
        ui.counts,
        Object.entries(g.counts).filter(([, n]) => n > 0),
        ([k]) => k,
        ([k]) => h('span', { 'data-tone': COUNT_TONE[k] }, h('b'), ` ${k}`),
        (el, [, n]) => tween(el.firstChild, n, String, ctx.animate),
      );
      const clauses = groupSentence(g, ctx.now);
      const sentenceSig = JSON.stringify(clauses.map((c) => [c.verb, c.machines, c.more ? 0 : c.agoSec === undefined ? null : agoShort(c.agoSec)]));
      if (ui.sentenceSig !== sentenceSig) {
        ui.sentenceSig = sentenceSig;
        ui.sentence.replaceChildren(...clauses.flatMap(clauseNode));
      }
      setHidden(ui.sentence, clauses.length === 0);
    } else if (mode === 'quiet') {
      if (ui.qnameSig !== sigName) fillName(ui.qname, g);
      ui.qnameSig = sigName;
      const last = lastFinished(g.rows, extraSec);
      const lastSig = `${g.counts.stale}|${last ? `${last.state}|${last.ago}|${last.machine}` : ''}`;
      if (ui.lastSig !== lastSig) {
        ui.lastSig = lastSig;
        // Jobs "running" on a machine that is not live are not shown as activity: only as a count.
        const stale = g.counts.stale ? [h('b', { 'data-tone': 'gray', text: `${g.counts.stale} stale` }), ' (machine not live)'] : [];
        const lastNodes = last ? ['last: ', h('b', { 'data-tone': last.state === 'failed' ? 'red' : 'green', text: last.state }), ` ${last.ago} on ${last.machine}`] : [];
        ui.last.replaceChildren(...stale, ...(stale.length && lastNodes.length ? [' · '] : []), ...lastNodes);
      }
    } else {
      const where = g.machines.length ? ` (${g.machines.join(', ')})` : '';
      setText(ui.idle, `Idle: ${g.type === 'project' ? `${g.name} / ${g.worktree}` : g.name}${where}`);
    }
    const shown = expanded ? rows : [];
    syncList(
      ui.rows,
      shown,
      (r) => r.key,
      () => createJob(),
      (el, r) => {
        const m = byId.get(r.machineId);
        const live = isLive(m);
        const ageSec = m.updatedAt ? (ctx.now - m.updatedAt) / 1000 : null;
        const opts = { chip: r.machineName, dim: !live, lastSeenSec: !live && ageSec !== null ? ageSec : undefined };
        const before = el.dataset.state;
        updateJob(el, r.job, live ? Math.max(0, ageSec || 0) : 0, r.key, m.health?.cpu?.cores, opts);
        if (ctx.animate) settled(el, before, ctx.started);
      },
      ctx.rowFx,
    );
  }

  const api = {
    update(model, ctx) {
      cur = { model, ctx };
      const { state, filter } = ctx;
      const byId = new Map(state.machines.map((m) => [m.id, m]));
      const extraSec = (ctx.now - state.generatedAt) / 1000;
      const items = [];
      rowGroup.clear();
      for (const g of model.groups) {
        let rows = g.rows;
        if (filter) {
          rows = rows.filter((r) => matchesFilter(filter, { job: r.job, machine: byId.get(r.machineId) }, extraSec));
          if (!rows.length) continue;
        }
        for (const r of g.rows) rowGroup.set(r.key, g.key);
        items.push({ g, rows });
      }
      const groupKeys = model.groups.map((g) => g.key);
      prune(uis, groupKeys);
      prune(open, groupKeys);
      const active = items.filter((i) => !i.g.idle && i.g.active);
      const quiet = items.filter((i) => i.g.idle || !i.g.active);
      setHidden(activeTitle, active.length === 0);
      setHidden(quietTitle, quiet.length === 0);
      // A group that moves between Active and Quiet leaves one list and enters the other: one keepFocus around both.
      keepFocus(() => {
        for (const [list, el] of [[active, activeEl], [quiet, quietEl]]) {
          syncList(el, list, (i) => i.g.key, (i) => uiFor(i.g.key).root, (el2, i) => updateGroup(uiFor(i.g.key), i, ctx, byId));
        }
      });
      noMatch.update(items.length, filter, ctx);
    },
    // The card of a group (a quiet one is expanded first), or null when the view has none for it (filtered away).
    revealGroup(key) {
      const ui = uis.get(key);
      if (!ui || !ui.root.isConnected) return null;
      if (ui.root.dataset.mode === 'quiet' && !open.has(key)) {
        open.add(key);
        redraw();
      }
      return ui.root;
    },
    // Makes sure the row of a job is drawn (expands its quiet group). -> true when the view has a group for it.
    reveal(key) {
      const g = rowGroup.get(key);
      if (g === undefined) return false;
      if (uis.get(g)?.root.dataset.mode === 'quiet' && !open.has(g)) {
        open.add(g);
        redraw();
      }
      return true;
    },
  };
  return api;
}
