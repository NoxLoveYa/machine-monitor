// Headless Ghidra analyses, one job row per project: running (a java AnalyzeHeadless process exists), done or failed.
//
// Reads, in the folder(s) named by `projectsDir`, for the newest projects (any of `<project>.ghidra.log`,
// `<project>.progress.log`, `<project>.analyze.out`): the last 30 log lines, the log's first timestamped line, the log lines
// that carry Ghidra's own success or failure markers (see MARKS), the last ERROR line, the first line of each analyzer that has
// logged since the analysis started (the phases), the first and last line of `<project>.progress.log` and its "done in" lines.
// Nothing is written.
//
// A project with no analyser process is finished: the progress log's last line ("done in ..." or "failed after ...";
// a failure that says "stopped by user" is state `stopped`, not failed) decides, else the log's markers, else it is failed ("ended without a success marker"). Finished rows stay for
// `keepFinishedHours`. Only the last run in the log counts (see RUN_START); a log is read from its last 8 MB.
// Several files in one `-import` are one run: the first file is shown, and one failed file makes the run failed (an
// OutOfMemoryError that Ghidra survived still counts as failed: the log cannot say it recovered).
//
// Only a process started with `-import` is an analysis. `-process` without `-import` is a script run over an existing project
// (e.g. a query server): it is skipped (the `processes` collector can show it) and does not change its project's row.
//
// Options: projectsDir (required; a folder or a list of folders),
//          keepFinishedHours (how long a done or failed row stays, default 24, 0 = never),
//          processMatch (pattern for the analyser's command line, default "AnalyzeHeadless").

import { PROCS_ID, baseName, buildTree, commandChain } from '../src/procs.mjs';
import { compile } from '../src/template.mjs';
import { processFacts, trackPeaks } from '../src/jobinfo.mjs';

export const id = 'ghidra';
export const title = 'Ghidra analyses';
export const os = ['windows', 'macos', 'linux'];
export const uses = ['procs'];
export const intervalMs = 4000;

// Messages Ghidra's HeadlessAnalyzer (and AnalyzeHeadless, for the abort) writes at the end of a run:
//   success  "REPORT: Import succeeded", "REPORT: Save succeeded for ..." (-process mode: "... for processed file: ...")
//   failure  "REPORT: Analysis timed out at N seconds ...", "REPORT: Import failed for file: ...", "REPORT: Save failed for: ...",
//            "REPORT: Error trying to save ...", "Abort due to Headless analyzer error: <message>" (an uncaught error such as
//            OutOfMemoryError ends the run with it), "<file> Error during analysis: ...", "REPORT SCRIPT ERROR: ...", "REPORT: Error ..."
// The same pattern is used by grep -E and by PowerShell's -match.
// "REPORT: Analysis succeeded for file: ..." (no run is done yet: scripts and saving follow) only sets the phase "finishing".
export const MARKS = 'REPORT: (Import|Save|Analysis) succeeded|REPORT: (Analysis timed out|Import failed|Save failed|Error)|REPORT SCRIPT ERROR|Abort due to|OutOfMemoryError|Error during analysis';
const ERROR_LINE = '^([0-9: -]+ )?ERROR ';
// The log of a project may be appended to by every run. A run starts at its last "HEADLESS: execution starts" line (else the
// last "Processing input files" one, else the whole log), and only the lines from there on say how the run ended. The log is read
// from its last 8 MB at most.
const RUN_START = 'HEADLESS: execution starts';
const RUN_START_LATE = 'REPORT: Processing input files';
const TAIL_BYTES = 8 * 1024 * 1024;
const PROJECTS_SHOWN = 6;
// The supervisor keeps a copy of each attempt's logs ("<project>.attempt2.ghidra.log", older "<project>.killed.analyze.out"):
// those names are copies of a project, not projects. Same pattern for grep -E and PowerShell -match.
export const COPY_NAME = '\\.attempt[0-9]+$|\\.killed(\\.|$)';
// No success marker, no process and a log written this recently: the analyser is probably finishing up (the wrapper has not written its last line yet).
const GRACE_SEC = 20;

