// Step progress read from a log file: "step N of M" for the running jobs of a project, from a log whose lines mark each step.
//
// It sends no job of its own. It reads the newest files that match `path` (last 10 lines, the lines that start a step, a
// count of step and finished-step lines, the last "total" line) and hands the result to the running jobs of the same project
// (the `processes` jobs, by their project label): they show the bar. Nothing is written.
//
// Options:
//   path        (required) the log file; `*` matches within a folder or file name, so one entry covers every worktree:
//               "E:\\work\\app*\\target\\dev\\checks.log". `~` is the home folder.
//   project     { match, label, projectId?, worktree? }: a pattern for the file's path (named groups) and the project label made from
//               it, the same shape as the `processes` option `projectPatterns`. With `projectId` the annotation only reaches jobs
//               of that project (same `projectId` and same label). Default: the folder above a `target` folder in the path
//               (`E:\\work\\app\\target\\dev\\checks.log` -> `app`), else the name of the file's folder. With `*` in `path` every
//               matching file should get its own project label: of the files that share one, only the newest is shown.
//   jobMatch    a pattern for the job's "label detail" text: only matching jobs get the progress (default: every running
//               job of the project).
//   step        lines that start a step (default "^=== "). The title is the named group (?<title>...) or the text after the match.
//   stepDone    lines that end a step (for example "^(PASS|FAIL):"); without it a step counts as done when the next one starts.
//   total       a line that states the number of steps, with the number as first group or (?<total>...): then the bar is exact.
//   activeMinutes  a log not written for this long is not shown (default 60).
//
// The patterns also run in `grep -E` (macOS, Linux) and `Select-String` (Windows), so they use plain groups and [0-9], not (?:...)
// or \d; the named groups are only read here. Without `total`, the number of steps of the longest finished log of any project
// is the estimate (labelled "~"): a log that has been idle for 2 minutes is a finished run. A log older than `activeMinutes` is
// only counted (one grep), not read for steps and tail.

import { compile, test, fill } from '../src/template.mjs';
import { checkProjectFields } from '../src/ids.mjs';

export const id = 'progress-log';
export const title = 'Step progress from logs';
export const os = ['windows', 'macos', 'linux'];
export const intervalMs = 4000;

const FILES_SHOWN = 12;
const IDLE_SEC = 120;
// The project of a file when the options name no pattern: the folder above a "target" folder, else the file's own folder.
const DEFAULT_PROJECTS = [
  { match: '(?<project>[^\\\\/]+)[\\\\/]target[\\\\/]', label: '{project}' },
  { match: '(?<project>[^\\\\/]+)[\\\\/][^\\\\/]*$', label: '{project}' },
];

// Escapes grep -E and Select-String read differently from JS: \d \s \w \b, \t \n (and the like), \xNN \uNNNN, \cX, \p{..}, \k<..> and
// back-references (\1, \0).
const DIALECT_ESCAPES = 'dDsSwWbBtnrfv0123456789xuUcpPk';

