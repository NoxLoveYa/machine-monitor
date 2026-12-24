// Alerts (docs/ux-redesign/alerts.md): what needs a look, as grouped notifications with a severity. Pure: no DOM, no storage, no clock (the
// time is an argument). `deriveAll(state, now)` works out the open alerts from the state; `trackAlerts` gives them their episodes (ids that
// survive a flap) and says what ended and what is new. The read state is notify-store.js's. This takes over what the list's "Needs
// attention" did: failures, machines that do not answer, config notices, dispatchers that are gone, long waits, idle capacity, policy.

import { awayState, clockShort, coarse } from './format.js';
import { commandKey, desktopWaitMs, hasFailed, isFailPassed, isGroup, isInfra, isLiveEntry, longWait, machineOf, namer, parentKey, reasonKind, WAIT_ALERT_MS, waitSince } from './journal-model.js';
import { jobTitle } from './label.js';
import { groupJobs, groupSel, jobGroupSel, policyOf, POLICY_WARN, runsOf, visibleJobs } from './model.js';
import { countedEntries, dailyOf, dayOf, desktopUse, failedStepOf, gateRepeats, idleOf, idleSignals, idleWords, IDLE_ALERT_MS, isGate } from './steer-model.js';

export const SEVERITIES = ['critical', 'error', 'warning', 'info'];
export const sevRank = (sev) => SEVERITIES.indexOf(sev);
export const MACHINE_DOWN_MS = 30_000; // a machine is "down" after 2 polls or this long without an answer, whichever is later
export const GONE_GRACE_MS = 2 * 60_000; // a dispatcher is "gone" after its entries have been silent this long, and the flag has been seen this long
export const GONE_POLL_MS = 3000; // ... or, when the entries have been silent for longer, after the flag was seen for one poll
export const FAILURE_EXPIRES_MS = 8 * 3_600_000; // an unread, unfixed failure hides after 8 hours (owner, 2026-12-13)
export const NOTE_EXPIRES_MS = 24 * 3_600_000; // a fail-first run that passed, a short-estimate desktop use, an infra retry: 24 hours
export const REOPEN_MS = 5 * 60_000; // a key that comes back within this reopens its old episode
export const HOLD_MAX_MS = 3_600_000; // an alert with no `expiresAt` that is held for a source that cannot be read: at most this long, then it ends as resolved
// `lastAt` of a failure is worked out from a machine's report time and the "finished N s ago" it gave, so it jitters by a second or two
// from one poll to the next: a later `lastAt` is a new occurrence only when it is later by more than this.
export const LAST_SLACK_MS = 5000;
const EMPTY_GROUP = 'Fleet';

const namers = new WeakMap();
const nameOfIn = (state) => {
  if (!namers.has(state)) namers.set(state, namer(state.machines));
  return namers.get(state);
};
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const endedOf = (e) => (Number.isFinite(e.times?.ended) ? e.times.ended : Number.isFinite(e.updated) ? e.updated : 0);
const branchOf = (e) => `${e.project ?? ''}/${e.worktree ?? ''}`;
const runSel = (e) => `run:${e.key}`;
const times = (list) => [...new Set(list)].slice(0, 3).map(clockShort).join(', ');
// The machines whose journal sources an alert's entries come from: the alert is held only while one of them cannot be read.
const originsOf = (entries) => [...new Set(entries.map((e) => e.originMachine).filter(Boolean))].sort();

// The id of an episode: "<key>#<firstAt>". A key longer than 100 characters (a long command) is cut and hashed, so that the id fits
// in an address (`#sel=alert:<id>`).
function hash(text) {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619);
  return (h >>> 0).toString(36);
}
export const idOf = (key, firstAt) => `${key.length > 100 ? `${key.slice(0, 60)}~${hash(key)}` : key}#${firstAt}`;

const isHung = (e) => e.outcome === 'limit' || e.attempts.some((a) => a.outcome === 'limit' || /\bhung\b/i.test(a.reason || ''));

