import test from 'node:test';
import assert from 'node:assert/strict';
import { loadCollectors } from '../src/collectors.mjs';
import { validateConfig, ConfigError } from '../src/config.mjs';
import { Poller } from '../src/poller.mjs';
import { checkJobPolicy, compilePolicy, applyPolicy, jobPolicyWarning, policyCounts } from '../src/policy.mjs';
import { normalizeResult } from '../src/normalize.mjs';
import { reportCheck } from '../src/cli.mjs';

const { registry } = await loadCollectors();

const POLICY = { warnKinds: ['build', 'test'], allow: ['allowed-runner\\.js'], fallback: '--local\\s+"(?<reason>[^"]*)"' };
const job = (extra = {}) => ({ kind: 'build', label: 'cargo build', state: 'running', ...extra });
const run = (jobs, policy = POLICY) => applyPolicy(jobs, compilePolicy(policy));

// --- validation

test('jobPolicy: a good value has no problems; each wrong part is named', () => {
  assert.deepEqual(checkJobPolicy(undefined, 'p'), []);
  assert.deepEqual(checkJobPolicy(POLICY, 'p'), []);
  assert.match(checkJobPolicy('build', 'p')[0], /^p: must be an object/);
  assert.match(checkJobPolicy({ warn: ['build'] }, 'p')[0], /^p\.warn: unknown key/);
  assert.match(checkJobPolicy({ warnKinds: 'build' }, 'p')[0], /^p\.warnKinds: a list of job kinds/);
  assert.match(checkJobPolicy({ warnKinds: [''] }, 'p')[0], /^p\.warnKinds/);
  assert.match(checkJobPolicy({ allow: 'x' }, 'p')[0], /^p\.allow: a list of patterns/);
  assert.match(checkJobPolicy({ allow: ['ok', '(unclosed'] }, 'p')[0], /^p\.allow\[1\]: invalid pattern/);
  assert.match(checkJobPolicy({ allow: [5] }, 'p')[0], /^p\.allow\[0\]: expected a pattern string/);
  assert.match(checkJobPolicy({ fallback: '(a+)+' }, 'p')[0], /^p\.fallback: a repeated group/);
});

test('jobPolicy: a repeated alternation can backtrack without end and is refused; plain and single-use ones are not', () => {
  assert.match(checkJobPolicy({ fallback: '(a|a)+$' }, 'p')[0], /repeated group/);
  assert.match(checkJobPolicy({ allow: ['(?:x|xy)*'] }, 'p')[0], /repeated group/);
  for (const ok of ['^(?:(?:x|xy)z)+$', '(a|b)c', 'run-(?:nightly|weekly)\\.sh', '(?:x|y)?z+', '[(a|a)+]', '\\(a|a\\)+']) assert.deepEqual(checkJobPolicy({ allow: [ok] }, 'p'), [], ok);
});

test('jobPolicy: an empty pattern is refused (it would match every job)', () => {
  assert.match(checkJobPolicy({ allow: [''] }, 'p')[0], /^p\.allow\[0\]: an empty pattern/);
  assert.match(checkJobPolicy({ fallback: '' }, 'p')[0], /^p\.fallback: an empty pattern/);
});

test('jobPolicy: allow or fallback without warnKinds is a config warning, with a machine named', () => {
  assert.equal(jobPolicyWarning(undefined), '');
  assert.equal(jobPolicyWarning({}), '');
  assert.equal(jobPolicyWarning({ allow: [] }), '');
  assert.equal(jobPolicyWarning(POLICY), '');
  assert.match(jobPolicyWarning({ allow: ['x'], fallback: 'y' }), /allow and fallback but no warnKinds/);
  assert.match(jobPolicyWarning({ warnKinds: [], fallback: 'y' }), /fallback but no warnKinds/);
  const { warnings } = validateConfig({ machines: [{ id: 'main', transport: 'local', os: 'windows', jobPolicy: { allow: ['x'] } }] }, registry);
  assert.deepEqual(warnings, ['main: jobPolicy has allow but no warnKinds: it judges no job']);
  assert.deepEqual(validateConfig({ machines: [{ id: 'main', transport: 'local', os: 'windows', jobPolicy: POLICY }] }, registry).warnings, []);
});

