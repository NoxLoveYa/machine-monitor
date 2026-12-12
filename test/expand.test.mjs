import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { expand, resolveMachine } from '../src/expand.mjs';
import { checkPreset, presetNames } from '../src/presets.mjs';
import { loadCollectors } from '../src/collectors.mjs';
import { validateConfig, ConfigError } from '../src/config.mjs';
import { detectOs } from '../src/hostos.mjs';
import { helpers } from '../src/quote.mjs';

const { registry } = await loadCollectors();
const example = JSON.parse(readFileSync(new URL('../examples/config.example.json', import.meta.url), 'utf8'));

const MATCH = '[\\\\/]app(?:-wt-(?<wt>[\\w-]+))?(?=[\\\\/\\s"]|$)';
const DEFAULT_PATTERN = { match: '(?<project>[^\\\\/\\s"=]+)[\\\\/]target[\\\\/]', label: '{project}' };
const APP = { match: MATCH, label: '{wt|main}', projectId: 'app', worktree: '{wt|main}' };
// the same project without a worktree pattern (what doc() declares)
const PLAIN = { ...APP, match: '[\\\\/]app(?=[\\\\/\\s"]|$)' };

const byId = (result, id) => result.machines.find((m) => m.id === id);
const entry = (machine, name) => machine.collectors.find((e) => e.name === name);
const names = (machine) => machine.collectors.map((e) => e.name);
const problems = (raw, os) => expand(raw, registry, os).errors.join('\n');

// A small version 2 document: one project, one local machine, a root only on defaults.
const project = (extra = {}) => ({ id: 'app', folder: 'app', presets: { 'rust-cargo': {} }, ...extra });
const doc = (extra = {}) => ({ version: 2, defaults: { roots: { linux: '/work' } }, projects: [project()], machines: [{ id: 'box', os: 'linux' }], ...extra });
const withMachine = (machine, extra = {}) => doc({ machines: [{ id: 'box', os: 'linux', ...machine }], ...extra });
const dirsOf = (result) => entry(byId(result, 'box'), 'processes').options.targetDirs;

test('the design example expands: separator per OS, "~" kept, one pattern and one target folder per project', () => {
  const r = expand(example, registry, 'windows');
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.warnings, []);
  const desktop = byId(r, 'desktop');
  assert.deepEqual(names(desktop), ['health', 'gpu', 'processes', 'top', 'progress-log@app', 'ghidra', 'openchamber-heavy']);
  assert.deepEqual(entry(desktop, 'processes'), {
    name: 'processes',
    id: 'processes',
    options: { projectPatterns: [APP, DEFAULT_PATTERN], targetDirs: ['D:\\work\\app*\\target\\dev'] },
  });
  assert.deepEqual(entry(desktop, 'progress-log@app'), {
    name: 'progress-log@app',
    id: 'progress-log',
    project: 'app',
    options: {
      path: 'D:\\work\\app*\\target\\dev\\checks.log',
      project: APP,
      jobMatch: 'checks\\.(ps1|sh)',
      step: '^=== ',
      stepDone: '^(PASS|FAIL):',
    },
  });
  assert.deepEqual(desktop.projects, ['app']);
  const mac = byId(r, 'mac');
  assert.deepEqual(entry(mac, 'processes').options.targetDirs, ['~/work/app*/target/dev']);
  assert.equal(entry(mac, 'progress-log@app').options.path, '~/work/app*/target/dev/checks.log');
  assert.deepEqual(mac.ssh, { host: 'mac', user: 'alice' });
  assert.deepEqual([mac.transport, entry(mac, 'ghidra').project], ['ssh', 'app']);
  const laptop = byId(r, 'laptop');
  assert.deepEqual(entry(laptop, 'processes').options.targetDirs, ['C:\\work\\app*\\target\\dev']);
  assert.equal(entry(laptop, 'progress-log@app'), undefined, '"step-log": false on the machine');
  assert.deepEqual(names(laptop), ['health', 'gpu', 'processes', 'top', 'busy']);
  assert.deepEqual(r.projects, [{ id: 'app', name: 'App', machines: ['desktop', 'mac', 'laptop'] }]);
  assert.equal(example.machines[0].collectors.length, 2, 'the input is not changed');
});