// Builds an alert. `firstAt` and `lastAt` are the times of its first and latest occurrence (a condition that goes on is not a new
// occurrence: `lastAt` moves only when something new happens, or a read alert would be unread again every second).
function make(base) {
  return { sub: '', group: EMPTY_GROUP, groupTitle: EMPTY_GROUP, target: '', items: [], count: 1, expiresAfter: 0, origins: [], ...base, id: idOf(base.key, base.firstAt), expiresAt: base.expiresAfter ? base.lastAt + base.expiresAfter : null };
}

// critical first, then the newest, then by key: the order of every list of alerts
const byUrgency = (a, b) => sevRank(a.sev) - sevRank(b.sev) || b.lastAt - a.lastAt || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);

const groupOf = (e) => ({ group: branchOf(e) === '/' ? EMPTY_GROUP : branchOf(e), groupTitle: e.worktree || e.project || EMPTY_GROUP });

// A machine is "down" (the machine-down alert, the Overview's "not answering") when it is offline, not paused, and has not answered for
// MACHINE_DOWN_MS or two of its polls. One missed poll, or a machine still connecting, is not down. One the scheduler disabled or put in
// maintenance is quiet on purpose.
export function machineDown(m, now) {
  if (m.paused || awayState(m) || m.status !== 'offline') return false;
  const downFor = Number.isFinite(m.updatedAt) ? now - m.updatedAt : Infinity;
  return downFor >= Math.max(MACHINE_DOWN_MS, 2 * (Number.isFinite(m.intervalMs) ? m.intervalMs : 0));
}

