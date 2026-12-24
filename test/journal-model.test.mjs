import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { clockShort } from '../src/model/format.js';
import { badgesOf, dispatchLine, facetsOf, filterEntries, fixedSinceOf, groupEntries, isGone, longWait, machineLine, machineOf, NO_FILTER, NO_JOBS, nowhereWords, outcomeWords, placementWords, sortEntries, splitSentence, splitStats, stateFilterOf, timelineOf, waitWords, windowOf } from '../src/model/journal-model.js';
import { buildList, resolveSelection, runRow } from '../src/model/list-model.js';
import { groupJobs, normalizeState, runFailures, runsOf, visibleJobs } from '../src/model/model.js';
import { deriveAlerts } from '../src/model/notify-model.js';
import { hashWith, readJobsFilter, readSavedView, savedViewText } from '../src/model/url.js';

// The journal as the page reads it (public/journal-model.js, and its place in model.js and list-model.js), on the shared 100-entry
// fixture (test/fixtures/journal-100: invented names) and on small invented states.

const DIR = new URL('./fixtures/journal-100/', import.meta.url);
const expected = JSON.parse(readFileSync(new URL('expected.json', DIR), 'utf8'));
const files = readdirSync(DIR).filter((f) => f.endsWith('.json') && f !== 'expected.json');
const raw = files.map((f) => JSON.parse(readFileSync(new URL(f, DIR), 'utf8')));
const NOW = Math.max(...raw.map((e) => e.updated)) + 60_000;
const MIN = 60_000;

// An entry of a file as /api/state serves it: the key, the machine it ran on, no links.
const served = (e, over = {}) => ({ ...e, key: `main/job-journal/${e.id}`, originMachine: 'main', originStatus: 'online', ranOn: e.attempts.at(-1)?.machine ?? null, ranOnStatus: 'online', links: [], folded: [], dispatcherGone: false, ...over });
const MACHINES = ['main', 'builder', 'mini'].map((id) => ({ id, name: id[0].toUpperCase() + id.slice(1), os: 'linux', status: 'online', updatedAt: NOW - 1000, intervalMs: 3000, jobs: [], health: {} }));
const sources = (entries) => [{ machine: 'main', name: 'job-journal', ok: true, entries: entries.length, live: entries.filter((e) => ['queued', 'waiting', 'running'].includes(e.state)).length, skipped: { unknownSchema: 0, bad: 0, big: 0 } }];
const stateOf = (entries, machines = MACHINES, extra = {}) => normalizeState({ generatedAt: NOW, config: { version: 2 }, projects: [], machines, journal: { entries, sources: sources(entries), ...extra } });
const fixtureState = () => stateOf(raw.map((e) => served(e)));
const strip = ({ byClass, classJobs, ...m }) => m;

// A small entry, live or finished, in the served shape.
function entry(id, over = {}) {
  return {
    schema: 'job-journal/1', id, key: `main/job-journal/${id}`, parent: null, kind: 'test', label: `cargo test ${id}`, class: 'win-run', project: 'app', worktree: 'app-wt-docs',
    origin: { machine: 'main', pid: 4242, pidStart: NOW - 90 * MIN }, owner: { pid: 4242, pidStart: NOW - 90 * MIN }, originMachine: 'main', originStatus: 'online',
    state: 'done', wait: null, placement: { kind: 'fastest', machine: 'builder', preferred: 'builder', reason: 'fastest free', skipped: [{ machine: 'mini', why: 'busy flag' }] },
    times: { requested: NOW - 10 * MIN, started: NOW - 9 * MIN, ended: NOW - 7 * MIN }, attempts: [{ n: 1, machine: 'builder', started: NOW - 9 * MIN, ended: NOW - 7 * MIN, outcome: 'ok', exit: 0, runId: `run-${id}`, link: [`run-${id}`] }],
    exit: 0, outcome: 'ok', updated: NOW - 7 * MIN, ranOn: 'builder', ranOnStatus: 'online', links: [], folded: [], dispatcherGone: false, ...over,
  };
}
const running = (id, over = {}) => entry(id, { state: 'running', exit: null, outcome: null, times: { requested: NOW - 3 * MIN, started: NOW - 2 * MIN }, updated: NOW - 2000, attempts: [{ n: 1, machine: 'builder', started: NOW - 2 * MIN, outcome: 'running', runId: `run-${id}`, link: [`run-${id}`] }], ...over });
const waiting = (id, over = {}) => entry(id, { state: 'waiting', exit: null, outcome: null, placement: null, ranOn: null, times: { requested: NOW - 3 * MIN }, attempts: [], wait: { since: NOW - 3 * MIN, position: 2, of: 3, machines: [{ machine: 'builder', why: 'busy flag' }, { machine: 'mini', why: 'slot taken' }] }, updated: NOW - 4000, ...over });
const failed = (id, over = {}) => entry(id, { state: 'failed', outcome: 'failed', exit: 101, attempts: [{ n: 1, machine: 'builder', started: NOW - 9 * MIN, ended: NOW - 7 * MIN, outcome: 'failed', exit: 101, link: [] }], ...over });

// The fixture is shared with the scheduler's own repo (its history report asserts the same table against the same files). This is the
// SHA-256 of the files in the folder: every `*.json` (the entries and expected.json, READMEs left out) in name order, each as its
// name, a NUL, its text with LF line ends, a NUL. The scheduler's repo pins the same constant; change both together.
const FIXTURE_SHA256 = '0eb861bd4387bbb39f2f2608985cdae4552a604511d40f2cf351f1913c99e113';

test('the shared fixture: the files are the ones the other repo has (pinned SHA-256)', () => {
  const hash = createHash('sha256');
  for (const f of [...files, 'expected.json'].sort()) hash.update(`${f}\0${readFileSync(new URL(f, DIR), 'utf8').replace(/\r\n/g, '\n')}\0`);
  assert.equal(hash.digest('hex'), FIXTURE_SHA256, 'fixture changed: update the other repo and the constant');
});

test('the shared fixture: the window, the machines and the classes give the numbers of expected.json', () => {
  const stats = splitStats(fixtureState().journal.entries);
  assert.deepEqual(stats.window, expected.window);
  assert.deepEqual(Object.fromEntries(Object.entries(stats.machines).map(([k, m]) => [k, strip(m)])), expected.machines);
  assert.deepEqual(stats.classes, expected.classes);
});

test('the jobs that ran nowhere are counted apart, and the window adds up', () => {
  const stats = splitStats(fixtureState().journal.entries);
  assert.deepEqual(stats.window.nowhere, { jobs: 3, infra: 3 });
  assert.equal(stats.classes['heavy-test'].nowhere, 2);
  assert.equal(stats.classes.compile.nowhere, 1);
  const onMachines = Object.values(stats.machines).reduce((n, m) => n + m.jobs, 0);
  const w = stats.window;
  assert.equal(w.finished + w.live, w.groups + w.waiting + w.nowhere.jobs + onMachines, '100 + 3 = 4 gates + 1 waiting + 3 nowhere + 95 on a machine');
  assert.equal(nowhereWords(stats), '3 jobs ran nowhere (infra) · 4 gates');
  assert.equal(nowhereWords({ window: { groups: 1, nowhere: { jobs: 2, infra: 1 } } }), '2 jobs ran nowhere (1 infra) · 1 gate');
  assert.equal(nowhereWords({ window: { groups: 0, nowhere: { jobs: 0, infra: 0 } } }), '');
});

