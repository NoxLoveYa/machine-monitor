// The left list of the page, as data: sections and rows built from the normalized state. Pure: the time is an argument, no DOM.
//   Fleet            one row, Overview (the fleet summary; the default selection)
//   Needs attention  failed jobs of the last hour, machines that are offline or degraded, config error and warnings, then one row
//                    for all the jobs the job policy flags
//   Running          running, degraded and queued jobs of machines that answer
//   Machines         every machine
//   Projects         the job groups of groupJobs (projects by worktree, label groups, Unassigned)
//   Recently finished  done jobs, and failed ones older than an hour
// A row is `{ key, sel, type, title, sub, tone, icon, … }`; `sel` is what the address stores (#sel=…), `key` is unique in the list
// (a machine with a problem is in two sections and has two rows with one `sel`).

import { agoShort, jobDot, jobTone, kindTone, machineDot, OS_NAME, STATUS } from './format.js';
import { kindIcon, machineIcon } from './icons.js';
import { FAILED_FRESH_SEC, finishedAge, groupJobs, groupOfJob, groupSentence, isLive, jobSince, jobState, lastSeen, policyOf, POLICY_WARN, policyWords, progressOf, sinceSec } from './model.js';
import { fuzzy } from './palette.js';
import { jobKey } from './url.js';

// `bare`: the section has no visible header (a section of one row is noise: Overview is the first row; the header only names the
// group for a screen reader).
export const SECTIONS = [
  { id: 'fleet', title: 'Fleet', bare: true },
  { id: 'attention', title: 'Needs attention' },
  { id: 'running', title: 'Running' },
  { id: 'machines', title: 'Machines' },
  { id: 'projects', title: 'Projects' },
  { id: 'recent', title: 'Recently finished' },
];
// `#view=` and the palette's views name a section of the list.
export const VIEW_SECTION = { overview: 'fleet', projects: 'projects', machines: 'machines', activity: 'recent' };
export const FILTER_SECTION = { running: 'running', attention: 'attention' };

