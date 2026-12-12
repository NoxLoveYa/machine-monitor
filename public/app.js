// The page: boots from the embedded state, polls /api/state, and updates the views in place. All machine data reaches the DOM as
// text (never HTML). This file only wires modules together; what the tests use is re-exported below.

import { setText, ring } from './dom.js';
import { clockTime } from './format.js';
import { openJobs, jobKey, hashWith, readHash, toggleJob, settleOpen, openFromHash } from './url.js';
import { normalizeState, fleetOf, groupJobs, diffSnapshots, seedEvents, mood, matchesFilter } from './model.js';
import { mount as mountFleet } from './view-fleet.js';
import { mount as mountProjects } from './view-projects.js';
import { mount as mountMachines } from './view-machines.js';
import { mount as mountActivity } from './view-activity.js';
import { mount as mountBanner, mountWarnings } from './view-banner.js';
import { mountNoMachines } from './view-empty.js';

export { prune } from './dom.js';
export { duration, bytes, formatStat, formatCores } from './format.js';
export { createJob, updateJob } from './rows.js';
export { openJobs, fullValues, jobKey, fullKey, hashFor, toggleJob, settleOpen, openFromHash } from './url.js';

const POLL_MS = 2000;
const STALE_MS = 6000; // no answer for this long: "Reconnecting"
const MAX_EVENTS = 200;
const ANNOUNCE_MS = 5000;
const VIEWS = ['projects', 'machines', 'activity'];
const FILTERS = ['running', 'attention'];
const WIDE = '(min-width: 1280px)'; // the activity rail needs this much room

