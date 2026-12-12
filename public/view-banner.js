// The strip under the command bar that says the config was not applied (the monitor keeps running on the last valid one). The
// messages come from the monitor's own validation and are set as text. Shown only while there is an error.

import { h, setHidden, setText } from './dom.js';
import { icon } from './icons.js';

// root: the #banner element. host: { select(sel) } (the button opens the notice pane).
export function mount(root, host) {
  const text = h('span', { class: 'bt' });
  const more = h('button', { class: 'link', type: 'button', text: 'Details' });
  root.append(icon('warn'), text, more);
  more.addEventListener('click', () => host.select('notice:config-error'));
  return {
    update(state) {
      const error = state.config.error;
      setHidden(root, !error);
      if (error) setText(text, `Config not applied: ${error.messages[0] || 'the file has an error'}. The monitor keeps the last valid config.`);
    },
  };
}
