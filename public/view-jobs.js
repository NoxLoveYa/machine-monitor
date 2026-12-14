// The Jobs pane: did the scheduler split the jobs the way you want it to? Four tabs (t in the address): Queue (the live jobs, with their
// wait reasons), History (the newest 100 finished), Split (the busy time of each machine cut by class, the by-class table "ran on the
// preferred machine 34 of 36") and Steering (view-steer.js). Queue and History have a toolbar: filters (state, machine, outcome, branch,
// class, project, wave, text), a sort and a group, all kept in the address; "Save view" keeps them in this browser. Every number is text;
// the bars only repeat it. On a narrow pane the table's rows become two-line cards (CSS: the cells carry their labels). The filters
// apply to the queue and the history; the figures of Split and Steering are those of the whole window, so "does it split like I want"
// never depends on what is filtered.

import { h, setAttr, setData, setHidden, setText, setVar, syncList } from './dom.js';
import { coarse, duration } from './format.js';
import { block, headIcon } from './detail-parts.js';
import { facetsOf, filterActive, filterEntries, fixedSinceOf, groupEntries, hasSource, isGone, isGroup, isLiveEntry, JOBS_TABS, NO_FILTER, NO_JOBS, nowhereWords, OUTCOME_FILTERS, sortEntries, sourceNotes, splitSentence, statsOf, waitWords, windowOf } from './journal-model.js';
import { nameOfIn, runRow } from './list-model.js';
import { createRow, updateRow } from './list-row.js';
import { runsOf } from './model.js';
import { countedEntries, waitFigures, waitLine } from './steer-model.js';
import { savedViewText } from './url.js';
import { mountSteer } from './view-steer.js';

const CHART_COLOURS = 6; // data-c 1..6 in the stylesheet

const TAB_LABEL = { queue: 'Queue', history: 'History', split: 'Split', steering: 'Steering' };
// The states of each tab: the Queue holds live jobs and the History finished ones, so each shows only the chips that can match there, and
// a state of the other tab (kept in the address) counts as none.
const STATE_CHIPS = {
  queue: [{ value: '', label: 'All' }, { value: 'running', label: 'Running' }, { value: 'waiting', label: 'Waiting' }],
  history: [{ value: '', label: 'All' }, { value: 'failed', label: 'Failed' }, { value: 'done', label: 'Done' }],
};
const stateOf = (f, tab) => (STATE_CHIPS[tab].some((c) => c.value && c.value === f.st) ? f.st : '');
const SORT_OPTIONS = [{ value: 'default', label: 'Default' }, { value: 'newest', label: 'Newest' }, { value: 'wait', label: 'Longest wait' }, { value: 'duration', label: 'Longest run' }, { value: 'machine', label: 'Machine' }, { value: 'branch', label: 'Branch' }, { value: 'class', label: 'Class' }];
const GROUP_OPTIONS = [{ value: 'none', label: 'None' }, { value: 'machine', label: 'Machine' }, { value: 'branch', label: 'Branch' }, { value: 'class', label: 'Class' }, { value: 'state', label: 'State' }];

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

// A labelled <select>: its options follow the values by key, so an open list keeps its elements (and the choice) across a poll.
function selector(label, onPick) {
  const select = h('select', { class: 'jsel', 'aria-label': label });
  select.addEventListener('change', () => onPick(select.value));
  const el = h('label', { class: 'jfield' }, h('span', { class: 'jl-label', text: label }), select);
  return {
    el,
    set(allLabel, values, value) {
      const list = value && !values.includes(value) ? [...values, value] : values;
      syncList(select, [{ value: '', text: allLabel }, ...list.map((v) => ({ value: v, text: v }))], (o) => `o:${o.value}`, (o) => h('option', { value: o.value }), (option, o) => setText(option, o.text));
      if (select.value !== value) select.value = value;
    },
  };
}

// A labelled <select> of fixed options [{ value, label }], built once.
function choice(label, options, onPick) {
  const select = h('select', { class: 'jsel', 'aria-label': label }, ...options.map((o) => h('option', { value: o.value, text: o.label })));
  select.addEventListener('change', () => onPick(select.value));
  return {
    el: h('label', { class: 'jfield' }, h('span', { class: 'jl-label', text: label }), select),
    set(value) {
      if (select.value !== value) select.value = value;
    },
  };
}

