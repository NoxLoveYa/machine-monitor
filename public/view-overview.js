// The detail pane of "Overview", the landing and the steering page: one sentence about the fleet (the lede), what needs the owner,
// one lane per machine (CPU, MEM, running and free slots, what waits for it), what waits and what runs as compact rows, and one line
// for today. Built once, then updated in place every second: a poll with nothing new writes nothing.

import { h, setAttr, setData, setHidden, setText, setVar, syncList } from './dom.js';
import { block } from './detail-parts.js';
import { agoShort, pctTone, ratioOf } from './format.js';
import { icon } from './icons.js';
import { isGroup, isLiveEntry } from './journal-model.js';
import { jobSel, overviewJobRows } from './list-model.js';
import { countedJobs, finishedAge, isStale, runsOf, sinceSec, visibleJobs } from './model.js';
import { countsForBell, needsYou, SEVERITY_WORDS } from './notify-model.js';
import { fleetLede, todayOf } from './overview-model.js';

const NEEDS = 3; // alerts shown under "Needs you"
const WAITING_ROWS = 5;
const RUNNING_ROWS = 6;

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

// A small meter in a lane: its label, a bar and the percentage.
function meter(label) {
  const bar = h('span', { class: 'bar mini' }, h('i'));
  const value = h('b');
  return { bar, value, el: h('span', { class: 'lm' }, h('span', { text: label }), bar, value) };
}

function createLane(host) {
  const dot = h('i', { class: 'ld', 'aria-hidden': 'true' });
  const name = h('b', { class: 'ln' });
  const cpu = meter('CPU');
  const mem = meter('MEM');
  const slots = h('span', { class: 'ls' });
  const wait = h('span', { class: 'lw' });
  const away = h('span', { class: 'la' });
  const button = h('button', { class: 'lane', type: 'button' }, dot, name, cpu.el, mem.el, slots, wait, away);
  const el = h('div', { class: 'li', role: 'listitem' }, button);
  el.parts = { button, dot, name, cpu, mem, slots, wait, away, sel: '' };
  button.addEventListener('click', (e) => host.select({ sel: el.parts.sel, key: '' }, e));
  return el;
}

function updateLane(el, l) {
  const p = el.parts;
  p.sel = l.sel;
  setData(p.dot, 'tone', l.live ? (l.status === 'degraded' ? 'orange' : 'green') : 'gray');
  setText(p.name, l.name);
  const live = l.live;
  for (const [m, v] of [[p.cpu, l.cpu], [p.mem, l.mem]]) {
    const shown = live && Number.isFinite(v);
    setHidden(m.el, !live);
    setVar(m.bar.firstChild, '--p', ratioOf(shown ? v : 0));
    setData(m.bar, 'tone', shown ? pctTone(v) : 'gray');
    setText(m.value, shown ? `${Math.round(v)}%` : '-');
  }
  setHidden(p.slots, !live);
  // the dot's orange is not the only sign of a degraded machine: the word is in the line
  setText(p.slots, live ? `${l.status === 'degraded' ? 'degraded · ' : ''}${l.running} running${l.free !== null ? ` · ${l.free} of ${l.cap} slots free` : ''}` : '');
  const idle = l.idleMs > 0;
  const waitText = idle ? `▲ idle ${agoShort(l.idleMs / 1000).replace(' ago', '')} · ${l.idleWaiting} wait` : l.waitingFor ? `${l.waitingFor} waiting for it` : '';
  setHidden(p.wait, !live || !waitText);
  setText(p.wait, live ? waitText : '');
  setData(p.wait, 'tone', idle ? 'orange' : null);
  // "not answering · last seen 7m ago" once the machine counts as down (as the alert and the lede say), "connecting" before its first answer
  const awayWord = l.sched || (l.paused ? 'paused' : l.connecting ? 'connecting' : l.down ? 'not answering' : 'no answer yet');
  setHidden(p.away, live && !l.sched);
  setText(p.away, live && !l.sched ? '' : [awayWord, l.sched || l.paused || l.connecting ? '' : l.away].filter(Boolean).join(' · '));
  setData(p.button, 'dim', live ? null : '');
}

