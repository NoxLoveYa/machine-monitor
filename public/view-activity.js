// The activity feed, used twice: as the rail beside Projects and Machines (compact) and as the Activity tab (day headers, filter).
// Items come from model.js (diffSnapshots, seedEvents); labels and machine names are set as text.

import { h, setText, setAttr, setData, setHidden, syncList } from './dom.js';
import { clockShort as hm, duration } from './format.js';

const TONE = { started: 'blue', queued: 'gray', done: 'green', failed: 'red', degraded: 'orange', ended: 'gray', 'machine-added': 'violet', 'machine-removed': 'violet', offline: 'gray', online: 'green', paused: 'gray', resumed: 'blue', config: 'violet' };
const JOB_TYPES = new Set(['started', 'queued', 'done', 'failed', 'degraded', 'ended']);
const MACHINE_TYPES = new Set(['machine-added', 'machine-removed', 'offline', 'online', 'paused', 'resumed']);
const FILTERS = [['all', 'All'], ['jobs', 'Jobs'], ['failures', 'Failures'], ['machines', 'Machines']];
const RAIL_MAX = 40;

export const matchesEventFilter = (filter, e) => filter === 'all' || (filter === 'jobs' && JOB_TYPES.has(e.type)) || (filter === 'failures' && (e.type === 'failed' || e.type === 'degraded' || e.type === 'offline')) || (filter === 'machines' && (MACHINE_TYPES.has(e.type) || e.type === 'config'));

const bold = (t) => h('b', { text: t });

// The sentence of an event as nodes: label and machine in <b>.
export function eventText(e) {
  const d = e.durationSec !== undefined ? duration(e.durationSec) : '';
  switch (e.type) {
    case 'started':
    case 'queued':
    case 'degraded':
      return [bold(e.label), ` ${e.type} on `, bold(e.machineName)];
    case 'done':
      return [bold(e.label), ' done on ', bold(e.machineName), d ? ` · took ${d}` : ''];
    case 'failed':
      return [bold(e.label), ' failed on ', bold(e.machineName), d ? ` · after ${d}` : ''];
    case 'ended':
      return [bold(e.label), ' ended on ', bold(e.machineName), d ? ` · ran about ${d}` : ''];
    case 'machine-added':
      return [bold(e.machineName), ' added'];
    case 'machine-removed':
      return [bold(e.machineName), ' removed'];
    case 'offline':
      return [bold(e.machineName), ' went offline'];
    case 'online':
      return [bold(e.machineName), ' is back online'];
    case 'paused':
      return [bold(e.machineName), ' paused'];
    case 'resumed':
      return [bold(e.machineName), ' resumed'];
    case 'config':
      return [e.detail === 'error' ? 'Config not applied' : e.detail === 'cleared' ? 'Config error cleared' : 'Config reloaded'];
    default:
      return [e.type];
  }
}

const eventTone = (e) => (e.type === 'config' && e.detail === 'error' ? 'red' : TONE[e.type] || 'gray');

function dayName(ms, nowMs) {
  const d = new Date(ms);
  const t = new Date(nowMs);
  if (d.toDateString() === t.toDateString()) return 'Today';
  if (d.toDateString() === new Date(t.getFullYear(), t.getMonth(), t.getDate() - 1).toDateString()) return 'Yesterday';
  return d.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' });
}

function createEvent(e, ctx) {
  const time = h('time');
  const dot = h('span', { class: 'dot' });
  const body = h('span', { class: 'ev-text' });
  const sub = h('span', { class: 's' });
  const el = h(e.jobKey ? 'button' : 'div', { class: 'ev', ...(e.jobKey ? { type: 'button' } : {}) }, time, dot, body, sub);
  if (e.jobKey) el.addEventListener('click', () => ctx().jumpToJob(e.jobKey));
  return { el, time, dot, body, sub };
}

