import test from 'node:test';
import assert from 'node:assert/strict';
import { splitArgs, parseRustc, parseCargo, profileOfOutDir, classify, cargoFacts, unitsSince, parseBuckets } from '../src/cargo.mjs';
import * as processes from '../collectors/processes.mjs';
import { PROCS_ID } from '../src/procs.mjs';
import { helpers } from '../src/quote.mjs';

// Invented command lines in the shapes cargo and rustc really use (Windows and POSIX paths).
const WIN_LIB = 'C:\\tools\\rust\\stable\\bin\\rustc.exe --crate-name parser_core --edition=2021 crates\\parser-core\\src\\lib.rs --error-format=json --crate-type lib --emit=dep-info,metadata,link -C opt-level=0 -C debuginfo=2 --out-dir C:\\work\\demo\\target\\dev\\debug\\deps -C incremental=C:\\work\\demo\\target\\dev\\debug\\incremental -L dependency=C:\\work\\demo\\target\\dev\\debug\\deps';
const WIN_TEST = '"C:\\tools\\rust\\stable\\bin\\rustc.exe" --crate-name api_tests --edition 2021 tests\\api.rs --crate-type bin --emit=dep-info,link -C opt-level=3 --test --out-dir "C:\\work\\demo\\target\\dev\\release\\deps"';
const POSIX_DERIVE = '/home/alice/.rustup/toolchains/stable/bin/rustc --crate-name serde_derive --edition=2018 src/lib.rs --crate-type proc-macro -Copt-level=1 -C debuginfo=0 --out-dir /work/demo/target/dev/x86_64-unknown-linux-gnu/debug/deps --target x86_64-unknown-linux-gnu';
const BUILD_SCRIPT = '/home/alice/.rustup/toolchains/stable/bin/rustc --crate-name build_script_build --edition=2021 build.rs --crate-type bin --emit=dep-info,link -C opt-level=0 --out-dir /work/demo/target/dev/debug/build/ring-0123456789abcdef';

test('splitArgs: quotes keep a path with spaces in one piece', () => {
  assert.deepEqual(splitArgs('a "b c" \'d e\' f'), ['a', 'b c', 'd e', 'f']);
  assert.deepEqual(splitArgs(''), []);
});

test('rustc args: crate, type, edition, optimization, test flag, profile and target dir', () => {
  assert.deepEqual(parseRustc(WIN_LIB), { tool: 'rustc', crate: 'parser_core', types: ['lib'], edition: '2021', optLevel: '0', debuginfo: '2', test: false, target: undefined, buildScript: false, profile: 'debug', profileDir: 'C:/work/demo/target/dev/debug', targetDir: 'C:/work/demo/target/dev' });
  const t = parseRustc(WIN_TEST);
  assert.deepEqual([t.crate, t.edition, t.optLevel, t.test, t.profile, t.targetDir], ['api_tests', '2021', '3', true, 'release', 'C:/work/demo/target/dev']);
  const d = parseRustc(POSIX_DERIVE);
  assert.deepEqual([d.crate, d.types, d.edition, d.optLevel, d.debuginfo, d.target], ['serde_derive', ['proc-macro'], '2018', '1', '0', 'x86_64-unknown-linux-gnu']);
  assert.equal(d.targetDir, '/work/demo/target/dev', 'a target triple folder is not part of the target dir');
  assert.equal(d.profileDir, '/work/demo/target/dev/x86_64-unknown-linux-gnu/debug');
  assert.equal(parseRustc(BUILD_SCRIPT).buildScript, true);
  assert.equal(parseRustc('rustc').crate, undefined);
  // a long command line is cut in the middle by the process snapshot: --out-dir is gone, the paths at the end still name the profile
  const cut = 'rustc.exe --crate-name parser_core --edition=2021 src\\lib.rs --crate-type lib -C opt-level=0 ... -L dependency=C:\\work\\demo\\target\\dev\\release-check\\deps --extern serde=C:\\work\\demo\\target\\dev\\release-check\\deps\\libserde-0123456789abcdef.rlib';
  const c = parseRustc(cut);
  assert.deepEqual([c.crate, c.profile, c.targetDir], ['parser_core', 'release-check', 'C:/work/demo/target/dev']);
  const unit = parseRustc('rustc --crate-name a --edition=2021 a.rs -L dependency=/w/t/dev/debug/build/pkg/0123456789abcdef/deps');
  assert.deepEqual([unit.profile, unit.targetDir], ['debug', '/w/t/dev']);
  assert.equal(parseRustc('rustc --crate-name a --extern x=libx.rlib').profile, undefined, 'a relative path says nothing');
  assert.equal(parseRustc('rustc --crate-name a ... rget/dev/debug/deps/libx-0123456789abcdef.rlib').profile, undefined, 'the end of a cut command line can start in the middle of a path');
  assert.equal(profileOfOutDir('/x/target/debug/build/foo'), null, 'only a deps folder or a unit folder names a profile');
  // the newer cargo layout: one folder per unit under <profile>/build/<package>/<hash>/out
  assert.deepEqual(profileOfOutDir('C:\\work\\demo\\target\\dev\\release-check\\build\\parser-core\\0d21e9937093414c\\out'), { profile: 'release-check', profileDir: 'C:/work/demo/target/dev/release-check', targetDir: 'C:/work/demo/target/dev' });
  assert.equal(profileOfOutDir('/x/target/debug/build/pkg/nothex/out'), null);
  // cargo hands rustc verbatim paths on Windows, and a nested target folder is part of the target dir
  assert.deepEqual(profileOfOutDir('\\\\?\\C:\\work\\demo\\target\\dev\\nested\\debug\\build\\windows-sys\\2f844ee08ff3348d\\out'), { profile: 'debug', profileDir: 'C:/work/demo/target/dev/nested/debug', targetDir: 'C:/work/demo/target/dev/nested' });
});