// One compact row (a waiting or a running job): title, the three-part sub-line, and one state word with its time (a bar when a total is known).
function createCrow(host) {
  const title = h('span', { class: 'ct' });
  const sub = h('span', { class: 'cb' });
  const bar = h('span', { class: 'bar mini', hidden: true }, h('i'));
  const right = h('span', { class: 'cr' });
  const button = h('button', { class: 'crow', type: 'button' }, title, sub, bar, right);
  const el = h('div', { class: 'li', role: 'listitem' }, button);
  el.parts = { title, sub, bar, right, button, row: null };
  button.addEventListener('click', (e) => host.select(el.parts.row, e));
  return el;
}

function updateCrow(el, r) {
  const p = el.parts;
  p.row = r;
  setData(p.button, 'state', r.state);
  setText(p.title, r.title);
  if (p.title.title !== r.title) p.title.title = r.title;
  setText(p.sub, r.sub);
  if (p.sub.title !== r.sub) p.sub.title = r.sub;
  const bar = (r.state === 'running' || r.state === 'degraded') && r.ratio !== null;
  setHidden(p.bar, !bar);
  if (bar) {
    setVar(p.bar.firstChild, '--p', ratioOf(r.ratio * 100));
    setData(p.bar, 'tone', r.tone);
    setData(p.bar, 'estimate', r.estimate ? '' : null);
  }
  setText(p.right, r.accText);
  setData(p.right, 'tone', r.accTone || null);
}

// One alert under "Needs you": severity, title, one line, Open and Read. The wide button over the card is for the mouse (it does what Open
// does) and is out of the tab order: the keyboard has one stop per action, and each is named with the alert's title.
// `keepFocus(el)`: before Read, says where the focus goes once the card is gone (a function to call after the page has redrawn).
function createNeed(host, keepFocus) {
  const glyph = h('i', { 'aria-hidden': 'true' });
  const word = h('b');
  const t = h('span', { class: 't' });
  const sub = h('span', { class: 'sub' });
  const main = h('button', { class: 'ny-main', type: 'button', tabindex: '-1' }, h('span', { class: 'sev' }, glyph, word), h('span', { class: 'tx' }, t, sub));
  const open = h('button', { class: 'ny-open', type: 'button', text: 'Open' });
  const read = h('button', { class: 'ny-read', type: 'button', text: 'Read' });
  const el = h('div', { class: 'ny', role: 'listitem' }, main, open, read);
  el.parts = { glyph, word, t, sub, open, read, alert: null };
  const choose = () => el.parts.alert && host.openAlert(el.parts.alert);
  main.addEventListener('click', choose);
  open.addEventListener('click', choose);
  read.addEventListener('click', () => {
    if (!el.parts.alert) return;
    const after = keepFocus(el);
    host.markRead([el.parts.alert]);
    after();
  });
  return el;
}

function updateNeed(el, a) {
  const p = el.parts;
  p.alert = a;
  const [glyph, word] = SEVERITY_WORDS[a.sev] || SEVERITY_WORDS.info;
  setText(p.glyph, glyph);
  setText(p.word, word);
  setText(p.t, a.title);
  setText(p.sub, a.sub);
  setAttr(p.open, 'aria-label', `Open: ${a.title}`);
  setAttr(p.read, 'aria-label', `Read: ${a.title}`);
  setData(el, 'sev', a.sev);
}

