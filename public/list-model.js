// The left list of the page, as data: sections and rows built from the normalized state. Pure: the time is an argument, no DOM.
//   Fleet            one row, Overview (the fleet summary; the default selection)
//   Running          running and degraded jobs of machines that answer: as many rows as the Running counter says
//   Waiting          jobs that wait for a free slot (the scheduler's "queued")
//   Not counted      listed but not a job of its own (a gate, a process an entry stands for, a job of a machine that does not answer)
//   Dispatcher gone  live entries whose dispatcher process is gone, never in Running, Waiting or a counter: greyed, collapsed until opened
//                    (`open`), one line each with how long ago it was last written; the producer's sweep marks them stopped after 10 minutes
//   Machines         every machine
//   Projects         the job groups of groupJobs (projects by worktree, label groups, Unassigned)
//   Recently finished  done jobs and failed ones
// What needs a look is not a section: it is an alert (notify-model.js), behind the bell.
// A row is `{ key, sel, type, title, sub, tone, icon, … }`; `sel` is what the address stores (#sel=…), `key` is unique in the list.
// A job of the job journal is ONE row (type 'run', sel `run:<key>`) in place of the process rows it is linked to or folded into
// (docs/job-journal.md): in Running, Projects, Recently finished and a machine's pane.

import { agoShort, coarse, jobDot, jobTone, kindTone, machineDot, OS_NAME, STATUS } from './format.js';
import { kindIcon, machineIcon } from './icons.js';
import { badgesOf, fixedWords, hasSource, isExpectedFail, isFailPassed, isFailure, isGroup, isInfra, isLiveEntry, machineOf, namer, outcomeTone, placementWords, shortOutcome, splitSentence, statsOf, waitSince, waitWords } from './journal-model.js';
import { jobTitle } from './label.js';
import { FAILED_FRESH_SEC, finishedAge, groupJobs, groupOfJob, groupSentence, isCoveredRow, isLive, jobSince, jobState, lastSeen, policyOf, POLICY_WARN, policyWords, progressOf, runFailures, runsOf, runsOn, sinceSec, visibleJobs } from './model.js';
import { fuzzy } from './palette.js';
import { jobKey } from './url.js';

// `bare`: the section has no visible header (a section of one row is noise: Overview is the first row; the header only names the
// group for a screen reader). `collapsible`: the rows show only when the section is opened (or a search is on).
export const SECTIONS = [
  { id: 'fleet', title: 'Fleet', bare: true },
  { id: 'running', title: 'Running' },
  { id: 'waiting', title: 'Waiting' },
  { id: 'uncounted', title: 'Not counted' },
  { id: 'gone', title: 'Dispatcher gone (will be closed)', collapsible: true },
  { id: 'machines', title: 'Machines' },
  { id: 'projects', title: 'Projects' },
  { id: 'recent', title: 'Recently finished' },
];
// `#view=` and the palette's views name a section of the list.
export const VIEW_SECTION = { overview: 'fleet', projects: 'projects', machines: 'machines', activity: 'recent' };
export const FILTER_SECTION = { running: ['running', 'waiting', 'uncounted'] };

const RECENT_LIMIT = 6;
const RUNNING_SORT = { running: 0, degraded: 1, queued: 2 };

export const jobSel = (machineId, jobId) => `job:${jobKey(machineId, jobId)}`;
export const machineSel = (id) => `machine:${id}`;
export function groupSel(g) {
  if (g.type === 'project') return `project:${g.projectId}/${g.worktree}`;
  return g.type === 'label' ? `label:${g.name}` : 'unassigned';
}
export const groupTitle = (g) => (g.type === 'project' ? `${g.name} / ${g.worktree}` : g.name);

