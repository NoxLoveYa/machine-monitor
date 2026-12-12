import test from 'node:test';
import assert from 'node:assert/strict';
import * as ghidra from '../collectors/ghidra.mjs';
import { parseProcs, addCpu, PROCS_ID } from '../src/procs.mjs';
import { helpers } from '../src/quote.mjs';

test('progress.log lines: running and done', () => {
  assert.deepEqual(ghidra.parseProgress('2026-01-02 03:04:05Z running 0.1 min, java 0.5 GB RAM, 9 s CPU, project 0.01 GB; log: 2026-01-02 03:04:04 INFO  (TLSDirectory) TLS callbacks'), {
    state: 'running',
    text: '0.1 min, java 0.5 GB RAM, 9 s CPU, project 0.01 GB',
  });
  assert.deepEqual(ghidra.parseProgress('2026-01-02 03:04:20Z done in 0.3 min: 1582 functions, 79501 instructions'), { state: 'done', text: 'in 0.3 min: 1582 functions, 79501 instructions' });
  assert.equal(ghidra.parseProgress('2026-01-02 03:04:00Z analyze C:\\work\\demo.exe as demo'), null);
  assert.equal(ghidra.parseProgress(''), null);
});

test('the latest INFO/WARN/ERROR log line names the analyzer; DEBUG lines are skipped', () => {
  const lines = [
    '2026-01-02 03:04:01 INFO  (HeadlessAnalyzer) REPORT: Import succeeded',
    '2026-01-02 03:04:02 WARN  (NoReturnFunctionAnalyzer) Ignoring leading underscores',
    '2026-01-02 03:04:03 DEBUG (PackedDatabase) Unpacking database',
    'free text without a timestamp',
  ];
  assert.deepEqual(ghidra.lastInfo(lines), { analyzer: 'NoReturnFunctionAnalyzer', message: 'Ignoring leading underscores' });
  assert.equal(ghidra.lastInfo(['nothing']), null);
});

// The script prefixes every log line with ">": only lines without it are markers.
const SECTION = `##project\tdemo-app\t30
>2026-01-02 03:04:01 INFO  (DWARFAnalyzer) Unable to find DWARF information, skipping DWARF analysis
>2026-01-02 03:04:03 DEBUG (PackedDatabase) Unpacking
##progress
>2026-01-02 03:04:05Z running 0.1 min, java 0.5 GB RAM
##project\told-tool\t600
>2026-01-02 02:00:01 INFO  (HeadlessAnalyzer) REPORT: Import succeeded
##progress
>2026-01-02 02:00:20Z done in 0.3 min: 12 functions, 340 instructions
##project\tstale-tool\t99999
>2026-01-01 01:00:01 INFO  (HeadlessAnalyzer) REPORT: Import succeeded
##project\tno-progress\t90
>2026-01-02 03:00:00 INFO  (HeadlessAnalyzer) REPORT: Import succeeded
##project\tcrashed\t60
>2026-01-02 03:00:00 INFO  (SomeAnalyzer) working`;

test('log lines that look like markers are data, not new projects or a progress line', () => {
  const text = ['##project\tgood\t10', '>##project\tfake\t5', '>##progress', '>2026-01-02 03:04:01 INFO  (HeadlessAnalyzer) REPORT: Import succeeded', '>', '##progress', '>2026-01-02 03:04:05Z done in 0.1 min: 1 functions, 2 instructions'].join('\n');
  const p = ghidra.parseProjects(text);
  assert.deepEqual(p.map((x) => x.name), ['good']);
  assert.deepEqual(p[0].lines.slice(0, 2), ['##project\tfake\t5', '##progress'], 'kept as log lines, without the prefix');
  assert.equal(p[0].lines.length, 3, 'the empty log line is dropped');
  assert.equal(p[0].progress, '2026-01-02 03:04:05Z done in 0.1 min: 1 functions, 2 instructions');
  // Unprefixed text that is not a marker (noise before the first project, an error message) is ignored.
  assert.deepEqual(ghidra.parseProjects('tail: cannot open\n2026-01-02 INFO x\n'), []);
});