test('the window is the newest 100 finished entries and the live ones: older entries and a group entry change no figure', () => {
  const old = raw.filter((e) => e.state === 'done').slice(0, 25).map((e, i) => served(e, { id: `old-${i}`, key: `main/job-journal/old-${i}`, times: { ...e.times, ended: e.times.ended - 86_400_000 }, updated: e.updated - 86_400_000 }));
  const stats = splitStats([...fixtureState().journal.entries, ...old]);
  assert.deepEqual(stats.window, expected.window, '125 finished entries: the newest 100');
  assert.deepEqual(Object.fromEntries(Object.entries(stats.machines).map(([k, m]) => [k, strip(m)])), expected.machines);
  const w = windowOf(fixtureState().journal.entries);
  assert.equal(w.finished.length, 100);
  assert.equal(w.live.length, 3);
});

test('busy time: every attempt that ended counts on its own machine, the live attempt none, and the classes of a machine add up to it', () => {
  const stats = splitStats(fixtureState().journal.entries);
  for (const [name, m] of Object.entries(stats.machines)) {
    assert.equal(Object.values(m.byClass).reduce((a, b) => a + b, 0), m.busyMs, `${name}: busy time by class adds up`);
    assert.equal(Object.values(m.classJobs).reduce((a, b) => a + b, 0), m.jobs, `${name}: jobs by class add up`);
  }
  // a retried job: the dropped attempt is busy time on the machine that dropped it, and an infra part
  const retried = [failed('r1', { attempts: [{ n: 1, machine: 'mini', started: NOW - 20 * MIN, ended: NOW - 20 * MIN + 12_000, outcome: 'infra', exit: 3, link: [] }, { n: 2, machine: 'builder', started: NOW - 19 * MIN, ended: NOW - 17 * MIN, outcome: 'ok', exit: 0, link: [] }], outcome: 'ok', exit: 0, state: 'done' })];
  const s = splitStats(retried);
  assert.deepEqual([s.machines.mini.busyMs, s.machines.mini.infraMs, s.machines.mini.jobs], [12_000, 12_000, 0]);
  assert.deepEqual([s.machines.builder.busyMs, s.machines.builder.jobs], [120_000, 1]);
});

test('fallbacks, -Local, failures and infra failures are counted on the machine the job ran on; a job that ran nowhere is in no figure', () => {
  const stats = splitStats([
    entry('a', { placement: { kind: 'fallback', machine: 'main', preferred: 'builder', reason: 'builder unreachable since 14:02:11', skipped: [] }, attempts: [{ n: 1, machine: 'main', started: NOW - 9 * MIN, ended: NOW - 8 * MIN, outcome: 'ok', link: [] }] }),
    entry('b', { placement: { kind: 'owner', machine: 'main', preferred: 'builder', reason: '-Local given', skipped: [] }, attempts: [{ n: 1, machine: 'main', started: NOW - 9 * MIN, ended: NOW - 8 * MIN, outcome: 'ok', link: [] }] }),
    failed('c'),
    entry('d', { state: 'failed', outcome: 'limit', exit: 124, attempts: [{ n: 1, machine: 'builder', started: NOW - 9 * MIN, ended: NOW - 8 * MIN, outcome: 'limit', link: [] }] }),
    entry('e', { state: 'failed', outcome: 'infra', exit: null, attempts: [] }),
  ]);
  assert.deepEqual(strip(stats.machines.main), { jobs: 2, busyMs: 120_000, infraMs: 0, fallbacks: 1, owner: 1, failures: 0, infra: 0 });
  assert.equal(stats.machines.builder.failures, 2, 'failed and limit');
  assert.equal(stats.machines.builder.infra, 0, 'an infra failure ran nowhere');
  assert.equal(stats.classes['win-run'].total, 4, 'the entry that ran nowhere is not counted');
  assert.deepEqual([stats.classes['win-run'].ranThere, stats.classes['win-run'].elsewhere], [2, { main: 2 }]);
});

test('"ran there 34 of 36": a class counts what ran on its preferred machine, and the others by machine', () => {
  const c = splitStats(fixtureState().journal.entries).classes.compile;
  assert.deepEqual([c.preferred, c.ranThere, c.total, c.elsewhere], ['mini', 30, 39, { builder: 7, main: 2 }]);
  const names = (k) => ({ builder: 'Builder', mini: 'Mini', main: 'Main' })[k];
  assert.equal(splitSentence(splitStats(fixtureState().journal.entries), names), 'last 100 finished + 3 live · Mini 46 · Builder 44 · Main 5 (4 fallback, 1 -Local) · 3 ran nowhere · 1 waiting · 4 gates');
  assert.equal(splitSentence(splitStats([]), names), 'No jobs recorded yet.');
  assert.equal(splitSentence(splitStats([entry('x', { attempts: [], state: 'failed', outcome: 'infra' })]), names), 'last 1 finished · no job has run yet');
});

test('filters: machine, class, project, outcome and text, together; failed includes the time limit', () => {
  const entries = fixtureState().journal.entries;
  const all = windowOf(entries).all;
  const on = (f) => filterEntries(all, { ...NO_FILTER, ...f });
  assert.equal(on({}).length, all.length);
  assert.equal(on({ m: 'builder' }).length, 44 + 4, 'the 44 jobs that ran on builder (one is running), and the 4 gates placed on it');
  assert.ok(on({ m: 'builder' }).every((e) => machineOf(e) === 'builder'));
  assert.equal(on({ c: 'compile' }).length, 40, 'the compile entries of the window: 39 ran on a machine, 1 never did');
  assert.equal(on({ o: 'failed' }).length, 9 + 2, 'failed and limit');
  assert.equal(on({ o: 'infra' }).length, 3);
  assert.ok(on({ m: 'mini', o: 'failed', c: 'portable-test' }).every((e) => e.class === 'portable-test' && machineOf(e) === 'mini'));
  assert.ok(on({ q: 'state::' }).length > 0 && on({ q: 'state::' }).every((e) => /state::/.test(e.label)));
  assert.equal(on({ q: 'CARGO  check' }).length, on({ q: 'check cargo' }).length, 'every word, in any order, any case');
  assert.ok(on({ q: 'CARGO  check' }).length > 0 && on({ q: 'CARGO  check' }).every((e) => /cargo check/.test(e.label)));
  assert.equal(on({ q: '20261213-000039-b027' }).length, 1, 'a run id finds its job');
  assert.equal(on({ q: 'no such thing' }).length, 0);
  assert.deepEqual(facetsOf(all), { machines: ['builder', 'main', 'mini'], classes: ['bash-test', 'compile', 'gate', 'heavy-test', 'portable-test'], projects: ['app'], branches: ['app/app-wt-a', 'app/app-wt-b'], waves: [] });
});

