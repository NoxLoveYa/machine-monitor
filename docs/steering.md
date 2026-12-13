# Steering figures

What the Jobs pane's steering block says, and how each figure is worked out. The goal behind them: as few test runs as keep
quality, as many at once as fit, and the desktop only when a job would otherwise wait over an hour. Everything comes from the
[job journal](job-journal.md) (the newest 100 finished entries and the live ones, about five hours) except the
[daily totals](#daily-totals-from-historycsv). Code: `public/steer-model.js` (pure, tested in `test/steer-model.test.mjs`).

## Waiting

`times.started - times.requested` of every leaf job in the window. A job that still waits counts as `now - requested`, the least
it will have waited. Per class (the by-class table: median, total, p90, over 5m) and per machine (the machine card and the block):

| Figure | Meaning |
|---|---|
| total | The sum of the waits. A median of 3 s can sit beside hours of waiting; the total says it. |
| p90 | The nearest-rank 90th percentile. |
| over 5m | Jobs that waited more than 5 minutes. |

A job that waits has no machine yet: it is in its class's figure and in no machine's.

## Idle while jobs wait

The main signal. For each machine that answers (`health.cpu.cores` is its thread count):

- **idle** = no job running there, or, when every running attempt has a thread figure (`attempts[].threads`, else
  `placement.need.threads`; an `exclusive` need holds all threads), at most half of the threads in use. An attempt with no
  figure and a machine with no core count make the words say "no job running" or "N jobs running, the rest idle", never a
  thread count that is a guess.
- **could take the job** = the machine ran that class in the window, is the class's `preferred` machine, or is named in the
  job's `wait.machines`.
- **idle for 39m** = how long the machine has been idle with such a job waiting, without a break. The first 30 s of every wait are
  the dispatch itself and do not count.
- **why** = the journal's own `wait.machines[].why` text for that machine ("held for a gate", "full", "exclusive job running"),
  most frequent first. `reasonKind` reads it as `unreachable`, `exclusive`, `held`, `full` or `other` by keywords.
- **lost** = the time in the window in which the machine was idle while such a job waited.

A machine that is offline is not idle (it is down; its own alert says so). A line is listed after 1 minute and is a row in Needs
attention after 10.

## Wait alerts

A live job (`queued` or `waiting`) that has waited 10 minutes or more is in Needs attention, whatever the reason, with the reason the
journal gives: "waiting 31m (held): Laptop held for a gate · Mac slot taken". With no `wait` in the entry it says "no reason in the
journal". Past an hour the row adds "the desktop should take it".

## Time lost

- **Failed gates**: group entries (`kind: "group"`) that failed or hit their limit: their whole run, and the step.
  The step is a log line in an attempt's `reason` ("FAILED: clippy; tests", "failed at step locate"), else the label of the job of
  the gate that failed (marked "its failing job"), else the line says "step not in the journal".
- **Hangs and limits**: jobs with outcome `limit` or an attempt whose `reason` says `hung`: the time those attempts ran.
- **Stops**: stopped jobs and gates: their time up to the stop.

The jobs of a gate that is counted are not counted again. A fail-first run that failed as wanted (`expect: "fail"`) is no loss. A
failure that is fixed since still cost its time and is counted.

## Gates per branch and day

A gate is a group entry, or a job of class `gate` that no group holds. They are counted per worktree and day (the browser's local
day); more than 3 is flagged as a repeat. A day that the history collector covers is counted from `history.csv` (class matching
`gateClass`, per `worktree`), the other days from the journal.

## The desktop

Entries that ran on the machine that dispatched them. With the optional `placement.waitEstimateMin` (the laptop's wait estimate
when the producer chose, in minutes) and `placement.reason` (for example `laptop wait ~75 min > 60: desktop`), each is: **backed**
(estimate over 60), **short** (60 or less: the desktop was not needed), **unknown** (no estimate), or **asked** (`placement.kind`
`owner`: the user asked). Both fields are optional; an entry without them is "unknown", and the block says the producer does not
write them yet.

## Daily totals from history.csv

The optional `job-history` collector reads the scheduler's `history.csv` on the machine that runs it: one row per finished job,
no header.

```
time,class,machine,seconds,exit,abandoned,worktree
2026-12-13T14:02:11,win-run,builder,95.3,0,False,app-wt-docs
```

`time` is local time without a zone (the first ten characters are the day). `seconds` is printed in the writer's number format
(`1,234.5` or `1 234,5` past 1000), so it is whatever lies between the machine and the last three fields. `exit` is empty when
unknown, `abandoned` is `True` or `False`. The collector reads the last `rows` lines (5000 by default) and counts per day: jobs, busy
seconds, failed (exit not 0, not abandoned), abandoned, per class and machine (the 12 busiest) and gates per worktree. It stores
nothing; a missing file is a note on the machine. Options: `path`, `days` (14, at most 60), `rows` (5000, at most 20000), `gateClass`
(`^gate`).

## Needs producer support

The page lists these itself under "Needs producer support" while they are missing:

| Figure | What the producer would write |
|---|---|
| the step a gate failed at | a `FAILED: <step>` (or `failed at step <step>`) line in `attempts[].reason` of the gate or its job |
| time per step of a gate | the log marks each step (`=== name`) but not when it began, and the journal has no step list; a step list with times is needed. A running gate shows only its current step (the `progress-log` collector, through the row the gate is linked to) |
| gates per wave | a wave field; repeats are counted per worktree and day |
| why the desktop was used | `placement.waitEstimateMin` and a `placement.reason` that says the estimate |
