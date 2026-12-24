// The jobs as the app lists them: which ones, in which order, and what each says. Which job counts, its state and its words are the
// page's models' (public/); this only puts them in the protocol's fields.

import { bytes, duration, formatCores, formatStat, stateWord, VERB } from '../../public/format.js';
import { dispatcherWords, fixedWords, isExpectedFail, isFailPassed, isGroup, isInfra, isLiveEntry, needWords, outcomeWords, parentKey, placementWords, roomWords, skippedWords, timelineOf, waitReasons, waitSince } from '../../public/journal-model.js';
import { jobTitle, shortWhy } from '../../public/label.js';
import { buildList, nameOfIn } from '../../public/list-model.js';
import { FAILED_FRESH_SEC, finishedAge, groupOfJob, isCoveredRow, isLive, jobState, policyOf, policyWords, progressOf, runsOf, sinceSec, visibleJobs } from '../../public/model.js';
import { cap, factsOf, secs, toneOf } from './words.mjs';

const RECENT = 30; // finished jobs listed, besides every fresh failure
const ACTIVE = new Set(['running', 'degraded', 'queued']);
const FINISHED = new Set(['done', 'failed', 'stopped']);

export const idOf = ({ m, j, run }) => (run ? `run:${run.e.key}` : `job:${m.id}/${j.id}`);
export const projectKey = (j) => (j.projectId ? j.projectId : j.project ? `name:${j.project}` : null);
const asItem = (r) => ({ m: r.m, j: r.j, run: r });

// Every job as an item ({ m, j, run? }).
function everyItem(state) {
  return [...state.machines.flatMap((m) => visibleJobs(state, m).map((j) => ({ m, j }))), ...runsOf(state).map(asItem)];
}

// The items the view lists, in display order: running, waiting, not seen, finished. `list` is the page's buildList of the same moment.
export function listedItems(state, now, list = buildList(state, now)) {
  const counted = [...list.jobs.running, ...list.jobs.waiting];
  const seen = new Set(counted.map(idOf));
  const all = everyItem(state);
  // a job nobody can vouch for now: its machine or dispatcher does not answer, or the dispatcher is gone
  const unsure = all.filter(
    (i) => !seen.has(idOf(i)) && ACTIVE.has(i.j.state) && (i.run ? isLiveEntry(i.run.e) && !isGroup(i.run.e) && (i.run.gone || !i.run.originLive || !isLive(i.m)) : !isLive(i.m) && !isCoveredRow(state, i.j)),
  );
  const extra = sinceSec(state, now);
  const finished = all
    .filter((i) => (i.run ? !isLiveEntry(i.run.e) : FINISHED.has(i.j.state)))
    .map((i) => ({ ...i, age: finishedAge(i.m, i.j, now, extra) }))
    .sort((a, b) => a.age - b.age)
    .filter((i, n) => n < RECENT || (i.j.state === 'failed' && i.age < FAILED_FRESH_SEC));
  return [...counted, ...unsure, ...finished];
}

const isUnsure = ({ m, j, run }) => (run && isLiveEntry(run.e) ? run.gone || !run.originLive || jobState(m, j) === 'stale' : jobState(m, j) === 'stale');

// The protocol's state of an item. A failure that a later run passed stays 'failed' (with `fixed`); a fail-first run that failed as
// wanted is 'passed'.
function stateOf(item) {
  const { j, run } = item;
  if (isUnsure(item)) return 'stale';
  if (run?.fixedBy) return 'failed';
  return { running: 'running', degraded: 'running', queued: 'waiting', done: 'passed', failed: 'failed', stopped: 'cancelled' }[j.state] ?? 'stale';
}

const TONES = { running: 'running', waiting: 'waiting', failed: 'failed', passed: 'done', cancelled: 'quiet', stale: 'quiet' };

function toneFor(state, item, shown) {
  const { m, j, run } = item;
  if (run?.fixedBy) return 'quiet';
  if (run && (isInfra(run.e) || isFailPassed(run.e))) return 'warn';
  if ((shown === 'running' || shown === 'waiting') && (j.state === 'degraded' || policyOf(m, j) === 'warn' || run?.e.dispatcherGone)) return 'warn';
  return TONES[shown];
}