test('the words of a placement, a wait and an outcome; badges are words', () => {
  const nameOf = (k) => ({ builder: 'Laptop', mini: 'Mac' })[k] ?? k;
  assert.equal(placementWords(entry('a')), 'fastest free');
  assert.equal(placementWords(entry('a', { placement: { kind: 'fallback', machine: 'main', preferred: 'builder', reason: 'builder unreachable since 14:02:11', skipped: [] } })), 'fallback: builder unreachable since 14:02:11');
  assert.equal(placementWords(entry('a', { placement: { kind: 'direct', machine: 'mini', skipped: [] } })), 'direct run, no placement');
  assert.equal(waitWords(waiting('w'), nameOf, NOW), '2 of 3 · Laptop busy flag · Mac slot taken');
  const down = waiting('w', { wait: { since: NOW - 12 * MIN, position: 1, of: 1, machines: [{ machine: 'mini', why: 'unreachable', downSince: NOW - 12 * MIN }] } });
  assert.equal(waitWords(down, nameOf, NOW), `1 of 1 · Mac unreachable since ${clockShort(NOW - 12 * MIN)}, 12m`);
  assert.deepEqual([outcomeWords(running('r')), outcomeWords(waiting('w')), outcomeWords(entry('d')), outcomeWords(failed('f')), outcomeWords(entry('x', { outcome: 'limit' })), outcomeWords(entry('x', { outcome: 'infra' })), outcomeWords(entry('x', { outcome: 'stopped' }))], ['Running', 'Waiting', 'Done', 'Failed · exit 101', 'Time limit reached', 'Infra failure', 'Stopped']);
  const retried = entry('x', { attempts: [{ n: 1, machine: 'mini', outcome: 'infra', link: [] }, { n: 2, machine: 'builder', outcome: 'ok', link: [] }], placement: { kind: 'fallback', machine: 'builder', skipped: [] } });
  assert.deepEqual(badgesOf(retried).map((b) => b.text), ['fallback', 'retried']);
  assert.deepEqual(badgesOf(entry('x', { placement: { kind: 'owner', machine: 'main', skipped: [] }, outcome: 'infra' })).map((b) => b.text), ['-Local', 'infra']);
});

test('the timeline: requested, the wait, the attempts with their result, the end; text and durations only', () => {
  const nameOf = (k) => ({ builder: 'Laptop', mini: 'Mac' })[k] ?? k;
  const e = entry('t', {
    times: { requested: NOW - 20 * MIN, started: NOW - 20 * MIN + 40_000, ended: NOW - 17 * MIN },
    attempts: [{ n: 1, machine: 'mini', started: NOW - 20 * MIN + 40_000, ended: NOW - 20 * MIN + 52_000, outcome: 'infra', exit: 3, reason: 'push failed', link: [] }, { n: 2, machine: 'builder', started: NOW - 20 * MIN + 60_000, ended: NOW - 20 * MIN + 162_000, outcome: 'ok', exit: 0, link: [] }],
  });
  const steps = timelineOf(e, nameOf, NOW);
  assert.deepEqual(steps.map((s) => s.text), ['Requested', 'Waited 40s', 'Attempt 1 on Mac · dropped after 12s · infra: push failed', 'Attempt 2 on Laptop · 1m 42s · exit 0', 'Done · 3m 00s from request to end']);
  assert.equal(steps[2].tone, 'orange', 'an infra drop is amber text');
  const live = timelineOf(waiting('w'), nameOf, NOW).map((s) => s.text);
  assert.deepEqual(live, ['Requested', 'Waiting 3m 00s · 2 of 3 · Laptop busy flag · Mac slot taken']);
  assert.match(timelineOf(running('r'), nameOf, NOW).at(-1).text, /^Attempt 1 on Laptop · running 2m 00s$/);
});

test('a long wait is a thing to look at: ten minutes, whatever the reason (an unreachable machine, a busy one)', () => {
  const nameOf = (k) => ({ mini: 'Mac' })[k] ?? k;
  const down = (since, ago) => waiting('w', { wait: { since: NOW - ago, position: 1, of: 1, machines: [{ machine: 'mini', why: 'unreachable', downSince: since }] }, times: { requested: NOW - ago } });
  assert.equal(longWait(down(NOW - 20 * MIN, 5 * MIN), nameOf, NOW), null, 'five minutes is not long');
  const long = longWait(down(NOW - 20 * MIN, 12 * MIN), nameOf, NOW);
  assert.equal(Math.round(long.waitedSec / 60), 12);
  assert.equal(long.text, `Mac unreachable since ${clockShort(NOW - 20 * MIN)}`);
  const busy = longWait(waiting('busy', { times: { requested: NOW - 30 * MIN }, wait: { since: NOW - 30 * MIN, position: 1, of: 1, machines: [{ machine: 'builder', why: 'busy flag' }] } }), nameOf, NOW);
  assert.equal(busy.text, 'builder busy flag', 'a busy machine is a reason too: the journal’s words');
  assert.deepEqual(busy.kinds, ['full']);
});

test('the machine pane lines: where the window ran here, and what a dispatching machine has live', () => {
  const state = fixtureState();
  const stats = splitStats(state.journal.entries);
  assert.equal(machineLine(stats, 'mini'), 'Last 100: 46 jobs here, 41m 12s busy; compile 30 · portable-test 13 · bash-test 3', 'jobs, busy time, then the classes by job count');
  assert.equal(machineLine(stats, 'nobody'), '');
  const nameOf = (k) => ({ builder: 'Laptop', mini: 'Mac' })[k] ?? k;
  assert.equal(dispatchLine([running('a'), running('b', { ranOn: 'mini', attempts: [{ n: 1, machine: 'mini', outcome: 'running', link: [] }] }), waiting('w'), entry('done')], 'main', nameOf), 'Dispatching 3 jobs: Laptop 1, Mac 1, waiting 1');
  assert.equal(dispatchLine([entry('done')], 'main', nameOf), '');
});

test('the address: the Jobs pane filters are written next to sel=jobs and read back; unknown or bad values are dropped', () => {
  const written = hashWith('#sel=jobs', { m: 'builder', c: 'win-run', p: 'app', o: 'failed', q: 'core state' });
  assert.equal(written, '#sel=jobs&m=builder&c=win-run&p=app&o=failed&q=core%20state');
  assert.deepEqual(readJobsFilter(written), { ...NO_JOBS, m: 'builder', c: 'win-run', p: 'app', o: 'failed', q: 'core state' });
  assert.deepEqual(readJobsFilter('#sel=jobs&o=nope&m=a%0Ab&c=&q=%E0%A4%A'), NO_JOBS, 'an outcome that is none, a machine with a control character, nothing, a malformed value');
  assert.deepEqual(readJobsFilter(`#m=${'x'.repeat(41)}`), NO_JOBS, 'a machine longer than 40 characters');
  assert.deepEqual(readJobsFilter('#m=Mac%20Mini%20(old)'), { ...NO_JOBS, m: 'Mac Mini (old)' }, 'a scheduler\'s own name for a machine the monitor does not map is a filter too');
  assert.equal(hashWith(written, { m: '', c: '', p: '', o: '', q: '' }), '#sel=jobs', 'clearing the filters leaves the selection');
  assert.deepEqual(readJobsFilter('#o=ok&o=failed'), { ...NO_JOBS, o: 'ok' }, 'the first one counts');
});

