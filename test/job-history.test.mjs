// The daily totals of the scheduler's history.csv (src/jobhistory.mjs, collectors/job-history.mjs). Invented rows; the format only.

import test from 'node:test';
import assert from 'node:assert/strict';
import { aggregate, normalizeHistory, parseRow, secondsOf } from '../src/jobhistory.mjs';
import * as collector from '../collectors/job-history.mjs';
import { cleanEntry } from '../src/journal.mjs';
import { helpers } from '../src/quote.mjs';

const ROWS = [
  '2026-12-13T14:02:11,win-run,builder,95.3,0,False,app-wt-docs',
  '2026-12-13T14:09:40,gate,builder,1,234.5,0,False,app-wt-docs', // en-US: the thousands separator is a comma, inside the seconds
  '2026-12-13T15:01:00,gate,builder,1 234,5,0,False,app-wt-docs', // fr-FR: a space and a decimal comma
  '2026-12-13T15:20:00,compile,mini,12.0,101,False,app-wt-b',
  '2026-12-13T15:30:00,compile,mini,3.0,,True,app-wt-b',
  '2026-12-12T09:00:00,gate,builder,60.0,0,False,app-wt-docs',
  'not a row',
  '',
];

test('seconds in the writer’s number format: plain, comma thousands, space thousands with a decimal comma', () => {
  assert.equal(secondsOf('95.3'), 95.3);
  assert.equal(secondsOf('1,234.5'), 1234.5);
  assert.equal(secondsOf('1 234,5'), 1234.5);
  assert.equal(secondsOf('1\u00a0234,5'), 1234.5);
  assert.equal(secondsOf('1.234.567,8'), 1234567.8);
  assert.equal(secondsOf('42'), 42);
  assert.equal(secondsOf('fast'), undefined);
});

test('L5: any number of decimals, the last separator starts them; three digits after a lone separator are a thousands group of nothing readable', () => {
  assert.equal(secondsOf('95.25'), 95.25);
  assert.equal(secondsOf('1,234.56'), 1234.56);
  assert.equal(secondsOf('1 234,567'), 1234.567, 'a space before it: the comma is the decimal one');
  assert.equal(secondsOf('1,234.567'), 1234.567);
  assert.equal(secondsOf('95,5'), 95.5);
  assert.equal(secondsOf('0.05'), 0.05);
  assert.equal(parseRow('2026-12-13T14:02:11,win-run,builder,95.25,0,False,app-wt-docs').sec, 95.25, 'in a row');
  for (const unreadable of ['1,234', '1.234.567', '95.123', '95.', '.5', '1.2.3x']) assert.equal(secondsOf(unreadable), undefined, unreadable);
});

test('a row: the fields around the seconds are fixed, the seconds are what lies between them', () => {
  assert.deepEqual(parseRow(ROWS[1]), { day: '2026-12-13', class: 'gate', machine: 'builder', sec: 1234.5, exit: 0, abandoned: false, worktree: 'app-wt-docs' });
  assert.equal(parseRow(ROWS[4]).exit, null, 'an empty exit is not zero');
  assert.equal(parseRow(ROWS[4]).abandoned, true);
  for (const bad of ['not a row', '', 'a,b,c', '2026-12-13T14:02:11,c,m,x,0,False,w', 'yesterday,c,m,1.0,0,False,w']) assert.equal(parseRow(bad), null, bad);
});

test('aggregate: per day the jobs, the busy seconds, the failed and the abandoned, the classes, the machines and the gates per worktree', () => {
  const { days, rows, bad } = aggregate(ROWS);
  assert.equal(rows, 6);
  assert.equal(bad, 1, 'one line is not a row; an empty line is nothing');
  assert.deepEqual(days.map((d) => d.day), ['2026-12-13', '2026-12-12'], 'newest first');
  const d = days[0];
  assert.equal(d.jobs, 5);
  assert.equal(d.busySec, Math.round(95.3 + 1234.5 + 1234.5 + 12 + 3));
  assert.equal(d.failed, 1, 'exit 101; the abandoned one with no exit is only abandoned');
  assert.equal(d.abandoned, 1);
  assert.deepEqual(d.gates, { 'app-wt-docs': 2 });
  assert.deepEqual(d.byMachine.builder, { n: 3, sec: Math.round(95.3 + 1234.5 + 1234.5) });
  assert.deepEqual(Object.keys(d.byClass), ['gate', 'win-run', 'compile']);
  assert.equal(aggregate(ROWS, { days: 1 }).days.length, 1);
  assert.deepEqual(aggregate(ROWS, { gate: /^compile$/ }).days[0].gates, { 'app-wt-b': 2 }, 'the class of a gate is a pattern');
});

