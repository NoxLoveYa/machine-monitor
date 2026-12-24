// What the engine says: the view and job messages of the demo scenarios, the fixtures the app is built against, and the commands.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createAlertBook } from '../src/engine/alerts.mjs';
import { createEngine } from '../src/engine/engine.mjs';
import { demoSource } from '../src/engine/run.mjs';

const START = 1_700_000_000_000;

// An engine on `source` whose messages are collected. `stop()` it at the end: it has a timer.
function setup({ source, now, book = createAlertBook({ now }), ...rest }) {
  const sent = [];
  const logs = [];
  const dropped = [];
  const writer = { send: (m) => sent.push(m), drop: (type) => dropped.push(type) };
  const engine = createEngine({ writer, source, book, now, version: '0', demo: true, log: (l) => logs.push(l), ...rest });
  const say = (message) => engine.command(JSON.stringify(message));
  const take = (type) => sent.splice(0).filter((m) => m.type === type);
  return { engine, sent, logs, dropped, say, take, book };
}

const demo = (scenario) => {
  let clock = START;
  const source = demoSource(scenario, () => clock);
  clock += 5000;
  return { source, now: () => clock };
};

function viewOf(scenario) {
  const t = setup(demo(scenario));
  t.engine.start();
  t.engine.stop();
  return t.sent.find((m) => m.type === 'view');
}

function jobOf(scenario, id) {
  const t = setup(demo(scenario));
  t.engine.start();
  t.say({ type: 'open', id });
  t.engine.stop();
  return t.sent.find((m) => m.type === 'job');
}

const DATA_KEYS = new Set(['id', 'command', 'path', 'lines', 'worktree', 'project', 'machine', 'jobs', 'waiting']);
function words(value, out = []) {
  if (typeof value === 'string') out.push(value);
  else if (value && typeof value === 'object') for (const [k, v] of Object.entries(value)) if (!DATA_KEYS.has(k)) words(v, out);
  return out;
}
const plainWords = (message) => assert.deepEqual(words(message).filter((s) => /[·▲⏸●✕✖…→×—–]/.test(s)), []);

const listsHoldTogether = (view) => {
  const ids = new Set(view.jobs.map((j) => j.id));
  assert.equal(ids.size, view.jobs.length, 'a job is listed once');
  for (const list of [...view.machines.map((m) => [...m.jobs, ...m.waiting]), ...view.projects.map((p) => p.jobs)]) for (const id of list) assert.ok(ids.has(id), id);
  for (const state of ['running', 'waiting']) assert.equal(view.counts[state], view.jobs.filter((j) => j.state === state).length, state);
};

test('busy: five projects on three busy machines, with running, waiting, failed and unknown jobs', () => {
  const view = viewOf('busy');
  assert.equal(view.sentence, '7 running, 3 waiting.');
  assert.deepEqual(view.machines.map((m) => m.state), ['busy', 'busy', 'busy']);
  assert.equal(view.projects.length, 5);
  assert.deepEqual(view.projects.filter((p) => p.known).map((p) => p.id), ['workspace']);
  assert.ok(view.projects.some((p) => p.id === 'name:atlas-web' && !p.known && p.jobs.length));
  assert.deepEqual([...new Set(view.jobs.map((j) => j.state))].sort(), ['failed', 'passed', 'running', 'stale', 'waiting']);
  assert.ok(view.alerts.length && view.figures.length);
  listsHoldTogether(view);
  plainWords(view);
});

test('idle: nothing runs or waits', () => {
  const view = viewOf('idle');
  assert.deepEqual([view.sentence, view.counts.running, view.counts.waiting], ['All quiet.', 0, 0]);
  assert.deepEqual(view.machines.map((m) => m.state), ['idle', 'idle', 'idle']);
  listsHoldTogether(view);
  plainWords(view);
});

test('away: a machine that does not answer and one the scheduler disabled say so', () => {
  const view = viewOf('away');
  assert.deepEqual(view.machines.map((m) => m.state), ['busy', 'offline', 'disabled']);
  assert.match(view.machines[1].words, /^Not answering: /);
  assert.match(view.machines[2].words, /^Disabled until /);
  assert.deepEqual(view.notes, ['Build Box is not answering.']);
  assert.ok(view.jobs.some((j) => j.state === 'stale' && j.words === 'Unknown, Build Box not answering'));
  listsHoldTogether(view);
  plainWords(view);
});