test('the address: the Jobs pane\'s state, branch, wave, tab, sort and group travel with the filters; a value that is none of the known ones is dropped', () => {
  const all = { m: 'builder', st: 'failed', b: 'app/app-wt-a', w: 'wave 7', t: 'history', s: 'wait', g: 'machine' };
  const written = hashWith('#sel=jobs', all);
  assert.equal(written, '#sel=jobs&m=builder&st=failed&b=app%2Fapp-wt-a&w=wave%207&t=history&s=wait&g=machine');
  assert.deepEqual(readJobsFilter(written), { ...NO_JOBS, ...all });
  for (const bad of ['st=queued', 't=alerts', 's=oldest', 'g=wave', `w=${'x'.repeat(41)}`, 'b=a%0Ab']) assert.deepEqual(readJobsFilter(`#sel=jobs&${bad}`), NO_JOBS, bad);
  assert.deepEqual(readJobsFilter('#sel=jobs&s=default&g=none&t=queue'), { ...NO_JOBS, s: 'default', g: 'none', t: 'queue' }, 'the defaults can be said out loud');
  assert.equal(hashWith(written, { ...Object.fromEntries(Object.keys(NO_JOBS).map((k) => [k, ''])) }), '#sel=jobs');
  assert.equal(hashWith('#sel=jobs&s=a', { s: 'wait' }), '#sel=jobs&s=wait', '`s` is the sort, not part of `sel`');
});

test('the address and the saved view carry a branch of the longest text branchOf makes: 80 + "/" + 80 characters', () => {
  const branch = `${'p'.repeat(80)}/${'w'.repeat(80)}`;
  assert.equal(branch.length, 161);
  assert.equal(readJobsFilter(hashWith('#sel=jobs', { b: branch })).b, branch);
  assert.equal(readSavedView(savedViewText({ ...NO_JOBS, b: branch })).b, branch);
  assert.equal(readJobsFilter(hashWith('#sel=jobs', { b: `${branch}x` })).b, '', 'one more is too long');
});

test('the saved view leaves out the default sort and "no group": a view of them alone is nothing set', () => {
  assert.equal(savedViewText({ ...NO_JOBS, s: 'default', g: 'none' }), '{}');
  assert.equal(savedViewText({ ...NO_JOBS, s: 'default', m: 'mini' }), savedViewText({ ...NO_JOBS, m: 'mini' }));
  assert.equal(savedViewText({ ...NO_JOBS, s: 'wait' }), '{"s":"wait"}');
});

test('splitSentence: a live entry whose dispatcher is gone is no live job; it is said apart', () => {
  const names = (k) => ({ builder: 'Builder', mini: 'Mini', main: 'Main' })[k];
  const entries = fixtureState().journal.entries;
  const live = entries.filter((e) => e.state === 'running' || e.state === 'waiting');
  assert.equal(live.length, 3);
  const gone = entries.map((e) => (e === live[0] || e === live[1] ? { ...e, dispatcherGone: true, ownerAlive: false } : e));
  const sentence = splitSentence(splitStats(gone), names);
  assert.match(sentence, /^last 100 finished \+ 1 live · /);
  assert.match(sentence, / · 2 dispatcher gone$/);
  assert.equal(splitStats(gone).gone, 2);
  assert.equal(splitStats(gone).window.live, 3, 'the window itself still holds them: the counts add up as before');
});

test('the saved view: the settings as JSON; what is read back is only what the address would take', () => {
  const view = { ...NO_JOBS, t: 'history', st: 'failed', m: 'mini', s: 'duration', g: 'class' };
  assert.deepEqual(JSON.parse(savedViewText(view)), { m: 'mini', st: 'failed', t: 'history', s: 'duration', g: 'class' }, 'only the settings that are set');
  assert.deepEqual(readSavedView(savedViewText(view)), view);
  assert.equal(readSavedView(savedViewText(NO_JOBS)), null, 'nothing set is no saved view');
  assert.equal(readSavedView('{not json'), null);
  assert.equal(readSavedView('[1]'), null);
  assert.equal(readSavedView('null'), null);
  assert.deepEqual(readSavedView(JSON.stringify({ t: 'nope', st: 'running', s: 5, extra: 'x', q: 'core' })), { ...NO_JOBS, st: 'running', q: 'core' }, 'a bad or unknown value is dropped, a good one kept');
});

test('filters: the state (running, waiting, failed, done), the branch and the wave; a gone dispatcher is none of the states', () => {
  const all = windowOf(fixtureState().journal.entries).all;
  const fixed = fixedSinceOf(all);
  const on = (f, list = all) => filterEntries(list, { ...NO_FILTER, ...f }, (x) => x, fixed);
  assert.equal(on({ st: 'running' }).length, 2);
  assert.equal(on({ st: 'waiting' }).length, 1);
  assert.equal(on({ st: 'failed' }).length, 0, 'the 11 failures of the fixture are all fixed since: a failure is "failed" only while nothing fixed it');
  assert.equal(on({ o: 'failed' }).length, 11, 'the outcome filter keeps them');
  assert.equal(on({ st: 'done' }).length, 100);
  assert.equal(on({ st: 'running' }).length + on({ st: 'waiting' }).length + on({ st: 'failed' }).length + on({ st: 'done' }).length, all.length, 'each entry has one state');
  // a failure with no later pass is failed; one with a later pass of the same command in the same worktree is done; a fail-first run that failed is done
  const failures = [
    entry('f1', { label: 'cargo test one', outcome: 'failed', state: 'failed', exit: 1, times: { requested: NOW - 40 * MIN, started: NOW - 39 * MIN, ended: NOW - 30 * MIN } }),
    entry('f2', { label: 'cargo test two', outcome: 'failed', state: 'failed', exit: 1, times: { requested: NOW - 40 * MIN, started: NOW - 39 * MIN, ended: NOW - 30 * MIN } }),
    entry('p2', { label: 'cargo test two', times: { requested: NOW - 20 * MIN, started: NOW - 19 * MIN, ended: NOW - 10 * MIN } }),
    entry('f3', { label: 'cargo test three', expect: 'fail', outcome: 'failed', state: 'failed', exit: 1 }),
  ];
  const fixedOf = fixedSinceOf(failures);
  assert.deepEqual(filterEntries(failures, { ...NO_FILTER, st: 'failed' }, (x) => x, fixedOf).map((e) => e.id), ['f1']);
  assert.deepEqual(filterEntries(failures, { ...NO_FILTER, st: 'done' }, (x) => x, fixedOf).map((e) => e.id), ['f2', 'p2', 'f3']);
  assert.deepEqual(filterEntries(failures, { ...NO_FILTER, st: 'failed' }).map((e) => e.id), ['f1', 'f2'], 'without a fixed map no failure is fixed');
  const a = all.filter((e) => e.worktree === 'app-wt-a');
  assert.ok(a.length > 0 && a.length < all.length);
  assert.deepEqual(on({ b: 'app/app-wt-a' }), a, 'a branch is project/worktree');
  assert.deepEqual(on({ b: 'app/app-wt-a', st: 'running' }), a.filter((e) => e.state === 'running'));
  assert.equal(on({ w: 'alpha' }).length, 0, 'no entry has a wave');
  // a wave: the entries that carry it, in the facets and in the text search
  const list = [entry('w1', { wave: 'alpha' }), entry('w2', { wave: 'alpha' }), entry('w3', { wave: 'beta' }), entry('w4')];
  assert.deepEqual(facetsOf(list).waves, ['alpha', 'beta']);
  assert.deepEqual(on({ w: 'alpha' }, list).map((e) => e.id), ['w1', 'w2']);
  assert.deepEqual(on({ q: 'beta' }, list).map((e) => e.id), ['w3']);
  assert.deepEqual(facetsOf([entry('x1'), entry('x2', { wave: '' })]).waves, [], 'an empty wave is none');
  // a live entry whose dispatcher is gone is in no state: not running, not waiting; All keeps it
  const gone = [running('g1', { dispatcherGone: true, ownerAlive: false }), waiting('g2', { ownerAlive: false }), running('g3')];
  assert.deepEqual(gone.map(isGone), [true, true, false]);
  assert.deepEqual(gone.map((e) => stateFilterOf(e)), ['gone', 'gone', 'running']);
  assert.deepEqual(on({ st: 'running' }, gone).map((e) => e.id), ['g3']);
  assert.deepEqual(on({ st: 'waiting' }, gone), []);
  assert.equal(on({}, gone).length, 3);
});