test('root: machine project root, machine root, project roots, then defaults.roots; the first set wins', () => {
  const at = (machine, project, defaults) => dirsOf(expand(withMachine(machine, { projects: [project], defaults }), registry, 'linux'))[0];
  const proj = { roots: { linux: '/p-roots' } };
  const all = { machine: { root: '/m-root', projects: { app: { root: '/m-project-root' } } }, project: project(proj), defaults: { roots: { linux: '/d-roots' } } };
  assert.equal(at(all.machine, all.project, all.defaults), '/m-project-root/app*/target');
  assert.equal(at({ root: '/m-root' }, all.project, all.defaults), '/m-root/app*/target');
  assert.equal(at({}, all.project, all.defaults), '/p-roots/app*/target');
  assert.equal(at({}, project(), all.defaults), '/d-roots/app*/target');
  assert.equal(at({ root: '/m-root/' }, project(), { roots: {} }), '/m-root/app*/target', 'a trailing separator is not doubled');
});

test('no root: the project still adds its pattern, the path presets are skipped, and a warning says so', () => {
  const raw = withMachine({}, { defaults: {}, projects: [project({ presets: { 'rust-cargo': {}, 'step-log': { log: 'checks.log' } } })] });
  const r = expand(raw, registry, 'linux');
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.warnings, ['box: no root for project app: patterns only']);
  const box = byId(r, 'box');
  assert.deepEqual(entry(box, 'processes').options, { projectPatterns: [PLAIN, DEFAULT_PATTERN] });
  assert.equal(entry(box, 'progress-log@app'), undefined);
  assert.deepEqual(box.projects, ['app']);
});

test('merge by name: options merge shallowly, the override keeps its slot, enabled:false removes default and preset entries', () => {
  const raw = withMachine({
    collectors: [
      { id: 'top', options: { count: 3 }, intervalMs: 9000 },
      { id: 'progress-log', name: 'progress-log@app', enabled: false },
      { id: 'health', enabled: false },
      { id: 'flag-file', name: 'busy', options: { path: '/tmp/busy' } },
    ],
  }, {
    defaults: { collectors: ['health', 'processes', { id: 'top', options: { count: 1, exclude: ['x'] } }], roots: { linux: '/work' } },
    projects: [project({ presets: { 'step-log': { log: 'checks.log' } } })],
  });
  const r = expand(raw, registry, 'linux');
  assert.deepEqual(r.errors, []);
  const box = byId(r, 'box');
  assert.deepEqual(names(box), ['processes', 'top', 'busy'], 'health and the preset entry are gone; top keeps its slot');
  assert.deepEqual(entry(box, 'top'), { name: 'top', id: 'top', options: { count: 3, exclude: ['x'] }, intervalMs: 9000 });
  // without the machine's disabling the preset entry is there, after the defaults
  const again = expand(withMachine({}, { projects: [project({ presets: { 'step-log': { log: 'checks.log' } } })] }), registry, 'linux');
  assert.deepEqual(names(byId(again, 'box')), ['health', 'processes', 'progress-log@app']);
});

test('merge by name: a clash of ids, a name twice in one list, and a name taken by a preset are errors', () => {
  assert.match(problems(withMachine({ collectors: [{ id: 'top', name: 'health' }] })), /entry "health": it is already the collector "health", not "top"/);
  assert.match(problems(withMachine({ collectors: ['top', 'top'] })), /the name "top" is used twice in this list/);
  assert.equal(problems(withMachine({ collectors: [{ id: 'top' }, { id: 'top', name: 'top-2' }] })), '', 'a second one needs a name');
  assert.match(problems(doc({ defaults: { collectors: ['health', 'health'], roots: { linux: '/w' } } })), /defaults\.collectors\[1\]: the name "health" is used twice/);
  const taken = withMachine({}, { defaults: { collectors: [{ id: 'health', name: 'progress-log@app' }], roots: { linux: '/w' } }, projects: [project({ presets: { 'step-log': { log: 'c.log' } } })] });
  assert.match(problems(taken), /makes the entry "progress-log@app", but that name is taken/);
  assert.match(problems(withMachine({ collectors: [{ id: 'top', name: 'Bad Name' }] })), /collectors\[0\]\.name/);
  assert.match(problems(withMachine({ collectors: [{ id: 'top', project: 'nope' }] })), /collectors\[0\]\.project: unknown project "nope" \(known: app\)/);
  assert.match(problems(withMachine({ collectors: [5] })), /collectors\[0\]: use/);
});

