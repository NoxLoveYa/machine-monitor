// The page: boots from the embedded state, polls /api/state, and updates the views in place. All machine data reaches the DOM as
// text (never HTML). This file only wires modules together; what the tests use is re-exported below.

import { setText, setAttr, setData, setHidden, ring } from './dom.js';
import { clockTime } from './format.js';
import { openJobs, jobKey, hashWith, readHash, toggleJob, settleOpen, openFromHash, closeAllJobs } from './url.js';
import { normalizeState, fleetOf, groupJobs, createFeed, seedEvents, mood, matchesFilter } from './model.js';
import { fade, fx, reduced, rowFxFor } from './motion.js';
import { freshMachines, mountBeams } from './beams.js';
import { mountKeys, readKeysOn, saveKeysOn, stepIndex } from './keys.js';
import { buildIndex } from './palette.js';
import { mountPalette } from './palette-ui.js';
import { mount as mountFleet } from './view-fleet.js';
import { mount as mountProjects } from './view-projects.js';
import { mount as mountMachines } from './view-machines.js';
import { mount as mountActivity } from './view-activity.js';
import { mount as mountBanner, mountWarnings } from './view-banner.js';
import { mountNoMachines } from './view-empty.js';
import { createAnnouncer } from './announce.js';

export { prune } from './dom.js';
export { duration, bytes, formatStat, formatCores } from './format.js';
export { createJob, updateJob } from './rows.js';
export { openJobs, fullValues, jobKey, fullKey, hashFor, toggleJob, settleOpen, openFromHash } from './url.js';

const POLL_MS = 2000;
const STALE_MS = 6000; // no answer for this long: "Reconnecting"
const MAX_EVENTS = 200;
const WIDE = '(min-width: 1280px)'; // the activity rail needs this much room
const NO_STATE = normalizeState({}); // what the palette indexes before the first data: the actions, views and filters