test('sort: the default is running (longest elapsed first), waiting (longest wait first), finished (newest first); the others and the ties', () => {
  const at = (min) => NOW - min * MIN;
  const run = (id, requested, started, over = {}) => running(id, { times: { requested: at(requested), started: at(started) }, attempts: [{ n: 1, machine: 'builder', started: at(started), outcome: 'running', runId: `run-${id}` }], ...over });
  const wait = (id, requested, over = {}) => waiting(id, { times: { requested: at(requested) }, wait: { since: at(requested), machines: [] }, ...over });
  const done = (id, requested, started, ended, over = {}) => entry(id, { times: { requested: at(requested), started: at(started), ended: at(ended) }, updated: at(ended), attempts: [{ n: 1, machine: 'builder', started: at(started), ended: at(ended), outcome: 'ok', runId: `run-${id}` }], ...over });
  const list = [done('fB', 30, 28, 9, { class: 'mid' }), wait('wB', 10, { class: 'mid' }), run('rB', 6, 5, { class: 'alpha' }), done('fA', 12, 11, 3, { class: 'alpha' }), wait('wA', 40, { class: '' }), run('rA', 25, 20, { class: 'zeta' })];
  const ids = (sort, input = list) => sortEntries(input, sort, { now: NOW }).map((e) => e.id);
  assert.deepEqual(ids(''), ['rA', 'rB', 'wA', 'wB', 'fA', 'fB'], 'running by elapsed, waiting by wait, finished by end');
  assert.deepEqual(ids('newest'), ['rB', 'wB', 'fA', 'rA', 'fB', 'wA'], 'by the request');
  assert.deepEqual(ids('wait'), ['wA', 'wB', 'rA', 'fB', 'rB', 'fA'], 'the longest wait first: a waiting entry has waited until now; a tie, the newest request first');
  assert.deepEqual(ids('duration'), ['rA', 'fB', 'fA', 'rB', 'wB', 'wA'], 'the longest run first: a running one runs until now; one that never ran is last');
  assert.deepEqual(ids('machine'), ['rB', 'fA', 'rA', 'fB', 'wB', 'wA'], 'by machine name; none last; a tie, the newest request first');
  assert.deepEqual(ids('class'), ['rB', 'fA', 'wB', 'fB', 'rA', 'wA'], 'by class; none last');
  assert.deepEqual(ids('branch', list.map((e) => (e.id === 'rB' ? { ...e, worktree: 'app-wt-b' } : e))), ['rB', 'wB', 'fA', 'rA', 'fB', 'wA'], 'by project/worktree (rB is on app-wt-b, the rest on app-wt-docs); a tie, the newest request first');
  // the order does not depend on the order of the input
  for (const sort of ['', 'newest', 'wait', 'duration', 'machine', 'class']) assert.deepEqual(ids(sort, [...list].reverse()), ids(sort), sort);
  assert.deepEqual(list.map((e) => e.id), ['fB', 'wB', 'rB', 'fA', 'wA', 'rA'], 'the input is not changed');
  // a gone entry is after the rest in the default sort, the longest silent first
  const withGone = [...list, running('gz', { dispatcherGone: true, ownerAlive: false, updated: at(50) }), running('gy', { dispatcherGone: true, ownerAlive: false, updated: at(70) })];
  assert.deepEqual(ids('', withGone), ['rA', 'rB', 'wA', 'wB', 'fA', 'fB', 'gy', 'gz']);
});

test('groups: by machine, branch, class or state; a group has its entries in the sort\'s order; the states keep the order of the default sort', () => {
  const nameOf = (k) => ({ builder: 'Builder', mini: 'Mini' })[k] ?? k;
  const list = [entry('a', { class: 'win-run' }), running('b', { class: 'compile' }), waiting('c', { class: 'compile', worktree: 'app-wt-b' }), entry('d', { class: 'win-run', ranOn: 'mini', attempts: [{ n: 1, machine: 'mini', outcome: 'ok' }] }), entry('e', { outcome: 'failed', exit: 1, state: 'failed' })];
  const summary = (g) => groupEntries(list, g, nameOf).map((x) => `${x.label}:${x.entries.map((e) => e.id).join('')}`);
  assert.deepEqual(summary('machine'), ['Builder:abe', 'Mini:d', 'no machine yet:c'], 'by name; the ones with no machine last');
  assert.deepEqual(summary('class'), ['compile:bc', 'win-run:ade'], 'the entries keep the order they came in');
  assert.deepEqual(summary('branch'), ['app/app-wt-b:c', 'app/app-wt-docs:abde']);
  assert.deepEqual(summary('state'), ['Running:b', 'Waiting:c', 'Failed:e', 'Done:ad']);
  assert.deepEqual(groupEntries(list, 'none').map((g) => g.entries.length), [5], 'no group: one list');
  assert.deepEqual(groupEntries(list, '').map((g) => g.label), ['']);
  assert.equal(groupEntries([entry('x', { class: '' })], 'class')[0].label, 'no class');
});

test('one row per job: a process row linked to an entry and the dispatcher folded into it leave Running and Projects, the counters count the job once', () => {
  const e = running('e1', { links: [{ machine: 'builder', jobId: 'p1' }], folded: [{ machine: 'main', jobId: 'd1' }], class: 'win-run' });
  const machines = MACHINES.map((m) => ({
    ...m,
    jobs: m.id === 'builder' ? [{ id: 'p1', kind: 'test', label: 'cargo test', state: 'running', elapsedSec: 100, progress: { done: 30, total: 60, label: '30 of 60' }, journalId: 'main/job-journal/e1', projectId: 'app', worktree: 'docs' }, { id: 'stray', kind: 'test', label: 'cargo test by hand', state: 'running', elapsedSec: 5 }] : m.id === 'main' ? [{ id: 'd1', kind: 'build', label: 'job.ps1', state: 'running', elapsedSec: 130, foldedInto: 'main/job-journal/e1' }] : [],
  }));
  const state = stateOf([e], machines);
  const list = buildList(state, NOW);
  const running_ = list.sections.find((s) => s.id === 'running').rows;
  assert.deepEqual(running_.map((r) => r.sel), ['run:main/job-journal/e1', 'job:builder/stray'], 'the merged row first, then the process nobody scheduled');
  assert.equal(list.counts.running, 2, 'the job once: the entry and the stray process, not the linked process or the dispatcher');
  const row = running_[0];
  assert.equal(row.type, 'run');
  assert.equal(row.sub, 'app · Builder · fastest free', 'branch, machine, a short why: the class is in the pane');
  assert.equal(row.pct, 50, 'the percentage of the linked process');
  assert.equal(visibleJobs(state, machines[1]).length, 1);
  assert.equal(visibleJobs(state, machines[0]).length, 0);
  // Projects: the entry is the row of its group, and the sentence says where it ran, never who dispatched it
  const groups = groupJobs(state);
  assert.deepEqual(groups.map((g) => g.rows.map((r) => r.key)), [['run:main/job-journal/e1'], ['builder/stray']], 'the entry (a label group) and the stray process (Unassigned), nothing else');
  const project = list.sections.find((s) => s.id === 'projects').rows[0];
  assert.match(project.sub, /testing on Builder/);
  assert.doesNotMatch(project.sub, /Main/, 'the dispatcher is no part of the sentence');
  const split = list.sections.find((s) => s.id === 'fleet').rows.find((r) => r.sel === 'jobs');
  assert.equal(split.title, 'Jobs');
  assert.deepEqual(resolveSelection(state, 'run:main/job-journal/e1', NOW).entry.id, 'e1');
  assert.equal(resolveSelection(state, 'run:main/job-journal/nope', NOW), null);
  assert.deepEqual(resolveSelection(state, 'jobs', NOW), { type: 'jobs' });
});