// root: the element that holds the feed. opts.rail: the compact rail (title, newest 40) instead of the full tab.
export function mount(root, { rail = false } = {}) {
  const title = h('h2', { class: 'feed-title' }, h('span', { text: 'Activity' }), h('span', { class: 'since' }));
  const filters = h('div', { class: 'seg small', role: 'group', 'aria-label': 'Event filter' }, FILTERS.map(([id, label]) => h('button', { type: 'button', 'data-filter': id, text: label })));
  const list = h('div', { class: 'events' });
  const empty = h('p', { class: 'ev-empty', text: 'Nothing has happened yet. Jobs that start or finish while this page is open show up here.' });
  root.append(title);
  if (!rail) root.append(filters);
  const noMatch = h('p', { class: 'ev-empty', hidden: true });
  root.append(list, empty, noMatch);
  let filter = 'all';
  let filterChanged = false;
  let ctx = null;
  const items = new Map();
  filters.addEventListener('click', (e) => {
    const b = e.target.closest?.('[data-filter]');
    if (!b) return;
    filter = b.getAttribute('data-filter');
    filterChanged = true;
    if (ctx) api.update(api.model, ctx);
  });
  const api = {
    model: null,
    update(model, c) {
      ctx = c;
      api.model = model;
      const animate = Boolean(c.animate && c.fx) && !filterChanged; // a new filter redraws the list: nothing slides in
      const live = model.events.filter((e) => matchesEventFilter(filter, e));
      const seeded = model.seeded.filter((e) => matchesEventFilter(filter, e));
      setText(title.lastChild, model.openedAt ? `since ${hm(model.openedAt)}` : '');
      for (const b of filters.children) setAttr(b, 'aria-pressed', b.getAttribute('data-filter') === filter ? 'true' : 'false');
      const rows = [];
      let lastDay = '';
      // Live and seeded events can both be from today: their day headers get different ids.
      const push = (e) => {
        if (!rail) {
          const day = dayName(e.at, c.now);
          if (day !== lastDay) rows.push({ id: `day:${e.seeded ? 's' : 'l'}:${day}`, day });
          lastDay = day;
        }
        rows.push(e);
      };
      const cap = rail ? RAIL_MAX : Infinity;
      live.slice(0, cap).forEach(push);
      const room = Math.max(0, cap - live.length);
      if (seeded.length && room > 0) {
        rows.push({ id: 'opened', opened: true });
        lastDay = '';
        seeded.slice(0, room).forEach(push);
      }
      const any = model.events.length + model.seeded.length > 0;
      setHidden(empty, any);
      setHidden(noMatch, !any || rows.length > 0);
      setText(noMatch, `Nothing matches "${(FILTERS.find(([id]) => id === filter) || ['', filter])[1]}"`);
      syncList(
        list,
        rows,
        (r) => r.id,
        (r) => {
          if (r.day || r.opened) return h('div', { class: r.day ? 'day' : 'sep' });
          const ev = createEvent(r, () => ctx);
          items.set(r.id, ev);
          ev.el.fresh = !r.seeded; // only an event that happened while the page was open slides in
          return ev.el;
        },
        (el, r) => {
          if (r.day) return setText(el, r.day);
          if (r.opened) return setText(el, `page opened ${hm(model.openedAt)}`);
          const ev = items.get(r.id);
          setText(ev.time, `${r.seeded ? '≈' : ''}${hm(r.at)}`);
          setData(ev.dot, 'tone', eventTone(r));
          el.classList.toggle('new', !r.seeded && r.type === 'failed');
          if (ev.textSig !== r.id) {
            ev.textSig = r.id;
            ev.body.replaceChildren(...eventText(r));
            setText(ev.sub, r.group || '');
            setHidden(ev.sub, !r.group);
          }
        },
        animate ? { exit: c.fx.exit, enter: (el) => el.fresh && c.fx.enter(el) } : null,
      );
      filterChanged = false;
      const ids = new Set(rows.map((r) => r.id));
      for (const id of [...items.keys()]) if (!ids.has(id)) items.delete(id);
    },
  };
  return api;
}
