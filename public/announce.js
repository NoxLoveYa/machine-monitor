// The hidden live region (#live): failures and completions for assistive tech, at most one message per interval. Nothing is
// queued while the page is hidden (nobody hears it, and it would all arrive at once), and a long queue becomes one summary.

import { setText } from './dom.js';

const MAX_LISTED = 3;

// [{ type: 'done' | 'failed', text }] -> one sentence: the texts joined when there are few, else "12 jobs finished, 3 failed".
export function announcement(items) {
  if (items.length <= MAX_LISTED) return items.map((i) => i.text).join('. ');
  const failed = items.filter((i) => i.type === 'failed').length;
  return `${items.length} jobs finished${failed ? `, ${failed} failed` : ''}`;
}

// `el`: the live region. `hidden`: () => is the page hidden. `everyMs`: the least time between two messages; the message is removed
// after `clearAfterMs`, so the same sentence later is a change again.
export function createAnnouncer(el, hidden, { everyMs = 5000, clearAfterMs = 3000 } = {}) {
  let queue = [];
  let wroteAt = -Infinity;
  return {
    add(item) {
      if (!hidden()) queue.push(item);
    },
    // Called on every render with the clock in ms.
    flush(t) {
      if (hidden()) {
        queue = [];
        return;
      }
      if (queue.length && t - wroteAt >= everyMs) {
        const text = announcement(queue);
        queue = [];
        if (el.textContent === text) setText(el, '');
        setText(el, text);
        wroteAt = t;
      } else if (!queue.length && el.textContent && t - wroteAt >= clearAfterMs) {
        setText(el, '');
      }
    },
    get pending() {
      return queue.length;
    },
  };
}