test('no job journal: no Job split row, the lists are the process rows as before, and the Jobs pane is still a place to explain it', () => {
  const state = normalizeState({ generatedAt: NOW, config: { version: 2 }, projects: [], machines: MACHINES.map((m) => ({ ...m, jobs: m.id === 'builder' ? [{ id: 'p', kind: 'build', label: 'cargo build', state: 'running', elapsedSec: 4 }] : [] })) });
  const list = buildList(state, NOW);
  assert.deepEqual(list.sections.find((s) => s.id === 'fleet').rows.map((r) => r.sel), ['overview']);
  assert.deepEqual(list.sections.find((s) => s.id === 'running').rows.map((r) => r.sel), ['job:builder/p']);
  assert.deepEqual(resolveSelection(state, 'jobs', NOW), { type: 'jobs' });
  assert.deepEqual(runsOf(state), []);
});

test('Recently finished holds the journal jobs, failures too; a finished process row nobody linked is its own row, a hand-run one is never hidden', () => {
  const ok = entry('ok1', { times: { requested: NOW - 12 * MIN, started: NOW - 11 * MIN, ended: NOW - 9 * MIN }, attempts: [{ n: 1, machine: 'builder', started: NOW - 11 * MIN, ended: NOW - 9 * MIN, outcome: 'ok', exit: 0, link: [] }] });
  const bad = failed('bad1', { times: { requested: NOW - 8 * MIN, started: NOW - 7 * MIN, ended: NOW - 6 * MIN } });
  const machines = MACHINES.map((m) => ({
    ...m,
    // q1 is a hand-run test that ended where and when the entry's attempt did: the page does not guess it is the same job
    jobs: m.id === 'builder' ? [{ id: 'q1', kind: 'test', label: 'cargo test', state: 'done', finishedAgoSec: 9 * 60 + 5 }, { id: 'q2', kind: 'test', label: 'cargo test by hand', state: 'done', finishedAgoSec: 3600 }] : [],
  }));
  const state = stateOf([ok, bad], machines);
  const list = buildList(state, NOW);
  const rows = list.sections.find((s) => s.id === 'recent').rows;
  assert.deepEqual(rows.map((r) => r.sel), ['run:main/job-journal/bad1', 'run:main/job-journal/ok1', 'job:builder/q1', 'job:builder/q2'], 'the failed entry (newest), the finished entry, then the two processes nobody linked');
  assert.equal(rows[0].accText, 'failed · exit 101');
  assert.equal(rows[0].accTone, 'red');
  assert.equal(list.sections.some((s) => s.id === 'attention'), false, 'what needs a look is an alert: see ui-notify-model.test.mjs');
  assert.deepEqual(deriveAlerts(state, NOW).map((a) => a.items), [['run:main/job-journal/bad1']], 'the one failure is one alert');
});

test('22: no job is in two sections of the list; a failed job is in Recently finished and in its alert (an alert is no section)', () => {
  const gate = entry('g1', { kind: 'group', class: 'gate', label: 'gate on builder', state: 'running', outcome: null, exit: null, attempts: [], times: { requested: NOW - 20 * MIN, started: NOW - 20 * MIN }, ranOn: null, placement: { kind: 'pinned', machine: 'builder', skipped: [] } });
  const entries = [running('r1'), running('r2', { parent: 'g1' }), waiting('w1'), failed('bad1'), entry('ok1'), gate];
  const machines = MACHINES.map((m) => ({ ...m, jobs: m.id === 'builder' ? [{ id: 'q1', kind: 'test', label: 'cargo test', state: 'done', finishedAgoSec: 20 * 60 }, { id: 'q2', kind: 'build', label: 'cargo build', state: 'running', elapsedSec: 12 }, { id: 'q3', kind: 'build', label: 'cargo check', state: 'failed', finishedAgoSec: 30 * 60 }] : [] }));
  const state = stateOf(entries, machines);
  const list = buildList(state, NOW);
  assert.equal(list.sections.some((s) => s.id === 'attention'), false);
  const listed = list.sections.filter((s) => ['running', 'waiting', 'recent'].includes(s.id)).flatMap((s) => s.rows.map((r) => r.sel));
  assert.equal(new Set(listed).size, listed.length, `a job once: ${listed.join(', ')}`);
  assert.ok(listed.includes('run:main/job-journal/bad1') && listed.includes('job:builder/q3'), 'the failures are in Recently finished');
  assert.deepEqual(list.sections.find((s) => s.id === 'waiting').rows.map((r) => r.sel), ['run:main/job-journal/w1']);
  const failures = deriveAlerts(state, NOW).filter((a) => a.kind === 'job-failed').flatMap((a) => a.items).sort();
  assert.deepEqual(failures, ['job:builder/q3', 'run:main/job-journal/bad1'], 'and in their alerts');
});

test('a gate whose job failed is not a second failure; one with no failing job in the window is', () => {
  const gate = entry('g1', { kind: 'group', class: 'gate', label: 'gate on builder', state: 'failed', outcome: 'failed', exit: 1, attempts: [], ranOn: null, times: { requested: NOW - 20 * MIN, started: NOW - 20 * MIN, ended: NOW - 5 * MIN }, placement: { kind: 'pinned', machine: 'builder', skipped: [] } });
  const child = failed('c1', { parent: 'g1', times: { requested: NOW - 19 * MIN, started: NOW - 18 * MIN, ended: NOW - 6 * MIN } });
  assert.deepEqual(runFailures(stateOf([gate, child]), NOW, 3600).map((r) => r.e.id), ['c1']);
  assert.deepEqual(runFailures(stateOf([gate]), NOW, 3600).map((r) => r.e.id), ['g1']);
  assert.deepEqual(runFailures(stateOf([gate, child]), NOW, 60), [], 'only the last hour, or what is asked');
});

