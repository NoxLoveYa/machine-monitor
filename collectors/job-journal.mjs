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
// reused by another process, told by its start time, is not alive; with no start time or one that is no time of the last year, or for
// an entry of another origin machine, there is no answer: a note on the machine says which). A poll whose process section did not complete
// keeps the last answers for one poll. The check uses the snapshot's own clock, not this section's. src/journal.mjs links the entries
// to the rows.

import { PROCS_ID, PROCS_NOW } from '../src/procs.mjs';
import { ID } from '../src/ids.mjs';
import { SCHEMA, MAX_FILE_BYTES, MAX_KEEP, LIVE_STATES, cleanEntry, hasUnknownState } from '../src/journal.mjs';
import { MAX_SNAPSHOT_BYTES, cleanSnapshot } from '../src/queuestate.mjs';

export const id = 'job-journal';
export const title = 'Job journal';
export const os = ['windows', 'macos', 'linux'];
export const uses = ['procs'];
export const intervalMs = 4000;

const DEFAULT_KEEP = 100;
const EXTRA_FILES = 50; // read more files than `keep`: the live entries among them are shown on top of the finished ones
const PID_TOLERANCE_MS = 5000; // a process started this close to the entry's `pidStart` is the entry's process
const OUTPUT_BYTES = 512 * 1024; // the script stops printing after this much (`!more`)
const HEADER_BYTES = 64; // of that, kept for the `now=` line and the `!more` line
const TIME_MS = 1500; // Windows: the script stops reading files after this long
const TIME_SECONDS = 2; // POSIX: the awk that reads the files is ended by `timeout` after this long, where there is a `timeout`
const EMPTY_POLLS = 2; // a file that is empty this many polls in a row is a bad file, not one being replaced
const SNAPSHOT_LAG_MS = 30_000; // the journal is read in the same frame, at most this long after the process snapshot
const START_PAST_MS = 365 * 86_400_000; // a `pidStart` older than the snapshot's clock by more than this is not epoch milliseconds (ticks, seconds...)
const START_FUTURE_MS = 86_400_000; // nor is one that far ahead of it
const HOLD_POLLS = 1; // a poll without a complete process snapshot keeps the last liveness answers for this many polls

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
// The read has a budget: after OUTPUT_BYTES of output (or TIME_MS on Windows, TIME_SECONDS under `timeout` on POSIX) it prints
// `!more` and stops; the files it did not reach are not listed. A file over 16 KB is never read in full: Windows checks the
// length of the open file, POSIX asks `find` for the big ones before awk reads anything.
export function script(osName, options, h) {
  const dir = h.pathArg(osName, options.dir);
  const count = keepOf(options) + EXTRA_FILES;
  if (osName === 'windows') {
    return `
$d = ${dir}
'now=' + [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
if (-not [IO.Directory]::Exists($d)) { '!nodir'; return }
$names = @([IO.Directory]::GetFiles($d, '*.json') -replace '^.*[\\\\/]', '')
$names = @($names -cmatch '^[A-Za-z0-9._-]+\\.json$')
$names = @($names -cne 'machines.json')
[Array]::Sort($names, [StringComparer]::Ordinal)
[Array]::Reverse($names)
$sw = [Diagnostics.Stopwatch]::StartNew()
$sent = ${HEADER_BYTES}
try {
$fs = [IO.File]::Open((Join-Path $d 'machines.json'), 'Open', 'Read', 'ReadWrite,Delete')
try {
if ($fs.Length -le ${MAX_SNAPSHOT_BYTES}) { $t = (New-Object IO.StreamReader($fs, [Text.Encoding]::UTF8)).ReadToEnd() -replace '[\\r\\n]+', ' '; '@machines' + [char]9 + $t; $sent += [Text.Encoding]::UTF8.GetByteCount($t) + 12 }
} finally { $fs.Dispose() }
} catch { }
foreach ($n in ($names | Select-Object -First ${count})) {
if ($sw.ElapsedMilliseconds -gt ${TIME_MS}) { '!more'; break }
try {
$fs = [IO.File]::Open((Join-Path $d $n), 'Open', 'Read', 'ReadWrite,Delete')
try {
if ($fs.Length -gt ${MAX_FILE_BYTES}) { $out = "!big $n" } else { $t = (New-Object IO.StreamReader($fs, [Text.Encoding]::UTF8)).ReadToEnd() -replace '[\\r\\n]+', ' '; $out = ">$n$([char]9)$t" }
} finally { $fs.Dispose() }
} catch { $out = "!read $n" }
$sent += [Text.Encoding]::UTF8.GetByteCount($out) + 1
if ($sent -gt ${OUTPUT_BYTES}) { '!more'; break }
$out
}
`;
  }
  // One stream into awk: "B name" for each file over the limit (found by size, not read), then "N name" for the newest names.
  return `
d=${dir}
echo "now=$(date +%s)000"
cd "$d" 2>/dev/null || { echo '!nodir'; exit 0; }
LC_ALL=C; export LC_ALL
if [ -f machines.json ] && [ "$(wc -c < machines.json)" -le ${MAX_SNAPSHOT_BYTES} ]; then printf '@machines\\t%s\\n' "$(tr '\\r\\n' '  ' < machines.json)"; fi
mm_awk() {
if timeout -k 1 1 true >/dev/null 2>&1; then timeout -k 1 ${TIME_SECONDS} awk "$@"
elif command -v timeout >/dev/null 2>&1 && timeout -t 1 true >/dev/null 2>&1; then timeout -t ${TIME_SECONDS} awk "$@"
else awk "$@"
fi
}
{ find -L . -maxdepth 1 -type f -name '*.json' -size +${MAX_FILE_BYTES}c 2>/dev/null | sed 's|^\\./|B |'; ls -1r | grep -E '^[A-Za-z0-9._-]+\\.json$' | grep -vx 'machines\\.json' | head -n ${count} | sed 's/^/N /'; } | mm_awk -v max=${MAX_FILE_BYTES} -v cap=${OUTPUT_BYTES} -v total=${HEADER_BYTES} '$1 == "B" { big[$2] = 1; next } $1 == "N" { f = $2; if (f in big) out = "!big " f; else { line = ""; n = 0; big1 = 0; while ((r = (getline l < f)) > 0) { n += length(l) + 1; if (n > max) { big1 = 1; break } line = line l " " } close(f); if (r < 0) out = "!read " f; else if (big1) out = "!big " f; else out = ">" f "\\t" line } if (total + length(out) + 1 > cap) { print "!more"; fflush(); exit } total += length(out) + 1; print out; fflush() }'
rc=$?
if [ "$rc" = 124 ] || [ "$rc" = 137 ]; then echo '!more'; fi
`;
}

