// The bell in the command bar, the alert panel (a popover under the bell; a full sheet on a small screen) and the toast. What the alerts
// are is notify-model.js's, what was read is notify-store.js's; this draws them and reports the user's choices to the host.
//   bell    the count of unread alerts of warning or above; red only when one of them is an error or worse
//   panel   Unread / All / History tabs, alerts under one heading per branch (the fleet last), "Open" and "Read" on every alert
//   toast   a new or returning critical or error alert, 8 seconds; several at once are one "3 new alerts"

import { h, setAttr, setData, setHidden, setText, syncList } from './dom.js';
import { clockShort } from './format.js';
import { icon } from './icons.js';
import { bellOf, groupAlerts, SEVERITY_WORDS, unreadOf } from './notify-model.js';

const TOAST_MS = 8000;
const SHEET = '(max-width: 900px)'; // the layout where the panel is a full sheet
const TABS = [['unread', 'Unread'], ['all', 'All'], ['history', 'History']];
const END_WORDS = { fixed: '✓ fixed', resolved: '✓ resolved', expired: '· expired' };
const BACK_KINDS = new Set(['machine-down', 'journal-unreadable']); // a condition that "ended" because the machine answers again

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

// els: { bell, panel, toast } (the elements of index.html; the bell and the toast may be missing). host:
//   openTarget(alert)  the user chose to open what an alert is about (the host selects it and marks it read)
//   markRead(alerts)   the user marked these read
//   opened() / closed()  the panel was opened or closed (the host keeps the address in step)
//   announce(text)     a sentence for the live region
export function mountNotify({ bell, panel, toast }, host) {
  const count = h('span', { class: 'n', 'aria-hidden': 'true', hidden: true });
  bell.append(icon('bell'), count);
  setAttr(bell, 'aria-haspopup', 'dialog');
  setAttr(bell, 'aria-expanded', 'false');
  bell.hidden = false;

  const title = h('h2', { text: 'Alerts' });
  const back = h('button', { class: 'al-back', type: 'button' }, icon('back'), 'Back');
  const tabs = Object.fromEntries(TABS.map(([id, label]) => [id, h('button', { class: 'tab', type: 'button', role: 'tab', 'data-tab': id, 'aria-selected': 'false' }, label)]));
  const readAll = h('button', { class: 'read-all', type: 'button', text: 'Mark all read' });
  const list = h('ul', { class: 'al-list', role: 'list', 'aria-label': 'Alerts' });
  const empty = h('p', { class: 'al-empty', hidden: true });
  const head = h('div', { class: 'al-head' }, back, title, h('div', { class: 'tabs', role: 'tablist', 'aria-label': 'Alert views' }, Object.values(tabs)), readAll);
  panel.append(head, list, empty);
  setAttr(panel, 'aria-label', 'Alerts');

  let tab = 'unread';
  let model = { alerts: [], isRead: () => false, history: [] };
  let opener = null;
  let selected = '';
  let toastTimer = 0;
  let shown = false; // the panel is open as far as the page knows (a modal sheet can also be closed by the browser: Esc)
  const isOpen = () => panel.open === true;
  // The row of an alert, found by comparing its id: an id may hold any character, so it never goes into a selector.
  const rowOf = (id) => (id ? [...list.children].find((el) => el.dataset.id === id) ?? null : null);

  function unreadList() {
    return unreadOf(model.alerts, model.isRead);
  }

  // An alert row: severity, title, one line under it, then Open and Read. Built once, then updated.
  function createRow() {
    const sev = h('span', { class: 'sev' });
    const glyph = h('i', { 'aria-hidden': 'true' });
    const word = h('b');
    sev.append(glyph, word);
    const t = h('span', { class: 't' });
    const sub = h('span', { class: 'sub' });
    const main = h('button', { class: 'al-main', type: 'button' }, sev, h('span', { class: 'tx' }, t, sub));
    const open = h('button', { class: 'al-open', type: 'button', text: 'Open' });
    const read = h('button', { class: 'al-read', type: 'button', text: 'Read' });
    const el = h('li', { class: 'al', role: 'listitem' }, main, open, read);
    el.parts = { glyph, word, t, sub, main, open, read, alert: null };
    const choose = () => el.parts.alert && host.openTarget(el.parts.alert);
    main.addEventListener('click', choose);
    open.addEventListener('click', choose);
    read.addEventListener('click', () => {
      const alert = el.parts.alert;
      if (!alert) return;
      // The Read button is about to go (and in Unread the row with it): the focus goes to the next row, else the one before, else the tab.
      const rows = [...list.children].filter((r) => r.parts && r.parts.alert);
      const near = rows[rows.indexOf(el) + 1] ?? rows[rows.indexOf(el) - 1];
      const nearId = near ? near.parts.alert.id : '';
      host.markRead([alert]);
      const same = rowOf(alert.id);
      const to = tab === 'unread' ? rowOf(nearId) : same;
      if (to && to.parts) to.parts.main.focus({ preventScroll: true });
      else tabs[tab].focus({ preventScroll: true });
    });
    el.addEventListener('focusin', () => {
      selected = el.parts.alert ? el.parts.alert.id : '';
    });
    return el;
  }

  function updateRow(el, a) {
    const p = el.parts;
    p.alert = a;
    const read = model.isRead(a);
    const [glyph, word] = SEVERITY_WORDS[a.sev] || SEVERITY_WORDS.info;
    setText(p.glyph, glyph);
    setText(p.word, word);
    setText(p.t, a.title);
    setText(p.sub, a.sub);
    setData(el, 'sev', a.sev);
    setData(el, 'read', read ? '' : null); // read alerts are grey; red is for unread critical and error only
    setData(el, 'id', a.id);
    setHidden(p.read, read);
    setAttr(el, 'aria-label', `${word.toLowerCase()}${read ? ', read' : ''}: ${a.title}`);
  }

  function createHistory() {
    const time = h('time', { class: 'when' });
    const word = h('b', { class: 'how' });
    const t = h('span', { class: 't' });
    const el = h('li', { class: 'al hist', role: 'listitem' }, time, word, t);
    el.parts = { time, word, t };
    return el;
  }

  function updateHistory(el, r) {
    const p = el.parts;
    setText(p.time, clockShort(r.endedAt));
    setText(p.word, r.end === 'resolved' && BACK_KINDS.has(r.kind) ? '✓ back' : END_WORDS[r.end] || r.end);
    setText(p.t, r.title);
    setData(el, 'end', r.end);
  }

  const createHead = () => h('li', { class: 'sec', role: 'presentation' });

  function renderPanel() {
    const unread = unreadList();
    const counts = { unread: unread.length, all: model.alerts.length, history: model.history.length };
    for (const [id, label] of TABS) {
      setText(tabs[id], `${label} ${counts[id]}`);
      setAttr(tabs[id], 'aria-selected', id === tab ? 'true' : 'false');
    }
    setHidden(readAll, tab === 'history' || unread.length === 0);
    const entries = [];
    if (tab === 'history') {
      for (const r of model.history) entries.push({ history: r });
    } else {
      for (const g of groupAlerts(tab === 'unread' ? unread : model.alerts)) {
        entries.push({ head: g.title, key: g.key });
        for (const a of g.alerts) entries.push({ alert: a });
      }
    }
    syncList(
      list,
      entries,
      (e) => (e.head !== undefined ? `h:${e.key}` : e.history ? `r:${e.history.id}` : `a:${e.alert.id}`),
      (e) => (e.head !== undefined ? createHead() : e.history ? createHistory() : createRow()),
      (el, e) => {
        if (e.head !== undefined) setText(el, e.head);
        else if (e.history) updateHistory(el, e.history);
        else updateRow(el, e.alert);
      },
    );
    setHidden(empty, entries.length > 0);
    setText(empty, tab === 'history' ? 'Nothing has ended in the last 7 days.' : tab === 'unread' ? (model.alerts.length ? 'Nothing unread. Everything open is under All.' : 'Nothing needs a look.') : 'Nothing needs a look.');
    setHidden(list, entries.length === 0);
  }

  function setTab(id) {
    tab = id;
    selected = '';
    renderPanel();
  }
  for (const [id] of TABS) tabs[id].addEventListener('click', () => setTab(id));
  readAll.addEventListener('click', () => host.markRead(unreadList()));
  back.addEventListener('click', () => close());
  bell.addEventListener('click', () => (isOpen() ? close() : open()));

  function open() {
    if (isOpen()) return;
    opener = typeof document !== 'undefined' ? document.activeElement : null;
    // A small screen gets the full sheet: modal, so that the page behind it is inert and Esc closes it.
    if (typeof matchMedia === 'function' && matchMedia(SHEET).matches && typeof panel.showModal === 'function') panel.showModal();
    else panel.show();
    shown = true;
    setAttr(bell, 'aria-expanded', 'true');
    renderPanel();
    host.opened();
    tabs[tab].focus({ preventScroll: true });
  }

  function finish() {
    shown = false;
    setAttr(bell, 'aria-expanded', 'false');
    host.closed();
    const to = opener && opener.isConnected ? opener : bell;
    opener = null;
    if (typeof to.focus === 'function') to.focus({ preventScroll: true });
  }

  function close() {
    if (!isOpen()) return;
    panel.close();
    finish();
  }
  // the browser closed the sheet itself (Esc on a modal dialog)
  panel.addEventListener('close', () => {
    if (shown && !isOpen()) finish();
  });

  // The toast: "✕ ERROR queue.test.ps1 failed on Builder", or "3 new alerts". Never marks anything read.
  function showToast(alerts, reduced) {
    if (!toast || !alerts.length) return;
    const one = alerts.length === 1 ? alerts[0] : null;
    const text = one ? `${SEVERITY_WORDS[one.sev][0]} ${SEVERITY_WORDS[one.sev][1]} ${one.title}` : `${alerts.length} new alerts`;
    const body = h('button', { class: 'toast-body', type: 'button', text });
    body.addEventListener('click', () => {
      hideToast();
      if (one) host.openTarget(one);
      else open();
    });
    toast.replaceChildren(body);
    setData(toast, 'sev', alerts.some((a) => a.sev === 'critical' || a.sev === 'error') ? 'error' : 'warn');
    setData(toast, 'still', reduced ? '' : null); // reduced motion keeps the toast and drops its slide
    setHidden(toast, false);
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(hideToast, TOAST_MS);
    host.announce(one ? `${SEVERITY_WORDS[one.sev][1].toLowerCase()}: ${one.title}` : text);
  }

  function hideToast() {
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = 0;
    if (toast) setHidden(toast, true);
  }

  return {
    get isOpen() {
      return isOpen();
    },
    open,
    close,
    toggle: () => (isOpen() ? close() : open()),
    // `next`: { alerts, isRead, history }. Called on every render and whenever the store changes.
    update(next) {
      model = next;
      const { count: n, error } = bellOf(next.alerts, next.isRead);
      setText(count, n ? String(n) : '');
      setHidden(count, n === 0);
      setData(bell, 'sev', error ? 'error' : n ? 'warn' : null);
      setAttr(bell, 'aria-label', n ? `Alerts, ${plural(n, 'unread alert')}` : 'Alerts, none unread');
      if (isOpen()) renderPanel();
    },
    // Which alert is selected in the panel (the one with the focus), for the `r` key; null when none is.
    focused: () => (selected ? model.alerts.find((a) => a.id === selected) ?? null : null),
    // Selects one alert in the panel (#sel=alert:<id>): shows it in a tab that holds it and focuses it.
    reveal(id) {
      const a = model.alerts.find((x) => x.id === id);
      if (!a) return false;
      tab = model.isRead(a) ? 'all' : 'unread';
      selected = id;
      if (!isOpen()) open();
      else renderPanel();
      const row = rowOf(id);
      if (row && row.parts) row.parts.open.focus({ preventScroll: true });
      return true;
    },
    toast: showToast,
  };
}