test('"dispatcher gone", a long wait on an unreachable machine and a source that cannot be read are alerts, in words', () => {
  const gone = running('gone1', { ownerAlive: false, originAlive: false, dispatcherGone: true, updated: NOW - 5 * MIN });
  const stuck = waiting('stuck1', { label: 'gate waiting', wait: { since: NOW - 12 * MIN, position: 1, of: 1, machines: [{ machine: 'mini', why: 'unreachable', downSince: NOW - 20 * MIN }] }, times: { requested: NOW - 12 * MIN } });
  const state = stateOf([gone, stuck]);
  state.journal.sources.push({ machine: 'builder', name: 'job-journal', ok: false, error: 'folder missing', entries: 0, live: 0, skipped: {} });
  // the page has seen the flag and the unreadable source for a while (`watch`): both wait before they are an alert
  const byKey = Object.fromEntries(deriveAlerts(state, NOW, {}, { 'gone:main/4242': NOW - 3 * MIN, 'journal:builder': NOW - 3 * MIN }).map((a) => [a.key, a]));
  assert.equal(byKey['gone:main/4242'].title, 'cargo test · gone1 lost its dispatcher', 'the title is the readable one, not the command line');
  assert.equal(byKey['gone:main/4242'].sev, 'warning');
  assert.equal(byKey['wait:mini:unreachable'].sub, `Mini unreachable since ${clockShort(NOW - 20 * MIN)} · longest 12m`);
  assert.equal(byKey['journal:builder'].sub, 'Builder: folder missing');
  assert.equal(byKey['journal:builder'].sev, 'critical');
  // the job itself may be fine: a warning, never an error
  assert.notEqual(byKey['gone:main/4242'].sev, 'error');
});

test('a waiting entry whose dispatcher process is gone is an alert about its dispatcher and nothing else: no wait alert, no idle alert', () => {
  const gone = waiting('g1', { ownerAlive: false, dispatcherGone: true, updated: NOW - 5 * MIN, times: { requested: NOW - 180 * MIN }, wait: { since: NOW - 180 * MIN, position: 1, of: 1, machines: [{ machine: 'builder', why: 'busy flag' }] } });
  const alive = waiting('w1', { ownerAlive: true, times: { requested: NOW - 180 * MIN }, wait: { since: NOW - 180 * MIN, position: 1, of: 1, machines: [{ machine: 'builder', why: 'busy flag' }] } });
  const keys = (entries) => deriveAlerts(stateOf(entries), NOW, {}, { 'gone:main/4242': NOW - 3 * MIN }).map((a) => a.key).sort();
  assert.deepEqual(keys([gone]), ['gone:main/4242']);
  assert.deepEqual(keys([gone, alive]), ['gone:main/4242', 'idle:builder', 'idle:main', 'wait:builder:full'], 'the one that still waits keeps its alerts: the machine it names, and the dispatching machine, past its hour');
  const wait = deriveAlerts(stateOf([gone, alive]), NOW).find((a) => a.kind === 'long-wait');
  assert.deepEqual(wait.items, ['run:main/job-journal/w1'], 'the gone one is not in it');
  assert.equal(wait.sev, 'error', 'three hours is past the desktop limit');
  assert.match(wait.sub, /Builder busy flag · longest 3h 00m$/);
});

test('a job on a machine that does not answer is grey "<machine> not answering" and not counted as running; one whose dispatcher machine is offline says last seen', () => {
  const down = MACHINES.map((m) => (m.id === 'builder' ? { ...m, status: 'offline' } : m));
  const state = stateOf([running('r1'), waiting('w1')], down);
  const list = buildList(state, NOW);
  const rows = list.sections.find((s) => s.id === 'uncounted').rows; // listed, not counted: "Not counted"
  assert.equal(list.sections.some((s) => s.id === 'running'), false, 'Running holds only what the counter counts');
  const r1 = rows.find((r) => r.sel === 'run:main/job-journal/r1');
  assert.equal(r1.accText, 'Builder not answering');
  assert.equal(r1.state, 'stale');
  assert.equal(r1.tone, 'gray');
  assert.equal(list.counts.running, 0, 'it is not known to be running');
  assert.equal(list.counts.waiting, 1);
  const origin = stateOf([waiting('w2')], MACHINES.map((m) => (m.id === 'main' ? { ...m, status: 'offline', updatedAt: NOW - 5 * MIN } : m)));
  const w2 = buildList(origin, NOW).sections.find((s) => s.id === 'uncounted').rows.find((r) => r.sel === 'run:main/job-journal/w2');
  assert.match(w2.accText, /^last seen 5m ago$/);
  assert.equal(w2.dim, true);
});

test('a row says it in words: where, class, placement; waiting, elapsed, done or failed on the right; badges for fallback and retried', () => {
  const state = stateOf([
    entry('f1', { placement: { kind: 'fallback', machine: 'main', preferred: 'builder', reason: 'builder unreachable since 14:02:11', skipped: [] }, ranOn: 'main', attempts: [{ n: 1, machine: 'main', started: NOW - 9 * MIN, ended: NOW - 7 * MIN, outcome: 'ok', link: [] }] }),
    waiting('w1'),
    running('r1', { attempts: [{ n: 1, machine: 'mini', started: NOW - 5 * MIN, outcome: 'infra', ended: NOW - 4 * MIN, link: [] }, { n: 2, machine: 'builder', started: NOW - 2 * MIN, outcome: 'running', link: [] }] }),
  ]);
  const rows = Object.fromEntries(buildList(state, NOW).sections.flatMap((s) => s.rows).filter((r) => r.type === 'run').map((r) => [r.sel, r]));
  assert.equal(rows['run:main/job-journal/f1'].sub, 'app · Main · fallback', 'the scheduler\'s own sentence is for the pane');
  assert.deepEqual(rows['run:main/job-journal/f1'].badges.map((b) => b.text), ['fallback']);
  assert.equal(rows['run:main/job-journal/f1'].accText, 'done · 7m ago');
  assert.equal(rows['run:main/job-journal/w1'].sub, 'app · waiting · full', 'branch, "waiting", the reason kind');
  assert.equal(rows['run:main/job-journal/w1'].accText, 'waiting 3m');
  assert.equal(rows['run:main/job-journal/r1'].accText, '2m', 'elapsed time when the process has no percentage');
  assert.deepEqual(rows['run:main/job-journal/r1'].badges.map((b) => b.text), ['infra'], 'at most one chip: the most telling');
});

test('a running job whose dispatcher machine does not answer is grey "<dispatcher> not answering", not counted, and not a thing to look at', () => {
  const down = MACHINES.map((m) => (m.id === 'main' ? { ...m, status: 'offline', updatedAt: NOW - 5 * MIN } : m));
  const gone = running('gone1', { ownerAlive: false, dispatcherGone: true, updated: NOW - 5 * MIN });
  const stuck = waiting('stuck1', { wait: { since: NOW - 12 * MIN, position: 1, of: 1, machines: [{ machine: 'mini', why: 'unreachable', downSince: NOW - 20 * MIN }] }, times: { requested: NOW - 12 * MIN } });
  const state = stateOf([running('r1'), gone, stuck], down);
  assert.equal(runsOf(state).find((r) => r.e.id === 'r1').originLive, false);
  const list = buildList(state, NOW);
  const rows = list.sections.find((s) => s.id === 'uncounted').rows;
  const r1 = rows.find((r) => r.sel === 'run:main/job-journal/r1');
  assert.equal(r1.accText, 'Main not answering · last seen 5m ago');
  assert.equal(r1.state, 'stale');
  assert.equal(r1.tone, 'gray');
  assert.equal(r1.pct, null, 'no bar: its numbers are the file\'s last words');
  assert.equal(list.counts.running, 0, 'nothing says it runs');
  assert.equal(list.counts.waiting, 0, 'nor that it waits');
  assert.deepEqual(deriveAlerts(state, NOW).map((a) => a.key), ['machine:main'], 'the machine is the thing to look at: no alert for a wait or a gone dispatcher read from its old file');
  const group = groupJobs(state).find((g) => g.rows.some((r) => r.key === 'run:main/job-journal/r1'));
  assert.deepEqual([group.counts.running, group.counts.stale], [0, 3]);
  // a dispatcher that answers again: back to normal, the other rows too
  const back = stateOf([running('r1'), gone, stuck]);
  assert.equal(runsOf(back).find((r) => r.e.id === 'r1').originLive, true);
  assert.equal(buildList(back, NOW).counts.running, 1, 'the one whose dispatcher is gone is not running');
  assert.equal(buildList(back, NOW).sections.find((s) => s.id === 'gone').rows.length, 1);
  const alerts = deriveAlerts(back, NOW, {}, { 'gone:main/4242': NOW - 3 * MIN });
  assert.deepEqual(alerts.map((a) => a.kind).sort(), ['dispatcher-gone', 'idle-capacity', 'long-wait'], 'the gone dispatcher, the long wait, and the machine with room that the wait names');
  assert.ok(alerts.some((a) => a.key === 'idle:mini'));
});

