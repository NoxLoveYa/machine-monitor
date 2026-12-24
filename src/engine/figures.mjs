// The steering figures of the page's Jobs pane (public/view-steer.js), as data: the same numbers from public/steer-model.js.
// A figure is { id, title, sentence, facts: [{ label, value }], rows: [{ label, value, tone }] }.

import { coarse, duration } from '../../public/format.js';
import { desktopWaitWords, hasSource, isGroup, isLiveEntry, placementWords } from '../../public/journal-model.js';
import { jobTitle } from '../../public/label.js';
import { nameOfIn } from '../../public/list-model.js';
import { runsOf } from '../../public/model.js';
import { countedEntries, dailyOf, dayLine, desktopUse, GATE_REPEAT_LIMIT, gateRepeats, idleOf, idleSignals, idleWords, lostTime, producerGaps, waitFigures, waitLine } from '../../public/steer-model.js';
import { fact, plural } from './words.mjs';

const span = (ms) => coarse(ms / 1000) || '0m';
const row = (label, value, tone = 'quiet') => ({ label, value, tone });
const figure = (id, title, sentence, rows = [], facts = []) => ({ id, title, sentence, facts, rows });

export function figuresOf(state, now) {
  if (!hasSource(state)) return [];
  const nameOf = nameOfIn(state);
  const entries = countedEntries(state);
  const out = [];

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