test('inherit: false starts from an empty list', () => {
  const r = expand(withMachine({ inherit: false, collectors: ['health'] }), registry, 'linux');
  assert.deepEqual(names(byId(r, 'box')), ['health']);
  assert.match(problems(withMachine({ inherit: 'no' })), /inherit: true or false/);
});

test('processes: own patterns, then the projects, then the built-in default only when there was no own list; target folders deduplicated', () => {
  const own = { match: 'mine', label: '{x}' };
  const withList = expand(withMachine({ collectors: [{ id: 'processes', options: { projectPatterns: [own], targetDirs: ['/work/app*/target', '/elsewhere/target'] } }] }), registry, 'linux');
  const options = entry(byId(withList, 'box'), 'processes').options;
  assert.deepEqual(options.projectPatterns, [own, PLAIN], 'an explicit list still replaces the default pattern');
  assert.deepEqual(options.targetDirs, ['/work/app*/target', '/elsewhere/target'], 'the project folder was already listed');
  const plain = expand(withMachine({ collectors: [{ id: 'processes', options: { ignoreChildren: ['x'] } }] }), registry, 'linux');
  const merged = entry(byId(plain, 'box'), 'processes').options;
  assert.deepEqual(merged.projectPatterns, [PLAIN, DEFAULT_PATTERN]);
  assert.deepEqual(merged.ignoreChildren, ['x']);
  assert.equal(entry(byId(expand(withMachine({}, { projects: [] }), registry, 'linux'), 'box'), 'processes').options, undefined, 'no project: processes is left as it is');
});

test('processes: two projects add two patterns in order; a machine without processes drops them with a warning', () => {
  const two = doc({ projects: [project(), project({ id: 'lib', folder: 'lib', presets: {} })] });
  const r = expand(two, registry, 'linux');
  assert.deepEqual(entry(byId(r, 'box'), 'processes').options.projectPatterns.map((p) => p.projectId), ['app', 'lib', undefined]);
  assert.deepEqual(entry(byId(r, 'box'), 'processes').options.targetDirs, ['/work/app*/target']);
  const none = expand(withMachine({ inherit: false, collectors: ['health'] }), registry, 'linux');
  assert.deepEqual(none.errors, []);
  assert.match(none.warnings[0], /^box: no "processes" collector: .* app were dropped$/);
  const off = expand(withMachine({ collectors: [{ id: 'processes', enabled: false }] }), registry, 'linux');
  assert.equal(off.warnings.length, 1, 'a disabled processes entry is no entry');
});

test('excluding a project: nothing of it reaches the machine', () => {
  const r = expand(withMachine({ projects: { app: false } }), registry, 'linux');
  assert.deepEqual(byId(r, 'box').projects, []);
  assert.equal(entry(byId(r, 'box'), 'processes').options, undefined);
  assert.deepEqual(r.projects[0].machines, []);
});

test('machine preset overrides: shallow merge per preset, false turns one off, the merged options are checked', () => {
  const base = project({ presets: { 'rust-cargo': { targetDir: 'target/dev' }, 'step-log': { log: 'a.log', step: '^# ' } } });
  const at = (presets) => expand(withMachine({ projects: { app: { presets } } }, { projects: [base] }), registry, 'linux');
  const merged = at({ 'step-log': { log: 'b.log' }, 'rust-cargo': false });
  const box = byId(merged, 'box');
  assert.deepEqual(entry(box, 'progress-log@app').options.path, '/work/app*/b.log');
  assert.equal(entry(box, 'progress-log@app').options.step, '^# ', 'the project value stays where the machine says nothing');
  assert.equal(entry(box, 'processes').options.targetDirs, undefined, 'rust-cargo is off here');
  assert.match(at({ 'step-log': { log: '../x' } }).errors.join('\n'), /machines\[0\] \(box\)\.projects\.app\.presets\.step-log\.log: no empty or "\.\." segment/);
  assert.match(at({ nope: {} }).errors.join('\n'), /presets\.nope: unknown preset \(known: rust-cargo, step-log\)/);
});