test('a finished entry does not depend on its dispatcher machine', () => {
  const down = MACHINES.map((m) => (m.id === 'main' ? { ...m, status: 'offline' } : m));
  const state = stateOf([entry('ok1')], down);
  assert.equal(runsOf(state)[0].originLive, true);
  assert.equal(buildList(state, NOW).sections.find((s) => s.id === 'recent').rows[0].state, 'done');
});

test('a process row that is folded or linked stays one row when its machine does not answer (the server keeps the links): one row in Projects and the lists', () => {
  const e = running('e1', { links: [{ machine: 'builder', jobId: 'p1' }], folded: [{ machine: 'main', jobId: 'd1' }], ranOnStatus: 'offline' });
  const machines = MACHINES.map((m) => (m.id === 'main' || m.id === 'builder' ? { ...m, status: 'offline', updatedAt: NOW - 3 * MIN } : m)).map((m) => ({
    ...m,
    jobs: m.id === 'builder' ? [{ id: 'p1', kind: 'test', label: 'cargo test', state: 'running', elapsedSec: 100, journalId: 'main/job-journal/e1' }] : m.id === 'main' ? [{ id: 'd1', kind: 'build', label: 'job.ps1', state: 'running', elapsedSec: 130, foldedInto: 'main/job-journal/e1' }] : [],
  }));
  const state = stateOf([e], machines);
  assert.deepEqual(groupJobs(state).map((g) => g.rows.map((r) => r.key)), [['run:main/job-journal/e1']], 'one row, not the entry and the process rows beside it');
  assert.deepEqual(buildList(state, NOW).sections.find((s) => s.id === 'uncounted').rows.map((r) => r.sel), ['run:main/job-journal/e1']);
  assert.deepEqual(machines.flatMap((m) => visibleJobs(state, m)), []);
});

test('a hand-run process that ended where and when an attempt did is a row of its own: nothing guesses it is the entry\'s', () => {
  const ok = entry('ok2', { attempts: [{ n: 1, machine: 'builder', started: NOW - 11 * MIN, ended: NOW - 9 * MIN, outcome: 'ok', exit: 0, link: [] }] });
  const machines = MACHINES.map((m) => ({ ...m, jobs: m.id === 'builder' ? [{ id: 'hand', kind: 'test', label: 'cargo test by hand', state: 'done', finishedAgoSec: 9 * 60 }] : [] }));
  const state = stateOf([ok], machines);
  assert.deepEqual(groupJobs(state).flatMap((g) => g.rows.map((r) => r.key)).sort(), ['builder/hand', 'run:main/job-journal/ok2']);
});

test('a live entry between two attempts is on no machine: a "waiting" row, in no machine\'s split, and "waiting" in the dispatch line', () => {
  const between = waiting('b1', { attempts: [{ n: 1, machine: 'mini', started: NOW - 3 * MIN, ended: NOW - 2 * MIN, outcome: 'infra', exit: 3, link: [] }], times: { requested: NOW - 4 * MIN, started: NOW - 3 * MIN } });
  assert.equal(machineOf(between), null);
  assert.equal(machineOf(running('r1', { attempts: [{ n: 1, machine: 'mini', started: NOW - 5 * MIN, ended: NOW - 4 * MIN, outcome: 'infra', link: [] }, { n: 2, machine: 'builder', started: NOW - 2 * MIN, outcome: 'running', link: [] }] })), 'builder', 'the running attempt');
  assert.equal(machineOf(failed('f1', { attempts: [{ n: 1, machine: 'mini', started: NOW - 5 * MIN, ended: NOW - 4 * MIN, outcome: 'infra', link: [] }, { n: 2, machine: 'builder', started: NOW - 3 * MIN, ended: NOW - 2 * MIN, outcome: 'failed', link: [] }] })), 'builder', 'a finished entry: the last attempt');
  const state = stateOf([between]);
  const row = buildList(state, NOW).sections.find((s) => s.id === 'waiting').rows[0];
  assert.match(row.sub, /^app · waiting/);
  assert.ok(!/queued/i.test(row.sub), 'a waiting job: the word "waiting", never "queued"');
  const stats = splitStats(state.journal.entries);
  assert.equal(stats.machines.mini?.jobs ?? 0, 0, 'no job on the machine that dropped it');
  assert.equal(stats.machines.mini.busyMs, 60_000, 'its attempt still cost the busy time it cost');
  assert.equal(stats.window.waiting, 1);
  assert.equal(dispatchLine(state.journal.entries, 'main', (k) => k), 'Dispatching 1 job: waiting 1');
});

test('the Job split: a finished job on no machine and a class that never ran are counted, in words', () => {
  const none = entry('n1', { state: 'failed', outcome: 'infra', exit: null, attempts: [], class: 'heavy-test', ranOn: null });
  const stats = splitStats([none, entry('ok1')]);
  assert.deepEqual(stats.window.nowhere, { jobs: 1, infra: 1 });
  assert.deepEqual([stats.classes['heavy-test'].total, stats.classes['heavy-test'].nowhere, stats.classes['win-run'].nowhere], [0, 1, 0]);
  assert.equal(nowhereWords(stats), '1 job ran nowhere (infra)');
  assert.equal(splitSentence(stats, (k) => k), 'last 2 finished · builder 1 · 1 ran nowhere');
  assert.equal(splitSentence(splitStats([entry('o', { placement: { kind: 'owner', machine: 'main', skipped: [] }, attempts: [{ n: 1, machine: 'main', started: NOW - 3 * MIN, ended: NOW - 2 * MIN, outcome: 'ok', link: [] }] })]), (k) => k), 'last 1 finished · main 1 (1 -Local)');
});

test('check 21: on the 100-entry journal no row\'s sub-line has more than three parts, no row more than one chip, and none says "queued"', () => {
  const state = fixtureState();
  const rows = runsOf(state).map((r) => runRow('check', state, r, NOW));
  assert.ok(rows.length >= 100, 'every entry of the fixture, not only what the list shows');
  for (const r of rows) {
    assert.ok(r.sub.split(' · ').length <= 3, `${r.key}: ${r.sub}`);
    assert.ok(r.badges.length <= 1, `${r.key}: one chip at most`);
    assert.doesNotMatch(`${r.title} ${r.sub} ${r.accText}`, /queued/i, r.key);
  }
});
