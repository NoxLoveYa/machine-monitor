import test from 'node:test';
import assert from 'node:assert/strict';
import { helpers } from '../src/quote.mjs';
import { normalizeResult } from '../src/normalize.mjs';
import * as journal from '../collectors/job-journal.mjs';
import { NOW, OFFSET, ORIGIN_NOW, ago, inMonitorClock, finished, live, line, listing, proc } from './support/journal-fixtures.mjs';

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
  assert.deepEqual(j.skipped, { unknownSchema: 0, bad: 0, big: 0, more: 0 });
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
  assert.deepEqual(j.skipped, { unknownSchema: 2, bad: 4, big: 1, more: 0 });
  assert.equal(notes.length, 1);
  assert.equal(notes[0].value, '7 files skipped');
  assert.match(notes[0].detail, /2 unknown schema, 4 unreadable, 1 over 16 KB/);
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
  const by = Object.fromEntries(read(lines, { dir: '/j' }, ctx({ shared: { _procs: procs, _procsNow: ORIGIN_NOW } })).journal.entries.map((e) => [e.id, e]));
  assert.deepEqual([by.alive.originAlive, by.alive.ownerAlive], [true, true], 'within 5 s of the start');
  assert.deepEqual([by.gone.originAlive, by.gone.ownerAlive], [false, false]);
  assert.deepEqual([by.recycled.originAlive, by.recycled.ownerAlive], [false, false], 'pid 300 exists but started 20 s ago, not an hour');
  assert.deepEqual([by.old.originAlive, by.old.ownerAlive], [undefined, undefined], 'a finished entry has no dispatcher to ask for');
  assert.deepEqual([by.adopted.originAlive, by.adopted.ownerAlive], [true, true], 'the adopter is the owner');
  const none = read(lines, { dir: '/j' }, ctx({ shared: {} })).journal.entries.find((e) => e.id === 'gone');
  assert.deepEqual([none.originAlive, none.ownerAlive], [undefined, undefined], 'no process snapshot: no claim');
});

test('parse: a waiting entry whose owner started after the process snapshot is "not seen yet", never "gone"', () => {
  // the snapshot was taken, then the dispatcher started and wrote its waiting entry, then the journal was read in the same frame
  const procs = [proc(100, 1, 'pwsh.exe', 'pwsh other.ps1', 600)];
  const shared = { _procs: procs, _procsNow: ORIGIN_NOW };
  const waiting = (id, startedAgo, pid = 777) => line(live(id, { pid, startedAgo, state: 'waiting', placement: null, attempts: [], wait: { since: ago(startedAgo), position: 1, of: 1, machines: [{ machine: 'builder', why: 'busy flag' }] } }));
  const by = Object.fromEntries(read([waiting('fresh', -2000), waiting('edge', 3000), waiting('old', 120_000), waiting('later', -3_600_000)], { dir: '/j' }, ctx({ shared })).journal.entries.map((e) => [e.id, e]));
  assert.deepEqual([by.fresh.originAlive, by.fresh.ownerAlive], [undefined, undefined], 'started 2 s after the snapshot: it cannot be in it');
  assert.deepEqual([by.edge.originAlive, by.edge.ownerAlive], [undefined, undefined], 'started within the 5 s tolerance before the snapshot');
  assert.deepEqual([by.old.originAlive, by.old.ownerAlive], [false, false], 'two minutes old and in no snapshot: really gone');
  assert.deepEqual([by.later.originAlive, by.later.ownerAlive], [false, false], 'a start an hour after the snapshot is no start of this poll');
  // the same fresh entry once the next snapshot has the process: alive
  const next = read([waiting('fresh', 12_000)], { dir: '/j' }, ctx({ shared: { _procs: [...procs, proc(777, 1, 'pwsh.exe', 'pwsh job.ps1', 12)], _procsNow: ORIGIN_NOW } })).journal.entries[0];
  assert.deepEqual([next.originAlive, next.ownerAlive], [true, true]);
});

test('parse: liveness uses the snapshot\'s clock: a journal section read 8 s after the processes does not shift the start times', () => {
  // the process started 120 s before the snapshot; the journal section prints its clock 8 s after the snapshot's
  const procs = [proc(100, 1, 'pwsh.exe', 'pwsh job.ps1', 120)];
  const shared = { _procs: procs, _procsNow: ago(8000) };
  const [e] = read([line(live('a1', { pid: 100, startedAgo: 128_000 }))], { dir: '/j' }, ctx({ shared })).journal.entries;
  assert.deepEqual([e.originAlive, e.ownerAlive], [true, true]);
  // the same process, but the entry says it started 130 s before the snapshot: not that process
  const [other] = read([line(live('a2', { pid: 100, startedAgo: 138_000 }))], { dir: '/j' }, ctx({ shared })).journal.entries;
  assert.deepEqual([other.originAlive, other.ownerAlive], [false, false]);
});

