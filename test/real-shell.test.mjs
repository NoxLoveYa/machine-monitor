// The generated scripts, run for real against temp files: the POSIX ones under sh (Git's bash on Windows; skipped when there is
// none), the PowerShell one of `processes` under Windows PowerShell. The parsers are tested elsewhere with canned output; these
// tests catch what a canned output cannot: the quoting, the options of grep and tail, the time windows.

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { helpers } from '../src/quote.mjs';
import { combine, minify, splitSections } from '../src/script.mjs';
import * as progressLog from '../collectors/progress-log.mjs';
import * as ghidra from '../collectors/ghidra.mjs';
import * as gpu from '../collectors/gpu.mjs';
import * as processes from '../collectors/processes.mjs';
import * as journal from '../collectors/job-journal.mjs';
import { procsScript, parseProcs, parseProcsNow } from '../src/procs.mjs';

const WIN = process.platform === 'win32';
const SH_OS = process.platform === 'darwin' ? 'macos' : 'linux'; // the OS the POSIX scripts are generated for
const SH = WIN ? 'C:\\Program Files\\Git\\bin\\bash.exe' : '/bin/sh';
const skipSh = existsSync(SH) ? false : `no POSIX shell at ${SH}`;
const skipPs = WIN ? false : 'Windows PowerShell only';
const PS = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');

// A path as the POSIX shell names it (Git's bash: C:\a\b -> /c/a/b).
const posix = (p) => (WIN ? p.replace(/^([A-Za-z]):/, (_, d) => `/${d.toLowerCase()}`).replace(/\\/g, '/') : p);
const sh = (script) => execFileSync(SH, ['-c', minify(script)], { encoding: 'utf8', timeout: 60_000, windowsHide: true });
const tmp = () => mkdtempSync(path.join(tmpdir(), 'mm-real-'));
const ago = (file, sec) => utimesSync(file, new Date(Date.now() - sec * 1000), new Date(Date.now() - sec * 1000));

