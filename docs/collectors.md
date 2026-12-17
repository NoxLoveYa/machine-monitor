# Writing a collector

A collector is one ES module (`*.mjs`) that knows how to read one kind of information from a machine and turn it into
rows for the page. The built-in ones are in [`collectors/`](../collectors). Yours live anywhere you like: list the folder
in the config under `collectorPaths` and add the collector's `id` to a machine's `collectors`.

A collector is code that runs inside the monitor with your account's rights. Only load collectors you have read.

## The module

```js
export const id = 'load-average';          // lowercase letters, digits, "-"; unique across all loaded collectors
export const title = 'Load average';       // for messages
export const os = ['macos', 'linux'];      // where it works: "windows", "macos", "linux"

export const uses = ['procs'];             // optional: ask for the shared process snapshot (see below)
export const intervalMs = 4000;            // optional: run at most this often (the last result is kept in between)

export function validate(options, os) { return []; }                // optional: list of problems with the options
export function script(os, options, helpers) { return 'uptime'; }   // optional: the command to run on the machine
export function parse(stdout, options, ctx) { return { notes: [] }; }
```

Only `id`, `title`, `os` and `parse` are required. A module that is invalid, or whose id is already taken, is reported
when the config is loaded and nothing starts. See [`examples/collectors/load-average.mjs`](../examples/collectors/load-average.mjs)
for a complete one.

### `script(os, options, helpers)`

Returns the text of a command for the machine's shell: **PowerShell** for `windows`, **POSIX sh** for `macos` and
`linux`. It must be read-only and should be cheap: all collectors of a machine run in one combined call per poll.
Return `''` (or leave `script` out) when you only use the shared process snapshot.

Rules for a safe script:

1. The script is a fixed text. Never put anything read from a machine into a script.
2. A value from `options` (a path, a name) goes into the script **only** through the helpers, which return a quoted,
   validated literal and refuse empty values, newlines and NUL:

   | Helper | Use |
   |---|---|
   | `helpers.pathArg(os, p)` | A path argument. A leading `~` means the home folder of the account the script runs under. |
   | `helpers.globArg(os, p)` | A path where `*` may stand for part of a folder or file name (a list of files). Other wildcard characters are refused. |
   | `helpers.quote(os, s)` | Any other value as a single-quoted literal for the machine's shell. |
   | `helpers.isToken(s)` | `true` for a plain token (letters, digits, `. _ + -`): for names you want to check yourself. |

3. Do not write, delete, start, stop or claim anything.
4. Keep the output small. Text only.
5. Keep the script short: all scripts of a machine run as one command, every poll. Over ssh to a **Windows** machine the
   script is sent gzip-compressed on ssh's standard input (the command line is a small stub, so the remote
   `cmd.exe` limit of 8191 characters does not apply). The stub starts its own watchdog before it reads that line and ends
   its process tree if the line has not arrived within the poll's timeout plus about 12 s (30 s for a persistent session):
   a stalled remote sshd must not leave a PowerShell waiting for ever. Over ssh to Linux and macOS it is base64 in the command line, which
   those systems allow to be much longer. A **local** Windows machine passes the script (compressed when over about 4.5 KB of
   text) in the command line, which Windows limits to 32 KB. With every built-in collector (and the optional parts of `processes` and `progress-log` on) the combined Windows script is
   about 9 KB of text, which a local machine sends compressed.
6. The script is **minified** before it is sent: each line is trimmed, and blank lines and lines that start with `#` are
   dropped. The minifier does not know about quoting, so inside a multi-line string or a here-doc the indentation is lost
   and a line that starts with `#` disappears. Put such text on one line (`\n`, `printf`, `"`a`n"`) instead.
7. A section must not end the whole script. On **POSIX** each section runs in a subshell, so `exit` only ends your
   section. On **Windows** all sections run in one PowerShell process: `exit` there ends every later section too (they
   then show "no data"). Use `return`, or let the script run to its end. Setting an environment variable
   (`$env:NAME = ...`) also stays set for the later sections: remove it again (see `openchamber-heavy`).
