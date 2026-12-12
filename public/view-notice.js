// The detail pane of a notice: the config error that kept the last valid config, the config warnings (the messages come from the
// monitor's own validation and are set as text), or the whole of Needs attention when it has more rows than the list shows.

import { h, setData, setHidden, setText, syncList } from './dom.js';
import { clockTime } from './format.js';
import { block, iconBox } from './detail-parts.js';
import { attentionRows } from './list-model.js';
import { createRow, updateRow } from './list-row.js';

// host: { select(row) } for a click on one of the rows of the attention pane.
export function mountNotice(host) {
  const icoBox = iconBox('warn', 'red', true);
  const title = h('h2');
  const crumbs = h('p', { class: 'crumbs' });
  const list = h('ul', { class: 'messages' });
  const hint = h('p', { class: 'muted' });
  const messages = block('Messages', list, hint);
  const rowsList = h('div', { class: 'jl', role: 'list', 'aria-label': 'Needs attention' });
  const rows = block('Everything that needs attention', rowsList);
  const el = h('div', { class: 'dv' }, h('div', { class: 'd-head' }, icoBox.el, h('div', { class: 'hx' }, title, crumbs)), messages.el, rows.el);

  function update(data, ctx) {
    const { error, warnings } = ctx.state.config;
    const attention = data.name === 'attention';
    setHidden(messages.el, attention);
    setHidden(rows.el, !attention);
    if (attention) {
      const all = attentionRows(ctx.state, ctx.now);
      icoBox.set('warn', 'orange');
      setText(title, 'Needs attention');
      setText(crumbs, `${all.length} ${all.length === 1 ? 'thing needs' : 'things need'} a look: failed jobs of the last hour, machines that do not answer, config notices.`);
      syncList(rowsList, all, (r) => r.key, () => createRow(host, { inPane: true }), (rowEl, r) => updateRow(rowEl, r, false));
      return;
    }
    const isError = data.name === 'config-error' && error;
    icoBox.set('warn', isError ? 'red' : 'orange');
    setText(title, isError ? 'Config not applied' : 'Config warnings');
    setText(crumbs, isError ? `The monitor keeps the last valid config. Since ${clockTime(error.at)}.` : 'The config is applied; these parts of it need a look.');
    setData(list, 'tone', isError ? 'red' : 'orange');
    setText(hint, isError ? 'Fix the file and save it: a running monitor reloads it within 2 seconds.' : '');
    setHidden(hint, !isError);
    const texts = isError ? error.messages : warnings;
    syncList(list, texts.map((text, i) => ({ text, i })), (m) => m.i, () => h('li'), (li, m) => setText(li, m.text));
  }

  return { el, update };
}
