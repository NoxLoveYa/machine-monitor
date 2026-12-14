// The steering block of the Jobs pane: what to change to get more done in less time (numbers from public/steer-model.js). Every line is
// text; a block with nothing to say is hidden. Idle capacity comes first: a machine with room while jobs wait is the main signal.

import { h, setAttr, setHidden, syncList, setText } from './dom.js';
import { coarse, duration } from './format.js';
import { desktopWaitWords, hasSource, isGroup, isLiveEntry, placementWords } from './journal-model.js';
import { nameOfIn } from './list-model.js';
import { runsOf } from './model.js';
import { countedEntries, dailyOf, dayLine, desktopUse, GATE_REPEAT_LIMIT, gateRepeats, idleOf, idleSignals, idleWords, lostTime, producerGaps, waitFigures, waitLine } from './steer-model.js';
import { block } from './detail-parts.js';

const span = (ms) => coarse(ms / 1000) || '0m';

// A block whose body is a list of text lines `{ key, text, tone? }`, kept in step by key.
function lines(title) {
  const list = h('div', { class: 'jsls', role: 'list' });
  const b = block(title, list);
  return {
    el: b.el,
    set(items, heading = title) {
      setHidden(b.el, items.length === 0);
      setText(b.heading, heading);
      syncList(
        list,
        items,
        (x) => x.key,
        () => h('p', { class: 'jsl', role: 'listitem' }),
        (p, x) => {
          setText(p, x.text);
          setAttr(p, 'data-tone', x.tone || null);
        },
      );
    },
  };
}

