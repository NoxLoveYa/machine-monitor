import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { main } from '../src/cli.mjs';
import { migrate, formatReport } from '../src/migrate.mjs';
import { expand } from '../src/expand.mjs';
import { validateConfig } from '../src/config.mjs';
import { loadCollectors } from '../src/collectors.mjs';

const { registry } = await loadCollectors();
const root = mkdtempSync(path.join(tmpdir(), 'mm-migrate-'));
after(() => rmSync(root, { recursive: true, force: true }));

const MATCH = 'App(?:-wt-(?<wt>[\\w-]+))?';
const PROJECT = { match: MATCH, label: '{wt|main}' };
const STEPS = { jobMatch: 'checks\\.ps1', step: '^=== ', stepDone: '^(PASS|FAIL):' };

// Three machines, invented values, the shape of a real file: a local Windows desktop with a project, an ssh Mac, an ssh Windows laptop.
const v1 = () => ({
  port: 8787,
  machines: [
    {
      id: 'desktop', name: 'Desktop', transport: 'local', os: 'windows',
      collectors: [
        'health',
        { id: 'processes', options: { projectPatterns: [{ ...PROJECT }], targetDirs: ['D:\\work\\App*\\target\\dev'] } },
        { id: 'progress-log', options: { path: 'D:\\work\\App*\\target\\dev\\checks.log', project: { ...PROJECT }, ...STEPS } },
        { id: 'ghidra', options: { projectsDir: 'D:\\ghidra\\projects' } },
        { id: 'openchamber-heavy', options: { node: 'C:\\Apps\\Server.exe', script: 'C:\\Apps\\heavy.cjs' } },
      ],
    },
    {
      id: 'mac', name: 'Mac mini', transport: 'ssh', os: 'macos', ssh: { host: 'mac', user: 'alice' },
      collectors: ['health', 'processes', { id: 'ghidra', options: { projectsDir: '~/ghidra/projects' } }],
    },
    {
      id: 'laptop', name: 'Laptop', transport: 'ssh', os: 'windows', ssh: { host: 'laptop.example', user: 'alice', identityFile: '~/.ssh/monitor_key' },
      collectors: ['health', 'processes', { id: 'flag-file', options: { path: 'C:\\work\\busy', label: 'Busy flag' } }, { id: 'top', options: { count: 3 } }],
    },
  ],
});

const names = (m) => m.collectors.map((c) => (typeof c === 'string' ? c : c.name ?? c.id));
const byId = (v2, id) => v2.machines.find((m) => m.id === id);

test('the three-machine file: project app is extracted, everything else is kept', () => {
  const { v2, report } = migrate(v1(), registry, { hostOs: 'windows' });
  assert.equal(v2.version, 2);
  assert.equal(v2.port, 8787);
  assert.deepEqual(v2.projects, [{
    id: 'app', name: 'App', folder: 'App', worktree: '-wt-(?<wt>[\\w-]+)',
    presets: { 'rust-cargo': { targetDir: 'target/dev' }, 'step-log': { log: 'target/dev/checks.log', ...STEPS } },
  }]);
  const desktop = byId(v2, 'desktop');
  assert.equal(desktop.inherit, false);
  assert.deepEqual(desktop.projects, { app: { root: 'D:\\work' } });
  assert.deepEqual(desktop.collectors, [
    'health',
    { id: 'processes', options: { projectPatterns: [] } }, // an emptied list stays: it still replaces the built-in pattern
    { id: 'ghidra', options: { projectsDir: 'D:\\ghidra\\projects' } },
    { id: 'openchamber-heavy', options: { node: 'C:\\Apps\\Server.exe', script: 'C:\\Apps\\heavy.cjs' } },
  ]);
  // mac and laptop are carried over as they were: their lists, no root, no project of their own
  assert.deepEqual({ ...byId(v2, 'mac') }, { ...v1().machines[1], inherit: false, collectors: v1().machines[1].collectors });
  assert.equal(byId(v2, 'mac').projects, undefined);
  assert.equal(byId(v2, 'laptop').projects, undefined);
  assert.deepEqual(names(byId(v2, 'laptop')), ['health', 'processes', 'flag-file', 'top']);
  assert.deepEqual(report.projects, [{ id: 'app', folder: 'App', byMatch: false }]);
  assert.deepEqual(report.dropped, []);
});