test('the job message has the detail of a running, a waiting and a failed job; an id that is gone is not found', () => {
  const running = jobOf('busy', 'run:workstation/job-journal/demo-run');
  assert.deepEqual([running.found, running.state, running.log.lines.length > 0, running.timeline.length > 0], [true, 'running', true, true]);
  const waiting = jobOf('busy', 'run:workstation/job-journal/demo-wait');
  assert.deepEqual([waiting.state, waiting.words.startsWith('Waiting: ')], ['waiting', true]);
  const failed = jobOf('busy', 'job:studio-mac/h');
  assert.deepEqual([failed.state, failed.failures.length, failed.log.lines.length > 0], ['failed', 1, true]);
  // a job of the journal says its command and, once it has an attempt, where its log is
  assert.deepEqual([running.command, running.log.path.endsWith('.log'), waiting.command, waiting.log.path], ['cargo test -p api-server', true, 'cargo check --workspace', '']);
  for (const job of [running, waiting, failed]) plainWords(job);
  assert.deepEqual(jobOf('busy', 'run:nobody'), { type: 'job', id: 'run:nobody', found: false });
});

test('the fixtures have the fields the engine sends', () => {
  const lines = (name) => readFileSync(new URL(`./fixtures/app/${name}.jsonl`, import.meta.url), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const shape = (o) => Object.keys(o).sort();
  for (const scenario of ['busy', 'idle', 'away']) {
    const [hello, view, ...jobs] = lines(scenario);
    assert.deepEqual([hello.type, hello.protocol, hello.demo, view.type], ['hello', 1, true, 'view']);
    const live = viewOf(scenario);
    assert.deepEqual(shape(view), shape(live));
    for (const key of ['machines', 'projects', 'jobs', 'alerts', 'figures']) assert.deepEqual(shape(view[key][0]), shape(live[key][0]), `${scenario} ${key}`);
    assert.deepEqual(jobs.map((j) => j.state), scenario === 'busy' ? ['running', 'waiting', 'failed'] : []);
    for (const job of jobs) assert.deepEqual(shape(job), shape(jobOf(scenario, job.id)), job.id);
    if (jobs.length) assert.ok(jobs[2].log.lines.length);
  }
});

test('two projects with one folder name stay apart: the configured one, and the one only the queue names', () => {
  const { source, now } = demo('busy');
  const state = () => {
    const s = source.state();
    const stray = s.journal.entries.find((e) => e.projectId && e.state === 'waiting');
    Object.assign(stray, { projectId: '', project: 'workspace' });
    return s;
  };
  const t = setup({ source: { ...source, state }, now });
  t.engine.start();
  t.engine.stop();
  const view = t.take('view')[0];
  const named = view.projects.filter((p) => p.name.toLowerCase() === 'workspace');
  assert.deepEqual(named.map((p) => [p.id, p.known]), [['workspace', true], ['name:workspace', false]]);
  assert.equal(named[1].jobs.length, 1);
  assert.ok(!named[0].jobs.includes(named[1].jobs[0]));
});

// One machine, whose state the test changes.
function oneMachine() {
  let clock = START;
  const machine = { id: 'alpha', name: 'Alpha', os: 'linux', status: 'online', paused: false, jobs: [], queues: [], notes: [], health: {}, collectorErrors: {}, intervalMs: 2000, updatedAt: START };
  const paces = [];
  let stops = 0;
  const source = {
    state: () => ({ config: { warnings: [] }, projects: [], machines: [{ ...machine }], journal: { entries: [], sources: [] } }),
    history: () => ({ machines: {} }),
    pace: (n) => paces.push(n),
    stop: () => stops++,
  };
  const goDown = () => {
    Object.assign(machine, { status: 'offline', error: 'ssh: connect timed out' });
    clock += 60_000;
  };
  return { source, machine, goDown, paces, stops: () => stops, now: () => clock };
}

test('a machine that stops answering is one notice; a muted one is none', () => {
  for (const muted of [false, true]) {
    const world = oneMachine();
    const t = setup(world);
    t.engine.start();
    if (muted) t.say({ type: 'mute', target: { kind: 'machine', id: 'alpha' }, until: world.now() / 1000 + 3600 });
    world.goDown();
    t.engine.tick();
    t.engine.tick();
    t.engine.stop();
    const notices = t.sent.filter((m) => m.type === 'notice');
    assert.equal(notices.length, muted ? 0 : 1);
    const { mutes } = t.sent.findLast((m) => m.type === 'view');
    assert.deepEqual(mutes.map((m) => m.target), muted ? [{ kind: 'machine', id: 'alpha' }] : []);
    if (!muted) assert.deepEqual([notices[0].title, notices[0].tone, notices[0].target], ['Alpha is not answering', 'failed', { kind: 'machine', id: 'alpha' }]);
  }
});

test('nothing is news before every machine has answered or failed once', () => {
  const world = oneMachine();
  world.machine.status = 'connecting';
  const t = setup(world);
  t.engine.start();
  world.goDown(); // the first answer is a failure: what is wrong at the start is not a notice
  t.engine.tick();
  t.engine.stop();
  assert.equal(t.take('notice').length, 0);
});

test('a view is sent again only after a change', () => {
  const world = oneMachine();
  const t = setup(world);
  t.engine.start();
  t.engine.tick();
  assert.equal(t.take('view').length, 1);
  world.goDown();
  t.engine.tick();
  t.engine.stop();
  assert.equal(t.take('view').length, 1);
});

test('a hidden window polls slower and gets notices and the status but no view; shown again, it gets one at once', () => {
  const world = oneMachine();
  const t = setup(world);
  t.engine.start();
  t.take('view');
  t.say({ type: 'visible', on: false });
  world.goDown();
  t.engine.tick();
  const hidden = t.sent.splice(0);
  assert.deepEqual(hidden.map((m) => m.type), ['notice', 'status']);
  assert.deepEqual(Object.keys(hidden[1]), ['type', 'at', 'sentence', 'counts']);
  t.engine.tick();
  assert.equal(t.sent.length, 0, 'the status too is sent only after a change');
  t.say({ type: 'visible', on: true });
  assert.equal(t.take('view').length, 1);
  assert.deepEqual([world.paces, t.dropped], [[4, 1], ['view', 'status']]);
  t.say({ type: 'quit' });
  assert.equal(world.stops(), 1);
});

test('read lowers the unread count', () => {
  const world = oneMachine();
  const t = setup(world);
  t.engine.start();
  world.goDown();
  t.engine.tick();
  const [view] = t.take('view').slice(-1);
  assert.equal(view.counts.unread, 1);
  t.say({ type: 'read', id: view.alerts[0].id });
  t.engine.tick();
  t.engine.stop();
  assert.deepEqual(t.take('view').map((v) => [v.counts.unread, v.alerts[0].unread]), [[0, false]]);
});

test('open sends the job until close; a line that is not JSON and an unknown command are logged and ignored', () => {
  const t = setup(demo('busy'));
  t.engine.start();
  t.sent.length = 0;
  t.engine.command('{not json');
  t.engine.command('null');
  t.say({ type: 'dance' });
  t.say({ type: 'toString' });
  t.say({ type: 'mute' });
  assert.deepEqual([t.sent.length, t.logs.length], [0, 5]);
  t.say({ type: 'open', id: 'job:studio-mac/h' });
  t.engine.tick();
  assert.equal(t.take('job').length, 1, 'an unchanged job is sent once');
  t.say({ type: 'close' });
  t.engine.tick();
  t.engine.stop();
  assert.equal(t.take('job').length, 0);
});

test('an engine that cannot work says hello and why, and nothing else', () => {
  const t = setup({ problem: { title: 'No config', text: 'Write one here — then start again.', path: '/x — y.json' } });
  t.engine.start();
  t.say({ type: 'open', id: 'x' });
  t.say({ type: 'visible', on: false });
  t.say({ type: 'visible', on: true });
  t.engine.stop();
  assert.deepEqual(t.sent.map((m) => m.type), ['hello', 'problem']);
  assert.deepEqual([t.sent[1].text, t.sent[1].path], ['Write one here, then start again.', '/x — y.json']);
});