test('project sections split with their progress line', () => {
  const p = ghidra.parseProjects(SECTION.replace(/\n/g, '\r\n'));
  assert.deepEqual(p.map((x) => [x.name, x.ageSec, x.lines.length, x.progress.slice(0, 22)]), [
    ['demo-app', 30, 2, '2026-01-02 03:04:05Z r'],
    ['old-tool', 600, 1, '2026-01-02 02:00:20Z d'],
    ['stale-tool', 99999, 1, ''],
    ['no-progress', 90, 1, ''],
    ['crashed', 60, 1, ''],
  ]);
});

const JAVA = [
  [10, 1, 'java', '100.00', 7_000_000_000, 400, '/opt/jdk/bin/java', '/opt/jdk/bin/java -Xmx14G ghidra.app.util.headless.AnalyzeHeadless /data/projects demo-app -import /data/in/demo.exe -overwrite'],
  [11, 1, 'bash', '0.10', 2000, 400, '/bin/bash', 'bash /opt/ghidra/support/analyzeHeadless /data/projects demo-app -import /data/in/demo.exe'],
  [12, 1, 'java', '5.00', 100000000, 400, '/opt/jdk/bin/java', '/opt/jdk/bin/java -jar /opt/other/tool.jar'],
].map((f) => f.join('\t')).join('\n');

test('a running analysis comes from the java process, the last log line and the import file; finished ones are listed while recent', () => {
  const shared = { [PROCS_ID]: addCpu(parseProcs(JAVA, 'windows'), {}, 1_000_000) };
  const { jobs } = ghidra.parse(SECTION, {}, { os: 'linux', shared });
  const run = jobs.find((j) => j.state === 'running');
  assert.equal(jobs.filter((j) => j.state === 'running').length, 1, 'only the analyser java counts');
  assert.equal(run.label, 'Ghidra · demo-app');
  assert.equal(run.project, 'demo.exe');
  assert.equal(run.detail, 'DWARFAnalyzer · Unable to find DWARF information, skipping DWARF analysis');
  assert.equal(run.elapsedSec, 400);
  assert.equal(run.quietSec, 30);
  assert.equal(Math.round(run.cpu), 25);
  const done = jobs.filter((j) => j.state === 'done');
  assert.deepEqual(done.map((j) => j.label), ['Ghidra · old-tool', 'Ghidra · no-progress']);
  assert.equal(done[0].detail, 'in 0.3 min: 12 functions, 340 instructions');
  assert.equal(done[0].finishedAgoSec, 600);
});

test('recentMinutes: 0 hides finished analyses; a log with no finish line and no process is not listed', () => {
  const shared = { [PROCS_ID]: [] };
  assert.equal(ghidra.parse(SECTION, { recentMinutes: 0 }, { shared }).jobs.length, 0);
  const names = ghidra.parse(SECTION, {}, { shared }).jobs.map((j) => j.label);
  assert.equal(names.includes('Ghidra · crashed'), false);
  assert.equal(names.includes('Ghidra · stale-tool'), false);
});

test('scripts read only, quote the folder, and fit each OS', () => {
  const ps = ghidra.script('windows', { projectsDir: "C:\\work\\it's" }, helpers);
  assert.match(ps, /\$d = 'C:\\work\\it''s'/);
  assert.match(ghidra.script('macos', { projectsDir: '~/ghidra/projects' }, helpers), /d="\$HOME"'\/ghidra\/projects'/);
  assert.match(ghidra.script('macos', { projectsDir: '/p' }, helpers), /stat -f %m/);
  assert.match(ghidra.script('linux', { projectsDir: '/p' }, helpers), /stat -c %Y/);
  // Every log line is prefixed; a log that vanishes between ls and stat is skipped instead of breaking the arithmetic.
  assert.match(ps, /Get-Content -LiteralPath \$_\.FullName -Tail 30 \| ForEach-Object \{ ">\$_" \}/);
  const sh = ghidra.script('linux', { projectsDir: '/p' }, helpers);
  assert.match(sh, /tail -n 30 "\$f" 2>\/dev\/null \| sed 's\/\^\/>\/'/);
  assert.match(sh, /mt=\$\(stat -c %Y "\$f" 2>\/dev\/null\)\n\[ -n "\$mt" \] \|\| continue\nprintf '##project/);
  for (const os of ghidra.os) assert.doesNotMatch(ghidra.script(os, { projectsDir: '/p' }, helpers), /\b(rm|Remove-Item|Set-Content|Out-File|mv|kill|Stop-Process)\b/);
  assert.equal(ghidra.validate({}).length, 1);
});
