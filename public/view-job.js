// The detail pane of a job: the big percentage and bar, four metric tiles, the log tail, the facts the collector listed, its
// sections and history. Built once per selected job, then updated in place every second: only text and values that changed are
// written, so a selection inside the log or a fact survives. The job id and machine id never change for one view.

import { h, setData, setText, setVar, setHidden, syncList } from './dom.js';
import { agoShort, bytes, clockShort, duration, formatCores, formatStat, jobTone, OS_NAME, ratioOf, VERB } from './format.js';
import { block, banner, iconBox, setTile, syncHistory, syncKv, syncLog, syncSections, tile } from './detail-parts.js';
import { kindIcon } from './icons.js';
import { finishedAge, groupOfJob, isLive, jobSince, jobState, lastSeen, progressOf, sinceSec } from './model.js';
import { ticker } from './motion.js';

const CODE_SHORT = 240;
const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);

// A running job's state word: what it is doing for a kind the page knows ("Building"), else "Running".
const stateWord = (j) => (j.state === 'running' ? (VERB[j.kind] ? cap(VERB[j.kind].verb) : 'Running') : cap(j.state));

// Splits "2.6 GB" into ["2.6", "GB"].
const sizeParts = (n) => {
  const [v, u] = bytes(n).split(' ');
  return [v, u || ''];
};

