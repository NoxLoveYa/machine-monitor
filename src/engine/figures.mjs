// The figures of the app: the numbers of model/steer-model.js in words and rows.
// A figure is { id, title, sentence, facts: [{ label, value }], rows: [{ label, value, tone }] }. A row that stands for jobs also has
// a second line (`note`) and how many jobs it is, to be drawn (`jobs: { planned, other, none }`).

import { coarse, duration } from '../model/format.js';
import { desktopWaitWords, hasSource, isGone, isGroup, isLiveEntry, machineOf, placementWords, splitStats } from '../model/journal-model.js';
import { jobTitle } from '../model/label.js';
import { nameOfIn } from '../model/list-model.js';
import { runsOf } from '../model/model.js';
import { countedEntries, dailyOf, dayLine, desktopUse, GATE_REPEAT_LIMIT, gateRepeats, idleOf, idleSignals, idleWords, lostTime, producerGaps, waitFigures, waitLine } from '../model/steer-model.js';
import { fact, plural } from './words.mjs';

const span = (ms) => coarse(ms / 1000) || '0m';
const row = (label, value, tone = 'quiet') => ({ label, value, tone });
const figure = (id, title, sentence, rows = [], facts = []) => ({ id, title, sentence, facts, rows });
const jobsRow = (label, value, notes, { planned = 0, other = 0, none = 0 }) => ({ ...row(label, value), note: notes.filter(Boolean).join(', '), jobs: { planned, other, none } });
const sum = (list) => list.reduce((a, b) => a + b, 0);
const most = (counts) => Object.entries(counts).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));