test('the report says what moved, what each machine gains and where no root was given', () => {
  const { report } = migrate(v1(), registry, { hostOs: 'windows' });
  const lines = (id) => report.machines.find((m) => m.id === id).lines;
  assert.deepEqual(lines('desktop'), ['moved to project app: patterns, target folder, progress-log (root D:\\work)', 'kept: health, processes, ghidra, openchamber-heavy']);
  for (const id of ['mac', 'laptop']) {
    assert.ok(lines(id).includes('gains: patterns of app'), id);
    assert.ok(lines(id).includes('no root for app: patterns only'), id);
  }
  assert.match(formatReport(report).join('\n'), /^projects: app \(folder App\)/);
});

test('expand(v2) holds everything expand(v1) had, per machine', () => {
  const raw = v1();
  const { v2 } = migrate(raw, registry, { hostOs: 'windows' });
  validateConfig(raw, registry, { hostOs: 'windows' });
  const after = expand(v2, registry, 'windows');
  assert.deepEqual(after.errors, []);
  const desktop = after.machines[0];
  const processes = desktop.collectors.find((c) => c.name === 'processes');
  assert.deepEqual(processes.options.targetDirs, ['D:\\work\\App*\\target\\dev']);
  assert.equal(processes.options.projectPatterns.length, 1, 'an explicit list still replaces the built-in pattern');
  assert.deepEqual(
    { projectId: processes.options.projectPatterns[0].projectId, label: processes.options.projectPatterns[0].label },
    { projectId: 'app', label: '{wt|main}' },
  );
  const log = desktop.collectors.find((c) => c.name === 'progress-log@app');
  assert.equal(log.options.path, 'D:\\work\\App*\\target\\dev\\checks.log');
  assert.deepEqual({ jobMatch: log.options.jobMatch, step: log.options.step, stepDone: log.options.stepDone }, STEPS);
  assert.equal(log.options.project.label, '{wt|main}');
  // the other collectors, same options
  for (const name of ['health', 'ghidra', 'openchamber-heavy']) {
    assert.deepEqual(desktop.collectors.find((c) => c.name === name)?.options, raw.machines[0].collectors.map((c) => (typeof c === 'string' ? { id: c } : c)).find((c) => c.id === name).options);
  }
  // mac and laptop: same collectors in the same order, the project pattern in front of the built-in one, no target folder (no root)
  for (const [i, id] of [[1, 'mac'], [2, 'laptop']]) {
    const m = after.machines[i];
    assert.deepEqual(m.collectors.map((c) => c.name), names(raw.machines[i]), id);
    const patterns = m.collectors.find((c) => c.name === 'processes').options.projectPatterns;
    assert.equal(patterns[0].projectId, 'app');
    assert.ok(patterns.length > 1, 'the built-in pattern is still there');
    assert.equal(m.collectors.find((c) => c.name === 'processes').options.targetDirs, undefined);
  }
  assert.ok(after.warnings.some((w) => /laptop: no root for project app/.test(w)));
});

test('an unparsable pattern becomes the project\'s match; its folder comes from the progress-log path', () => {
  const odd = '(?<project>foo|bar)[\\\\/]';
  const raw = v1();
  raw.machines[0].collectors[1].options = { projectPatterns: [{ match: odd, label: '{project}' }], targetDirs: ['D:\\work\\foo*\\target\\dev'] };
  raw.machines[0].collectors[2].options.project = { match: odd, label: '{project}' };
  raw.machines[0].collectors[2].options.path = 'D:\\work\\foo*\\target\\dev\\checks.log';
  const { v2, report } = migrate(raw, registry, { hostOs: 'windows' });
  assert.equal(v2.projects.length, 1);
  assert.deepEqual({ id: v2.projects[0].id, folder: v2.projects[0].folder, match: v2.projects[0].match, label: v2.projects[0].label, worktree: v2.projects[0].worktree }, { id: 'project-1', folder: 'foo', match: odd, label: '{project}', worktree: undefined });
  assert.deepEqual(byId(v2, 'desktop').projects, { 'project-1': { root: 'D:\\work' } });
  assert.deepEqual(report.projects, [{ id: 'project-1', folder: 'foo', byMatch: true }]);
});