test('OS skip: a default or preset entry the OS cannot run goes to skipped; the same entry in the machine\'s own list stays for validation', () => {
  const only = new Map([...registry, ['winonly', { mod: { os: ['windows'] } }]]);
  const raw = withMachine({ collectors: [] }, { defaults: { collectors: ['health', 'winonly'], roots: { linux: '/w' } } });
  const r = expand(raw, only, 'linux');
  assert.deepEqual(r.errors, []);
  assert.deepEqual([names(byId(r, 'box')), byId(r, 'box').skipped], [['health'], ['winonly']]);
  const own = expand(withMachine({ collectors: ['winonly'] }, { defaults: { collectors: ['health'], roots: { linux: '/w' } } }), only, 'linux');
  assert.deepEqual(names(byId(own, 'box')), ['health', 'winonly'], 'not dropped: validate() reports it, as in version 1');
  assert.deepEqual(byId(own, 'box').skipped, []);
});

test('the derived pattern hits the checkout and its worktrees, and misses a longer folder name', () => {
  const r = expand(withMachine({}, { projects: [project({ worktree: '-wt-(?<wt>[\\w-]+)' })] }), registry, 'linux');
  const [pattern] = entry(byId(r, 'box'), 'processes').options.projectPatterns;
  assert.equal(pattern.match, MATCH);
  const re = new RegExp(pattern.match, 'i');
  assert.ok(re.test('D:\\work\\app\\target\\dev\\x.exe'));
  assert.ok(re.test('cargo test --manifest-path D:\\work\\app\\Cargo.toml'));
  assert.equal(re.exec('D:\\work\\app-wt-x\\src').groups.wt, 'x');
  assert.equal(re.exec('/home/alice/work/app/src').groups.wt, undefined);
  assert.ok(re.test('"D:\\work\\app"'));
  assert.equal(re.test('D:\\work\\application\\src'), false);
  assert.equal(re.test('D:\\work\\myapp\\src'), false);
  assert.equal(re.test('D:\\work\\app2\\src'), false);
  // a folder name with a dot is escaped
  const dotted = expand(withMachine({}, { projects: [project({ folder: 'my.app' })] }), registry, 'linux');
  const dre = new RegExp(entry(byId(dotted, 'box'), 'processes').options.projectPatterns[0].match, 'i');
  assert.ok(dre.test('/w/my.app/x'));
  assert.equal(dre.test('/w/myXapp/x'), false);
  // an own `match` replaces the derived one
  const own = expand(withMachine({}, { projects: [project({ match: 'only-this' })] }), registry, 'linux');
  assert.equal(entry(byId(own, 'box'), 'processes').options.projectPatterns[0].match, 'only-this');
});