// A job of a machine that is offline or paused is not "running": its row says when the machine was last seen, is grey, and has no
// bar (state 'stale', see jobState); everything else about it stays readable.
function jobRow(section, state, m, j, now) {
  const since = jobSince(m, now);
  const p = progressOf(j, since);
  const where = groupOfJob(j, state.projects) || j.summary || '';
  const shown = jobState(m, j);
  const stale = shown === 'stale';
  const policy = stale ? '' : policyOf(m, j); // the job policy's verdict: a warning is a corner dot and words, never colour alone
  const tree = j.inWorktreeOf ? state.journal?.entries.find((x) => x.key === j.inWorktreeOf) : undefined; // an annotated row says whose worktree it runs in
  const inTree = tree ? `in the worktree of: ${tree.label}` : '';
  const row = {
    key: `${section}:${jobSel(m.id, j.id)}`,
    sel: jobSel(m.id, j.id),
    type: 'job',
    title: jobTitle({ label: j.label || j.id }),
    sub: [where, m.name || m.id, policy ? policyWords(j) : '', inTree].filter(Boolean).join(' · '),
    tone: stale ? 'gray' : jobTone(j),
    // the icon is the kind of job (its tint too: build blue, test green, analysis violet); the state is the dot in its corner
    icon: kindIcon(j.kind),
    iconTone: stale || j.state === 'queued' ? 'gray' : kindTone(j.kind),
    st: policy === 'warn' ? 'warn' : jobDot(j.state, stale),
    state: shown,
    kind: j.kind,
    dim: !isLive(m),
    ratio: stale ? null : p.ratio,
    pct: stale ? null : p.pct,
    estimate: p.estimate,
    elapsedSec: !stale && Number.isFinite(j.elapsedSec) ? j.elapsedSec + since : null, // what the Overview's job cards say, a minute at a time
    etaSec: stale ? null : p.etaSec,
    phase: p.label,
    accText: '',
    accTone: '',
    search: `${j.label || ''} ${j.kind || ''} ${j.state} ${m.name || m.id} ${where}${policy ? ` ${policyWords(j)}` : ''}${inTree ? ` ${inTree}` : ''}`,
  };
  if (stale) row.accText = lastSeen(m, now);
  else if (j.state === 'running' || j.state === 'degraded') {
    row.accText = p.pct === null ? j.state : `${p.pct}%`;
    row.accTone = j.state === 'degraded' ? 'orange' : '';
  } else if (j.state === 'queued') row.accText = 'queued';
  else {
    const age = finishedAge(m, j, now, sinceSec(state, now));
    const ago = agoShort(age);
    // A failure is red, but never by its colour alone (the word is there for a screen reader and for colour blindness), and only while it
    // counts as a failure of the last hour (the counter above says the same); an old one is quiet text and keeps its red corner dot.
    row.accText = j.state === 'failed' ? (ago ? `failed · ${ago}` : 'failed') : ago || j.state;
    row.accTone = j.state === 'failed' ? (age < FAILED_FRESH_SEC ? 'red' : 'muted') : '';
  }
  return row;
}

const namers = new WeakMap();
export function nameOfIn(state) {
  if (!namers.has(state)) namers.set(state, namer(state.machines));
  return namers.get(state);
}

export const runSel = (e) => `run:${e.key}`;

// The first two parts of a wait ("2 of 3 · Laptop busy flag"): what fits a row.
const waitShort = (e, nameOf, now) => waitWords(e, nameOf, now).split(' · ').slice(0, 2).join(' · ');