test('parse: no start time, no snapshot clock, or another origin machine: liveness is not claimed', () => {
  const procs = [proc(100, 1, 'pwsh.exe', 'pwsh job.ps1', 120)];
  const noStart = live('nostart', { pid: 100 });
  delete noStart.origin.pidStart;
  delete noStart.owner.pidStart;
  const gone = live('nostart-gone', { pid: 999 });
  delete gone.origin.pidStart;
  delete gone.owner.pidStart;
  const other = live('other-origin', { pid: 100 });
  other.origin.machine = 'laptop';
  const by = Object.fromEntries(read([line(noStart), line(gone), line(other), line(live('plain', { pid: 100 }))], { dir: '/j' }, ctx({ shared: { _procs: procs, _procsNow: ORIGIN_NOW } })).journal.entries.map((e) => [e.id, e]));
  assert.deepEqual([by.nostart.originAlive, by.nostart.ownerAlive], [undefined, undefined], 'a pid alone proves nothing');
  assert.deepEqual([by['nostart-gone'].originAlive, by['nostart-gone'].ownerAlive], [undefined, undefined]);
  assert.deepEqual([by['other-origin'].originAlive, by['other-origin'].ownerAlive], [undefined, undefined], 'its pid is of another machine');
  assert.deepEqual([by.plain.originAlive, by.plain.ownerAlive], [true, true], 'the same pid with a start time is checked');
  // a snapshot with no clock (a custom shared section) is no snapshot to compare with
  const blind = read([line(live('plain', { pid: 100 }))], { dir: '/j' }, ctx({ shared: { _procs: procs } })).journal.entries[0];
  assert.deepEqual([blind.originAlive, blind.ownerAlive], [undefined, undefined]);
});

test('parse: an origin name that is not this machine\'s id and has no mapping gives no answer, and the note names it', () => {
  const procs = [proc(100, 1, 'pwsh.exe', 'pwsh job.ps1', 120)];
  const shared = { _procs: procs, _procsNow: ORIGIN_NOW };
  const e = live('stranger', { pid: 100 });
  e.origin.machine = 'other';
  const lines = [line(e), line(finished('old', { origin: { machine: 'other', pid: 1, pidStart: ago(600_000) } })), line(live('mine', { pid: 100 }))];
  const r = read(lines, { dir: '/j' }, ctx({ shared }));
  const by = Object.fromEntries(r.journal.entries.map((x) => [x.id, x]));
  assert.deepEqual([by.stranger.originAlive, by.stranger.ownerAlive], [undefined, undefined]);
  assert.deepEqual([by.mine.originAlive, by.mine.ownerAlive], [true, true]);
  assert.deepEqual(r.notes.map((n) => n.value), ["1 live entry names origin 'other', not this machine: map it with `machines`"], 'a finished entry is not counted');
  // the map is the fix: the same entry with `machines` is checked
  const mapped = read(lines, { dir: '/j', machines: { other: 'main' } }, ctx({ shared }));
  assert.equal(mapped.journal.entries.find((x) => x.id === 'stranger').ownerAlive, true);
  assert.equal(mapped.notes, undefined);
});

test('parse: a pidStart that is ticks, a FileTime or seconds is wrong data: no answer, and the note counts it', () => {
  const procs = [proc(100, 1, 'pwsh.exe', 'pwsh job.ps1', 120)];
  const shared = { _procs: procs, _procsNow: ORIGIN_NOW };
  const wrong = (id, start) => {
    const e = live(id, { pid: 100 });
    e.origin.pidStart = start;
    e.owner.pidStart = start;
    return line(e);
  };
  const r = read([wrong('ticks', 6e17), wrong('filetime', 1e17), wrong('seconds', 2e9), line(live('fine', { pid: 100 }))], { dir: '/j' }, ctx({ shared }));
  const by = Object.fromEntries(r.journal.entries.map((x) => [x.id, x]));
  for (const id of ['ticks', 'filetime', 'seconds']) assert.deepEqual([by[id].originAlive, by[id].ownerAlive], [undefined, undefined], id);
  assert.deepEqual([by.fine.originAlive, by.fine.ownerAlive], [true, true]);
  assert.equal(r.notes.length, 1);
  assert.match(r.notes[0].value, /^3 live entries have a pidStart that is not epoch milliseconds/);
  // the edges of the range: the last year and a day ahead are times
  const edge = (id, by1) => {
    const e = live(id, { pid: 100 });
    e.origin.pidStart = ORIGIN_NOW + by1;
    e.owner.pidStart = ORIGIN_NOW + by1;
    return line(e);
  };
  const near = read([edge('past', -364 * 86_400_000), edge('future', 3_600_000)], { dir: '/j' }, ctx({ shared })).journal.entries;
  assert.deepEqual(near.map((x) => x.ownerAlive), [false, false], 'a plausible start that does not match the process is a recycled pid');
});