// -> { open: [alert], expired: [alert], fixed: Map(key -> { sel, at }), watch, down }. `seen`: { [key]: { firstAt } } of the alerts open
// now in the page's memory, for the conditions the data does not date (a config warning, a policy flag). `watch`: { [key]: ms } what the
// last look at the data noticed and the data does not date either: when a flag was first seen (a journal that cannot be read, a dispatcher
// that is gone: both wait before they are an alert) and when a process row's failure was first dated. The returned `watch` is the next
// one: only what is still true. `down`: the Set of machines whose journal source did not answer, so what their journals say is missing,
// not over. `fixed`: key -> the latest passing run { sel, at } of every failure key, also of a failure that left the newest 100.
export function deriveAll(state, now, seen = {}, watch = {}) {
  const nameOf = nameOfIn(state);
  const machineName = (id) => (id ? nameOf(id) : '');
  const undated = (key) => seen[key]?.firstAt ?? now;
  const nextWatch = {};
  const firstSeen = (key, at = now) => {
    nextWatch[key] = watch[key] ?? at;
    return nextWatch[key];
  };
  const alerts = [];
  const add = (base) => alerts.push(make(base));
  const runs = runsOf(state);
  const counted = new Set(countedEntries(state));

  // --- machines, config, journal sources
  for (const m of state.machines) {
    if (!machineDown(m, now)) continue;
    const at = Number.isFinite(m.updatedAt) ? m.updatedAt : undated(`machine:${m.id}`);
    add({ key: `machine:${m.id}`, sev: 'critical', kind: 'machine-down', title: `${m.name || m.id} is not answering`, sub: m.error || (Number.isFinite(m.updatedAt) ? `last seen ${clockShort(m.updatedAt)}` : 'never answered'), target: `machine:${m.id}`, items: [`machine:${m.id}`], firstAt: at, lastAt: at });
  }
  // a machine config the scheduler refused: its reason, while the machine itself may well be online
  for (const m of state.machines) {
    if (m.queue?.state !== 'invalid') continue;
    const at = undated(`queue:${m.id}`);
    add({ key: `queue:${m.id}`, sev: 'warning', kind: 'machine-invalid', title: `${m.name || m.id}: machine config invalid`, sub: m.queue.reason || 'the scheduler refused it', target: `machine:${m.id}`, items: [`machine:${m.id}`], firstAt: at, lastAt: at });
  }
  const error = state.config?.error;
  if (error) add({ key: 'config:error', sev: 'critical', kind: 'config-error', title: 'Config not applied', sub: error.messages[0] || 'the monitor keeps the last valid config', target: 'notice:config-error', items: ['notice:config-error'], firstAt: error.at || undated('config:error'), lastAt: error.at || undated('config:error') });
  const down = new Set();
  for (const s of state.journal?.sources ?? []) {
    if (s.ok !== false) continue;
    down.add(s.machine);
    // one poll that fails is a hiccup: it is an alert after as long as a machine that does not answer
    const at = firstSeen(`journal:${s.machine}`);
    if (now - at < MACHINE_DOWN_MS) continue;
    add({ key: `journal:${s.machine}`, sev: 'critical', kind: 'journal-unreadable', title: 'Job journal cannot be read', sub: `${machineName(s.machine) || s.machine}: ${s.error || 'no data'}`, target: `machine:${s.machine}`, items: [`machine:${s.machine}`], firstAt: at, lastAt: at });
  }

  // --- failures. A failed run is `j.state === 'failed'`: not expected, not fixed since. A gate's failing jobs are items of the gate's alert.
  const failed = (r) => !isLiveEntry(r.e) && r.j.state === 'failed';
  const failedGates = runs.filter((r) => failed(r) && isGroup(r.e));
  const gateKeys = new Set(failedGates.map((r) => r.e.key));
  const kidsOf = (g) => runs.filter((r) => failed(r) && !isGroup(r.e) && r.e.parent && parentKey(r.e) === g.e.key);
  const underGate = new Set(runs.filter((r) => failed(r) && !isGroup(r.e) && r.e.parent && gateKeys.has(parentKey(r.e))).map((r) => r.e));
  const keyOf = (e) => `${isGroup(e) ? 'gate' : 'fail'}:${e.project ?? ''}/${e.worktree ?? ''}/${commandKey(e)}`;
  const byKey = new Map();
  for (const r of runs) {
    if (!failed(r) || underGate.has(r.e)) continue;
    const k = keyOf(r.e);
    if (!byKey.has(k)) byKey.set(k, []);
    byKey.get(k).push(r);
  }
  // process rows that failed and no journal entry stands for
  for (const m of state.machines) {
    for (const j of visibleJobs(state, m)) {
      if (j.state !== 'failed') continue;
      // dated once, when the page first sees the row: a collector that runs less often than the poll moves "finished N s ago" in steps
      const at = firstSeen(`row:${m.id}/${j.id}`, (Number.isFinite(m.updatedAt) ? m.updatedAt : state.generatedAt) - (Number.isFinite(j.finishedAgoSec) ? j.finishedAgoSec : 0) * 1000);
      const k = `fail:${j.projectId ?? ''}/${j.worktree ?? ''}/${j.label || j.id}`;
      if (!byKey.has(k)) byKey.set(k, []);
      byKey.get(k).push({ process: true, m, j, at });
    }
  }
  for (const [key, list] of byKey) {
    const occ = list.map((r) => ({ r, at: r.process ? r.at : endedOf(r.e) })).sort((a, b) => b.at - a.at);
    const newest = occ[0].r;
    const count = occ.length;
    const at = occ.map((o) => o.at);
    if (newest.process) {
      const branch = `${newest.j.projectId ?? ''}/${newest.j.worktree ?? ''}`;
      add({ key, sev: 'error', kind: 'job-failed', title: `${jobTitle({ label: newest.j.label || newest.j.id })} failed${count > 1 ? ` ${count}×` : ''} on ${newest.m.name || newest.m.id}`, sub: times(at), group: branch === '/' ? EMPTY_GROUP : branch, groupTitle: newest.j.worktree || newest.j.projectId || EMPTY_GROUP, target: `job:${newest.m.id}/${newest.j.id}`, items: occ.map((o) => `job:${o.r.m.id}/${o.r.j.id}`), count, firstAt: Math.min(...at), lastAt: Math.max(...at), expiresAfter: FAILURE_EXPIRES_MS });
      continue;
    }
    const e = newest.e;
    const on = machineName(machineOf(e));
    if (isGroup(e)) {
      const kids = kidsOf(newest);
      const step = failedStepOf(e, kids.map((k) => k.e));
      add({ key, sev: 'error', kind: 'gate-failed', title: `gate failed${step ? ` at ${step.step}` : ''}${count > 1 ? ` ${count}×` : ''}`, sub: [on, times(at), kids.length ? plural(kids.length, 'failing job') : ''].filter(Boolean).join(' · '), ...groupOf(e), target: runSel(e), items: [...occ.map((o) => runSel(o.r.e)), ...kids.map((k) => runSel(k.e)), jobGroupSel(e)], origins: originsOf([...occ.map((o) => o.r.e), ...kids.map((k) => k.e)]), count, firstAt: Math.min(...at), lastAt: Math.max(...at), expiresAfter: FAILURE_EXPIRES_MS });
      continue;
    }
    const hung = occ.some((o) => isHung(o.r.e));
    const word = hung ? 'hit its limit' : isInfra(e) && !hasFailed(e) ? 'was dropped (infra)' : 'failed';
    add({ key, sev: 'error', kind: hung ? 'job-hung' : 'job-failed', title: `${jobTitle(e)} ${word}${count > 1 ? ` ${count}×` : ''}${on ? ` on ${on}` : ''}`, sub: times(at), ...groupOf(e), target: runSel(e), items: occ.map((o) => runSel(o.r.e)), origins: originsOf(occ.map((o) => o.r.e)), count, firstAt: Math.min(...at), lastAt: Math.max(...at), expiresAfter: FAILURE_EXPIRES_MS });
  }

  // --- waits: a job that has waited WAIT_ALERT_MS or more, grouped by the machine of its first reason and the kind of that reason
  const waits = new Map();
  for (const r of runs) {
    if (!isLiveEntry(r.e) || !r.originLive || !counted.has(r.e)) continue;
    const w = longWait(r.e, nameOf, now);
    if (!w) continue;
    const first = r.e.wait?.machines?.[0];
    const kind = !first ? '' : Number.isFinite(first.downSince) || /unreachable/i.test(first.why || '') ? 'unreachable' : reasonKind(first.why);
    const key = first ? `wait:${first.machine}:${kind}` : 'wait:none';
    if (!waits.has(key)) waits.set(key, { machine: first?.machine, kind, list: [] });
    waits.get(key).list.push({ r, w, since: waitSince(r.e) });
  }
  for (const [key, g] of waits) {
    const longest = Math.max(...g.list.map((x) => x.w.waitedSec));
    const sinces = g.list.map((x) => x.since);
    const oldest = [...g.list].sort((a, b) => b.w.waitedSec - a.w.waitedSec)[0];
    const n = g.list.length;
    const over = coarse(WAIT_ALERT_MS / 1000);
    add({ key, sev: longest * 1000 >= desktopWaitMs() ? 'error' : 'warning', kind: 'long-wait', title: n === 1 ? `${jobTitle(oldest.r.e)} waiting over ${over}` : `${n} jobs waiting over ${over}${g.machine ? ` for ${machineName(g.machine)}` : ''}`, sub: [oldest.w.text, `longest ${coarse(longest)}`].join(' · '), target: runSel(oldest.r.e), items: g.list.sort((a, b) => b.w.waitedSec - a.w.waitedSec).map((x) => runSel(x.r.e)), origins: originsOf(g.list.map((x) => x.r.e)), count: n, firstAt: Math.min(...sinces), lastAt: Math.min(...sinces) }); // a longer list of waiters is no new occurrence: the wait is as old as its oldest
  }

  // --- a machine with room while jobs wait (the steering figures' own rule)
  const waitingNow = [...counted].filter((e) => e.state === 'waiting' || e.state === 'queued');
  for (const c of idleSignals(idleOf(state, now), IDLE_ALERT_MS)) {
    const at = now - c.idleWaitingMs;
    const forC = waitingNow.filter((e) => e.wait?.machines?.some((x) => x.machine === c.id));
    add({ key: `idle:${c.id}`, sev: 'warning', kind: 'idle-capacity', title: idleWords(c, nameOf), sub: 'idle capacity while jobs wait', target: `machine:${c.id}`, items: [`machine:${c.id}`], origins: originsOf(forC.length ? forC : waitingNow), count: c.waitingNow, firstAt: at, lastAt: at });
  }

  // --- a dispatcher that is gone: all of its entries are one alert
  // The producer does not rewrite `updated` while a job runs, so it says little about how long the flag has been true: the page counts
  // that itself (`watch`). An alert after the flag has been seen for the grace period, or, when the entries have also been silent that
  // long, after one poll that saw it.
  const gone = new Map();
  for (const r of runs) {
    if (!isLiveEntry(r.e) || !r.originLive || !r.e.dispatcherGone) continue;
    const last = Number.isFinite(r.e.updated) ? r.e.updated : (waitSince(r.e) ?? 0);
    const key = `gone:${r.e.originMachine}/${r.e.origin?.pid ?? r.e.owner?.pid ?? r.e.id}`;
    if (!gone.has(key)) gone.set(key, []);
    gone.get(key).push({ r, last });
  }
  for (const [key, list] of [...gone]) {
    const seenFor = now - firstSeen(key);
    const silent = now - Math.max(...list.map((x) => x.last));
    if (seenFor < GONE_GRACE_MS && !(silent >= GONE_GRACE_MS && seenFor >= GONE_POLL_MS)) gone.delete(key);
  }
  for (const [key, list] of gone) {
    const n = list.length;
    const waiting = list.every((x) => x.r.e.state !== 'running');
    const pid = list[0].r.e.origin?.pid ?? list[0].r.e.owner?.pid;
    const lasts = list.map((x) => x.last);
    add({ key, sev: 'warning', kind: 'dispatcher-gone', title: `${n === 1 ? jobTitle(list[0].r.e) : plural(n, waiting ? 'waiting job' : 'job')} lost ${n === 1 ? 'its' : 'their'} dispatcher`, sub: `${machineName(list[0].r.e.originMachine)}${pid !== undefined ? `, pid ${pid}` : ''}`, target: runSel(list[0].r.e), items: list.map((x) => runSel(x.r.e)), origins: originsOf(list.map((x) => x.r.e)), count: n, firstAt: Math.min(...lasts), lastAt: Math.max(...lasts) });
  }

  // --- the job policy: a kind of job on a machine where it should not run
  for (const m of state.machines) {
    const flagged = m.jobs.filter((j) => policyOf(m, j) === 'warn');
    if (!flagged.length) continue;
    const at = undated(`policy:${m.id}`);
    add({ key: `policy:${m.id}`, sev: 'warning', kind: 'policy', title: `${plural(flagged.length, 'job')} ${POLICY_WARN}`, sub: `on ${m.name || m.id}`, target: `job:${m.id}/${flagged[0].id}`, items: flagged.map((j) => `job:${m.id}/${j.id}`), count: flagged.length, firstAt: at, lastAt: at });
  }

  // --- notes on finished runs
  for (const r of runs) {
    const e = r.e;
    if (isLiveEntry(e)) continue;
    const at = endedOf(e);
    if (isFailPassed(e)) {
      add({ key: `failpass:${e.project ?? ''}/${e.worktree ?? ''}/${commandKey(e)}`, sev: 'warning', kind: 'failpass', title: `${jobTitle(e)}: the fail-first run passed`, sub: 'the new test did not catch the bug', ...groupOf(e), target: runSel(e), items: [runSel(e)], origins: originsOf([e]), firstAt: at, lastAt: at, expiresAfter: NOTE_EXPIRES_MS });
    } else if (e.outcome === 'ok' && e.attempts.some((a) => a.outcome === 'infra')) {
      add({ key: `infra:${e.project ?? ''}/${e.worktree ?? ''}/${commandKey(e)}`, sev: 'info', kind: 'infra-retry', title: `${jobTitle(e)} passed after an infra retry`, sub: times([at]), ...groupOf(e), target: runSel(e), items: [runSel(e)], origins: originsOf([e]), firstAt: at, lastAt: at, expiresAfter: NOTE_EXPIRES_MS });
    }
  }
  const entries = countedEntries(state);
  const short = desktopUse(entries).items.filter((i) => i.verdict === 'short');
  const days = new Map();
  for (const i of short) {
    const day = dayOf(i.e.times?.requested ?? i.e.updated ?? now);
    days.set(day, [...(days.get(day) ?? []), i]);
  }
  for (const [day, list] of days) {
    const at = list.map((i) => endedOf(i.e));
    add({ key: `desk:${day}`, sev: 'warning', kind: 'desk-short', title: `${plural(list.length, 'job')} ran on the ${list[0].e.originMachine ? machineName(list[0].e.originMachine) : 'dispatching machine'} on a short estimate`, sub: `${list[0].estimateMin ?? '?'} min wait estimate`, target: runSel(list[0].e), items: list.map((i) => runSel(i.e)), origins: originsOf(list.map((i) => i.e)), count: list.length, firstAt: Math.min(...at), lastAt: Math.max(...at), expiresAfter: NOTE_EXPIRES_MS });
  }
  const today = dayOf(now);
  let branches; // the branch panes there are, listed once and only when a repeat needs them
  for (const r of gateRepeats(entries, dailyOf(state.machines)?.days ?? []).flagged) {
    if (r.day !== today) continue;
    const key = `repeat:${r.day}/${r.worktree}`;
    const at = undated(key);
    // the branch pane says "Gates today": the project of the newest gate of that worktree (the history.csv counts by worktree alone), else
    // the newest entry of any kind there when no gate names one, else the only project there is; with none to name, or no such branch pane (a gate makes none: only a job does), the Jobs pane
    const worktree = r.worktree === '(none)' ? 'main' : r.worktree;
    const here = entries.filter((e) => e.projectId && (e.worktree || '(none)') === r.worktree).sort((a, b) => (b.updated ?? 0) - (a.updated ?? 0));
    const newest = here.find(isGate) ?? here[0];
    const projectId = newest?.projectId ?? (state.projects.length === 1 ? state.projects[0].id : '');
    const branch = projectId ? `project:${projectId}/${worktree}` : '';
    branches ??= new Set(groupJobs(state).map(groupSel));
    const target = branch && branches.has(branch) ? branch : 'jobs';
    add({ key, sev: 'info', kind: 'gate-repeats', title: `${r.n} gates on ${r.worktree} today`, sub: 'more than 3 is a repeat to look at', group: r.worktree, groupTitle: r.worktree, target, items: [target], origins: originsOf(entries.filter((e) => e.worktree === r.worktree)), count: r.n, firstAt: at, lastAt: at });
  }
  const warnings = state.config?.warnings ?? [];
  if (warnings.length) {
    const at = undated('config:warnings');
    add({ key: 'config:warnings', sev: 'warning', kind: 'config-warnings', title: plural(warnings.length, 'config warning'), sub: warnings[0], target: 'notice:config-warnings', items: ['notice:config-warnings'], count: warnings.length, firstAt: at, lastAt: at });
  }

  alerts.sort(byUrgency);
  // The latest passing run of every key, for the History line "fixed by the 14:31 run": from the entries that passed (a failure that
  // left the newest 100 has no entry to carry its `fixedBy`), from the gates that their children fixed, and from the process rows that
  // are done (a row's failure key is `fail:<project>/<worktree>/<label>`). `trackAlerts` closes a held failure when the pass is later.
  const fixed = new Map();
  const pass = (k, sel, at) => {
    if (!fixed.has(k) || fixed.get(k).at < at) fixed.set(k, { sel, at });
  };
  for (const r of runs) {
    if (isLiveEntry(r.e)) continue;
    if (r.fixedBy) pass(keyOf(r.e), runSel(r.fixedBy), endedOf(r.fixedBy));
    if (r.e.outcome === 'ok' && r.e.expect !== 'fail' && Number.isFinite(r.e.times?.ended) && commandKey(r.e)) pass(keyOf(r.e), runSel(r.e), r.e.times.ended);
  }
  for (const m of state.machines) {
    for (const j of visibleJobs(state, m)) {
      if (j.state !== 'done' || !Number.isFinite(j.finishedAgoSec)) continue;
      pass(`fail:${j.projectId ?? ''}/${j.worktree ?? ''}/${j.label || j.id}`, `job:${m.id}/${j.id}`, (Number.isFinite(m.updatedAt) ? m.updatedAt : state.generatedAt) - j.finishedAgoSec * 1000);
    }
  }
  return { open: alerts.filter((a) => !a.expiresAt || now <= a.expiresAt), expired: alerts.filter((a) => a.expiresAt && now > a.expiresAt), fixed, watch: nextWatch, down };
}

