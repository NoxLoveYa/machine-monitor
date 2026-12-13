// The detail pane of "Overview", the landing: one bright sentence about the fleet (the lede), a card per machine with its CPU and the
// last minutes of it as a sparkline, and what is running now as job cards. The default selection when nothing else is chosen. Built
// once, then updated in place every second: a poll with nothing new writes nothing, a new sample redraws a chart's path once.

import { h, setData, setHidden, setText, setVar, syncList } from './dom.js';
import { block } from './detail-parts.js';
import { agoShort, coarse, machineDot, OS_NAME, pctTone, ratioOf, STATUS } from './format.js';
import { gapOf } from './history.js';
import { icon, machineIcon, setIcon } from './icons.js';
import { hasSource, isGroup, isLiveEntry } from './journal-model.js';
import { fleetLede, jobSel, overviewJobRows, splitText } from './list-model.js';
import { countedJobs, finishedAge, fleetOf, isStale, lastSeen, POLICY_WARN, runsOf, sinceSec, visibleJobs } from './model.js';
import { ticker } from './motion.js';
import { createSpark } from './sparkline.js';

const JOB_CARDS = 6; // more than this many running: the rest is a line, the list at the left has them all

// One machine card: name, CPU as a big number with its last minutes under it, memory and GPU as small meters, and a line on what is
// wrong. A <button> holds phrasing content only: spans.
function createCard(host, f) {
  const svg = icon('desktop');
  const ico = h('span', { class: 'ico', 'data-tone': 'neutral' }, svg);
  const name = h('b');
  const os = h('span', { class: 'os' });
  const cpuValue = h('span', { class: 'metal' });
  const chart = createSpark(52);
  const meters = ['MEM', 'GPU'].map((label) => {
    const bar = h('span', { class: 'bar' }, h('i'));
    const value = h('b');
    return { bar, value: ticker(value), el: h('span', { class: 'mrow' }, h('span', { text: label }), bar, value) };
  });
  const why = h('span', { class: 'why' });
  const el = h('button', { class: 'mcard spot', type: 'button' }, h('span', { class: 'top' }, ico, h('span', { class: 'nm' }, name, os)), h('span', { class: 'val' }, cpuValue, h('span', { class: 'lab', text: 'CPU' })), chart.el, why, h('span', { class: 'mm' }, ...meters.map((m) => m.el)));
  el.parts = { ico, svg, name, os, cpuEl: cpuValue, cpu: ticker(cpuValue), chart, meters, why };
  el.addEventListener('click', (e) => host.select({ sel: `machine:${f.id}`, key: '' }, e));
  return el;
}

function updateCard(el, f, m, now, past) {
  const p = el.parts;
  const [tone] = STATUS[f.paused ? 'paused' : f.status] || STATUS.offline;
  setIcon(p.svg, machineIcon(m));
  setData(p.ico, 'st', machineDot(tone));
  setText(p.name, f.name);
  if (p.name.title !== f.name) p.name.title = f.name; // the name is clipped to one line
  const word = f.live ? (f.running ? `${f.running} running` : 'idle') : f.paused ? 'paused' : 'offline';
  setText(p.os, [OS_NAME[f.os] || f.os || '', word].filter(Boolean).join(' · '));
  setData(el, 'dim', f.live ? null : '');
  const cpuShown = f.live && Number.isFinite(f.cpu);
  const cpuTone = cpuShown ? pctTone(f.cpu) : 'gray';
  p.cpu.set(cpuShown ? `${Math.round(f.cpu)}%` : '-');
  setData(p.cpuEl, 'tone', cpuTone === 'blue' || cpuTone === 'gray' ? null : cpuTone); // white metal until the load is a worry
  p.chart.tone(f.live ? cpuTone : 'gray');
  p.chart.set(past.cpu, past.n.cpu, { gapMs: gapOf(m) });
  [f.mem, f.gpu ? f.gpu.util : null].forEach((v, i) => {
    const meter = p.meters[i];
    const shown = f.live && Number.isFinite(v);
    setHidden(meter.el, (f.live && !Number.isFinite(v)) || (i === 1 && f.gpu === null)); // a meter the machine does not report (no GPU) is left out, live or not
    setVar(meter.bar.firstChild, '--p', ratioOf(shown ? v : 0));
    setData(meter.bar, 'tone', shown ? pctTone(v) : 'gray');
    meter.value.set(shown ? `${Math.round(v)}%` : '-');
  });
  const trouble = f.live ? [f.reason, f.failed ? `${f.failed} failed` : '', f.policy ? `${f.policy} ${f.policy === 1 ? 'job' : 'jobs'} ${POLICY_WARN}` : '', f.queue].filter(Boolean).join(' · ') : f.paused ? 'Paused in the config' : f.reason ? `${f.reason} · ${lastSeen(m, now)}` : ['Offline', lastSeen(m, now)].join(' · ');
  setText(p.why, trouble);
  setHidden(p.why, !trouble);
  setData(p.why, 'tone', f.live ? (f.reason || f.policy ? 'orange' : null) : 'gray');
}

