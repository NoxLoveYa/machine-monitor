// The page: boots from the embedded state, polls /api/state, and keeps the window in step with it once a second. All machine data
// reaches the DOM as text (never HTML). This file wires modules together:
//   list-model.js (what the list holds) -> view-list.js and view-glance.js; the selection (in the address as #sel=…) -> view-detail.js;
//   notify-model.js (the alerts) + notify-store.js (what was read, in this browser) via notify-session.js -> view-notify.js (bell, panel, toast);
//   shader.js + bg-beams.js (the background); palette.js + palette-ui.js (Ctrl K); keys.js (single keys).

import { setAttr, setData, setText } from './dom.js';
import { BEAMS_FRAG, BEAMS_PERIOD_S } from './bg-beams.js';
import { clockShort } from './format.js';
import { createHistory } from './history.js';
import { mountKeys, readKeysOn, saveKeysOn, isTyping } from './keys.js';
import { NO_JOBS, setSteering } from './journal-model.js';
import { buildList, groupSel, resolveSelection, stepRow, VIEW_SECTION } from './list-model.js';
import { createFeed, groupJobs, mood, normalizeState } from './model.js';
import { mountSpotlight, reduced, rowFxFor } from './motion.js';
import { bellOf, unreadOf } from './notify-model.js';
import { createNotifyStore } from './notify-store.js';
import { createAlertSession } from './notify-session.js';
import { buildIndex } from './palette.js';
import { mountPalette } from './palette-ui.js';
import { mountPerf, readShaderOn, saveShaderOn, startShader } from './shader.js';
import { createAnnouncer } from './announce.js';
import { hasJobsSettings, hashWith, readHash, readJobsFilter, readSavedView, savedViewText, selFromHash } from './url.js';
import { mount as mountBanner } from './view-banner.js';
import { mount as mountDetail } from './view-detail.js';
import { mount as mountGlance } from './view-glance.js';
import { mount as mountList } from './view-list.js';
import { mountNotify } from './view-notify.js';

const POLL_MS = 2000;
const STALE_MS = 6000; // no answer for this long: "Reconnecting"
const HIDDEN_RESEED_MS = 10_000; // a tab hidden for longer than this asks for the server's history when it is shown again
const BOOT_MS = 1200; // how long html[data-boot] (the first-load entrance) stays
const PHONE = '(max-width: 900px)'; // the list alone; the detail slides over it
const NO_STATE = normalizeState({}); // what the palette indexes before the first data: the actions, views and filters
const MOOD = { ok: 0, warn: 0.5, bad: 1 };
const BEAMS_ANCHOR = { ax: 0, ay: 0.33 }; // where the beams were drawn for (the window's top centre in the shader's space) until the window is measured

