// Empty states of the detail pane: "no machines yet" (with the commands that add one) and "nothing selected". Fixed texts; nothing
// here comes from machine data.

import { h, canCopy, setHidden } from './dom.js';
import { block, iconBox } from './detail-parts.js';

const COMMANDS = ['machine-monitor add laptop --ssh alice@laptop --name Laptop', 'machine-monitor add desktop'];

function commandRow(command) {
  const copy = h('button', { class: 'link', type: 'button', text: 'Copy' });
  copy.hidden = !canCopy();
  copy.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(command);
      copy.textContent = 'Copied';
      setTimeout(() => {
        copy.textContent = 'Copy';
      }, 1500);
    } catch {
      /* a clipboard that refuses leaves the command to select by hand */
    }
  });
  return h('div', { class: 'cmdline' }, h('code', { text: command }), copy);
}

// -> { el, show(kind) } with kind 'machines' (none configured) or 'selection' (nothing to show).
export function mountEmpty() {
  const head = (name, title, text) => h('div', { class: 'd-head' }, iconBox(name, 'gray', true).el, h('div', { class: 'hx' }, h('h2', { text: title }), h('p', { class: 'crumbs', text })));
  const machines = h(
    'section',
    { class: 'empty dv', hidden: true },
    head('server', 'No machines yet', 'The monitor is running but has nothing to watch.'),
    block('Add one', COMMANDS.map(commandRow), h('p', { class: 'muted', text: 'A running monitor picks it up within 2 seconds.' })).el,
  );
  const selection = h('section', { class: 'empty dv', hidden: true }, head('search', 'Nothing to show', 'Nothing matches. Clear the search with Esc, or pick another row.'));
  const el = h('div', {}, machines, selection);
  return {
    el,
    show(kind) {
      setHidden(machines, kind !== 'machines');
      setHidden(selection, kind !== 'selection');
    },
  };
}