function start() {
  const $ = (id) => document.getElementById(id);
  const root = document.documentElement;
  // state: the last normalized state; seeded/events: newest first; view/filter/machine: the page settings from the address.
  // drawn: a render with data has happened (before it nothing animates); returning: the tab was hidden, the next render is silent;
  // settingsChanged: the user changed view, filter or machine, so the next render is silent too (rows that appear were not "new");
  // started: row keys of the jobs the feed saw start in the last poll (the only rows that get the sheen), used by one render.
  const app = { state: null, feed: createFeed(), lastOk: 0, events: [], seeded: [], openedAt: 0, view: '', filter: '', machine: '', polling: false, drawn: false, returning: false, settingsChanged: false, started: new Set(), shownView: '', stale: false, keysOn: readKeysOn() };

  const fleet = mountFleet($('fleet'));
  const projects = mountProjects($('view-projects'));
  const machines = mountMachines($('view-machines'));
  const activity = mountActivity($('view-activity'));
  const rail = mountActivity($('rail'), { rail: true });
  const banner = mountBanner($('banner'));
  const warnings = mountWarnings($('warns'));
  const noMachines = mountNoMachines($('empty'));
  const views = { projects, machines, activity };
  const announcer = createAnnouncer($('live'), () => document.hidden);
  const wide = typeof matchMedia === 'function' ? matchMedia(WIDE) : { matches: false };
  const beams = mountBeams(() => applyBeams(Date.now()));

  const serverNow = (t) => (app.state ? app.state.generatedAt + (t - app.lastOk) : t);
  const effectiveView = () => app.view || (app.machine ? 'machines' : app.state && app.state.projects.length > 0 ? 'projects' : 'machines');

  function readSettings() {
    const s = readHash(location.hash);
    app.view = s.view; // readHash gives '' for anything but a known value
    app.filter = s.f;
    app.machine = s.m;
  }

  // Changes the page settings, writes them into the address (no history entry; other parts such as open= stay) and redraws.
  function setSettings({ view = app.view, filter = app.filter, machine = app.machine }) {
    app.view = view;
    app.filter = filter;
    app.machine = machine;
    app.settingsChanged = true;
    try {
      history.replaceState(null, '', `${location.pathname}${location.search}${hashWith(location.hash, { view, f: filter, m: machine })}`);
    } catch {
      /* an address that cannot be changed (a sandboxed frame) only loses the reload */
    }
    render();
  }

  const extraSec = (t) => (app.state ? (serverNow(t) - app.state.generatedAt) / 1000 : 0);

  function scrollTo(el, block = 'start') {
    el.scrollIntoView({ block });
    ring(el);
  }

  function jumpToMachine(id) {
    const m = app.state && app.state.machines.find((x) => x.id === id);
    if (!m) return;
    const hidden = !matchesFilter(app.filter, { machine: m }, extraSec(Date.now()));
    setSettings({ view: 'machines', machine: id, filter: hidden ? '' : app.filter });
    const card = machines.reveal(id);
    if (card) scrollTo(card);
  }

  // A project group (the palette): the Projects tab, the group expanded, scrolled to and ringed.
  function jumpToGroup(key) {
    setSettings({ view: 'projects', machine: '' });
    let card = projects.revealGroup(key);
    if (!card && app.filter) {
      setSettings({ filter: '' });
      card = projects.revealGroup(key);
    }
    if (card) scrollTo(card);
  }

  // Opens the row of a job (the activity feed, the palette): the tab that holds it, the row open, scrolled to and focused.
  function jumpToJob(key) {
    if (!app.state) return;
    const m = app.state.machines.find((x) => key.startsWith(`${x.id}/`));
    const job = m && m.jobs.find((j) => jobKey(m.id, j.id) === key);
    if (!job) return; // a job that is gone (a stale feed entry) opens nothing and writes nothing into the address
    if (!openJobs.has(key)) toggleJob(key);
    const hidden = !matchesFilter(app.filter, { job, machine: m }, extraSec(Date.now()));
    const view = effectiveView() === 'machines' ? 'machines' : 'projects';
    setSettings({ view, machine: '', filter: hidden ? '' : app.filter });
    if (view === 'projects') projects.reveal(key);
    const row = [...document.querySelectorAll('.job')].find((el) => el.dataset.openKey === key && !el.closest('[hidden], [data-exit]'));
    if (!row) return;
    scrollTo(row, 'center');
    row.firstElementChild?.focus({ preventScroll: true });
  }

  const ctxFor = (t) => ({ now: serverNow(t), state: app.state, filter: app.filter, view: effectiveView(), animate: false, fx: null, rowFx: null, setFilter: (filter) => setSettings({ filter }), jumpToMachine, jumpToJob });

  function renderConnection(t) {
    const conn = $('conn');
    const stale = app.lastOk > 0 && t - app.lastOk > STALE_MS;
    app.stale = stale;
    setData(conn, 'state', !app.lastOk ? 'connecting' : stale ? 'lost' : 'live');
    setText($('conn-text'), !app.lastOk ? 'Connecting' : stale ? `Reconnecting · ${Math.floor((t - app.lastOk) / 1000)}s` : 'Live');
    setData(root, 'stale', stale ? '' : null);
  }

  // The tab indicator: a pill that slides under the selected tab (its position is measured, so it is only set when the view changes
  // or the window is resized). The first placement is instant.
  function placeIndicator(view) {
    const tabs = $('tabs');
    const on = [...tabs.children].find((tab) => tab.dataset.view === view);
    if (!on || !(on.offsetWidth > 0)) return;
    if (tabs.dataset.ix !== undefined) setData(tabs, 'slide', '');
    tabs.style.setProperty('--ix', `${on.offsetLeft}px`);
    tabs.style.setProperty('--iw', `${on.offsetWidth}px`);
    setData(tabs, 'ix', '');
  }

  function renderTabs(view) {
    const changed = app.shownView !== view;
    setData(root, 'view', view);
    for (const tab of $('tabs').children) {
      const on = tab.dataset.view === view;
      setAttr(tab, 'aria-selected', on ? 'true' : 'false');
      if (tab.tabIndex !== (on ? 0 : -1)) tab.tabIndex = on ? 0 : -1;
    }
    if (changed) {
      placeIndicator(view);
      if (app.shownView) fade($(`view-${view}`));
    }
    for (const b of $('filters').children) setAttr(b, 'aria-pressed', b.dataset.filter === app.filter ? 'true' : 'false');
    setHidden($('filters'), view === 'activity');
    for (const name of Object.keys(views)) setHidden($(`view-${name}`), name !== view);
    setHidden($('rail'), view === 'activity' || !wide.matches);
  }

  // Beams: the running rows of the view that is shown (see beams.js). Called after a render and when a row scrolls in or out.
  function applyBeams(t) {
    if (!app.state || document.hidden) return;
    const view = $(`view-${effectiveView()}`);
    if (!view || typeof view.querySelectorAll !== 'function') return;
    beams.apply([...view.querySelectorAll('.job:not([data-exit])')], { fresh: freshMachines(app.state, serverNow(t)), connected: app.lastOk > 0 && !app.stale });
  }

  function render() {
    // A hidden tab: the DOM is left alone (polling and the event feed go on), one silent render runs when it is shown again; what was
    // queued for the live region is dropped.
    if (document.hidden) {
      announcer.flush(Date.now());
      return;
    }
    const t = Date.now();
    const silent = app.settingsChanged;
    const started = app.started;
    app.settingsChanged = false;
    app.started = new Set();
    setText($('clock'), clockTime(t));
    renderConnection(t);
    setData(root, 'keys', app.keysOn ? null : 'off');
    const state = app.state;
    const ctx = ctxFor(t);
    if (!state) {
      setHidden($('content'), true);
      fleet.update({ state: null }, ctx);
      return;
    }
    const view = ctx.view;
    // Nothing animates on the first draw, on the first render after the tab came back, on a view that was just switched to, or when
    // the user changed a setting (a filter shows rows that were already there).
    ctx.animate = app.drawn && !app.returning && !silent && app.shownView === view && !reduced();
    if (ctx.animate) {
      ctx.fx = fx;
      ctx.started = started;
      ctx.rowFx = rowFxFor(started);
    }
    const model = { state, fleet: fleetOf(state, ctx.now), groups: view === 'projects' ? groupJobs(state) : [], events: app.events, seeded: app.seeded, openedAt: app.openedAt };
    const empty = state.machines.length === 0;
    noMachines.update(empty);
    setHidden($('content'), empty);
    banner.update(model);
    warnings.update(model);
    fleet.update(model, ctx);
    if (!empty) {
      renderTabs(view);
      views[view].update(model, ctx);
      if (!$('rail').hidden) rail.update(model, ctx);
      app.shownView = view;
    }
    // Open rows stay open while their job is anywhere in the data, whichever tab shows it.
    settleOpen(new Set(state.machines.flatMap((m) => m.jobs.map((j) => jobKey(m.id, j.id)))), t);
    setData(root, 'mood', mood(state, app.feed.wentOffline, ctx.now));
    applyBeams(t);
    palette.refresh();
    announcer.flush(t);
    app.drawn = true;
    app.returning = false;
  }

  function ingest(raw) {
    const next = normalizeState(raw);
    if (!app.state) {
      app.seeded = seedEvents(next).reverse();
      app.openedAt = Date.now();
    }
    const fresh = app.feed.step(next).reverse(); // the first step is only a baseline: no events
    if (fresh.length) {
      app.events = [...fresh, ...app.events].slice(0, MAX_EVENTS);
      for (const e of fresh) if (!e.seeded && (e.type === 'failed' || e.type === 'done')) announcer.add({ type: e.type, text: `${e.label} ${e.type} on ${e.machineName}` });
    }
    app.started = new Set(fresh.filter((e) => e.type === 'started' && !e.seeded && e.jobKey).map((e) => e.jobKey));
    app.state = next;
    app.lastOk = Date.now();
  }

  async function poll() {
    if (app.polling) return;
    app.polling = true;
    try {
      const res = await fetch('/api/state', { cache: 'no-store', signal: AbortSignal.timeout(STALE_MS) });
      if (!res.ok) throw new Error(String(res.status));
      ingest(await res.json());
    } catch {
      /* keep the last data; render() shows the connection state */
    } finally {
      app.polling = false;
    }
    render();
  }

  // The command palette and its choices.
  function choose(item) {
    const t = item.target;
    if (t.kind === 'view') setSettings({ view: t.view, machine: '' });
    else if (t.kind === 'filter') setSettings({ filter: t.f });
    else if (t.kind === 'machine') jumpToMachine(t.id);
    else if (t.kind === 'group') jumpToGroup(t.key);
    else if (t.kind === 'job') jumpToJob(t.key);
    else if (t.name === 'close-open') {
      closeAllJobs();
      render();
    } else if (t.name === 'keys') {
      app.keysOn = !app.keysOn;
      saveKeysOn(app.keysOn);
      render();
    }
  }

  const palette = mountPalette($('palette'), $('search'), {
    keysOn: () => app.keysOn,
    index: () => buildIndex(app.state || NO_STATE, serverNow(Date.now()), { view: effectiveView(), filter: app.filter, keysOn: app.keysOn, anyOpen: openJobs.size > 0 }),
    choose,
  });

  // j / k: the next or previous job row (an event in the Activity tab) of the view that is shown.
  function moveRow(dir) {
    const view = effectiveView();
    const rows = [...$(`view-${view}`).querySelectorAll(view === 'activity' ? 'button.ev' : '.job-head')].filter((el) => !el.closest('[hidden], [data-exit]'));
    const at = rows.indexOf(document.activeElement);
    const i = stepIndex(rows.length, at, dir);
    if (i < 0) return;
    rows[i].focus({ preventScroll: true });
    rows[i].scrollIntoView({ block: 'nearest' });
  }

  mountKeys({
    keysOn: () => app.keysOn,
    paletteOpen: () => palette.isOpen,
    run(action) {
      if (action === 'palette-toggle') palette.toggle();
      else if (action === 'palette') palette.open();
      else if (action === 'help') palette.open({ help: true });
      else if (action === 'escape') {
        if (!app.filter) return false;
        setSettings({ filter: '' });
      } else if (action === 'next') moveRow(1);
      else if (action === 'prev') moveRow(-1);
      else if (action.startsWith('view:')) setSettings({ view: action.slice(5), machine: '' });
      return true;
    },
  });

  // Tabs: roving tabindex, arrow keys, Home and End (the ARIA tab pattern).
  $('tabs').addEventListener('click', (e) => {
    const tab = e.target.closest?.('[data-view]');
    if (tab) setSettings({ view: tab.dataset.view, machine: '' });
  });
  $('tabs').addEventListener('keydown', (e) => {
    const tabs = [...$('tabs').children];
    const at = tabs.indexOf(document.activeElement);
    const next = { ArrowRight: (at + 1) % tabs.length, ArrowLeft: (at - 1 + tabs.length) % tabs.length, Home: 0, End: tabs.length - 1 }[e.key];
    if (next === undefined || at < 0) return;
    e.preventDefault();
    setSettings({ view: tabs[next].dataset.view, machine: '' });
    tabs[next].focus();
  });
  $('filters').addEventListener('click', (e) => {
    const b = e.target.closest?.('[data-filter]');
    if (b) setSettings({ filter: b.dataset.filter });
  });
  window.addEventListener('hashchange', () => {
    readSettings();
    openFromHash(location.hash);
    app.settingsChanged = true;
    render();
  });
  window.addEventListener('resize', () => {
    if (app.shownView) placeIndicator(app.shownView);
  });
  // A hidden tab pauses every animation (CSS, data-hidden) and is not drawn; polling goes on. Coming back: one silent render.
  document.addEventListener('visibilitychange', () => {
    setData(root, 'hidden', document.hidden ? '' : null);
    if (!document.hidden) {
      app.returning = true;
      render();
      poll(); // the data is as old as the tab was hidden: ask now, not at the next tick
    }
  });
  if (typeof wide.addEventListener === 'function') wide.addEventListener('change', render);

  setData(root, 'hidden', document.hidden ? '' : null);
  openFromHash(location.hash);
  readSettings();
  try {
    ingest(JSON.parse($('boot').textContent));
  } catch {
    /* no embedded state: the first poll fills the page */
  }
  render();
  if (app.machine && app.state) {
    const card = machines.reveal(app.machine);
    if (card) scrollTo(card);
  }
  if (!app.state) poll();
  setInterval(poll, POLL_MS);
  setInterval(render, 1000);
}

if (typeof document !== 'undefined') start();
