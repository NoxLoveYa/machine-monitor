// Build and test processes. Reads the shared process snapshot; sends no script of its own.
//
// Options (all optional):
//   rules:            [{ name?, path?, cmd?, kind?, label? }]  the first rule that matches decides. name / path / cmd are patterns
//                     (case-insensitive) for the process name without ".exe", the executable path and the command line; every
//                     pattern given must match. Named groups ((?<sub>...)) can be used in label as {sub} or {sub|fallback}.
//                     Also available in label: {name} {exe} {pid}.
//   projectPatterns:  [{ match, label }]  tried on the path and command line of the job's processes; names the project column.
//   viaPatterns:      [pattern]  tried on the command line of the parents (script runners only); shown as "via <name>".
//   ignoreChildren:   [name]  processes that are not counted as children of a job.
//   groupChildren:    false to show every matching process as its own row.
//   targetDirs:       [path]  cargo target folders (`*` allowed, e.g. "E:\work\app*\target\dev") whose fingerprint folders are read while
//                     cargo or rustc runs, so a cargo job can show "N units rebuilt so far" and, once the same command has run
//                     before, a bar. Without it a cargo job still shows what it is compiling, but no unit count.
//
// A cargo job (cargo, or anything that runs rustc) also shows: the cargo command, the crates the rustc processes build (longest
// first), the linker, build scripts and test binaries running, the profile and target folder, CPU and memory of the whole tree,
// and the peak memory across polls.

import { PROCS_ID, buildTree } from '../src/procs.mjs';
import { compile, test, fill } from '../src/template.mjs';
import { processFacts, trackPeaks, stat } from '../src/jobinfo.mjs';
import { cargoFacts, unitsSince, parseBuckets, sameDir, BUCKET_SEC } from '../src/cargo.mjs';

export const id = 'processes';
export const title = 'Builds and tests';
export const os = ['windows', 'macos', 'linux'];
export const uses = ['procs'];

export const defaults = {
  rules: [
    { name: '^cargo$', cmd: 'cargo(?:\\.exe)?"?\\s+(?:\\+\\S+\\s+)?(?<sub>test|nextest|bench)\\b', kind: 'test', label: 'cargo {sub}' },
    { name: '^cargo$', cmd: 'cargo(?:\\.exe)?"?\\s+(?:\\+\\S+\\s+)?(?<sub>[a-z][\\w-]*)', kind: 'build', label: 'cargo {sub}' },
    { name: '^cargo$', kind: 'build', label: 'cargo' },
    { name: '^(?:rustc|clippy-driver|rustfmt|rustdoc|link|lld-link|cl|ld|cc|clang|gcc|g\\+\\+|ninja|make|cmake|msbuild)$', kind: 'build', label: '{name}' },
    { path: '[\\\\/]target[\\\\/]', kind: 'test', label: '{exe}' },
  ],
  projectPatterns: [{ match: '(?<project>[^\\\\/\\s"=]+)[\\\\/]target[\\\\/]', label: '{project}' }],
  viaPatterns: ['(?<via>[\\w.-]+\\.(?:ps1|sh|cmd|bat))'],
  ignoreChildren: ['conhost', 'cmd'], // names are compared without ".exe"
};

const RUNNERS = /^(?:pwsh|powershell|bash|sh|zsh|cmd|node)$/;

function compileRules(options) {
  const o = { ...defaults, ...options };
  return {
    rules: o.rules.map((r, i) => ({
      name: compile(r.name, `rules[${i}].name`), path: compile(r.path, `rules[${i}].path`), cmd: compile(r.cmd, `rules[${i}].cmd`),
      kind: r.kind || 'process', label: r.label || '{name}',
    })),
    projects: o.projectPatterns.map((p, i) => ({ re: compile(p.match, `projectPatterns[${i}].match`), label: p.label || '{project}' })),
    via: o.viaPatterns.map((p, i) => compile(p, `viaPatterns[${i}]`)),
    ignore: new Set(o.ignoreChildren.map((n) => String(n).toLowerCase().replace(/\.exe$/, ''))),
    group: o.groupChildren !== false,
  };
}

export function validate(options) {
  const errors = [];
  try {
    compileRules(options);
  } catch (err) {
    errors.push(err.message);
  }
  for (const key of ['rules', 'projectPatterns', 'viaPatterns', 'ignoreChildren', 'targetDirs']) {
    if (options[key] !== undefined && !Array.isArray(options[key])) errors.push(`${key} must be a list`);
  }
  for (const d of Array.isArray(options.targetDirs) ? options.targetDirs : []) {
    if (typeof d !== 'string' || !d || /[?[\]\r\n\0]/.test(d)) errors.push('targetDirs: each entry is a folder name that may use * only');
  }
  return errors;
}