// The open alerts of a state: the list, in order (critical first, then the newest). Same input, same output.
export const deriveAlerts = (state, now, seen = {}, watch = {}) => deriveAll(state, now, seen, watch).open;

// --- episodes and history
// A condition that goes on is not a new occurrence: its `lastAt` never moves later while the alert stays open (it is the time its oldest
// part began, and that part leaving would otherwise make a read alert unread).
const CONTINUING = new Set(['long-wait']);
// Failures that a gap in the data (a source that did not answer, a monitor that restarted, an entry that left the newest 100) must not
// end: they stay open from memory until they are fixed or `expiresAt`.
const FAILURE_KINDS = /^(?:job-|gate-)/;
// What the journal says: when its source does not answer, it is missing, not over.
const JOURNAL_KINDS = new Set(['job-failed', 'gate-failed', 'job-hung', 'long-wait', 'idle-capacity', 'dispatcher-gone', 'failpass', 'infra-retry', 'desk-short', 'gate-repeats']);

// What an open episode keeps of its alert, to show it again from memory: `memory.open[key]`.
const memoryOf = (a) => ({ id: a.id, firstAt: a.firstAt, lastAt: a.lastAt, sev: a.sev, kind: a.kind, title: a.title, sub: a.sub, group: a.group, groupTitle: a.groupTitle, target: a.target, items: a.items.slice(0, 50), count: a.count, ...(a.origins?.length ? { origins: a.origins } : {}), ...(a.expiresAt ? { expiresAt: a.expiresAt } : {}) });
const alertOf = (key, p) => ({ key, id: p.id, firstAt: p.firstAt, lastAt: p.lastAt, sev: p.sev, kind: p.kind, title: p.title, sub: p.sub ?? '', group: p.group ?? EMPTY_GROUP, groupTitle: p.groupTitle ?? EMPTY_GROUP, target: p.target ?? '', items: p.items ?? [], count: p.count ?? 1, expiresAt: Number.isFinite(p.expiresAt) ? p.expiresAt : null });