// A pattern the shell tools and JS read the same way.
function checkShared(pattern, what) {
  compile(pattern, what);
  const plain = pattern.replace(/\(\?<(?:title|total|project)>/g, '(');
  if (/\(\?/.test(plain)) throw new TypeError(`${what}: use plain groups and [0-9] (no "(?:" or lookarounds): the pattern also runs in grep and Select-String`);
  for (const m of plain.matchAll(/\\(.)/gs)) {
    if (DIALECT_ESCAPES.includes(m[1])) throw new TypeError(`${what}: use plain groups and [0-9], no "\\${m[1]}" ("\\d", "\\s", "\\w", "\\b", "\\t", "\\n", "\\x..", back-references): the pattern also runs in grep and Select-String`);
  }
}

export function validate(options) {
  const errors = [];
  if (typeof options.path !== 'string' || !options.path) errors.push('path is required');
  else if (/[\[\]?]/.test(options.path)) errors.push('path may use * only (no ? or [ ])');
  for (const key of ['step', 'stepDone', 'total']) {
    if (options[key] === undefined) continue;
    try {
      checkShared(options[key], key);
    } catch (err) {
      errors.push(err.message);
    }
  }
  try {
    compile(options.jobMatch, 'jobMatch');
    if (options.project) {
      compile(options.project.match, 'project.match');
      if (typeof options.project.label !== 'string') errors.push('project.label is required');
      checkProjectFields(options.project, 'project');
    }
  } catch (err) {
    errors.push(err.message);
  }
  if (options.activeMinutes !== undefined && !(Number.isFinite(options.activeMinutes) && options.activeMinutes > 0)) errors.push('activeMinutes must be a positive number');
  return errors;
}

export function script(osName, options, h) {
  const step = h.quote(osName, options.step || '^=== ');
  const done = options.stepDone ? h.quote(osName, options.stepDone) : null;
  const total = options.total ? h.quote(osName, options.total) : null;
  const glob = h.globArg(osName, options.path);
  const activeSec = Math.round((options.activeMinutes ?? 60) * 60);
  // A log not written for `activeMinutes` is only counted: the count of a finished run still serves as the estimate for others.
  if (osName === 'windows') {
    return `
$now = Get-Date
Get-ChildItem -Path ${glob} -File -ErrorAction SilentlyContinue | Sort-Object LastWriteTime -Descending | Select-Object -First ${FILES_SHOWN} | ForEach-Object {
$f = $_.FullName
$age = [int]($now - $_.LastWriteTime).TotalSeconds
"##file$([char]9)$f$([char]9)$age"
$s = @(Select-String -LiteralPath $f -Pattern ${step} -ErrorAction SilentlyContinue)
'##count'
$s.Count
if ($age -gt ${activeSec}) { return }
'##steps'
$s | Select-Object -Last 40 | ForEach-Object { ">$($_.Line)" }
${done ? `'##donecount'\n@(Select-String -LiteralPath $f -Pattern ${done} -ErrorAction SilentlyContinue).Count` : ''}
${total ? `'##total'\nSelect-String -LiteralPath $f -Pattern ${total} -ErrorAction SilentlyContinue | Select-Object -Last 1 | ForEach-Object { ">$($_.Line)" }` : ''}
'##tail'
Get-Content -LiteralPath $f -Tail 10 -ErrorAction SilentlyContinue | ForEach-Object { ">$_" }
}
`;
  }
  const mtime = osName === 'macos' ? 'stat -f %m' : 'stat -c %Y';
  // "-e <pattern>" and "--": a pattern or a file name that starts with "-" (a log line such as "--- step") is never read as an option.
  return `
now=$(date +%s)
ls -t -- ${glob} 2>/dev/null | head -n ${FILES_SHOWN} | while IFS= read -r f; do
[ -f "$f" ] || continue
mt=$(${mtime} -- "$f" 2>/dev/null)
[ -n "$mt" ] || continue
age=$((now - mt))
printf '##file\\t%s\\t%s\\n' "$f" "$age"
echo '##count'
grep -c -i -E -e ${step} -- "$f" 2>/dev/null
[ "$age" -gt ${activeSec} ] && continue
echo '##steps'
grep -i -E -e ${step} -- "$f" 2>/dev/null | tail -n 40 | sed 's/^/>/'
${done ? `echo '##donecount'\ngrep -c -i -E -e ${done} -- "$f" 2>/dev/null` : ''}
${total ? `echo '##total'\ngrep -i -E -e ${total} -- "$f" 2>/dev/null | tail -n 1 | sed 's/^/>/'` : ''}
echo '##tail'
tail -n 10 -- "$f" 2>/dev/null | sed 's/^/>/'
done
`;
}

// -> [{ path, ageSec, count, doneCount, steps, total, tail }]. Content lines carry ">"; the numbers come from grep -c / .Count.
export function parseFiles(text) {
  const files = [];
  let cur = null;
  let section = '';
  for (const raw of String(text).split('\n')) {
    const line = raw.replace(/\r$/, '');
    if (line.startsWith('>')) {
      const data = line.slice(1);
      if (!cur || !data.trim()) continue;
      if (section === 'steps') cur.steps.push(data);
      else if (section === 'total') cur.total = data;
      else if (section === 'tail') cur.tail.push(data);
      continue;
    }
    const m = /^##file\t(.+)\t(-?\d+)$/.exec(line);
    if (m) {
      cur = { path: m[1], ageSec: Math.max(0, Number(m[2])), count: 0, doneCount: undefined, steps: [], total: '', tail: [] };
      files.push(cur);
      section = '';
      continue;
    }
    const s = /^##(count|steps|donecount|total|tail)$/.exec(line);
    if (s) section = s[1];
    else if (cur && /^\d+$/.test(line.trim())) {
      if (section === 'count') cur.count = Number(line);
      else if (section === 'donecount') cur.doneCount = Number(line);
    }
  }
  return files;
}

// The title of a step line: the named group `title`, else the text after the match.
function stepTitle(re, line) {
  const m = re.exec(line);
  if (!m) return line.trim();
  return (m.groups?.title ?? line.slice(m.index + m[0].length)).trim() || line.trim();
}

// The number a "total" line states: the named group `total`, else the first group, else the first number in the line.
function statedTotal(re, line) {
  const m = line ? re.exec(line) : null;
  if (!m) return undefined;
  const n = Number(m.groups?.total ?? m[1] ?? /\d+/.exec(line)?.[0]);
  return n > 0 ? n : undefined;
}

export function parse(stdout, options, ctx) {
  const files = parseFiles(stdout);
  const memory = ctx.memory || {};
  const stepRe = compile(options.step || '^=== ', 'step');
  const totalRe = compile(options.total, 'total');
  const projects = (options.project ? [options.project] : DEFAULT_PROJECTS).map((p) => ({ re: compile(p.match, 'project.match'), label: p.label }));
  const projectId = options.project?.projectId;
  const activeSec = (options.activeMinutes ?? 60) * 60;
  const projectOf = (path) => {
    for (const p of projects) {
      const r = test(p.re, path);
      const name = r.ok && p.re ? fill(p.label, r.groups) : '';
      if (name) return name;
    }
    return '';
  };
  // How many steps a whole run has, per project: the count a log reached before it was started again (exact), or, for a log
  // first seen idle (a run that ended before the monitor looked), its count. The biggest value of all projects is the estimate.
  // What a log has reached is kept per file (two worktrees may share a project label and are two different runs).
  memory.finals ||= new Map();
  memory.reached ||= new Map();
  const named = files.map((f) => ({ ...f, project: projectOf(f.path) }));
  for (const f of named) {
    const reached = memory.reached.get(f.path);
    if (reached !== undefined && f.count < reached) memory.finals.set(f.project, reached);
    else if (reached === undefined && f.ageSec > IDLE_SEC && f.count > 0) memory.finals.set(f.project, Math.max(f.count, memory.finals.get(f.project) || 0));
    memory.reached.set(f.path, f.count);
  }
  for (const map of [memory.finals, memory.reached]) while (map.size > 50) map.delete(map.keys().next().value);
  const longest = Math.max(0, ...memory.finals.values());
  const annotations = [];
  const shown = new Set();
  for (const f of named) {
    if (f.ageSec > activeSec || f.count === 0 || !f.project) continue;
    // The files come newest first: of several that share a project label only the newest is the job's log.
    if (shown.has(f.project)) continue;
    shown.add(f.project);
    const titles = f.steps.map((l) => stepTitle(stepRe, l));
    const stated = totalRe ? statedTotal(totalRe, f.total) : undefined;
    const total = stated ?? (longest >= f.count ? longest : undefined);
    const done = f.doneCount ?? Math.max(0, f.count - 1);
    annotations.push({
      project: f.project,
      projectId,
      jobMatch: options.jobMatch,
      ageSec: f.ageSec,
      progress: {
        done: total ? Math.min(done, total) : done,
        total,
        unit: 'steps',
        estimate: stated === undefined && total !== undefined,
        label: `step ${f.count}${total ? ` of ${stated === undefined ? '~' : ''}${total}` : ''}: ${titles[titles.length - 1] || ''}`.replace(/:\s*$/, ''),
      },
      log: f.tail,
      sections: [{ title: 'Steps', items: titles.slice(-16).map((label, i) => ({ label: `${Math.max(0, f.count - 16) + i + 1}. ${label}`, value: '' })) }],
    });
  }
  return { annotations };
}