test('refused: relative root, "..", wildcards, a repeated repeated group, unknown preset or project, bad ids', () => {
  assert.match(problems(doc({ defaults: { roots: { linux: 'work' } } })), /defaults\.roots\.linux: must be absolute/);
  assert.match(problems(doc({ defaults: { roots: { linux: '/w*' } } })), /defaults\.roots\.linux: no \* \? \[ \] in a root/);
  assert.match(problems(doc({ defaults: { roots: { linux: '/w?' } } })), /roots\.linux/);
  assert.match(problems(doc({ defaults: { roots: { amiga: '/w' } } })), /roots\.amiga: unknown OS/);
  assert.match(problems(withMachine({ root: 'rel' })), /machines\[0\] \(box\)\.root: must be absolute/);
  assert.match(problems(withMachine({ projects: { app: { root: 'rel' } } })), /machines\[0\] \(box\)\.projects\.app\.root/);
  assert.match(problems(doc({ projects: [project({ roots: { linux: '../x' } })] })), /projects\[0\]\.roots\.linux/);
  for (const ok of ['C:\\work', 'C:/work', '\\\\server\\share', '/work', '~', '~/work', '~\\work']) assert.equal(problems(doc({ defaults: { roots: { linux: ok } } })), '', ok);
  assert.match(problems(doc({ projects: [project({ presets: { 'step-log': { log: '../x.log' } } })] })), /projects\[0\]\.presets\.step-log\.log: no empty or "\.\." segment/);
  for (const bad of ['/abs.log', '\\abs.log', 'C:x.log', 'a//b', 'a/', 'a\\b.log', 'a/*.log', 'a/b?.log', 'a[1].log', 'x'.repeat(201), '']) {
    assert.ok(checkPreset('step-log', { log: bad }).length >= 1, JSON.stringify(bad));
  }
  assert.deepEqual(checkPreset('step-log', { log: 'target/dev/checks.log' }), []);
  assert.match(problems(doc({ projects: [project({ folder: 'ap*' })] })), /projects\[0\]\.folder/);
  for (const bad of ['a/b', '..', '.x', '', 'a b', 5]) assert.match(problems(doc({ projects: [project({ folder: bad })] })), /projects\[0\]\.folder/, String(bad));
  assert.match(problems(doc({ projects: [project({ worktree: '(a+)+' })] })), /projects\[0\]\.worktree: .*freeze the monitor/);
  assert.match(problems(doc({ projects: [project({ worktree: '(' })] })), /projects\[0\]\.worktree: .*invalid pattern/);
  assert.match(problems(doc({ projects: [project({ match: '(a+)+' })] })), /projects\[0\]\.match: .*freeze the monitor/);
  assert.match(problems(doc({ projects: [project({ presets: { nope: {} } })] })), /projects\[0\]\.presets\.nope: unknown preset \(known: rust-cargo, step-log\)/);
  assert.match(problems(withMachine({ projects: { zzz: false } })), /machines\[0\] \(box\)\.projects\.zzz: unknown project \(known: app\)/);
  assert.match(problems(withMachine({ projects: { app: true } })), /projects\.app: use false or/);
  assert.match(problems(doc({ projects: [project({ id: 'App' }), project({ id: 'x', folder: 'x' }), project({ id: 'x', folder: 'y' })] })), /projects\[0\]\.id[^]*projects\[2\]\.id: "x" is used twice/);
  assert.match(problems(doc({ projects: [project({ presets: { 'step-log': {} } })] })), /presets\.step-log\.log: is required/);
  assert.match(problems(doc({ projects: [project({ presets: { 'rust-cargo': { dir: 'x' } } })] })), /presets\.rust-cargo\.dir: unknown option/);
  assert.match(problems(doc({ projects: [project({ presets: { 'step-log': { log: 'a.log', jobMatch: '(a+)+' } } })] })), /step-log\.jobMatch: .*freeze the monitor/);
  assert.match(problems(doc({ projects: [project({ label: 'x'.repeat(81) })] })), /projects\[0\]\.label/);
  assert.match(problems(doc({ projects: 'app' })), /^projects: must be a list/);
  assert.deepEqual(presetNames(), ['rust-cargo', 'step-log']);
});

test('a broken project is not applied, so one mistake does not bring a second error per machine', () => {
  const r = expand(doc({ projects: [project({ folder: 'ap*' })] }), registry, 'linux');
  assert.equal(r.errors.length, 1);
  assert.deepEqual(byId(r, 'box').projects, []);
});

