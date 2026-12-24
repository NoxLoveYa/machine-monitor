# Steering figures

What the app's Figures page says, and how each figure is worked out. The goal behind them: as few test runs as keep
quality, as many at once as fit, and the desktop (the machine that dispatches the jobs) only when a job would otherwise wait over
an hour. The limit and the words that belong to one setup are the config's `steering` object ([config](config.md#top-level):
`desktopWaitMinutes`, 60 by default, `dispatcherRole`, `waitEstimateLabel`); this document says "the desktop" and "an hour". Everything comes from the
[job journal](job-journal.md) (the newest 100 finished entries and the live ones, about five hours) except the
[daily totals](#daily-totals-from-historycsv). Code: `src/model/steer-model.js` (pure, tested in `test/steer-model.test.mjs`).

## Where jobs ran

Every entry of the window is in one row: the machine it ran or runs on, or "No machine" for a job that waits, one that never got a
machine, and a gate (its jobs are counted by themselves). A machine without a job has a row too. The percentages are of the jobs that ran on a
machine.

- **busy** = every attempt that ended, on the machine it ran on, dropped ones included.
- **as a fallback** and **asked for there** = `placement.kind` `fallback` and `owner` (`-Local`).
- **Kinds of jobs** = per class, how many ran on its `preferred` machine (the newest entry that knows it decides), where the others ran, and the
  median of `times.started - times.requested` ("typical wait").
- **Lost to machine failures** = the part of the busy time in attempts with outcome `infra`, left out when there is none.

Code: `splitStats` in `src/model/journal-model.js`.

## Waiting

`times.started - times.requested` of every leaf job in the window. A job that still waits counts as `now - requested`, the least
it will have waited. Per class (median, total, p90, over 5m) and per machine:

| Figure | Meaning |
|---|---|
| total | The sum of the waits. A median of 3 s can sit beside hours of waiting; the total says it. |
| p90 | The nearest-rank 90th percentile. With fewer than 5 waits it is the longest one: the line says `n=3` instead. |
| over 5m | Jobs that waited more than 5 minutes. |

A job that waits has no machine yet: it is in its class's figure and in no machine's. A waiting entry whose dispatcher process is gone
(`ownerAlive: false`) or whose dispatcher machine does not answer waits for nobody: no figure, alert or idle signal counts it (its running
attempts still count as load). The figures and the alerts work from the same entries.

## Idle while jobs wait

The main signal. For each machine that answers (`health.cpu.cores` is its thread count):

- **idle** = its CPU is under 50 % now, and no job runs there, or, when every running attempt has a thread figure (`attempts[].threads`, else
  `placement.need.threads`; an `exclusive` need holds all threads), at most half of the threads in use. An attempt with no
  figure and a machine with no core count make the words say "no job running" or "N jobs running, the rest idle", never a
  thread count that is a guess.
- **could take the job** = the machine ran that class in the window, is the class's `preferred` machine, or is named in the
  job's `wait.machines`. The machine that dispatched the job (`originMachine`, the desktop) does not become one by running the class once
  (`-Local`, a fallback): it counts only from the moment the job has waited past the desktop limit (an hour), even when the wait lists it among other machines (the queue lists every capable one); it counts at once only when
  the wait names no machine but itself (`-Local`, `-Machine desktop`, a desktop-only class).
  An attempt left `running` in a finished entry holds no machine.
- **idle for 39m** = how long the machine has been idle with such a job waiting, without a break. The first 30 s of every wait are
  the dispatch itself and do not count.
- **why** = the journal's own `wait.machines[].why` text for that machine ("held for a gate", "full", "exclusive job running"),
  most frequent first. `reasonKind` reads it as `unreachable`, `exclusive`, `held`, `full` or `other` by keywords.
- **lost** = the time in the window in which the machine was idle while such a job waited.

A machine that is offline is not idle (it is down; its own alert says so). A line is listed after 1 minute and is an alert after 10.

## Wait alerts

A live job (`queued` or `waiting`) that has waited 10 minutes or more is an alert, whatever the reason, with the reason the
journal gives: "waiting 31m (held): Laptop held for a gate · Mac slot taken". With no `wait` in the entry it says "no reason in the
journal". Past an hour the alert adds "the desktop should take it". An entry whose dispatcher is gone has no wait alert: its "dispatcher
gone" alert says it.

## Time lost

- **Failed gates**: group entries (`kind: "group"`) that failed or hit their limit: their whole run, and the step.
  The step is a log line in an attempt's `reason` ("FAILED: clippy; tests", "failed at step locate"), else the label of the job of
  the gate that failed (marked "its failing job"), else the line says "step not in the journal".
- **Failed jobs outside a gate**: failed jobs (not hung, not stopped) whose gate is not counted above, because it passed, is not in the
  window or the job has none: the time of their failed attempts.
- **Hangs and limits**: jobs with outcome `limit` or an attempt whose `reason` says `hung`: the time those attempts ran.
- **Stops**: stopped jobs and gates: their time up to the stop.

The jobs of a gate that is counted are not counted again. A fail-first run that failed as wanted (`expect: "fail"`, exit not 126 or 127)
is no loss; one that hung, was stopped or never started is. A
failure that is fixed since still cost its time and is counted.

## Gates per branch and day

A gate is a group entry, or a job of class `gate` that no group holds. They are counted per worktree and day (the local day of the computer
the monitor runs on); more than 3 is flagged as a repeat. A day that the history collector covers is counted from `history.csv` (class matching
`gateClass`, per `worktree`) plus the gates the journal still has running or waiting (the history gets a job when it ends, and dates it
by its end, the writer's local time; the journal dates a gate by its request), the other days from the journal alone.

## The desktop

Entries that ran on the machine that dispatched them. With the optional `placement.waitEstimateMin` (the laptop's wait estimate
when the producer chose, in minutes) and `placement.reason` (for example `laptop wait ~75 min > 60: desktop`), each is: **backed**
(estimate over 60), **short** (60 or less: the desktop was not needed), **unknown** (no estimate), or **asked** (`placement.kind`
`owner`: the user asked). Both fields are optional; an entry without them is "unknown", and the figures say the producer does not
write them yet.

## Daily totals from history.csv

The optional `job-history` collector reads the scheduler's `history.csv` on the machine that runs it: one row per finished job,
no header.

```
time,class,machine,seconds,exit,abandoned,worktree
2026-12-13T14:02:11,win-run,builder,95.3,0,False,app-wt-docs
```

`time` is local time without a zone (the first ten characters are the day). `seconds` is printed in the writer's number format
(`1,234.5` or `1 234,5` past 1000), so it is whatever lies between the machine and the last three fields. The last separator starts the
decimals, however many there are (`95.25`); three digits after a separator that could be a thousands group (`1,234`, `95.123`) are no
number. `exit` is empty when
unknown, `abandoned` is `True` or `False`. The collector reads the last `rows` lines (5000 by default) and counts per day: jobs, busy
seconds, failed (exit not 0, not abandoned), abandoned, per class and machine (the 12 busiest) and gates per worktree. It stores
nothing; a missing file is a note on the machine. A read that reached its `rows` lines went into the middle of a day: that oldest day is
left out, the figures say how many whole days it covers, and `rows` is the option to raise. Options: `path`, `days` (14, at most 60), `rows` (5000, at most 20000), `gateClass`
(`^gate`).

## Needs producer support

The Figures page lists these itself under "Needs producer support" while they are missing:

| Figure | What the producer would write |
|---|---|
| the step a gate failed at | a `FAILED: <step>` (or `failed at step <step>`) line in `attempts[].reason` of the gate or its job |
| time per step of a gate | the log marks each step (`=== name`) but not when it began, and the journal has no step list; a step list with times is needed. A running gate shows only its current step (the `progress-log` collector, through the process row the gate is linked to) |
| gates per wave | a wave field; repeats are counted per worktree and day |
| why the desktop was used | `placement.waitEstimateMin` and a `placement.reason` that says the estimate |
