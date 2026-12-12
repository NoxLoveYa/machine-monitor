import test from 'node:test';
import assert from 'node:assert/strict';
import { announcement, createAnnouncer } from '../public/announce.js';

const item = (type, n) => ({ type, text: `job ${n} ${type} on A` });

test('announcement: up to three are listed, more become one summary', () => {
  assert.equal(announcement([item('done', 1), item('failed', 2)]), 'job 1 done on A. job 2 failed on A');
  assert.equal(announcement(Array.from({ length: 12 }, (_, i) => item(i < 3 ? 'failed' : 'done', i))), '12 jobs finished, 3 failed');
  assert.equal(announcement(Array.from({ length: 4 }, (_, i) => item('done', i))), '4 jobs finished', 'no failures: no ", 0 failed"');
});

test('announcer: one message per interval, a summary for a burst, nothing queued while the page is hidden', () => {
  const el = { textContent: '' };
  let hidden = false;
  const a = createAnnouncer(el, () => hidden, { everyMs: 5000, clearAfterMs: 3000 });
  a.add(item('done', 1));
  a.flush(0);
  assert.equal(el.textContent, 'job 1 done on A');
  for (let i = 0; i < 12; i++) a.add(item(i === 0 ? 'failed' : 'done', i));
  a.flush(1000);
  assert.equal(el.textContent, 'job 1 done on A', 'too soon: kept for the next message');
  a.flush(6000);
  assert.equal(el.textContent, '12 jobs finished, 1 failed', 'one summary, not twelve sentences');
  assert.equal(a.pending, 0);

  hidden = true;
  for (let i = 0; i < 50; i++) a.add(item('done', i));
  assert.equal(a.pending, 0, 'nothing is queued while hidden');
  hidden = false;
  a.flush(60_000);
  assert.equal(el.textContent, '', 'nothing from the hidden time is read out when the page returns; the old message is cleared');
  assert.equal(a.pending, 0);
});

test('announcer: items queued before the page was hidden are dropped, the same sentence twice is written again, the region is cleared', () => {
  const writes = [];
  let text = '';
  const el = {
    get textContent() {
      return text;
    },
    set textContent(v) {
      writes.push(v);
      text = v;
    },
  };
  let hidden = false;
  const a = createAnnouncer(el, () => hidden, { everyMs: 5000, clearAfterMs: 3000 });
  a.add(item('failed', 1));
  hidden = true;
  a.flush(0);
  hidden = false;
  a.flush(100);
  assert.deepEqual(writes, [], 'dropped when the page hid');

  a.add(item('failed', 1));
  a.flush(10_000);
  a.flush(11_000);
  assert.equal(text, 'job 1 failed on A', 'still there before the clear delay');
  a.flush(13_000);
  assert.equal(text, '', 'cleared after the delay');
  a.add(item('failed', 1));
  a.flush(20_000);
  assert.equal(text, 'job 1 failed on A', 'the same sentence again');

  writes.length = 0;
  a.add(item('failed', 1));
  a.flush(25_000); // identical text while the old one is still there: cleared first, then written
  assert.deepEqual(writes, ['', 'job 1 failed on A']);
});
