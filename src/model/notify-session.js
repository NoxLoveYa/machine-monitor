// The page's side of the alerts (docs/ux-redesign/alerts.md): at every draw the open alerts of the data, tracked against the episodes in the
// store. Kept apart from app.js so that a test can wire two tabs to one storage exactly as the page does.
// Rules that keep several tabs from fighting over the stored value:
//   - every draw starts from what the store holds now (`store.memory()`), never from a copy this tab kept;
//   - a draw that was only the echo of another tab's write (`follow`) shows what is stored and writes nothing;
//   - `store.commit` merges: it never replaces another tab's episode ids, History records or read marks.

import { deriveAll, trackAlerts } from './notify-model.js';

// -> { refresh(state, now, { follow }) -> { alerts, news } }. `news`: the alerts to toast (new, back or worse, and not read).
export function createAlertSession(store) {
  let firstLook = true; // the first draw with data is the baseline: what is open then is not "new"
  return {
    refresh(state, now, { follow = false } = {}) {
      const memory = store.memory();
      const tracked = trackAlerts(memory, deriveAll(state, now, memory.open, memory.watch), now, { baseline: firstLook });
      firstLook = false;
      if (!follow) store.commit(tracked.memory);
      return { alerts: tracked.alerts, news: follow ? [] : tracked.fresh.filter((a) => !store.isRead(a)) };
    },
  };
}