test('normalizeHistory bounds what a collector hands over', () => {
  const h = normalizeHistory({ days: [{ day: '2026-12-13', jobs: 3, busySec: -5, failed: 'x', byClass: { a: { n: 1, sec: 2.5 } }, gates: { w: 4 } }, { day: 'today' }], rows: 3 });
  assert.equal(h.days.length, 1);
  assert.deepEqual([h.days[0].busySec, h.days[0].failed], [0, 0], 'a bad figure is 0');
  assert.deepEqual(h.days[0].byClass.a, { n: 1, sec: 0 });
  assert.deepEqual(normalizeHistory(null).days, []);
});

test('the collector: validates its options, reads the tail of the file, says when the file is missing', () => {
  assert.match(collector.validate({}).join(), /path is required/);
  assert.match(collector.validate({ path: 'h.csv', days: 99 }).join(), /days/);
  assert.match(collector.validate({ path: 'h.csv', rows: 5 }).join(), /rows/);
  assert.match(collector.validate({ path: 'h.csv', gateClass: '(a+)+' }).join(), /gateClass/);
  assert.deepEqual(collector.validate({ path: '~/jobs/history.csv', days: 7, rows: 1000, gateClass: '^gate' }), []);
  assert.match(collector.script('linux', { path: '/tmp/history.csv', rows: 777 }, helpers), /tail -n 777 "\$f"/);
  assert.match(collector.script('windows', { path: 'C:\\jobs\\history.csv' }, helpers), /Get-Content -LiteralPath \$f -Tail 5000/);
  const r = collector.parse(ROWS.join('\n'), {});
  assert.equal(r.history.days.length, 2);
  assert.equal(r.notes, undefined);
  const missing = collector.parse('!nofile\n', {});
  assert.equal(missing.history.missing, true);
  assert.equal(missing.notes[0].value, 'file not found');
  const junk = collector.parse(Array(10).fill('this is not a csv').join('\n'), {});
  assert.match(junk.notes[0].value, /10 lines are not rows/);
});

test('the journal entry keeps the optional laptop wait estimate of a placement, and only a number', () => {
  const base = { schema: 'job-journal/1', id: 'a1', state: 'done', origin: { machine: 'main' }, placement: { kind: 'fallback', machine: 'main', reason: 'laptop wait ~75 min > 60: desktop' } };
  assert.equal(cleanEntry({ ...base, placement: { ...base.placement, waitEstimateMin: 75 } }).placement.waitEstimateMin, 75);
  assert.equal('waitEstimateMin' in cleanEntry(base).placement, false, 'no key when the writer gave none');
  for (const bad of [-1, '75', null, NaN]) assert.equal('waitEstimateMin' in cleanEntry({ ...base, placement: { ...base.placement, waitEstimateMin: bad } }).placement, false, String(bad));
  assert.equal(cleanEntry(base).placement.reason, 'laptop wait ~75 min > 60: desktop');
});

test('L4: a read that went to the first line of its window leaves the oldest, partial day out and says how many days it covers', () => {
  const day = (d, n) => Array.from({ length: n }, (_, i) => `2026-12-${d}T10:${String(i % 60).padStart(2, '0')}:00,win-run,builder,10.0,0,False,app-wt-docs`);
  const lines = [...day('11', 10), ...day('12', 45), ...day('13', 45)]; // 100 lines: the first day is only the end of its day
  const cut = collector.parse(lines.join('\n'), { rows: 100 });
  assert.deepEqual(cut.history.days.map((d) => [d.day, d.jobs]), [['2026-12-13', 45], ['2026-12-12', 45]], 'the partial day would have said 10 jobs');
  assert.deepEqual([cut.history.truncated, cut.history.covers], [true, 2]);
  const whole = collector.parse(lines.join('\n'), { rows: 101 });
  assert.deepEqual(whole.history.days.map((d) => d.jobs), [45, 45, 10], 'a file the read has all of is counted whole');
  assert.deepEqual([whole.history.truncated, whole.history.covers], [false, 3]);
  const one = collector.parse(day('13', 100).join('\n'), { rows: 100 });
  assert.deepEqual([one.history.days.length, one.history.days[0].jobs, one.history.truncated], [1, 100, true], 'the only day is kept: it is all there is, and the flag says it may be partial');
  assert.equal(aggregate(lines, { cut: true, days: 1 }).days.length, 1);
  assert.equal(normalizeHistory(cut.history).covers, 2);
  assert.equal(normalizeHistory(cut.history).truncated, true);
});
