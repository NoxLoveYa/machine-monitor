// The job journal: one JSON file per job in a folder, written by a scheduler (see docs/job-journal.md for the schema and the
// rules for writers). Read-only: the script lists the newest files, prints each one's text and changes nothing.
//
// Options: dir (required; the journal folder on the machine that runs the scheduler),
//          machines (the scheduler's machine names -> the monitor's machine ids; a name that is not listed means the id of the same name),
//          keep (how many finished jobs to show, default 100, at most 200; the jobs that are still live are always shown).
//
// The collector runs on the machine whose clock wrote the times (the origin). It prints that clock's `now` first and converts every
// time by it, so a skewed clock (or another time zone's offset) never shows. On that machine it also checks, against the shared
// process snapshot, whether the process that writes a live entry is still there: `ownerAlive` and `originAlive` (a pid that was
// reused by another process, told by its start time, is not alive). src/journal.mjs links the entries to the process rows.

import { PROCS_ID } from '../src/procs.mjs';
import { ID } from '../src/ids.mjs';
import { SCHEMA, MAX_FILE_BYTES, MAX_KEEP, LIVE_STATES, cleanEntry } from '../src/journal.mjs';

export const id = 'job-journal';
export const title = 'Job journal';
export const os = ['windows', 'macos', 'linux'];
export const uses = ['procs'];
export const intervalMs = 4000;

const DEFAULT_KEEP = 100;
const EXTRA_FILES = 50; // read more files than `keep`: the live entries among them are shown on top of the finished ones
const PID_TOLERANCE_MS = 5000; // a process started this close to the entry's `pidStart` is the entry's process

export function validate(options) {
  const errors = [];
  if (typeof options.dir !== 'string' || !options.dir) errors.push('dir is required (the folder of the journal)');
  if (options.keep !== undefined && !(Number.isInteger(options.keep) && options.keep >= 1 && options.keep <= MAX_KEEP)) errors.push(`keep must be a whole number from 1 to ${MAX_KEEP}`);
  if (options.machines !== undefined) {
    const m = options.machines;
    if (!m || typeof m !== 'object' || Array.isArray(m)) errors.push('machines must be an object such as { "builder": "builder" }');
    else {
      for (const [name, to] of Object.entries(m)) {
        if (!name || name.length > 40) errors.push(`machines: "${name}" is not a machine name (1 to 40 characters)`);
        if (typeof to !== 'string' || !ID.test(to)) errors.push(`machines.${name}: a machine id of the config (lowercase letters, digits, "-" or "_")`);
      }
    }
  }
  return errors;
}

const keepOf = (options) => options.keep ?? DEFAULT_KEEP;

// Lists the newest `keep` + 50 files by name, descending (a scheduler's ids sort by time), and prints for each
//   >name<TAB>the file's text on one line     !big name (over 16 KB)     !read name (could not be read now)
// after `now=<epoch ms>`. A missing folder prints !nodir. A file with a line break is joined into one line.
export function script(osName, options, h) {
  const dir = h.pathArg(osName, options.dir);
  const count = keepOf(options) + EXTRA_FILES;
  if (osName === 'windows') {
    return `
$d = ${dir}
'now=' + [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
if (-not [IO.Directory]::Exists($d)) { '!nodir'; return }
$names = @([IO.Directory]::GetFiles($d, '*.json') | ForEach-Object { [IO.Path]::GetFileName($_) } | Where-Object { $_ -match '^[A-Za-z0-9._-]+\\.json$' })
[Array]::Sort($names, [StringComparer]::Ordinal)
[Array]::Reverse($names)
foreach ($n in ($names | Select-Object -First ${count})) {
try {
$fs = [IO.File]::Open((Join-Path $d $n), 'Open', 'Read', 'ReadWrite,Delete')
try {
if ($fs.Length -gt ${MAX_FILE_BYTES}) { "!big $n" } else { $t = (New-Object IO.StreamReader($fs, [Text.Encoding]::UTF8)).ReadToEnd() -replace '[\\r\\n]+', ' '; ">$n$([char]9)$t" }
} finally { $fs.Dispose() }
} catch { "!read $n" }
}
`;
  }
  return `
d=${dir}
echo "now=$(date +%s)000"
cd "$d" 2>/dev/null || { echo '!nodir'; exit 0; }
LC_ALL=C ls -1r | grep -E '^[A-Za-z0-9._-]+\\.json$' | head -n ${count} | awk -v max=${MAX_FILE_BYTES} '{ f = $0; line = ""; n = 0; big = 0; while ((r = (getline l < f)) > 0) { n += length(l) + 1; if (n > max) { big = 1; break } line = line l " " } close(f); if (r < 0) print "!read " f; else if (big) print "!big " f; else print ">" f "\\t" line }'
`;
}

