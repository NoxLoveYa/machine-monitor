// The open alerts of the data at every look, tracked against the episodes in the store.

import { deriveAll, trackAlerts } from './notify-model.js';

// -> { refresh(state, now) -> { alerts, news } }. `news`: the alerts a notice is for (new, back or worse, and not read).
export function createAlertSession(store) {
  let firstLook = true; // the first draw with data is the baseline: what is open then is not "new"
  return {
    refresh(state, now) {
      const memory = store.memory();
      const tracked = trackAlerts(memory, deriveAll(state, now, memory.open, memory.watch), now, { baseline: firstLook });
      firstLook = false;
      store.commit(tracked.memory);
      return { alerts: tracked.alerts, news: tracked.fresh.filter((a) => !store.isRead(a)) };
    },
  };
}
