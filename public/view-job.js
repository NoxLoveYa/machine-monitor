// The detail pane of a job: the title, where it runs, the percentage and bar (only when the collector knows a total; otherwise one
// calm sentence, because the elapsed time is in its tile), four metric cells, the log tail, the facts the collector listed, its
// sections and history. Built once per selected job, then updated in place every second: only text and values that changed are
// written, so a selection inside the log or a fact survives. A view is made per selection; should one be handed another job, its
// big number starts afresh.

import { h, setData, setText, setVar, setHidden, syncList } from './dom.js';
import { agoShort, bytes, clockShort, duration, formatCores, formatStat, jobDot, jobTone, kindTone, OS_NAME, ratioOf, VERB } from './format.js';
import { block, banner, factRows, headIcon, setTile, syncHistory, syncKv, syncLog, syncSections, tile } from './detail-parts.js';
import { icon, kindIcon } from './icons.js';
import { jobTitle } from './label.js';
import { finishedAge, groupOfJob, isLive, jobSince, jobState, lastSeen, policyOf, policyWords, progressOf, sinceSec } from './model.js';
import { ticker } from './motion.js';

const CODE_SHORT = 240;
const NUMBERS = /(~?\d[\d.,]*(?:\s+of\s+~?\d[\d.,]*)?)/; // one group: split() keeps the numbers at the odd places
const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);

// A running job's state word: what it is doing for a kind the page knows ("Building"), else "Running".
const stateWord = (j) => (j.state === 'running' ? (VERB[j.kind] ? cap(VERB[j.kind].verb) : 'Running') : cap(j.state));

// Splits "2.6 GB" into ["2.6", "GB"].
const sizeParts = (n) => {
  const [v, u] = bytes(n).split(' ');
  return [v, u || ''];
};