// One row for a journal entry: `r` is an item of runsOf ({ e, m, j }). The job-shaped copy gives the progress, elapsed time and
// state like any job row; the entry gives the words: where it ran, its class, how the scheduler placed it, the badges. `text`: the
// second line is replaced (a wait with all its reasons in the Jobs pane's queue).
export function runRow(section, state, r, now, text = '') {
  const { e, m, j } = r;
  const nameOf = nameOfIn(state);
  const live = isLiveEntry(e);
  // A live entry is the scheduler's own word that it runs: when the machine that dispatched it does not answer, nothing says so any more.
  const originDown = live && r.originLive === false;
  // In its own section an entry whose dispatcher is gone is greyed like an unknown one: it does not run, and nothing updates it
  const listedGone = section === 'gone' && live && r.gone;
  const shown = jobRow(section, state, m, j, now);
  const targetDown = shown.state === 'stale';
  const base = (originDown || listedGone) && !targetDown ? { ...shown, state: 'stale', dim: true, ratio: null, pct: null, etaSec: null, elapsedSec: null, iconTone: 'gray', st: jobDot(j.state, true) } : shown;
  const on = machineOf(e);
  const ranName = on ? nameOf(on) : '';
  const stale = base.state === 'stale';
  const waiting = live && !on;
  const parts = [ranName || (live ? 'waiting' : ''), e.class, waiting ? waitShort(e, nameOf, now) : placementWords(e)].filter(Boolean);
  let accText = base.accText;
  let accTone = base.accTone;
  if (listedGone) {
    // `updated` is when the producer last wrote the entry: it does not move while a job runs, so it is "last written", not "last seen alive"
    const ago = Number.isFinite(e.updated) ? agoShort(Math.max(0, (now - e.updated) / 1000)) : '';
    accText = ago ? `written ${ago}` : 'dispatcher gone';
    accTone = '';
  } else if (stale) {
    const origin = state.machines.find((x) => x.id === e.originMachine);
    if (targetDown && on && m.id === e.ranOn) accText = `${ranName} not answering`;
    else if (originDown && origin && m.id !== origin.id) accText = `${nameOf(origin.id)} not answering · ${lastSeen(origin, now)}`;
    else accText = lastSeen(m, now);
  } else if (live && e.dispatcherGone) {
    accText = 'dispatcher gone';
    accTone = 'orange';
  } else if (e.state === 'running') accText = base.pct === null ? (Number.isFinite(base.elapsedSec) ? coarse(base.elapsedSec) : 'running') : base.accText;
  else if (live) {
    const since = waitSince(e);
    accText = `waiting ${since === undefined ? '' : coarse(Math.max(0, (now - since) / 1000))}`.trim();
  } else {
    const age = finishedAge(m, j, now, sinceSec(state, now));
    const word = shortOutcome(e);
    accText = e.outcome === 'failed' && Number.isInteger(e.exit) ? word : `${word}${agoShort(age) ? ` · ${agoShort(age)}` : ''}`;
    const fresh = age < FAILED_FRESH_SEC;
    accTone = r.fixedBy ? '' : isFailure(e) && j.state === 'failed' ? (fresh ? 'red' : 'muted') : isInfra(e) || isFailPassed(e) ? (fresh ? 'orange' : 'muted') : '';
  }
  const gone = live && e.dispatcherGone;
  // a failure that a later run passed: neutral, with the word that says so (its pane links to that run)
  const badges = r.fixedBy ? [{ text: fixedWords(r.fixedBy), tone: '' }, ...badgesOf(e).map((b) => (b.tone ? { ...b, tone: '' } : b))] : badgesOf(e);
  return {
    ...base,
    key: `${section}:${runSel(e)}`,
    sel: runSel(e),
    type: 'run',
    title: jobTitle(e),
    sub: text || parts.join(' · '),
    tone: stale || r.fixedBy ? 'gray' : isInfra(e) || isFailPassed(e) || isExpectedFail(e) ? outcomeTone(e) : base.tone,
    icon: isGroup(e) ? 'check' : kindIcon(e.kind),
    st: stale ? 'stale' : r.fixedBy ? base.st : gone || isInfra(e) || isFailPassed(e) ? 'warn' : base.st,
    accText,
    accTone,
    badges,
    search: `${base.search} ${e.command || ''} ${e.class} ${on || ''} ${ranName} ${e.project} ${e.attempts.flatMap((a) => [a.runId, a.machine]).filter(Boolean).join(' ')} ${placementWords(e)} ${badges.map((b) => b.text).join(' ')}${gone ? ' dispatcher gone' : ''}`,
  };
}

// The row of an item of the lists: a journal entry (`run`) or a process row.
const rowOf = (section, state, item, now) => (item.run ? runRow(section, state, item.run, now) : jobRow(section, state, item.m, item.j, now));
const itemSel = (item) => (item.run ? runSel(item.run.e) : jobSel(item.m.id, item.j.id));
// A run as an item of the lists ({ m, j, run }), so every list treats entries and process rows alike.
const asItem = (r, extra = {}) => ({ m: r.m, j: r.j, run: r, ...extra });

function machineRow(section, state, m) {
  const hl = m.health || {};
  const status = m.paused ? 'paused' : m.status;
  const [tone] = STATUS[status] || STATUS.offline;
  const noData = Object.keys(m.collectorErrors || {});
  const reason = m.error || (noData.length ? `no data: ${noData.join(', ')}` : '');
  const os = OS_NAME[m.os] || m.os || '';
  return {
    key: `${section}:${machineSel(m.id)}`,
    sel: machineSel(m.id),
    type: 'machine',
    title: m.name || m.id,
    sub: [os, m.transport === 'ssh' ? 'remote' : 'this machine'].filter(Boolean).join(' · '),
    tone,
    icon: machineIcon(m),
    iconTone: 'neutral', // a machine is neutral glass: green would mean "test"; its status is the corner dot
    st: machineDot(tone),
    state: status,
    live: isLive(m),
    dim: !isLive(m),
    cpu: isLive(m) && Number.isFinite(hl.cpu?.pct) ? hl.cpu.pct : null,
    accText: '',
    accTone: '',
    search: `${m.name || m.id} ${m.id} ${os} ${status} ${reason}`,
  };
}

