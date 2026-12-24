import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { jobChips, jobTitle, startsWithLauncher, tokenize } from '../src/model/label.js';
import { buildList } from '../src/model/list-model.js';
import { deriveAlerts } from '../src/model/notify-model.js';
import { buildIndex } from '../src/model/palette.js';
import { normalizeState } from '../src/model/model.js';

// Readable job titles (docs/ux-redesign/layout.md, "Job titles"): the launcher goes, the script or test name stays.

const LAUNCHED = /^(?:powershell|pwsh|bash -c|cmd \/c|node )/i;

test('18: the examples of the layout doc give their titles', () => {
  const entry = (command, over = {}) => ({ label: command, command, kind: 'test', class: 'win-run', attempts: [], ...over });
  const table = [
    [entry('powershell -NoProfile -File scripts\\tests\\queue.test.ps1'), 'queue.test.ps1'],
    [entry('powershell -NoProfile -ExecutionPolicy Bypass -File scripts\\checks.ps1', { kind: 'group', class: 'gate' }), 'gate'],
    [entry('cargo test -p core -p js --target-dir target\\dev'), 'cargo test core, js'],
    [entry('cargo test -p launcher --test m0 api_smoke'), 'cargo test launcher · m0 · api_smoke'],
    [entry('bash scripts/tests/remote.test.sh'), 'remote.test.sh'],
    [entry("bash -c 'T=$(mktemp -d); mkdir -p $T/p; …'"), 'inline bash: mktemp'],
  ];
  for (const [e, title] of table) assert.equal(jobTitle(e), title, e.command);
});

test('18: launchers, flags and paths are stripped in every shape the doc lists; an unknown command is left as it is', () => {
  const t = (command, over = {}) => jobTitle({ label: command, command, kind: 'test', class: 'win-run', attempts: [], ...over });
  assert.equal(t('pwsh -NoLogo -NonInteractive -File "C:\\Program Files\\x\\run.ps1" -Machine laptop'), 'run.ps1 -Machine laptop');
  assert.equal(t('powershell.exe -ExecutionPolicy Bypass -Command & scripts\\checks.ps1 -Fast'), 'checks.ps1 -Fast');
  assert.equal(t('cmd /c scripts\\build.cmd'), 'build.cmd');
  assert.equal(t('cmd.exe /d /s /c "scripts\\build.cmd release"'), 'build.cmd release');
  assert.equal(t('bash -lc "cargo test -p core"'), 'cargo test core');
  assert.equal(t('sh -c ./scripts/x.sh'), 'x.sh');
  assert.equal(t('node --test test/foo.test.mjs'), 'foo.test.mjs');
  assert.equal(t('npx tsc --noEmit'), 'tsc --noEmit');
  assert.equal(t('node -e "console.log(1)"'), 'inline node script');
  assert.equal(t('bash -c "a; b"'), 'inline bash: a');
  assert.equal(t('bash -c "FOO=1 make all && make test"'), 'inline bash: make');
  assert.equal(t('scripts/tests/remote.test.sh --quick'), 'remote.test.sh --quick');
  assert.equal(t('bash tests/suite.sh -- --test-threads 4'), 'suite.sh', 'what follows a bare -- belongs to the program the script starts');
  assert.equal(t('cargo test -p core -- --test-threads 4'), 'cargo test core');
  assert.equal(t('cargo +nightly build --release --workspace --manifest-path x/Cargo.toml'), 'cargo build');
  assert.equal(t('cargo test --package a --package=b --test it filter_x'), 'cargo test a, b · it · filter_x');
  assert.equal(t('npm run build'), 'npm run build', 'not a launcher: as it is');
  assert.equal(t('powershell'), 'shell command', 'nothing left to show: never the launcher word');
  assert.equal(t('powershell -NoProfile'), 'shell command');
  assert.equal(t('x'.repeat(200)).length, 80, 'cut to 80 characters');
});

test('18: a producer label that is not the command is kept; a gate is "gate" with its -Full or -Fast flag', () => {
  const e = (over) => ({ label: '', command: '', kind: 'test', class: 'win-run', attempts: [], ...over });
  assert.equal(jobTitle(e({ label: 'Ghidra analysis of the build', command: 'bash scripts/ghidra.sh /x/y' })), 'Ghidra analysis of the build');
  assert.equal(jobTitle(e({ label: 'gate on builder -Full', command: 'powershell -File checks.ps1 -Full' })), 'gate on builder -Full', 'rule 2: a label that is not the command');
  assert.equal(jobTitle(e({ kind: 'group', class: 'gate', label: 'gate on builder', command: 'powershell -NoProfile -File scripts\\checks.ps1 -Full -Machine builder' })), 'gate -Full');
  assert.equal(jobTitle(e({ kind: 'group', class: 'gate', command: 'powershell -File scripts\\checks.ps1 -Fast' })), 'gate -Fast');
  assert.equal(jobTitle(e({ kind: 'test', class: 'gate-run', label: 'x', command: 'x' })), 'gate', 'a class that starts with "gate"');
  // a label that starts with a launcher and differs from the command (the producer cut it) is derived from the command
  assert.equal(jobTitle(e({ label: 'powershell -NoProfile -File sc', command: 'powershell -NoProfile -File scripts\\tests\\queue.test.ps1' })), 'queue.test.ps1');
  assert.equal(jobTitle({ label: 'job a' }), 'job a', 'a process row has a label only');
  assert.equal(jobTitle({ label: '' }), 'job');
});