// host (optional): { select(row, event) } for the line that opens the scheduler's job this process belongs to.
export function mountJob(host) {
  const title = h('h2');
  const crumbs = h('p', { class: 'crumbs' });
  const pill = h('span', { class: 'pill' });
  const failed = banner();
  // a process the job journal knows (linked: it is the job; folded: it is what dispatched it): where and why is in the job's pane
  const placed = h('p', { class: 'muted placed' });
  const placedLink = h('button', { class: 'link', type: 'button' });
  const placedText = h('span');
  placed.append(placedText, placedLink);
  let placedRow = null;
  placedLink.addEventListener('click', (e) => placedRow && host && host.select(placedRow, e));
  const bigText = h('span', { class: 'big' });
  const big = ticker(bigText);
  const phase = h('div', { class: 'phase' }); // a running job with no total: what it is doing, in the place of the percentage
  const l1 = h('div', { class: 'l1' });
  const l2 = h('div', { class: 'l2' });
  const bar = h('div', { class: 'bar xl' }, h('i'));
  const hero = h('div', { class: 'hero' }, bigText, phase, h('div', { class: 'side' }, l1, l2));
  const head = headIcon();
  const tiles = [tile('Elapsed'), tile('CPU'), tile('Memory'), tile('Machine')];
  const tilesEl = h('div', { class: 'tiles' }, ...tiles.map((t) => t.el));
  const logBody = h('div', { class: 'log', role: 'log', tabindex: '0', 'aria-live': 'off', 'aria-label': 'Log' }); // a log is read on request, not announced line by line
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
    h('div', { class: 'd-head' }, head.el, h('div', { class: 'hx' }, title, crumbs), pill),
    failed.el,
    placed,
    hero,
    bar,
    tilesEl,
    log.el,
    factsBlock.el,
    code,
    sections,
    history.el,
  );
  let last = null;
  let subject = null; // which job the view shows: another one starts the big number afresh (no roll from one job's percentage to another's)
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
    const key = `${m.id}/${j.id}`;
    if (subject !== key) {
      if (subject !== null) big.reset();
      subject = key;
    }
    const now = ctx.now;
    const since = jobSince(m, now);
    const p = progressOf(j, since);
    const run = j.state === 'running' || j.state === 'degraded';
    const finished = j.state === 'done' || j.state === 'failed' || j.state === 'stopped';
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

    head.set(kindIcon(j.kind), stale || j.state === 'queued' ? 'gray' : kindTone(j.kind), jobDot(j.state, stale));
    const heading = jobTitle({ label: j.label || j.id });
    setText(title, heading);
    setData(title, 'long', heading.length > 48 ? '' : null); // a long title is set smaller
    const crumbSig = `${where}|${name}|${m.os}`;
    if (crumbs.sig !== crumbSig) {
      crumbs.sig = crumbSig;
      const part = (text) => document.createTextNode(text);
      crumbs.replaceChildren(
        ...(where ? [h('span', { class: 'glyph', 'aria-hidden': 'true' }, icon('branch')), h('span', { class: 'where', text: where }), part('  ·  ')] : []),
        h('span', { class: 'on', text: name }),
        ...(m.os ? [part(`  ·  ${OS_NAME[m.os] || m.os}`)] : []),
      );
    }
    setData(pill, 'tone', tone);
    setText(pill, stale ? `Unknown · ${name} ${status}` : stateWord(j));
    const away = m.status === 'offline' && !m.paused && m.updatedAt ? ` for ${agoShort(Math.max(0, (now - m.updatedAt) / 1000)).replace(' ago', '')}` : '';
    if (stale) failed.set(`${name} ${status}${away} · showing the last values; the job may have finished since.`, 'gray', 'warn');
    else if (policyOf(m, j)) failed.set(policyWords(j, true), policyOf(m, j) === 'warn' ? 'orange' : 'gray', 'warn');
    else failed.set(j.state === 'failed' ? `Failed ${ago}${took !== null ? ` after ${duration(took)}` : ''}${j.detail ? ` · ${j.detail}` : ''}` : '', 'red', 'x');

    const entryKey = j.journalId || j.foldedInto || j.inWorktreeOf;
    const entry = entryKey ? ctx.state.journal?.entries.find((x) => x.key === entryKey) : undefined;
    placedRow = entry ? { sel: `run:${entry.key}`, key: '' } : null;
    setHidden(placed, !entry);
    setText(placedText, entry ? (j.journalId ? 'The scheduler placed this job: ' : j.foldedInto ? 'This process dispatched a job: ' : 'Runs in the worktree of: ') : '');
    setText(placedLink, entry ? `${entry.label} · where and why` : '');

    // The hero: the percentage when the collector knows a total. Without one there is no big number (the elapsed time has its own
    // cell); the sentence below it stands alone.
    const showBig = j.state !== 'queued' && p.pct !== null;
    setHidden(bigText, !showBig);
    setData(hero, 'plain', showBig ? null : '');
    if (showBig) big.set(finished && j.state === 'done' ? '100%' : `${p.pct}%`);
    setData(bigText, 'tone', j.state === 'failed' ? 'red' : stale ? 'gray' : null);
    const eta = run && !stale && p.etaSec !== null ? `~${duration(p.etaSec)} left` : '';
    const line1 = j.state === 'queued' ? j.detail || 'waiting for a free slot' : finished ? `${cap(j.state)} ${ago}` : stale ? p.label || j.detail || j.summary || lastSeen(m, now) : p.label || j.detail || j.summary || stateWord(j);
    // No total (and not stale): the phase is the hero ("Phase 4"), the rest of the label and "no total reported" one quiet line under
    // it, and the bar is the hatched track of the job's card: the card and the pane tell it the same way.
    const phased = run && !stale && p.ratio === null && Boolean(p.label);
    const [phaseName, ...phaseRest] = p.label.split(' · ');
    const line2 = [phased ? phaseRest.join(' · ') : '', eta, run && p.ratio === null && p.label ? 'no total reported' : '', run && p.estimate && !/estimate/i.test(p.label) ? 'estimate' : '', finished && took !== null && p.pct !== null ? `took ${duration(took)}` : ''].filter(Boolean).join(' · ');
    setData(hero, 'phased', phased ? '' : null);
    setHidden(phase, !phased);
    setText(phase, phased ? cap(phaseName) : '');
    setHidden(l1, phased);
    if (l1.sig !== line1) {
      // the numbers of the sentence ("123 of ~212") are the bright part, the words around them are quiet
      l1.sig = line1;
      l1.replaceChildren(...line1.split(NUMBERS).map((piece, i) => (i % 2 ? h('b', { text: piece }) : piece)).filter(Boolean));
    }
    setText(l2, line2);
    setHidden(hero, !showBig && !phased && !line2 && (j.state === 'failed' || line1 === stateWord(j))); // the status pill (and a failure's banner) already say it
    const ratio = j.state === 'done' ? 1 : p.ratio;
    const indeterminate = run && !stale && ratio === null; // running, no total: a hatched track with no head (as on the job's card)
    setHidden(bar, ratio === null && !indeterminate);
    if (ratio !== null) setVar(bar.firstChild, '--p', ratioOf(ratio * 100));
    else if (indeterminate) setVar(bar.firstChild, '--p', '1');
    setData(bar, 'indet', indeterminate ? '' : null);
    setData(bar, 'tone', tone);
    setData(bar, 'running', j.state === 'running' && !stale ? '' : null);
    setData(bar, 'estimate', p.estimate && run ? '' : null);

    // A finished job has no CPU or memory of its own to show: the two tiles that still say something (how long, how loaded the machine
    // is) fill the row, and the log is the last lines it wrote.
    setData(tilesEl, 'two', finished ? '' : null);
    setHidden(tiles[1].el, finished);
    setHidden(tiles[2].el, finished);
    setText(log.heading, finished ? 'Last lines' : 'Log');
    const [elapsedTile, cpuTile, memTile, loadTile] = tiles;
    const shownElapsed = run ? elapsed : took;
    setTile(elapsedTile, shownElapsed === null || shownElapsed === undefined ? '—' : duration(shownElapsed), '', run && elapsed !== null && m.updatedAt ? `since ${clockShort(m.updatedAt - j.elapsedSec * 1000)}` : finished ? 'total run time' : 'not started');
    const cores = m.health?.cpu?.cores;
    const noValue = run ? 'no data' : 'not running'; // a running job whose collector gives no number is not "not running"
    setTile(cpuTile, run && j.cpu !== undefined ? formatCores(j.cpu).short.split(' ')[0] : '—', run && j.cpu !== undefined ? 'cores' : '', run && j.cpu !== undefined ? (cores ? `of ${cores} cores` : `on ${name}`) : noValue);
    const [memValue, memUnit] = run && j.rssBytes ? sizeParts(j.rssBytes) : ['—', ''];
    setTile(memTile, memValue, memUnit, run && j.rssBytes ? (j.children ? `${j.children} child ${j.children === 1 ? 'process' : 'processes'}` : 'resident') : noValue);
    const cpu = m.health?.cpu?.pct;
    const memPct = m.health?.mem?.total ? Math.round((m.health.mem.used / m.health.mem.total) * 100) : null;
    // The machine's own name is in the crumb: the tile says "Machine" and one short line (the subtitles of a row of tiles end together)
    setTile(loadTile, live && Number.isFinite(cpu) ? `${Math.round(cpu)}%` : '—', '', live ? (memPct === null ? 'CPU load' : `mem ${memPct}%`) : status);
    setText(loadTile.name, 'Machine');

    setHidden(log.el, !(j.log && j.log.length));
    syncLog(logBody, j.log || []);

    // The facts are what the header does not already say (project and machine are in the crumb, the kind in the icon, the state in the
    // pill), and a fact with no value is not listed.
    const rows = [];
    if (j.quietSec > 120 && run) rows.push(['Log quiet for', duration(j.quietSec + since)]);
    const codeRows = [];
    for (const s of j.stats || []) {
      if (s.kind === 'code') codeRows.push({ label: s.label, text: String(s.value ?? '') });
      else rows.push([s.label, formatStat(s)]);
    }
    const shown = factRows(rows);
    setHidden(factsBlock.el, shown.length === 0);
    syncKv(facts, shown);
    syncCode(codeRows);
    syncSections(sections, j.sections);
    setHidden(history.el, !(j.history && j.history.length));
    syncHistory(historyBody, j.history, clockShort);
  }

  return { el, update };
}
