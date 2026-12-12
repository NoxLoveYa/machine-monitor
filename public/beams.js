// The running-row beam: the only continuous motion besides the connecting loader. A row gets data-beam="run" (animated) when it is
// running, on screen, on a live machine with fresh data, and the page's connection is live; at most 12 rows, in DOM order
// (pickBeams). Other running rows get data-beam="still" (a static line). CSS draws both and stops them for a hidden tab,
// a lost connection and reduced motion.

import { setData } from './dom.js';
import { pickBeams, isLive } from './model.js';

const FRESH_MIN_MS = 10000;

// The machine ids whose data is live and recent enough for a moving beam to be honest.
export function freshMachines(state, now) {
  return new Set(state.machines.filter((m) => isLive(m) && m.updatedAt && now - m.updatedAt < Math.max(FRESH_MIN_MS, 3 * (m.intervalMs || 3000))).map((m) => m.id));
}

// One observer for all rows: data-vis marks the rows on screen. Without IntersectionObserver every row counts as on screen.
export function mountBeams(onChange) {
  const observed = new Set();
  const observer =
    typeof IntersectionObserver === 'function'
      ? new IntersectionObserver((entries) => {
          for (const e of entries) setData(e.target, 'vis', e.isIntersecting ? '' : null);
          onChange();
        })
      : null;
  return {
    // rows: the .job elements of the view that is shown, in DOM order. ctx: { fresh: Set of machine ids, connected }.
    apply(rows, { fresh, connected }) {
      if (observer) {
        for (const el of rows) {
          if (observed.has(el)) continue;
          observed.add(el);
          observer.observe(el);
        }
        for (const el of observed) {
          if (el.isConnected) continue;
          observed.delete(el);
          observer.unobserve(el);
        }
      }
      const items = rows.map((el) => ({ el, key: el.dataset.openKey || '', state: el.dataset.state, visible: !observer || 'vis' in el.dataset, live: !el.classList.contains('dim'), fresh: fresh.has((el.dataset.openKey || '').split('/')[0]) }));
      const picked = pickBeams(items, { connected });
      for (const it of items) setData(it.el, 'beam', it.state === 'running' && it.live ? (picked.has(it.key) ? 'run' : 'still') : null);
    },
  };
}