test('shorthand: "[user@]host" splits at the last "@"; transport and os are inferred; version 1 does not reject a leftover ssh on a local machine', () => {
  const at = (m, strict) => resolveMachine(m, 'linux', 'machines[0]', strict);
  assert.deepEqual(at({ id: 'a', ssh: 'alice@mac', os: 'macos' }).machine, { id: 'a', ssh: { host: 'mac', user: 'alice' }, os: 'macos', transport: 'ssh' });
  assert.deepEqual(at({ id: 'a', ssh: 'mac', os: 'macos' }).machine.ssh, { host: 'mac' });
  assert.deepEqual(at({ id: 'a', ssh: 'a b@c@mac', os: 'macos' }).machine.ssh, { host: 'mac', user: 'a b@c' });
  assert.deepEqual(at({ id: 'a' }).machine, { id: 'a', transport: 'local', os: 'linux' });
  assert.match(at({ id: 'a', ssh: '@mac' }).errors[0], /machines\[0\]\.ssh: use "\[user@\]host"/);
  assert.match(at({ id: 'a', ssh: 'alice@' }).errors[0], /machines\[0\]\.ssh/);
  assert.match(at({ id: 'a', transport: 'local', ssh: 'mac' }, true).errors[0], /transport: "local" contradicts/);
  assert.deepEqual(at({ id: 'a', transport: 'local', ssh: 'mac' }, false).errors, []);
  assert.equal(at({ id: 'a', ssh: 'mac' }).machine.os, undefined, 'an ssh machine must say its os');
});

test('prototype names are no preset, no OS and no root: an error or nothing, never a TypeError', () => {
  for (const name of ['toString', 'constructor', 'hasOwnProperty']) {
    assert.match(problems(doc({ projects: [project({ presets: { [name]: {} } })] })), new RegExp(`projects\\[0\\]\\.presets\\.${name}: unknown preset`), name);
    assert.match(problems(withMachine({ projects: { app: { presets: { [name]: {} } } } })), new RegExp(`presets\\.${name}: unknown preset`), name);
    assert.deepEqual(checkPreset(name, {}).map((p) => p.message.replace(/ \(known.*/, '')), ['unknown preset']);
  }
  // JSON.parse makes "__proto__" an own key, which Object.entries lists
  const proto = JSON.parse('{ "id": "app", "folder": "app", "presets": { "__proto__": {} } }');
  assert.match(problems(doc({ projects: [proto] })), /projects\[0\]\.presets\.__proto__: unknown preset/);
  const onMachine = JSON.parse('{ "id": "box", "os": "linux", "projects": { "app": { "presets": { "__proto__": {} } } } }');
  assert.match(problems(doc({ machines: [onMachine] })), /presets\.__proto__: unknown preset/);
  // an OS called "constructor" must not find Object.prototype.constructor as a root
  const odd = doc({ defaults: { roots: { linux: '/work' } }, machines: [{ id: 'box', os: 'constructor', ssh: 'alice@mac' }] });
  assert.doesNotThrow(() => expand(odd, registry, 'linux'));
  assert.deepEqual(byId(expand(odd, registry, 'linux'), 'box').projects, [], 'no project is applied to an unknown OS');
  const oddProject = doc({ projects: [project({ roots: {} })], machines: [{ id: 'box', os: 'constructor', ssh: 'alice@mac' }] });
  assert.doesNotThrow(() => expand(oddProject, registry, 'linux'));
  assert.throws(() => validateConfig(odd, registry, { hostOs: 'linux' }), (err) => err instanceof ConfigError && /machines\[0\]\.os: must be/.test(err.message));
});

test('validateConfig turns anything expand throws into a ConfigError', () => {
  const broken = { get() { throw new TypeError('boom'); } };
  assert.throws(() => validateConfig(doc(), broken, { hostOs: 'linux' }), (err) => err instanceof ConfigError && /cannot be expanded: boom/.test(err.message));
});

test('an own entry that overrides a preset entry which was not made is dropped with a warning', () => {
  const stepLog = project({ presets: { 'step-log': { log: 'checks.log' } } });
  const override = { id: 'progress-log', name: 'progress-log@app', intervalMs: 9000 };
  const run = (machine, extra) => expand(withMachine({ collectors: [override], ...machine }, { projects: [stepLog], ...extra }), registry, 'linux');
  const cases = [
    [{}, { defaults: {} }, 'no root for project app'],
    [{ projects: { app: { presets: { 'step-log': false } } } }, {}, 'preset step-log is off for project app on this machine'],
    [{ projects: { app: false } }, {}, 'project app is excluded on this machine'],
  ];
  for (const [machine, extra, why] of cases) {
    const r = run(machine, extra);
    assert.deepEqual(r.errors, [], why);
    assert.equal(entry(byId(r, 'box'), 'progress-log@app'), undefined, why);
    assert.ok(r.warnings.includes(`box: entry "progress-log@app" overrides nothing: ${why}`), `${why}: ${r.warnings}`);
  }
  // with a root the same override merges into the preset entry and warns about nothing
  const ok = run({}, {});
  assert.deepEqual([ok.errors, ok.warnings.filter((w) => /overrides nothing/.test(w)), entry(byId(ok, 'box'), 'progress-log@app').intervalMs], [[], [], 9000]);
});

test('an own entry bound to a project the machine excludes warns', () => {
  const r = expand(withMachine({ projects: { app: false }, collectors: [{ id: 'top', project: 'app' }] }), registry, 'linux');
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.warnings, ['box: entry "top" is bound to project app, which is excluded on this machine']);
  assert.equal(entry(byId(r, 'box'), 'top').project, 'app', 'the entry itself is kept');
  assert.deepEqual(expand(withMachine({ collectors: [{ id: 'top', project: 'app' }] }), registry, 'linux').warnings, []);
});