// Without `targetDirs` this sends no script. With it, while a cargo or rustc process runs, the script prints per profile folder of
// each target dir the ages of the units cargo wrote (10-second buckets): see unitsSince in src/cargo.mjs.
export function script(osName, options, h) {
  const dirs = options.targetDirs;
  if (!Array.isArray(dirs) || !dirs.length) return '';
  const globs = dirs.map((d) => h.globArg(osName, d));
  if (osName === 'windows') {
    return `
if (-not (Get-Process -Name cargo,rustc -ErrorAction SilentlyContinue)) { return }
$cnow = [DateTime]::UtcNow
$tds = @(${globs.map((g) => `Get-Item -Path ${g} -ErrorAction SilentlyContinue`).join('; ')}) | Where-Object { $_.PSIsContainer }
foreach ($td in $tds) {
$profs = foreach ($c in [IO.Directory]::GetDirectories($td.FullName)) { if ([IO.Directory]::Exists((Join-Path $c 'build')) -or [IO.Directory]::Exists((Join-Path $c '.fingerprint'))) { $c } else { [IO.Directory]::GetDirectories($c) } }
foreach ($prof in $profs) {
$units = [Collections.Generic.List[string]]::new()
$fp = Join-Path $prof '.fingerprint'
if ([IO.Directory]::Exists($fp)) { $units.AddRange([IO.Directory]::GetDirectories($fp)) }
$bd = Join-Path $prof 'build'
if ([IO.Directory]::Exists($bd)) { foreach ($pk in [IO.Directory]::GetDirectories($bd)) { foreach ($u in [IO.Directory]::GetDirectories($pk)) { $f = Join-Path $u 'fingerprint'; if ([IO.Directory]::Exists($f)) { $units.Add($f) } } } }
if ($units.Count -eq 0) { continue }
$hist = @{}
foreach ($u in $units) { $a = [int][Math]::Floor(($cnow - [IO.Directory]::GetLastWriteTimeUtc($u)).TotalSeconds / ${BUCKET_SEC}); if ($a -lt 0) { $a = 0 }; if ($a -lt 8640) { $hist[$a] = 1 + $hist[$a] } }
"##units$([char]9)$($td.FullName)$([char]9)$($prof.Substring($td.FullName.TrimEnd('\\').Length + 1))"
($hist.GetEnumerator() | ForEach-Object { "$($_.Key):$($_.Value)" }) -join ' '
}
}
`;
  }
  const stat = osName === 'macos' ? 'stat -f %m' : 'stat -c %Y';
  return `
pgrep -x cargo >/dev/null 2>&1 || pgrep -x rustc >/dev/null 2>&1 || exit 0
now=$(date +%s)
for td in ${globs.join(' ')}; do
[ -d "$td" ] || continue
for prof in "$td"/*/ "$td"/*/*/; do
prof=\${prof%/}
{ [ -d "$prof/.fingerprint" ] && find "$prof/.fingerprint" -mindepth 1 -maxdepth 1 -type d -exec ${stat} {} + 2>/dev/null; [ -d "$prof/build" ] && find "$prof/build" -mindepth 3 -maxdepth 3 -type d -name fingerprint -exec ${stat} {} + 2>/dev/null; } | awk -v now="$now" -v td="$td" -v prof="$prof" '{ a = int((now - $1) / ${BUCKET_SEC}); if (a < 0) a = 0; if (a < 8640) c[a]++; n++ } END { if (n > 0) { printf "##units\\t%s\\t%s\\n", td, substr(prof, length(td) + 2); for (k in c) printf "%d:%d ", k, c[k]; printf "\\n" } }'
done
done
`;
}

// The script's output -> [{ dir, buckets }], dir being "<target dir>/<profile folder>" with forward slashes.
export function parseUnits(text) {
  const out = [];
  let cur = null;
  for (const raw of String(text).split('\n')) {
    const line = raw.replace(/\r$/, '');
    const m = /^##units\t(.+)\t([^\t]+)$/.exec(line);
    if (m) {
      cur = { dir: `${m[1].replace(/\\/g, '/').replace(/\/+$/, '')}/${m[2]}`, buckets: new Map() };
      out.push(cur);
    } else if (cur && /^\d+:\d+/.test(line.trim())) {
      cur.buckets = parseBuckets(line);
      cur = null;
    }
  }
  return out;
}

// Exported for tests. The patterns run cheapest first (name, then path, then the long command line) and stop at the first miss.
export function matchRule(rules, p) {
  const exeName = p.exe ? p.exe.split(/[\\/]/).pop().replace(/\.[^.]+$/, '') : p.base;
  for (const r of rules) {
    if (!r.name && !r.path && !r.cmd) continue;
    const a = test(r.name, p.base);
    if (!a.ok) continue;
    const b = test(r.path, p.exe);
    if (!b.ok) continue;
    const c = test(r.cmd, p.cmd);
    if (!c.ok) continue;
    const vars = { name: p.base, exe: exeName, pid: p.pid, ...a.groups, ...b.groups, ...c.groups };
    return { kind: r.kind, label: fill(r.label, vars) };
  }
  return null;
}

