// The detail pane of a journal job (a "run"): where it ran and why, who dispatched it, the timeline of its wait and attempts in plain
// text, the live numbers of the process it is linked to, and its facts. A gate (a group entry) lists its jobs instead. Built once per
// selected entry, then updated in place every second: only text that changed is written. Everything is set as text.

import { h, setData, setHidden, setText, syncList } from './dom.js';
import { agoShort, bytes, clockShort, duration, formatCores, kindTone } from './format.js';
import { block, banner, factRows, headIcon, setTile, syncItems, syncKv, syncLog, tile } from './detail-parts.js';
import { kindIcon } from './icons.js';
import { dispatcherWords, fixedWords, isFailPassed, isGroup, isInfra, isLiveEntry, machineOf, needWords, outcomeTone, outcomeWords, parentKey, placementWords, roomWords, skippedWords, timelineOf, waitWords } from './journal-model.js';
import { nameOfIn, runRow } from './list-model.js';
import { createRow, updateRow } from './list-row.js';
import { jobTitle } from './label.js';
import { isLive, jobSince, lastSeen, progressOf, runsOf } from './model.js';
import { SEVERITY_WORDS } from './notify-model.js';

const STARTING_SEC = 60; // a running attempt this young with no process seen yet is "starting"
const PILL_TONE = { green: 'green', red: 'red', orange: 'orange', gray: 'gray' };