test('two projects on one folder need an own match; the error names the other project', () => {
  const clash = doc({ projects: [project(), project({ id: 'other', presets: {} })] });
  assert.match(problems(clash), /projects\[1\]\.folder: "app" is also the folder of project "app" \(give one of them a "match"\)/);
  assert.match(problems(doc({ projects: [project(), project({ id: 'other', folder: 'APP', presets: {} })] })), /projects\[1\]\.folder: "APP" is also the folder of project "app"/, 'folders compare without case');
  assert.equal(problems(doc({ projects: [project(), project({ id: 'other', match: 'x-other', presets: {} })] })), '', 'an own match tells them apart');
});

test('expand defaults its host OS to the local one, like validateConfig', () => {
  const raw = doc({ machines: [{ id: 'here' }] });
  assert.equal(byId(expand(raw, registry), 'here').os, detectOs());
  assert.equal(validateConfig(raw, registry).machines[0].os, detectOs());
});

test('a preset with an unknown key still reports its own problems', () => {
  const found = checkPreset('step-log', { nope: 1 });
  assert.deepEqual(found.map((p) => p.key), ['nope', 'log']);
  assert.match(found[1].message, /required/);
});

test('hostile root and log reach the scripts only quoted, on linux and windows', () => {
  const root = "/w/a'b $(id) `x`";
  const log = "t/x';id;'.log";
  for (const os of ['linux', 'windows']) {
    const raw = { version: 2, defaults: { roots: { [os]: root } }, projects: [{ id: 'app', folder: 'app', presets: { 'rust-cargo': {}, 'step-log': { log } } }], machines: [{ id: 'a', os, ssh: 'alice@mac' }] };
    const r = expand(raw, registry, 'linux');
    assert.deepEqual(r.errors, [], os);
    const scripts = byIdScripts(r, os);
    assert.equal(scripts.length, 2, os);
    const [q, rootQ, logQ] = os === 'linux' ? ["'\\''", "a'\\''b $(id) `x`", "x'\\'';id;'\\''"] : ["''", "a''b $(id) `x`", "x'';id;''"];
    for (const s of scripts) {
      assert.ok(s.includes(rootQ), `${os}: root quoted (${q})`);
      assert.ok(!s.includes("a'b"), `${os}: root never raw`);
    }
    assert.ok(scripts[1].includes(logQ), `${os}: log quoted`);
    assert.ok(!scripts[1].includes("x';id;'"), `${os}: log never raw`);
  }
});

const byIdScripts = (result, os) => ['processes', 'progress-log'].map((id) => {
  const e = byId(result, 'a').collectors.find((c) => c.id === id);
  return registry.get(id).mod.script(os, e.options, helpers);
});
