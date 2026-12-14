// The command palette dialog: a native <dialog> (showModal gives the focus trap, Esc and an inert page), an input with the
// combobox role and a listbox of options. What is listed and how it ranks lives in palette.js; what a choice does is the host's.

import { h, setAttr, setData, setHidden, setText, syncList } from './dom.js';
import { icon, setIcon } from './icons.js';
import { parseQuery, pieces, search } from './palette.js';

const MAC = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform || '');
const SHORTCUTS = [
  [[MAC ? '⌘K' : 'Ctrl K', '/'], 'Open this palette'],
  [['?'], 'Show these shortcuts'],
  [['1', '2', '3'], 'Jump to Projects, Machines, Recently finished (in the search field a digit is text)'],
  [['↑', '↓'], 'Move the selection in the list (from the list or the search field; inside the details they scroll)'],
  [['N'], 'Open the alerts'],
  [['R', 'Shift R'], 'In the alerts: mark the focused alert read, mark all read'],
  [['A letter'], 'Type to filter the list'],
  [['Enter'], 'Show the details (small screens)'],
  [['Esc'], 'Close the palette, else clear the search; inside the details, back to the list'],
];

const kbd = (text) => h('span', { class: 'kbd', text });

// The icon and tone of an item that gives none (a test's entry, a future kind), and the heading of each kind of item.
const TYPE_ICON = { action: 'cog', view: 'grid', filter: 'queue', machine: 'desktop', group: 'branch', job: 'job', alert: 'warn' };
const TYPE_TONE = { view: 'violet', action: 'accent', filter: 'gray' };
const TYPE_HEADING = { action: 'Actions', machine: 'Machines', group: 'Projects', job: 'Jobs' };

// The heading above a result: shown only while the text is empty (a typed query lists by match, not by kind). null: none.
function headingOf(item, prefixType) {
  if (prefixType) return TYPE_HEADING[prefixType] || null;
  if (item.attention) return 'Unread alerts';
  return item.type === 'view' ? 'Go to' : item.type === 'filter' ? 'Show' : null;
}

// A heading is not an option, and a listbox holds nothing else: it is hidden from assistive technology and named by each option
// below it (aria-describedby) instead.
const headingId = (label) => `pal-h-${label.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`;
function createHeading(label) {
  return h('li', { class: 'sec', role: 'presentation', 'aria-hidden': 'true', id: headingId(label) });
}

function createOption(counter) {
  const svg = icon('grid');
  const ico = h('span', { class: 'ico', 'aria-hidden': 'true' }, svg);
  const title = h('span', { class: 't' });
  const sub = h('span', { class: 'sub' });
  const type = h('span', { class: 'type' });
  const el = h('li', { class: 'opt', role: 'option', id: `pal-opt-${counter}`, 'aria-selected': 'false' }, ico, h('span', { class: 'pt' }, title, ' ', sub), type);
  return { el, ico, svg, title, sub, type };
}