// `memory`: { open: { [key]: { id, firstAt, lastAt, sev, kind, title, sub, group, groupTitle, target, items, count, expiresAt } }, log: [record],
// watch }, where a record is
// { id, key, sev, kind, title, firstAt, lastAt, endedAt, end: 'fixed' | 'resolved' | 'expired', ref }. Returns the open alerts with their
// episode ids, the next memory, the records of what ended since `memory`, and `fresh`: the alerts that are new, back, or happened again
// (what a toast is for). `baseline`: the first look at the data (nothing is "new" yet).
export function trackAlerts(memory, derived, now, { baseline = false } = {}) {
  const open = {};
  const log = [...memory.log];
  const ended = [];
  const fresh = [];
  const alerts = derived.open.map((a) => {
    const prev = memory.open[a.key];
    let out = a;
    let isNew = true;
    if (prev) {
      // the same episode: its id stays whatever the data says now; it is news when something happened again or it got worse
      out = { ...a, id: prev.id, firstAt: Math.min(prev.firstAt, a.firstAt), lastAt: CONTINUING.has(a.kind) ? Math.min(prev.lastAt, a.lastAt) : a.lastAt };
      isNew = sevRank(a.sev) < sevRank(prev.sev) || (!CONTINUING.has(a.kind) && a.lastAt > prev.lastAt + LAST_SLACK_MS);
    } else {
      // a key that was resolved a moment ago comes back as the same episode (no flapping); it is news only when it happened again
      const back = log.findLast((r) => r.key === a.key && r.end !== 'expired' && now - r.endedAt <= REOPEN_MS);
      if (back) {
        out = { ...a, id: back.id, firstAt: back.firstAt };
        isNew = a.lastAt > back.lastAt + LAST_SLACK_MS || sevRank(a.sev) < sevRank(back.sev);
        log.splice(log.indexOf(back), 1);
      }
    }
    open[a.key] = memoryOf(out);
    if (isNew && !baseline && (a.sev === 'critical' || a.sev === 'error')) fresh.push(out);
    return out;
  });
  const record = (p, end, endedAt, ref) => ({ id: p.id, key: p.key, sev: p.sev, kind: p.kind, title: p.title, firstAt: p.firstAt, lastAt: p.lastAt, endedAt, end, ref: ref ?? null });
  const stored = new Set(log.map((r) => r.id));
  const expiredKeys = new Set(derived.expired.map((a) => a.key));
  for (const [key, p] of Object.entries(memory.open)) {
    if (open[key]) continue;
    const kind = String(p.kind);
    // a pass that ended after the failure's last occurrence fixes it, whether or not the failure is still in the data
    const pass = derived.fixed.get(key);
    const fix = pass && pass.at > p.lastAt ? pass : undefined;
    const lapsed = derived.expired.find((a) => a.key === key);
    const expiresAt = Number.isFinite(p.expiresAt) ? p.expiresAt : null;
    // A failure the data no longer shows, not fixed and not yet expired, is still open; so is what the journal said while the source it
    // came from does not answer (an alert of a source that reads fine is not held), for at most HOLD_MAX_MS when it has no `expiresAt`.
    // It is shown from memory, and it is not news.
    const live = expiresAt === null || now <= expiresAt;
    const heldAt = Number.isFinite(p.heldAt) ? p.heldAt : now;
    const origins = Array.isArray(p.origins) ? p.origins : [];
    const sourceDown = JOURNAL_KINDS.has(kind) && derived.down.size > 0 && (!origins.length || origins.some((m) => derived.down.has(m))) && (expiresAt !== null || now - heldAt <= HOLD_MAX_MS);
    if (!expiredKeys.has(key) && !fix && live && ((FAILURE_KINDS.test(kind) && expiresAt !== null) || sourceDown)) {
      open[key] = expiresAt === null ? { ...p, heldAt } : p;
      alerts.push(alertOf(key, p));
      continue;
    }
    const end = lapsed ? 'expired' : fix ? 'fixed' : expiresAt !== null && now > expiresAt ? 'expired' : 'resolved';
    ended.push(record({ ...p, key }, end, end === 'fixed' ? fix.at : lapsed ? lapsed.expiresAt : end === 'expired' ? expiresAt : now, end === 'fixed' ? fix.sel : null));
  }
  alerts.sort(byUrgency);
  // an alert that expired without this page ever having seen it open: still History. Its times move by a few ms from one poll to the
  // next (the journal's clock is converted anew each time), and its id with them: a record of its key that is as late stands for it.
  for (const a of derived.expired) {
    if (memory.open[a.key] || stored.has(a.id) || log.some((r) => r.key === a.key && a.lastAt <= r.lastAt + LAST_SLACK_MS)) continue;
    ended.push(record(a, 'expired', a.expiresAt, null));
  }
  for (const r of ended) {
    if (stored.has(r.id)) continue;
    log.push(r);
    stored.add(r.id);
  }
  return { alerts, memory: { open, log, watch: derived.watch ?? {} }, ended, fresh };
}