export function validate(options) {
  const errors = [];
  const dirs = [].concat(options.projectsDir ?? []);
  if (!dirs.length || !dirs.every((d) => typeof d === 'string' && d)) errors.push('projectsDir is required (a folder or a list of folders)');
  try {
    compile(options.processMatch, 'processMatch');
  } catch (err) {
    errors.push(err.message);
  }
  if (options.recentMinutes !== undefined) errors.push('recentMinutes was renamed keepFinishedHours (hours)');
  if (options.keepFinishedHours !== undefined && !(Number.isFinite(options.keepFinishedHours) && options.keepFinishedHours >= 0)) errors.push('keepFinishedHours must be a number');
  return errors;
}

function windowsBlock(dir) {
  return `
$d = ${dir}
$now = Get-Date
$ext = '\\.(ghidra\\.log|progress\\.log|analyze\\.out)$'
Get-ChildItem -LiteralPath $d -File -ErrorAction SilentlyContinue | Where-Object { $_.Name -match $ext } | Sort-Object LastWriteTime -Descending | ForEach-Object { $_.Name -replace $ext, '' } | Select-Object -Unique | Where-Object { $_ -notmatch '${COPY_NAME}' } | Select-Object -First ${PROJECTS_SHOWN} | ForEach-Object {
$name = $_
$fs = foreach ($x in 'ghidra.log','progress.log','analyze.out') { Get-Item -LiteralPath (Join-Path $d "$name.$x") -ErrorAction SilentlyContinue }
if (-not $fs) { return }
$age = [int]($now - ($fs | Sort-Object LastWriteTime -Descending | Select-Object -First 1).LastWriteTime).TotalSeconds
"##project$([char]9)$name$([char]9)$age"
$f = Join-Path $d "$name.ghidra.log"
if (-not (Test-Path -LiteralPath $f)) { $f = Join-Path $d "$name.analyze.out" }
if (Test-Path -LiteralPath $f) {
$all = @(); $fs = $null
try { $fs = [IO.File]::Open($f, 'Open', 'Read', 'ReadWrite'); [void]$fs.Seek([Math]::Max(0, $fs.Length - ${TAIL_BYTES}), 'Begin'); $all = (New-Object IO.StreamReader($fs, [Text.Encoding]::UTF8)).ReadToEnd() -split '\\r?\\n' } catch {} finally { if ($fs) { $fs.Dispose() } }
$s = -1
for ($i = 0; $i -lt $all.Count; $i++) { if ($all[$i] -match '${RUN_START}') { $s = $i } }
if ($s -lt 0) { for ($i = 0; $i -lt $all.Count; $i++) { if ($all[$i] -match '${RUN_START_LATE}') { $s = $i } } }
if ($s -lt 0) { $s = 0 }
$run = @($all | Select-Object -Skip $s)
$run | Select-Object -Last 30 | ForEach-Object { ">$_" }
'##first'
$run | Where-Object { $_ -match '^\\d{4}-\\d\\d-\\d\\d ' } | Select-Object -First 1 | ForEach-Object { ">$_" }
'##marks'
$run | Where-Object { $_ -match '${MARKS}' } | Select-Object -Last 12 | ForEach-Object { ">$_" }
'##err'
$run | Where-Object { $_ -match '${ERROR_LINE}' } | Select-Object -Last 1 | ForEach-Object { ">$_" }
'##phases'
$on = 0; $seen = @{}
foreach ($l in $run) { if ($l -match 'ANALYZING all memory') { $on = 1; ">$l" } elseif ($on -and $l -match ' (INFO|WARN|ERROR) +\\(\\w*Analyzer\\) ') { $c = ($l -split ' +')[3]; if ($c -ne '(HeadlessAnalyzer)' -and -not $seen[$c]) { $seen[$c] = 1; ">$l" } } }
}
$p = Join-Path $d "$name.progress.log"
if (Test-Path -LiteralPath $p) { '##pfirst'; Get-Content -LiteralPath $p -TotalCount 1 -ErrorAction SilentlyContinue | ForEach-Object { ">$_" }; '##progress'; Get-Content -LiteralPath $p -Tail 1 -ErrorAction SilentlyContinue | ForEach-Object { ">$_" }; '##pdone'; Select-String -LiteralPath $p -Pattern ' done in ' -ErrorAction SilentlyContinue | Select-Object -Last 2 | ForEach-Object { ">$($_.Line)" } }
}
`;
}