export function mountJob() {
  const icoBox = iconBox('job', 'cyan', true);
  const title = h('h2');
  const crumbs = h('p', { class: 'crumbs' });
  const pill = h('span', { class: 'pill' });
  const failed = banner();
  const bigText = h('span', { class: 'big' });
  const big = ticker(bigText);
  const l1 = h('div', { class: 'l1' });
  const l2 = h('div', { class: 'l2' });
  const bar = h('div', { class: 'bar xl' }, h('i'));
  const tiles = [tile('Elapsed'), tile('CPU'), tile('Memory'), tile('Machine load')];
  const logBody = h('div', { class: 'log', role: 'log', 'aria-live': 'off', 'aria-label': 'Log' }); // a log is read on request, not announced line by line
  const log = block('Log', logBody);
  const facts = h('dl', { class: 'kv' });
  const code = h('div', { class: 'codes' });
  const sections = h('div', { class: 'sections' });
  const historyBody = h('div', { class: 'events' });
  const history = block('History', historyBody);
  const factsBlock = block('Details', facts);
  const el = h(
    'div',
    { class: 'dv' },
    h('div', { class: 'd-head' }, icoBox.el, h('div', { class: 'hx' }, title, crumbs), pill),
    failed.el,
    h('div', { class: 'hero' }, bigText, h('div', { class: 'side' }, l1, l2)),
    bar,
    h('div', { class: 'tiles' }, ...tiles.map((t) => t.el)),
    log.el,
    factsBlock.el,
    code,
    sections,
    history.el,
  );
  let last = null;
  const redraw = () => last && update(last.data, last.ctx);
  const expanded = new Set(); // the labels of the long values shown in full; this view is for one job, so it goes with the view

  // Long "code" facts (a command line): shortened until "Show more" is pressed; the press is remembered per label.
  function syncCode(rows) {
    syncList(
      code,
      rows,
      (r) => r.label,
      (r) => {
        const pre = h('pre', { class: 'code' });
        const more = h('button', { class: 'link', type: 'button' });
        const item = h('div', { class: 'dsec' }, h('h3', { text: r.label }), pre, more);
        item.parts = { pre, more };
        more.addEventListener('click', () => {
          if (!expanded.delete(r.label)) expanded.add(r.label);
          redraw();
        });
        return item;
      },
      (item, r) => {
        const long = r.text.length > CODE_SHORT;
        const full = expanded.has(r.label);
        setText(item.parts.pre, long && !full ? `${r.text.slice(0, CODE_SHORT)}…` : r.text);
        setHidden(item.parts.more, !long);
        setText(item.parts.more, full ? 'Show less' : 'Show more');
      },
    );
  }

  function update(data, ctx) {
    last = { data, ctx };
    const { job: j, machine: m } = data;
    const now = ctx.now;
    const since = jobSince(m, now);
    const p = progressOf(j, since);
    const run = j.state === 'running' || j.state === 'degraded';
    const finished = j.state === 'done' || j.state === 'failed';
    const live = isLive(m);
    // A job of a machine that is offline or paused: its numbers are the last report's, so it is grey, "Unknown", and not running.
    const stale = jobState(m, j) === 'stale';
    const tone = stale ? 'gray' : jobTone(j);
    setData(el, 'stale', stale ? '' : null);
    const name = m.name || m.id;
    const where = groupOfJob(j, ctx.state.projects) || j.summary || '';
    const ago = finished ? agoShort(finishedAge(m, j, now, sinceSec(ctx.state, now))) : '';
    const elapsed = Number.isFinite(j.elapsedSec) ? j.elapsedSec + since : null;
    const took = Number.isFinite(j.durationSec) ? j.durationSec : null;
    const status = m.paused ? 'paused' : m.status;

    icoBox.set(j.state === 'failed' ? 'x' : kindIcon(j.kind), tone);
    setText(title, j.label || j.id);
    const crumbSig = `${where}|${name}|${m.os}`;
    if (crumbs.sig !== crumbSig) {
      crumbs.sig = crumbSig;
      crumbs.replaceChildren(...[where ? h('code', { text: where }) : '', where ? ' · on ' : 'on ', h('b', { text: name }), m.os ? ` · ${OS_NAME[m.os] || m.os}` : ''].map((x) => (typeof x === 'string' ? document.createTextNode(x) : x)));
    }
    setData(pill, 'tone', tone);
    setText(pill, stale ? `Unknown · ${name} ${status}` : stateWord(j));
    const away = m.status === 'offline' && !m.paused && m.updatedAt ? ` for ${agoShort(Math.max(0, (now - m.updatedAt) / 1000)).replace(' ago', '')}` : '';
    if (stale) failed.set(`${name} ${status}${away} · showing the last values; the job may have finished since.`, 'gray', 'warn');
    else failed.set(j.state === 'failed' ? `Failed ${ago}${took !== null ? ` after ${duration(took)}` : ''}${j.detail ? ` · ${j.detail}` : ''}` : '', 'red', 'x');

    // The hero: the percentage when the collector knows a total, else how long it has been going.
    let bigValue;
    if (j.state === 'queued') bigValue = 'Queued';
    else if (p.pct !== null) bigValue = finished && j.state === 'done' ? '100%' : `${p.pct}%`;
    else if (run && elapsed !== null) bigValue = duration(elapsed);
    else if (finished && took !== null) bigValue = duration(took);
    else bigValue = finished ? cap(j.state) : '—';
    big.set(bigValue);
    setData(bigText, 'tone', j.state === 'failed' ? 'red' : stale ? 'gray' : null);
    const eta = run && !stale && p.etaSec !== null ? `~${duration(p.etaSec)} left` : '';
    setText(l1, j.state === 'queued' ? j.detail || 'waiting for a free slot' : finished ? `${cap(j.state)} ${ago}` : stale ? p.label || j.detail || j.summary || lastSeen(m, now) : p.label || j.detail || j.summary || stateWord(j));
    setText(l2, [eta, run && p.ratio === null && p.label ? 'no total reported' : '', run && p.estimate && !/estimate/i.test(p.label) ? 'estimate' : '', finished && took !== null && p.pct !== null ? `took ${duration(took)}` : ''].filter(Boolean).join(' · '));
    const ratio = j.state === 'done' ? 1 : p.ratio;
    setHidden(bar, ratio === null);
    if (ratio !== null) setVar(bar.firstChild, '--p', ratioOf(ratio * 100));
    setData(bar, 'tone', tone);
    setData(bar, 'running', j.state === 'running' && !stale ? '' : null);
    setData(bar, 'estimate', p.estimate && run ? '' : null);

    const [elapsedTile, cpuTile, memTile, loadTile] = tiles;
    const shownElapsed = run ? elapsed : took;
    setTile(elapsedTile, shownElapsed === null || shownElapsed === undefined ? '—' : duration(shownElapsed), '', run && elapsed !== null && m.updatedAt ? `since ${clockShort(m.updatedAt - j.elapsedSec * 1000)}` : finished ? 'total run time' : 'not started');
    const cores = m.health?.cpu?.cores;
    const noValue = run ? 'no data' : 'not running'; // a running job whose collector gives no number is not "not running"
    setTile(cpuTile, run && j.cpu !== undefined ? formatCores(j.cpu).short.split(' ')[0] : '—', run && j.cpu !== undefined ? 'cores' : '', run && j.cpu !== undefined ? (cores ? `of ${cores} on ${name}` : `on ${name}`) : noValue);
    const [memValue, memUnit] = run && j.rssBytes ? sizeParts(j.rssBytes) : ['—', ''];
    setTile(memTile, memValue, memUnit, run && j.rssBytes ? (j.children ? `${j.children} child ${j.children === 1 ? 'process' : 'processes'}` : 'resident') : noValue);
    const cpu = m.health?.cpu?.pct;
    const memPct = m.health?.mem?.total ? Math.round((m.health.mem.used / m.health.mem.total) * 100) : null;
    setTile(loadTile, live && Number.isFinite(cpu) ? `${Math.round(cpu)}%` : '—', '', live ? `${name} · memory ${memPct === null ? '—' : `${memPct}%`}` : `${name} is ${status}`);
    setText(loadTile.name, `${name} load`);

    setHidden(log.el, !(j.log && j.log.length));
    syncLog(logBody, j.log || []);

    const rows = [['Project', where || '—'], ['Machine', `${name} (${OS_NAME[m.os] || m.os || '—'})`], ['Kind', j.kind || '—'], ['State', stale ? `${j.state} (last report)` : j.state]];
    if (j.quietSec > 120 && run) rows.push(['Log quiet for', duration(j.quietSec + since)]);
    const codeRows = [];
    for (const s of j.stats || []) {
      if (s.kind === 'code') codeRows.push({ label: s.label, text: String(s.value ?? '') });
      else rows.push([s.label, formatStat(s)]);
    }
    syncKv(facts, rows);
    syncCode(codeRows);
    syncSections(sections, j.sections);
    setHidden(history.el, !(j.history && j.history.length));
    syncHistory(historyBody, j.history, clockShort);
  }

  return { el, update };
}
