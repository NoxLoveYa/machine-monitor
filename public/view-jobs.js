// The Jobs pane (the "Job split" row): did the scheduler split the jobs the way you want it to? Filters (machine, class, project,
// outcome, text; kept in the address), the busy time of each machine cut by class, the by-class table ("ran on the preferred machine
// 34 of 36"), the queue with its reasons, and the history of the last 100. Every number is text; the bars only repeat it. On a narrow
// pane the table's rows become two-line cards (CSS: the cells carry their labels). The filters apply to the queue and the history;
// the figures are those of the whole window, so "does it split like I want" never depends on what is filtered.

import { h, setAttr, setData, setHidden, setText, setVar, syncList } from './dom.js';
import { duration } from './format.js';
import { block, headIcon } from './detail-parts.js';
import { facetsOf, filterActive, filterEntries, hasSource, isGroup, isLiveEntry, NO_FILTER, nowhereWords, OUTCOME_FILTERS, sourceNotes, splitSentence, statsOf, waitWords, windowOf } from './journal-model.js';
import { nameOfIn, runRow } from './list-model.js';
import { createRow, updateRow } from './list-row.js';
import { runsOf } from './model.js';
import { countedEntries, waitFigures, waitLine } from './steer-model.js';
import { mountSteer } from './view-steer.js';

const HISTORY_LIMIT = 100;
const CHART_COLOURS = 6; // data-c 1..6 in the stylesheet

const OUTCOME_LABEL = { ok: 'ok', failed: 'failed', infra: 'infra', stopped: 'stopped' };
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

// A segmented control: buttons with aria-pressed, one pressed. `options`: [{ value, label }].
function segmented(label, onPick) {
  const el = h('div', { class: 'seg', role: 'group', 'aria-label': label });
  return {
    el,
    set(options, value) {
      syncList(
        el,
        options,
        (o) => o.value || '*',
        (o) => {
          const b = h('button', { class: 'jchip', type: 'button' });
          b.addEventListener('click', () => onPick(b.parts.value));
          b.parts = { value: o.value };
          return b;
        },
        (b, o) => {
          b.parts.value = o.value;
          setText(b, o.label);
          setAttr(b, 'aria-pressed', o.value === value ? 'true' : 'false');
        },
      );
    },
  };
}

// A labelled <select>: the options are rebuilt only when they change.
function selector(label, onPick) {
  const select = h('select', { class: 'jsel', 'aria-label': label });
  select.addEventListener('change', () => onPick(select.value));
  const el = h('label', { class: 'jfield' }, h('span', { class: 'jl-label', text: label }), select);
  return {
    el,
    set(allLabel, values, value) {
      const list = value && !values.includes(value) ? [...values, value] : values;
      const sig = JSON.stringify([allLabel, list]);
      if (select.sig !== sig) {
        select.sig = sig;
        select.replaceChildren(h('option', { value: '', text: allLabel }), ...list.map((v) => h('option', { value: v, text: v })));
      }
      if (select.value !== value) select.value = value;
    },
  };
}

// The median alone hid the tail (a median of 3 s beside 8,867 s lost): the total, the p90 and the count of long waits are beside it.
const COLUMNS = ['Class', 'Preferred', 'Ran there', 'Elsewhere', 'Fallbacks', 'Failures', 'Median wait', 'Total wait', 'p90 wait', 'Over 5m'];