test('progress-log (sh): a step pattern that starts with "-" is a pattern, not a grep option', { skip: skipSh }, () => {
  const root = tmp();
  try {
    const log = path.join(root, 'app1', 'target', 'dev', 'checks.log');
    mkdirSync(path.dirname(log), { recursive: true });
    writeFileSync(log, '--- step one\n--- step two\nother\n--- step three\n');
    const options = { path: `${posix(root)}/app*/target/dev/checks.log`, step: '^--- ' };
    const out = sh(progressLog.script(SH_OS, options, helpers));
    const [f] = progressLog.parseFiles(out);
    assert.equal(f.count, 3);
    assert.deepEqual(f.steps, ['--- step one', '--- step two', '--- step three']);
    const [a] = progressLog.parse(out, options, { memory: {} }).annotations;
    assert.deepEqual([a.project, a.progress.label], ['app1', 'step 3: step three']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('progress-log (sh): a log older than activeMinutes is only counted; a relative glob that starts with "-" works', { skip: skipSh }, () => {
  const root = tmp();
  try {
    const old = path.join(root, 'old', 'checks.log');
    const fresh = path.join(root, 'fresh', 'checks.log');
    for (const f of [old, fresh]) mkdirSync(path.dirname(f), { recursive: true });
    writeFileSync(old, '=== a\n=== b\n');
    writeFileSync(fresh, '=== a\n');
    ago(old, 7200);
    const options = { path: `${posix(root)}/*/checks.log` };
    const [freshFile, oldFile] = progressLog.parseFiles(sh(progressLog.script(SH_OS, options, helpers)));
    assert.deepEqual([freshFile.count, freshFile.steps.length, freshFile.tail.length], [1, 1, 1]);
    assert.deepEqual([oldFile.count, oldFile.steps.length, oldFile.tail.length], [2, 0, 0], 'counted for the estimate, not read');
    // the glob starts with "-": a relative path is "./-x/..." for ls, not an option
    mkdirSync(path.join(root, '-x'));
    writeFileSync(path.join(root, '-x', 'a.log'), '=== a\n');
    const dash = progressLog.script(SH_OS, { path: '-x/*.log' }, helpers);
    const cwd = execFileSync(SH, ['-c', minify(dash)], { cwd: root, encoding: 'utf8', timeout: 60_000, windowsHide: true });
    assert.equal(progressLog.parseFiles(cwd).length, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// What a real ghidra.log of a project that is analysed again and again holds: yesterday's run died, today's succeeded.
const OLD_RUN = [
  '2026-01-01 09:00:00 INFO  (HeadlessAnalyzer) HEADLESS: execution starts',
  '2026-01-01 09:00:05 INFO  (HeadlessAnalyzer) REPORT: Processing input files:',
  '2026-01-01 09:50:00 ERROR (GTimerTask) Unexpected exception running timer task java.lang.OutOfMemoryError: Java heap space',
  '2026-01-01 09:50:01 ERROR (HeadlessAnalyzer) Abort due to Headless analyzer error: Java heap space java.lang.OutOfMemoryError: Java heap space',
  '\tat java.base/java.util.HashMap.resize(HashMap.java:700)',
];
const NEW_RUN = [
  '2026-01-02 10:00:00 INFO  (HeadlessAnalyzer) HEADLESS: execution starts',
  '2026-01-02 10:00:05 INFO  (HeadlessAnalyzer) REPORT: Processing input files:',
  '2026-01-02 10:00:06 INFO  (HeadlessAnalyzer) ANALYZING all memory and code: file:///data/in/a.bin',
  '2026-01-02 10:01:00 INFO  (DWARFAnalyzer) Unable to find DWARF information, skipping DWARF analysis',
  '2026-01-02 10:05:00 INFO  (HeadlessAnalyzer) REPORT: Analysis succeeded for file: file:///data/in/a.bin',
  '2026-01-02 10:05:30 INFO  (HeadlessAnalyzer) REPORT: Save succeeded for: /a.bin (proj:/a.bin)',
  '2026-01-02 10:05:30 INFO  (HeadlessAnalyzer) REPORT: Import succeeded',
];

const ghidraRun = (dir, log) => {
  writeFileSync(path.join(dir, 'proj.ghidra.log'), log);
  const out = sh(ghidra.script(SH_OS, { projectsDir: posix(dir) }, helpers));
  return { out, jobs: ghidra.parse(out, {}, { shared: { _procs: [] }, memory: {}, now: Date.now() }).jobs };
};

test('ghidra (sh): an appended log is classified by its last run: an old out-of-memory does not fail a later success', { skip: skipSh }, () => {
  const dir = tmp();
  try {
    const { out, jobs } = ghidraRun(dir, [...OLD_RUN, ...NEW_RUN, ''].join('\n'));
    const [proj] = ghidra.parseProjects(out);
    assert.equal(proj.lines.some((l) => /OutOfMemoryError/.test(l)), false, 'nothing of the old run is read');
    assert.equal(proj.first, NEW_RUN[0]);
    assert.deepEqual(proj.marks, NEW_RUN.slice(4), 'the marks of the new run, including "Analysis succeeded"');
    assert.deepEqual(proj.phases.map((l) => /\((\w+)\)/.exec(l)[1]), ['HeadlessAnalyzer', 'DWARFAnalyzer']);
    assert.deepEqual(jobs.map((j) => [j.state, j.detail, j.durationSec]), [['done', 'finished', 330]]);
    // the same log without the new run: the old run is what is left, and it failed
    const old = ghidraRun(dir, [...OLD_RUN, ''].join('\n')).jobs[0];
    assert.deepEqual([old.state, old.detail], ['failed', 'out of memory (Java heap space)']);
    // a log with no start marker at all is read whole
    assert.equal(ghidraRun(dir, NEW_RUN.slice(1).join('\n')).jobs[0].state, 'done');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ghidra (sh): a log bigger than 8 MB is read from its end', { skip: skipSh }, () => {
  const dir = tmp();
  try {
    const filler = '2026-01-01 08:00:00 INFO  (Loader) filler line that makes the log long enough to need more than eight megabytes\n'.repeat(90_000);
    assert.equal(filler.length > 8 * 1024 * 1024, true);
    const { jobs } = ghidraRun(dir, [...OLD_RUN, '', filler, ...NEW_RUN, ''].join('\n'));
    assert.deepEqual(jobs.map((j) => [j.state, j.durationSec]), [['done', 330]]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// A fingerprint folder (`.fingerprint/<unit>`) per unit; `ageSec` is the age of the folder.
function makeTarget(root, { old, young }) {
  const fp = path.join(root, 'app', 'target', 'dev', '.fingerprint');
  mkdirSync(fp, { recursive: true });
  const stamp = Date.now();
  // old units: ages spread over 20 hours, so that the age buckets of an unbounded script are in the thousands
  for (let i = 0; i < old; i++) {
    const d = path.join(fp, `old-${i}-1a2b3c`);
    mkdirSync(d);
    const t = new Date(stamp - (3600 + ((i * 37) % 70_000)) * 1000);
    utimesSync(d, t, t);
  }
  for (let i = 0; i < young; i++) {
    const d = path.join(fp, `new-${i}-4d5e6f`);
    mkdirSync(d);
    const t = new Date(stamp - (5 + i * 12) * 1000);
    utimesSync(d, t, t);
  }
  // the newer layout: build/<package>/<hash>/fingerprint
  const unit = path.join(root, 'app', 'target', 'dev', 'build', 'pkg-1', 'abc123', 'fingerprint');
  mkdirSync(unit, { recursive: true });
  const t = new Date(stamp - 20_000);
  utimesSync(unit, t, t);
  return path.join(root, 'app', 'target');
}

// The script minus the part that looks for a running cargo (there is none in a test): the oldest one is set to `oldestSec`.
const withOldest = (script, os, oldestSec) =>
  os === 'windows'
    ? script.replace(/^\$oldest = .*$/m, `$oldest = @(${oldestSec}.0)`).replace(/^if \(-not \(Get-Process.*$/m, '')
    : script.replace(/^oldest=.*$/m, `oldest=${oldestSec}`).replace(/^pgrep.*$/m, '');

test('processes (sh): only units newer than the oldest running cargo are listed, so a big target dir costs a few bytes', { skip: skipSh }, () => {
  const root = tmp();
  try {
    const target = makeTarget(root, { old: 3000, young: 4 });
    const script = withOldest(processes.script(SH_OS, { targetDirs: [`${posix(root)}/app/target`] }, helpers), SH_OS, 90);
    const out = sh(script);
    assert.equal(Buffer.byteLength(out) < 400, true, `${Buffer.byteLength(out)} bytes for 3000 old units`);
    const [entry] = processes.parseUnits(out);
    assert.match(entry.dir, /\/app\/target\/dev$/);
    // 4 young units (5, 17, 29, 41 s) and the one of the newer layout (20 s): the ages are in 10 s buckets
    assert.equal([...entry.buckets.values()].reduce((a, b) => a + b, 0), 5);
    assert.equal(Math.max(...entry.buckets.keys()) <= 5, true);
    assert.equal(target.length > 0, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('processes (sh): the age of the oldest cargo or rustc comes from ps etime; a profile with no unit that young still lists its folder', { skip: skipSh }, () => {
  const line = processes.script(SH_OS, { targetDirs: ['/t'] }, helpers).split('\n').find((l) => l.startsWith('oldest='));
  const feed = "printf '%s\\n' '   05:23 cargo' ' 2-01:00:00 /usr/bin/rustc' '10:00:00 rustc' '99:00:00 bash' '  1:02 cargo-clippy'";
  assert.equal(sh(`${line.replace('ps -A -o etime=,comm= 2>/dev/null', feed)}\necho "$oldest"`).trim(), String(2 * 86400 + 3600), 'the oldest of cargo and rustc: 1 day 25 h, bash and cargo-clippy are not');
  assert.equal(sh(`${line.replace('ps -A -o etime=,comm= 2>/dev/null', "printf '%s\\n' ' 01:00 bash'")}\necho "$oldest"`).trim(), '-1');
  const root = tmp();
  try {
    makeTarget(root, { old: 10, young: 0 });
    const [entry] = processes.parseUnits(sh(withOldest(processes.script(SH_OS, { targetDirs: [`${posix(root)}/app/target`] }, helpers), SH_OS, 60)));
    assert.deepEqual([...entry.buckets], [[2, 1]], 'only the unit of the newer layout (20 s old) is younger than the oldest cargo');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('processes (sh): the script skips a folder name with a line break, so no output line can be forged', () => {
  const script = processes.script(SH_OS, { targetDirs: ['/t/*/target'] }, helpers);
  assert.match(script, /nl=\$\(printf '\\n_'\); nl=\$\{nl%_\}/);
  assert.match(script, /case "\$td" in \*"\$nl"\*\) continue;; esac/);
  assert.match(script, /case "\$prof" in \*"\$nl"\*\) continue;; esac/);
  assert.match(script, /\| td="\$td" prof="\$prof" awk /, 'the folder names reach awk in its environment, not through -v (which reads escapes)');
  assert.doesNotMatch(script, /-v td=|-v prof=/);
});

// The machine running the tests may have no GPU, or no tool: the output then holds no GPU, which is fine. What must hold is that
// the script runs to its end in the real shell and that the parser reads what it printed.
test('gpu (sh): the script runs under a POSIX shell and its output parses', { skip: skipSh }, () => {
  const out = sh(gpu.script('linux', {}, helpers)); // the gpu collector reads nvidia-smi: its POSIX script is the linux one on every host
  assert.match(out, /^#smi$/m);
  for (const g of gpu.parseLinux(out)) assert.ok(g.name && g.vendor);
});

// A fake nvidia-smi under the temp folder is the only thing that stands in for the machine's: the line that picks the real one
// is replaced by a fixed path (the script finds nvidia-smi by full path only, so PATH cannot be used here).
test('sh: a hung nvidia-smi ends after its time limit and the next section is complete; a running one is not started again', { skip: skipSh }, () => {
  const root = tmp();
  try {
    const fake = (name, body) => writeFileSync(path.join(root, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    const nonce = 'abc123';
    const script = combine(SH_OS, [{ id: 'gpu', script: gpu.script('linux', {}, helpers) }, { id: 'next', script: 'echo after' }], nonce);
    const run = () => execFileSync(SH, ['-c', script], { encoding: 'utf8', timeout: 60_000, windowsHide: true, env: { ...process.env, PATH: `${root}${path.delimiter}${process.env.PATH}` } });
    // exec: the TERM of `timeout` reaches the sleep itself, so no child holds the pipe open
    fake('nvidia-smi', 'exec sleep 120');
    const hung = splitSections(run(), nonce);
    assert.equal(hung.gpu.complete, true, 'the gpu section ends by itself');
    assert.equal(hung.next.complete, true);
    assert.match(hung.next.text, /after/);
    assert.deepEqual(gpu.parseLinux(hung.gpu.text).filter((g) => g.vendor === 'nvidia' && g.util !== undefined), []);
    // a pgrep that finds a running copy of OUR query (only `-f` with the start of its command line): the fake nvidia-smi (which
    // would print a GPU) is not started; any other running nvidia-smi (`-x`, `-l 1`, dmon) does not stop the read
    fake('nvidia-smi', 'echo "NVIDIA Fake, 1, 2, 3, 4, 5, 6, 7, 8"');
    assert.equal(gpu.parseLinux(splitSections(run(), nonce).gpu.text).length, 1, 'without a running one, nvidia-smi is read');
    fake('pgrep', 'case "$*" in "-x nvidia-smi") exit 0;; esac\nexit 1');
    assert.equal(gpu.parseLinux(splitSections(run(), nonce).gpu.text).length, 1, 'another nvidia-smi (-x) is running: still read');
    fake('pgrep', 'case "$*" in "-f ^nvidia-smi --query-gpu=name,utilization.gpu,memory.used") exit 0;; esac\nexit 1');
    assert.deepEqual(gpu.parseLinux(splitSections(run(), nonce).gpu.text), [], 'our own query is running: not started again');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('sh: timeout flavours: GNU (-k), old BusyBox (-t SECS, no -k), none', { skip: skipSh }, () => {
  const root = tmp();
  try {
    const fake = (name, body) => writeFileSync(path.join(root, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    const log = path.join(root, 'timeout.log');
    // `timeout` is a shell function put before the script (Git's bash finds its own /usr/bin/timeout before any file on PATH)
    const withTimeout = (body) => `timeout() {\necho "$*" >> "$MM_LOG"\n${body}\n}\n${gpu.script('linux', {}, helpers)}`;
    let script;
    const run = () => execFileSync(SH, ['-c', minify(script)], { encoding: 'utf8', timeout: 60_000, windowsHide: true, env: { ...process.env, PATH: `${root}${path.delimiter}${process.env.PATH}`, MM_LOG: posix(log) } });
    const read = () => gpu.parseLinux(run()).filter((g) => g.vendor === 'nvidia' && g.util !== undefined);
    fake('nvidia-smi', 'echo "NVIDIA Fake, 1, 2, 3, 4, 5, 6, 7, 8"');
    writeFileSync(log, '');
    // old BusyBox: `timeout -t SECS cmd`, any other option is an error
    script = withTimeout('case "$1" in -t) shift 2; "$@"; return;; esac\nreturn 1');
    assert.equal(read().length, 1, 'read through timeout -t');
    const calls = readFileSync(log, 'utf8').split('\n');
    assert.ok(calls.some((l) => l.startsWith('-k 1 1 true')), 'the -k probe was tried first');
    assert.ok(calls.some((l) => l.startsWith('-t 3 nvidia-smi --query-gpu=')), 'then timeout -t 3 ran nvidia-smi');
    assert.ok(!calls.some((l) => l.startsWith('-k 1 3 ')), 'no timeout -k call ran nvidia-smi');
    // a timeout that knows neither: nvidia-smi runs without it
    writeFileSync(log, '');
    script = withTimeout('return 1');
    assert.equal(read().length, 1, 'read without timeout');
    assert.ok(!readFileSync(log, 'utf8').split('\n').some((l) => / nvidia-smi /.test(l)), 'timeout never ran nvidia-smi');
    // GNU: -k works
    script = withTimeout('case "$1" in -k) shift 3; "$@"; return;; esac\nreturn 1');
    writeFileSync(log, '');
    assert.equal(read().length, 1, 'read through timeout -k');
    assert.ok(readFileSync(log, 'utf8').split('\n').some((l) => l.startsWith('-k 1 3 nvidia-smi --query-gpu=')));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('gpu (PowerShell): the nvidia-smi path and the CIM path run to their end; a hung nvidia-smi is killed after 3 s', { skip: skipPs }, () => {
  const root = tmp();
  try {
    const original = gpu.script('windows', {}, helpers);
    const withSmi = (file) => original.replace(/^\$smi = .*$/m, () => `$smi = ${file ? `'${file}'` : '$null'}`);
    const run = (script, name) => {
      const file = path.join(root, name);
      writeFileSync(file, `& {\n${minify(script)}\n}\n`);
      return execFileSync(PS, ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file], { encoding: 'utf8', timeout: 60_000, windowsHide: true });
    };
    // the CIM script never takes the nvidia-smi branch (when the machine has several PCI adapters it stops after #vc)
    const viaCim = run(withSmi(null), 'cim.ps1');
    assert.match(viaCim, /^#vc\r?$/m);
    const viaReal = run(original, 'smi.ps1');
    // a fake nvidia-smi that answers at once: its line is read through the process path and its arguments
    const quick = path.join(root, 'quick.cmd');
    writeFileSync(quick, '@echo off\r\necho NVIDIA Fake GPU, 1, 2, 3, 4, 5, 6, 7, 8\r\n');
    const viaQuick = run(withSmi(quick), 'quick.ps1');
    assert.match(viaQuick, /^#smi\r?$/m);
    assert.deepEqual(gpu.parseWindows(viaQuick)[0].name, 'NVIDIA Fake GPU');
    // one that answers after the limit: killed, so its line never reaches the output, and the script goes on to #vc. It also
    // leaves a `done` file when it ends: a live one after the kill would write it (ping is its child: killing the .cmd leaves ping)
    const slow = path.join(root, 'slow.cmd');
    writeFileSync(slow, '@echo off\r\nping -n 5 127.0.0.1 >nul & echo x> "%~dp0done"\r\necho NVIDIA Fake GPU, 1, 2, 3, 4, 5, 6, 7, 8\r\n');
    const viaSlow = run(withSmi(slow), 'slow.ps1');
    assert.doesNotMatch(viaSlow, /NVIDIA Fake GPU/);
    assert.match(viaSlow, /^#vc\r?$/m);
    // an unkilled one is still running when the script ends (about 3 s in, it needs 4 s): wait until it would have written `done`
    const done = path.join(root, 'done');
    const until = Date.now() + 4000;
    while (!existsSync(done) && Date.now() < until) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
    assert.equal(existsSync(done), false, 'the slow nvidia-smi was killed before it finished');
    for (const out of [viaCim, viaReal, viaQuick, viaSlow]) {
      assert.ok(Buffer.byteLength(out) < 4000, `${Buffer.byteLength(out)} bytes`);
      for (const g of gpu.parseWindows(out)) assert.ok(g.name && g.vendor);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('processes (PowerShell): the same tree gives a small output and the same units', { skip: skipPs }, () => {
  const root = tmp();
  try {
    makeTarget(root, { old: 3000, young: 4 });
    const script = withOldest(processes.script('windows', { targetDirs: [path.join(root, 'app', 'target')] }, helpers), 'windows', 90);
    const file = path.join(root, 'units.ps1');
    writeFileSync(file, script);
    const out = execFileSync(PS, ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file], { encoding: 'utf8', timeout: 60_000, windowsHide: true });
    assert.equal(Buffer.byteLength(out) < 400, true, `${Buffer.byteLength(out)} bytes for 3000 old units`);
    const [entry] = processes.parseUnits(out);
    assert.match(entry.dir, /\/app\/target\/dev$/);
    assert.equal([...entry.buckets.values()].reduce((a, b) => a + b, 0), 5);
    assert.equal(Math.max(...entry.buckets.keys()) <= 5, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// The job journal: the newest names, one line per file, whatever a file looks like.
const journalEntry = (id) => ({ schema: 'job-journal/1', id, state: 'done', origin: { machine: 'main' } });
function journalFolder(root) {
  const dir = path.join(root, 'journal');
  mkdirSync(dir);
  const small = (id) => JSON.stringify(journalEntry(id));
  for (let i = 0; i < 60; i++) writeFileSync(path.join(dir, `e${String(i).padStart(2, '0')}.json`), small(`e${String(i).padStart(2, '0')}`));
  writeFileSync(path.join(dir, 'pretty.json'), JSON.stringify(journalEntry('pretty'), null, 2).replace(/\n/g, '\r\n'));
  writeFileSync(path.join(dir, 'huge.json'), `{"schema":"job-journal/1","pad":"${'x'.repeat(20000)}"}`);
  writeFileSync(path.join(dir, 'f-empty.json'), '');
  for (const other of ['e61.json.tmp', 'notes.txt', 'with space.json', 'x.json.bak']) writeFileSync(path.join(dir, other), small('other'));
  return dir;
}
const journalCheck = (out, keep) => {
  const { now, missing, files } = journal.parseOutput(out);
  assert.ok(Math.abs(now - Date.now()) < 30_000, 'the clock of the machine, in ms');
  assert.equal(missing, false);
  assert.equal(files.length, keep + 50, 'the newest keep + 50 names');
  assert.deepEqual(files.slice(0, 4).map((f) => f.name), ['pretty.json', 'huge.json', 'f-empty.json', 'e59.json'], 'by name, descending');
  assert.equal(files.at(-1).name, `e${String(60 - (keep + 50 - 3)).padStart(2, '0')}.json`);
  assert.deepEqual(JSON.parse(files[0].text), journalEntry('pretty'), 'a file with line breaks is one line');
  assert.equal(files[1].big, true);
  assert.ok(files[2].text === '', 'an empty file is listed with no text');
  assert.match(files[3].text, /^\{"schema":"job-journal\/1","id":"e59"/);
  assert.ok(!files.some((f) => /tmp|txt|space|bak/.test(f.name)), 'only <name>.json');
};

test('job-journal (sh): the newest keep + 50 names, one line each, a big file marked, a missing folder named', { skip: skipSh }, () => {
  const root = tmp();
  try {
    const dir = journalFolder(root);
    journalCheck(sh(journal.script(SH_OS, { dir: posix(dir), keep: 5 }, helpers)), 5);
    const none = journal.parseOutput(sh(journal.script(SH_OS, { dir: posix(path.join(root, 'nope')) }, helpers)));
    assert.deepEqual([none.missing, none.files], [true, []]);
    const r = journal.parse(sh(journal.script(SH_OS, { dir: posix(dir), keep: 5 }, helpers)), { dir: 'x', keep: 5 }, { machine: 'main', memory: {}, shared: {}, now: Date.now() });
    assert.equal(r.journal.skipped.big, 1);
    assert.equal(r.journal.skipped.bad, 0, 'the empty file is a failed read, not a bad one');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('job-journal (sh): a file of 50 MB on one line is marked big without being read', { skip: skipSh }, () => {
  const root = tmp();
  try {
    const dir = path.join(root, 'journal');
    mkdirSync(dir);
    writeFileSync(path.join(dir, 'zz-huge.json'), Buffer.alloc(50 * 1024 * 1024, 'x'));
    writeFileSync(path.join(dir, 'a1.json'), JSON.stringify(journalEntry('a1')));
    writeFileSync(path.join(dir, 'b-locked.json'), '{}');
    // "Without being read" is not a time (a loaded machine is slow at everything): nobody may read these two, so a script that tries
    // says `!read` for them. The small one shows that the lock holds (it does not for root).
    for (const name of ['zz-huge.json', 'b-locked.json']) {
      if (WIN) execFileSync('icacls', [path.join(dir, name), '/deny', '*S-1-1-0:(RD)'], { stdio: 'ignore' });
      else chmodSync(path.join(dir, name), 0);
    }
    const files = journal.parseOutput(sh(journal.script(SH_OS, { dir: posix(dir) }, helpers))).files.map((f) => [f.name, f.big ? 'big' : f.failed ? 'not readable' : 'read']);
    const locked = process.getuid?.() === 0 ? 'read' : 'not readable';
    assert.deepEqual(files, [['zz-huge.json', 'big'], ['b-locked.json', locked], ['a1.json', 'read']]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// 250 files of 15 KB: far more than the output budget. The section stops with !more and the next section of the script still runs.
function bulkFolder(root) {
  const dir = path.join(root, 'journal');
  mkdirSync(dir);
  for (let i = 0; i < 250; i++) {
    const id = `b${String(i).padStart(3, '0')}`;
    writeFileSync(path.join(dir, `${id}.json`), JSON.stringify({ ...journalEntry(id), pad: 'x'.repeat(15_000 - 100) }));
  }
  writeFileSync(path.join(dir, 'c-late.JSON'), JSON.stringify(journalEntry('c-late')));
  return dir;
}
// The script's time limit is lifted, so that the output budget is what stops it, however loaded the machine is.
function noTimeLimit(script, limit, lifted) {
  assert.match(script, limit, 'the time limit is where the test lifts it');
  return script.replace(limit, lifted);
}
function bulkCheck(section, parsed) {
  assert.ok(Buffer.byteLength(section) <= 512 * 1024, `${Buffer.byteLength(section)} bytes`);
  assert.equal(parsed.more, true);
  assert.ok(parsed.files.length > 20 && parsed.files.length < 40, `${parsed.files.length} files`);
  assert.ok(parsed.files.every((f) => /^b\d{3}\.json$/.test(f.name) && f.text), 'whole lines only; c-late.JSON is no journal file');
  assert.equal(parsed.files[0].name, 'b249.json');
}

test('job-journal (sh): over the output budget the listing stops with !more and the next section is complete', { skip: skipSh }, () => {
  const root = tmp();
  try {
    const dir = bulkFolder(root);
    const nonce = 'abc123';
    const out = sh(combine(SH_OS, [{ id: 'j', script: noTimeLimit(journal.script(SH_OS, { dir: posix(dir) }, helpers), /timeout -k 1 \d+ awk/, 'timeout -k 1 50 awk') }, { id: 'next', script: 'echo after' }], nonce));
    const sections = splitSections(out, nonce);
    assert.equal(sections.j.complete, true);
    assert.deepEqual(sections.next, { text: 'after', complete: true });
    bulkCheck(sections.j.text, journal.parseOutput(sections.j.text));
    const r = journal.parse(sections.j.text, { dir: 'x' }, { machine: 'main', memory: {}, shared: {}, now: Date.now() });
    assert.equal(r.journal.skipped.more, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('job-journal (PowerShell): the budget stops the listing with !more; c-late.JSON and other cases of the extension are not journal files', { skip: skipPs }, () => {
  const root = tmp();
  try {
    const dir = bulkFolder(root);
    const file = path.join(root, 'journal.ps1');
    writeFileSync(file, noTimeLimit(journal.script('windows', { dir }, helpers), /ElapsedMilliseconds -gt \d+/, 'ElapsedMilliseconds -gt 50000'));
    const out = execFileSync(PS, ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file], { encoding: 'utf8', timeout: 60_000, windowsHide: true }).replace(/\r\n/g, '\n');
    bulkCheck(out, journal.parseOutput(out));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// The process snapshot prints the clock its elapsed times were measured by: our own process is in it, as old as the node process is.
function procsClockCheck(out, os) {
  const now = parseProcsNow(out);
  assert.ok(Math.abs(now - Date.now()) < 30_000, 'the clock of the machine, in ms');
  const mine = parseProcs(out, os).find((p) => p.pid === process.pid);
  assert.ok(mine, 'this process is in the snapshot');
  assert.ok(Math.abs(mine.elapsedSec - process.uptime()) < 15, `elapsed ${mine.elapsedSec} s, uptime ${process.uptime()} s`);
}

test('the process snapshot (sh): its clock comes first and the elapsed time of a row is of that clock', { skip: skipSh || WIN }, () => {
  procsClockCheck(sh(procsScript(SH_OS)), SH_OS);
});

test('the process snapshot (PowerShell): its clock comes first, in UTC, and the elapsed time of a row is of that clock', { skip: skipPs }, () => {
  const root = tmp();
  try {
    const file = path.join(root, 'procs.ps1');
    writeFileSync(file, procsScript('windows'));
    procsClockCheck(execFileSync(PS, ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file], { encoding: 'utf8', timeout: 60_000, windowsHide: true }).replace(/\r\n/g, '\n'), 'windows');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('job-journal (PowerShell): the same folder gives the same listing', { skip: skipPs }, () => {
  const root = tmp();
  try {
    const dir = journalFolder(root);
    const file = path.join(root, 'journal.ps1');
    writeFileSync(file, journal.script('windows', { dir, keep: 5 }, helpers));
    const out = execFileSync(PS, ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file], { encoding: 'utf8', timeout: 60_000, windowsHide: true }).replace(/\r\n/g, '\n');
    journalCheck(out, 5);
    const none = journal.parseOutput(execFileSync(PS, ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', `& { ${minify(journal.script('windows', { dir: path.join(root, 'nope') }, helpers))} }`], { encoding: 'utf8', timeout: 60_000, windowsHide: true }).replace(/\r\n/g, '\n'));
    assert.deepEqual([none.missing, none.files], [true, []]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