test('a job that only runs cargo (a script, a test driver) still shows the oldest cargo command below it', () => {
  const root = proc('driver.exe', 'driver.exe --audit -- cargo test -p a', { elapsedSec: 100 });
  const shim = proc('cargo.exe', 'C:\\tools\\cargo\\bin\\cargo.exe test -p parser-core --release', { elapsedSec: 90 });
  const real = proc('cargo.exe', 'C:\\tools\\rust\\stable\\bin\\cargo.exe test -p parser-core --release', { elapsedSec: 89 });
  const f = cargoFacts(root, [real, shim, proc('rustc.exe', WIN_TEST)]);
  assert.equal(f.stats.find((s) => s.label === 'Cargo command').value, 'test -p parser-core --release');
  assert.equal(f.profile, 'release');
});

test('cargo args: subcommand, packages, flags, profile and target dir', () => {
  const c = parseCargo('"C:\\tools\\cargo\\bin\\cargo.exe" +nightly test -p parser-core --package api --release --target-dir target\\dev --features "a,b" -- --nocapture --test-threads=1');
  assert.equal(c.sub, 'test');
  assert.deepEqual(c.packages, ['parser-core', 'api']);
  assert.equal(c.release, true);
  assert.equal(c.profile, 'release');
  assert.equal(c.targetDir, 'target\\dev');
  assert.deepEqual(c.flags, ['--release', '--target-dir target\\dev', '--features a,b']);
  assert.equal(c.extra, '--nocapture --test-threads=1');
  const b = parseCargo('cargo build --workspace --profile release-check --manifest-path crates/x/Cargo.toml');
  assert.deepEqual([b.sub, b.workspace, b.profile, b.manifest], ['build', true, 'release-check', 'crates/x/Cargo.toml']);
  assert.equal(parseCargo('cargo').sub, undefined);
});

let pid = 100;
const proc = (name, cmd, extra = {}) => ({ pid: ++pid, ppid: 1, name, base: name.toLowerCase().replace(/\.exe$/, ''), exe: extra.exe ?? '', cmd, cpuSec: 10, cpuPct: 50, rssBytes: 200_000_000, elapsedSec: 10, ...extra });