test('parse: a poll whose process section did not complete keeps the last liveness answers for one poll', () => {
  const procs = [proc(100, 1, 'pwsh.exe', 'pwsh job.ps1', 120)];
  const memory = {};
  const lines = [line(live('a1', { pid: 100 }))];
  const alive = (shared) => read(lines, { dir: '/j' }, ctx({ memory, shared })).journal.entries[0].ownerAlive;
  assert.equal(alive({}), undefined, 'nothing to hold before the first snapshot');
  assert.equal(alive({ _procs: procs, _procsNow: ORIGIN_NOW }), true);
  assert.equal(alive({}), true, 'held for one poll');
  assert.equal(alive({}), undefined, 'not for two');
  assert.equal(alive({ _procs: procs, _procsNow: ORIGIN_NOW }), true);
  assert.equal(alive({}), true, 'the hold starts again after a good snapshot');
});

test('parse: a file that stays empty for 2 polls is counted as bad; one empty for a poll keeps its last copy', () => {
  const c = ctx();
  read([line(live('a1'))], { dir: '/j' }, c);
  const first = read(['>a1.json\t'], { dir: '/j' }, c);
  assert.deepEqual([first.journal.entries.length, first.journal.skipped.bad], [1, 0]);
  const second = read(['>a1.json\t'], { dir: '/j' }, c);
  assert.deepEqual([second.journal.entries.length, second.journal.skipped.bad], [0, 1]);
  assert.match(second.notes[0].detail, /1 unreadable/);
  const back = read([line(live('a1'))], { dir: '/j' }, c);
  assert.deepEqual([back.journal.entries.length, back.journal.skipped.bad], [1, 0]);
  const reset = read(['>a1.json\t'], { dir: '/j' }, c);
  assert.equal(reset.journal.skipped.bad, 0, 'the count starts again after a good read');
  const never = read(['>zz.json\t'], { dir: '/j' }, ctx());
  assert.equal(never.journal.skipped.bad, 0, 'the first empty poll of a file never seen is quiet');
});

test('parse: a script that stopped at its budget (!more) is counted and noted', () => {
  const out = journal.parseOutput(`${listing([line(finished('a1'))])}\n!more\n`);
  assert.deepEqual([out.more, out.files.length], [true, 1]);
  const r = journal.parse(`${listing([line(finished('a1'))])}\n!more`, { dir: '/j' }, ctx());
  assert.deepEqual(r.journal.skipped, { unknownSchema: 0, bad: 0, big: 0, more: 1 });
  assert.equal(r.notes[0].value, '1 file skipped');
  assert.match(r.notes[0].detail, /1 older ones not read/);
  assert.equal(journal.parseOutput(listing([])).more, false);
});

test('parse: a known schema with a state this reader does not know counts as unknown schema, not as unreadable', () => {
  const r = read([line(finished('s1', { state: 'paused' })), line(finished('s2', { state: 7 })), line(finished('s3', { state: undefined }))]);
  assert.deepEqual(r.journal.skipped, { unknownSchema: 1, bad: 2, big: 0, more: 0 });
});

test('script: Windows keeps names case-sensitively and stops at its budget; POSIX asks find for the big files first and runs under timeout', () => {
  const win = journal.script('windows', { dir: 'C:\\jobs' }, helpers);
  assert.match(win, /\$names -cmatch '\^\[A-Za-z0-9\._-\]\+\\\.json\$'/);
  assert.doesNotMatch(win, /Where-Object/);
  assert.match(win, /Stopwatch\]::StartNew\(\)/);
  assert.match(win, /ElapsedMilliseconds -gt 1500\) \{ '!more'; break \}/);
  assert.match(win, /\$sent -gt 524288\) \{ '!more'; break \}/);
  const sh = journal.script('linux', { dir: '/jobs' }, helpers);
  assert.match(sh, /^LC_ALL=C; export LC_ALL$/m);
  assert.match(sh, /find -L \. -maxdepth 1 -type f -name '\*\.json' -size \+16384c/);
  assert.match(sh, /timeout -k 1 2 awk/);
  assert.match(sh, /cap=524288/);
});

test('cleanEntry: a pid is 1 or more; an attempt outcome this reader does not know is left out, not "running"', () => {
  const e = live('p1', { pid: 0 });
  e.owner.pid = -4;
  e.attempts[0].outcome = 'exploded';
  const [out] = read([line(e)]).journal.entries;
  assert.equal(out.origin.pid, undefined);
  assert.equal(out.owner.pid, undefined);
  assert.equal(out.attempts[0].outcome, undefined);
  assert.equal(read([line(live('p2', { pid: 1 }))]).journal.entries[0].origin.pid, 1);
});