8. A path starting with `-` is passed as `./-name` to POSIX tools, so it cannot be read as an option; use `helpers.pathArg`
   for every path. A pattern or a file name that comes from a log or a folder listing goes after `-e` or `--` (`grep -E -e <pattern> -- "$f"`): a log line such as `--- step` is a pattern, not an option.
9. A file or folder name can hold a line break, and then one name is two lines of output. In a `for name in glob` loop skip such a name (`case "$name" in *"$nl"*) continue;; esac`), pass names to `awk` through the environment (`name="$name" awk '... ENVIRON["name"]'`, `-v` reads backslash escapes) and prefix every line of file content with `>`.

The monitor wraps your script in a section with a random marker, so you do not print markers yourself. Output that
looks like a marker but does not carry the poll's random value is ignored. The section is named after the collector and its
position in the machine's `collectors` list (`flag-file.0`, `flag-file.1`), so a collector may be used twice on one machine.
If your script prints text from files that could look like your own markers (a log line starting with `##`), prefix every
such line (the `ghidra` collector prefixes them with `>`) and strip the prefix in `parse`.

### `parse(stdout, options, ctx)`

`stdout` is what your script printed, lines joined with `\n` (a trailing `\r` is already removed from each line). Throw an `Error` when the output is not what you expect: the machine's pane shows
"no data: <id>" and the other collectors are not affected. `parse` may be `async`.

`ctx`:

| Field | Meaning |
|---|---|
| `ctx.os` | The machine's OS. |
| `ctx.machine` | The machine id. |
| `ctx.memory` | A plain object that is yours for this collector entry on this machine: keep what you need from the previous poll (a CPU counter, the peak memory of a job, how long the last run took) here. It lives as long as the monitor runs. |
| `ctx.shared` | Shared data, see below. |
| `ctx.now` | The time of the poll in ms. |

### Result

Return any of these (all optional). The server cleans every field and bounds sizes, so a bug cannot break the page.

```js
{
  health: {
    cpu:   { pct, cores },                         // pct 0-100
    mem:   { total, used },                        // bytes
    disks: [{ name, total, free }],                // bytes
    power: { source: 'ac' | 'battery', percent, charging, mode, sleepDisabled },
    uptimeSec,
    gpus:  [{ name, vendor, util, memUsed, memTotal, temp, powerW, powerLimitW, encUtil, decUtil }],
           // at most 8; only `name` is always there. vendor: 'nvidia' | 'amd' | 'intel' | 'apple' | 'other';
           // util, encUtil, decUtil 0-100 %; memUsed, memTotal bytes; temp °C; powerW, powerLimitW watts.
           // A value out of range or not a number is left out. No GPU: no `gpus` key.
  },
  jobs: [ /* see "The job schema" below */ ],
  queue: { title, items: [{ n, state, label, owner }] },   // a queue section under the machines
  notes: [{                                        // small facts in the machine's pane
    id, label, value, detail,
    tone,                                          // 'blue' | 'green' | 'orange' | 'red' | 'gray'
    items: [{ label, value, sub }],                // optional short list (for example the top processes)
  }],
  annotations: [ /* extra facts for another collector's jobs, see below */ ],
}
```

Several collectors can fill `health` (their keys are merged), `jobs` and `notes` (concatenated) and `queue` (one section each).

### The job schema

A job is a row in the page's list (and in the pane of its machine and of its project); selecting it opens its own pane. **Every collector, built-in or yours, fills the same schema, and the page draws a row from it without knowing which collector made it**: nothing in the page looks at a collector id. Only `label` matters; every other field is optional, and the page draws what is there.