test('classify: rustc, linker, build script and test binary processes below a job', () => {
  const members = [
    proc('rustc.exe', WIN_LIB, { elapsedSec: 40 }),
    proc('rustc.exe', WIN_TEST, { elapsedSec: 90 }),
    proc('link.exe', 'link.exe /OUT:x.exe'),
    proc('build_script_build-0123456789abcdef.exe', 'C:\\work\\demo\\target\\dev\\debug\\build\\ring-aa\\build-script-build.exe', { exe: 'C:\\work\\demo\\target\\dev\\debug\\build\\ring-aa\\build-script-build.exe' }),
    proc('parser_core-0123456789abcdef.exe', '', { exe: 'C:\\work\\demo\\target\\dev\\debug\\deps\\parser_core-0123456789abcdef.exe' }),
    proc('conhost.exe', ''),
  ];
  const c = classify(members);
  assert.deepEqual(c.rustc.map((r) => r.crate), ['api_tests', 'parser_core'], 'longest running first');
  assert.equal(c.linkers.length, 1);
  assert.equal(c.buildScripts.length, 1);
  assert.deepEqual(c.tests.map((t) => t.name), ['parser_core']);
});

test('cargoFacts: stats and sections for a cargo job, nothing for other jobs', () => {
  const root = proc('cargo.exe', 'C:\\tools\\cargo\\bin\\cargo.exe test -p parser-core --target-dir target\\dev', { elapsedSec: 120 });
  const kids = [proc('rustc.exe', WIN_LIB, { elapsedSec: 40 }), proc('rustc.exe', WIN_TEST, { elapsedSec: 15 })];
  const f = cargoFacts(root, kids);
  const stat = (label) => f.stats.find((s) => s.label === label);
  assert.equal(stat('Cargo command').value, 'test -p parser-core --target-dir target\\dev');
  assert.equal(stat('Profile').value, 'debug · opt-level 0 · debuginfo 2');
  assert.equal(stat('Target dir').value, 'C:/work/demo/target/dev');
  assert.equal(stat('rustc running').value, 2);
  assert.equal(stat('Linker').value, 'not running');
  assert.equal(stat('Test binaries running').value, 0);
  assert.equal(f.sections[0].title, 'Compiling now (2 rustc in parallel, longest first)');
  assert.deepEqual(f.sections[0].items.map((i) => [i.label, i.value]), [['parser_core · lib · ed. 2021 · opt 0', 40], ['api_tests · test · ed. 2021 · opt 3', 15]]);
  assert.equal(f.profileDir, 'C:/work/demo/target/dev/debug');
  assert.equal(cargoFacts(proc('node.exe', 'node x.js'), [proc('conhost.exe', '')]), null);
  // a job that is not cargo but runs rustc is still a compile job
  assert.ok(cargoFacts(proc('xtask.exe', 'xtask build'), [proc('rustc.exe', POSIX_DERIVE)]));
});

test('unit age buckets: units rebuilt since the job started', () => {
  const b = parseBuckets('0:3 1:2 5:2 40:7 6407:33');
  assert.equal(b.get(40), 7);
  assert.equal(unitsSince(b, 60), 7, '60 s elapsed: the buckets up to 6 (ages up to 69 s)');
  assert.equal(unitsSince(b, 0), 3, 'a unit written in the last seconds counts');
  assert.equal(unitsSince(b, 10_000), 14);
  assert.equal(parseBuckets('').size, 0);
});