// How far a cargo build is, honestly: the units cargo rebuilt since the job started (from the target dir) against the number the
// previous run of the same command rebuilt, which the monitor remembers. Without that earlier run only the count is shown; there is no bar.
function cargoProgress(facts, job, p, units, memory) {
  const dir = facts.profileDir || memory.dirs.get(job.id);
  if (!dir || !facts.cargo) return null;
  memory.dirs.set(job.id, dir);
  const entry = units.find((u) => sameDir(u.dir, dir));
  if (!entry) return null;
  const done = unitsSince(entry.buckets, p.elapsedSec);
  const c = facts.cargo;
  const key = [job.project || '', c.sub, c.packages.join(','), c.flags.join(' '), facts.profile || ''].join('|');
  memory.live.set(job.id, { key, reached: Math.max(done, memory.live.get(job.id)?.reached || 0) });
  const previous = memory.previous.get(key);
  const stats = [stat('Units rebuilt so far', done, 'number')];
  if (!(previous > 0)) return { stats, progress: done > 0 ? { label: `${done} units rebuilt so far (no earlier run of this command to compare with)` } : undefined };
  const rate = done >= 5 && p.elapsedSec >= 20 ? p.elapsedSec / done : undefined;
  return {
    stats: [...stats, stat('Units the last run rebuilt', previous, 'number')],
    progress: {
      done: Math.min(done, previous),
      total: previous,
      unit: 'units',
      estimate: true,
      label: `${done} of ~${previous} units · estimate from the last run of this command`,
      etaSeconds: rate && done < previous ? Math.round(rate * (previous - done)) : undefined,
    },
  };
}

// Jobs that vanished: what they rebuilt is what the next run of the same command is compared with.
function settleBuilds(memory, jobs) {
  const ids = new Set(jobs.map((j) => j.id));
  for (const [id, live] of memory.live) {
    if (ids.has(id)) continue;
    if (live.reached > 0) memory.previous.set(live.key, live.reached);
    memory.live.delete(id);
    memory.dirs.delete(id);
  }
  while (memory.previous.size > 50) memory.previous.delete(memory.previous.keys().next().value);
}

export function parse(stdout, options, ctx) {
  const procs = ctx.shared[PROCS_ID];
  if (!procs) throw new Error('no process snapshot');
  const memory = ctx.memory || {};
  memory.units ||= { live: new Map(), previous: new Map(), dirs: new Map() };
  const units = parseUnits(stdout);
  const cfg = compileRules(options);
  const tree = buildTree(procs);
  const matched = new Map();
  for (const p of procs) {
    const m = matchRule(cfg.rules, p);
    if (m) matched.set(p.pid, m);
  }
  const hasMatchedAncestor = (p) => tree.ancestors(p).some((a) => matched.has(a.pid));
  const jobs = [];
  for (const p of procs) {
    const m = matched.get(p.pid);
    if (!m || (cfg.group && hasMatchedAncestor(p))) continue;
    const members = cfg.group ? tree.descendants(p) : [];
    const children = members.filter((c) => !cfg.ignore.has(c.base));
    const all = [p, ...members];
    let project = '';
    for (const pp of cfg.projects) {
      for (const q of all) {
        const r = test(pp.re, `${q.exe} ${q.cmd}`);
        if (r.ok && pp.re) {
          project = fill(pp.label, r.groups);
          break;
        }
      }
      if (project) break;
    }
    let via = '';
    for (const a of tree.ancestors(p)) {
      if (!RUNNERS.test(a.base)) continue;
      for (const re of cfg.via) {
        const r = test(re, a.cmd);
        if (r.ok && r.groups.via) via = r.groups.via;
      }
      if (via) break;
    }
    const job = {
      id: `proc-${p.pid}`,
      kind: m.kind,
      label: m.label,
      project: project || undefined,
      detail: via ? `via ${via}` : undefined,
      state: 'running',
      elapsedSec: p.elapsedSec,
      cpu: all.reduce((s, q) => s + (q.cpuPct || 0), 0),
      rssBytes: all.reduce((s, q) => s + q.rssBytes, 0),
      children: children.length,
    };
    const base = processFacts(p, members, ctx.now);
    const facts = cargoFacts(p, members);
    if (facts) {
      const build = cargoProgress(facts, job, p, units, memory.units);
      job.stats = [...(build?.stats || []), ...facts.stats, ...base.stats];
      job.sections = [...facts.sections, ...base.sections];
      job.progress = build?.progress;
      if (facts.cargo?.sub) job.summary = [facts.cargo.sub, ...facts.cargo.packages.map((x) => `-p ${x}`), facts.profile].filter(Boolean).join(' · ');
    } else {
      job.stats = base.stats;
      job.sections = base.sections;
    }
    jobs.push(job);
  }
  jobs.sort((a, b) => b.elapsedSec - a.elapsedSec);
  settleBuilds(memory.units, jobs);
  return { jobs: trackPeaks(memory, jobs) };
}
