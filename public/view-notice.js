// The detail pane of a config notice: the config error that kept the last valid config, or the config warnings (the messages come from
// the monitor's own validation and are set as text). Everything else that needs a look is an alert, behind the bell (view-notify.js).

import { h, setData, setText, syncList } from './dom.js';
import { clockTime } from './format.js';
import { block, headIcon } from './detail-parts.js';

export function mountNotice() {
  const head = headIcon();
  head.set('warn', 'orange');
  const title = h('h2');
  const crumbs = h('p', { class: 'crumbs' });
  const list = h('ul', { class: 'messages' });
  const hint = h('p', { class: 'muted' });
  const messages = block('Messages', list, hint);
  const el = h('div', { class: 'dv' }, h('div', { class: 'd-head' }, head.el, h('div', { class: 'hx' }, title, crumbs)), messages.el);

  function update(data, ctx) {
    const { error, warnings } = ctx.state.config;
    const isError = data.name === 'config-error' && error;
    setText(title, isError ? 'Config not applied' : 'Config warnings');
    setText(crumbs, isError ? `The monitor keeps the last valid config. Since ${clockTime(error.at)}.` : 'The config is applied; these parts of it need a look.');
    setData(list, 'tone', isError ? 'red' : 'orange');
    head.set('warn', isError ? 'red' : 'orange');
    setText(hint, isError ? 'Fix the file and save it: a running monitor reloads it within 2 seconds.' : '');
    hint.hidden = !isError;
    const texts = isError ? error.messages : warnings;
    syncList(list, texts.map((text, i) => ({ text, i })), (m) => m.i, () => h('li'), (li, m) => setText(li, m.text));
  }

  return { el, update };
}