// The output of script() -> { now, missing, more, files: [{ name, text } | { name, failed: true } | { name, big: true }] }
// `more`: the script stopped at its budget, so the files after the last one are not listed.
export function parseOutput(stdout) {
  const lines = String(stdout).split('\n');
  const head = /^now=(\d+)$/.exec((lines.shift() ?? '').trim());
  if (!head) throw new Error('unexpected output');
  const out = { now: Number(head[1]), missing: false, more: false, files: [], machines: undefined };
  for (const line of lines) {
    if (line.startsWith('@machines\t')) out.machines = line.slice(10).replace(/^﻿/, '').trim();
    else if (line === '!nodir') out.missing = true;
    else if (line === '!more') out.more = true;
    else if (line.startsWith('!big ')) out.files.push({ name: line.slice(5), big: true });
    else if (line.startsWith('!read ')) out.files.push({ name: line.slice(6), failed: true });
    else if (line.startsWith('>')) {
      const tab = line.indexOf('\t');
      if (tab > 1) out.files.push({ name: line.slice(1, tab), text: line.slice(tab + 1).replace(/^﻿/, '').trim() });
    }
  }
  return out;
}

// A `pidStart` that cannot be a start time by the snapshot's clock (a writer that put in ticks, a FileTime or seconds) is wrong data:
// compared to the real start it would read "gone" for every live entry.
function badStart(ref, procsNow, shift) {
  if (!ref || ref.pid === undefined || ref.pidStart === undefined) return false;
  const t = ref.pidStart - shift;
  return !(t > procsNow - START_PAST_MS && t < procsNow + START_FUTURE_MS);
}