// host: { select(row, event), setJobsFilter(patch) }.
export function mountJobs(host) {
  const head = headIcon();
  head.set('queue', 'neutral');
  const title = h('h2', { text: 'Job split' });
  const crumbs = h('p', { class: 'crumbs' });
  const pill = h('span', { class: 'pill', 'data-tone': 'neutral' });

  // no collector: how to add one
  const howto = block('No job journal connected', h('p', { class: 'muted', text: 'A scheduler that starts builds and tests on several machines can write one small file per job. Add the job-journal collector to the machine that runs it, and this page shows where each job ran, why, and how the jobs split over the machines.' }), h('pre', { class: 'code', text: '{ "id": "job-journal", "options": { "dir": "~/jobs/journal" } }' }), h('p', { class: 'muted', text: 'The file format and the options are in docs/job-journal.md.' }));

  // filters
  const machineChips = segmented('Machine', (value) => host.setJobsFilter({ m: value }));
  const classSelect = selector('Class', (value) => host.setJobsFilter({ c: value }));
  const projectSelect = selector('Project', (value) => host.setJobsFilter({ p: value }));
  const outcomeChips = segmented('Outcome', (value) => host.setJobsFilter({ o: value }));
  const search = h('input', { class: 'jq', type: 'search', maxlength: '80', placeholder: 'Label, machine, run id', 'aria-label': 'Search the jobs', autocomplete: 'off', spellcheck: 'false' });
  search.addEventListener('input', () => host.setJobsFilter({ q: search.value }));
  const selects = h('div', { class: 'jsels' }, classSelect.el, projectSelect.el, h('label', { class: 'jfield jfind' }, h('span', { class: 'jl-label', text: 'Search' }), search));
  const filters = h('div', { class: 'jf', role: 'search', 'aria-label': 'Filter the jobs' }, machineChips.el, outcomeChips.el, selects);
  // what the reader left out of this view: files it skipped, a read that stopped at its time budget
  const sourceNote = h('p', { class: 'muted jnote jsrc', role: 'status', hidden: true });

  // the split: one card per machine
  const splitList = h('div', { class: 'jsplit', role: 'list', 'aria-label': 'Jobs per machine' });
  const splitBlock = block('Split', splitList);
  const splitNote = h('p', { class: 'muted jnote' });
  splitBlock.el.append(splitNote);

  // by class
  const tableHead = h('div', { class: 'jrow jhead', role: 'row' }, ...COLUMNS.map((c) => h('div', { role: 'columnheader', text: c })));
  const tableBody = h('div', { class: 'jbody', role: 'rowgroup' });
  const table = h('div', { class: 'jt', role: 'table', 'aria-label': 'Jobs by class' }, tableHead, tableBody);
  const classBlock = block('By class', table);

  // the queue and the history
  const queueList = h('div', { class: 'jl', role: 'list', 'aria-label': 'Waiting jobs' });
  const queueEmpty = h('p', { class: 'muted', text: 'Nothing is waiting.' });
  const queueBlock = block('Queue', queueList, queueEmpty);
  const historyList = h('div', { class: 'jl', role: 'list', 'aria-label': 'Job history' });
  const clear = h('button', { class: 'link', type: 'button', text: 'Clear the filters' });
  clear.addEventListener('click', () => host.setJobsFilter({ ...NO_FILTER }));
  const noMatch = h('p', { class: 'muted jempty' });
  const emptyBox = h('div', { class: 'jempty-box' }, noMatch, clear);
  const historyBlock = block('History', historyList, emptyBox);

  const steer = mountSteer();

  const el = h('div', { class: 'dv jobs' }, h('div', { class: 'd-head' }, head.el, h('div', { class: 'hx' }, title, crumbs), pill), howto.el, filters, sourceNote, steer.el, splitBlock.el, classBlock.el, queueBlock.el, historyBlock.el);

  const create = () => createRow(host, { inPane: true });
  const refresh = (rowEl, r) => updateRow(rowEl, r, false);

  function updateSplit(stats, nameOf, waits) {
    const machines = Object.entries(stats.machines)
      .filter(([, m]) => m.jobs > 0 || m.busyMs > 0)
      .sort((a, b) => b[1].jobs - a[1].jobs || b[1].busyMs - a[1].busyMs || (a[0] < b[0] ? -1 : 1));
    const maxBusy = Math.max(1, ...machines.map(([, m]) => m.busyMs));
    const classOrder = [...new Set(machines.flatMap(([, m]) => Object.keys(m.byClass)))].sort(); // one colour per class on every machine
    syncList(
      splitList,
      machines.map(([key, m]) => ({ key, m })),
      (x) => x.key,
      () => {
        const name = h('b', { class: 'nm' });
        const total = h('span', { class: 'jn' });
        const bar = h('div', { class: 'jbar', 'aria-hidden': 'true' });
        const legend = h('p', { class: 'jleg' });
        const figures = h('p', { class: 'jfig' });
        const item = h('div', { class: 'jm', role: 'listitem' }, h('div', { class: 'jm-h' }, name, total), bar, legend, figures);
        item.parts = { name, total, bar, legend, figures };
        return item;
      },
      (item, { key, m }) => {
        const p = item.parts;
        setText(p.name, nameOf(key));
        setText(p.total, `${plural(m.jobs, 'job')} · ${duration(m.busyMs / 1000) || '0s'} busy`);
        const classes = Object.entries(m.byClass).filter(([, ms]) => ms > 0).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
        // The bar is layers, each one scaled (a transform: it glides on the compositor) to where its class ends; the longest end is the
        // bottom layer, so what shows of each is its own part. The widths are relative to the busiest machine, so the bars compare.
        let upTo = 0;
        const layers = classes.map(([c, ms]) => ({ c, end: (upTo += ms) / maxBusy })).reverse();
        syncList(
          p.bar,
          layers,
          (s) => s.c,
          () => h('i'),
          (seg, s) => {
            setVar(seg, '--p', String(Math.round(Math.min(1, s.end) * 1000) / 1000));
            setData(seg, 'c', (classOrder.indexOf(s.c) % CHART_COLOURS) + 1);
          },
        );
        // the legend: a dot in the bar's colour before each class name; the words and the time are the information, the dot repeats it
        const legend = classes.length ? classes.map(([c, ms], i) => ({ c, text: `${c} ${duration(ms / 1000)}${i < classes.length - 1 ? ' · ' : ''}`, n: (classOrder.indexOf(c) % CHART_COLOURS) + 1 })) : [{ c: '', text: 'no finished attempt yet', n: 0 }];
        syncList(
          p.legend,
          legend,
          (x) => x.c || '*',
          () => {
            const dot = h('i', { class: 'jdot', 'aria-hidden': 'true' });
            const text = h('span');
            const item = h('span', { class: 'jli' }, dot, text);
            item.parts = { dot, text };
            return item;
          },
          (item, x) => {
            setHidden(item.parts.dot, x.n === 0);
            if (x.n) setData(item.parts.dot, 'c', x.n);
            setText(item.parts.text, x.text);
          },
        );
        const infra = m.infraMs ? `${duration(m.infraMs / 1000)} lost to infra` : '';
        const waited = waitLine(waits.machines[key]);
        setText(p.figures, [`${m.fallbacks} fallback`, `${m.owner} -Local`, `${m.failures} failed`, `${m.infra} infra`, infra, waited ? `waited ${waited}` : ''].filter(Boolean).join(' · '));
      },
    );
    // what is in no machine's count comes first ("3 jobs ran nowhere (infra) · 4 gates"), then how to read the figures
    const outside = nowhereWords(stats);
    setText(splitNote, [outside ? `${outside}.` : '', machines.length ? 'Busy time is the sum of the attempts that ended, infra attempts included. Bars compare the machines.' : 'No job has run on a machine yet.', 'The figures are the whole window; the filters narrow the queue and the history.'].filter(Boolean).join(' '));
  }

  function updateClasses(stats, nameOf, waits) {
    const rows = Object.entries(stats.classes).sort((a, b) => b[1].total - a[1].total || (a[0] < b[0] ? -1 : 1));
    setHidden(classBlock.el, rows.length === 0);
    syncList(
      tableBody,
      rows.map(([name, c]) => ({ name, c })),
      (r) => r.name,
      () => {
        const cells = COLUMNS.map((label) => h('div', { role: 'cell', 'data-label': label }));
        const row = h('div', { class: 'jrow', role: 'row' }, ...cells);
        row.parts = { cells };
        return row;
      },
      (row, { name, c }) => {
        const elsewhere = Object.entries(c.elsewhere).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).map(([k, n]) => `${nameOf(k)} ${n}`).join(' · ');
        const wf = waits.classes[name];
        const values = [name, c.preferred ? nameOf(c.preferred) : '—', `${c.ranThere} of ${c.total}${c.nowhere ? ` · ${c.nowhere} never ran` : ''}`, elsewhere || 'none', String(c.fallbacks), String(c.failures), c.medianWaitMs === null ? '—' : duration(c.medianWaitMs / 1000) || '0s', wf?.n ? duration(wf.totalMs / 1000) || '0s' : '—', wf?.p90Ms != null ? duration(wf.p90Ms / 1000) || '0s' : '—', wf?.n ? String(wf.slow) : '—']; // fewer than 5 waits: no p90 (steer-model.js P90_MIN_JOBS)
        values.forEach((v, i) => setText(row.parts.cells[i], v));
        setData(row.parts.cells[2], 'weak', c.ranThere < c.total ? '' : null); // less than all of them ran on the preferred machine: the line to look at
        setData(row.parts.cells[9], 'weak', wf?.slow ? '' : null); // jobs that waited over 5 minutes: the other line to look at
      },
    );
  }

  function update(data, ctx) {
    const { state, now } = ctx;
    const f = ctx.jobsFilter || NO_FILTER;
    const source = hasSource(state);
    const nameOf = nameOfIn(state);
    const entries = state.journal.entries;
    const stats = statsOf(entries);
    const win = windowOf(entries);

    setHidden(howto.el, source);
    for (const part of [filters, splitBlock.el, queueBlock.el, historyBlock.el]) setHidden(part, !source);
    setText(crumbs, source ? splitSentence(stats, nameOf) : 'Where each job ran, and why.');
    setText(pill, source ? plural(win.finished.length, 'finished job') : 'no journal');
    const notes = sourceNotes(state.journal.sources, state.machines);
    setText(sourceNote, notes.join(' '));
    setHidden(sourceNote, !source || notes.length === 0);
    if (!source) {
      setHidden(classBlock.el, true);
      return;
    }

    const facets = facetsOf(win.all);
    machineChips.set([{ value: '', label: 'All' }, ...(f.m && !facets.machines.includes(f.m) ? [f.m, ...facets.machines] : facets.machines).map((m) => ({ value: m, label: nameOf(m) }))], f.m);
    outcomeChips.set([{ value: '', label: 'Any outcome' }, ...OUTCOME_FILTERS.map((o) => ({ value: o, label: OUTCOME_LABEL[o] }))], f.o);
    classSelect.set('All classes', facets.classes, f.c);
    projectSelect.set('All projects', facets.projects, f.p);
    if (search.value !== f.q) search.value = f.q;

    const waits = waitFigures(countedEntries(state), now);
    updateSplit(stats, nameOf, waits);
    updateClasses(stats, nameOf, waits);
    steer.update(state, now);

    // the queue and the history: the runs of the window, filtered
    const byEntry = new Map(runsOf(state).map((r) => [r.e, r]));
    const shown = filterEntries(win.all, f, nameOf);
    const waiting = shown.filter((e) => isLiveEntry(e) && e.state !== 'running');
    const history = shown.filter((e) => !waiting.includes(e));
    const running = history.filter(isLiveEntry);
    const done = history.filter((e) => !isLiveEntry(e));
    // the whole wait in a queue row: "2 of 3 · Laptop busy flag · Mac slot taken"
    const queueRows = waiting.map((e) => runRow('queue', state, byEntry.get(e), now, [isGroup(e) ? 'gate' : '', e.class, waitWords(e, nameOf, now)].filter(Boolean).join(' · ')));
    const historyRows = [...running, ...done].slice(0, HISTORY_LIMIT + running.length).map((e) => runRow('jobs', state, byEntry.get(e), now));
    syncList(queueList, queueRows, (r) => r.key, create, refresh);
    setHidden(queueEmpty, queueRows.length > 0);
    setText(queueEmpty, filterActive(f) ? 'Nothing waiting matches the filters.' : 'Nothing is waiting.');
    setText(queueBlock.heading, queueRows.length ? `Queue · ${queueRows.length}` : 'Queue');
    syncList(historyList, historyRows, (r) => r.key, create, refresh);
    const total = win.all.length;
    const inHistory = win.all.filter((e) => !(isLiveEntry(e) && e.state !== 'running')).length; // what the queue does not hold
    setText(historyBlock.heading, filterActive(f) ? `History · ${historyRows.length} of ${inHistory}` : `History · ${historyRows.length}`);
    setHidden(emptyBox, historyRows.length > 0);
    setText(noMatch, total === 0 ? 'No jobs recorded yet.' : filterActive(f) ? `No job matches ${describe(f, nameOf)}.` : 'No finished job yet.');
    setHidden(clear, !filterActive(f) || total === 0);
  }

  return { el, update };
}

// "machine Laptop, class win-run, outcome failed, text “core”": what the filters say, for an empty result.
function describe(f, nameOf) {
  return [f.m ? `machine ${nameOf(f.m)}` : '', f.c ? `class ${f.c}` : '', f.p ? `project ${f.p}` : '', f.o ? `outcome ${f.o}` : '', f.q ? `text “${f.q}”` : ''].filter(Boolean).join(', ');
}
