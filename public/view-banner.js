// The config banner (config.error) and the warnings pill (config.warnings). Messages come from the monitor's own validation and are
// set as text.

import { h, setText, syncList } from './dom.js';
import { clockTime } from './format.js';

const SHOWN = 3;

// root: the #banner element, role="alert" and hidden in index.html. Not dismissible: it goes when the config is valid again.
export function mount(root) {
  const lead = h('div', { class: 'banner-lead' }, h('b', { text: 'Config not applied:' }), ' the monitor keeps the last valid config. Since ');
  const since = h('time');
  lead.append(since, '.');
  const list = h('ul', { class: 'banner-list' });
  const more = h('button', { class: 'link', type: 'button' });
  root.append(lead, list, more);
  let expanded = false;
  let last = null;
  more.addEventListener('click', () => {
    expanded = !expanded;
    if (last) draw(last);
  });
  function draw(error) {
    const shown = expanded ? error.messages : error.messages.slice(0, SHOWN);
    syncList(list, shown.map((text, i) => ({ text, i })), (m) => m.i, () => h('li'), (el, m) => setText(el, m.text));
    more.hidden = error.messages.length <= SHOWN;
    setText(more, expanded ? 'Show fewer' : `Show all (${error.messages.length})`);
  }
  return {
    update(model) {
      const error = model.state.config.error;
      root.hidden = !error;
      last = error;
      if (!error) {
        expanded = false;
        return;
      }
      setText(since, clockTime(error.at));
      draw(error);
    },
  };
}

// root: the <details id="warns"> in the bar: a pill ("1 warning") that opens the list.
export function mountWarnings(root) {
  const summary = h('summary', { class: 'pill warn' }, h('span', { class: 'dot', 'data-tone': 'orange' }), h('span'));
  const list = h('ul', { class: 'warn-list' });
  root.append(summary, list);
  return {
    update(model) {
      const warnings = model.state.config.warnings;
      root.hidden = warnings.length === 0;
      setText(summary.lastChild, `${warnings.length} ${warnings.length === 1 ? 'warning' : 'warnings'}`);
      syncList(list, warnings.map((text, i) => ({ text, i })), (w) => w.i, () => h('li'), (el, w) => setText(el, w.text));
    },
  };
}
