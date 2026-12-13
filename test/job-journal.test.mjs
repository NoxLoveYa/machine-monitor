import test from 'node:test';
import assert from 'node:assert/strict';
import { helpers } from '../src/quote.mjs';
import { normalizeResult } from '../src/normalize.mjs';
import * as journal from '../collectors/job-journal.mjs';
import { NOW, OFFSET, ago, inMonitorClock, finished, live, line, listing, proc } from './support/journal-fixtures.mjs';

const ctx = (extra = {}) => ({ os: 'windows', machine: 'main', memory: {}, shared: {}, now: NOW, ...extra });
const read = (lines, options = { dir: 'C:\\jobs\\journal' }, c = ctx()) => journal.parse(listing(lines), options, c);

// --- the script

test('script: the folder is a quoted literal, the newest keep + 50 names are read, nothing is written', () => {
  const win = journal.script('windows', { dir: 'C:\\jobs\\it\'s' }, helpers);
  assert.match(win, /\$d = 'C:\\jobs\\it''s'/);
  assert.match(win, /Select-Object -First 150/);
  assert.match(win, /\[IO\.File\]::Open\(.*'Open', 'Read', 'ReadWrite,Delete'\)/, 'read-only, shared with the writer');
  assert.doesNotMatch(win, /Set-Content|Out-File|Remove-Item|Move-Item|New-Item/);
  const sh = journal.script('linux', { dir: '~/jobs/journal', keep: 20 }, helpers);
  assert.match(sh, /^d="\$HOME"'\/jobs\/journal'$/m);
  assert.match(sh, /head -n 70 /);
  assert.match(sh, /ls -1r/);
  assert.doesNotMatch(sh, /\brm\b|\bmv\b|>\s*"?\$/);
  assert.throws(() => journal.script('linux', { dir: 'a\nb' }, helpers), /single-line/);
});

test('validate: dir, keep and the machine map', () => {
  assert.deepEqual(journal.validate({ dir: '/jobs' }), []);
  assert.deepEqual(journal.validate({ dir: '/jobs', keep: 200, machines: { builder: 'builder', 'mac-mini': 'mac-mini' } }), []);
  assert.match(journal.validate({})[0], /dir is required/);
  assert.match(journal.validate({ dir: '/jobs', keep: 0 })[0], /keep must be/);
  assert.match(journal.validate({ dir: '/jobs', keep: 201 })[0], /keep must be/);
  assert.match(journal.validate({ dir: '/jobs', keep: 1.5 })[0], /keep must be/);
  assert.match(journal.validate({ dir: '/jobs', machines: ['a'] })[0], /machines must be an object/);
  assert.match(journal.validate({ dir: '/jobs', machines: { builder: 'Not An Id' } })[0], /machines\.builder/);
});

// --- parse

test('parse: good entries come back cleaned, in the monitor\'s clock, whatever the origin\'s clock says (+3 h)', () => {
  const { journal: j, notes } = read([line(finished('20261213140211123-4242-a3f')), line(live('20261213140311456-4242-b4e'))]);
  assert.equal(notes, undefined);
  assert.equal(j.origin, 'main');
  assert.deepEqual(j.skipped, { unknownSchema: 0, bad: 0, big: 0 });
  assert.equal(j.entries.length, 2);
  const [done, running] = j.entries;
  assert.deepEqual(done.times, { requested: inMonitorClock(100_000), started: inMonitorClock(95_000), ended: inMonitorClock(30_000) });
  assert.equal(done.updated, inMonitorClock(30_000));
  assert.deepEqual(done.attempts[0], { n: 1, machine: 'builder', started: inMonitorClock(95_000), ended: inMonitorClock(30_000), outcome: 'ok', exit: 0, reason: undefined, runId: 'run-20261213140211123-4242-a3f', log: '/tmp/runs/20261213140211123-4242-a3f.log', link: ['run-20261213140211123-4242-a3f'] });
  assert.deepEqual(done.placement, { kind: 'fastest', machine: 'builder', preferred: 'builder', reason: 'fastest free', skipped: [{ machine: 'mac-mini', why: 'busy flag' }] });
  assert.equal(done.origin.pidStart, inMonitorClock(600_000), 'a process start is a time too');
  assert.equal(OFFSET, 10_800_000);
  assert.equal(running.state, 'running');
  assert.equal(running.attempts[0].ended, undefined);
  assert.equal(running.times.ended, undefined);
  assert.equal(running.exit, null);
  assert.equal(running.outcome, null);
  assert.deepEqual([done.kind, done.label, done.class, done.project, done.worktree, done.parent], ['test', 'cargo test -p core', 'win-run', 'app', 'app-wt-docs', null]);
});

test('parse: the machine map renames the scheduler\'s names; a name it does not list stays as it is', () => {
  const e = live('a1', { placement: { kind: 'fastest', machine: 'mini', preferred: 'builder', reason: 'fastest free', skipped: [{ machine: 'mini2', why: 'busy flag' }] }, wait: { since: ago(5000), position: 1, of: 2, machines: [{ machine: 'mini', why: 'unreachable', downSince: ago(60_000) }] } });
  e.attempts[0].machine = 'mini';
  const { journal: j } = read([line(e)], { dir: '/j', machines: { mini: 'mac-mini', main: 'desktop' } });
  const [out] = j.entries;
  assert.equal(out.attempts[0].machine, 'mac-mini');
  assert.equal(out.origin.machine, 'desktop');
  assert.equal(out.placement.machine, 'mac-mini');
  assert.equal(out.placement.preferred, 'builder', 'no mapping: the same name');
  assert.equal(out.placement.skipped[0].machine, 'mini2');
  assert.deepEqual(out.wait.machines, [{ machine: 'mac-mini', why: 'unreachable', downSince: inMonitorClock(60_000) }]);
  assert.equal(out.wait.since, inMonitorClock(5000));
});

test('parse: corrupt, big, other-schema and misnamed files are skipped and counted; a note says so', () => {
  const lines = [
    line(finished('good')),
    '>trunc.json\t{"schema":"job-journal/1","id":"trunc","sta',
    '>other.json\t' + JSON.stringify({ ...finished('other'), schema: 'job-journal/2' }),
    '>array.json\t[1,2]',
    '>misnamed.json\t' + JSON.stringify(finished('someone-else')),
    '>badstate.json\t' + JSON.stringify(finished('badstate', { state: 'exploded' })),
    '>noorigin.json\t' + JSON.stringify({ ...finished('noorigin'), origin: undefined }),
    '!big huge.json',
    'garbage that is no line',
  ];
  const { journal: j, notes } = read(lines);
  assert.deepEqual(j.entries.map((e) => e.id), ['good']);
  assert.deepEqual(j.skipped, { unknownSchema: 1, bad: 5, big: 1 });
  assert.equal(notes.length, 1);
  assert.equal(notes[0].value, '7 files skipped');
  assert.match(notes[0].detail, /1 unknown schema, 5 unreadable, 1 over 16 KB/);
});

test('parse: unknown fields are dropped, text is cut, a wrong type is left out', () => {
  const e = finished('x1', { label: 'L'.repeat(500), command: 'c'.repeat(3000), class: 'k'.repeat(100), evil: '<script>', kind: 'k'.repeat(50) });
  e.attempts[0].link = ['short', 'run-ok-1234', 'x'.repeat(200), 5, 'with\u0007control'];
  e.attempts[0].exit = 'seven';
  e.updated = 'yesterday';
  e.attempts.push('nonsense', null);
  e.placement.kind = 'by-magic';
  const [out] = read([line(e)]).journal.entries;
  assert.equal(out.label.length, 200);
  assert.equal(out.command.length, 1500);
  assert.equal(out.class.length, 40);
  assert.equal(out.kind.length, 20);
  assert.equal('evil' in out, false);
  assert.deepEqual(out.attempts[0].link, ['run-ok-1234']);
  assert.equal(out.attempts[0].exit, undefined);
  assert.equal(out.updated, undefined);
  assert.equal(out.attempts.length, 1);
  assert.equal(out.placement.kind, undefined);
});

test('parse: the live entries and the newest `keep` finished ones are kept, by the end time', () => {
  const lines = [];
  for (let i = 0; i < 130; i++) lines.push(line(finished(`f${String(i).padStart(3, '0')}`, { times: { requested: ago(500_000), started: ago(500_000), ended: ago(1_000_000 - i * 1000) } })));
  lines.push(line(live('l1')), line(live('l2')), line(live('l3')));
  const all = read(lines).journal.entries;
  assert.equal(all.length, 103);
  assert.equal(all.filter((e) => e.state === 'running').length, 3);
  const finishedIds = all.filter((e) => e.state === 'done').map((e) => e.id);
  assert.equal(finishedIds.length, 100);
  assert.ok(finishedIds.includes('f129') && finishedIds.includes('f030') && !finishedIds.includes('f029'), 'the 100 that ended last');
  const five = read(lines, { dir: '/j', keep: 5 }).journal.entries;
  assert.deepEqual(five.filter((e) => e.state === 'done').map((e) => e.id).sort(), ['f125', 'f126', 'f127', 'f128', 'f129']);
  assert.equal(five.filter((e) => e.state === 'running').length, 3, 'live entries are never cut');
});

test('parse: an owner that is gone, alive, or a recycled pid (another start time) is told on the origin', () => {
  const lines = [
    line(live('alive', { pid: 100, startedAgo: 120_000 })),
    line(live('gone', { pid: 200, startedAgo: 120_000 })),
    line(live('recycled', { pid: 300, startedAgo: 3_600_000 })),
    line(finished('old')),
    line(live('adopted', { pid: 100, startedAgo: 120_000, owner: { pid: 400, pidStart: ago(30_000) } })),
  ];
  const procs = [proc(100, 1, 'pwsh.exe', 'pwsh job.ps1', 121), proc(300, 1, 'pwsh.exe', 'pwsh other.ps1', 20), proc(400, 1, 'pwsh.exe', 'pwsh job.ps1 -Attach', 33)];
  const by = Object.fromEntries(read(lines, { dir: '/j' }, ctx({ shared: { _procs: procs } })).journal.entries.map((e) => [e.id, e]));
  assert.deepEqual([by.alive.originAlive, by.alive.ownerAlive], [true, true], 'within 5 s of the start');
  assert.deepEqual([by.gone.originAlive, by.gone.ownerAlive], [false, false]);
  assert.deepEqual([by.recycled.originAlive, by.recycled.ownerAlive], [false, false], 'pid 300 exists but started 20 s ago, not an hour');
  assert.deepEqual([by.old.originAlive, by.old.ownerAlive], [undefined, undefined], 'a finished entry has no dispatcher to ask for');
  assert.deepEqual([by.adopted.originAlive, by.adopted.ownerAlive], [true, true], 'the adopter is the owner');
  const none = read(lines, { dir: '/j' }, ctx({ shared: {} })).journal.entries.find((e) => e.id === 'gone');
  assert.deepEqual([none.originAlive, none.ownerAlive], [undefined, undefined], 'no process snapshot: no claim');
});

test('parse: a file that cannot be read for a moment keeps its last copy; a deleted one is gone', () => {
  const c = ctx();
  const first = read([line(live('a1')), line(live('a2'))], { dir: '/j' }, c);
  assert.equal(first.journal.entries.length, 2);
  const second = read(['!read a1.json', '>a2.json\t'], { dir: '/j' }, c);
  assert.deepEqual(second.journal.entries.map((e) => e.id), ['a1', 'a2'], 'a failed read and an empty file keep the last copy');
  assert.deepEqual(second.journal.skipped, { unknownSchema: 0, bad: 0, big: 0 });
  const third = read([line(live('a1'))], { dir: '/j' }, c);
  assert.deepEqual(third.journal.entries.map((e) => e.id), ['a1'], 'a2 is no longer listed');
  const fourth = read(['!read a2.json'], { dir: '/j' }, c);
  assert.deepEqual(fourth.journal.entries, [], 'nothing to keep for a file never read');
});

test('parse: a missing folder is a note, not an error; output that is not the script\'s is', () => {
  const r = journal.parse('now=1000\n!nodir', { dir: '/nowhere' }, ctx());
  assert.deepEqual(r.journal.entries, []);
  assert.equal(r.notes[0].value, 'folder not found');
  assert.throws(() => journal.parse('hello', { dir: '/j' }, ctx()), /unexpected output/);
  assert.throws(() => journal.parse('', { dir: '/j' }, ctx()), /unexpected output/);
  const bom = journal.parse(`now=${ago(0)}\n>x1.json\t\uFEFF${JSON.stringify(finished('x1'))}`, { dir: '/j' }, ctx());
  assert.equal(bom.journal.entries.length, 1, 'a byte order mark is tolerated');
});

// --- the server's side of the same result

test('normalizeResult: a journal result is bounded again, and a custom collector cannot smuggle anything', () => {
  const entries = [];
  for (let i = 0; i < 300; i++) entries.push({ ...read([line(finished(`e${i}`))]).journal.entries[0], rogue: 1 });
  entries.push({ id: 'bad id', state: 'running', origin: { machine: 'main' } }, null, 'text');
  const { journal: j } = normalizeResult({ journal: { origin: 'main', entries, skipped: { bad: 2, big: 'x' } } }, 'main');
  assert.equal(j.entries.length, 230);
  assert.equal('rogue' in j.entries[0], false);
  assert.deepEqual(j.skipped, { unknownSchema: 0, bad: 2, big: 0 });
  assert.equal(j.origin, 'main');
  assert.equal(normalizeResult({ journal: 'x' }, 'main').journal, undefined);
  const dup = normalizeResult({ journal: { origin: 'main', entries: [entries[0], entries[0]] } }, 'main').journal.entries;
  assert.equal(dup.length, 1, 'an id is one entry');
});

test('normalizeResult: a job\'s pids are numbers, at most 64, and only a list', () => {
  const pids = (v) => normalizeResult({ jobs: [{ label: 'j', pids: v }] }).jobs[0].pids;
  assert.deepEqual(pids([10, 11, 'x', -1, 1.5, null]), [10, 11]);
  assert.equal(pids(Array.from({ length: 100 }, (_, i) => i)).length, 64);
  assert.equal(pids('10'), undefined);
});