function posixBlock(dir, mtime) {
  // Content lines of the logs carry a ">" prefix: a log line that looks like "##project" or "##progress" is then plain data.
  // A project whose files disappear between ls and stat is skipped.
  return `
d=${dir}
now=$(date +%s)
ls -t "$d"/*.ghidra.log "$d"/*.progress.log "$d"/*.analyze.out 2>/dev/null | sed -e 's#.*/##' -e 's#\\.ghidra\\.log$##' -e 's#\\.progress\\.log$##' -e 's#\\.analyze\\.out$##' | awk '!s[$0]++' | grep -v -E '${COPY_NAME}' | head -n ${PROJECTS_SHOWN} | while IFS= read -r name; do
mt=$(${mtime} "$d/$name.ghidra.log" "$d/$name.progress.log" "$d/$name.analyze.out" 2>/dev/null | sort -n | tail -n 1)
[ -n "$mt" ] || continue
printf '##project\\t%s\\t%s\\n' "$name" $((now - mt))
f="$d/$name.ghidra.log"
[ -f "$f" ] || f="$d/$name.analyze.out"
if [ -f "$f" ]; then
cur() { tail -c ${TAIL_BYTES} -- "$f" 2>/dev/null | tail -n +"$s"; }
s=$(tail -c ${TAIL_BYTES} -- "$f" 2>/dev/null | grep -n -E '${RUN_START}' | tail -n 1 | cut -d: -f1)
[ -n "$s" ] || s=$(tail -c ${TAIL_BYTES} -- "$f" 2>/dev/null | grep -n -E '${RUN_START_LATE}' | tail -n 1 | cut -d: -f1)
[ -n "$s" ] || s=1
cur | tail -n 30 | sed 's/^/>/'
echo '##first'
cur | grep -m 1 -E '^[0-9]{4}-[0-9]{2}-[0-9]{2} ' | sed 's/^/>/'
echo '##marks'
cur | grep -E '${MARKS}' | tail -n 12 | sed 's/^/>/'
echo '##err'
cur | grep -E '${ERROR_LINE}' | tail -n 1 | sed 's/^/>/'
echo '##phases'
cur | awk '/ANALYZING all memory/ {on=1; print; next} on && ($3=="INFO"||$3=="WARN"||$3=="ERROR") && $4 ~ /^\\([A-Za-z0-9_]*Analyzer\\)$/ && $4 != "(HeadlessAnalyzer)" && !seen[$4]++ {print}' | head -n 40 | sed 's/^/>/'
fi
p="$d/$name.progress.log"
if [ -f "$p" ]; then echo '##pfirst'; head -n 1 "$p" 2>/dev/null | sed 's/^/>/'; echo '##progress'; tail -n 1 "$p" 2>/dev/null | sed 's/^/>/'; echo '##pdone'; grep -E ' done in ' "$p" 2>/dev/null | tail -n 2 | sed 's/^/>/'; fi
done
`;
}

export function script(osName, options, h) {
  const dirs = [].concat(options.projectsDir).map((d) => h.pathArg(osName, d));
  if (osName === 'windows') return dirs.map(windowsBlock).join('');
  const mtime = osName === 'macos' ? 'stat -f %m' : 'stat -c %Y';
  return dirs.map((d) => posixBlock(d, mtime)).join('');
}