const DETAIL_ORDER = { running: 0, degraded: 1, queued: 2, failed: 3, stopped: 4, done: 4 };
const DETAIL_LIMIT = 20;

// The job rows of a machine's pane (running first, then queued, failed, done; at most 20). The same row shape as the list.
export function machineJobRows(state, m, now) {
  // the process rows that are not an entry's, and the entries that ran here (a gate has no machine of its own: it is in the lists)
  const items = [...visibleJobs(state, m).map((j) => ({ m, j })), ...runsOn(state, m.id).map((r) => asItem(r))];
  return items
    .sort((a, b) => (DETAIL_ORDER[a.j.state] ?? 5) - (DETAIL_ORDER[b.j.state] ?? 5) || finishedAge(m, a.j, now) - finishedAge(m, b.j, now))
    .slice(0, DETAIL_LIMIT)
    .map((item) => rowOf('machine', state, item, now));
}

const RESULT_LIMIT = 6;
const isFinished = (j) => j.state === 'done' || j.state === 'failed' || j.state === 'stopped';

// The job rows of a group's pane, across its machines. kind '' : all of them in the group's own order; 'active': the jobs that are
// not finished (running, queued, degraded, and those of a machine that is not live); 'results': the last finished ones, the failed first, each newest first.
export function groupJobRows(state, g, now, kind = '') {
  const row = (section, r) => (r.run ? runRow(section, state, runsOf(state).find((x) => x.e === r.run), now) : jobRow(section, state, state.machines.find((m) => m.id === r.machineId), r.job, now));
  if (kind === 'results') {
    const extra = sinceSec(state, now);
    return g.rows
      .filter((r) => isFinished(r.job))
      .map((r) => ({ r, age: finishedAge(r, r.job, now, extra) }))
      .sort((a, b) => (b.r.job.state === 'failed') - (a.r.job.state === 'failed') || a.age - b.age) // failures first: the Failed tile points here
      .slice(0, RESULT_LIMIT)
      .map(({ r }) => row('result', r));
  }
  return g.rows
    .filter((r) => kind !== 'active' || !isFinished(r.job))
    .slice(0, DETAIL_LIMIT)
    .map((r) => row('group', r));
}

// What counts as a job running: not a gate (a group entry: its jobs are the jobs), not one that is shown as unknown, and not a
// process row annotated as running in the worktree of an entry that is counted (it is listed, but the entry is the job).
const isCounted = (state, item) => !item.stale && !(item.run && isGroup(item.run.e)) && !isCoveredRow(state, item.j);

// The jobs running (or queued, or degraded), running first: [{ m, j }] for a process row of a machine that answers, [{ m, j, run }] for
// a journal entry (`stale`: the machine it runs on does not answer, so it is listed as unknown and counted nowhere).
const runningJobs = (state) => {
  // the sort is stable: at the same state a journal job comes before the process nobody scheduled
  const jobs = [
    ...runsOf(state).filter((r) => isLiveEntry(r.e) && !r.gone && r.j.state in RUNNING_SORT).map((r) => asItem(r, { stale: !isLive(r.m) || !r.originLive })),
    ...state.machines.flatMap((m) => (isLive(m) ? visibleJobs(state, m).filter((j) => j.state in RUNNING_SORT).map((j) => ({ m, j })) : [])),
  ];
  return jobs.sort((a, b) => RUNNING_SORT[a.j.state] - RUNNING_SORT[b.j.state]);
};

// The job rows of the Overview pane: what runs now, at most 20, in the list's row shape. unning: buildList's, to not compute it twice.
export function overviewJobRows(state, now, running = runningJobs(state).filter((item) => isCounted(state, item))) {
  return running
    .slice(0, DETAIL_LIMIT)
    .map((item) => rowOf('overview', state, item, now));
}

