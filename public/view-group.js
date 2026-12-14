// The detail pane of a project (a worktree of it, a label group or Unassigned): the sentence of what is going on, counts, its jobs
// across all machines and the last results.

import { h, setData, setHidden, setText, syncList } from './dom.js';
import { block, headIcon, setTile, tile } from './detail-parts.js';
import { groupFailures, groupJobRows, groupText, groupTitle } from './list-model.js';
import { createRow, updateRow } from './list-row.js';
import { dailyOf, dayOf, GATE_REPEAT_LIMIT, gateRepeats } from './steer-model.js';

// Gates started today in this branch (a worktree of a project): one line, from the same count as Jobs > Steering's "Gates per branch and day".
// null: not a project branch, or no gate today.
function gatesToday(state, g, now) {
  if (g.type !== 'project') return null;
  const all = state.journal?.entries ?? [];
  const entries = all.filter((e) => e.projectId === g.projectId);
  // history.csv counts gates by worktree alone: with two projects the day's rows may be another project's, so only the journal counts
  const projects = new Set([...state.projects.map((p) => p.id), ...all.map((e) => e.projectId).filter(Boolean)]);
  const day = dayOf(now);
  const rows = gateRepeats(entries, projects.size > 1 ? [] : dailyOf(state.machines)?.days ?? []).rows.filter((r) => r.day === day && (r.worktree === g.worktree || (g.worktree === 'main' && r.worktree === '(none)')));
  const n = rows.reduce((sum, r) => sum + r.n, 0);
  return n ? `Gates today: ${n}${n > GATE_REPEAT_LIMIT ? ` (more than ${GATE_REPEAT_LIMIT}: a repeat)` : ''}` : null;
}

// host: { select(row) } for a click on one of its jobs.
export function mountGroup(host) {
  const title = h('h2');
  const crumbs = h('p', { class: 'crumbs' });
  const pill = h('span', { class: 'pill', 'data-tone': 'violet' }, 'Branch');
  const head = headIcon();
  head.set('branch', 'violet');
  const tiles = [tile('Running'), tile('Queued'), tile('Failed'), tile('Finished')];
  const tilesEl = h('div', { class: 'tiles' }, ...tiles.map((t) => t.el));
  const gates = h('p', { class: 'muted jgates' });
  const jobs = h('div', { class: 'jl', role: 'list', 'aria-label': 'Jobs' });
  const jobsBlock = block('Jobs', jobs);
  const results = h('div', { class: 'jl', role: 'list', 'aria-label': 'Last results' });
  const resultsBlock = block('Last results', results);
  const empty = h('p', { class: 'muted', text: 'No jobs yet.' });
  const el = h('div', { class: 'dv' }, h('div', { class: 'd-head' }, head.el, h('div', { class: 'hx' }, title, crumbs), pill), tilesEl, gates, jobsBlock.el, resultsBlock.el, empty);
  const create = () => createRow(host, { inPane: true });
  const refresh = (rowEl, r) => updateRow(rowEl, r, false);

  function update(data, ctx) {
    const g = data.group;
    const c = g.counts;
    setText(title, groupTitle(g));
    setText(pill, g.type === 'project' ? 'Branch' : g.type === 'label' ? 'Group' : 'Other');
    setText(crumbs, groupText(g, ctx.now) || (g.idle ? `idle · ${g.machines.join(', ')}` : 'idle'));
    // Where it runs: the machines that answer and run one of its jobs; the jobs of a machine that does not answer are counted apart.
    const on = [...new Set(g.rows.filter((r) => r.live && (r.job.state === 'running' || r.job.state === 'degraded')).map((r) => r.machineName))].join(', ');
    const sub = [on ? `on ${on}` : '', c.stale ? `${c.stale} not seen (machine not answering)` : '', c.gone ? `${c.gone} dispatcher gone` : ''].filter(Boolean).join(' · ');
    // A zero is quiet (grey, with no label under it): "0 none" and "0 done" say nothing. Failed and Finished both at zero leave the
    // row to Running and Queued.
    const counts = [c.running + c.degraded, c.queued, groupFailures(g, ctx.now), c.done]; // the failed ones of the last hour, like the list
    const subs = [sub, counts[1] ? 'waiting for a slot' : '', counts[2] ? 'in the last hour · see the last results' : c.failed ? `${c.failed} older` : '', counts[3] ? 'done' : ''];
    tiles.forEach((t, i) => {
      setTile(t, String(counts[i]), '', subs[i], null);
      setData(t.el, 'zero', counts[i] === 0 ? '' : null);
    });
    const quiet = counts[2] === 0 && counts[3] === 0 && !c.failed;
    setHidden(tiles[2].el, quiet);
    setHidden(tiles[3].el, quiet);
    setData(tilesEl, 'two', quiet ? '' : null);
    const today = gatesToday(ctx.state, g, ctx.now);
    setText(gates, today || '');
    setHidden(gates, !today);
    const active = groupJobRows(ctx.state, g, ctx.now, 'active');
    const last = groupJobRows(ctx.state, g, ctx.now, 'results');
    setHidden(jobsBlock.el, active.length === 0);
    setHidden(resultsBlock.el, last.length === 0);
    setHidden(empty, g.rows.length > 0);
    syncList(jobs, active, (r) => r.key, create, refresh);
    syncList(results, last, (r) => r.key, create, refresh);
  }

  return { el, update };
}