// Splits the script output into [{ name, ageSec, lines, first, marks, err, progressFirst, progress }].
// Only lines without the ">" prefix are markers. ageSec is the age of the project's newest file.
export function parseProjects(text) {
  const projects = [];
  let cur = null;
  let section = 'lines';
  for (const raw of String(text).split('\n')) {
    const line = raw.replace(/\r$/, '');
    if (line.startsWith('>')) {
      const data = line.slice(1);
      if (!cur || !data.trim()) continue;
      if (section === 'lines') cur.lines.push(data);
      else if (section === 'marks') cur.marks.push(data);
      else if (section === 'phases') cur.phases.push(data);
      else if (section === 'pdone') cur.pdone.push(data.trim());
      else if (section === 'first') cur.first ||= data;
      else if (section === 'pfirst') cur.progressFirst ||= data.trim();
      else if (section === 'err') cur.err = data;
      else cur.progress = data.trim();
      continue;
    }
    const m = /^##project\t(.+)\t(-?\d+)$/.exec(line);
    if (m) {
      cur = { name: m[1], ageSec: Math.max(0, Number(m[2])), lines: [], first: '', marks: [], err: '', phases: [], progressFirst: '', progress: '', pdone: [] };
      projects.push(cur);
      section = 'lines';
      continue;
    }
    const s = /^##(first|marks|err|phases|pfirst|progress|pdone)$/.exec(line);
    if (s) section = s[1];
  }
  return projects;
}

// "2026-01-02 03:04:05 INFO  (ExampleAnalyzer) Found 12 items at 00401000" (ghidra.log) or
// "INFO  Found 12 items at 00401000 (ExampleAnalyzer)" (the analyser's output) -> { analyzer, message }
export function lastInfo(lines) {
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d (?:INFO|WARN|ERROR)\s+\((\w+)\)\s+(.*?)\s*$/.exec(lines[i]);
    if (m) return { analyzer: m[1], message: m[2].slice(0, 140) };
    const o = /^(?:INFO|WARN|ERROR)\s+(.*?)\s+\((\w+)\)\s*$/.exec(lines[i]);
    if (o) return { analyzer: o[2], message: o[1].slice(0, 140) };
  }
  return null;
}

// "<time>Z done in 0.3 min: 1582 functions, 79501 instructions" / "<time>Z running 0.1 min, java 0.5 GB RAM, ..." /
// "<time>Z failed after 40 min: exit 1 OutOfMemoryError" / "<time>Z analyze <file> as '<project>', heap 19G, ..." /
// "<time>Z stopped by user before the analysis started; not retrying" (no attempt ran: its own line, state "stopped")
export function parseProgress(line) {
  const m = /^\S+ \S+Z\s+(done|running|failed|analyze|stopped)\b\s*(.*)$/.exec(line || '');
  if (!m) return null;
  return { state: m[1], text: m[2].replace(/;?\s*log:.*$/, '').trim() };
}

const logSeconds = (line) => {
  const m = /^(\d{4})-(\d\d)-(\d\d)[ T](\d\d):(\d\d):(\d\d)/.exec(line || '');
  return m ? Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]) / 1000 : null;
};

function spanSec(first, last) {
  const a = logSeconds(first);
  const b = logSeconds(last);
  return a !== null && b !== null && b >= a ? b - a : undefined;
}

// "in 12 min: ..." / "after 40 min: ..." -> 720
function statedSec(text) {
  const m = /^(?:in|after)\s+([\d.]+)\s*(s|sec|min|h)\b/.exec(text);
  if (!m) return undefined;
  return Math.round(Number(m[1]) * { s: 1, sec: 1, min: 60, h: 3600 }[m[2]]);
}

function shortSpan(sec) {
  if (sec >= 3600 && sec % 3600 === 0) return `${sec / 3600} h`;
  if (sec >= 120) return `${Math.round(sec / 60)} min`;
  return `${sec} s`;
}