// The sentence of a group ("building on Desktop · failed on Mac"); '' when nothing is going on.
export const groupText = (g, now) =>
  groupSentence(g, now)
    .map((c) => (c.more ? c.verb : `${c.verb}${c.machines.length ? ` on ${c.machines.join(', ')}` : ''}`))
    .join(' · ');

// How many jobs of a group failed in the last hour (what the list and the group's Failed tile both count).
export const groupFailures = (g, now) => {
  const extra = sinceSec({ generatedAt: g.asOf }, now);
  return g.rows.filter((r) => r.job.state === 'failed' && finishedAge(r, r.job, now, extra) < FAILED_FRESH_SEC).length;
};

function groupRow(g, now) {
  const sentence = groupText(g, now);
  const unseen = g.rows.filter((r) => !r.live && !r.gone && r.job.state in RUNNING_SORT); // jobs of a machine that does not answer
  const gone = g.counts.gone; // entries whose dispatcher is gone: their machine may answer, they have a text of their own
  const failed = groupFailures(g, now) > 0;
  const running = g.counts.running + g.counts.degraded;
  return {
    key: `projects:${groupSel(g)}`,
    sel: groupSel(g),
    type: 'project',
    title: groupTitle(g),
    sub: g.idle ? `idle · ${g.machines.join(', ')}` : sentence || [unseen.length ? `not answering: ${[...new Set(unseen.map((r) => r.machineName))].join(', ')}` : '', gone ? 'dispatcher gone' : ''].filter(Boolean).join(' · ') || 'idle',
    tone: 'violet', // red is for failures
    icon: 'branch',
    iconTone: 'violet',
    state: running ? 'running' : failed ? 'failed' : 'idle',
    accText: running ? `${running} running` : failed ? 'failed' : g.counts.queued ? `${g.counts.queued} queued` : unseen.length ? `${unseen.length} not seen` : gone ? `${gone} gone` : g.counts.related ? `${g.counts.related} related` : 'idle',
    accTone: !running && failed ? 'red' : '',
    search: `${groupTitle(g)} ${g.projectId} ${g.machines.join(' ')}`,
  };
}

// "4 running · 1 failed · 2 of 3 machines healthy": the fleet in one line (the Overview row and the top of its pane).
export function fleetText({ running, failed, queued = 0, healthy, total }) {
  return [running ? `${running} running` : 'nothing running', queued ? `${queued} queued` : '', failed ? `${failed} failed` : '', `${healthy} of ${total} ${total === 1 ? 'machine' : 'machines'} healthy`].filter(Boolean).join(' · ');
}

// The two lines at the top of the Overview pane, from buildList's counts: one bright fact ("4 jobs running on 2 machines.", or "All
// quiet.") and the rest muted ("1 failed, Build Box is degraded."). `lo` is a list of pieces, the failed count is `bad` (red).
export function fleetLede({ running, runningOn, queued, failed, policy = 0, trouble, total, healthy = total }) {
  const hi = running ? `${running} ${running === 1 ? 'job' : 'jobs'} running on ${runningOn} ${runningOn === 1 ? 'machine' : 'machines'}.` : queued ? `${queued} queued, none running.` : 'All quiet.';
  const parts = [];
  if (failed) parts.push({ text: `${failed} failed`, bad: true });
  if (trouble) parts.push({ text: `${trouble.name} is ${trouble.status}` });
  if (policy) parts.push({ text: `${policy} ${policy === 1 ? 'job' : 'jobs'} ${POLICY_WARN}` });
  if (queued && running) parts.push({ text: `${queued} queued` });
  // Quiet: the second line adds a fact the first does not have (how many machines are there and listening), never "nothing is running" again.
  const quiet = !total ? 'No machines' : healthy < total ? `${healthy} of ${total} ${total === 1 ? 'machine answers' : 'machines answer'}` : `${total} ${total === 1 ? 'machine' : 'machines'} idle`;
  if (!parts.length) parts.push({ text: running ? (total ? 'Every machine is healthy' : 'No machines') : queued ? 'Waiting for a free slot' : quiet });
  return { hi, lo: parts.flatMap((p, i) => [p, { text: i < parts.length - 1 ? ', ' : '.' }]) };
}

function overviewRow(state, { running, queued, failed }) {
  const healthy = state.machines.filter((m) => m.status === 'online' && !m.paused).length;
  return { key: 'fleet:overview', sel: 'overview', type: 'overview', title: 'Overview', sub: fleetText({ running, queued, failed, healthy, total: state.machines.length }), tone: 'cyan', icon: 'grid', iconTone: 'neutral', state: 'overview', accText: '', accTone: '', search: 'overview fleet summary all machines' };
}