// host: { select(row, event), openJobs(filter), openAlert(alert), openAlerts(), markRead(alerts) }.
export function mountOverview(host) {
  const title = h('h2', { class: 'eb', text: 'Overview' });
  const hi = h('span', { class: 'hi' });
  const lo = h('span', { class: 'lo' });
  const lede = h('p', { class: 'lede' }, hi, lo);
  // what needs the owner: at most three unread alerts, or one quiet line
  const needs = h('div', { class: 'nys', role: 'list', 'aria-label': 'Alerts that need you' });
  const noNeeds = h('p', { class: 'muted nys-none', tabindex: '-1', text: 'Nothing needs you.' });
  const unread = h('span');
  const allAlerts = h('button', { class: 'link', type: 'button', text: 'All alerts →' });
  allAlerts.addEventListener('click', () => host.openAlerts());
  // Read removes the card the focus is on: it goes to the next card's Read, else the previous one's, else "All alerts →", else the quiet
  // line, never to the page. Only a focus that was in the card moves.
  const keepFocus = (card) => {
    const cards = [...needs.children];
    const at = cards.indexOf(card);
    const near = cards[at + 1] ?? cards[at - 1];
    const had = card.contains(document.activeElement);
    return () => {
      if (!had) return;
      const target = [near?.parts?.read, allAlerts, noNeeds].find((x) => x && x.isConnected && !x.hidden && !x.closest('[hidden]'));
      if (target) target.focus({ preventScroll: true });
    };
  };
  const needsBlock = block('Needs you', needs, noNeeds);
  needsBlock.heading.append(h('span', { class: 'meta' }, unread, allAlerts));
  // one lane per machine
  const lanes = h('div', { class: 'lanes', role: 'list', 'aria-label': 'Machines' });
  const machinesBlock = block('Machines', lanes);
  // what waits (longest first) and what runs
  const waitingRows = h('div', { class: 'crows wt', role: 'list', 'aria-label': 'Jobs waiting' });
  const waitingMore = h('button', { class: 'link more', type: 'button' });
  waitingMore.addEventListener('click', () => host.openJobs({ st: 'waiting' }));
  const waitingBlock = block('', waitingRows, waitingMore);
  const waitingTitle = h('span');
  waitingBlock.heading.replaceChildren(waitingTitle, h('span', { text: 'longest first' }));
  const runningRows = h('div', { class: 'crows rn', role: 'list', 'aria-label': 'Jobs running now' });
  const runningMore = h('button', { class: 'link more', type: 'button' });
  runningMore.addEventListener('click', () => host.openJobs({ st: 'running' }));
  // Nothing running: one quiet line (the machine lanes are what moves): "Nothing running. Last: <job> failed 1h ago", the job a
  // button that selects it. Machines that do not answer make it a sentence (data-long), which wraps in a box of its own.
  const emptyText = h('span', { class: 'say' });
  const lastJob = h('button', { class: 'link', type: 'button' });
  const lastAfter = h('span');
  const emptyLast = h('span', { class: 'last' }, 'Last: ', lastJob, lastAfter);
  const empty = h('div', { class: 'quiet' }, icon('pulse'), emptyText, emptyLast);
  let lastRow = null;
  lastJob.addEventListener('click', (e) => lastRow && host.select(lastRow, e));
  const runningBlock = block('Running', runningRows, runningMore, empty);
  const runningTitle = h('span');
  runningBlock.heading.replaceChildren(runningTitle);
  // today: one line, and a link to its detail
  const todayText = h('span');
  const steering = h('button', { class: 'link', type: 'button', text: 'Steering →' });
  steering.addEventListener('click', () => host.openJobs({ t: 'steering' }));
  const today = h('p', { class: 'today', hidden: true }, h('b', { text: 'Today' }), todayText, steering);
  const el = h('div', { class: 'dv' }, h('div', { class: 'd-head' }, h('div', { class: 'hx' }, title, lede)), needsBlock.el, machinesBlock.el, waitingBlock.el, runningBlock.el, today);

  function update(data, ctx) {
    const { state, now, counts } = ctx;
    const text = fleetLede({ running: counts.running, waiting: counts.waiting, lanes: counts.lanes });
    setText(hi, text.hi);
    setText(lo, text.lo);
    setHidden(lo, !text.lo);

    // Needs you: the unread alerts of warning or above, most severe first
    const pairs = ctx.alerts || [];
    const readOf = new Map(pairs.map((x) => [x.alert, x.read]));
    const alerts = pairs.map((x) => x.alert);
    const isRead = (a) => readOf.get(a) === true;
    const unreadAll = alerts.filter((a) => !isRead(a) && countsForBell(a));
    syncList(needs, needsYou(alerts, isRead, NEEDS), (a) => a.id, () => createNeed(host, keepFocus), updateNeed);
    setHidden(needs, unreadAll.length === 0);
    setHidden(noNeeds, unreadAll.length > 0);
    setText(unread, unreadAll.length ? `${unreadAll.length} unread · ` : '');
    setHidden(allAlerts, alerts.length === 0);

    syncList(lanes, counts.lanes, (l) => l.id, () => createLane(host), updateLane);

    const waiting = ctx.jobs.waiting;
    setHidden(waitingBlock.el, waiting.length === 0);
    syncList(waitingRows, overviewJobRows(state, now, waiting.slice(0, WAITING_ROWS)), (r) => r.key, () => createCrow(host), updateCrow);
    setText(waitingTitle, `Waiting (${waiting.length})`);
    setText(waitingMore, waiting.length > WAITING_ROWS ? `${waiting.length - WAITING_ROWS} more →` : '');
    setHidden(waitingMore, waiting.length <= WAITING_ROWS);

    const running = ctx.jobs.running;
    syncList(runningRows, overviewJobRows(state, now, running.slice(0, RUNNING_ROWS)), (r) => r.key, () => createCrow(host), updateCrow);
    setHidden(runningRows, running.length === 0);
    setText(runningTitle, `Running${running.length ? ` (${running.length})` : ''}`);
    setText(runningMore, running.length > RUNNING_ROWS ? `${running.length - RUNNING_ROWS} more →` : '');
    setHidden(runningMore, running.length <= RUNNING_ROWS);
    // Nothing running: jobs of a machine that does not answer are not running as far as the page knows, and it says so.
    const unseen = state.machines.flatMap((m) => countedJobs(state, m).filter((j) => isStale(m, j)).map(() => m.name || m.id));
    const names = [...new Set(unseen)];
    const n = unseen.length;
    setText(emptyText, n ? `Nothing is running on the machines that answer. ${plural(n, 'job')} ${n === 1 ? 'was' : 'were'} running on ${names.join(', ')} when ${names.length === 1 ? 'it' : 'they'} last reported.` : 'Nothing running.');
    setData(empty, 'long', n ? '' : null);
    const last = lastFinished(state, now);
    lastRow = last ? { sel: last.run ? `run:${last.run.e.key}` : jobSel(last.m.id, last.j.id), key: '' } : null;
    if (last) {
      setText(lastJob, last.j.label || last.j.id);
      setText(lastAfter, ` ${last.j.state === 'failed' ? 'failed' : 'finished'} ${agoShort(last.age)}`);
    }
    setHidden(emptyLast, !last);
    setHidden(empty, running.length > 0);

    const line = todayOf(state, now);
    setText(todayText, line ? ` ${line}` : '');
    setHidden(today, !line);
  }

  return { el, update };
}

// The job that finished last, on any machine: { m, j, age } (null when none did).
function lastFinished(state, now) {
  const extra = sinceSec(state, now);
  let best = null;
  const consider = (m, j, run) => {
    if (j.state !== 'done' && j.state !== 'failed') return;
    const age = finishedAge(m, j, now, extra);
    if (!best || age < best.age) best = { m, j, age, run };
  };
  for (const m of state.machines) for (const j of visibleJobs(state, m)) consider(m, j);
  for (const r of runsOf(state)) if (!isLiveEntry(r.e) && !isGroup(r.e)) consider(r.m, r.j, r);
  return best;
}