test('config: a machine takes a jobPolicy; a bad one fails the load with the machine named', () => {
  const m = (jobPolicy) => ({ id: 'main', transport: 'local', os: 'windows', jobPolicy });
  const ok = validateConfig({ machines: [m(POLICY)] }, registry);
  assert.deepEqual(ok.machines[0].jobPolicy, POLICY);
  assert.equal(validateConfig({ machines: [m(undefined)] }, registry).machines[0].jobPolicy, undefined);
  assert.throws(
    () => validateConfig({ machines: [m({ warnKinds: ['build'], allow: ['['] })] }, registry),
    (err) => err instanceof ConfigError && /machines\[0\]\.jobPolicy\.allow\[0\]: invalid pattern/.test(err.errors[0]),
  );
});

test('config v2: defaults.jobPolicy is inherited; a machine value replaces it as a whole; a bad default is reported once', () => {
  const raw = {
    version: 2,
    defaults: { jobPolicy: POLICY },
    machines: [{ id: 'main', os: 'windows' }, { id: 'builder', os: 'linux', transport: 'ssh', ssh: 'builder.example', jobPolicy: { warnKinds: ['analysis'] } }],
  };
  const { machines } = validateConfig(raw, registry);
  assert.deepEqual(machines[0].jobPolicy, POLICY);
  assert.deepEqual(machines[1].jobPolicy, { warnKinds: ['analysis'] });
  raw.defaults.jobPolicy = { allow: ['('] };
  try {
    validateConfig(raw, registry);
    assert.fail('should throw');
  } catch (err) {
    assert.ok(err instanceof ConfigError);
    assert.equal(err.errors.filter((e) => /jobPolicy/.test(e)).length, 1, 'reported once, not again for the machine that would inherit it');
    assert.match(err.errors[0], /^defaults\.jobPolicy\.allow\[0\]: invalid pattern/);
  }
});

// --- warn, allow, fallback

test('a watched kind warns; an unwatched kind, a finished job and a queued job do not', () => {
  const jobs = run([job(), job({ kind: 'analysis' }), job({ state: 'done' }), job({ state: 'queued' }), job({ kind: 'TEST', state: 'degraded' })]);
  assert.deepEqual(jobs.map((j) => j.policy), [{ state: 'warn' }, undefined, undefined, undefined, { state: 'warn' }]);
});

test('allow: the job\'s own command line or any parent\'s lifts the warning, and the job carries no policy', () => {
  const jobs = run([
    job({ policyText: ['cargo build', 'sh allowed-runner.js --x'] }),
    job({ policyText: ['allowed-runner.js cargo test'] }),
    job({ policyText: ['cargo build', 'bash build.sh'] }),
  ]);
  assert.deepEqual(jobs.map((j) => j.policy), [undefined, undefined, { state: 'warn' }]);
  assert.ok(jobs.every((j) => !('policyText' in j)), 'the internal text is gone');
});

test('allow wins over fallback; the case of a pattern does not matter', () => {
  const [j] = run([job({ policyText: ['ALLOWED-RUNNER.JS --local "x"'] })]);
  assert.equal(j.policy, undefined);
});

test('fallback: a match on a parent marks the job, with the named reason when there is one', () => {
  const [a, b, c] = run([
    job({ policyText: ['cargo build', 'node launch.js --local "remote machines offline"'] }),
    job({ policyText: ['cargo build'] }),
    job({ policyText: ['cargo test', 'node launch.js --local "  two\nlines  "'] }),
  ]);
  assert.deepEqual(a.policy, { state: 'fallback', reason: 'remote machines offline' });
  assert.deepEqual(b.policy, { state: 'warn' });
  assert.equal(c.policy.reason, 'two lines');
  const [plain] = run([job({ policyText: ['x --local'] })], { warnKinds: ['build'], fallback: '--local\\b' });
  assert.deepEqual(plain.policy, { state: 'fallback' }, 'no (?<reason>) group: no reason');
});

test('a job without a process is matched on its label and detail', () => {
  const policy = { warnKinds: ['analysis'], allow: ['nightly'], fallback: 'offline' };
  const jobs = run([
    { kind: 'analysis', label: 'Analysis of app', state: 'running' },
    { kind: 'analysis', label: 'Analysis of app', detail: 'nightly batch', state: 'running' },
    { kind: 'analysis', label: 'Analysis of app', detail: 'remotes offline', state: 'running' },
  ], policy);
  assert.deepEqual(jobs.map((j) => j.policy), [{ state: 'warn' }, undefined, { state: 'fallback' }]);
});

test('no policy, or no warnKinds: nothing is flagged but policyText is still removed', () => {
  assert.equal(compilePolicy(undefined), null);
  assert.equal(compilePolicy({ allow: ['x'] }), null);
  const jobs = applyPolicy([job({ policyText: ['cargo build'], policy: { state: 'warn' } })], null);
  assert.equal(jobs[0].policy, undefined);
  assert.ok(!('policyText' in jobs[0]));
});

