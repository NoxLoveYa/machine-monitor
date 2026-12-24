// The `view` message: everything the app draws, from one state of the monitor (docs/app-protocol.md).

import { awayState, bytes, coarse, degrees, OS_NAME, queueLine, watts } from '../model/format.js';
import { buildList, groupText, machineWaiting } from '../model/list-model.js';
import { FAILED_FRESH_SEC, finishedAge, gpusOf, groupJobs, isLive, runFailures, sinceSec, visibleJobs } from '../model/model.js';
import { bellOf } from '../model/notify-model.js';
import { fleetLede } from '../model/overview-model.js';
import { figuresOf } from './figures.mjs';
import { describeJob, listedItems } from './jobs.mjs';
import { targetOf } from './alerts.mjs';
import { configProblem } from './problem.mjs';
import { cap, factsOf, plural, secs } from './words.mjs';

const GB = 1024 ** 3;
const gb = (n) => (Number.isFinite(n) ? Math.round((n / GB) * 10) / 10 : null);
const whole = (n) => (Number.isFinite(n) ? Math.round(n) : null);
const ALERT_TONE = { critical: 'failed', error: 'failed', warning: 'warn', info: 'quiet' };
export const alertTone = (sev) => ALERT_TONE[sev] ?? 'quiet';

function machineState(m, running) {
  const away = awayState(m);
  if (away) return away;
  if (m.paused) return 'disabled';
  if (!isLive(m)) return 'offline';
  return running ? 'busy' : 'idle';
}

function machineWords(m, state, running, lane) {
  const queue = m.queue ? cap(queueLine(m.queue)) : '';
  if (state === 'disabled' && m.paused) return 'Paused in the config';
  if (state === 'disabled' || state === 'maintenance') return queue;
  if (m.status === 'connecting') return 'Connecting';
  if (state === 'offline') return m.error ? `Not answering: ${m.error}` : 'Not answering';
  const noData = Object.keys(m.collectorErrors || {});
  const trouble = m.error || (noData.length ? `no data: ${noData.join(', ')}` : '');
  const doing = running ? `Running ${plural(running, 'job')}` : lane?.idleMs > 0 ? `Idle while ${plural(lane.idleWaiting, 'job')} ${lane.idleWaiting === 1 ? 'waits' : 'wait'}` : 'Idle';
  return [doing, m.status === 'degraded' ? `degraded: ${trouble}` : noData.length ? trouble : '', queue].filter(Boolean).join(', ');
}

function machineFacts(m, gpus) {
  const h = m.health || {};
  const power = h.power || {};
  const rows = [
    ['System', OS_NAME[m.os] || m.os || ''],
    ['Cores', h.cpu?.cores ?? ''],
    ...gpus.map((g, i) => [gpus.length > 1 ? `GPU ${i + 1}` : 'GPU', [g.name, g.memTotal ? bytes(g.memTotal) : '', degrees(g.temp), watts(g.powerW, g.powerLimitW)].filter(Boolean).join(', ')]),
    ...(h.disks || []).map((d) => [`Disk ${d.name}`, `${bytes(d.free)} free of ${bytes(d.total)}`]),
    ['Power', [power.source === 'ac' ? 'AC power' : power.source === 'battery' ? 'Battery' : '', power.mode, power.sleepDisabled ? 'sleep disabled' : ''].filter(Boolean).join(', ')],
    ...(m.notes || []).map((n) => [n.label || 'Note', [n.value, n.detail, ...(n.items || []).map((i) => `${i.label} ${i.value || ''}`.trim())].filter(Boolean).join(', ')]),
    ...(m.queues || []).map((q) => [q.title || 'Queue', (q.items || []).map((i) => [i.n != null ? `number ${i.n}` : '', i.label, i.state].filter(Boolean).join(' ')).join(', ') || 'No runs']),
  ];
  return factsOf(rows);
}

// history: the poller's history().
function machinesOf(state, now, { history, jobs, lanes }) {
  const controllers = new Set((state.journal?.sources ?? []).map((s) => s.machine));
  return state.machines.map((m) => {
    const h = m.health || {};
    const live = isLive(m);
    const gpus = gpusOf(h);
    const mine = jobs.filter((j) => j.machine === m.id && j.state === 'running');
    const lane = lanes.find((l) => l.id === m.id);
    const status = machineState(m, mine.length);
    const starts = mine.map((j) => j.started).filter(Number.isFinite);
    const since = status === 'offline' ? secs(m.updatedAt) : status === 'busy' && starts.length ? Math.min(...starts) : status === 'idle' && lane?.idleMs > 0 ? secs(now - lane.idleMs) : null;
    const samples = history.machines?.[m.id] ?? [];
    const column = (i) => samples.map((s) => whole(s[i]));
    const source = h.power?.source;
    const battery = whole(h.power?.percent);
    return {
      id: m.id,
      name: m.name || m.id,
      os: m.os,
      form: source === 'battery' || battery !== null ? 'laptop' : 'desktop', // a machine that reports a battery
      controller: controllers.has(m.id),
      state: status,
      words: machineWords(m, status, mine.length, lane),
      since,
      cpu: live ? whole(h.cpu?.pct) : null,
      memory: live && h.mem?.total ? whole((h.mem.used / h.mem.total) * 100) : null,
      gpu: live && gpus.some((g) => g.util !== null) ? whole(Math.max(...gpus.map((g) => g.util ?? 0))) : null,
      cores: h.cpu?.cores ?? null,
      memoryGb: gb(h.mem?.total),
      memoryUsedGb: live ? gb(h.mem?.used) : null,
      diskFreeGb: gb(h.disks?.[0]?.free), // the first disk is the system's; every disk is in `facts`
      diskGb: gb(h.disks?.[0]?.total),
      power: source === 'ac' || source === 'battery' ? source : null,
      battery,
      history: { cpu: column(1), memory: column(2), gpu: column(3) },
      jobs: mine.map((j) => j.id),
      waiting: machineWaiting(state, m),
      facts: machineFacts(m, gpus),
    };
  });
}