const stripLog = (line) => line.replace(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\s+/, '').replace(/^(?:INFO|WARN|ERROR|DEBUG)\s+/, '').replace(/^\(\w+\)\s+/, '');
const clip = (s, n = 100) => s.replace(/\s+\(\w+\)\s.*$/, '').trim().slice(0, n);

// Failures that end the run, in the order they are reported. They win over a later success marker (a timed-out analysis is still saved).
const OOM_KIND = /Java heap space|GC overhead limit exceeded|Metaspace|Direct buffer memory|unable to create native thread/;
const HARD_FAILURES = [
  [/OutOfMemoryError/, (m, line, marks) => {
    const kind = OOM_KIND.exec(marks.join('\n'));
    return `out of memory${kind ? ` (${kind[0]})` : ''}`;
  }],
  [/Analysis timed out at (\d+) seconds/, (m) => `timed out after ${shortSpan(Number(m[1]))}`],
  [/Abort due to Headless analyzer error:\s*(.*)$/, (m) => `aborted: ${clip(m[1])}`],
  [/Import failed/, () => 'import failed'],
  [/Save failed|Error trying to save/, () => 'save failed'],
  [/Error during analysis:?\s*(.*)$/, (m) => `error during analysis: ${clip(m[1])}`],
];

function hardFailure(marks) {
  for (const [re, reason] of HARD_FAILURES) {
    for (const line of marks) {
      const m = re.exec(line);
      if (m) return reason(m, line, marks);
    }
  }
  return null;
}

// Failures that only count when the log has no success marker either.
function softFailure(proj) {
  for (const line of [...proj.marks].reverse()) {
    const m = /REPORT SCRIPT ERROR:?\s*(.*)$|REPORT: (Error.*)$/.exec(line);
    if (m) return `error: ${clip(m[1] || m[2])}`;
  }
  return proj.err ? `error: ${clip(stripLog(proj.err))}` : null;
}

// "exit 1 OutOfMemoryError" (a wrapper's own words) -> a short reason
function reasonFromText(text) {
  const t = text.replace(/^(?:in|after)\s+[\d.]+\s*\w+(?:\s*\([^)]*\))?\s*:?\s*/, '');
  if (/OutOfMemoryError/.test(t)) return 'out of memory';
  return t.slice(0, 100) || 'failed';
}

// The supervisor ends a run the user stopped with "failed after 65.8 min: exit 1 stopped by user" and then
// "failed after 1 attempt(s): stopped by user; not retrying": not a failure, the state is "stopped".
const STOPPED = /\bstopped by user\b/;

// What happened to a project without an analyser process: { state, detail, durationSec } or null (not decided yet).
function outcome(proj, prog) {
  const hard = hardFailure(proj.marks);
  const logSpan = spanSec(proj.first, [...proj.lines].reverse().find((l) => logSeconds(l) !== null));
  // the before-start line decides at once: the marks are the previous run's, not this one's
  if (prog && prog.state === 'stopped') {
    return { state: 'stopped', detail: `stopped ${prog.text}`.slice(0, 100), durationSec: spanSec(proj.progressFirst, proj.progress) ?? logSpan };
  }
  if (prog && prog.state === 'failed' && STOPPED.test(prog.text)) {
    return { state: 'stopped', detail: reasonFromText(prog.text), durationSec: statedSec(prog.text) ?? spanSec(proj.progressFirst, proj.progress) ?? logSpan };
  }
  if (prog && prog.state === 'failed') {
    return { state: 'failed', detail: hard || reasonFromText(prog.text), durationSec: statedSec(prog.text) ?? spanSec(proj.progressFirst, proj.progress) ?? logSpan };
  }
  if (prog && prog.state === 'done') {
    const stats = prog.text.replace(/^in\s+[\d.]+\s*\w+\s*:?\s*/, '');
    return { state: 'done', detail: stats || 'finished', durationSec: statedSec(prog.text) ?? spanSec(proj.progressFirst, proj.progress) ?? logSpan };
  }
  if (hard) return { state: 'failed', detail: hard, durationSec: logSpan };
  if (proj.marks.some((l) => /REPORT: (?:Import|Save) succeeded/.test(l))) return { state: 'done', detail: 'finished', durationSec: logSpan };
  const soft = softFailure(proj);
  if (soft) return { state: 'failed', detail: soft, durationSec: logSpan };
  if (proj.ageSec < GRACE_SEC) return null;
  return { state: 'failed', detail: 'ended without a success marker', durationSec: logSpan };
}