test('policyCounts counts warnings and fallbacks', () => {
  assert.deepEqual(policyCounts(run([job(), job(), job({ policyText: ['--local "r"'] }), job({ kind: 'other' })])), { warn: 2, fallback: 1 });
  assert.deepEqual(policyCounts(undefined), { warn: 0, fallback: 0 });
});

test('jobs sharing a parent match its command line once per pattern', () => {
  const policy = compilePolicy({ warnKinds: ['build'], allow: ['never-matches', 'also-never'], fallback: 'nope' });
  const calls = { allow0: 0, allow1: 0, fallback: 0 };
  const count = (re, key) => ({ exec: (text) => (calls[key]++, re.exec(text)) });
  policy.allow = [count(policy.allow[0], 'allow0'), count(policy.allow[1], 'allow1')];
  policy.fallback = count(policy.fallback, 'fallback');
  const parent = 'bash shared-launcher.sh';
  const jobs = applyPolicy([0, 1, 2].map((i) => job({ policyText: [`cargo build ${i}`, parent] })), policy);
  assert.ok(jobs.every((j) => j.policy.state === 'warn'));
  // three own lines, one parent line: four lines, each once per pattern
  assert.deepEqual(calls, { allow0: 4, allow1: 4, fallback: 4 });
});

test('normalize keeps the command lines for the policy (long ones whole, up to 1600 characters) and drops junk', () => {
  const long = `cargo ${'x'.repeat(1400)}`;
  const { jobs } = normalizeResult({ jobs: [{ kind: 'build', label: 'b', policyText: [long, 5, null, 'a\u0000b'] }] });
  assert.equal(jobs[0].policyText[0], long);
  assert.deepEqual(jobs[0].policyText.slice(1), ['5', 'ab']);
  const longer = normalizeResult({ jobs: [{ kind: 'build', label: 'b', policyText: [`cargo ${'x'.repeat(2000)}`, 'y'.repeat(1600), 'z'.repeat(1601)] }] }).jobs[0].policyText;
  assert.deepEqual(longer.map((t) => t.length), [1600, 1600, 1600]);
  assert.equal(longer[0], `cargo ${'x'.repeat(1594)}`, 'the start is kept');
  const many = normalizeResult({ jobs: [{ kind: 'build', label: 'b', policyText: Array.from({ length: 30 }, (_, i) => `p${i}`) }] }).jobs[0].policyText;
  assert.equal(many.length, 17, 'the process and 16 parents');
});

// --- the poller: processes collector, the parents' command lines, the state

const row = (...f) => f.join('\t');
const PROCS = [
  row(90, 1, 'node.exe', '1.00', 1000, 100, 'C:\\tools\\node.exe', 'node C:\\tools\\launch.js --local "remote machines offline"'),
  row(100, 90, 'cargo.exe', '5.00', 1000, 60, 'C:\\tools\\cargo.exe', 'cargo build --release'),
  row(101, 100, 'rustc.exe', '4.00', 2000, 50, 'C:\\tools\\rustc.exe', 'rustc'),
  row(200, 1, 'pwsh.exe', '1.00', 1000, 90, 'C:\\tools\\pwsh.exe', 'pwsh -File C:\\tools\\allowed-runner.js'),
  row(210, 200, 'cargo.exe', '5.00', 1000, 40, 'C:\\tools\\cargo.exe', 'cargo test'),
  row(300, 1, 'cargo.exe', '5.00', 1000, 30, 'C:\\tools\\cargo.exe', 'cargo check'),
].join('\n');

function fakeRunner(procs) {
  return async (machine, script) => {
    const nonce = /@@mm:(\w+):begin/.exec(script)[1];
    let out = '';
    for (const [, id] of script.matchAll(/@@mm:\w+:begin:([\w.-]+)@@/g)) out += `@@mm:${nonce}:begin:${id}@@\n${id === '_procs' ? procs : ''}\n@@mm:${nonce}:end:${id}@@\n`;
    return { ok: true, stdout: out };
  };
}

async function snapshotOf(jobPolicy) {
  const { machines } = validateConfig({ machines: [{ id: 'main', transport: 'local', os: 'windows', collectors: ['processes'], jobPolicy }] }, registry);
  const poller = new Poller(machines, registry, { runner: fakeRunner(PROCS) });
  await poller.pollOnce(poller.machines[0]);
  return poller.snapshot();
}