function start() {
  const $ = (id) => document.getElementById(id);
  const root = document.documentElement;
  // state: the last normalized state. sel: what the detail pane shows ('' until the first draw picks one); rowKey: which row of the
  // list is highlighted (a machine with a problem is in the list twice). query/filter: the search text and the section filter.
  // drawn: a render with data has happened (before it nothing animates); returning: the tab was hidden, the next render is silent;
  // silent: the user changed the selection or the search, the next render does not animate (rows that appear were not "new");
  // started: the job keys the feed saw start in the last poll (only those rows get the sheen), used by one render.
  // jobsFilter: the Jobs pane's settings (filters m, c, p, o, q, st, b, w; tab t, sort s, group g), kept in the address next to `sel=jobs`.
  // pendingAlerts: the address asked for the alert panel (#sel=alerts, #sel=alert:<id>, or an old #f=attention): opened at the next draw.
  const app = { pendingAlerts: null, jobsFilter: { ...NO_JOBS }, state: null, feed: createFeed(), lastOk: 0, sel: '', revealed: '', rowKey: '', query: '', filter: '', open: [], viewHint: '', polling: false, seeding: false, drawn: false, returning: false, silent: false, started: new Set(), stale: false, keysOn: readKeysOn(), shaderOn: readShaderOn() };

  const win = $('win');
  const search = $('q');
  const announcer = createAnnouncer($('live'), () => document.hidden);
  const phone = typeof matchMedia === 'function' ? matchMedia(PHONE) : { matches: false };
  const past = createHistory(); // the last minutes of every machine's loads (sparklines)
  const gfx = $('bg') ? startShader($('bg'), BEAMS_FRAG, { uniforms: { mood: 0, energy: 0.3, ...BEAMS_ANCHOR }, speed: (u) => 1 + u.energy, period: BEAMS_PERIOD_S, on: app.shaderOn }) : null;
  if (gfx && /[?&]perf\b/.test(location.search)) mountPerf(gfx);

  // The beams come in from the window's top edge: where that edge is (top centre, in the shader's space: y up, x and y in units of
  // the viewport height) is handed to the shader, which eases to it. Measured when the page starts, when the window is resized (at most
  // once a frame: a measure forces a layout) and when its entrance ends (it slides in from 24px lower), never per render. Not while the
  // palette is open (the page is drawn at .985 then): the end of the page's return to full size measures again.
  let beamFrame = 0;
  function anchorSoon() {
    if (beamFrame || typeof requestAnimationFrame !== 'function') return;
    beamFrame = requestAnimationFrame(() => {
      beamFrame = 0;
      anchorBeams();
    });
  }
  function anchorBeams() {
    if (!gfx || palette.isOpen || typeof win.getBoundingClientRect !== 'function' || !(window.innerHeight > 0)) return;
    const r = win.getBoundingClientRect();
    if (!(r.width > 0)) return;
    gfx.set('ax', Math.round(((r.left + r.width / 2 - window.innerWidth / 2) / window.innerHeight) * 1000) / 1000);
    gfx.set('ay', Math.round(((window.innerHeight / 2 - r.top) / window.innerHeight) * 1000) / 1000);
  }
  // The clock of the data: the server's time at the last good poll, moving on with the page. When the server stops answering it stops
  // at the moment "Reconnecting" starts: elapsed times and "… ago" do not keep counting for a machine we cannot hear from.
  const serverNow = (t) => (app.state ? app.state.generatedAt + Math.min(t - app.lastOk, STALE_MS) : t);

  // `open=` is the part of an old link: the first write drops it for good.
  function writeAddress(settings) {
    try {
      history.replaceState(null, '', `${location.pathname}${location.search}${hashWith(location.hash, { ...settings, open: '' })}`);
    } catch {
      /* an address that cannot be changed (a sandboxed frame) only loses the reload */
    }
  }

  // "Save view" of the Jobs pane: its tab, filters, sort and group as one value of this browser (localStorage). It applies when the
  // address carries no Jobs setting (the pane opened from the list, or an empty fragment); Reset removes it.
  const VIEW_KEY = 'mm.jobs.view';
  function savedView() {
    try {
      const text = localStorage.getItem(VIEW_KEY);
      return text ? readSavedView(text) : null;
    } catch {
      return null; // storage blocked or full: no saved view
    }
  }
  function jobsSettingsFor(sel, fromAddress) {
    if (sel !== 'jobs') return { ...NO_JOBS };
    if (hasJobsSettings(fromAddress)) return fromAddress;
    const saved = savedView();
    if (saved) writeAddress(saved);
    return saved || fromAddress;
  }

  // Selects something (a click, an arrow key, the palette, a counter): remembers it in the address, redraws without animation, and on
  // a small screen slides the details in. `fromPane`: the choice was made inside the detail pane (a job of a machine, a machine card),
  // whose view is replaced: the focus goes to the title of the new one instead of falling to the page.
  // `filter`: the Jobs pane's filters when the choice is that pane ("All jobs on Laptop"); any other choice leaves them behind.
  function select(sel, { rowKey = '', slide = true, fromPane = false, filter = {} } = {}) {
    if (!sel) return;
    if (sel === 'alerts' || sel.startsWith('alert:')) {
      openAlerts(sel.startsWith('alert:') ? sel.slice(6) : '');
      return;
    }
    readTarget(sel);
    app.sel = sel;
    app.rowKey = rowKey;
    app.viewHint = '';
    app.silent = true;
    app.jobsFilter = jobsSettingsFor(sel, { ...NO_JOBS, ...filter });
    writeAddress({ sel, view: '', ...app.jobsFilter });
    render();
    list.reveal(app.rowKey);
    if (slide) openPane();
    if (fromPane) detail.focusHeading();
  }

  // The detail pane slides over the list on a small screen. While it is open the list under it is inert, and while it is closed the
  // pane is, so the keyboard never reaches what is off screen; the focus moves into the pane on open and back to the list (whose
  // active row is the one that was chosen) on Back or Escape. The command bar and the counters stay usable; typing a search closes it.
  function syncPane() {
    if (!phone.matches && win.dataset.detail !== undefined) setData(win, 'detail', null); // a wide window has no slide-over to close
    const covered = phone.matches && win.dataset.detail !== undefined;
    // A window narrowed with the focus inside the (now closed, inert) pane: the focus would fall to the page, so it goes to the list.
    if (phone.matches && !covered && $('detail').contains(document.activeElement)) $('list').focus({ preventScroll: true });
    setAttr($('list'), 'inert', covered);
    setAttr($('detail'), 'inert', phone.matches && !covered);
  }
  function openPane() {
    if (!phone.matches || win.dataset.detail !== undefined) return;
    setData(win, 'detail', '');
    syncPane();
    detail.focusBack();
  }
  function closePane(focusList = true) {
    if (win.dataset.detail === undefined) return;
    setData(win, 'detail', null);
    syncPane();
    if (focusList) $('list').focus({ preventScroll: true });
  }

  // The alerts. `alerts`: the open ones as of the last draw; `memory`: their episodes (notify-model.js trackAlerts), kept in the store.
  // What was read is the store's, per browser. Reading is: a click on an alert, its Read button, "Mark all read", or selecting its target.
  const store = createNotifyStore({ target: typeof window !== 'undefined' ? window : undefined });
  const session = createAlertSession(store);
  let alerts = [];
  let rendering = false;
  let quiet = false; // the page itself is changing the store and draws afterwards
  let follow = false; // the next draw only shows what another tab stored: it writes nothing (else two tabs answer each other forever)
  let beforeAlerts = ''; // what `sel=` said before the panel opened
  const readOf = (a) => store.isRead(a);
  const pairs = () => alerts.map((alert) => ({ alert, read: readOf(alert) }));
  const readQuietly = (list) => {
    quiet = true;
    try {
      store.markRead(list);
    } finally {
      quiet = false;
    }
  };
  const markRead = (list) => {
    if (!list.length) return;
    readQuietly(list);
    if (!rendering) render();
  };
  // Another tab changed the read state (the `storage` event): draw it.
  store.subscribe(() => {
    if (rendering || quiet) return;
    follow = true;
    app.silent = true;
    render();
  });
  // Selecting what an alert is about reads it.
  function readTarget(sel) {
    const hit = alerts.filter((a) => a.target === sel && !readOf(a));
    if (hit.length) readQuietly(hit);
  }
  function openAlerts(id = '') {
    if (!notify) return;
    if (id) notify.reveal(id);
    else notify.open();
  }
  const notify = $('bell') && $('alerts')
    ? mountNotify({ bell: $('bell'), panel: $('alerts'), toast: $('toast') }, {
        openTarget(alert) {
          readQuietly([alert]);
          notify.close();
          select(alert.target);
        },
        markRead,
        // the address says `sel=alerts` while the panel is open and goes back to what it said (often nothing) when it closes
        opened() {
          const was = readHash(location.hash).sel;
          if (!/^alerts?(?::|$)/.test(was)) beforeAlerts = was;
          writeAddress({ sel: 'alerts' });
        },
        closed: () => writeAddress({ sel: beforeAlerts }),
        announce: (text) => announcer.add({ type: 'alert', text }),
      })
    : null;

  // The alerts of `state` at `now`, tracked across draws; a new or returning error is a toast.
  function refreshAlerts(state, now) {
    const tracked = session.refresh(state, now, { follow });
    follow = false;
    alerts = tracked.alerts;
    if (notify && tracked.news.length) notify.toast(tracked.news, reduced());
  }

  const host = {
    markRead,
    // an alert of the Overview's "Needs you": opening it reads it, as in the panel. It is chosen inside the pane, whose view is replaced:
    // the focus goes to the new title (as for a job of a machine's list), not to <body>.
    openAlert(alert) {
      readQuietly([alert]);
      select(alert.target, { fromPane: true });
    },
    openAlerts: () => openAlerts(),
    // a collapsible section of the list (Dispatcher gone) opens and closes; it stays as the user left it
    toggleSection(id) {
      app.open = app.open.includes(id) ? app.open.filter((x) => x !== id) : [...app.open, id];
      app.silent = true;
      render();
    },
    select: (row, e) => select(row.sel, { rowKey: row.key, fromPane: Boolean(e && e.target && $('detail').contains(e.target)) }),
    back: () => closePane(),
    // the Jobs pane, from a link in another pane (the machine's "All jobs on …", the Overview's line): its row in the list is highlighted
    openJobs: (filter = {}) => select('jobs', { rowKey: 'fleet:jobs', fromPane: true, filter }),
    // a change of one filter of the Jobs pane: kept in the address, the pane redraws (no entrance: nothing new arrived)
    setJobsFilter(patch) {
      app.jobsFilter = { ...app.jobsFilter, ...patch };
      app.silent = true;
      writeAddress(app.jobsFilter);
      render();
    },
    // Save view / Reset in the Jobs pane: this browser keeps the current settings, or forgets them and the pane returns to its defaults
    saveJobsView() {
      try {
        if (savedViewText(app.jobsFilter) !== '{}') localStorage.setItem(VIEW_KEY, savedViewText(app.jobsFilter)); // nothing set: nothing to save (the button is off)
      } catch {
        /* storage blocked or full: the view is not kept */
      }
      app.silent = true;
      render();
    },
    resetJobsView() {
      try {
        localStorage.removeItem(VIEW_KEY);
      } catch {
        /* storage blocked: nothing was saved */
      }
      app.jobsFilter = { ...NO_JOBS };
      app.silent = true;
      writeAddress(app.jobsFilter);
      render();
    },
  };
  const list = mountList($('list'), host, search);
  const glance = mountGlance($('glance'), { select: (sel) => select(sel) });
  const detail = mountDetail($('detail'), host);
  const banner = mountBanner($('banner'), { select: (sel) => select(sel) });
  if (phone.addEventListener) phone.addEventListener('change', syncPane);
  else if (phone.addListener) phone.addListener(syncPane); // Safari before 14
  syncPane();
  let lastList = { rows: [], sections: [], counts: null };

  function setSearch(query) {
    app.query = query;
    if (search.value !== query) search.value = query;
    app.silent = true;
    render();
  }

  function setFilter(filter) {
    app.filter = filter;
    app.silent = true;
    writeAddress({ f: filter });
    render();
  }

  // Selects the first row of a section ("1", "2", "3", the palette's views): the search and filter are cleared so it is there.
  function selectSection(view) {
    if (!app.state) return;
    app.query = '';
    app.filter = '';
    search.value = '';
    writeAddress({ f: '' });
    const all = buildList(app.state, serverNow(Date.now()));
    const section = all.sections.find((s) => s.id === VIEW_SECTION[view]);
    if (section) select(section.rows[0].sel, { rowKey: section.rows[0].key });
  }

  function renderConnection(t) {
    const stale = app.lastOk > 0 && t - app.lastOk > STALE_MS;
    app.stale = stale;
    setData($('conn'), 'state', !app.lastOk ? 'connecting' : stale ? 'lost' : 'live');
    setText($('conn-text'), !app.lastOk ? 'Connecting' : stale ? `Reconnecting · ${Math.floor((t - app.lastOk) / 1000)}s` : 'Live');
    setData(root, 'stale', stale ? '' : null);
  }

  function render() {
    // A hidden tab: the DOM is left alone (polling and the event feed go on), one silent render runs when it is shown again; what was
    // queued for the live region is dropped.
    if (document.hidden) {
      announcer.flush(Date.now());
      return;
    }
    rendering = true;
    try {
      draw();
    } finally {
      rendering = false;
    }
  }

  function draw() {
    const t = Date.now();
    const silent = app.silent;
    app.silent = false;
    const started = app.started;
    app.started = new Set();
    setText($('clock'), clockShort(t)); // to the minute: nothing in the bar ticks
    renderConnection(t);
    setData(root, 'keys', app.keysOn ? null : 'off');
    const state = app.state;
    if (!state) {
      list.update({ sections: [], rows: [] }, { key: '', sel: '' }, { animate: false, fx: null, emptyText: 'Waiting for the first data…' });
      return;
    }
    const now = serverNow(t);
    // While the server does not answer nothing may look alive: no entrance, no glow, no sweep.
    const animate = app.drawn && !app.returning && !silent && !reduced() && !app.stale;
    const fx = animate ? rowFxFor(started, (el) => (el.parts && el.parts.row ? el.parts.row.sel.slice(4) : '')) : null;
    refreshAlerts(state, now); // before the list: a branch with an open alert is listed though nothing runs in it
    const alertItems = new Set(alerts.flatMap((a) => a.items));
    let built = buildList(state, now, { query: app.query, filter: app.filter, open: app.open, alertItems });
    // A link that selects a row of a collapsed section (an alert's "Open") opens that section, once: the open list is the user's from then
    // on, so Hide closes it and it stays closed while the selection stays.
    if (app.sel !== app.revealed) {
      app.revealed = app.sel;
      const hidden = built.sections.find((s) => s.collapsed && s.rows.some((r) => r.sel === app.sel));
      if (hidden) {
        app.open = [...app.open, hidden.id];
        built = buildList(state, now, { query: app.query, filter: app.filter, open: app.open, alertItems });
      }
    }
    const before = lastList;
    lastList = built;

    // The selection: from the address on the first draw, else the first row; a selection hidden by a search moves to the first row of
    // what is listed; one that is gone (a finished job that left the list, a removed machine) moves to the row that now has its place
    // in the list, and the address follows. A job that is not in the list (an old one reached by its address) is still shown.
    let resolved = app.sel ? resolveSelection(state, app.sel, now) : null;
    const listed = built.rows.some((r) => r.sel === app.sel);
    if (!app.sel && app.viewHint) {
      const section = buildList(state, now).sections.find((s) => s.id === VIEW_SECTION[app.viewHint]);
      app.sel = section ? section.rows[0].sel : '';
      app.viewHint = '';
      resolved = app.sel ? resolveSelection(state, app.sel, now) : null;
    }
    if ((!resolved || (!listed && (app.query || app.filter))) && built.rows.length) {
      const gone = Boolean(app.sel) && !resolved;
      let at = 0;
      if (gone) {
        const was = before.rows.findIndex((r) => r.key === app.rowKey);
        at = Math.min(Math.max(was >= 0 ? was : before.rows.findIndex((r) => r.sel === app.sel), 0), built.rows.length - 1);
      }
      app.sel = built.rows[at].sel;
      app.rowKey = built.rows[at].key;
      resolved = resolveSelection(state, app.sel, now);
      if (gone) writeAddress({ sel: app.sel, view: '', m: '' });
    }
    app.rowKey = list.update(built, { key: app.rowKey, sel: app.sel }, { animate, fx, emptyText: app.query ? `Nothing matches “${app.query}”` : app.filter ? 'Nothing in this section' : state.machines.length === 0 ? 'No machines yet' : '' });
    glance.update({ ...built.counts, alerts: { ...bellOf(alerts, readOf), errors: unreadOf(alerts, readOf).filter((a) => a.sev === 'critical' || a.sev === 'error').length } });
    detail.update(resolved, app.sel, { now, state, counts: built.counts, running: built.running, jobs: built.jobs, history: past, jobsFilter: app.jobsFilter, jobsSaved: app.sel === 'jobs' ? savedView() : null, rowIndex: built.rows.findIndex((r) => r.key === app.rowKey), alerts: pairs() }, state.machines.length === 0 ? 'machines' : 'selection');
    if (notify) {
      notify.update({ alerts, isRead: readOf, history: store.history() });
      if (app.pendingAlerts !== null) {
        const id = app.pendingAlerts.startsWith('alert:') ? app.pendingAlerts.slice(6) : '';
        app.pendingAlerts = null;
        if (!id || !notify.reveal(id)) notify.open();
      }
    }
    banner.update(state);
    setAttr($('openBtn'), 'aria-disabled', resolved ? null : 'true');
    // The page has no mood: nothing in the window changes colour with the fleet. Only the beams keep it (owner, 2026-12-14: they stay as
    // they are today), as a number for the shader.
    if (gfx) {
      gfx.set('mood', MOOD[mood(state, app.feed.wentOffline, now)] ?? 0);
      // Reconnecting: the beams calm down, as for an idle fleet; nothing is known to be running.
      gfx.set('energy', app.stale ? 0 : Math.min(1, built.counts.running / 5));
    }
    palette.refresh();
    announcer.flush(t);
    app.drawn = true;
    app.returning = false;
  }

  function ingest(raw) {
    const next = normalizeState(raw);
    setSteering(next.config.steering);
    const fresh = app.feed.step(next).reverse(); // the first step is only a baseline: no events
    if (fresh.length) {
      for (const e of fresh) if (!e.seeded && (e.type === 'failed' || e.type === 'done')) announcer.add({ type: e.type, text: `${e.label} ${e.type} on ${e.machineName}` });
    }
    app.started = new Set(fresh.filter((e) => e.type === 'started' && !e.seeded && e.jobKey).map((e) => e.jobKey));
    app.state = next;
    past.record(next);
    app.lastOk = Date.now();
  }

  // The server's last 5 minutes of every machine's loads, merged into the charts' history: asked once at load and again after a
  // reconnect (the page missed those minutes); after that the charts grow from /api/state. A failure is no loss: they grow from there.
  async function seedHistory() {
    if (app.seeding) return;
    app.seeding = true;
    try {
      const res = await fetch('/api/history', { cache: 'no-store', signal: AbortSignal.timeout(STALE_MS) });
      if (res.ok) {
        past.seed(await res.json());
        render();
      }
    } catch {
      /* the charts start from what the state gives */
    } finally {
      app.seeding = false;
    }
  }

  // reseed: also ask for the server's history after this poll (a tab that came back after a long time hidden: the throttled polls left
  // a gap in the charts, and a hidden page never ran render(), so it cannot have seen the silence as a reconnect).
  async function poll(reseed = false) {
    if (app.polling) return;
    app.polling = true;
    let reconnected = false;
    try {
      const res = await fetch('/api/state', { cache: 'no-store', signal: AbortSignal.timeout(STALE_MS) });
      if (!res.ok) throw new Error(String(res.status));
      const raw = await res.json();
      reconnected = app.stale;
      ingest(raw);
    } catch {
      /* keep the last data; render() shows the connection state */
    } finally {
      app.polling = false;
    }
    render();
    if (reconnected || reseed) seedHistory();
  }

  function toggleShader() {
    app.shaderOn = !app.shaderOn;
    saveShaderOn(app.shaderOn);
    setData(root, 'bg', app.shaderOn ? null : 'off');
    if (gfx) gfx.enable(app.shaderOn);
  }

  // The command palette and its choices.
  function jump(sel, options = {}) {
    app.query = '';
    app.filter = '';
    search.value = '';
    writeAddress({ f: '' });
    select(sel, options);
  }

  function choose(item) {
    const t = item.target;
    if (t.kind === 'view') selectSection(t.view);
    else if (t.kind === 'filter') setFilter(t.f);
    else if (t.kind === 'machine') jump(`machine:${t.id}`);
    else if (t.kind === 'job') jump(`job:${t.key}`);
    else if (t.kind === 'run') jump(`run:${t.key}`);
    else if (t.kind === 'alert') {
      const a = alerts.find((x) => x.id === t.id);
      if (a) {
        readQuietly([a]);
        jump(a.target);
      }
    } else if (t.kind === 'group') {
      const g = app.state && groupJobs(app.state).find((x) => x.key === t.key);
      if (g) jump(groupSel(g));
    } else if (t.name === 'keys') {
      app.keysOn = !app.keysOn;
      saveKeysOn(app.keysOn);
      render();
    } else if (t.name === 'shader') toggleShader();
    else if (t.name === 'jobs') jump('jobs', { filter: t.filter });
    else if (t.name === 'alerts') openAlerts();
    else if (t.name === 'read-all') markRead(unreadOf(alerts, readOf));
  }

  const palette = mountPalette($('palette'), $('search'), {
    keysOn: () => app.keysOn,
    index: () => buildIndex(app.state || NO_STATE, serverNow(Date.now()), { filter: app.filter, keysOn: app.keysOn, shaderOn: app.shaderOn, alerts: pairs() }),
    choose,
    hold: (on) => gfx && gfx.hold(on), // the backdrop blur of the open palette would redo its blur on every beam frame: the beams stand still meanwhile
  });

  // The arrow keys move the selection through the list.
  function move(dir) {
    const next = stepRow(lastList.rows, app.rowKey, dir);
    if (next) select(next.sel, { rowKey: next.key, slide: false });
  }

  mountKeys({
    keysOn: () => app.keysOn,
    paletteOpen: () => palette.isOpen,
    run(action) {
      if (action === 'palette-toggle') palette.toggle();
      else if (action === 'palette') palette.open();
      else if (action === 'help') palette.open({ help: true });
      else if (action === 'alerts') {
        if (!notify) return false;
        notify.open();
      } else if (action === 'read' || action === 'read-all') {
        // only while the panel is open: otherwise the letter is the first one of a search
        if (!notify || !notify.isOpen) return false;
        if (action === 'read-all') markRead(unreadOf(alerts, readOf));
        else if (notify.focused()) markRead([notify.focused()]);
      } else if (action === 'escape') {
        if (notify && notify.isOpen) notify.close();
        else if (phone.matches && win.dataset.detail !== undefined) closePane();
        else if (app.query || app.filter) {
          app.filter = '';
          writeAddress({ f: '' });
          setSearch('');
        } else if (document.activeElement?.closest?.('#detail')) $('list').focus(); // Esc from inside the pane (or a log) returns to the list
        else return false;
      } else if (action.startsWith('view:')) selectSection(action.slice(5));
      return true;
    },
  });
  document.addEventListener('keydown', (e) => {
    if (e.defaultPrevented || e.isComposing || e.keyCode === 229 || palette.isOpen || e.ctrlKey || e.altKey || e.metaKey) return;
    const inSearch = e.target === search;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      if ((isTyping(e.target) && !inSearch) || e.target.closest?.('#detail, #alerts') || (notify && notify.isOpen) || (phone.matches && win.dataset.detail !== undefined)) return; // the pane is open, or focus is in it (the log box is in the pane): arrows scroll it
      e.preventDefault();
      move(e.key === 'ArrowDown' ? 1 : -1);
    } else if (e.key === 'Enter' && (inSearch || e.target === $('list'))) {
      openPane();
    } else if (e.key === 'Escape' && inSearch) {
      if (notify && notify.isOpen) notify.close(); // the panel is open beside the search: Esc closes it first
      else if (app.query) setSearch('');
      else $('list').focus();
    } else if (e.key.length === 1 && e.key !== ' ' && !isTyping(e.target) && !e.target.closest?.('button, dialog')) search.focus();
  });
  search.addEventListener('focus', () => closePane(false)); // the search filters the list: show it
  search.addEventListener('input', () => setSearch(search.value));
  $('openBtn').addEventListener('click', () => {
    if (app.sel) openPane();
  });
  $('actBtn').addEventListener('click', () => palette.open());
  // What the address asks for. The alert panel is no selection of the detail pane: #sel=alerts or #sel=alert:<id> (and the old
  // #f=attention) open it at the next draw and leave the pane on what it showed.
  function readAddress() {
    const s = readHash(location.hash);
    let sel = selFromHash(location.hash);
    let f = s.f;
    app.pendingAlerts = null;
    if (sel === 'alerts' || sel.startsWith('alert:')) {
      app.pendingAlerts = sel;
      sel = '';
    }
    if (f === 'attention') {
      app.pendingAlerts ??= 'alerts';
      f = '';
      writeAddress({ f: '' });
    }
    return { s, sel, f };
  }
  window.addEventListener('hashchange', () => {
    const { s, sel, f } = readAddress();
    app.sel = sel;
    app.rowKey = '';
    app.viewHint = app.sel ? '' : s.view;
    app.filter = f;
    app.jobsFilter = jobsSettingsFor(app.sel, readJobsFilter(location.hash));
    app.silent = true;
    if (notify && notify.isOpen && app.pendingAlerts === null) notify.close();
    render();
  });
  // A hidden tab pauses every animation (CSS, data-hidden) and is not drawn; polling goes on. Coming back: one silent render.
  let hiddenAt = 0;
  document.addEventListener('visibilitychange', () => {
    setData(root, 'hidden', document.hidden ? '' : null);
    if (document.hidden) {
      hiddenAt = Date.now();
    } else {
      const away = hiddenAt ? Date.now() - hiddenAt : 0;
      hiddenAt = 0;
      app.returning = true;
      render();
      poll(away > HIDDEN_RESEED_MS); // the data is as old as the tab was hidden: ask now, not at the next tick
    }
  });

  mountSpotlight();
  if (gfx) {
    window.addEventListener('resize', anchorSoon);
    win.addEventListener('animationend', (e) => e.target === win && anchorSoon()); // the entrance ended: the window is where it stays
    // the page has come back to full size after the palette closed (its scale is a transition of the stage, which never bubbles up from the window)
    $('stage')?.addEventListener('transitionend', (e) => e.target === $('stage') && e.propertyName === 'transform' && !palette.isOpen && anchorSoon());
  }
  setData(root, 'hidden', document.hidden ? '' : null);
  setData(root, 'bg', app.shaderOn ? null : 'off');
  setTimeout(() => setData(root, 'boot', null), BOOT_MS); // the first-load stagger (CSS, html[data-boot]) is over: it never runs again on this page
  const fromAddress = readAddress();
  app.sel = fromAddress.sel;
  app.viewHint = app.sel ? '' : fromAddress.s.view;
  app.filter = fromAddress.f;
  app.jobsFilter = jobsSettingsFor(app.sel, readJobsFilter(location.hash));
  try {
    ingest(JSON.parse($('boot').textContent));
  } catch {
    /* no embedded state: the first poll fills the page */
  }
  render();
  anchorBeams();
  seedHistory();
  if (!app.state) poll();
  setInterval(() => poll(), POLL_MS);
  setInterval(render, 1000);
}

if (typeof document !== 'undefined') start();