// One project per id: the configured ones in config order, then those that only a job names, by name.
function projectsOf(state, now, jobs, items) {
  const known = new Map(state.projects.map((p) => [p.id, { id: p.id, name: p.name, known: true }]));
  const other = new Map();
  const rows = new Map(); // project id -> the rows of its branches (model.js groupJobs)
  for (const g of groupJobs(state)) {
    const id = g.type === 'project' ? g.projectId : g.type === 'label' ? `name:${g.name}` : null;
    if (id === null) continue;
    if (!rows.has(id)) rows.set(id, []);
    rows.get(id).push(...g.rows);
    if (!known.has(id)) other.set(id, { id, name: g.name, known: false });
  }
  jobs.forEach((job, i) => {
    const { j } = items[i];
    if (job.project && !known.has(job.project) && !other.has(job.project)) other.set(job.project, { id: job.project, name: j.projectId || j.project, known: false });
  });
  const extra = sinceSec(state, now);
  return [...known.values(), ...[...other.values()].sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id))].map((p) => {
    const mine = jobs.map((job, i) => ({ job, i })).filter(({ job }) => job.project === p.id);
    const count = (state) => mine.filter(({ job }) => job.state === state).length;
    return {
      ...p,
      sentence: cap(groupText({ rows: rows.get(p.id) ?? [], asOf: state.generatedAt }, now)) || 'Idle',
      running: count('running'),
      waiting: count('waiting'),
      failed: mine.filter(({ job, i }) => job.state === 'failed' && !job.fixed && finishedAge(items[i].m, items[i].j, now, extra) < FAILED_FRESH_SEC).length,
      jobs: mine.map(({ job }) => job.id),
    };
  });
}

// Failures of the last hour that no later run has passed.
function freshFailures(state, now) {
  const extra = sinceSec(state, now);
  const rows = state.machines.flatMap((m) => visibleJobs(state, m).filter((j) => j.state === 'failed' && finishedAge(m, j, now, extra) < FAILED_FRESH_SEC));
  return rows.length + runFailures(state, now, FAILED_FRESH_SEC).length;
}

// The part of a view a hidden window still needs for its tray icon: the sentence and the counts.
export function buildStatus(state, now, { alerts = [], isRead = () => false, list = buildList(state, now) } = {}) {
  const { running, waiting, lanes } = list.counts;
  return {
    type: 'status',
    at: secs(now),
    sentence: fleetLede({ running, waiting, lanes }).hi,
    counts: { running, waiting, failed: freshFailures(state, now), unread: bellOf(alerts, isRead).count },
  };
}

// state: normalizeState of the monitor's state. alerts: the open alerts (notify-model.js); isRead(alert). file: the config file.
export function buildView(state, now, { history = { machines: {} }, alerts = [], isRead = () => false, mutes = [], file = '' } = {}) {
  const list = buildList(state, now);
  const items = listedItems(state, now, list);
  const jobs = items.map((item) => describeJob(state, item, now));
  const { running, waiting, lanes } = list.counts;
  const { at, sentence, counts } = buildStatus(state, now, { alerts, isRead, list });
  const lede = fleetLede({ running, waiting, lanes });
  return {
    type: 'view',
    at,
    sentence,
    notes: lede.lo ? lede.lo.replace(/\.$/, '').split('; ').map((n) => `${cap(n)}.`) : [],
    counts,
    machines: machinesOf(state, now, { history, jobs, lanes }),
    projects: projectsOf(state, now, jobs, items),
    jobs,
    alerts: alerts.map((a) => ({ id: a.id, tone: alertTone(a.sev), title: a.title, text: a.sub || (a.kind === 'machine-down' ? coarse((now - a.firstAt) / 1000) : ''), at: secs(a.lastAt), unread: !isRead(a), target: targetOf(a) })),
    figures: figuresOf(state, now),
    mutes,
    ...(state.config.error ? { problem: configProblem(file, state.config.error.messages, true) } : {}),
  };
}