```js
{
  id,                       // stable while the job lasts: the row keeps its place and its pane stays selected (left out: a hash of machine, kind and label)
  kind,                     // 'build' | 'test' | 'analysis' | any word: the icon of the row and the word on a running job's pane
  label, project,           // the title; a second-line part (a project, a worktree, an input file)
  projectId, worktree,      // which configured project (a project id) and worktree label the job belongs to; the page groups by these (see below)
  summary,                  // one line about what the job is doing
  detail,                   // another second-line part (older name for a second summary line)
  state,                    // 'running' (default) | 'queued' | 'done' | 'failed' | 'degraded': the state word, the icon colour, the bar colour
  elapsedSec,               // running: seconds since it started (the page keeps counting between polls)
  finishedAgoSec,           // done / failed: seconds since it ended
  durationSec,              // done / failed: how long it took
  quietSec,                 // seconds since it last wrote anything ("log quiet 5m")
  cpu,                      // percent of one core (400 = four cores)
  rssBytes, children,       // memory and the number of child processes

  progress: {               // the bar and percent on the row and in the pane
    done, total,            // the bar is done / total; without a positive total there is no bar, only the label
    unit,                   // 'steps', 'units', 'files' ...: only for the reader, the bar is a ratio
    label,                  // the line under the bar ("step 12 of ~28: build the docs")
    estimate,               // true: the total is a guess (the bar is hatched and the percentage has a "≈"). Never invent a total: leave it out
    etaSeconds,             // seconds left, when you can say
  },

  stats: [                  // the facts in the job's pane, in this order
    { label: 'Memory', value: 123456, kind: 'bytes' },   // kind: text (default) | number | bytes | duration (seconds) | percent | time (epoch ms) | code
    { label: 'Files', value: 3, kind: 'number', unit: 'of 12' },
    { label: 'Command', value: 'cargo test -p a', kind: 'code' },   // monospace, wrapped; long values show "Show more"
  ],
  sections: [               // named groups in the job's pane
    { title: 'Compiling now', items: [{ label: 'serde · lib', value: 41, kind: 'duration' }, 'a plain line'] },
    { title: 'Totals', stats: [{ label: 'x', value: 1 }] },    // a section may hold stats, items or both
  ],
  log: ['the last lines', 'of a log'],                         // at most 12 lines, shown in monospace
  history: [{ at: 1700000000000, text: 'started' }],           // timestamped events, at most 16 (at is epoch ms)

  policyText: ['cargo test', 'bash run-tests.sh'],             // optional: the command lines the machine's job policy is matched on (below)
  pids: [4242, 4250],                                          // optional: the process ids of the job, its root first (at most 64); see "Job journal" below
}
```

**Job policy.** A machine's `jobPolicy` (README, [Job policy](../README.md#job-policy)) matches its `allow` and `fallback` patterns on a job's `policyText`: the command line of the job's process first, then those of its parents, nearest first (at most 17 lines of 1600 characters). A collector that finds jobs among processes should fill it, as `processes` and `ghidra` do; `commandChain(tree, p)` in `src/procs.mjs` builds it from the shared snapshot. A job without `policyText` is matched on its `label` and `detail` text. The server uses the field and drops it: it is never in `/api/state`, which carries the verdict as `job.policy` (`{ state: 'warn' }` or `{ state: 'fallback', reason? }`; a collector must not set it, the server overwrites it). Where the policy applies: only to jobs, so `openchamber-heavy`, which produces only a `queue`, is never judged. The label-and-detail path (a job with no `policyText`, so no process) is what custom collectors use; the finished rows of `ghidra` take it too but are never judged, because only a running or degraded job is.

The page shows a row's state as the percent (or `running`) while it runs and as the state word or the time when it is waiting (`state: 'queued'`), `done`, `failed` or `degraded`. Selecting the row (a click, or the arrow keys) opens its pane, which shows what the row has itself (project, elapsed, CPU, memory, children), your `stats`, `sections`, `log` and `history`. Which job is selected survives polls and a reload: the page writes it into the address (`#sel=job:<machine id>/<job id>`, by `history.replaceState`, so no history entries) and reads it back when it loads. A job of a machine that is offline or paused is shown as "last seen …", grey, whatever its `state` was in the last report.