test('cleanEntry: the optional wave passes through (text, at most 40 characters); an entry without one has no key', () => {
  const entries = read([line(finished('w1', { wave: 'wave-7' })), line(finished('w2')), line(finished('w3', { wave: `a${'b'.repeat(60)}` })), line(finished('w4', { wave: '' }))]).journal.entries;
  const [out, none, cut, empty] = ['w1', 'w2', 'w3', 'w4'].map((id) => entries.find((e) => e.id === id));
  assert.equal(out.wave, 'wave-7');
  assert.equal('wave' in none, false, 'no producer writes it yet: no key, so nothing changes for the entries that exist');
  assert.equal(cut.wave.length, 40);
  assert.equal('wave' in empty, false);
});

test('cleanEntry: a wave is one line the address can carry: no control character (tab and newline too), and no half of a surrogate pair at the cut', () => {
  const entries = read([line(finished('w1', { wave: 'a\tb' })), line(finished('w2', { wave: 'a\nb\u007f' })), line(finished('w3', { wave: `${'x'.repeat(39)}\u{1F600}` })), line(finished('w4', { wave: '\t\n' }))]).journal.entries;
  const wave = (id) => entries.find((e) => e.id === id);
  assert.equal(wave('w1').wave, 'ab');
  assert.equal(wave('w2').wave, 'ab');
  assert.equal(wave('w3').wave, 'x'.repeat(39), 'the cut fell inside the emoji: its first half goes too');
  assert.equal(wave('w3').wave.length, 39);
  assert.equal(encodeURIComponent(wave('w3').wave).length, 39, 'encodeURIComponent throws on a lone surrogate');
  assert.equal('wave' in wave('w4'), false, 'nothing is left of it: no key');
});

test('parse: a file that cannot be read for a moment keeps its last copy; a deleted one is gone', () => {
  const c = ctx();
  const first = read([line(live('a1')), line(live('a2'))], { dir: '/j' }, c);
  assert.equal(first.journal.entries.length, 2);
  const second = read(['!read a1.json', '>a2.json\t'], { dir: '/j' }, c);
  assert.deepEqual(second.journal.entries.map((e) => e.id), ['a1', 'a2'], 'a failed read and an empty file keep the last copy');
  assert.deepEqual(second.journal.skipped, { unknownSchema: 0, bad: 0, big: 0, more: 0 });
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
  assert.deepEqual(j.skipped, { unknownSchema: 0, bad: 2, big: 0, more: 0 });
  assert.equal(j.origin, 'main');
  assert.equal(normalizeResult({ journal: 'x' }, 'main').journal, undefined);
  const dup = normalizeResult({ journal: { origin: 'main', entries: [entries[0], entries[0]] } }, 'main').journal.entries;
  assert.equal(dup.length, 1, 'an id is one entry');
});

test('normalizeResult: a result over the cap loses finished entries, never live ones', () => {
  const entries = [];
  for (let i = 0; i < 300; i++) entries.push(read([line(finished(`e${i}`))]).journal.entries[0]);
  for (const id of ['l1', 'l2', 'l3']) entries.push(read([line(live(id))]).journal.entries[0]);
  const out = normalizeResult({ journal: { origin: 'main', entries } }, 'main').journal.entries;
  assert.equal(out.length, 230);
  assert.deepEqual(out.filter((e) => e.state === 'running').map((e) => e.id).sort(), ['l1', 'l2', 'l3']);
  assert.equal(out.filter((e) => e.state === 'done').length, 227);
});

test('normalizeResult: a job\'s ancestor pids are numbers, at most 16, and only a list', () => {
  const ancestors = (v) => normalizeResult({ jobs: [{ label: 'j', ancestorPids: v }] }).jobs[0].ancestorPids;
  assert.deepEqual(ancestors([10, 'x', -1, 0, 1.5, 11]), [10, 11], 'a pid is 1 or more, as in an entry');
  assert.equal(ancestors(Array.from({ length: 40 }, (_, i) => i + 1)).length, 16);
  assert.equal(ancestors('10'), undefined);
});

test('normalizeResult: a job\'s pids are numbers, at most 64, and only a list', () => {
  const pids = (v) => normalizeResult({ jobs: [{ label: 'j', pids: v }] }).jobs[0].pids;
  assert.deepEqual(pids([10, 11, 'x', -1, 1.5, null]), [10, 11]);
  assert.equal(pids(Array.from({ length: 100 }, (_, i) => i)).length, 64);
  assert.equal(pids('10'), undefined);
});