// The words of a state and the short why.
function said(state, item, shown, now) {
  const { m, j, run } = item;
  const nameOf = nameOfIn(state);
  const e = run?.e;
  const p = progressOf(j);
  if (shown === 'stale') {
    const why = run?.gone ? 'dispatcher gone' : `${(!isLive(m) ? m.name || m.id : nameOf(e?.originMachine)) || 'the machine'} not answering`;
    return { words: `Unknown, ${why}`, why };
  }
  if (shown === 'running') {
    const verb = cap(VERB[j.kind]?.verb ?? 'running');
    const policy = policyOf(m, j) ? policyWords(j) : '';
    return { words: [j.state === 'degraded' ? 'Degraded' : verb, p.label].filter(Boolean).join(', '), why: policy };
  }
  if (shown === 'waiting') {
    const why = e ? waitReasons(e, nameOf).text : j.detail || '';
    return { words: why ? `Waiting: ${why}` : 'Waiting for a free slot', why };
  }
  if (shown === 'failed') {
    const why = e ? e.attempts.at(-1)?.reason || (Number.isInteger(e.exit) ? `exit ${e.exit}` : '') : j.detail || '';
    return { words: [e ? outcomeWords(e) : 'Failed', run?.fixedBy ? fixedWords(run.fixedBy) : ''].filter(Boolean).join(', '), why };
  }
  if (e) return { words: isExpectedFail(e) ? 'Failed as expected' : outcomeWords(e), why: '' };
  return { words: shown === 'passed' ? 'Done' : cap(stateWord(j.state)), why: '' };
}

function timesOf({ m, j, run }) {
  if (run) {
    const e = run.e;
    const started = e.times.started ?? e.attempts[0]?.started;
    return { started: secs(started), queued: secs(e.times.requested), ended: isLiveEntry(e) ? null : secs(e.times.ended ?? e.updated) };
  }
  const at = m.updatedAt;
  if (!at) return { started: null, queued: null, ended: null };
  if (!FINISHED.has(j.state)) return { started: Number.isFinite(j.elapsedSec) ? secs(at - j.elapsedSec * 1000) : null, queued: null, ended: null };
  const ended = Number.isFinite(j.finishedAgoSec) ? at - j.finishedAgoSec * 1000 : undefined;
  return { started: Number.isFinite(j.durationSec) ? secs(ended - j.durationSec * 1000) : null, queued: null, ended: secs(ended) };
}

// The job as `view.jobs[]` has it.
export function describeJob(state, item, now) {
  const { m, j, run } = item;
  const e = run?.e;
  const shown = stateOf(item);
  const nameOf = nameOfIn(state);
  const machine = run ? e.ranOn || null : m.id;
  const where = [groupOfJob(j, state.projects), machine ? nameOf(machine) : shown === 'waiting' ? 'waiting' : '', e ? shortWhy(e, shown === 'waiting') : ''];
  return {
    id: idOf(item),
    title: jobTitle(e ?? { label: j.label || j.id }),
    sub: where.filter(Boolean).join(', '),
    kind: j.kind || '',
    project: projectKey(j),
    worktree: j.worktree || '',
    machine,
    state: shown,
    tone: toneFor(state, item, shown),
    ...said(state, item, shown, now),
    ...timesOf(item),
    percent: shown === 'running' || shown === 'stale' ? progressOf(j).pct : null,
    fixed: Boolean(run?.fixedBy),
  };
}

// The linked process of an entry and the machine it runs on: its live numbers and its log.
function linked(state, run) {
  if (!run.link) return {};
  return { row: run.link, on: state.machines.find((x) => x.id === run.e.links[0].machine) };
}

function processFacts(j, machine) {
  const rows = [];
  if (j.cpu !== undefined) rows.push(['CPU', formatCores(j.cpu, machine?.health?.cpu?.cores).long]);
  if (j.rssBytes) rows.push(['Memory', bytes(j.rssBytes)]);
  if (j.children) rows.push(['Child processes', j.children]);
  for (const s of j.stats || []) if (s.kind !== 'code') rows.push([s.label, formatStat(s)]);
  for (const section of j.sections || []) {
    for (const i of section.items || []) rows.push([`${section.title}: ${i.label}`, formatStat(i)]);
  }
  return rows;
}