// "last 100 · Laptop 61 · Mac 34 · Desktop 5 (3 fallback)": where the last jobs ran. Only when a job-journal collector is set up.
export const splitText = (state) => splitSentence(statsOf(state.journal.entries), nameOfIn(state));

function jobSplitRow(state) {
  return { key: 'fleet:jobs', sel: 'jobs', type: 'jobs', title: 'Job split', sub: splitText(state), tone: 'cyan', icon: 'queue', iconTone: 'neutral', state: 'overview', accText: '', accTone: '', search: 'job split jobs history scheduler placement where jobs ran' };
}

// The failures of the last hour, newest first, as [{ m, j }]. Their age is counted from each machine's own report (finishedAge), so
// the old failure of a machine that went offline long ago is not "new", and failures of different machines sort by when they happened.
function freshFailures(state, now) {
  const extra = sinceSec(state, now);
  return [
    ...state.machines.flatMap((m) => visibleJobs(state, m).filter((j) => j.state === 'failed').map((j) => ({ m, j, age: finishedAge(m, j, now, extra) }))),
    ...runFailures(state, now, FAILED_FRESH_SEC).map((r) => asItem(r, { age: r.age })),
  ]
    .filter(({ age }) => age < FAILED_FRESH_SEC)
    .sort((a, b) => a.age - b.age);
}

const troubledMachines = (state) => state.machines.filter((m) => !m.paused && (m.status === 'offline' || m.status === 'degraded'));
// The running jobs the job policy flags (a kind that should not run on that machine), as [{ m, j }].
const policyWarnings = (state) => state.machines.flatMap((m) => m.jobs.filter((j) => policyOf(m, j) === 'warn').map((j) => ({ m, j })));
// The list for `state` at the page clock `now` (ms). `query` filters rows by fuzzy match (empty sections vanish); `filter` is
// 'running' to show only that section. -> { sections: [{ id, title, rows }], rows (flat, in order), counts }.
export function buildList(state, now, { query = '', filter = '', open = [] } = {}) {
  const extra = sinceSec(state, now);
  const freshFailed = freshFailures(state, now);
  const troubled = troubledMachines(state);
  const listed = runningJobs(state); // everything running, queued or degraded (what the Running section lists)
  const running = listed.filter((item) => isCounted(state, item)); // what the counters and the Overview's cards count: a job once
  const finished = [
    ...state.machines.flatMap((m) => visibleJobs(state, m).map((j) => ({ m, j }))),
    ...runsOf(state).filter((r) => !isLiveEntry(r.e)).map((r) => asItem(r)),
  ]
    .filter((item) => (item.run ? item.j.state !== 'queued' : item.j.state === 'done' || item.j.state === 'failed'))
    .map((item) => ({ ...item, age: finishedAge(item.m, item.j, now, extra) }))
    .sort((a, b) => a.age - b.age);

  const all = {
    fleet: state.machines.length ? [overviewRow(state, { running: running.filter(({ j }) => j.state !== 'queued').length, queued: running.filter(({ j }) => j.state === 'queued').length, failed: freshFailed.length }), ...(hasSource(state) ? [jobSplitRow(state)] : [])] : [],
    // Running and Waiting hold what the counters count, row for row; what is listed but not counted (a gate, a process row that an entry
    // stands for, a job of a machine that does not answer) is its own small section, so that no row is a job that is not in the number.
    running: running.filter(({ j }) => j.state !== 'queued').map((item) => rowOf('running', state, item, now)),
    waiting: running.filter(({ j }) => j.state === 'queued').map((item) => rowOf('waiting', state, item, now)),
    uncounted: listed.filter((item) => !isCounted(state, item)).map((item) => rowOf('uncounted', state, item, now)),
    // a live entry whose dispatcher is gone: in none of the lists above and in no counter; the longest silent first
    gone: runsOf(state)
      .filter((r) => r.gone)
      .sort((a, b) => (a.e.updated ?? 0) - (b.e.updated ?? 0) || (a.e.key < b.e.key ? -1 : 1))
      .map((r) => runRow('gone', state, r, now)),
    machines: state.machines.map((m) => machineRow('machines', state, m)),
    projects: groupJobs(state).map((g) => groupRow(g, now)),
    recent: finished.slice(0, RECENT_LIMIT).map((item) => rowOf('recent', state, item, now)),
  };
  const q = query.trim();
  const sections = [];
  for (const s of SECTIONS) {
    if (filter && !(FILTER_SECTION[filter] ?? []).includes(s.id)) continue;
    const rows = q ? all[s.id].filter((r) => fuzzy(q, r.search)) : all[s.id];
    // a collapsed section keeps its rows (the header counts them) but they are not part of the flat list the keys step through; opening it
    // (`open`: the page adds a section there when a link selects one of its rows) or a search shows them. Nothing else: Hide must work.
    if (rows.length) sections.push({ ...s, rows, collapsed: Boolean(s.collapsible && !q && !open.includes(s.id)) });
  }

  const trouble = troubled[0];
  const counts = {
    running: running.filter(({ j }) => j.state !== 'queued').length,
    runningOn: new Set(running.filter(({ j }) => j.state !== 'queued').map(({ m }) => m.id)).size,
    queued: running.filter(({ j }) => j.state === 'queued').length,
    failed: freshFailed.length,
    policy: policyWarnings(state).length,
    failedAgoSec: freshFailed[0] ? freshFailed[0].age : null,
    healthy: state.machines.filter((m) => m.status === 'online' && !m.paused).length,
    total: state.machines.length,
    trouble: trouble ? { name: trouble.name || trouble.id, status: trouble.status, reason: trouble.error || '', sel: machineSel(trouble.id) } : null,
    targets: {
      running: running.find(({ j }) => j.state !== 'queued') ? itemSel(running.find(({ j }) => j.state !== 'queued')) : '',
      queued: running.find(({ j }) => j.state === 'queued') ? itemSel(running.find(({ j }) => j.state === 'queued')) : '',
      failed: freshFailed[0] ? itemSel(freshFailed[0]) : '',
      fleet: trouble ? machineSel(trouble.id) : state.machines[0] ? machineSel(state.machines[0].id) : '',
    },
  };
  return { sections, rows: sections.filter((s) => !s.collapsed).flatMap((s) => s.rows), counts, running };
}