// One job card: kind icon, name and where, the percentage (or what it is doing when it has no total), a bar and the time.
function createJob(host) {
  const svg = icon('job');
  const ico = h('span', { class: 'ico' }, svg);
  const title = h('b', { class: 't' });
  const sub = h('span', { class: 'sb' }); // not .s: the digit strips of the percentage are .s
  const pc = h('span', { class: 'pc' });
  const phase = h('span', { class: 'ph' });
  const bar = h('span', { class: 'bar xl' }, h('i'));
  const spent = h('span');
  const left = h('span');
  const button = h('button', { class: 'jcard spot', type: 'button' }, h('span', { class: 'jh' }, ico, h('span', { class: 'nm' }, title, sub), pc, phase), bar, h('span', { class: 'ft' }, spent, left));
  const el = h('div', { class: 'li', role: 'listitem' }, button);
  el.parts = { ico, svg, title, sub, pc, ticker: ticker(pc), phase, bar, spent, left, button, row: null };
  button.addEventListener('click', (e) => host.select(el.parts.row, e));
  return el;
}

function updateJob(el, r) {
  const p = el.parts;
  p.row = r;
  setData(p.button, 'state', r.state);
  setIcon(p.svg, r.icon);
  setData(p.ico, 'tone', r.iconTone || r.tone);
  setData(p.ico, 'st', r.st || null);
  setText(p.title, r.title);
  setText(p.sub, r.sub);
  if (p.sub.title !== r.sub) p.sub.title = r.sub;
  const known = r.ratio !== null;
  setHidden(p.pc, !known);
  setHidden(p.phase, known);
  if (known) p.ticker.set(`${r.pct}%`);
  else setText(p.phase, r.phase.split(' · ')[0] || r.accText); // what it is doing, short ("phase 4"); the card is narrow
  setData(p.bar, 'tone', r.tone);
  setVar(p.bar.firstChild, '--p', known ? ratioOf(r.ratio * 100) : '1');
  setData(p.bar, 'indet', known ? null : ''); // no total: a hatched track with no head
  setData(p.bar, 'estimate', known && r.estimate ? '' : null); // no sheen on these bars: the big bar of a job is the only thing that loops
  setText(p.spent, r.elapsedSec !== null ? coarse(r.elapsedSec) : r.state === 'queued' ? 'waiting' : '');
  setText(p.left, r.etaSec !== null ? (r.etaSec < 60 ? '<1m left' : `~${coarse(r.etaSec)} left`) : known ? '' : 'no total');
}

