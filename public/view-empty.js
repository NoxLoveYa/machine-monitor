// Empty states: "nothing matches the filter" and "no machines yet". Fixed texts; nothing here comes from machine data.

import { h, canCopy, setHidden } from './dom.js';

const FILTER_NAME = { running: 'Running', attention: 'Attention' };

// A block for a view whose filter left nothing: `Nothing matches "Running"` and a "Show all" button.
export function mountNoMatch(root) {
  const message = h('span');
  const button = h('button', { class: 'link', type: 'button', text: 'Show all' });
  const el = h('div', { class: 'nomatch card', hidden: true }, message, button);
  root.append(el);
  let ctx = null;
  button.addEventListener('click', () => ctx && ctx.setFilter(''));
  return {
    // `shown`: how many items the view draws. The block shows when none and a filter is on.
    update(shown, filter, c) {
      ctx = c;
      setHidden(el, shown > 0 || !FILTER_NAME[filter]);
      const text = `Nothing matches "${FILTER_NAME[filter] || ''}"`;
      if (message.textContent !== text) message.textContent = text;
    },
  };
}

const COMMANDS = ['machine-monitor add laptop --ssh alice@laptop --name Laptop', 'machine-monitor add desktop'];

// The card shown when the data arrived and has no machine.
export function mountNoMachines(root) {
  const rows = COMMANDS.map((command) => {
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
    return h('div', { class: 'cmd' }, h('code', { text: command }), copy);
  });
  const el = h('section', { class: 'empty card', hidden: true }, h('h2', { text: 'No machines yet' }), h('p', { text: 'Add one; a running monitor picks it up within 2 seconds.' }), rows);
  root.append(el);
  return {
    update(show) {
      setHidden(el, !show);
    },
  };
}