test('M4: the audit table: a wrapper script is a chip, the test name after `--` shows, node\'s value flags are skipped, script blocks are stripped, a cut label is its command', () => {
  const e = (command, over = {}) => ({ label: command, command, kind: 'test', class: 'win-run', attempts: [], ...over });
  const table = [
    ['powershell -NoProfile -File scripts\\tests\\queue.test.ps1', 'queue.test.ps1', []],
    ['powershell -NoProfile -File scripts\\on-test-desktop.ps1 cargo test -p app-launcher --test m0 some_test -- --nocapture', 'cargo test app-launcher · m0 · some_test', ['test desktop']],
    ['cargo test -p app-core --test resolver -- resolve_a resolve_b --exact', 'cargo test app-core · resolver · resolve_a +1', []],
    ['cargo test -p app-core --test resolver -- --test-threads 1 resolve_a', 'cargo test app-core · resolver · resolve_a', []],
    ['powershell -NoProfile -File scripts\\gate.ps1 -Full', 'gate.ps1 -Full', []],
    ['node --test', 'node --test', []],
    ['node --test test/a.test.mjs test/b.test.mjs', 'a.test.mjs +1', []],
    ['node --test-timeout 60000 test/a.test.mjs', 'a.test.mjs', []],
    ['powershell -NoProfile -File scripts\\job.ps1 -- cargo test -p x', 'cargo test x', []],
    ['powershell -NoProfile -Command "& { cargo test -p x }"', 'cargo test x', []],
    ['pwsh -NoProfile -File scripts/tests/x.test.ps1 -Name "a b"', 'x.test.ps1 -Name a b', []],
    ['& "C:\\Program Files\\PowerShell\\7\\pwsh.exe" -File x.ps1', 'x.ps1', []],
    ['   ', 'job', []],
    ['\u0000\u0001', 'job', []],
  ];
  for (const [command, title, chips] of table) {
    assert.equal(jobTitle(e(command)), title, JSON.stringify(command));
    assert.deepEqual(jobChips(e(command, { outcome: 'ok', placement: { kind: 'fastest' }, attempts: [{ n: 1, outcome: 'ok' }] })).map((c) => c.text), chips, `chips of ${JSON.stringify(command)}`);
  }
  assert.equal(jobTitle({}), 'job');
  assert.equal(jobTitle({ label: null, command: null }), 'job');
  // the producer's label is the first words of the command: it is the command, so the jobs of one command have one kind of title
  const long = 'powershell -NoProfile -File scripts\\on-test-desktop.ps1 cargo test -p app-launcher --test m0 some_test -- --nocapture';
  assert.equal(jobTitle(e(long, { label: 'powershell -NoProfile -File scripts\\on-test-desktop.ps1 cargo test' })), 'cargo test app-launcher · m0 · some_test');
  assert.equal(jobTitle(e('cargo test -p app-core --test resolver -- resolve_a resolve_b', { label: 'cargo test -p app-core --test resolver -- resolve_a' })), 'cargo test app-core · resolver · resolve_a +1');
  assert.equal(jobTitle(e('cargo test -p app-core -p app-js --target-dir target\\dev', { label: 'cargo test -p app-core -p app-js' })), 'cargo test app-core, app-js');
  assert.equal(jobTitle(e('cargo test -p a', { label: 'my own words' })), 'my own words', 'a label that is not the start of the command stays');
});

test('tokenize and startsWithLauncher', () => {
  assert.deepEqual(tokenize(`a 'b c' "d e" f\\g -x="y z"`), ['a', 'b c', 'd e', 'f\\g', '-x="y', 'z"']);
  assert.deepEqual(tokenize('  '), []);
  assert.deepEqual(tokenize('a "never closed'), ['a', 'never closed']);
  assert.equal(startsWithLauncher('  PowerShell.exe -File x'), true);
  assert.equal(startsWithLauncher('C:\\Windows\\System32\\cmd.exe /c x'), true);
  assert.equal(startsWithLauncher('cargo test'), false);
  assert.equal(startsWithLauncher(''), false);
});