// host: { select(row, event) } for a click on a machine or one of its jobs.
export function mountOverview(host) {
  const title = h('h2', { class: 'eb', text: 'Overview' });
  const hi = h('span', { class: 'hi' });
  const lo = h('span', { class: 'lo' });
  const lede = h('p', { class: 'lede' }, hi, lo);
  const cards = h('div', { class: 'mcards' });
  const jobs = h('div', { class: 'jc', role: 'list', 'aria-label': 'Jobs running now' });
  const more = h('p', { class: 'muted more' });
  // Nothing running: one quiet line (the charts are what moves, they get the room): "Nothing running. Last: <job> failed 1h ago", the
  // job a button that selects it. Machines that do not answer make it a sentence (data-long), which wraps in a box of its own.
  const emptyText = h('span', { class: 'say' });
  const lastJob = h('button', { class: 'link', type: 'button' });
  const lastAfter = h('span');
  const emptyLast = h('span', { class: 'last' }, 'Last: ', lastJob, lastAfter);
  const empty = h('div', { class: 'quiet' }, icon('pulse'), emptyText, emptyLast);
  let lastRow = null;
  lastJob.addEventListener('click', (e) => lastRow && host.select(lastRow, e));
  const machinesBlock = block('Machines', cards);
  machinesBlock.heading.append(h('span', { text: 'last 5 min' }));
  const jobsBlock = block('Running now', jobs, more, empty);
  const jobsCount = h('span');
  jobsBlock.heading.append(jobsCount);
  // the job journal, in one muted line under the machine cards: where the last jobs ran, and a link to the Jobs pane
  const splitLine = h('span');
  const splitLink = h('button', { class: 'link', type: 'button', text: 'Open the job split' });
  splitLink.addEventListener('click', () => host.openJobs && host.openJobs({}));
  const jobsLine = h('p', { class: 'muted jline', hidden: true }, splitLine, ' ', splitLink);
  const el = h('div', { class: 'dv' }, h('div', { class: 'd-head' }, h('div', { class: 'hx' }, title, lede)), machinesBlock.el, jobsLine, jobsBlock.el);

  function update(data, ctx) {
    const { state, now, counts } = ctx;
    const text = fleetLede(counts);
    setText(hi, text.hi);
    const sig = JSON.stringify(text.lo);
    if (lo.sig !== sig) {
      // the failed count is red, the rest quiet: rebuilt only when the sentence changes
      lo.sig = sig;
      lo.replaceChildren(...text.lo.map((piece) => (piece.bad ? h('em', { text: piece.text }) : piece.text)));
    }
    const source = hasSource(state);
    setText(splitLine, source ? `Job split: ${splitText(state)}.` : '');
    setHidden(jobsLine, !source);
    const fleet = fleetOf(state, now);
    syncList(cards, fleet, (f) => f.id, (f) => createCard(host, f), (card, f) => updateCard(card, f, state.machines.find((m) => m.id === f.id), now, ctx.history.get(f.id)));
    // the cards are built for the first JOB_CARDS only, the totals come from the whole list (overviewJobRows would stop at 20)
    const total = ctx.running.length;
    const rows = overviewJobRows(state, now, ctx.running.slice(0, JOB_CARDS));
    syncList(jobs, rows, (r) => r.key, () => createJob(host), updateJob);
    setHidden(jobs, total === 0);
    setText(more, total > JOB_CARDS ? `+${total - JOB_CARDS} more` : '');
    setHidden(more, total <= JOB_CARDS);
    // the heading counts what the lede counts (running, not queued) and names the queued ones the lede names after it
    setText(jobsCount, total ? `${counts.running}${counts.queued ? ` · ${counts.queued} queued` : ''}` : '');
    // Nothing running: jobs of a machine that does not answer are not running as far as the page knows, and it says so.
    const unseen = state.machines.flatMap((m) => countedJobs(state, m).filter((j) => isStale(m, j)).map(() => m.name || m.id));
    const names = [...new Set(unseen)];
    const n = unseen.length;
    setText(emptyText, n ? `Nothing is running on the machines that answer. ${n} ${n === 1 ? 'job was' : 'jobs were'} running on ${names.join(', ')} when ${names.length === 1 ? 'it' : 'they'} last reported.` : 'Nothing running.');
    setData(empty, 'long', n ? '' : null);
    const last = lastFinished(state, now);
    lastRow = last ? { sel: last.run ? `run:${last.run.e.key}` : jobSel(last.m.id, last.j.id), key: '' } : null;
    if (last) {
      setText(lastJob, last.j.label || last.j.id);
      setText(lastAfter, ` ${last.j.state === 'failed' ? 'failed' : 'finished'} ${agoShort(last.age)}`);
    }
    setHidden(emptyLast, !last);
    setHidden(empty, total > 0);
    setData(el, 'quiet', total === 0 ? '' : null); // the machine cards' charts take the room the job cards do not use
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