function runDetail(state, run) {
  const { e, fixedBy } = run;
  const nameOf = nameOfIn(state);
  const { row, on } = linked(state, run);
  const attempt = e.attempts.at(-1);
  const { started, ended, requested } = { started: e.times.started ?? attempt?.started, ended: e.times.ended, requested: e.times.requested };
  const facts = [
    ['Machine', e.ranOn ? nameOf(e.ranOn) : ''],
    ['Placement', placementWords(e)],
    ['Passed over', skippedWords(e, nameOf)],
    ['Capacity', [needWords(e), roomWords(e)].filter(Boolean).join(', ')],
    ['Class', e.class],
    ['Dispatched from', [nameOf(e.originMachine), Number.isFinite(e.origin.pid) ? `pid ${e.origin.pid}` : '', isLiveEntry(e) ? dispatcherWords(e) : ''].filter(Boolean).join(', ')],
    ['Run id', [...new Set(e.attempts.map((a) => a.runId).filter(Boolean))].join(', ')],
    ['Exit code', Number.isInteger(e.exit) ? e.exit : ''],
    ['Queue wait', Number.isFinite(requested) && Number.isFinite(started) ? duration(Math.max(0, (started - requested) / 1000)) : ''],
    ['Run time', Number.isFinite(started) && Number.isFinite(ended) ? duration(Math.max(0, (ended - started) / 1000)) : ''],
    ...(row ? processFacts(row, on) : []),
    ...(isGroup(e) ? runsOf(state).filter((r) => parentKey(r.e) === e.key).map((r) => [jobTitle(r.e), outcomeWords(r.e)]) : []),
  ];
  // no clock: a step that goes on says since when (`at`), the app counts from there
  const timeline = timelineOf(e, nameOf).map((s) => {
    const [title, ...rest] = s.text.split(' · ');
    return { at: secs(s.at), title, text: rest.join(', '), tone: toneOf(s.tone) };
  });
  const failures = e.attempts
    .filter((a) => a.outcome === 'failed' || a.outcome === 'limit' || a.outcome === 'infra')
    .map((a) => [nameOf(a.machine), a.reason || a.outcome, Number.isInteger(a.exit) ? `exit ${a.exit}` : ''].filter(Boolean).join(', '));
  const notes = [];
  if (isLiveEntry(e) && e.dispatcherGone) notes.push('The process that started this job is not running. The job may still run.');
  if (fixedBy) notes.push('A later run of the same command in this worktree passed, so this failure is not counted.');
  if (isFailPassed(e)) notes.push('This fail-first run passed: the new test did not catch the bug.');
  return {
    command: e.command || row?.stats?.find((s) => s.kind === 'code')?.value || '',
    facts: factsOf(facts),
    timeline,
    failures,
    log: { lines: row?.log || [], path: attempt?.log || '', at: row?.log?.length ? secs(on?.updatedAt) : null },
    notes,
  };
}

function rowDetail(state, { m, j }, job) {
  const code = (j.stats || []).find((s) => s.kind === 'code');
  return {
    command: code ? String(code.value) : '',
    facts: factsOf([['Machine', m.name || m.id], ...processFacts(j, m)]),
    timeline: [
      ...(job.started ? [{ at: job.started, title: 'Started', text: '', tone: 'quiet' }] : []),
      ...(job.ended ? [{ at: job.ended, title: job.words, text: Number.isFinite(j.durationSec) ? `took ${duration(j.durationSec)}` : '', tone: job.tone }] : []),
      ...(j.history || []).map((h) => ({ at: secs(h.at), title: h.text, text: '', tone: 'quiet' })),
    ],
    failures: j.state === 'failed' && j.detail ? [j.detail] : [],
    log: { lines: j.log || [], path: '', at: j.log?.length ? secs(m.updatedAt) : null },
    notes: [j.state === 'failed' ? '' : j.detail, policyOf(m, j) ? policyWords(j, true) : '', !isLive(m) ? `${m.name || m.id} is not answering: these are the last numbers known.` : ''].filter(Boolean),
  };
}

// The `job` message for `id`; `found: false` when there is no such job (any more).
export function jobDetail(state, id, now) {
  const item = everyItem(state).find((i) => idOf(i) === id);
  if (!item) return { type: 'job', id, found: false };
  const job = describeJob(state, item, now);
  return { type: 'job', found: true, ...job, ...(item.run ? runDetail(state, item.run) : rowDetail(state, item, job)) };
}