function start() {
  const $ = (id) => document.getElementById(id);
  const root = document.documentElement;
  // state: the last normalized state; seeded/events: newest first; view/filter/machine: the page settings from the address.
  const app = { state: null, lastOk: 0, events: [], seeded: [], openedAt: 0, view: '', filter: '', machine: '', announce: [], announcedAt: 0, polling: false };

  const fleet = mountFleet($('fleet'));
  const projects = mountProjects($('view-projects'));
  const machines = mountMachines($('view-machines'));
  const activity = mountActivity($('view-activity'));
  const rail = mountActivity($('rail'), { rail: true });
  const banner = mountBanner($('banner'));
  const warnings = mountWarnings($('warns'));
  const noMachines = mountNoMachines($('empty'));
  const views = { projects, machines, activity };
  const wide = typeof matchMedia === 'function' ? matchMedia(WIDE) : { matches: false };

  const serverNow = (t) => (app.state ? app.state.generatedAt + (t - app.lastOk) : t);
  const effectiveView = () => app.view || (app.machine ? 'machines' : app.state && app.state.projects.length > 0 ? 'projects' : 'machines');

  function readSettings() {
    const s = readHash(location.hash);
    app.view = VIEWS.includes(s.view) ? s.view : '';
    app.filter = FILTERS.includes(s.f) ? s.f : '';
    app.machine = s.m;
  }

  // Changes the page settings, writes them into the address (no history entry; other parts such as open= stay) and redraws.
  function setSettings({ view = app.view, filter = app.filter, machine = app.machine }) {
    app.view = view;
    app.filter = filter;
    app.machine = machine;
    try {
      history.replaceState(null, '', `${location.pathname}${location.search}${hashWith(location.hash, { view, f: filter, m: machine })}`);
    } catch {
      /* an address that cannot be changed (a sandboxed frame) only loses the reload */
    }
    render();
  }

  const extraSec = (t) => (app.state ? (serverNow(t) - app.state.generatedAt) / 1000 : 0);

  function scrollTo(el) {
    el.scrollIntoView({ block: 'start' });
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

  // Opens the row of a job (the fleet feed and, later, the palette): the tab that holds it, the row open, scrolled to and focused.
  function jumpToJob(key) {
    if (!app.state) return;
    const m = app.state.machines.find((x) => key.startsWith(`${x.id}/`));
    const job = m && m.jobs.find((j) => jobKey(m.id, j.id) === key);
    if (!openJobs.has(key)) toggleJob(key);
    const hidden = job && !matchesFilter(app.filter, { job, machine: m }, extraSec(Date.now()));
    const view = effectiveView() === 'machines' ? 'machines' : 'projects';
    setSettings({ view, machine: '', filter: hidden ? '' : app.filter });
    if (view === 'projects') projects.reveal(key);
    const row = [...document.querySelectorAll('.job')].find((el) => el.dataset.openKey === key && !el.closest('[hidden]'));
    if (!row) return;
    scrollTo(row);
    row.firstElementChild?.focus({ preventScroll: true });
  }

  const ctxFor = (t) => ({ now: serverNow(t), state: app.state, filter: app.filter, view: effectiveView(), setFilter: (filter) => setSettings({ filter }), jumpToMachine, jumpToJob });

  function renderConnection(t) {
    const conn = $('conn');
    const stale = app.lastOk > 0 && t - app.lastOk > STALE_MS;
    conn.dataset.state = !app.lastOk ? 'connecting' : stale ? 'lost' : 'live';
    setText($('conn-text'), !app.lastOk ? 'Connecting' : stale ? `Reconnecting · ${Math.floor((t - app.lastOk) / 1000)}s` : 'Live');
    if (stale) root.dataset.stale = '';
    else delete root.dataset.stale;
  }

  function renderTabs(view) {
    root.dataset.view = view;
    for (const tab of $('tabs').children) {
      const on = tab.dataset.view === view;
      tab.setAttribute('aria-selected', on ? 'true' : 'false');
      tab.tabIndex = on ? 0 : -1;
    }
    for (const b of $('filters').children) b.setAttribute('aria-pressed', b.dataset.filter === app.filter ? 'true' : 'false');
    $('filters').hidden = view === 'activity';
    for (const [name, el] of Object.entries(views)) $(`view-${name}`).hidden = name !== view;
    $('rail').hidden = view === 'activity' || !wide.matches;
  }

  // The hidden live region: failures and completions, joined, at most one message per 5 seconds.
  function flushAnnounce(t) {
    if (!app.announce.length || t - app.announcedAt < ANNOUNCE_MS) return;
    setText($('live'), app.announce.join('. '));
    app.announce = [];
    app.announcedAt = t;
  }

  function render() {
    const t = Date.now();
    setText($('clock'), clockTime(t));
    renderConnection(t);
    if (document.hidden) return; // a hidden tab: the DOM is left alone, one render runs when it is shown again
    const state = app.state;
    const ctx = ctxFor(t);
    if (!state) {
      $('content').hidden = true;
      fleet.update({ state: null }, ctx);
      return;
    }
    const view = ctx.view;
    const model = { state, fleet: fleetOf(state, ctx.now), groups: view === 'projects' ? groupJobs(state) : [], events: app.events, seeded: app.seeded, openedAt: app.openedAt };
    const empty = state.machines.length === 0;
    noMachines.update(empty);
    $('content').hidden = empty;
    banner.update(model);
    warnings.update(model);
    fleet.update(model, ctx);
    if (!empty) {
      renderTabs(view);
      views[view].update(model, ctx);
      if (!$('rail').hidden) rail.update(model, ctx);
    }
    // Open rows stay open while their job is anywhere in the data, whichever tab shows it.
    settleOpen(new Set(state.machines.flatMap((m) => m.jobs.map((j) => jobKey(m.id, j.id)))), t);
    root.dataset.mood = mood(state, app.events, ctx.now);
    flushAnnounce(t);
  }

  function ingest(raw) {
    const next = normalizeState(raw);
    if (!app.state) {
      app.seeded = seedEvents(next).reverse();
      app.openedAt = Date.now();
    } else {
      const fresh = diffSnapshots(app.state, next).reverse();
      if (fresh.length) {
        app.events = [...fresh, ...app.events].slice(0, MAX_EVENTS);
        for (const e of fresh) if (e.type === 'failed' || e.type === 'done') app.announce.push(`${e.label} ${e.type} on ${e.machineName}`);
      }
    }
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
    render();
  });
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) render();
  });
  if (typeof wide.addEventListener === 'function') wide.addEventListener('change', render);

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
