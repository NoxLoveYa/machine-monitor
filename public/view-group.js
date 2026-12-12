// The detail pane of a project (a worktree of it, a label group or Unassigned): the sentence of what is going on, counts, its jobs
// across all machines and the last results.

import { h, setHidden, setText, syncList } from './dom.js';
import { block, iconBox, setTile, tile } from './detail-parts.js';
import { groupFailures, groupJobRows, groupText, groupTitle } from './list-model.js';
import { createRow, updateRow } from './list-row.js';

// host: { select(row) } for a click on one of its jobs.
export function mountGroup(host) {
  const icoBox = iconBox('branch', 'accent', true);
  const title = h('h2');
  const crumbs = h('p', { class: 'crumbs' });
  const pill = h('span', { class: 'pill', 'data-tone': 'accent' }, 'Project');
  const tiles = [tile('Running'), tile('Queued'), tile('Failed'), tile('Finished')];
  const jobs = h('div', { class: 'jl', role: 'list', 'aria-label': 'Jobs' });
  const jobsBlock = block('Jobs', jobs);
  const results = h('div', { class: 'jl', role: 'list', 'aria-label': 'Last results' });
  const resultsBlock = block('Last results', results);
  const empty = h('p', { class: 'muted', text: 'No jobs yet.' });
  const el = h('div', { class: 'dv' }, h('div', { class: 'd-head' }, icoBox.el, h('div', { class: 'hx' }, title, crumbs), pill), h('div', { class: 'tiles' }, ...tiles.map((t) => t.el)), jobsBlock.el, resultsBlock.el, empty);
  const create = () => createRow(host, { inPane: true });
  const refresh = (rowEl, r) => updateRow(rowEl, r, false);

  function update(data, ctx) {
    const g = data.group;
    const c = g.counts;
    icoBox.set('branch', 'accent');
    setText(title, groupTitle(g));
    setText(pill, g.type === 'project' ? 'Project' : g.type === 'label' ? 'Group' : 'Other');
    setText(crumbs, groupText(g, ctx.now) || (g.idle ? `idle · ${g.machines.join(', ')}` : 'idle'));
    // Where it runs: the machines that answer and run one of its jobs; the jobs of a machine that does not answer are counted apart.
    const on = [...new Set(g.rows.filter((r) => r.live && (r.job.state === 'running' || r.job.state === 'degraded')).map((r) => r.machineName))].join(', ');
    const sub = [on ? `on ${on}` : '', c.stale ? `${c.stale} not seen (machine not answering)` : ''].filter(Boolean).join(' · ');
    setTile(tiles[0], String(c.running + c.degraded), '', sub || '-', null);
    setTile(tiles[1], String(c.queued), '', 'waiting for a slot', null);
    const failed = groupFailures(g, ctx.now); // the last hour, like the list
    setTile(tiles[2], String(failed), '', failed ? 'in the last hour · see the last results' : c.failed ? `${c.failed} older` : 'none', null);
    setTile(tiles[3], String(c.done), '', 'done', null);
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