// Is the process an entry names still there (undefined: it cannot be told)? A pid with another start time is a recycled one.
// `procsNow` is the clock the snapshot printed and `p.elapsedSec` was measured by, so `procsNow - elapsed` is when the process started
// by the origin's clock; `ref.pidStart` is converted to the monitor's clock and `shift` brings it back (the time of the journal
// section, which is read a moment after the snapshot, never enters). A start time the entry does not give is no proof of anything.
function alive(ref, byPid, procsNow, shift) {
  if (!ref || ref.pid === undefined || ref.pidStart === undefined || badStart(ref, procsNow, shift)) return undefined;
  const p = byPid.get(ref.pid);
  if (!p) {
    // A process that started after the snapshot was taken is not in it, and its entry is already on disk when the journal is read a
    // moment later in the same frame: that is "not seen yet", not "gone". The next snapshot tells.
    const started = ref.pidStart - shift;
    return started >= procsNow - PID_TOLERANCE_MS && started <= procsNow + SNAPSHOT_LAG_MS ? undefined : false;
  }
  return Math.abs(procsNow - p.elapsedSec * 1000 - (ref.pidStart - shift)) < PID_TOLERANCE_MS;
}

// The text of machines.json -> the cleaned snapshot, or null when it is not JSON of schema mq-machines/1.
function snapshotOf(text, nameToId) {
  try {
    return cleanSnapshot(JSON.parse(text), nameToId);
  } catch {
    return null;
  }
}

