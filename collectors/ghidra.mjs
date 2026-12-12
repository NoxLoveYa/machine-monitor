// Ghidra headless analyses: running ones (from the process snapshot) with the latest log line, and recently finished ones.
//
// Reads, in the folder named by `projectsDir`, the newest `<project>.ghidra.log` files (last 30 lines) and, if present,
// `<project>.progress.log` (last line). Nothing is written.
//
// Options: projectsDir (required), recentMinutes (how long a finished analysis stays listed, default 60, 0 = never),
//          processMatch (pattern for the analyser's command line, default "AnalyzeHeadless").

import { PROCS_ID } from '../src/procs.mjs';
import { baseName } from '../src/procs.mjs';
import { compile } from '../src/template.mjs';

export const id = 'ghidra';
export const title = 'Ghidra analyses';
export const os = ['windows', 'macos', 'linux'];
export const uses = ['procs'];
export const intervalMs = 4000;

export function validate(options) {
  const errors = [];
  if (typeof options.projectsDir !== 'string' || !options.projectsDir) errors.push('projectsDir is required');
  try {
    compile(options.processMatch, 'processMatch');
  } catch (err) {
    errors.push(err.message);
  }
  if (options.recentMinutes !== undefined && !(Number.isFinite(options.recentMinutes) && options.recentMinutes >= 0)) errors.push('recentMinutes must be a number');
  return errors;
}

export function script(osName, options, h) {
  const dir = h.pathArg(osName, options.projectsDir);
  if (osName === 'windows') {
    return `
$d = ${dir}
$now = Get-Date
Get-ChildItem -LiteralPath $d -Filter '*.ghidra.log' | Sort-Object LastWriteTime -Descending | Select-Object -First 4 | ForEach-Object {
$name = $_.Name -replace '\\.ghidra\\.log$', ''
$age = [int]($now - $_.LastWriteTime).TotalSeconds
"##project$([char]9)$name$([char]9)$age"
Get-Content -LiteralPath $_.FullName -Tail 30
$pl = Join-Path $d "$name.progress.log"
if (Test-Path -LiteralPath $pl) { '##progress'; Get-Content -LiteralPath $pl -Tail 1 }
}
`;
  }
  const mtime = osName === 'macos' ? 'stat -f %m' : 'stat -c %Y';
  return `
d=${dir}
now=$(date +%s)
ls -t "$d"/*.ghidra.log 2>/dev/null | head -n 4 | while IFS= read -r f; do
name=$(basename "$f" .ghidra.log)
mt=$(${mtime} "$f")
printf '##project\\t%s\\t%s\\n' "$name" $((now - mt))
tail -n 30 "$f"
if [ -f "$d/$name.progress.log" ]; then echo '##progress'; tail -n 1 "$d/$name.progress.log"; fi
done
`;
}

// Splits the script output into [{ name, ageSec, lines, progress }]
export function parseProjects(text) {
  const projects = [];
  let cur = null;
  let inProgress = false;
  for (const raw of String(text).split('\n')) {
    const line = raw.replace(/\r$/, '');
    const m = /^##project\t(.+)\t(-?\d+)$/.exec(line);
    if (m) {
      cur = { name: m[1], ageSec: Math.max(0, Number(m[2])), lines: [], progress: '' };
      projects.push(cur);
      inProgress = false;
    } else if (line === '##progress') inProgress = true;
    else if (cur && line.trim()) {
      if (inProgress) cur.progress = line.trim();
      else cur.lines.push(line);
    }
  }
  return projects;
}

// "2026-12-12 07:59:36 INFO  (TLSDirectory) TLS callbacks at 140053558" -> { analyzer, message }
export function lastInfo(lines) {
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d (?:INFO|WARN|ERROR)\s+\((\w+)\)\s+(.*?)\s*$/.exec(lines[i]);
    if (m) return { analyzer: m[1], message: m[2].slice(0, 140) };
  }
  return null;
}

// "<time>Z done in 0.3 min: 1582 functions, 79501 instructions" / "<time>Z running 0.1 min, java 0.5 GB RAM, ..."
export function parseProgress(line) {
  const m = /^\S+ \S+Z\s+(done|running)\b\s*(.*)$/.exec(line || '');
  if (!m) return null;
  return { state: m[1], text: m[2].replace(/;?\s*log:.*$/, '').trim() };
}

export function parse(stdout, options, ctx) {
  const procs = ctx.shared[PROCS_ID] || [];
  const projects = parseProjects(stdout);
  const match = compile(options.processMatch || 'AnalyzeHeadless', 'processMatch');
  const recent = (options.recentMinutes ?? 60) * 60;
  const runs = procs.filter((p) => /^javaw?$/.test(p.base) && match.test(p.cmd));
  const jobs = [];
  const used = new Set();
  for (const p of runs) {
    const cm = /AnalyzeHeadless\s+(?:"[^"]+"|\S+)\s+(?:"([^"]+)"|(\S+))/.exec(p.cmd);
    const name = cm ? cm[1] || cm[2] : '';
    const proj = projects.find((x) => x.name === name);
    if (proj) used.add(proj.name);
    const info = proj && lastInfo(proj.lines);
    const imp = /-import\s+(?:"([^"]+)"|(\S+))/.exec(p.cmd);
    const prog = proj && parseProgress(proj.progress);
    jobs.push({
      id: `ghidra-${p.pid}`,
      kind: 'analysis',
      label: `Ghidra · ${name || 'headless'}`,
      project: imp ? baseName(imp[1] || imp[2]) : undefined,
      detail: info ? `${info.analyzer} · ${info.message}` : prog && prog.state === 'running' ? prog.text : undefined,
      state: 'running',
      elapsedSec: p.elapsedSec,
      cpu: p.cpuPct,
      rssBytes: p.rssBytes,
      quietSec: proj ? proj.ageSec : undefined,
    });
  }
  for (const proj of projects) {
    if (used.has(proj.name) || !recent || proj.ageSec > recent) continue;
    const prog = parseProgress(proj.progress);
    const finished = prog ? prog.state === 'done' : proj.lines.some((l) => /REPORT: Import succeeded|Analysis succeeded/.test(l));
    if (!finished) continue;
    jobs.push({
      id: `ghidra-done-${proj.name}`,
      kind: 'analysis',
      label: `Ghidra · ${proj.name}`,
      detail: prog ? prog.text : 'finished',
      state: 'done',
      finishedAgoSec: proj.ageSec,
    });
  }
  return { jobs };
}