test('a job that runs on this machine: warn, allowed by a parent, or fallback with the launcher\'s reason', async () => {
  const [s] = await snapshotOf(POLICY);
  const by = Object.fromEntries(s.jobs.map((j) => [j.label, j]));
  assert.deepEqual(by['cargo build'].policy, { state: 'fallback', reason: 'remote machines offline' });
  assert.equal(by['cargo test'].policy, undefined, 'the parent matched allow');
  assert.deepEqual(by['cargo check'].policy, { state: 'warn' });
  // the state as /api/state serves it: policy is there, the internal command lines are not
  const served = JSON.parse(JSON.stringify(s));
  assert.ok(served.jobs.every((j) => !('policyText' in j)));
  assert.deepEqual(policyCounts(served.jobs), { warn: 1, fallback: 1 });
  assert.ok(!JSON.stringify(served).includes('launch.js'), 'parent command lines are not served');
});

test('a machine without a policy flags nothing', async () => {
  const [s] = await snapshotOf(undefined);
  assert.equal(s.jobs.length, 3);
  assert.ok(s.jobs.every((j) => j.policy === undefined && !('policyText' in j)));
});

const machineWith = (jobPolicy, extra = {}) => validateConfig({ machines: [{ id: 'main', transport: 'local', os: 'windows', collectors: ['processes'], jobPolicy, ...extra }] }, registry).machines;

test('a machine that is not online or degraded serves no verdicts (they are the last poll\'s)', async () => {
  const poller = new Poller(machineWith(POLICY), registry, { runner: fakeRunner(PROCS) });
  const m = poller.machines[0];
  await poller.pollOnce(m);
  const verdicts = () => poller.snapshot()[0].jobs.filter((j) => j.policy).length;
  assert.equal(verdicts(), 2);
  m.status = 'degraded';
  assert.equal(verdicts(), 2);
  for (const status of ['offline', 'connecting', 'paused']) {
    m.status = status;
    assert.equal(verdicts(), 0, status);
  }
  m.status = 'online';
  assert.equal(verdicts(), 2, 'the stored verdicts are not lost');
});

test('hot reload: a changed jobPolicy gives the new verdict at the next poll', async () => {
  const poller = new Poller(machineWith(POLICY), registry, { runner: fakeRunner(PROCS) });
  await poller.pollOnce(poller.machines[0]);
  const verdict = (label) => poller.snapshot()[0].jobs.find((j) => j.label === label).policy;
  assert.deepEqual(verdict('cargo check'), { state: 'warn' });
  poller.apply(machineWith({ warnKinds: ['build'], allow: ['cargo check'] }));
  await poller.pollOnce(poller.machines[0]);
  assert.equal(verdict('cargo check'), undefined, 'now allowed');
  assert.equal(verdict('cargo test'), undefined, 'no longer allowed by its parent, but not a build either');
  poller.apply(machineWith({ warnKinds: ['build', 'test'] }));
  await poller.pollOnce(poller.machines[0]);
  assert.deepEqual(verdict('cargo check'), { state: 'warn' });
  poller.apply(machineWith(undefined));
  await poller.pollOnce(poller.machines[0]);
  assert.equal(verdict('cargo check'), undefined, 'no policy: no verdict');
});

test('config v2: a machine with "jobPolicy": {} has none, even with defaults.jobPolicy', () => {
  const { machines } = validateConfig({ version: 2, defaults: { jobPolicy: POLICY }, machines: [{ id: 'main', os: 'windows' }, { id: 'quiet', os: 'windows', jobPolicy: {} }] }, registry);
  assert.notEqual(compilePolicy(machines[0].jobPolicy), null);
  assert.equal(compilePolicy(machines[1].jobPolicy), null);
});

// --- check

const machine = (id, jobs = []) => ({ id, status: 'online', error: null, collectorErrors: {}, jobs, queues: [], notes: [] });

test('check: a policy warning makes the exit code 1 and is printed; a fallback only prints', () => {
  const lines = [];
  const log = (l) => lines.push(l);
  assert.equal(reportCheck([machine('main', [job()])], log), 0, 'a job with no policy');
  assert.equal(reportCheck([machine('main', [job({ policy: { state: 'fallback', reason: 'remotes offline' } })])], log), 0);
  assert.ok(lines.some((l) => /policy: build "cargo build" runs here as a fallback \(remotes offline\)/.test(l)));
  assert.equal(reportCheck([machine('main', [job({ policy: { state: 'warn' } })]), machine('builder')], log), 1);
  assert.ok(lines.some((l) => /policy: build "cargo build" should run on another machine/.test(l)));
});