const tabId = (t) => `jtab-${t}`;
const panelId = (t) => `jpanel-${t}`;

// The tabs of the pane: buttons with aria-selected, one selected (roving tabindex). `labels` are text, set on each update. The arrow keys
// move to the previous or next tab (and wrap), Home and End to the first and last; the new tab gets the focus.
function tabs(onPick) {
  const buttons = JOBS_TABS.map((t) => {
    const b = h('button', { class: 'jtab', type: 'button', role: 'tab', id: tabId(t), 'aria-controls': panelId(t) });
    b.addEventListener('click', () => onPick(t));
    return b;
  });
  const el = h('div', { class: 'jtabs', role: 'tablist', 'aria-label': 'Jobs' }, ...buttons);
  el.addEventListener('keydown', (e) => {
    const from = buttons.indexOf(e.target);
    if (from < 0 || e.ctrlKey || e.altKey || e.metaKey || e.shiftKey) return;
    const n = buttons.length;
    const to = { ArrowRight: (from + 1) % n, ArrowLeft: (from + n - 1) % n, Home: 0, End: n - 1 }[e.key];
    if (to === undefined) return;
    e.preventDefault();
    onPick(JOBS_TABS[to]); // the pane draws at once; the button stays in the tab bar, so the focus can go to it
    buttons[to].focus();
  });
  return {
    el,
    set(current, labels) {
      JOBS_TABS.forEach((t, i) => {
        setText(buttons[i], labels[t]);
        setAttr(buttons[i], 'aria-selected', t === current ? 'true' : 'false');
        setAttr(buttons[i], 'tabindex', t === current ? '0' : '-1');
      });
    },
  };
}

// The jobs of a tab, in groups: one header and one list per group (no header when the pane is not grouped).
// `set(groups, label)`: groups are [{ id, label, figures, rows }], rows as runRow gives them.
function groupedList(host, ariaLabel) {
  const el = h('div', { class: 'jgroups' });
  const create = () => createRow(host, { inPane: true });
  const refresh = (rowEl, r) => updateRow(rowEl, r, false);
  return {
    el,
    set(groups, grouped) {
      syncList(
        el,
        groups,
        (g) => `g:${g.id || '*'}`,
        () => {
          const name = h('span', { class: 'jgn' });
          const figures = h('span', { class: 'jgf' });
          const head = h('h4', { class: 'jgh' }, name, figures);
          const list = h('div', { class: 'jl', role: 'list' });
          const group = h('div', { class: 'jgroup' }, head, list);
          group.parts = { head, name, figures, list };
          return group;
        },
        (group, g) => {
          const p = group.parts;
          setHidden(p.head, !grouped);
          setText(p.name, g.label);
          setText(p.figures, g.figures);
          setAttr(p.list, 'aria-label', grouped ? `${ariaLabel}: ${g.label}` : ariaLabel);
          syncList(p.list, g.rows, (r) => r.key, create, refresh);
        },
      );
    },
  };
}

// The median alone hid the tail (a median of 3 s beside 8,867 s lost): the total, the p90 and the count of long waits are beside it.
const COLUMNS = ['Class', 'Preferred', 'Ran there', 'Elsewhere', 'Fallbacks', 'Failures', 'Median wait', 'Total wait', 'p90 wait', 'Over 5m'];