export function mountSteer() {
  const idle = lines('Idle while jobs wait');
  const wait = lines('Waiting');
  const lost = lines('Time lost');
  const repeats = lines('Gates per branch and day');
  const desk = lines('Desktop');
  const gates = lines('Gates running');
  const daily = lines('Per day');
  const gaps = lines('Needs producer support');
  const el = h('div', { class: 'jsteer' }, idle.el, wait.el, lost.el, repeats.el, desk.el, gates.el, daily.el, gaps.el);

  function update(state, now) {
    const show = hasSource(state);
    setHidden(el, !show);
    if (!show) return;
    const nameOf = nameOfIn(state);
    const entries = countedEntries(state); // the same entries Needs attention counts: a waiter whose dispatcher is gone waits for nobody

    // idle capacity: the first thing to look at
    const capacity = idleOf(state, now);
    const signals = idleSignals(capacity);
    const lostIdle = capacity.filter((c) => c.lostMs >= 60_000).sort((a, b) => b.lostMs - a.lostMs);
    idle.set([
      ...signals.map((c) => ({ key: `now:${c.id}`, text: idleWords(c, nameOf), tone: 'orange' })),
      ...lostIdle.map((c) => ({ key: `lost:${c.id}`, text: `${nameOf(c.id)} was idle ${span(c.lostMs)} while a job it could have run waited (this window)` })),
    ]);

    // the wait: total, p90 and the long ones, per machine; the by-class table has the classes
    const w = waitFigures(entries, now);
    wait.set(
      w.all.n
        ? [
            { key: 'all', text: `All jobs: ${waitLine(w.all)}${w.all.pending ? ` (${w.all.pending} still waiting)` : ''}`, tone: w.all.slow ? 'orange' : '' },
            ...Object.entries(w.machines).filter(([, f]) => f.n).sort((a, b) => b[1].totalMs - a[1].totalMs).map(([k, f]) => ({ key: `m:${k}`, text: `${nameOf(k)}: ${waitLine(f)}` })),
          ]
        : [],
    );

    // time lost
    const l = lostTime(entries);
    const stepWords = (x) => (x.step ? ` at ${x.step.step}${x.step.from === 'job' ? ' (its failing job)' : ''}` : ' (step not in the journal)');
    lost.set(
      l.totalMs || l.gates.n || l.failed.n || l.hangs.n || l.stops.n
        ? [
            { key: 'total', text: `${span(l.totalMs)} lost in this window`, tone: 'orange' },
            ...(l.gates.n ? [{ key: 'gates', text: `Failed gates: ${l.gates.n}, ${span(l.gates.ms)}` }, ...l.gates.items.map((x) => ({ key: `g:${x.e.key}`, text: `  ${x.e.label} · ${x.why}${stepWords(x)} · ${span(x.ms)}` }))] : []),
            ...(l.failed.n ? [{ key: 'failed', text: `Failed jobs outside a gate: ${l.failed.n}, ${span(l.failed.ms)}` }, ...l.failed.items.map((x) => ({ key: `f:${x.e.key}`, text: `  ${x.e.label} · ${span(x.ms)}` }))] : []),
            ...(l.hangs.n ? [{ key: 'hangs', text: `Hangs and limits: ${l.hangs.n}, ${span(l.hangs.ms)}` }, ...l.hangs.items.map((x) => ({ key: `h:${x.e.key}`, text: `  ${x.e.label} · ${x.why} · ${span(x.ms)}` }))] : []),
            ...(l.stops.n ? [{ key: 'stops', text: `Stops: ${l.stops.n}, ${span(l.stops.ms)}` }, ...l.stops.items.map((x) => ({ key: `s:${x.e.key}`, text: `  ${x.e.label} · ${span(x.ms)}` }))] : []),
          ]
        : [],
    );

    // repeats: gates per worktree and day, the ones over the limit first
    const daysOfHistory = dailyOf(state.machines)?.days ?? [];
    const rep = gateRepeats(entries, daysOfHistory);
    repeats.set(
      rep.rows.slice(0, 12).map((r) => ({ key: `${r.day}:${r.worktree}`, text: `${r.day} · ${r.worktree}: ${r.n} ${r.n === 1 ? 'gate' : 'gates'}${r.flagged ? ` (more than ${GATE_REPEAT_LIMIT}: a repeat)` : ''}${r.source === 'journal' ? ' · from the journal' : ''}`, tone: r.flagged ? 'orange' : '' })),
      rep.flagged.length ? `Gates per branch and day · ${rep.flagged.length} over ${GATE_REPEAT_LIMIT}` : 'Gates per branch and day',
    );

    // the desktop: what ran on the dispatching machine and what the producer said about it
    const d = desktopUse(entries);
    desk.set(
      d.n
        ? [
            { key: 'n', text: `${d.n} ${d.n === 1 ? 'job' : 'jobs'} ran on the dispatching machine: ${d.backed} backed by an estimate over ${desktopWaitWords()}, ${d.short} with an estimate of ${desktopWaitWords()} or less${d.unknown ? `, ${d.unknown} without an estimate` : ''}${d.asked ? `, ${d.asked} asked for (-Local)` : ''}`, tone: d.short ? 'orange' : '' },
            ...d.items.slice(0, 6).map((x) => ({ key: x.e.key, text: `  ${x.e.label} · ${placementWords(x.e) || 'no reason or estimate in the journal'}`, tone: x.verdict === 'short' ? 'orange' : '' })),
          ]
        : [],
    );

    // the step a running gate is in (from the progress-log collector, through the row the gate is linked to)
    const running = runsOf(state).filter((r) => isLiveEntry(r.e) && !r.gone && r.e.state === 'running' && (isGroup(r.e) || /^gate/i.test(r.e.class || '')));
    gates.set(running.map((r) => ({ key: r.e.key, text: `${r.e.label} · ${r.j.progress?.label || 'step not known (no progress-log on its machine)'}` })));

    // days of history.csv
    const hist = dailyOf(state.machines);
    daily.set(
      hist
        ? hist.days.length
          ? [
              ...hist.days.slice(0, 14).map((x) => ({ key: x.day, text: `${x.day} · ${dayLine(x)}${Object.keys(x.byMachine).length ? ` · ${Object.entries(x.byMachine).map(([k, v]) => `${nameOf(k)} ${duration(v.sec)}`).join(', ')}` : ''}` })),
              ...(hist.truncated ? [{ key: 'covers', text: `The file goes further back than the lines read: ${hist.covers} ${hist.covers === 1 ? 'day' : 'days'} here, the oldest day is left out (raise \`rows\` to read more)`, tone: 'orange' }] : []),
            ]
          : [{ key: 'none', text: hist.missing ? 'history.csv not found' : 'history.csv has no rows' }]
        : [{ key: 'off', text: 'Add the job-history collector to the machine that runs the scheduler for daily totals (docs/job-journal.md).' }],
    );

    gaps.set(producerGaps(entries).map((g) => ({ key: g.id, text: g.what })));
  }

  return { el, update };
}