// What the selection `sel` points at in `state`: { type: 'job', machine, job } | { type: 'machine', machine } |
// { type: 'group', group } | { type: 'notice', name } | { type: 'overview' } | null (nothing there, or no such thing any more).
export function resolveSelection(state, sel) {
  if (sel.startsWith('job:')) {
    const key = sel.slice(4);
    const at = key.indexOf('/');
    const machine = state.machines.find((m) => m.id === key.slice(0, at));
    const job = machine && machine.jobs.find((j) => j.id === key.slice(at + 1));
    return job ? { type: 'job', machine, job } : null;
  }
  if (sel.startsWith('run:')) {
    const run = runsOf(state).find((r) => r.e.key === sel.slice(4));
    return run ? { type: 'run', entry: run.e, machine: run.m, job: run.j, link: run.link, fixedBy: run.fixedBy } : null;
  }
  if (sel === 'jobs') return state.machines.length ? { type: 'jobs' } : null; // with no collector the pane says how to add one
  if (sel === 'overview') return state.machines.length ? { type: 'overview' } : null;
  if (sel.startsWith('machine:')) {
    const machine = state.machines.find((m) => m.id === sel.slice(8));
    return machine ? { type: 'machine', machine } : null;
  }
  if (sel.startsWith('notice:')) {
    const name = sel.slice(7);
    const here = name === 'config-error' ? state.config.error : name === 'config-warnings' ? state.config.warnings.length > 0 : false;
    return here ? { type: 'notice', name } : null;
  }
  if (/^(?:project|label):|^unassigned$/.test(sel)) {
    const group = groupJobs(state).find((g) => groupSel(g) === sel);
    return group ? { type: 'group', group } : null;
  }
  return null;
}

// The row after (dir 1) or before (dir -1) the row with `key` in a flat list, clamped; the first row when `key` is not there.
export function stepRow(rows, key, dir) {
  if (!rows.length) return null;
  const at = rows.findIndex((r) => r.key === key);
  if (at < 0) return rows[dir > 0 ? 0 : rows.length - 1];
  return rows[Math.max(0, Math.min(rows.length - 1, at + dir))];
}