// host: { select(row, event), setJobsFilter(patch), saveJobsView(), resetJobsView() }.
export function mountJobs(host) {
  const head = headIcon();
  head.set('queue', 'neutral');
  const title = h('h2', { text: 'Jobs' });
  const crumbs = h('p', { class: 'crumbs' });
  const pill = h('span', { class: 'pill', 'data-tone': 'neutral' });
  const saveView = h('button', { class: 'link jsave', type: 'button', text: 'Save view' });
  saveView.addEventListener('click', () => host.saveJobsView());
  const resetView = h('button', { class: 'link jreset', type: 'button', text: 'Reset' });
  resetView.addEventListener('click', () => host.resetJobsView());
  const actions = h('div', { class: 'jacts' }, saveView, resetView);

  // no collector: how to add one
  const howto = block('No job journal connected', h('p', { class: 'muted', text: 'A scheduler that starts builds and tests on several machines can write one small file per job. Add the job-journal collector to the machine that runs it, and this page shows where each job ran, why, and how the jobs split over the machines.' }), h('pre', { class: 'code', text: '{ "id": "job-journal", "options": { "dir": "~/jobs/journal" } }' }), h('p', { class: 'muted', text: 'The file format and the options are in docs/job-journal.md.' }));

  // tabs
  const tabBar = tabs((t) => host.setJobsFilter({ t }));

  // the toolbar of Queue and History: state, machine and outcome chips; branch, class, project and wave selects; sort, group and search
  const stateChips = segmented('State', (value) => host.setJobsFilter({ st: value }));
  const machineChips = segmented('Machine', (value) => host.setJobsFilter({ m: value }));
  const outcomeChips = segmented('Outcome', (value) => host.setJobsFilter({ o: value }));
  const branchSelect = selector('Branch', (value) => host.setJobsFilter({ b: value }));
  const classSelect = selector('Class', (value) => host.setJobsFilter({ c: value }));
  const projectSelect = selector('Project', (value) => host.setJobsFilter({ p: value }));
  const waveSelect = selector('Wave', (value) => host.setJobsFilter({ w: value }));
  const sortSelect = choice('Sort', SORT_OPTIONS, (value) => host.setJobsFilter({ s: value }));
  const groupSelect = choice('Group', GROUP_OPTIONS, (value) => host.setJobsFilter({ g: value }));
  const search = h('input', { class: 'jq', type: 'search', maxlength: '80', placeholder: 'Label, machine, run id', 'aria-label': 'Search the jobs', autocomplete: 'off', spellcheck: 'false' });
  search.addEventListener('input', () => host.setJobsFilter({ q: search.value }));
  const selects = h('div', { class: 'jsels' }, branchSelect.el, classSelect.el, projectSelect.el, waveSelect.el, sortSelect.el, groupSelect.el, h('label', { class: 'jfield jfind' }, h('span', { class: 'jl-label', text: 'Search' }), search));
  const filters = h('div', { class: 'jf', role: 'search', 'aria-label': 'Filter the jobs' }, stateChips.el, machineChips.el, outcomeChips.el, selects);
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
  const panel = (t, ...kids) => h('div', { class: 'jpanel', role: 'tabpanel', id: panelId(t), 'aria-label': TAB_LABEL[t], 'aria-labelledby': tabId(t) }, ...kids);
  const splitPanel = panel('split', splitBlock.el, classBlock.el);

  // the queue: the live jobs; apart from them (greyed) the ones whose dispatcher is gone
  const queueList = groupedList(host, 'Live jobs');
  const queueFigures = h('p', { class: 'muted jnote jqfig' });
  const queueEmpty = emptyBox(host);
  const goneList = h('div', { class: 'jl', role: 'list', 'aria-label': 'Dispatcher gone' });
  const goneBlock = block('Dispatcher gone (will be closed)', goneList);
  setData(goneBlock.el, 'gone', '');
  const queuePanel = panel('queue', queueFigures, queueList.el, queueEmpty.el, goneBlock.el);

  // the history
  const historyList = groupedList(host, 'Job history');
  const historyEmpty = emptyBox(host);
  const historyPanel = panel('history', historyList.el, historyEmpty.el);

  // steering
  const steer = mountSteer();
  const steerPanel = panel('steering', steer.el);

  const panels = { queue: queuePanel, history: historyPanel, split: splitPanel, steering: steerPanel };
  const el = h('div', { class: 'dv jobs' }, h('div', { class: 'd-head' }, head.el, h('div', { class: 'hx' }, title, crumbs), actions, pill), howto.el, tabBar.el, filters, sourceNote, queuePanel, historyPanel, splitPanel, steerPanel);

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
    const f = { ...NO_JOBS, ...ctx.jobsFilter };
    const tab = JOBS_TABS.includes(f.t) ? f.t : 'queue';
    const source = hasSource(state);
    const nameOf = nameOfIn(state);
    const entries = state.journal.entries;
    const stats = statsOf(entries);
    const win = windowOf(entries);

    setHidden(howto.el, source);
    setHidden(tabBar.el, !source);
    setHidden(actions, !source);
    setText(crumbs, source ? splitSentence(stats, nameOf) : 'Where each job ran, and why.');
    const liveNow = win.live.filter((e) => !isGone(e)).length; // a job whose dispatcher is gone is not live: it is counted apart
    const lost = win.live.length - liveNow;
    setText(pill, source ? `${win.finished.length} finished + ${liveNow} live${lost ? ` · ${lost} dispatcher gone` : ''}` : 'no journal');
    const notes = sourceNotes(state.journal.sources, state.machines);
    setText(sourceNote, notes.join(' '));
    setHidden(sourceNote, !source || notes.length === 0);
    for (const [name, panel] of Object.entries(panels)) setHidden(panel, !source || name !== tab);
    if (!source) {
      setHidden(filters, true);
      return;
    }

    // what each tab holds, under the filters: the live jobs (the outcome chips are the History's), and the finished ones
    const fixed = fixedSinceOf(entries);
    // the filters of each tab: the outcome chips are the History's, and a state is the tab's own (stateOf)
    const queueFilter = { ...f, o: '', st: stateOf(f, 'queue') };
    const historyFilter = { ...f, st: stateOf(f, 'history') };
    const live = filterEntries(win.all, queueFilter, nameOf, fixed);
    const gone = live.filter(isGone);
    const queued = live.filter((e) => isLiveEntry(e) && !isGone(e));
    const past = filterEntries(win.all, historyFilter, nameOf, fixed).filter((e) => !isLiveEntry(e));
    const labels = { queue: `Queue ${queued.length}`, history: `History ${past.length}`, split: 'Split', steering: 'Steering' };
    tabBar.set(tab, labels);

    // the toolbar: Queue and History only
    const toolbar = tab === 'queue' || tab === 'history';
    setHidden(filters, !toolbar);
    const facets = facetsOf(win.all);
    const stateTab = tab === 'history' ? 'history' : 'queue';
    stateChips.set(STATE_CHIPS[stateTab], stateOf(f, stateTab));
    machineChips.set([{ value: '', label: 'All' }, ...(f.m && !facets.machines.includes(f.m) ? [f.m, ...facets.machines] : facets.machines).map((m) => ({ value: m, label: nameOf(m) }))], f.m);
    outcomeChips.set([{ value: '', label: 'Any outcome' }, ...OUTCOME_FILTERS.map((o) => ({ value: o, label: OUTCOME_LABEL[o] }))], f.o);
    setHidden(outcomeChips.el, tab !== 'history');
    branchSelect.set('All branches', facets.branches, f.b);
    classSelect.set('All classes', facets.classes, f.c);
    projectSelect.set('All projects', facets.projects, f.p);
    setHidden(waveSelect.el, facets.waves.length === 0 && !f.w); // the journal has waves only when a producer writes them
    waveSelect.set('All waves', facets.waves, f.w);
    sortSelect.set(f.s || 'default');
    groupSelect.set(f.g || 'none');
    if (search.value !== f.q) search.value = f.q;

    // Save view says whether this view is the saved one, and has nothing to save while nothing is set (the default sort and no group
    // are "nothing", as in savedViewText); Reset is always there
    const unset = savedViewText(f) === '{}';
    const same = !unset && Boolean(ctx.jobsSaved) && savedViewText(ctx.jobsSaved) === savedViewText(f);
    setText(saveView, same ? 'View saved' : 'Save view');
    setAttr(saveView, 'aria-disabled', same ? 'true' : null);
    setAttr(saveView, 'disabled', unset ? true : null);

    if (tab === 'split') {
      const waits = waitFigures(countedEntries(state), now);
      updateSplit(stats, nameOf, waits);
      updateClasses(stats, nameOf, waits);
      return;
    }
    if (tab === 'steering') {
      steer.update(state, now);
      return;
    }

    const byEntry = new Map(runsOf(state).map((r) => [r.e, r]));
    const sort = f.s === 'default' ? '' : f.s;
    const grouped = Boolean(f.g) && f.g !== 'none';
    // a list in the sort's order, cut into groups; a group header says how many jobs it holds and its wait p90
    const groupsOf = (list, rowOf) =>
      groupEntries(sortEntries(list, sort, { now, nameOf }), f.g, nameOf, fixed).map((g) => ({ id: g.id, label: g.label, figures: groupFigures(g.entries, now), rows: g.entries.map((e) => rowOf(e)) }));
    const active = filterActive(tab === 'queue' ? queueFilter : historyFilter);

    if (tab === 'queue') {
      // the whole wait in a row: "2 of 3 · Laptop busy flag · Mac slot taken"
      const row = (e) => (e.state === 'running' ? runRow('jobs', state, byEntry.get(e), now) : runRow('queue', state, byEntry.get(e), now, [isGroup(e) ? 'gate' : '', e.class, waitWords(e, nameOf, now)].filter(Boolean).join(' · ')));
      queueList.set(groupsOf(queued, row), grouped);
      queueEmpty.set(queued.length || gone.length ? '' : win.all.length === 0 ? 'No jobs recorded yet.' : active ? `No live job matches ${describe(queueFilter, nameOf)}.` : 'No job is running or waiting.', active);
      const waitingNow = waitLine(waitFigures(queued.filter((e) => e.state !== 'running'), now).all);
      setText(queueFigures, waitingNow ? `Waiting: ${waitingNow}` : '');
      setHidden(queueFigures, !waitingNow);
      // the entries whose dispatcher is gone: greyed, apart, never a running or waiting job in a filter, a group or a count
      const goneRows = sortEntries(gone, 'newest', { now, nameOf }).map((e) => runRow('gone', state, byEntry.get(e), now));
      setHidden(goneBlock.el, goneRows.length === 0);
      syncList(goneList, goneRows, (r) => r.key, create, refresh);
    } else {
      historyList.set(groupsOf(past, (e) => runRow('jobs', state, byEntry.get(e), now)), grouped);
      const total = win.finished.length;
      historyEmpty.set(past.length ? '' : total === 0 ? 'No jobs recorded yet.' : active ? `No job matches ${describe(historyFilter, nameOf)}.` : 'No finished job yet.', active && total > 0);
    }
  }
  return { el, update };
}