export function parse(stdout, options, ctx) {
  const { now, missing, more, files, machines } = parseOutput(stdout);
  const keep = keepOf(options);
  const names = options.machines || {};
  const conv = { time: (t) => ctx.now - Math.round(now - t), machine: (name) => (Object.hasOwn(names, name) ? names[name] : name) };
  const memory = ctx.memory ?? {};
  const seen = memory.seen ?? new Map(); // file name -> the last good parsed file: a file that cannot be read now keeps its last copy
  const wasEmpty = memory.empty ?? new Map(); // file name -> polls in a row it was empty
  memory.seen = new Map();
  memory.empty = new Map();
  const skipped = { unknownSchema: 0, bad: 0, big: 0, more: more ? 1 : 0 };
  const entries = [];
  for (const f of files) {
    if (f.big) {
      skipped.big++;
      continue;
    }
    let raw;
    if (f.failed || !f.text) {
      if (!f.failed) {
        // A file is empty for a moment while it is replaced by a writer that does not swap whole files; one that stays empty is broken.
        const polls = (wasEmpty.get(f.name) ?? 0) + 1;
        memory.empty.set(f.name, polls);
        if (polls >= EMPTY_POLLS) {
          skipped.bad++;
          continue;
        }
      }
      raw = seen.get(f.name); // held for a moment
      if (!raw) continue;
    } else {
      try {
        raw = JSON.parse(f.text);
      } catch {
        skipped.bad++;
        continue;
      }
      if (raw && typeof raw === 'object' && !Array.isArray(raw) && (raw.schema !== SCHEMA || hasUnknownState(raw))) {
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
  const procsNow = ctx.shared[PROCS_NOW];
  const byPid = procs?.length && procsNow !== undefined ? new Map(procs.map((p) => [p.pid, p])) : null;
  // Only this machine's own processes can be looked up in its snapshot: an entry of another origin says nothing here, and says so.
  const mine = (e) => LIVE_STATES.has(e.state) && e.origin.machine === ctx.machine;
  const foreign = new Map(); // origin name -> live entries that name it
  for (const e of entries) if (LIVE_STATES.has(e.state) && !mine(e)) foreign.set(e.origin.machine, (foreign.get(e.origin.machine) ?? 0) + 1);
  let wrongStart = 0; // live entries whose `pidStart` is not a time
  if (byPid) {
    const shift = ctx.now - now; // the origin's clock -> the monitor's clock, as the times were converted
    const answers = new Map();
    for (const e of entries) {
      if (!mine(e)) continue;
      const bad = badStart(e.origin, procsNow, shift) || badStart(e.owner, procsNow, shift);
      e.originAlive = alive(e.origin, byPid, procsNow, shift);
      e.ownerAlive = alive(e.owner, byPid, procsNow, shift);
      if (bad) wrongStart++;
      answers.set(e.id, { originAlive: e.originAlive, ownerAlive: e.ownerAlive, bad });
    }
    memory.liveness = answers;
    memory.held = 0;
  } else if (memory.liveness && (memory.held ?? 0) < HOLD_POLLS) {
    // The process section did not complete in this poll: nothing can be asked, but dropping every answer would unfold the rows and bring
    // the policy warnings back for a poll. The last answers stand for one poll.
    memory.held = (memory.held ?? 0) + 1;
    for (const e of entries) {
      const last = mine(e) && memory.liveness.get(e.id);
      if (!last) continue;
      e.originAlive = last.originAlive;
      e.ownerAlive = last.ownerAlive;
      if (last.bad) wrongStart++;
    }
  }
  // The live entries, and the newest `keep` finished ones (by their end).
  const finished = entries.filter((e) => !LIVE_STATES.has(e.state)).sort((a, b) => (b.times.ended ?? b.updated ?? 0) - (a.times.ended ?? a.updated ?? 0)).slice(0, keep);
  const shown = new Set(finished);
  const result = { journal: { origin: ctx.machine, entries: entries.filter((e) => LIVE_STATES.has(e.state) || shown.has(e)), skipped } };
  // `machines.json` beside the entries (src/queuestate.mjs): absent, unreadable or of another schema, it is left out and nothing changes.
  const queue = machines ? snapshotOf(machines, conv.machine) : null;
  if (queue) result.queueMachines = queue;
  const total = skipped.unknownSchema + skipped.bad + skipped.big + skipped.more;
  const notes = [];
  if (missing || total) {
    notes.push({
      id: 'job-journal',
      label: 'Job journal',
      value: missing ? 'folder not found' : `${total} file${total === 1 ? '' : 's'} skipped`,
      detail: missing ? undefined : [['unknown schema', skipped.unknownSchema], ['unreadable', skipped.bad], ['over 16 KB', skipped.big], ['older ones not read (time or size limit)', skipped.more]].filter(([, n]) => n).map(([what, n]) => `${n} ${what}`).join(', '),
      tone: 'orange',
    });
  }
  // Liveness that cannot be told, and why: without it nothing folds and the policy warnings of the dispatcher's rows stay.
  const plural = (n) => `${n} live entr${n === 1 ? 'y' : 'ies'}`;
  for (const [name, n] of [...foreign].slice(0, 5)) {
    notes.push({ id: 'job-journal-origin', label: 'Job journal', value: `${plural(n)} ${n === 1 ? 'names' : 'name'} origin '${name}', not this machine: map it with \`machines\``, tone: 'orange' });
  }
  if (wrongStart) {
    notes.push({ id: 'job-journal-start', label: 'Job journal', value: `${plural(wrongStart)} ${wrongStart === 1 ? 'has' : 'have'} a pidStart that is not epoch milliseconds of the last year: liveness is not checked`, tone: 'orange' });
  }
  if (notes.length) result.notes = notes;
  return result;
}