test('an unparsable glob stays where it was; the parsable one moves', () => {
  const raw = v1();
  raw.machines[0].collectors[1].options.targetDirs = ['D:\\work\\App*', 'D:\\work\\App*\\target\\dev'];
  const { v2 } = migrate(raw, registry, { hostOs: 'windows' });
  assert.equal(v2.projects.length, 1);
  assert.deepEqual(byId(v2, 'desktop').collectors[1].options, { projectPatterns: [], targetDirs: ['D:\\work\\App*'] });
  assert.deepEqual(expand(v2, registry, 'windows').machines[0].collectors.find((c) => c.name === 'processes').options.targetDirs, ['D:\\work\\App*', 'D:\\work\\App*\\target\\dev']);
});

test('a pattern that is no Folder(?:suffix)? and names no folder through a log path stays on the machine', () => {
  const raw = v1();
  raw.machines[0].collectors[1].options.projectPatterns = [{ match: '(?<project>foo|bar)[\\\\/]', label: '{project}' }];
  raw.machines[0].collectors[1].options.targetDirs = [];
  raw.machines[0].collectors.splice(2, 1);
  const { v2, report } = migrate(raw, registry, { hostOs: 'windows' });
  assert.equal(v2.projects, undefined);
  assert.equal(report.dropped.length, 1);
  assert.deepEqual(byId(v2, 'desktop').collectors[1].options.projectPatterns, [{ match: '(?<project>foo|bar)[\\\\/]', label: '{project}' }]);
});

test('a project that would reorder what a machine runs goes back onto it unchanged, with the reason', () => {
  const raw = v1();
  const other = { match: 'xyz', label: '{project}' };
  raw.machines[0].collectors[1].options.projectPatterns = [{ ...PROJECT }, other]; // app first: the project would be appended after xyz
  const { v2, report } = migrate(raw, registry, { hostOs: 'windows' });
  assert.equal(v2.projects, undefined);
  assert.deepEqual(byId(v2, 'desktop').collectors[1].options.projectPatterns, [{ ...PROJECT }, other]);
  assert.deepEqual(byId(v2, 'desktop').collectors[1].options.targetDirs, ['D:\\work\\App*\\target\\dev']);
  assert.equal(byId(v2, 'desktop').projects, undefined);
  const dropped = report.dropped.find((d) => d.project === 'app');
  assert.match(dropped.reason, /processes entry no longer holds/);
  assert.ok(report.dropped.some((d) => d.match === 'xyz'), 'the pattern with no folder is reported too');
  assert.match(formatReport(report).join('\n'), /left as it was: pattern .*app/);
});

test('a second machine with other relative paths gets a machine override instead of losing them', () => {
  const raw = v1();
  raw.machines[1].collectors = ['health', { id: 'processes', options: { projectPatterns: [{ ...PROJECT }], targetDirs: ['~/work/App*/target/debug'] } }];
  const { v2 } = migrate(raw, registry, { hostOs: 'windows' });
  assert.equal(v2.projects[0].presets['rust-cargo'].targetDir, 'target/dev');
  assert.deepEqual(byId(v2, 'mac').projects, { app: { root: '~/work', presets: { 'rust-cargo': { targetDir: 'target/debug' } } } });
  assert.deepEqual(expand(v2, registry, 'windows').machines[1].collectors.find((c) => c.name === 'processes').options.targetDirs, ['~/work/App*/target/debug']);
});

test('a repeated collector id gets a name so the file stays valid', () => {
  const raw = v1();
  raw.machines[2].collectors.push({ id: 'flag-file', options: { path: 'C:\\work\\other', label: 'Other flag' } });
  const { v2 } = migrate(raw, registry, { hostOs: 'windows' });
  assert.deepEqual(names(byId(v2, 'laptop')), ['health', 'processes', 'flag-file', 'top', 'flag-file-2']);
  assert.equal(expand(v2, registry, 'windows').errors.length, 0);
});

test('a version 1 file with fields only version 2 reads is refused; an invalid one is not migrated', () => {
  const withProjects = { ...v1(), projects: [] };
  assert.throws(() => migrate(withProjects, registry, { hostOs: 'windows' }), /"projects".*remove it first/);
  const withRoot = v1();
  withRoot.machines[1].root = '~/work';
  assert.throws(() => migrate(withRoot, registry, { hostOs: 'windows' }), /"root".*remove it first/);
  assert.throws(() => migrate({ machines: [{ id: 'A' }] }, registry, { hostOs: 'windows' }), /Invalid config/);
});

