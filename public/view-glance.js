// The four counters under the command bar, one strip with a hairline between segments: Running, Waiting, Idle while waiting and
// Alerts. Each is a button that selects the first thing it counts (the alerts counter opens the alert panel). A segment is a small
// status dot, the number with its word, and one muted line under it (where, how long, which machine). Colour only where it means
// something (the dot, and the number of an unread error); a count of zero is quiet. These four are the only rolling digits of the
// page, and the digit strips are hidden from a screen reader: the button's name is the value and its words ("6 running").

import { coarse } from './format.js';
import { h, setAttr, setData, setText } from './dom.js';
import { ticker } from './motion.js';

const CHIPS = [
  { id: 'running', word: 'running' },
  { id: 'waiting', word: 'waiting' },
  { id: 'idle', word: 'idle while waiting' },
  { id: 'alerts', word: 'alerts' },
];

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

// "builder 4 · mac 1 · main 1": the first three, then "+N". "mac-mini 12m" for the idle ones.
const listed = (items, text, limit = 3) => [...items.slice(0, limit).map(text), items.length > limit ? `+${items.length - limit}` : ''].filter(Boolean).join(' · ');

// root: the #glance element. host: { select(sel) }.
export function mount(root, host) {
  const chips = Object.fromEntries(
    CHIPS.map((c) => {
      const value = h('b');
      const word = h('span', { class: 'w', text: c.word });
      const small = h('small');
      const led = h('i', { class: 'led', 'data-tone': 'gray', 'aria-hidden': 'true' });
      const el = h('button', { class: 'chip', type: 'button', 'data-chip': c.id }, led, h('span', { class: 'top' }, value, word), small);
      const chip = { el, led, small, word: c.word, value: ticker(value), count: 0, target: '' };
      el.addEventListener('click', () => chip.target && host.select(chip.target));
      root.append(el);
      return [c.id, chip];
    }),
  );
  // One counter: its number, its quiet look at zero, the line under it, its target. The name of the button is the number and its word
  // only; the line under it is the tooltip.
  function set(chip, count, sub, target) {
    chip.count = count;
    setData(chip.el, 'zero', count === 0 ? '' : null);
    chip.value.set(count);
    setText(chip.small, sub);
    chip.target = target;
    setAttr(chip.el, 'aria-label', `${count} ${chip.word}`);
    setAttr(chip.el, 'aria-disabled', target ? null : 'true');
    setAttr(chip.el, 'title', sub ? `${count} ${chip.word} · ${sub}` : `${count} ${chip.word}`);
  }
  return {
    // counts: from buildList, with `alerts: { count, error, errors }` (notify-model.js bellOf) added by the page.
    update(counts) {
      const { running, waiting, targets } = counts;
      const alerts = counts.alerts ?? { count: 0, error: false, errors: 0 };
      const idle = counts.idle ?? [];
      set(chips.running, running, running ? listed(counts.runningBy ?? [], (x) => `${x.name} ${x.n}`) : 'nothing running', targets.running);
      setData(chips.running.led, 'tone', running ? 'blue' : 'gray');
      const waits = [counts.waitLongestSec !== null && counts.waitLongestSec !== undefined ? `longest ${coarse(counts.waitLongestSec)}` : '', counts.waitP90Sec ? `p90 ${coarse(counts.waitP90Sec)}` : ''].filter(Boolean);
      set(chips.waiting, waiting, waiting ? waits.join(' · ') : 'none waiting', targets.waiting);
      set(chips.idle, idle.length, idle.length ? listed(idle, (x) => `${x.name} ${coarse(x.idleMs / 1000)}`, 2) : 'none idle', targets.idle);
      setData(chips.idle.el, 'warn', idle.length ? '' : null); // amber: capacity that waiting jobs could use
      setData(chips.idle.led, 'tone', idle.length ? 'orange' : 'gray');
      set(chips.alerts, alerts.count, alerts.count ? (alerts.errors ? plural(alerts.errors, 'error') : 'unread') : 'none unread', 'alerts');
      setData(chips.alerts.el, 'bad', alerts.error ? '' : null);
      setData(chips.alerts.led, 'tone', alerts.error ? 'red' : alerts.count ? 'orange' : 'gray');
    },
  };
}