const RECENT_LIMIT = 6;
const ATTENTION_LIMIT = 10; // more than this many rows under Needs attention: the rest are one "+N more" row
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
  const row = {
    key: `${section}:${jobSel(m.id, j.id)}`,
    sel: jobSel(m.id, j.id),
    type: 'job',
    title: j.label || j.id,
    sub: [where, m.name || m.id, policy ? policyWords(j) : ''].filter(Boolean).join(' · '),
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
    search: `${j.label || ''} ${j.kind || ''} ${j.state} ${m.name || m.id} ${where}${policy ? ` ${policyWords(j)}` : ''}`,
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

function machineRow(section, state, m, trouble) {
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
    title: trouble ? `${m.name || m.id} is ${status}` : m.name || m.id,
    sub: trouble ? reason || os : [os, m.transport === 'ssh' ? 'remote' : 'this machine'].filter(Boolean).join(' · '),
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
  return [...m.jobs]
    .sort((a, b) => (DETAIL_ORDER[a.state] ?? 5) - (DETAIL_ORDER[b.state] ?? 5) || finishedAge(m, a, now) - finishedAge(m, b, now))
    .slice(0, DETAIL_LIMIT)
    .map((j) => jobRow('machine', state, m, j, now));
}

const RESULT_LIMIT = 6;
const isFinished = (j) => j.state === 'done' || j.state === 'failed' || j.state === 'stopped';

// The job rows of a group's pane, across its machines. kind '' : all of them in the group's own order; 'active': the jobs that are
// not finished (running, queued, degraded, and those of a machine that is not live); 'results': the last finished ones, the failed first, each newest first.
export function groupJobRows(state, g, now, kind = '') {
  const of = (r) => state.machines.find((m) => m.id === r.machineId);
  if (kind === 'results') {
    const extra = sinceSec(state, now);
    return g.rows
      .filter((r) => isFinished(r.job))
      .map((r) => ({ r, age: finishedAge(r, r.job, now, extra) }))
      .sort((a, b) => (b.r.job.state === 'failed') - (a.r.job.state === 'failed') || a.age - b.age) // failures first: the Failed tile points here
      .slice(0, RESULT_LIMIT)
      .map(({ r }) => jobRow('result', state, of(r), r.job, now));
  }
  return g.rows
    .filter((r) => kind !== 'active' || !isFinished(r.job))
    .slice(0, DETAIL_LIMIT)
    .map((r) => jobRow('group', state, of(r), r.job, now));
}

// The jobs running (or queued, or degraded) on machines that answer, running first. [{ m, j }].
const runningJobs = (state) => {
  const jobs = state.machines.flatMap((m) => (isLive(m) ? m.jobs.filter((j) => j.state in RUNNING_SORT).map((j) => ({ m, j })) : []));
  return jobs.sort((a, b) => RUNNING_SORT[a.j.state] - RUNNING_SORT[b.j.state]);
};

// The job rows of the Overview pane: what runs now, at most 20, in the list's row shape. unning: buildList's, to not compute it twice.
export function overviewJobRows(state, now, running = runningJobs(state)) {
  return running
    .slice(0, DETAIL_LIMIT)
    .map(({ m, j }) => jobRow('overview', state, m, j, now));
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
  const unseen = g.rows.filter((r) => !r.live && r.job.state in RUNNING_SORT); // jobs of a machine that does not answer
  const failed = groupFailures(g, now) > 0;
  const running = g.counts.running + g.counts.degraded;
  return {
    key: `projects:${groupSel(g)}`,
    sel: groupSel(g),
    type: 'project',
    title: groupTitle(g),
    sub: g.idle ? `idle · ${g.machines.join(', ')}` : sentence || (unseen.length ? `not answering: ${[...new Set(unseen.map((r) => r.machineName))].join(', ')}` : 'idle'),
    tone: 'violet', // red is for failures
    icon: 'branch',
    iconTone: 'violet',
    state: running ? 'running' : failed ? 'failed' : 'idle',
    accText: running ? `${running} running` : failed ? 'failed' : g.counts.queued ? `${g.counts.queued} queued` : unseen.length ? `${unseen.length} not seen` : 'idle',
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

function noticeRows(state) {
  const rows = [];
  const { error, warnings } = state.config;
  if (error) rows.push({ key: 'attention:notice:config-error', sel: 'notice:config-error', type: 'notice', title: 'Config not applied', sub: error.messages[0] || 'the monitor keeps the last valid config', tone: 'red', icon: 'warn', state: 'failed', accText: '', accTone: '', search: `config error ${error.messages.join(' ')}` });
  if (warnings.length) rows.push({ key: 'attention:notice:config-warnings', sel: 'notice:config-warnings', type: 'notice', title: `${warnings.length} config ${warnings.length === 1 ? 'warning' : 'warnings'}`, sub: warnings[0], tone: 'orange', icon: 'warn', state: 'degraded', accText: '', accTone: '', search: `config warning ${warnings.join(' ')}` });
  return rows;
}

const ATTENTION_MORE = 'notice:attention'; // the "+N more" row of Needs attention
const POLICY_SEL = 'notice:policy'; // the one row of all the job policy's warnings

// The failures of the last hour, newest first, as [{ m, j }]. Their age is counted from each machine's own report (finishedAge), so
// the old failure of a machine that went offline long ago is not "new", and failures of different machines sort by when they happened.
function freshFailures(state, now) {
  const extra = sinceSec(state, now);
  return state.machines
    .flatMap((m) => m.jobs.filter((j) => j.state === 'failed').map((j) => ({ m, j, age: finishedAge(m, j, now, extra) })))
    .filter(({ age }) => age < FAILED_FRESH_SEC)
    .sort((a, b) => a.age - b.age);
}

const troubledMachines = (state) => state.machines.filter((m) => !m.paused && (m.status === 'offline' || m.status === 'degraded'));
// The running jobs the job policy flags (a kind that should not run on that machine), as [{ m, j }].
const policyWarnings = (state) => state.machines.flatMap((m) => m.jobs.filter((j) => policyOf(m, j) === 'warn').map((j) => ({ m, j })));
// The warned jobs as rows: what the policy row (sel `notice:policy`) opens.
export const policyJobRows = (state, now) => policyWarnings(state).map(({ m, j }) => jobRow('attention', state, m, j, now));
// All the warnings are ONE row, so a busy build machine cannot push the offline machines and the config error out of the list.
function policyRow(state) {
  const n = policyWarnings(state).length;
  if (!n) return [];
  return [{ key: 'attention:notice:policy', sel: POLICY_SEL, type: 'notice', title: `${n} ${n === 1 ? 'job' : 'jobs'} ${POLICY_WARN}`, sub: 'Select to see them', tone: 'orange', icon: 'warn', state: 'degraded', accText: '', accTone: '', search: `job policy ${POLICY_WARN}` }];
}
const attentionAll = (state, now, failures) => [...failures.map(({ m, j }) => jobRow('attention', state, m, j, now)), ...troubledMachines(state).map((m) => machineRow('attention', state, m, true)), ...noticeRows(state), ...policyRow(state)];

// Everything under Needs attention, uncapped (what the "+N more" row opens).
export const attentionRows = (state, now) => attentionAll(state, now, freshFailures(state, now));

// At most ATTENTION_LIMIT rows, then one row that opens the whole list.
function capAttention(rows) {
  if (rows.length <= ATTENTION_LIMIT) return rows;
  return [...rows.slice(0, ATTENTION_LIMIT), { key: 'attention:notice:more', sel: ATTENTION_MORE, type: 'notice', title: `+${rows.length - ATTENTION_LIMIT} more`, sub: 'Select to see all of them', tone: 'orange', icon: 'warn', state: 'degraded', accText: '', accTone: '', search: '' }];
}

// The list for `state` at the page clock `now` (ms). `query` filters rows by fuzzy match (empty sections vanish); `filter` is
// 'running' or 'attention' to show only that section. -> { sections: [{ id, title, rows }], rows (flat, in order), counts }.
export function buildList(state, now, { query = '', filter = '' } = {}) {
  const jobs = state.machines.flatMap((m) => m.jobs.map((j) => ({ m, j })));
  const extra = sinceSec(state, now);
  const freshFailed = freshFailures(state, now);
  const troubled = troubledMachines(state);
  const running = runningJobs(state);
  const failedIds = new Set(freshFailed.map(({ m, j }) => jobKey(m.id, j.id)));
  const finished = jobs
    .filter(({ m, j }) => (j.state === 'done' || j.state === 'failed') && !failedIds.has(jobKey(m.id, j.id)))
    .map(({ m, j }) => ({ m, j, age: finishedAge(m, j, now, extra) }))
    .sort((a, b) => a.age - b.age);

  const all = {
    fleet: state.machines.length ? [overviewRow(state, { running: running.filter(({ j }) => j.state !== 'queued').length, queued: running.filter(({ j }) => j.state === 'queued').length, failed: freshFailed.length })] : [],
    attention: attentionAll(state, now, freshFailed),
    running: running.map(({ m, j }) => jobRow('running', state, m, j, now)),
    machines: state.machines.map((m) => machineRow('machines', state, m, false)),
    projects: groupJobs(state).map((g) => groupRow(g, now)),
    recent: finished.slice(0, RECENT_LIMIT).map(({ m, j }) => jobRow('recent', state, m, j, now)),
  };
  const q = query.trim();
  const sections = [];
  for (const s of SECTIONS) {
    if (filter && FILTER_SECTION[filter] !== s.id) continue;
    const found = q ? all[s.id].filter((r) => fuzzy(q, r.search)) : all[s.id];
    const rows = s.id === 'attention' ? capAttention(found) : found;
    if (rows.length) sections.push({ ...s, rows });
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
      running: running.find(({ j }) => j.state !== 'queued') ? jobSel(...ids(running.find(({ j }) => j.state !== 'queued'))) : '',
      queued: running.find(({ j }) => j.state === 'queued') ? jobSel(...ids(running.find(({ j }) => j.state === 'queued'))) : '',
      failed: freshFailed[0] ? jobSel(...ids(freshFailed[0])) : '',
      fleet: trouble ? machineSel(trouble.id) : state.machines[0] ? machineSel(state.machines[0].id) : '',
    },
  };
  return { sections, rows: sections.flatMap((s) => s.rows), counts, running };
}

const ids = ({ m, j }) => [m.id, j.id];

// What the selection `sel` points at in `state`: { type: 'job', machine, job } | { type: 'machine', machine } |
// { type: 'group', group } | { type: 'notice', name } | { type: 'overview' } | null (nothing there, or no such thing any more).
// `now`: the page clock (ms), for what depends on it (the "+N more" row of Needs attention exists only past ATTENTION_LIMIT rows).
export function resolveSelection(state, sel, now = state.generatedAt) {
  if (sel.startsWith('job:')) {
    const key = sel.slice(4);
    const at = key.indexOf('/');
    const machine = state.machines.find((m) => m.id === key.slice(0, at));
    const job = machine && machine.jobs.find((j) => j.id === key.slice(at + 1));
    return job ? { type: 'job', machine, job } : null;
  }
  if (sel === 'overview') return state.machines.length ? { type: 'overview' } : null;
  if (sel.startsWith('machine:')) {
    const machine = state.machines.find((m) => m.id === sel.slice(8));
    return machine ? { type: 'machine', machine } : null;
  }
  if (sel.startsWith('notice:')) {
    const name = sel.slice(7);
    const here = name === 'config-error' ? state.config.error : name === 'config-warnings' ? state.config.warnings.length > 0 : name === 'attention' ? attentionRows(state, now).length > ATTENTION_LIMIT : name === 'policy' ? policyWarnings(state).length > 0 : false;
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