// dialog: <dialog id="palette">; button: the bar's search button (shown once this module is mounted).
// host: { index() -> items (palette.js buildIndex), choose(item), keysOn() }.
export function mountPalette(dialog, button, host) {
  const input = h('input', { class: 'pal-input', type: 'text', role: 'combobox', 'aria-expanded': 'false', 'aria-controls': 'pal-list', 'aria-autocomplete': 'list', 'aria-label': 'Search machines, projects and jobs', autocomplete: 'off', spellcheck: 'false', placeholder: 'Search machines, projects, jobs…' });
  const list = h('ul', { class: 'pal-list', id: 'pal-list', role: 'listbox', 'aria-label': 'Results' });
  const empty = h('p', { class: 'pal-empty', text: 'No match', hidden: true });
  const status = h('div', { class: 'sr-only', role: 'status' });
  const state = h('p', { class: 'pal-state' });
  const help = h('div', { class: 'pal-help', hidden: true }, h('dl', {}, SHORTCUTS.map(([keys, text]) => h('div', {}, h('dt', {}, keys.map(kbd)), h('dd', { text })))), state);
  const foot = h(
    'div',
    { class: 'foot' },
    h('span', {}, kbd('↑'), kbd('↓'), ' move'),
    h('span', {}, kbd('↵'), ' open'),
    h('span', { class: 'prefixes' }, kbd('>'), ' actions ', kbd('@'), ' machines ', kbd('#'), ' projects ', kbd('!'), ' jobs'),
  );
  dialog.append(h('div', { class: 'pal' }, h('div', { class: 'in' }, icon('search'), input, kbd('esc')), list, empty, help, status, foot));

  const options = new Map(); // item id -> option parts
  let counter = 0;
  let results = [];
  let selectedId = null;
  let helpMode = false;
  let opener = null; // the element that had the focus when the palette opened (it may be redrawn while the palette is open)
  let downOnBackdrop = false;
  const isOpen = () => dialog.open === true;

  function select(id, scroll) {
    selectedId = id;
    for (const [key, o] of options) setAttr(o.el, 'aria-selected', key === id ? 'true' : 'false');
    const o = options.get(id);
    setAttr(input, 'aria-activedescendant', o ? o.el.id : null);
    if (o && scroll && results[0]?.item.id === id) list.scrollTop = 0; // the first result: its heading comes into view too
    else if (o && scroll && typeof o.el.scrollIntoView === 'function') o.el.scrollIntoView({ block: 'nearest' });
  }

  function refresh() {
    setHidden(list, helpMode);
    setHidden(help, !helpMode);
    if (helpMode) {
      setText(state, host.keysOn() ? 'Single-key shortcuts are on. Turn them off from the palette (type ">").' : 'Single-key shortcuts are off. Turn them on from the palette (type ">").');
      setAttr(input, 'aria-activedescendant', null);
      setAttr(input, 'aria-expanded', 'false');
      setHidden(empty, true);
      return;
    }
    results = search(host.index(), input.value);
    // With an empty text the results come under headings (what needs attention, where to go, what to show); a typed query is a
    // plain ranked list.
    const prefix = parseQuery(input.value);
    setData(list, 'query', prefix.text.trim() ? '' : null); // with a text, the title is dimmed so the matched letters stand out
    const entries = [];
    let heading = '';
    for (const r of results) {
      const label = prefix.text.trim() ? null : headingOf(r.item, prefix.type);
      if (label && label !== heading) entries.push({ head: true, label });
      if (label) heading = label;
      entries.push(heading && !prefix.text.trim() ? { ...r, under: headingId(heading) } : r);
    }
    syncList(
      list,
      entries,
      (e) => (e.head ? `h:${e.label}` : e.item.id),
      (e) => {
        if (e.head) return createHeading(e.label);
        const o = createOption(++counter);
        options.set(e.item.id, o);
        o.el.addEventListener('click', () => choose(e.item.id));
        return o.el;
      },
      (el, e) => {
        if (e.head) {
          setText(el, e.label);
          return;
        }
        const r = e;
        const o = options.get(r.item.id);
        const sig = JSON.stringify([r.item.title, r.ranges, r.item.sub, r.item.type, r.item.key, r.item.right, host.keysOn()]);
        if (o.sig !== sig) {
          o.sig = sig;
          o.title.replaceChildren(...pieces(r.item.title, r.ranges).map((p) => (p.mark ? h('mark', { text: p.text }) : p.text)));
          setText(o.sub, r.item.sub);
          o.type.replaceChildren(...(r.item.key && host.keysOn() ? [kbd(r.item.key)] : [r.item.right || r.item.type]));
        }
        setAttr(o.el, 'aria-describedby', r.under || null);
        setIcon(o.svg, r.item.icon || TYPE_ICON[r.item.type] || 'grid');
        setData(o.el, 'type', r.item.type);
        setData(o.ico, 'tone', r.item.iconTone || r.item.tone || TYPE_TONE[r.item.type] || 'gray'); // the tint is the kind of thing, the corner dot its state
        setData(o.ico, 'st', r.item.st || null);
        setData(o.el, 'tone', r.item.tone || null);
      },
    );
    for (const id of [...options.keys()]) if (!results.some((r) => r.item.id === id)) options.delete(id);
    setHidden(empty, results.length > 0);
    setAttr(input, 'aria-expanded', results.length > 0 ? 'true' : 'false');
    setText(status, results.length ? `${results.length} ${results.length === 1 ? 'result' : 'results'}` : 'No results');
    select(results.some((r) => r.item.id === selectedId) ? selectedId : results[0]?.item.id ?? null, false);
  }

  function open({ query = '', help: showHelp = false } = {}) {
    if (!isOpen()) {
      opener = document.activeElement;
      dialog.showModal();
      host.hold?.(true);
    }
    helpMode = showHelp;
    input.value = query;
    selectedId = null;
    refresh();
    input.focus();
    if (query) input.setSelectionRange?.(query.length, query.length);
  }

  function close() {
    if (isOpen()) dialog.close();
  }

  function choose(id) {
    const hit = results.find((r) => r.item.id === id);
    if (!hit) return;
    if (hit.item.target.kind === 'action' && hit.item.target.name === 'help') {
      helpMode = true;
      input.value = '';
      refresh();
      input.focus();
      return;
    }
    close();
    host.choose(hit.item);
  }

  input.addEventListener('input', () => {
    helpMode = false;
    selectedId = null;
    refresh();
  });
  input.addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229) return; // 229: an IME is composing
    const at = results.findIndex((r) => r.item.id === selectedId);
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (helpMode || !results.length) return;
      const next = (at + (e.key === 'ArrowDown' ? 1 : -1) + results.length) % results.length;
      select(results[next].item.id, true);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      if (!helpMode && selectedId) choose(selectedId);
    }
  });
  list.addEventListener('mousedown', (e) => e.preventDefault()); // a click on an option keeps the focus in the input
  // The backdrop is the dialog element itself: it closes only when the press and the release both hit it (a drag that starts in the
  // field and ends outside must not close it).
  dialog.addEventListener('mousedown', (e) => {
    downOnBackdrop = e.target === dialog;
  });
  dialog.addEventListener('click', (e) => {
    const both = e.target === dialog && downOnBackdrop;
    downOnBackdrop = false;
    if (both) close();
  });
  // Where the focus goes when the palette closes and nothing else took it: the opener, unless it is gone or fading out (its row was
  // redrawn); then the list.
  function restoreFocus() {
    if (opener && opener.isConnected && !opener.closest?.('[inert], [data-exit]')) {
      opener.focus({ preventScroll: true });
      return;
    }
    // While the slide-over is open the list is inert: the pane's Back button takes the focus.
    const back = document.getElementById('win')?.dataset.detail !== undefined ? document.getElementById('detail')?.querySelector('.back') : null;
    (back || document.getElementById('list'))?.focus({ preventScroll: true });
  }
  dialog.addEventListener('close', () => {
    host.hold?.(false);
    // The browser returns the focus to the opener; this covers one that does not, unless a choice already moved the focus. When it
    // cannot (the opener is gone) the focus is still on the field inside the closed dialog, or on <body>.
    const active = document.activeElement;
    if (!active || active === document.body || dialog.contains(active)) restoreFocus();
    opener = null;
  });

  button.hidden = false;
  setAttr(button, 'aria-keyshortcuts', 'Control+K Meta+K');
  const caps = button.querySelectorAll?.('.kbd') || []; // two caps: the modifier and the letter
  if (caps[0]) setText(caps[0], MAC ? '⌘' : 'Ctrl');
  button.addEventListener('click', () => (isOpen() ? close() : open()));

  return {
    open,
    close,
    toggle: () => (isOpen() ? close() : open()),
    refresh: () => isOpen() && refresh(),
    get isOpen() {
      return isOpen();
    },
  };
}