// host: { select(row, event) } for the gate, the jobs of a gate and the rows of the folded dispatcher; markRead(alerts) for the alert's
// Read button.
export function mountRun(host) {
  const head = headIcon();
  const title = h('h2');
  const crumbs = h('p', { class: 'crumbs' });
  const pill = h('span', { class: 'pill' });
  const note = banner();
  // the alert this job is part of: its severity, read or unread, and a button to read it
  const alertText = h('span');
  const alertBtn = h('button', { class: 'link', type: 'button', text: 'Mark read' });
  const alertLine = h('p', { class: 'alertline', hidden: true }, alertText, ' ', alertBtn);
  let shownAlert = null;
  alertBtn.addEventListener('click', () => shownAlert && host.markRead([shownAlert]));

  // where and why: a short definition list; the parent is a button, the dispatcher's rows sit behind "Show more"
  const dl = h('dl', { class: 'kv why' });
  const cells = {};
  const labels = {};
  for (const name of ['Ran on', 'Placement', 'Dispatched from', 'Parent', 'Fixed by', 'Capacity']) {
    const dd = h('dd');
    cells[name] = dd;
    labels[name] = h('dt', { text: name, title: name });
    dl.append(labels[name], dd);
  }
  const parentLink = h('button', { class: 'link', type: 'button' });
  const parentText = h('span');
  cells.Parent.append(parentLink, parentText);
  let parentRow = null;
  parentLink.addEventListener('click', (e) => parentRow && host.select(parentRow, e));
  const fixedLink = h('button', { class: 'link', type: 'button' }); // the run that passed after this failure
  cells['Fixed by'].append(fixedLink);
  let fixedRow = null;
  fixedLink.addEventListener('click', (e) => fixedRow && host.select(fixedRow, e));
  const moreBtn = h('button', { class: 'link', type: 'button', text: 'Show more' });
  const foldedBody = h('div', { class: 'items', hidden: true });
  let showFolded = false;
  const whyBlock = block('Where and why', dl, moreBtn, foldedBody);

  const childrenList = h('div', { class: 'jl', role: 'list', 'aria-label': 'Jobs of this gate' });
  const childrenBlock = block('Jobs in this gate', childrenList);

  const stepsList = h('div', { class: 'events steps' });
  const timelineBlock = block('Timeline', stepsList);

  const tiles = [tile('Elapsed'), tile('CPU'), tile('Memory'), tile('Progress')];
  const tilesEl = h('div', { class: 'tiles' }, ...tiles.map((t) => t.el));
  const liveNote = h('p', { class: 'muted livenote' });
  const logBody = h('div', { class: 'log', role: 'log', tabindex: '0', 'aria-live': 'off', 'aria-label': 'Log' });
  const log = block('Log', logBody);
  const liveBlock = block('Live', liveNote, tilesEl, log.el);

  // the processes that run in this job's worktree without being its own process (annotated, not linked): apart from the live numbers above
  const relatedBody = h('div', { class: 'items' });
  const relatedBlock = block('Related processes', h('p', { class: 'muted', text: 'Running in this job\'s worktree. They are not counted as jobs and are not part of the numbers above.' }), relatedBody);

  const facts = h('dl', { class: 'kv' });
  const factsBlock = block('Details', facts);

  const el = h('div', { class: 'dv' }, h('div', { class: 'd-head' }, head.el, h('div', { class: 'hx' }, title, crumbs), pill), note.el, alertLine, whyBlock.el, childrenBlock.el, timelineBlock.el, liveBlock.el, relatedBlock.el, factsBlock.el);
  let last = null;
  const redraw = () => last && update(last.data, last.ctx);
  moreBtn.addEventListener('click', () => {
    showFolded = !showFolded;
    redraw();
  });

  function update(data, ctx) {
    last = { data, ctx };
    const { entry: e, link, fixedBy } = data;
    const { state, now } = ctx;
    const nameOf = nameOfIn(state);
    const group = isGroup(e);
    const live = isLiveEntry(e);
    const on = machineOf(e);
    const onName = nameOf(on);
    const target = state.machines.find((m) => m.id === e.ranOn);
    const origin = state.machines.find((m) => m.id === e.originMachine);
    const originName = nameOf(e.originMachine);
    const tone = outcomeTone(e);

    head.set(group ? 'check' : kindIcon(e.kind), live && e.state !== 'running' ? 'gray' : kindTone(e.kind), isInfra(e) || e.dispatcherGone ? 'warn' : origin && !isLive(origin) ? 'stale' : null);
    const heading = jobTitle(e);
    setText(title, heading);
    setData(title, 'long', heading.length > 48 ? '' : null);
    setText(crumbs, [e.class, [e.project, e.worktree].filter(Boolean).join(' / '), group ? '' : e.kind].filter(Boolean).join(' · '));
    setData(pill, 'tone', live ? (e.state === 'running' ? 'blue' : 'gray') : fixedBy ? 'gray' : PILL_TONE[tone] || 'gray');
    setText(pill, outcomeWords(e));

    // a state the page cannot be sure about: said in words, grey (the numbers below are the last ones known)
    if (live && e.dispatcherGone) note.set(`Dispatcher gone · the process on ${originName} that started this job${Number.isFinite(e.owner.pid) ? ` (pid ${e.owner.pid})` : ''} is not running. The job may still run${on ? ` on ${onName}` : ''}; the scheduler marks it stopped when nobody has updated it for 10 minutes.`, 'orange', 'warn');
    else if (live && target && !isLive(target)) note.set(`${onName} is not answering · showing the last known state; the job may have finished since.`, 'gray', 'warn');
    else if (live && origin && !isLive(origin)) note.set(`${originName} (the dispatcher) is not answering · ${lastSeen(origin, now)}. The state below is the last one it wrote.`, 'gray', 'warn');
    else if (fixedBy) note.set(`${fixedWords(fixedBy)} · a later run of the same command in this worktree passed, so this failure is no longer counted.`, 'gray', 'check');
    else if (isFailPassed(e)) note.set('Fail-first run passed · this run was made against old code and was expected to fail, to show that the new test catches the bug. It did not.', 'orange', 'warn');
    else if (isInfra(e)) note.set(`The infrastructure ended this job${e.attempts.at(-1)?.reason ? `: ${e.attempts.at(-1).reason}` : ''}. Every capable machine dropped it, or a machine stayed unreachable.`, 'orange', 'warn');
    else note.set('', 'orange');

    // the alert this job belongs to (if any): its state, and a Read button while it is unread
    const mine = (ctx.alerts || []).find(({ alert }) => alert.items.includes(`run:${e.key}`));
    shownAlert = mine ? mine.alert : null;
    setHidden(alertLine, !mine);
    if (mine) {
      setText(alertText, `${(SEVERITY_WORDS[mine.alert.sev] || SEVERITY_WORDS.info)[1].toLowerCase()} alert, ${mine.read ? 'read' : 'unread'}: ${mine.alert.title}`);
      setHidden(alertBtn, mine.read);
    }

    // where and why
    fixedRow = fixedBy ? { sel: `run:${fixedBy.key}`, key: '' } : null;
    setHidden(cells['Fixed by'], !fixedBy);
    setHidden(labels['Fixed by'], !fixedBy);
    setText(fixedLink, fixedBy ? `${jobTitle(fixedBy)} · ${clockShort(fixedBy.times.ended)}` : '');
    const preferred = e.placement?.preferred;
    setText(cells['Ran on'], on ? `${onName}${preferred ? ` (preferred: ${nameOf(preferred)})` : ''}` : live ? `not yet · ${waitWords(e, nameOf, now) || 'waiting for a free slot'}` : 'no machine (nothing ran)');
    const skipped = skippedWords(e, nameOf);
    setText(cells.Placement, [placementWords(e), skipped ? `passed over: ${skipped}` : ''].filter(Boolean).join(' · ') || 'not recorded');
    const capacity = [needWords(e), roomWords(e)].filter(Boolean).join(' · ');
    setText(cells.Capacity, capacity);
    setHidden(cells.Capacity, !capacity);
    setHidden(labels.Capacity, !capacity);
    setText(cells['Dispatched from'], [originName, Number.isFinite(e.origin.pid) ? `pid ${e.origin.pid}` : '', e.adopted ? 'adopted by another process' : '', live ? dispatcherWords(e) : ''].filter(Boolean).join(' · '));
    const parent = e.parent ? state.journal.entries.find((x) => x.key === parentKey(e)) : null;
    parentRow = parent ? { sel: `run:${parent.key}`, key: '' } : null;
    setHidden(parentLink, !parent);
    setText(parentLink, parent ? jobTitle(parent) : '');
    setText(parentText, e.parent && !parent ? `${e.parent} (no longer in the window)` : '');
    setHidden(cells.Parent, !e.parent);
    setHidden(labels.Parent, !e.parent);

    const folded = e.folded.map((f) => ({ f, m: state.machines.find((x) => x.id === f.machine) })).map(({ f, m }) => ({ f, m, j: m?.jobs.find((x) => x.id === f.jobId) })).filter(({ j }) => j);
    setHidden(moreBtn, folded.length === 0);
    setText(moreBtn, showFolded ? 'Show less' : 'Show more');
    setHidden(foldedBody, !showFolded || folded.length === 0);
    syncItems(foldedBody, folded.map(({ m, j }) => ({ label: j.label || j.id, value: j.state || '', sub: [m.name || m.id, j.summary].filter(Boolean).join(' · ') })));

    // a gate lists its jobs
    const kids = group ? runsOf(state).filter((r) => parentKey(r.e) === e.key) : [];
    setHidden(childrenBlock.el, !group);
    const rows = kids.map((r) => runRow('child', state, r, now));
    syncList(childrenList, rows, (r) => r.key, () => createRow(host, { inPane: true }), (rowEl, r) => updateRow(rowEl, r, false));
    if (group && !rows.length) setText(childrenBlock.heading, 'Jobs in this gate · none in the window');
    else setText(childrenBlock.heading, 'Jobs in this gate');

    // the timeline: text, a time and a duration per step, no animation
    const steps = timelineOf(e, nameOf, now);
    syncList(
      stepsList,
      steps.map((s, i) => ({ ...s, i })),
      (s) => s.i,
      () => h('div', { class: 'ev' }, h('time'), h('span')),
      (stepEl, s) => {
        setText(stepEl.firstChild, s.at ? clockShort(s.at) : '');
        setText(stepEl.lastChild, s.text);
        setData(stepEl.lastChild, 'tone', s.tone || null);
      },
    );

    // live: the process row the entry is linked to
    const running = e.state === 'running' && !group;
    setHidden(liveBlock.el, !running);
    const linkMachine = link ? state.machines.find((m) => m.id === e.links[0]?.machine) : undefined;
    setHidden(tilesEl, !link);
    setHidden(log.el, !(link && link.log && link.log.length));
    if (running && link && linkMachine) {
      const p = progressOf(link, jobSince(linkMachine, now));
      const elapsed = Number.isFinite(link.elapsedSec) ? link.elapsedSec + jobSince(linkMachine, now) : null;
      setText(liveNote, `Live numbers of the process on ${nameOf(linkMachine.id)}.`);
      setTile(tiles[0], elapsed === null ? '—' : duration(elapsed), '', 'process running');
      setTile(tiles[1], link.cpu !== undefined ? formatCores(link.cpu).short.split(' ')[0] : '—', link.cpu !== undefined ? 'cores' : '', link.cpu !== undefined ? `on ${nameOf(linkMachine.id)}` : 'no data');
      setTile(tiles[2], link.rssBytes ? bytes(link.rssBytes).split(' ')[0] : '—', link.rssBytes ? bytes(link.rssBytes).split(' ')[1] || '' : '', link.rssBytes ? (link.children ? `${link.children} child ${link.children === 1 ? 'process' : 'processes'}` : 'resident') : 'no data');
      setTile(tiles[3], p.pct === null ? '—' : String(p.pct), p.pct === null ? '' : '%', p.label || (p.pct === null ? 'no total reported' : ''));
      syncLog(logBody, link.log || []);
    } else if (running) {
      const attempt = e.attempts.at(-1);
      const young = attempt && Number.isFinite(attempt.started) && now - attempt.started < STARTING_SEC * 1000;
      setText(liveNote, young ? `Starting on ${onName}: no process seen there yet.` : `No process seen on ${onName || 'the machine'} yet. A command that no process rule of that machine matches shows no live numbers.`);
    }

    // related: process rows annotated as running in this job's worktree, apart from the linked ones whose numbers are the job's. Built
    // from the rows, not from `e.related` (filled only while the row's machine answers), so it agrees with the row's own text.
    const related = state.machines.flatMap((m) => m.jobs.filter((j) => j.inWorktreeOf === e.key).map((j) => ({ m, j })));
    setHidden(relatedBlock.el, related.length === 0);
    syncItems(relatedBody, related.map(({ m, j }) => ({ label: j.label || j.id, value: j.state || '', sub: [m.name || m.id, j.summary].filter(Boolean).join(' · ') })));

    // the facts the header does not say
    const attempt = e.attempts.at(-1);
    const started = Number.isFinite(e.times.started) ? e.times.started : attempt?.started;
    const ended = Number.isFinite(e.times.ended) ? e.times.ended : undefined;
    const requested = e.times.requested;
    const command = e.command || '';
    const factsList = [
      ['Command', command],
      ['Run id', [...new Set(e.attempts.map((a) => a.runId).filter(Boolean))].join(', ')],
      ['Log', attempt?.log || ''],
      ['Exit code', Number.isInteger(e.exit) ? String(e.exit) : ''],
      ['Wall time', Number.isFinite(started) ? duration(Math.max(0, ((ended ?? now) - started) / 1000)) : ''],
      ['Queue wait', Number.isFinite(requested) && Number.isFinite(started) ? duration(Math.max(0, (started - requested) / 1000)) : ''],
      ['Finished', ended ? agoShort(Math.max(0, (now - ended) / 1000)) : ''],
    ];
    const shown = factRows(factsList);
    setHidden(factsBlock.el, shown.length === 0);
    syncKv(facts, shown);
  }

  return { el, update };
}