// The output of script() -> { now, missing, files: [{ name, text } | { name, failed: true } | { name, big: true }] }
export function parseOutput(stdout) {
  const lines = String(stdout).split('\n');
  const head = /^now=(\d+)$/.exec((lines.shift() ?? '').trim());
  if (!head) throw new Error('unexpected output');
  const out = { now: Number(head[1]), missing: false, files: [] };
  for (const line of lines) {
    if (line === '!nodir') out.missing = true;
    else if (line.startsWith('!big ')) out.files.push({ name: line.slice(5), big: true });
    else if (line.startsWith('!read ')) out.files.push({ name: line.slice(6), failed: true });
    else if (line.startsWith('>')) {
      const tab = line.indexOf('\t');
      if (tab > 1) out.files.push({ name: line.slice(1, tab), text: line.slice(tab + 1).replace(/^﻿/, '').trim() });
    }
  }
  return out;
}

// Is the process an entry names still there? A pid with another start time is a recycled one. `ref` has its start in the monitor's clock.
function alive(ref, byPid, at) {
  if (!ref || ref.pid === undefined) return undefined;
  const p = byPid.get(ref.pid);
  if (!p) return false;
  return ref.pidStart === undefined || Math.abs(at - ref.pidStart - p.elapsedSec * 1000) < PID_TOLERANCE_MS;
}

export function parse(stdout, options, ctx) {
  const { now, missing, files } = parseOutput(stdout);
  const keep = keepOf(options);
  const names = options.machines || {};
  const conv = { time: (t) => ctx.now - Math.round(now - t), machine: (name) => (Object.hasOwn(names, name) ? names[name] : name) };
  const memory = ctx.memory ?? {};
  const seen = memory.seen ?? new Map(); // file name -> the last good parsed file: a file that cannot be read now keeps its last copy
  memory.seen = new Map();
  const skipped = { unknownSchema: 0, bad: 0, big: 0 };
  const entries = [];
  for (const f of files) {
    if (f.big) {
      skipped.big++;
      continue;
    }
    let raw;
    if (f.failed || !f.text) {
      raw = seen.get(f.name); // held for a moment, or empty while it is replaced
      if (!raw) continue;
    } else {
      try {
        raw = JSON.parse(f.text);
      } catch {
        skipped.bad++;
        continue;
      }
      if (raw && typeof raw === 'object' && !Array.isArray(raw) && raw.schema !== SCHEMA) {
        skipped.unknownSchema++;
        continue;
      }
    }
    const entry = cleanEntry(raw, conv);
    if (!entry || `${entry.id}.json` !== f.name) {
      skipped.bad++;
      continue;
    }
    memory.seen.set(f.name, raw);
    entries.push(entry);
  }
  const procs = ctx.shared[PROCS_ID];
  const byPid = procs?.length ? new Map(procs.map((p) => [p.pid, p])) : null;
  if (byPid) {
    for (const e of entries) {
      if (!LIVE_STATES.has(e.state)) continue;
      e.originAlive = alive(e.origin, byPid, ctx.now);
      e.ownerAlive = alive(e.owner, byPid, ctx.now);
    }
  }
  // The live entries, and the newest `keep` finished ones (by their end).
  const finished = entries.filter((e) => !LIVE_STATES.has(e.state)).sort((a, b) => (b.times.ended ?? b.updated ?? 0) - (a.times.ended ?? a.updated ?? 0)).slice(0, keep);
  const shown = new Set(finished);
  const result = { journal: { origin: ctx.machine, entries: entries.filter((e) => LIVE_STATES.has(e.state) || shown.has(e)), skipped } };
  const total = skipped.unknownSchema + skipped.bad + skipped.big;
  if (missing || total) {
    result.notes = [{
      id: 'job-journal',
      label: 'Job journal',
      value: missing ? 'folder not found' : `${total} file${total === 1 ? '' : 's'} skipped`,
      detail: missing ? undefined : [['unknown schema', skipped.unknownSchema], ['unreadable', skipped.bad], ['over 16 KB', skipped.big]].filter(([, n]) => n).map(([what, n]) => `${n} ${what}`).join(', '),
      tone: 'orange',
    }];
  }
  return result;
}