test('a version 2 input is "already version 2"; "version": 1 is treated like no version', () => {
  assert.deepEqual(migrate({ version: 2, machines: [] }, registry), { already: true });
  const { v2 } = migrate({ ...v1(), version: 1 }, registry, { hostOs: 'windows' });
  assert.equal(v2.version, 2);
  assert.equal(v2.projects.length, 1);
});

const LIB = { match: 'Lib(?:-(?<wt>\\w+))?', label: '{wt|main}' };
const oneMachine = (options, extra = []) => ({ machines: [{ id: 'd', os: 'windows', transport: 'local', collectors: [{ id: 'processes', options }, ...extra] }] });

test('a machine that used the built-in pattern: the derived pattern comes first, so the report says the labels change', () => {
  const raw = v1();
  const { v2, report } = migrate(raw, registry, { hostOs: 'windows' });
  const line = (id) => report.machines.find((m) => m.id === id).lines.find((l) => l.startsWith('labels change'));
  for (const id of ['mac', 'laptop']) assert.match(line(id), /^labels change: jobs under App\* show \{wt\|main\} instead of the folder name/, id);
  assert.equal(line('desktop'), undefined, 'its own list had the pattern already: nothing changes');
  // the real regexes: the built-in pattern still comes after the project's
  const patterns = expand(v2, registry, 'windows').machines[1].collectors.find((c) => c.name === 'processes').options.projectPatterns;
  const re = (p) => new RegExp(p.match);
  const job = '/srv/work/App/target/debug/app ';
  assert.ok(re(patterns[0]).test(job) && patterns[0].projectId === 'app');
  assert.match(formatReport(report).join('\n'), /labels change: jobs under App\*/);
});

test('several projects on one machine all migrate; a failing one does not take the others down', () => {
  const raw = oneMachine({ projectPatterns: [{ ...PROJECT }, { ...LIB }], targetDirs: ['D:\\w\\App*\\target', 'D:\\w\\Lib*\\target'] });
  const { v2, report } = migrate(raw, registry, { hostOs: 'windows' });
  assert.deepEqual(v2.projects.map((p) => p.id), ['app', 'lib']);
  assert.deepEqual(byId(v2, 'd').projects, { app: { root: 'D:\\w' }, lib: { root: 'D:\\w' } });
  assert.deepEqual(report.dropped, []);
  // moved folders are appended after the machine's own: app's folder first would end up behind the plain one, lib's last stays in place
  raw.machines[0].collectors[0].options.targetDirs = ['D:\\w\\App*\\target', 'D:\\w\\Extra\\target', 'D:\\w\\Lib*\\target'];
  const part = migrate(raw, registry, { hostOs: 'windows' });
  assert.deepEqual(part.v2.projects.map((p) => p.id), ['lib']);
  assert.deepEqual(part.report.dropped.map((d) => d.project), ['app']);
});

test('a project id never collides with the id another project takes from its folder', () => {
  const odd = 'zz(?<project>x)';
  const raw = oneMachine(
    { projectPatterns: [{ match: 'project-2(?:-(?<wt>\\w+))?' }, { match: odd, label: '{project}' }] },
    [{ id: 'progress-log', options: { path: 'D:\\w\\Zed*\\c.log', project: { match: odd, label: '{project}' } } }],
  );
  const { v2 } = migrate(raw, registry, { hostOs: 'windows' });
  const ids = (v2.projects ?? []).map((p) => p.id);
  assert.equal(new Set(ids).size, ids.length);
  assert.ok(!ids.includes('project-2') || v2.projects.find((p) => p.id === 'project-2').folder === 'project-2');
  assert.deepEqual(ids, ['project-3'], 'project-2 is the folder name of the first pattern: the second takes the next free number');
  assert.deepEqual(expand(v2, registry, 'windows').errors, []);
});

test('a disabled collector entry names no project', () => {
  const raw = v1();
  raw.machines[0].collectors[1].enabled = false;
  raw.machines[0].collectors[2].enabled = false;
  const { v2, report } = migrate(raw, registry, { hostOs: 'windows' });
  assert.equal(v2.projects, undefined);
  assert.deepEqual(report.dropped, []);
  assert.deepEqual(byId(v2, 'desktop').collectors[1], { id: 'processes', options: raw.machines[0].collectors[1].options, enabled: false });
});

