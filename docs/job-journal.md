# The job journal

A scheduler that starts builds and tests on several machines can leave a **journal**: one small JSON file per job, in a
folder. The built-in [`job-journal` collector](../README.md#built-in-collectors) reads that folder, and the server shows each
job under the machine that ran it, with where and why the scheduler placed it. The monitor only reads the folder and stores
nothing: the files are the history.

The names below (machines `main`, `builder` and `mac-mini`, project `app`) are invented. Any scheduler can write the format.

## Rules for writers

1. **One file per job**, named `<id>.json`, where `id` matches `^[A-Za-z0-9._-]{1,80}$`. An id that sorts by time (a timestamp
   first) is best: the collector reads only the newest names, the greatest in plain character order.
2. **One writer per file.** The process that created the entry owns it and is the only one that rewrites it (after it dies,
   another process may adopt it: see `owner`). No file is shared, so no lock is needed.
3. **Replace the file whole and atomically**: write a temporary file in the same folder (not named `*.json`), then rename it
   over the entry (`rename` on POSIX, `File.Replace` or `Move` with overwrite on Windows; retry for a moment when a reader holds
   the file). A reader then sees the old version or the new one, never half of a file.
4. **One line of compact JSON**, UTF-8 without a BOM, at most 16 KB. A bigger file is skipped.
5. **Times are epoch milliseconds from the clock of the machine that dispatches** (the origin). Never put another machine's
   clock into the file: the collector converts every time by the `now` it reads on the origin, so a clock that is hours off,
   or in another time zone, still shows the right times.
6. **Keep the newest 100 finished entries** and delete older ones when a job ends. Entries of jobs that are still live are
   never deleted. The collector shows at most `keep` finished entries (100 by default, 200 at most) whatever the folder holds.
7. **A journal error never fails a job.** Write the journal as a courtesy to the reader.

A job that has a dispatcher that dies leaves its entry `running`. The next writer should turn entries whose `owner` is gone
and that were not updated for a while into `stopped` (outcome `stopped`, reason "dispatcher gone"). Until then the monitor
shows the entry as "dispatcher gone": in its own greyed section ("Dispatcher gone (will be closed)", collapsed, one line each with
when it was last written), never under Running or Waiting and in no counter, with one alert per dispatcher. Once the sweep marks it
`stopped` it is in Recently finished as stopped.

## Example

```json
{
  "schema": "job-journal/1",
  "id": "20261213140211123-4242-a3f",
  "parent": null,
  "kind": "test",
  "label": "cargo test -p core state::",
  "command": "cargo test -p core state:: -- --test-threads 4",
  "class": "win-run",
  "project": "app",
  "worktree": "app-wt-docs",
  "origin": { "machine": "main", "pid": 4242, "pidStart": 1765634531000 },
  "owner": { "pid": 4242, "pidStart": 1765634531000 },
  "state": "running",
  "wait": null,
  "placement": {
    "kind": "fastest",
    "machine": "builder",
    "preferred": "builder",
    "reason": "fastest free",
    "skipped": [{ "machine": "mac-mini", "why": "busy flag" }]
  },
  "times": { "requested": 1765634531100, "started": 1765634571400, "ended": null },
  "attempts": [
    {
      "n": 1,
      "machine": "mac-mini",
      "started": 1765634540000,
      "ended": 1765634552000,
      "outcome": "infra",
      "exit": 3,
      "reason": "push failed",
      "runId": "20261213-140220-9c1d",
      "log": "/tmp/runs/mac-mini-20261213-140220-9c1d.log",
      "link": ["20261213-140220-9c1d"]
    },
    {
      "n": 2,
      "machine": "builder",
      "started": 1765634571400,
      "ended": null,
      "outcome": "running",
      "runId": "20261213-140251-77ab",
      "log": "/tmp/runs/builder-20261213-140251-77ab.log",
      "link": ["20261213-140251-77ab"]
    }
  ],
  "exit": null,
  "outcome": null,
  "updated": 1765634575000
}
```

## Fields

| Field | Rule |
|---|---|
| `schema` | `"job-journal/1"`. A file with any other value is skipped and counted as "unknown schema". |
| `id` | The file name without `.json`. A file whose name and `id` differ is skipped as bad. |
| `parent` | The id of a group entry (a gate that runs several jobs) or `null`. A group entry has `kind: "group"` and no attempts of its own. |
| `kind` | The job kind of the monitor's job rows (`build`, `test`, `group`, `run` or any word of at most 20 characters). |
| `label` | At most 200 characters: the command, shortened. `command` holds the whole command line (at most 1500). |
| `class`, `project`, `worktree` | Free text (at most 40, 80 and 80 characters). `worktree` is the checkout's folder name; see [Projects](#projects). |
| `origin` | `{ machine, pid, pidStart }`: the scheduler's name for the dispatching machine and the dispatching process. `pidStart` is its start time (epoch ms): it tells a recycled pid from the real one. |
| `owner` | `{ pid, pidStart }`: the process that writes the file now. It differs from `origin` only after another process adopted the entry. |
| `state` | `queued`, `waiting` (queued with a known reason in `wait`), `running`, `done`, `failed` or `stopped`. The first three are **live**. |
| `wait` | `{ since, position, of, machines: [{ machine, why, downSince? }] }` or `null`. `why` is short text ("busy flag", "cpu 85 %", "slot taken", "unreachable", "held for a gate", "exclusive job running"). A job that has waited 10 minutes is an alert with these words; "held", "full" and "exclusive" are read from them by keyword ([steering.md](steering.md#wait-alerts)). |
| `placement.kind` | `fastest` (best score among the free capable machines), `only` (the class has one machine that is not a fallback), `pinned` (the caller named the machines), `fallback` (a fallback machine took it after the others had been unreachable for a while), `owner` (the user asked for the dispatching machine: `-Local` in the example scheduler), `direct` (a client that does no placement) or `fixed` (work that only one machine can do). |
| `placement.preferred` | The class's first-choice machine. |
| `placement.need`, `placement.room` | Optional. `need`: what the job reserved, `{ memGb, threads, exclusive }`. `room`: what the chosen machine had free when the job was admitted, `{ memGb, threads, jobs, cap, memFreeGb }`. A figure that is missing or not a non-negative number is left out. The job's pane shows "needs 6 GB · 16 threads · exclusive" and "room 14 GB · 20 threads · 1 of 4 jobs". |
| `placement.reason` | One readable line, such as `"builder unreachable since 14:02:11"` or `"laptop wait ~75 min > 60: desktop"`. `skipped` lists the machines passed over and why. |
| `placement.waitEstimateMin` | Optional. The producer's estimate of the laptop's wait, in minutes, when it chose where to run (a non-negative number). The Jobs pane's Desktop block says whether it backs a run on the dispatching machine (the desktop is for waits over an hour); see [steering.md](steering.md#the-desktop). |
| `times` | `requested`, `started`, `ended` (epoch ms; `null` until it happens). |
| `attempts[]` | One item per try: `n`, `machine`, `started`, `ended`, `outcome`, `exit`, `reason`, `runId`, `log`, `link`. `outcome` is `running`, `ok`, `failed`, `limit` (the time limit ran out), `infra` (the infrastructure ended it, so the job moves or retries) or `stopped`. `link` holds 0 to 4 strings of 6 to 120 characters. |
| `attempts[].threads`, `attempts[].peakMemMb` | Optional. The threads the scheduler granted the attempt, and the most memory its command held, in MB. The attempt's line in the timeline says "16 threads · peak 3.2 GB"; a peak above `placement.need.memGb` (a need of 0 is no need) is amber and says "(above its 2 GB need)". |
| `expect` | Optional: `"fail"` on a **fail-first** run, made on purpose against old code to show that a new test catches a bug. Any other value is left out. See below. |
| `wave` | Optional free text, at most 40 characters (longer is cut): the producer's name for a batch of work. The Jobs pane's Wave filter shows only when an entry has one. |
| `exit`, `outcome` | Set when the job ends. `outcome` is `ok`, `failed`, `limit`, `infra` (every capable machine dropped it) or `stopped`. |
| `adopted` | `true` on an entry another process adopted. |
| `updated` | Epoch ms of the last write. |

Machine names are the scheduler's own. The collector option `machines` maps them to the monitor's machine ids; a name that is
not listed means the id of the same name, and a name that is no machine of the monitor is shown as text.

Unknown fields are dropped, text is cut at the lengths above, control characters are removed and a value of the wrong type
is left out. An entry without a valid `id`, `state` or `origin.machine` is skipped as bad.

**Fail-first runs.** An entry with `expect: "fail"` and `outcome: "failed"` did what it was made for: it is no failure. It
raises no alert, is not in the red "failed" counts (the header chip, the Overview, the fleet tiles, the Jobs pane's machine
cards and class table) and its row and pane say "failed as expected" in grey. It still counts as a job that ran, shows in
Recently finished and under the Jobs pane's `failed` outcome filter. The same entry that ended `ok` means the new test did not
catch the bug: it is an amber warning, "fail-first run passed", an alert for a day. A time limit or an infra failure
is still a failure, whatever `expect` says, and so is an exit of 126 or 127 (the command could not start, so no test ran). A gate
whose failing jobs all failed as expected is an expected failure too (no red, not counted). Entries without the field are counted as before.

**Fixed since.** A session iterates: a test fails, the code is fixed, the same command passes. A finished entry with outcome `failed`,
`limit` or `infra` is **fixed since** when a later finished entry (`times.ended` strictly after its own) ended `ok` and has the same
`project`, the same `worktree` and the same command. The command is `command` with every run of whitespace collapsed to one space and
the ends trimmed (`label` stands in when `command` is missing); nothing else is normalised, so `cargo test -p a` never clears
`cargo test -p b`, and the case, the flags and the order of the words all count. An entry that is no `ok` run does not clear
(a failure, a stop, a live run, a pass with no end time), and a fail-first run (`expect: "fail"`) neither is cleared nor clears:
it keeps "failed as expected" and "fail-first run passed". The first later pass is the one the badge links to.

A fixed failure has no alert and is out of every red "failed" count (the header chip, the Overview, the fleet tiles, the
Jobs pane's machine cards and class table, the project groups, the page's mood). It is still a job that ran: it stays in Recently
finished, in the Jobs pane's history and under the `failed` outcome filter, in grey, with the badge "fixed since 14:02" and, in its
pane, a "Fixed by" link to the passing run. A failure with no later pass is a failure, as before. A gate (`kind: "group"`) is fixed
since when its own command has a later pass, or when every one of its failing jobs failed as expected or is fixed since and at least one
is fixed (the link is the latest of those passes); a gate with a job that still fails is no fixed gate, and that job is the failure.
The Jobs pane's "infra" figure counts what happened and is not reduced. The shared counting rules (`splitStats` with no `fixed` argument,
the `journal-100` fixture's table) still count every failure.

## Reading it

Add the collector to the machine that runs the scheduler (the origin):

```json
{ "id": "main", "name": "Main", "collectors": ["health", "processes",
  { "id": "job-journal", "project": "app", "options": { "dir": "~/jobs/journal", "machines": { "main": "main", "builder": "builder", "mac-mini": "mac-mini" }, "keep": 100 } }] }
```

| Option | Meaning |
|---|---|
| `dir` | Required. The journal folder on that machine (`~` is the home folder). |
| `machines` | Optional map from the scheduler's machine names to the monitor's machine ids. |
| `keep` | Optional. Finished entries to show, 100 by default, at most 200. Live entries are always shown. |

The entry's `project` (a configured project id) sets the `projectId` of its jobs, and the server turns an entry's `worktree`
into the worktree label of that project's pattern (`app-wt-docs` becomes `docs`), so a journal job groups with the `processes`
rows of the same worktree.

The collector runs on Windows, macOS and Linux, every 4 s, and reads the newest `keep + 50` file names (descending); only names
that end in a lower-case `.json` count. A file over 16 KB is skipped as "big" and never read in full, a file that cannot be read
for a moment keeps its last copy, and a file that is empty for 2 polls in a row is counted as bad. One read prints at most
512 KB and takes at most about 1.5 s (Windows) or 2 s (where `timeout` exists): then it stops, the older files are not read
(counted as `more`) and the pane's note says so. The machine's pane gets a note when files were skipped or the folder is missing.
A `state` the reader does not know is counted as "unknown schema", like a newer writer's schema.

**Dispatcher alive.** On the origin the collector checks the shared process snapshot for the process of every live entry:
`originAlive` and `ownerAlive` are `true` when a process with that pid started within 5 s of `pidStart`, `false` when it is
gone or the pid belongs to a newer process. The start is compared by the snapshot's own clock (it prints it first), not by
the moment the journal was read. An entry with no `pidStart`, or whose `origin.machine` (after the `machines` map) is not
the machine of the collector, has no answer (`undefined`): nothing folds and it is never "dispatcher gone". A `pidStart` that is
no time between the snapshot's clock minus one year and plus one day (ticks, a FileTime or seconds from a careless writer) is wrong
data and gives no answer either. The pane's note counts both kinds: "N live entries name origin 'X', not this machine: map it with
`machines`" and "N live entries have a pidStart that is not epoch milliseconds". A poll whose process section did not complete
keeps the last answers for one poll, so the rows stay folded and the policy warnings do not flash back. A process that started after the snapshot was taken (its `pidStart` is up to 30 s after the snapshot's clock, or less than 5 s before it) is not in the snapshot yet: that is no answer (`undefined`, "not known"), never "gone"; the next poll tells. An entry that is live with
`ownerAlive: false` is served with `dispatcherGone: true`.

On a POSIX origin the process start is told by `etime`, which counts uptime: a wall-clock step of more than 5 s (NTP after a resume
from sleep) can make a live dispatcher read as gone: its start by the new clock differs from the `pidStart` its entry wrote before the step.

## Machines the scheduler switched off

A scheduler can also leave **`machines.json`** in the journal folder: which machines it no longer places jobs on. The
`job-journal` collector reads it with the entries (one more small read, at most 64 KB, never listed as an entry); a folder
without it, or with a file the collector cannot use (not JSON, not schema `mq-machines/1`), behaves exactly as before.

```json
{ "schema": "mq-machines/1", "at": 1797239400000, "machines": [
  { "name": "builder", "os": "windows", "transport": "ssh", "enabled": false, "disabledUntil": "2026-12-20T14:00:00+01:00",
    "reason": "rebuilding the toolchain", "maintenance": [], "invalid": null },
  { "name": "desktop", "enabled": true, "disabledUntil": null, "reason": "", "invalid": null,
    "maintenance": [{ "day": "Mon", "time": "05:00", "minutes": 90, "reason": "weekly restart" }] } ] }
```

| Field | Meaning |
|---|---|
| `name` | The scheduler's machine name; the collector's `machines` option maps it to the monitor's machine id (a name that is not listed means the id of the same name). A machine the monitor has no id for is ignored. |
| `enabled` | `false` for a disabled machine, and for one whose config the scheduler refused. A maintenance window is not a disable. |
| `disabledUntil`, `reason` | ISO 8601 with an offset, or `null` for "until it is enabled"; the reason is free text. |
| `maintenance` | Weekly windows: `day` (`Mon`..`Sun`), `time` (`HH:mm`, the scheduler's local time), `minutes` (1 to 720), `reason`. |
| `invalid` | The reason the scheduler refused the machine's config, else `null`. |

The monitor judges the states by its own clock at every request, so a `disabledUntil` that has passed since the file was
written reads as enabled without a new file, and a window is looked up in the monitor host's local time (run the monitor on the
machine that runs the scheduler, or on one in its time zone). Order: `invalid`, then `disabled`, then `maintenance`. The served
machine gets `queue: { state, reason, until? }` only while one applies, and the page shows:

| State | Card line | Alerts |
|---|---|---|
| `disabled` | `disabled until Tue 14:00: rebuilding the toolchain` (`disabled: <reason>` without an end); the status word is "Disabled" | No machine-down row, no offline event, no idle-capacity row |
| `maintenance` | `maintenance until 06:30: weekly restart`; the status word is "Maintenance" | The same |
| `invalid` | `invalid config: <why>`; the machine keeps the status of its polls | A warning row under Needs attention with the reason |

A disabled machine that still answers keeps showing its load and the jobs that are finishing on it.

## What the server adds

`/api/state` gets `journal: { entries, sources }`.

- `sources`: one item per `job-journal` entry of a machine: `{ machine, name, ok, error?, entries, live, skipped: { unknownSchema, bad, big, more } }`.
- `entries`: every entry (newest first), cleaned, with:
  - `key`: `<origin machine id>/<collector entry name>/<id>`, unique across several origins and several collector entries of one machine (the name is `job-journal` unless the entry has another); `originMachine` and `originStatus` (the monitor machine that read it, and its state);
  - `projectId` and `worktree` as above;
  - `ranOn`: the monitor machine id the job runs or ran on, or `null` (no attempt yet, a group, a machine the monitor does not know); `ranOnStatus`: that machine's state. A live entry is on the machine of its `running` attempt (none between two attempts); a finished one on the machine of its newest attempt;
  - `links: [{ machine, jobId }]`: the process rows that **are** this job (below);
  - `related: [{ machine, jobId }]`: the process rows that only run in its worktree (below): listed with it, never its numbers;
  - `folded: [{ machine, jobId }]`: the process rows of the dispatcher that started it (below);
  - `dispatcherGone`: a live entry whose owner process is gone;
  - the entry's own fields, with every time in the monitor's clock and every machine name mapped.

**Linking.** Each attempt lists `link` strings, such as the run id the scheduler's runner got. For a live entry whose newest attempt is
`running` on a machine that answers, the server links the running jobs of that machine whose command chain (the process's
command line and its parents') contains a `link` string, as plain text and as a whole word: the characters just before and
after it must not be letters, digits, `.`, `_` or `-`, so the link `build-1` does not tie a row that carries `build-12`. The job then has `journalId: <key>` in `/api/state`.
The machine needs a `processes` rule for the process; a command that no rule matches is not a row, and the entry shows
without live numbers.

A machine that stops answering keeps the links of its last answer: its rows are served as they were, still with `journalId` or
`foldedInto` or `inWorktreeOf`, for as long as the row is in its last view and the entry in the journal, so the page never lists the row again beside the entry.

**Folding.** On the origin machine, a process row whose process set (its root and descendants) holds the pid of a live
entry's `origin` or `owner` is that entry's dispatcher: the job has `foldedInto: <key>`, and the page shows the entry in
its place. A row that holds a gate and the jobs it started folds into the job (the more specific entry) first. The pid has to
be alive in the sense above, so a recycled pid never folds an unrelated process.

**Rows below a dispatcher.** A process that writes its own entry may start a helper whose command line carries no link string
(`hidden-run.js` writes its entry itself). A job row whose parents (up to 16 levels) hold the pid of a live entry's `origin` or
`owner` is linked to that entry too: `journalId`, the entry's `links` and its verdict. With nested dispatchers the nearest one above the
row owns it, whatever the order of the files; a row that is folded into a job is not linked to anything above it.

**Rows of the job's worktree.** A program a job starts through a launcher has neither a link string nor the dispatcher in its
chain, but it runs in the job's checkout, and the producer checks each worktree out on a remote machine as `<worktree>-<hash>`.
A running or degraded job row that no rule above took is **annotated** with a live entry when all of these hold. A wrong guess must
never cost visibility, so an annotation hides nothing:

- the entry's newest attempt is `running` on the row's machine, which is **not** the machine that dispatched the entry, neither the
  one that read its file (`originMachine`) nor the one its file names as its origin (`origin.machine`): there the rules above already
  link the dispatcher's chain, and the producer never puts two jobs of one worktree on the same remote machine;
- the row and the entry are of the same project (`projectId`);
- the row's `worktree` is the entry's (its label or the text in the file) or the entry's plus `-` and exactly 8 lowercase hex
  digits, at least one of them a letter (a date such as `20261213` is not a hash; the rare real hash of 8 digits stays a row):
  `^<worktree>(-(?=[0-9]*[a-f])[0-9a-f]{8})?$`, the whole text. Case is ignored on Windows and macOS (their file systems are
  case-insensitive by default), not on Linux. `app-wt-audit` does not match `app-wt-audit-20261213`, `app-wt-audit-cafe12` or
  `app-wt-audit-26393d7`, and `app-wt-x2` does not match `app-wt-x2-extra-0a1b2c3d`; `app-wt-audit-0a1b2c3d` matches;
- the process started no earlier than 15 s before the attempt did. The row's start time is worked out by the `processes` collector
  when it parses its snapshot (the clock of that parse minus the row's `elapsedSec`), so a row of an older snapshot is not judged
  as younger than it is; it is internal and never served. The 15 s are slack for the two clocks and the poll, which are not
  exact: a process 15 s older than the attempt can still be annotated. An older process, such as a leftover of an earlier run,
  stays a plain row. A row without a start time (a collector that cannot tell), or an attempt with no start, is not annotated.

When several running entries fit, the one whose worktree text equals the row's exactly wins over one that needs the hash, then
the one whose attempt started last. Without such an entry the row is a plain row. This rule runs after all the others, so it never
takes a row a link string, a fold or a dispatcher has claimed.

An annotated row is served with `inWorktreeOf: <entry key>`; it is **not merged**, unlike a row of a run id link:

- it stays in the Running list, its machine's card and the Projects list, with the verdict of its own [job policy](../README.md#job-policy)
  (a `warn` stays a `warn`, and is a warning alert);
- the page words it "in the worktree of: <job label>" with a link to the job (the pane says "Runs in the worktree of: …", not "The
  scheduler placed this job");
- it is **not counted** as a job of its own while its entry is counted: the header's "N running", the Overview, the machine tile, the
  palette and the job counts count the entry once. An entry whose origin machine does not answer is listed as unknown and counted
  nowhere: the server then does not annotate a row of its worktree, and the page counts a row that is annotated all the same (from an
  earlier answer) as a job of its own, so a running process is never counted nowhere. The Projects list counts a row under the
  entry's worktree group as "related", not as a second running job;
- it is not in the entry's `links`, so the job's live numbers (CPU, memory, progress, log) stay those of its own process. The
  entry lists it in `related: [{ machine, jobId }]` (only while the row's machine answers); the job's pane builds its "Related
  processes" list from the rows' `inWorktreeOf` instead, so it agrees with the row's own text even when the machine is offline;
- a machine that stops answering keeps `inWorktreeOf` of its last answer (as it keeps `journalId`), without a verdict.

**Known limit.** An old parent loop (`while(1){ host.exe }`) that restarts its child inside the attempt's window gets the child
annotated: the child is new, its parent is not. Since an annotated row stays visible and keeps its verdict, this costs nothing but a
wrong "in the worktree of" line.

The main checkout's remote folder is `<Project>-<hash>`: it links only if the machine's project pattern names it. A pattern with
a lookahead right after the project name (`app(?=[\\/])`) does not match `app-1a2b3c4d`, so that row has no project and stays a row;
a pattern without it labels the row `main`, which is the label of an entry for the main checkout. Configuration note: the processes
collector uses the first pattern that matches a folder, and a pattern with no `worktree` key takes its label; put the project's own
pattern before any older, broader one, or the row is labelled by the older one.

**Job policy.** A linked or folded row takes its [job policy](../README.md#job-policy) verdict from the entry: a placement of
`fallback` or `owner` reads as a fallback with the entry's reason, and any other placement gives no verdict, because the
scheduler placed the job on purpose. Rows that are not linked are judged as before. A row annotated only by its worktree keeps its
own verdict, `warn` or fallback (the worktree says where it runs, not that the scheduler placed it).

**Decoys.** A test of a scheduler's own runner may start a harmless process on purpose, to check that the runner stops strays: a
copy of a system program, put under `target/<run id>/leftover.exe`. The run id in its path links it to its job like any other row
(the link rule above): no special case. A process that carries no link string is never hidden because some job runs on the machine:
a hand-started `target/debug/x.exe`, or a runaway that carries the run id of a finished run, keeps its own row and its job policy
warning.

## Projects

`worktree` is the folder name of the checkout (`app-wt-docs`). The server tests it, after a `/`, with the `projectPatterns` of
the `processes` entries of the same project id, so the label is the one the process rows get.

## On the page

The page shows [what each part says](../README.md#the-page): one row per job in place of the process rows it links or folds, a
Jobs pane with the split over the machines, and a pane per job with its timeline. Its counting rules, which a scheduler's own
history report can follow to get the same numbers:

- The window is the live entries and the newest 100 finished ones (by `times.ended`). Only leaf entries count; a `group` entry is a gate.
- A finished leaf ran on the machine of its **last attempt**; a live leaf is on the machine of its **running attempt** (one that has
  begun and not ended), and between two attempts on none. A finished leaf with no machine **ran nowhere**: it is counted apart
  (`window.nowhere: { jobs, infra }`, and per class `nowhere`), in no machine's figure. A live leaf with no machine is `waiting`.
- Every entry of the window is in one count: `finished + live = groups + waiting + nowhere.jobs + the jobs of the machines`.
- Busy time sums the attempts that ended, on the machine of each attempt, infra attempts included (shown apart). A live attempt adds none.
- A fallback is `placement.kind` `fallback`, `owner` (`-Local` in the example scheduler) is `owner`. A failure is outcome `failed` or `limit`, an infra failure `infra`.
- By class: the preferred machine is the newest `placement.preferred`; "ran there 34 of 36" is the entries that ran on it of those that
  ran anywhere; the median wait is of `times.started - times.requested` (two middle values: the mean, rounded down).

The figures that steer throughput (total wait, p90, idle capacity while jobs wait, lost time, gate repeats, the desktop decision, the
daily totals) are in [steering.md](steering.md); they do not change these counting rules.

`test/fixtures/journal-100` holds 100 finished and 3 live entries with invented names and the table of counts they give
(`expected.json`); `test/ui-journal-model.test.mjs` asserts it.
