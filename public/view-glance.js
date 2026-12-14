// The four counters under the command bar, one strip with a hairline between segments: running, queued, unread alerts, machines
// healthy. Each is a button that selects the first thing it counts (the alerts counter opens the alert panel). A segment is a small
// status dot, the number and a muted label; colour only where it means something (the dot, and the number of an unread error or an
// unhealthy machine); a count of zero is quiet.

import { h, setAttr, setData, setText } from './dom.js';
import { ticker } from './motion.js';

const CHIPS = [{ id: 'running' }, { id: 'queued' }, { id: 'alerts' }, { id: 'fleet' }];

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

// root: the #glance element. host: { select(sel) }.
export function mount(root, host) {
  const chips = Object.fromEntries(
    CHIPS.map((c) => {
      const value = h('b');
      const small = h('small');
      const led = h('i', { class: 'led', 'data-tone': 'gray', 'aria-hidden': 'true' });
      const el = h('button', { class: 'chip', type: 'button', 'data-chip': c.id }, led, value, small);
      const chip = { el, led, small, value: ticker(value), target: '' };
      el.addEventListener('click', () => chip.target && host.select(chip.target));
      root.append(el);
      return [c.id, chip];
    }),
  );
  // On a small screen the counters scroll sideways: the edge that has more to see gets a fade (data-more-l / data-more-r, CSS does it).
  // The layout is read only on a small screen (on a wide one the counters do not scroll), never after every render of a wide page.
  const narrow = typeof matchMedia === 'function' ? matchMedia('(max-width: 900px)') : null;
  function hints() {
    if (narrow && !narrow.matches) {
      setData(root, 'moreL', null);
      setData(root, 'moreR', null);
      return;
    }
    const max = root.scrollWidth - root.clientWidth;
    setData(root, 'moreL', root.scrollLeft > 2 ? '' : null);
    setData(root, 'moreR', max > 2 && root.scrollLeft < max - 2 ? '' : null);
  }
  root.addEventListener('scroll', hints, { passive: true });
  if (typeof window !== 'undefined') window.addEventListener('resize', hints);
  if (narrow) {
    if (narrow.addEventListener) narrow.addEventListener('change', hints);
    else if (narrow.addListener) narrow.addListener(hints);
  }
  return {
    // counts: from buildList, with `alerts: { count, error }` (notify-model.js bellOf) added by the page.
    update(counts) {
      const { running, queued, trouble, targets } = counts;
      const alerts = counts.alerts ?? { count: 0, error: false };
      // A zero is quiet (--text-3): colour and brightness only where something is going on. Never the machines' ratio (3/3 is a fact).
      setData(chips.running.el, 'zero', running === 0 ? '' : null);
      setData(chips.queued.el, 'zero', queued === 0 ? '' : null);
      setData(chips.alerts.el, 'zero', alerts.count === 0 ? '' : null);
      chips.running.value.set(running);
      setData(chips.running.led, 'tone', running ? 'blue' : 'gray');
      setText(chips.running.small, running ? `running on ${plural(counts.runningOn, 'machine')}` : 'nothing running');
      chips.running.target = targets.running;
      chips.queued.value.set(queued);
      setText(chips.queued.small, 'queued');
      chips.queued.target = targets.queued;
      chips.alerts.value.set(alerts.count);
      setData(chips.alerts.el, 'bad', alerts.error ? '' : null);
      setData(chips.alerts.led, 'tone', alerts.error ? 'red' : alerts.count ? 'orange' : 'gray');
      setText(chips.alerts.small, alerts.count ? `unread ${alerts.count === 1 ? 'alert' : 'alerts'}${alerts.error ? ' · an error' : ''}` : 'no unread alerts');
      chips.alerts.target = 'alerts';
      chips.fleet.value.set(`${counts.healthy}/${counts.total}`);
      setData(chips.fleet.el, 'warn', trouble ? '' : null);
      setData(chips.fleet.led, 'tone', trouble ? (trouble.status === 'offline' ? 'gray' : 'orange') : counts.total === 0 ? 'gray' : 'green');
      setText(chips.fleet.small, trouble ? `${trouble.name} ${trouble.status}${trouble.reason ? ` · ${trouble.reason}` : ''}` : counts.total === 0 ? 'no machines yet' : 'machines healthy');
      chips.fleet.target = targets.fleet;
      for (const chip of Object.values(chips)) {
        setAttr(chip.el, 'aria-disabled', chip.target ? null : 'true');
        setAttr(chip.el, 'title', chip.small.textContent); // a long label is clipped to one line (on a phone the counter widens to 240px first); the tooltip has all of it
      }
      hints();
    },
  };
}