test('on Windows a glob that spells the folder in another case still migrates', () => {
  const raw = oneMachine({ projectPatterns: [{ ...PROJECT }], targetDirs: ['D:\\work\\app*\\target'] });
  const { v2 } = migrate(raw, registry, { hostOs: 'windows' });
  assert.equal(v2.projects?.[0]?.id, 'app');
  assert.deepEqual(byId(v2, 'd').projects, { app: { root: 'D:\\work' } });
});
// --- the command ---

function fixtureFile(raw = v1()) {
  const dir = mkdtempSync(path.join(root, 'case-'));
  const file = path.join(dir, 'config.json');
  writeFileSync(file, `${JSON.stringify(raw, null, 2)}\n`);
  return { dir, file };
}
async function run(argv) {
  const out = [];
  const err = [];
  const { log, error } = console;
  console.log = (...a) => out.push(a.join(' '));
  console.error = (...a) => err.push(a.join(' '));
  try {
    const code = await main(argv);
    return { code, out: out.join('\n'), err: err.join('\n') };
  } finally {
    console.log = log;
    console.error = error;
  }
}

test('migrate writes <name>.v2.json beside the source and leaves the source alone; the result loads', async () => {
  const { dir, file } = fixtureFile();
  const before = readFileSync(file, 'utf8');
  const r = await run(['migrate', '--config', file]);
  assert.equal(r.code, 0, r.err);
  assert.equal(readFileSync(file, 'utf8'), before);
  assert.deepEqual(readdirSync(dir).sort(), ['config.json', 'config.v2.json']);
  const out = JSON.parse(readFileSync(path.join(dir, 'config.v2.json'), 'utf8'));
  assert.equal(out.version, 2);
  assert.match(r.out, /moved to project app/);
  const check = await run(['expand', 'mac', '--config', path.join(dir, 'config.v2.json')]);
  assert.equal(check.code, 0, check.err);
});

test('migrate refuses when <name>.v2.json exists, and leaves it as it is', async () => {
  const { dir, file } = fixtureFile();
  const target = path.join(dir, 'config.v2.json');
  writeFileSync(target, 'mine');
  const r = await run(['migrate', '--config', file]);
  assert.equal(r.code, 1);
  assert.match(r.err, /exists already/);
  assert.equal(readFileSync(target, 'utf8'), 'mine');
});

test('migrate --in-place copies the original to .v1.bak.json (then -2) and replaces the file', async () => {
  const { dir, file } = fixtureFile();
  const before = readFileSync(file, 'utf8');
  writeFileSync(path.join(dir, 'config.v1.bak.json'), 'an older backup');
  const r = await run(['migrate', '--in-place', '--config', file]);
  assert.equal(r.code, 0, r.err);
  assert.equal(readFileSync(path.join(dir, 'config.v1.bak.json'), 'utf8'), 'an older backup');
  assert.equal(readFileSync(path.join(dir, 'config.v1.bak-2.json'), 'utf8'), before);
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).version, 2);
  assert.equal(readdirSync(dir).some((f) => f.includes('.tmp-')), false);
  const again = await run(['migrate', '--in-place', '--config', file]);
  assert.equal(again.code, 0);
  assert.match(again.out, /already version 2/);
});

test('migrate --in-place makes config.v1.bak.json when nothing is in the way', async () => {
  const { dir, file } = fixtureFile();
  const before = readFileSync(file, 'utf8');
  assert.equal((await run(['migrate', '--in-place', '--config', file])).code, 0);
  assert.equal(readFileSync(path.join(dir, 'config.v1.bak.json'), 'utf8'), before);
});

test('migrate --dry-run prints the file and the report and writes nothing', async () => {
  const { dir, file } = fixtureFile();
  const before = readFileSync(file, 'utf8');
  const r = await run(['migrate', '--dry-run', '--config', file]);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(readdirSync(dir), ['config.json']);
  assert.equal(readFileSync(file, 'utf8'), before);
  assert.match(r.out, /"version": 2/);
  assert.match(r.out, /gains: patterns of app/);
  assert.match(r.out, /dry run: nothing written/);
  assert.equal((await run(['migrate', '--dry-run', '--in-place', '--config', file])).code, 2);
  assert.equal((await run(['migrate', 'x', '--config', file])).code, 2);
});

test('migrate on a version 2 file: "already version 2", exit 0, nothing written', async () => {
  const { dir, file } = fixtureFile({ version: 2, machines: [] });
  const r = await run(['migrate', '--config', file]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /already version 2/);
  assert.deepEqual(readdirSync(dir), ['config.json']);
});