**The server bounds everything**, so a buggy collector cannot break the page: at most 100 jobs, 30 stats, 8 sections of at most 30 stats and 20 items, 12 log lines of 240 characters, 16 history events; text is cut (200 characters; 1500 for `code`), control characters are dropped, an unknown `kind` or a number kind with a value that is not a number is shown as text, an unknown `state` is `running`, and a `progress` without a positive `total` has no bar.

**Projects.** `projectId` and `worktree` are what the Projects section of the list groups by (one row, and one project pane, per `(projectId, worktree)` across all machines); `project` stays the text the row shows. A job without `projectId` is grouped by its `project` text, or goes to "Unassigned". The server drops a `projectId` that is not a valid id (lowercase letters, digits, `-`, `_`, at most 32 characters) and cuts `worktree` at 80 characters. Three things set them:

- The built-in `processes` collector, when a project pattern that carries a `projectId` matches: `projectId` is the project's id and `worktree` is the pattern's label with the match filled in (`wt-x`; `main` when the folder has no worktree suffix). Projects in the config produce those patterns, see the README's [Projects](../README.md#projects).
- Annotations from `progress-log` (below).
- A config entry's `project` (a project id): `{ "id": "ghidra", "project": "app", … }`. The poller gives every job of that entry that has no `projectId` of its own the entry's project, with no `worktree`. This works for your own collectors too: a collector does not need to know about projects. A `projectId` the collector sets itself is never overwritten.

**Annotations** let one collector add facts to the jobs another one found. `{ project, projectId?, jobMatch?, ageSec?, progress?, stats?, sections?, log?, history? }` goes to every running job whose `project` is the same and whose "label detail" text matches `jobMatch` (a pattern); a source last written long before the job started (`ageSec` more than a minute over the job's `elapsedSec`) is ignored. **With a `projectId`, a job must have the same `projectId` and the same `project` label; without one, the label alone decides** (as before). So two projects whose main checkouts are both labelled `main` no longer share step counts. The built-in `progress-log` collector uses it to put "step N of M" from a build's log on the `processes` job of the same project.

**Job journal.** A collector that reads a scheduler's job files returns them under the result key `journal`: `{ origin, entries, skipped }` (at most 230 entries). The server cleans them again, joins them with the process rows of the machines and serves them as `/api/state.journal`; the built-in `job-journal` collector does this, see [job-journal.md](job-journal.md) for the entry's fields and how an entry is linked to and folded into process rows (a collector that finds jobs among processes fills `pids`, the process ids of the job with the root first, and `ancestorPids`, the root's parents nearest first (at most 16), next to `policyText`, and `startedAt`, the monitor's clock in ms at which the row's process started: the shared snapshot's `now` minus its `elapsedSec`, worked out when you parse, which the worktree rule compares with the attempt; the server never serves any of them). The shared process snapshot (`shared._procs`) comes with its own clock, `shared._procsNow` (epoch ms): compare a row's `elapsedSec` with that, not with the time of your own section.

Example: [`examples/collectors/load-average.mjs`](../examples/collectors/load-average.mjs) returns a job with progress, stats, a section, a log and a history.

## Shared process snapshot (`uses: ['procs']`)

Process-based collectors would each query the process list. Instead, a collector that declares `uses = ['procs']` gets one
snapshot per poll in `ctx.shared`, taken once for all of them:

```js
const list = ctx.shared['_procs'];   // [{ pid, ppid, name, base, exe, cmd, cpuSec, cpuPct, rssBytes, elapsedSec }]
```

`base` is the lower-case name without `.exe`. `cpuPct` is the change since the previous poll, in percent of one core
(the lifetime average the first time a process is seen). The snapshot is read with a single CIM query (Windows) or one
`ps` call (macOS/Linux).

## Testing a collector

`parse` is a pure function: feed it a string. Keep sample output in your test with **invented** values and scrub anything
real. Try it against the real machine with:

```sh
node bin/machine-monitor.mjs check --config my-config.json
```

`check` prints, per machine, its status and how many jobs, queues and notes each poll produced, and lists collectors
that returned no data.