// "7 jobs · wait p90 6m": what a group header says besides its name (the p90 needs 5 waits: under that, the count only).
function groupFigures(entries, now) {
  const jobs = entries.filter((e) => !isGroup(e)).length;
  const gates = entries.length - jobs;
  const w = waitFigures(entries, now).all;
  const wait = w.p90Ms === null ? '' : `wait p90 ${coarse(w.p90Ms / 1000) || '0s'}`; // under 5 waits there is no p90 worth showing (steer-model.js P90_MIN_JOBS)
  return [jobs ? plural(jobs, 'job') : '', gates ? plural(gates, 'gate') : '', wait].filter(Boolean).join(' · ');
}

// The empty result of a tab: the words, and "Clear the filters" when filters made it empty. set('') hides it.
function emptyBox(host) {
  const clear = h('button', { class: 'link', type: 'button', text: 'Clear the filters' });
  clear.addEventListener('click', () => host.setJobsFilter({ ...NO_FILTER }));
  const text = h('p', { class: 'muted jempty' });
  const el = h('div', { class: 'jempty-box' }, text, clear);
  return {
    el,
    set(message, canClear) {
      setHidden(el, !message);
      setText(text, message);
      setHidden(clear, !canClear);
    },
  };
}

// "state failed, machine Laptop, class win-run, text “core”": what the filters say, for an empty result.
function describe(f, nameOf) {
  return [f.st ? `state ${f.st}` : '', f.m ? `machine ${nameOf(f.m)}` : '', f.b ? `branch ${f.b}` : '', f.c ? `class ${f.c}` : '', f.p ? `project ${f.p}` : '', f.w ? `wave ${f.w}` : '', f.o ? `outcome ${f.o}` : '', f.q ? `text “${f.q}”` : ''].filter(Boolean).join(', ');
}