// Analysis happens in analyzers. Ghidra's headless run logs no percentage, no analyzer count and no "analyzer X started" line;
// only some analyzers log at all, each under its own class name. So the honest facts are the analyzers that have logged since
// "ANALYZING all memory and code", in order: "phase N" is the Nth distinct one, with no total. A time-based estimate needs a
// previous finished run of the same project name.
// Ghidra's analyzer classes are named "...Analyzer" (DWARFAnalyzer, FormatStringAnalyzer); the other loggers (PackedDatabaseCache,
// ProgramLoader, GhidraScript, a loader's own parts) and the headless runner itself are not analysis phases.
const isAnalyzer = (cls) => /Analyzer$/.test(cls) && cls !== 'HeadlessAnalyzer';

// The ##phases lines -> [{ label, atSec }] (seconds since the analysis started).
export function phaseHistory(lines) {
  const start = lines.find((l) => /ANALYZING all memory/.test(l));
  const origin = logSeconds(start);
  const out = [];
  for (const l of lines) {
    const m = /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d (?:INFO|WARN|ERROR)\s+\((\w+)\)/.exec(l);
    if (!m || !isAnalyzer(m[1])) continue;
    const t = logSeconds(l);
    out.push({ label: m[1], atSec: origin !== null && t !== null ? Math.max(0, t - origin) : undefined });
  }
  return out;
}