test('chips: one at most, the most telling first; a cargo --release run says so when nothing else does', () => {
  const e = (over = {}) => ({ label: 'cargo test -p core', command: 'cargo test -p core', kind: 'test', attempts: [{ n: 1, machine: 'a', outcome: 'ok' }], placement: { kind: 'fastest' }, outcome: 'ok', ...over });
  assert.deepEqual(jobChips(e()), []);
  assert.deepEqual(jobChips(e({ attempts: [{ n: 1, outcome: 'ok' }, { n: 2, outcome: 'ok' }] })).map((c) => c.text), ['retried']);
  assert.deepEqual(jobChips(e({ placement: { kind: 'fallback' }, attempts: [{ n: 1 }, { n: 2 }] })).map((c) => c.text), ['fallback'], 'fallback before retried');
  assert.deepEqual(jobChips(e({ placement: { kind: 'owner' } })).map((c) => c.text), ['-Local']);
  assert.deepEqual(jobChips(e({ outcome: 'infra', placement: { kind: 'fallback' }, attempts: [{ n: 1, outcome: 'infra' }, { n: 2 }] })).map((c) => c.text), ['infra'], 'infra first');
  assert.deepEqual(jobChips(e({ expect: 'fail', outcome: 'failed', exit: 1 })).map((c) => c.text), ['failed as expected']);
  assert.deepEqual(jobChips(e({ command: 'cargo build --release -p core', label: 'cargo build --release -p core' })).map((c) => c.text), ['release']);
  assert.deepEqual(jobChips(e({ command: 'cargo build --release -p core', label: 'cargo build --release -p core', attempts: [{ n: 1 }, { n: 2 }] })).map((c) => c.text), ['retried'], 'release gives way to a telling chip');
  assert.deepEqual(jobChips({ label: 'a process' }), [], 'a process row has no attempts');
});

// The shared 100-entry fixture and a state of it: no title anywhere starts with a launcher.
const DIR = new URL('./fixtures/journal-100/', import.meta.url);
const raw = readdirSync(DIR).filter((f) => f.endsWith('.json') && f !== 'expected.json').map((f) => JSON.parse(readFileSync(new URL(f, DIR), 'utf8')));
const NOW = Math.max(...raw.map((e) => e.updated)) + 60_000;

test('17: no title (list row, job pane heading, alert, palette result) starts with a launcher, over every label and command of journal-100', () => {
  assert.ok(raw.length >= 100);
  for (const e of raw) {
    for (const text of [e.label, e.command]) {
      const title = jobTitle({ ...e, label: text, command: text });
      assert.doesNotMatch(title, LAUNCHED, `${text}  ->  ${title}`);
    }
    assert.doesNotMatch(jobTitle(e), LAUNCHED, e.id);
  }
  // some launchers the fixture has not: every shape of the doc, as a label, a command and both
  for (const text of ['powershell -NoProfile -File x.ps1', 'pwsh -c "y"', 'bash -c "a; b"', 'cmd /c z.cmd', 'node a.js', 'node', 'powershell', 'cmd /c']) {
    assert.doesNotMatch(jobTitle({ label: text, command: text, attempts: [] }), LAUNCHED, text);
    assert.doesNotMatch(jobTitle({ label: text, attempts: [] }), LAUNCHED, text);
  }
  const MACHINES = ['main', 'builder', 'mini'].map((id) => ({ id, name: id, os: 'linux', status: 'online', updatedAt: NOW - 1000, intervalMs: 3000, jobs: [], health: {} }));
  const entries = raw.map((e) => ({ ...e, key: `main/job-journal/${e.id}`, originMachine: 'main', originStatus: 'online', ranOn: e.attempts.at(-1)?.machine ?? null, ranOnStatus: 'online', links: [], folded: [], dispatcherGone: false }));
  // turn a few of them into failures and waits so that the alerts have titles to check
  const failing = entries.filter((e) => e.state === 'done').slice(0, 5).map((e) => ({ ...e, state: 'failed', outcome: 'failed', exit: 1, times: { ...e.times, ended: NOW - 60_000 }, updated: NOW - 60_000 }));
  const state = normalizeState({ generatedAt: NOW, config: { version: 2 }, projects: [], machines: MACHINES, journal: { entries: [...failing, ...entries.filter((e) => !failing.some((f) => f.id === e.id))], sources: [{ machine: 'main', name: 'job-journal', ok: true, entries: entries.length, live: 0, skipped: {} }] } });
  const titles = [
    ...buildList(state, NOW).rows.map((r) => r.title),
    ...buildIndex(state, NOW).filter((i) => i.type === 'job').map((i) => i.title),
    ...deriveAlerts(state, NOW).map((a) => a.title),
  ];
  assert.ok(titles.length > 50 && deriveAlerts(state, NOW).length > 0);
  for (const title of titles) assert.doesNotMatch(title, LAUNCHED, title);
});