// --- what the views ask
export const countsForBell = (a) => a.sev !== 'info';
// The unread alerts, all severities (the panel's Unread tab).
export const unreadOf = (alerts, isRead) => alerts.filter((a) => !isRead(a));
// The bell: how many unread alerts of warning or above, and whether one of them is an error or worse (the only red).
export function bellOf(alerts, isRead) {
  const unread = unreadOf(alerts, isRead).filter(countsForBell);
  return { count: unread.length, error: unread.some((a) => a.sev === 'critical' || a.sev === 'error') };
}
// The Overview's "Needs you": the unread alerts of warning or above, most severe first, at most `limit`.
export const needsYou = (alerts, isRead, limit = 3) => unreadOf(alerts, isRead).filter(countsForBell).slice(0, limit);

// The panel's headings: one per branch, the fleet last. -> [{ key, title, alerts }]
export function groupAlerts(alerts) {
  const groups = new Map();
  for (const a of alerts) {
    if (!groups.has(a.group)) groups.set(a.group, { key: a.group, title: a.groupTitle, alerts: [] });
    groups.get(a.group).alerts.push(a);
  }
  return [...groups.values()].sort((a, b) => (a.key === EMPTY_GROUP) - (b.key === EMPTY_GROUP));
}

export const SEVERITY_WORDS = { critical: ['●', 'DOWN'], error: ['✕', 'ERROR'], warning: ['▲', 'WARN'], info: ['i', 'INFO'] };