const clock = (sec) => {
  const s = Math.round(sec);
  return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s` : `${Math.floor(s / 3600)}h ${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}m`;
};

// Adds the phase list (the analyzers in the order they first logged, with the time since the analysis started) as a section.
function withPhases(facts, phases) {
  if (!phases.length) return facts;
  const first = Math.max(0, phases.length - 16);
  const items = phases.slice(first).map((ph, i) => ({ label: `${first + i + 1}. ${ph.label}`, value: ph.atSec === undefined ? '' : `+${clock(ph.atSec)}` }));
  return { ...facts, sections: [...facts.sections, { title: 'Phases (analyzers that logged)', items }] };
}

// The last lines of a log worth reading: no stack frames, no blanks.
function logTail(lines, n = 10) {
  return lines.filter((l) => l.trim() && !/^\s+at \S|^\s*\.\.\. \d+ more/.test(l)).slice(-n);
}

// "phase 3 · ApplyDataArchiveAnalyzer" / "importing" / "finishing" / undefined
function phaseLabel(proj, phases) {
  if (proj.marks.some((l) => /REPORT: Analysis succeeded/.test(l))) return 'finishing (scripts, save)';
  if (phases.length) return `phase ${phases.length} · ${phases[phases.length - 1].label}`;
  if (proj.lines.some((l) => /IMPORTING:|Processing input files/.test(l))) return 'importing';
  return undefined;
}

// Progress of a running analysis: the phase text, and a bar only when an earlier run of the project gives a duration to compare with.
function runProgress(proj, phases, elapsedSec, memory) {
  const label = phaseLabel(proj, phases);
  const previous = statedSec(parseProgress(proj.pdone[proj.pdone.length - 1])?.text ?? '') ?? memory.durations?.get(proj.name);
  if (previous > 0 && elapsedSec !== undefined) {
    const over = elapsedSec >= previous;
    return {
      done: Math.min(elapsedSec, previous),
      total: previous,
      unit: 's',
      estimate: true,
      label: [label, over ? `longer than the last run (${shortSpan(previous)})` : `estimate from the last run (${shortSpan(previous)})`].filter(Boolean).join(' · '),
      etaSeconds: over ? undefined : previous - elapsedSec,
    };
  }
  return label ? { label } : undefined;
}

// Durations of finished runs seen by this monitor, per project name (the progress log of a project that is re-run is often overwritten).
function remember(memory, name, durationSec) {
  memory.durations ||= new Map();
  memory.durations.set(name, durationSec);
  if (memory.durations.size > 50) memory.durations.delete(memory.durations.keys().next().value);
}

// "AnalyzeHeadless <dir> <project> -process ..." with no "-import" opens a project that already exists and runs scripts over it
// (a long-lived query server, for one): it is not an analysis, so it is no running row, it never marks its project as running
// and it is never given an estimate from an earlier analysis. A command line with neither option, or one that cannot be read,
// is treated as an analysis, as it always was.
const hasOption = (cmd, name) => new RegExp(`(?:^|\\s)${name}(?:\\s|$)`).test(cmd);
const isScriptRun = (cmd) => hasOption(cmd, '-process') && !hasOption(cmd, '-import');

export function parse(stdout, options, ctx) {
  const procs = ctx.shared[PROCS_ID] || [];
  const memory = ctx.memory || {};
  const projects = parseProjects(stdout);
  const match = compile(options.processMatch || 'AnalyzeHeadless', 'processMatch');
  const keepSec = (options.keepFinishedHours ?? 24) * 3600;
  const runs = procs.filter((p) => /^javaw?$/.test(p.base) && match.test(p.cmd));
  const tree = buildTree(procs);
  const jobs = [];
  const used = new Set();
  for (const p of runs) {
    if (isScriptRun(p.cmd)) continue;
    // AnalyzeHeadless <projects dir> <project>[/<folder in the project>] ...: the project is the part before the first "/".
    const cm = /AnalyzeHeadless\s+(?:"[^"]+"|\S+)\s+(?:"([^"]+)"|(\S+))/.exec(p.cmd);
    const first = cm ? (cm[1] || cm[2]).split('/')[0] : '';
    const name = first.startsWith('-') ? '' : first;
    const proj = projects.find((x) => x.name === name);
    if (proj) used.add(proj.name);
    const info = proj && lastInfo(proj.lines);
    const imp = /-import\s+(?:"([^"]+)"|(\S+))/.exec(p.cmd);
    const prog = proj && parseProgress(proj.progress);
    const phases = proj ? phaseHistory(proj.phases) : [];
    jobs.push({
      id: `ghidra-${name || p.pid}`,
      kind: 'analysis',
      label: `Ghidra · ${name || 'headless'}`,
      project: imp ? baseName(imp[1] || imp[2]) : undefined,
      detail: info ? `${info.analyzer} · ${info.message}` : prog && prog.state === 'running' ? prog.text : undefined,
      state: 'running',
      elapsedSec: p.elapsedSec,
      cpu: p.cpuPct,
      rssBytes: p.rssBytes,
      policyText: commandChain(tree, p),
      quietSec: proj ? proj.ageSec : undefined,
      progress: proj ? runProgress(proj, phases, p.elapsedSec, memory) : undefined,
      log: proj ? logTail(proj.lines) : undefined,
      ...withPhases(processFacts(p, [], ctx.now), phases),
    });
  }
  for (const proj of projects) {
    if (used.has(proj.name) || !keepSec || proj.ageSec > keepSec) continue;
    const result = outcome(proj, parseProgress(proj.progress));
    if (!result) continue;
    if (result.state === 'done' && result.durationSec > 0) remember(memory, proj.name, result.durationSec);
    jobs.push({
      id: `ghidra-${proj.name}`,
      kind: 'analysis',
      label: `Ghidra · ${proj.name}`,
      detail: result.detail,
      state: result.state,
      finishedAgoSec: proj.ageSec,
      durationSec: result.durationSec,
      log: logTail(proj.lines),
      ...withPhases({ stats: [], sections: [] }, phaseHistory(proj.phases)),
    });
  }
  return { jobs: trackPeaks(memory, jobs) };
}