// Where the jobs of the window ran, per machine and per class, and what machines that failed cost. All from `splitStats`, over every entry
// of the window: each one is in exactly one row of the split.
function splitFigures(state, nameOf) {
  const { window: w, gone, machines, classes } = splitStats(state.journal.entries);
  if (!(w.finished + w.live)) return [figure('split', 'Where jobs ran', 'No job recorded yet', [], [fact('Window', 'Each machine gets a line here once the scheduler has started a job')])];

  const ran = sum(Object.values(machines).map((m) => m.jobs));
  // a machine that got no job is news too
  const none = { jobs: 0, busyMs: 0, fallbacks: 0, owner: 0 };
  const known = Object.fromEntries(state.machines.map((m) => [m.id, none]));
  const byJobs = Object.entries({ ...known, ...machines }).sort((a, b) => b[1].jobs - a[1].jobs || b[1].busyMs - a[1].busyMs);
  const rows = byJobs.map(([k, m]) =>
    jobsRow(
      nameOf(k),
      m.jobs ? `${plural(m.jobs, 'job')}, ${Math.round((100 * m.jobs) / ran)} %` : 'No job',
      [m.busyMs && `${span(m.busyMs)} busy`, m.fallbacks && `${m.fallbacks} as a fallback`, m.owner && `${m.owner} asked for there`],
      { planned: m.jobs - m.fallbacks - m.owner, other: m.fallbacks + m.owner },
    ),
  );
  const outside = w.waiting + w.nowhere.jobs + w.groups;
  if (outside) {
    const gates = w.groups && `${plural(w.groups, 'gate')} that only ${w.groups === 1 ? 'starts' : 'start'} other jobs`;
    const left = state.journal.entries.filter((e) => isGone(e) && !isGroup(e) && !machineOf(e)).length; // they wait for nobody any more
    rows.push(jobsRow('No machine', `${outside} more`, [w.waiting > left && `${w.waiting - left} waiting`, left && `${left} that nobody follows any more`, w.nowhere.jobs && `${w.nowhere.jobs} never ran`, gates], { none: outside }));
  }
  const live = w.live - gone;
  const parts = [w.finished && `the last ${w.finished} finished`, live && `${live} running or waiting`, gone && `${gone} that nobody follows any more`].filter(Boolean);
  const window = `Counts ${parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}` : parts[0]}`;
  const out = [figure('split', 'Where jobs ran', splitSentence(state, machines, ran, nameOf), rows, [fact('Window', window)])];

  const kinds = Object.entries(classes).sort((a, b) => b[1].total - a[1].total || (a[0] < b[0] ? -1 : 1));
  if (kinds.length) {
    const placed = kinds.map(([, c]) => c).filter((c) => c.preferred && c.total);
    const [there, all] = [sum(placed.map((c) => c.ranThere)), sum(placed.map((c) => c.total))];
    out.push(
      figure(
        'kinds',
        'Kinds of jobs',
        !all ? 'No kind of job prefers a machine' : there === all ? 'Every job ran on the machine its kind prefers' : `${there} of ${plural(all, 'job')} ran on the machine their kind prefers`,
        kinds.map(([name, c]) => {
          const median = c.medianWaitMs;
          const wait = median === null ? '' : median < 1000 ? 'typically no wait' : `typical wait ${median < 60_000 ? duration(median / 1000) : span(median)}`;
          const value = !c.total ? 'None ran' : c.preferred ? `${c.ranThere} of ${c.total} on ${nameOf(c.preferred)}` : plural(c.total, 'job');
          const elsewhere = most(c.elsewhere).map(([k, n]) => `${n} on ${nameOf(k)}`);
          const planned = c.preferred ? c.ranThere : c.total;
          return jobsRow(name, value, [...elsewhere, c.nowhere && `${c.nowhere} never ran`, wait], { planned, other: c.total - planned, none: c.nowhere });
        }),
      ),
    );
  }

  const broken = Object.entries(machines).filter(([, m]) => m.infraMs > 0).sort((a, b) => b[1].infraMs - a[1].infraMs);
  if (broken.length) {
    const lost = span(sum(broken.map(([, m]) => m.infraMs)));
    out.push(figure('broken', 'Lost to machine failures', `${lost} lost when a machine or its connection failed`, broken.map(([k, m]) => row(nameOf(k), `${span(m.infraMs)} of ${span(m.busyMs)} busy`))));
  }
  return out;
}

// What the owner asks: did the jobs go to the other machines, or stay on the one that hands them out? With several of those (or
// none known), who ran the most.
function splitSentence(state, machines, ran, nameOf) {
  if (!ran) return 'No job has run on a machine yet';
  const from = [...new Set(state.journal.sources.map((s) => s.machine))];
  if (from.length !== 1) {
    const [k, n] = most(Object.fromEntries(Object.entries(machines).map(([id, m]) => [id, m.jobs])))[0];
    return `${nameOf(k)} ran ${n} of ${plural(ran, 'job')}`;
  }
  const own = machines[from[0]]?.jobs ?? 0;
  if (!own) return `No job ran on ${nameOf(from[0])}, ${ran} on other machines`;
  if (own === ran) return `All jobs ran on ${nameOf(from[0])}, none on another machine`;
  return `${nameOf(from[0])} ran ${own} of ${ran} jobs, the other machines ${ran - own}`;
}

export function figuresOf(state, now) {
  if (!hasSource(state)) return [];
  const nameOf = nameOfIn(state);
  const entries = countedEntries(state);
  const out = splitFigures(state, nameOf);

  const capacity = idleOf(state, now);
  const signals = idleSignals(capacity);
  out.push(
    figure(
      'idle',
      'Idle while jobs wait',
      signals.length ? `${plural(signals.length, 'machine')} idle while jobs wait` : 'No machine is idle while jobs wait',
      [
        ...signals.map((c) => row(nameOf(c.id), idleWords(c, nameOf), 'warn')),
        ...capacity.filter((c) => c.lostMs >= 60_000).sort((a, b) => b.lostMs - a.lostMs).map((c) => row(nameOf(c.id), `idle ${span(c.lostMs)} while a job it could have run waited`)),
      ],
    ),
  );

  const w = waitFigures(entries, now);
  if (w.all.n) {
    out.push(
      figure(
        'wait',
        'Waiting',
        `All jobs: ${waitLine(w.all)}${w.all.pending ? ` (${w.all.pending} still waiting)` : ''}`,
        Object.entries(w.machines).filter(([, f]) => f.n).sort((a, b) => b[1].totalMs - a[1].totalMs).map(([k, f]) => row(nameOf(k), waitLine(f))),
      ),
    );
  }

  const l = lostTime(entries);
  const groups = [
    ['Failed gates', l.gates],
    ['Failed jobs outside a gate', l.failed],
    ['Hangs and limits', l.hangs],
    ['Stops', l.stops],
  ].filter(([, g]) => g.n);
  if (groups.length) {
    out.push(
      figure(
        'lost',
        'Time lost',
        `${span(l.totalMs)} lost in this window`,
        groups.flatMap(([name, g]) => g.items.map((x) => row(jobTitle(x.e), [name, x.why, x.step ? `at ${x.step.step}` : '', span(x.ms)].filter(Boolean).join(', ')))),
        groups.map(([name, g]) => fact(name, `${g.n}, ${span(g.ms)}`)),
      ),
    );
  }

  const rep = gateRepeats(entries, dailyOf(state.machines)?.days ?? []);
  if (rep.rows.length) {
    out.push(
      figure(
        'gates-per-day',
        'Gates per branch and day',
        rep.flagged.length ? `${rep.flagged.length} over ${GATE_REPEAT_LIMIT} in a day` : `None over ${GATE_REPEAT_LIMIT} in a day`,
        rep.rows.slice(0, 12).map((r) => row(`${r.day} ${r.worktree}`, plural(r.n, 'gate'), r.flagged ? 'warn' : 'quiet')),
      ),
    );
  }

  const d = desktopUse(entries);
  if (d.n) {
    out.push(
      figure(
        'desktop',
        'Desktop',
        `${plural(d.n, 'job')} ran on the dispatching machine`,
        d.items.slice(0, 6).map((x) => row(jobTitle(x.e), placementWords(x.e) || 'no reason or estimate in the journal', x.verdict === 'short' ? 'warn' : 'quiet')),
        [fact(`Estimate over ${desktopWaitWords()}`, d.backed), fact(`Estimate of ${desktopWaitWords()} or less`, d.short), fact('No estimate', d.unknown), fact('Asked for', d.asked)],
      ),
    );
  }

  const running = runsOf(state).filter((r) => isLiveEntry(r.e) && !r.gone && r.e.state === 'running' && (isGroup(r.e) || /^gate/i.test(r.e.class || '')));
  if (running.length) {
    out.push(figure('gates-running', 'Gates running', `${plural(running.length, 'gate')} running`, running.map((r) => row(jobTitle(r.e), r.j.progress?.label || 'step not known', 'running'))));
  }

  const hist = dailyOf(state.machines);
  if (hist?.days.length) {
    out.push(
      figure(
        'days',
        'Per day',
        `${hist.days[0].day}: ${dayLine(hist.days[0])}`,
        hist.days.slice(0, 14).map((x) => row(x.day, [dayLine(x), ...Object.entries(x.byMachine).map(([k, v]) => `${nameOf(k)} ${duration(v.sec)}`)].join(', '))),
      ),
    );
  }

  const gaps = producerGaps(entries);
  if (gaps.length) out.push(figure('gaps', 'Needs producer support', `${plural(gaps.length, 'figure')} need more from the job journal`, gaps.map((g) => row(g.id, g.what))));
  return out;
}