test('processes script: only with targetDirs, only while cargo or rustc runs, read only, quoted', () => {
  assert.equal(processes.script('windows', {}, helpers), '');
  const ps = processes.script('windows', { targetDirs: ["C:\\work\\it's*\\target\\dev"] }, helpers);
  assert.match(ps, /^\s*\$oldest = @\(Get-Process -Name cargo,rustc[^\n]*\nif \(\$oldest\.Count -eq 0\) \{ return \}/);
  assert.match(ps, /Get-Item -Path 'C:\\work\\it''s\*\\target\\dev' -ErrorAction SilentlyContinue/);
  const sh = processes.script('macos', { targetDirs: ['~/work/app*/target/dev'] }, helpers);
  assert.match(sh, /ps -A -o etime=,comm=/);
  assert.match(sh, /\[ "\$oldest" -ge 0 \] 2>\/dev\/null \|\| exit 0/);
  assert.match(sh, /-mmin -\$mm/, 'only units written since the oldest cargo started');
  assert.match(sh, /for td in "\$HOME"'\/work\/app'\*'\/target\/dev'; do/);
  assert.match(sh, /stat -f %m/);
  assert.match(processes.script('linux', { targetDirs: ['/w/*/target'] }, helpers), /stat -c %Y/);
  for (const os of processes.os) assert.doesNotMatch(processes.script(os, { targetDirs: ['/p/*/t'] }, helpers), /\b(rm|Remove-Item|Set-Content|Out-File|mv|kill|Stop-Process)\b/);
  assert.throws(() => processes.script('linux', { targetDirs: ['/p/[ab]/t'] }, helpers), /only \*/);
  assert.equal(processes.validate({ targetDirs: ['/a/*/t'] }).length, 0);
  assert.equal(processes.validate({ targetDirs: ['/a/?'] }).length, 1);
  assert.equal(processes.validate({ targetDirs: 'x' }).length, 1);
});

test('parseUnits reads the buckets per profile folder (both output shapes)', () => {
  const text = '##units\tC:\\work\\demo\\target\\dev\tdebug\r\n3:5 4:1\r\n##units\t/work/demo/target/dev\trelease\n10:2 \n';
  const u = processes.parseUnits(text);
  assert.deepEqual(u.map((x) => [x.dir, [...x.buckets]]), [['C:/work/demo/target/dev/debug', [[3, 5], [4, 1]]], ['/work/demo/target/dev/release', [[10, 2]]]]);
});

// The whole path: a cargo job in the process snapshot + the units text -> a row with stats, sections, an estimate after one run.
const CARGO_TEST = (elapsedSec) => {
  const root = proc('cargo.exe', 'cargo.exe test -p parser-core --target-dir C:\\work\\demo\\target\\dev', { pid: 500, ppid: 1, elapsedSec, cpuPct: 100, rssBytes: 50_000_000 });
  const rustc = proc('rustc.exe', WIN_LIB, { pid: 501, ppid: 500, elapsedSec: elapsedSec - 5, cpuPct: 300, rssBytes: 900_000_000 });
  return [root, rustc];
};
const UNITS = (n) => `##units\tC:\\work\\demo\\target\\dev\tdebug\n1:${n} 800:50\n`;
const run = (procs, text, memory) => processes.parse(text, { projectPatterns: [{ match: 'work[\\\\/](?<project>[^\\\\/]+)', label: '{project}' }] }, { shared: { [PROCS_ID]: procs }, memory, now: 1_800_000_000_000 }).jobs;

test('a cargo job: facts, units so far, and an estimate once the same command has run before', () => {
  const memory = {};
  const [first] = run(CARGO_TEST(60), UNITS(12), memory);
  assert.equal(first.id, 'proc-500');
  assert.equal(first.kind, 'test');
  assert.equal(first.summary, 'test · -p parser-core · debug');
  assert.deepEqual(first.progress, { label: '12 units rebuilt so far (no earlier run of this command to compare with)' }, 'no bar yet');
  assert.equal(first.stats.find((s) => s.label === 'Units rebuilt so far').value, 12);
  assert.equal(first.stats.find((s) => s.label === 'Peak memory').value, 950_000_000);
  assert.equal(first.stats.find((s) => s.label === 'Started').value, 1_800_000_000_000 - 60_000);
  assert.equal(first.sections[0].items[0].value, 55);
  // the job ends, the monitor remembers what it rebuilt
  run([], '', memory);
  assert.equal(memory.units.previous.size, 1);
  // the same command again: a bar, labelled as an estimate, with the units of the first run as its total
  const [second] = run(CARGO_TEST(60), UNITS(6), memory);
  assert.deepEqual([second.progress.done, second.progress.total, second.progress.unit, second.progress.estimate], [6, 12, 'units', true]);
  assert.equal(second.progress.etaSeconds, 60, '10 s per unit over 6 units, 6 left');
  assert.match(second.progress.label, /^6 of ~12 units · estimate/);
  // a different command has no earlier run to compare with
  const other = CARGO_TEST(60);
  other[0].cmd = 'cargo.exe build --target-dir C:\\work\\demo\\target\\dev';
  assert.equal(run(other, UNITS(6), memory)[0].progress.total, undefined);
});

test('no target dir match: no units and no bar', () => {
  const [j] = run(CARGO_TEST(60), '##units\tC:\\other\\target\tdebug\n1:3\n', {});
  assert.equal(j.progress, undefined);
  assert.equal(j.stats.some((s) => s.label === 'Units rebuilt so far'), false);
  assert.equal(j.stats.find((s) => s.label === 'rustc running').value, 1);
});
