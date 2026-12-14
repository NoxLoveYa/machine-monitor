# UX redesign: layout, sorting, readability and words

Part of [the UX redesign](../ux-redesign.md). Names are invented, as there.

## 1. Information architecture

### Top level (always visible)

```
┌ command bar ─────────────────────────────────────────────────────────────────────────────┐
│ ⌕ Search jobs, machines, branches…                          ● Live   🔔 3   Ctrl K      │
├ counters ────────────────────────────────────────────────────────────────────────────────┤
│ 6 running            │ 14 waiting           │ 1 idle while waiting  │ 3 alerts           │
│ builder 4 · mac 1 ·  │ longest 26m · p90 6m │ mac-mini 12m          │ 2 errors           │
│ main 1               │                      │                       │                    │
├ list (left) ──────────────────┬ pane (right) ─────────────────────────────────────────────┤
│ Overview                      │ (what is selected; Overview by default)                   │
│ Jobs                          │                                                           │
│ Machines (3)                  │                                                           │
│ Running (6)                   │                                                           │
│ Waiting (14)                  │                                                           │
│ Branches (active only)        │                                                           │
│ Recently finished (6)         │                                                           │
└───────────────────────────────┴───────────────────────────────────────────────────────────┘
```

- **Counters** (`view-glance.js`): Running, Waiting, Idle while waiting and Alerts.
  - "Machines healthy" leaves the counters: a machine that is down is a critical alert and a red lane.
  - "Failed in the last hour" also leaves: failures are alerts.
  - A click on a counter selects its target: the Overview block, or the Jobs pane with `st=running` or `st=waiting`, or
    the alert panel.
- **List sections**, in this order. An empty section is left out.
  1. Overview.
  2. Jobs (renamed from "Job split").
  3. Machines: each row shows CPU, running and waiting counts, and the idle flag.
  4. Running: only running and degraded jobs, grouped by machine, longest elapsed first.
  5. Waiting: longest wait first. It shows the first 8, then a row "+N more" that opens Jobs with `st=waiting`.
  6. Branches: only branches with a running or waiting job, or an open alert. Idle branches are reachable through the
     palette (`#`) and the Jobs branch filter.
  7. Recently finished: 6 rows. A failure there carries its alert state (an unread dot) but is not a second alert.
- **Removed from the top level:**
  - "Needs attention", which becomes alerts;
  - the eyebrow badge `#estat` and the footer `#fstat` (duplicates);
  - the idle rows of Projects.

### One click down

| Pane | Holds |
|---|---|
| Overview | The steering page; see below. |
| Alerts (bell, `#sel=alerts`) | Unread, All and History tabs. |
| Jobs (`#sel=jobs`) | The Queue, History, Split and Steering tabs, with sort, filter and group-by. |
| Machine | Gauges, the 5-minute sparklines, GPU and disk, connection, the jobs on the machine, the jobs waiting for it, and its alerts. |
| Job (journal entry) | Title, state, where and why, timeline, live numbers, facts, the full command, and its alert. |
| Branch | Its jobs, last results, gates today and alerts. |

### The Overview pane

```
OVERVIEW
6 running, 14 waiting. builder is full; mac-mini has been idle 12m while 3 jobs wait.

Needs you                                                        3 unread · All alerts →
┌───────────────────────────────────────────────────────────────────────────────────────┐
│ ✕ ERROR  docs · queue.test.ps1 failed 2× · builder · last 4m ago       Open   Read  │
│ ✕ ERROR  parser · gate failed at clippy · builder · 12m ago            Open   Read  │
│ ▲ WARN   mac-mini idle 12m while 3 win-build jobs wait                 Open   Read  │
└───────────────────────────────────────────────────────────────────────────────────────┘

Machines                                                                      last 5 min
 ● builder   CPU ███████░ 88%  MEM ███░ 35%   4 running · 0 of 4 slots free   9 waiting for it
 ● mac-mini  CPU █░░░░░░░  6%  MEM █████ 52%  0 running · 3 of 3 slots free   ▲ idle 12m · 3 wait
 ● main      CPU ███░░░░░ 33%  MEM ██░ 30%    1 running (-Local)

Waiting (14)                                                              longest first
 queue.test.ps1              docs      26m   held · builder held for win-run
 cargo test core state::     parser    23m   full · builder 0 of 16 threads free
 gate                        ui-pass   12m   full · builder waits to empty
 … 11 more →

Running (6)
 gate -Full                  ui-pass   main      28m  step 7 of ~12
 cargo test launcher m0      docs      builder    4m  ▓▓▓▓▓░░ 62%
 ghidra-analyze.test.sh      parser    mac-mini   1m
 … 3 more →

Today   212 jobs · 6h 40m busy · wait p90 6m · 1h 05m lost to failures and hangs   Steering →
```

Rules:

- The lede is one sentence built from the counters. It names the most important steering fact, in this order:
  1. a machine that is down;
  2. idle capacity while jobs wait;
  3. a full machine with jobs waiting;
  4. otherwise "All quiet."

  It contains no red: the alerts carry the red.
- **Needs you** shows at most 3 unread alerts at warning level or above, most severe first, then newest. When there is
  none, one muted line says "Nothing needs you." The block never grows the page beyond 3 cards.
- **Machine lanes** replace the machine cards. One line per machine, with at most four figures:
  - CPU, MEM, running and free slots, waiting-for-it.
  - Slots come from the newest `placement.room.jobs` and `cap` on that machine. Leave them out when they are unknown.
  - GPU, disk and the sparklines move to the machine pane. A lane that is idle while jobs wait gets an amber `▲ idle Nm`.
- **Waiting** and **Running** are compact rows (see [Row anatomy](#row-anatomy)), not cards. Running shows at most 6
  rows and Waiting at most 5, then "N more →".
- **Today** is one line from `steer-model.js`: `dailyOf`, `waitFigures` and `lostTime`. It links to Jobs › Steering. It
  is hidden without a journal.

## 3. Sorting and filtering (Jobs pane)

```
Jobs                                                     100 finished + 20 live · Save view · Reset
[ Queue 14 ] [ History ] [ Split ] [ Steering ]
State  (All) (Running) (Waiting) (Failed) (Done)        Machine [All ▾]  Branch [All ▾]  Class [All ▾]
Sort   [Default ▾]   Group [None ▾]   Search [ label, machine, run id ]
```

- **Filters.** These are kept in the URL: `m` (machine), `c` (class), `p` (project), `o` (outcome) and `q` (search),
  plus the new `st` (state), `b` (`project/worktree`) and `w` (wave).
  - The Wave select shows only when an entry carries `wave`. The journal has no such field today; see
    [Questions for the owner](../ux-redesign.md#questions-for-the-owner).
  - Outcome chips stay under History only.
- **Sort `s`.** The default is:
  1. running, longest elapsed first;
  2. waiting, longest wait first;
  3. finished, newest first.

  The other sorts are `newest`, `wait` (longest first), `duration` (longest first), `machine`, `branch` and `class`.
  Ties are broken by `times.requested`, newest first.
- **Group `g`.** `none` (the default), `machine`, `branch`, `class` or `state`. A group header shows its count and its
  wait p90 (`waitFigures`).
- **Saved choice.** "Save view" stores the tab, filters, sort and group as `mm.jobs.view` in `localStorage`. It applies
  when the URL carries no Jobs filter. "Reset" clears it.
- **Tabs.** A tab lives in the URL as `t=queue|history|split|steering`.
  - Queue: the live entries with their wait reasons.
  - History: the newest 100 finished.
  - Split: today's machine cards and the class table.
  - Steering: `view-steer.js`.
- **Left list.** Running is grouped by machine. Waiting is sorted longest first. It has no sort control: the Jobs pane is
  where the owner sorts.

## 4. Readability

### Job titles (`public/label.js`, pure)

```js
export function jobTitle(e) {} // the row, pane, alert and palette title
export function jobChips(e) {} // at most one chip in a row: fallback | -Local | retried | infra | expected
```

Apply these rules in order. Stop at the first rule that matches.

1. **A gate** (`kind: "group"` or class `^gate`): "gate", then the flags that are not launcher noise (`-Full`, `-Fast`).
   The branch goes in the sub-line, not the title.
2. **A producer label** that is not the command (`label` ≠ `commandKey(e)` once whitespace is collapsed) is kept as it is.
   For example, "gate on builder -Full".
3. **Derive the title from the command:**
   - Strip launchers: `powershell`, `pwsh` or `powershell.exe`, with `-NoProfile`, `-NonInteractive`,
     `-ExecutionPolicy <x>`, `-File` and `-Command`; `bash` and `sh`, with `-c`, `-l` and `-e`; `cmd /c`;
     `node` and `npx`.
   - Show a script path as its file name: `scripts\tests\queue.test.ps1` becomes `queue.test.ps1`. Keep the arguments
     after it, but not paths.
   - Write a cargo command as `cargo <sub> <packages joined by ", ">`, then the `--test` target, then the filter. Drop
     `--target-dir <x>`, `--workspace` and `--manifest-path <x>`. `--release` becomes a chip.
   - An inline script (`bash -c '<more than one command>'`) becomes "inline bash: " plus the first command's name, for
     example "inline bash: mktemp".
4. **Fallback:** `label` cut to 80 characters.

The title never starts with a launcher. The full `command` is the first fact in the pane, in mono, and it wraps.

Examples:

| Command | Title |
|---|---|
| `powershell -NoProfile -File scripts\tests\queue.test.ps1` | `queue.test.ps1` |
| `powershell -NoProfile -ExecutionPolicy Bypass -File scripts\checks.ps1` (kind `group`) | `gate` |
| `cargo test -p core -p js --target-dir target\dev` | `cargo test core, js` |
| `cargo test -p launcher --test m0 api_smoke` | `cargo test launcher · m0 · api_smoke` |
| `bash scripts/tests/remote.test.sh` | `remote.test.sh` |
| `bash -c 'T=$(mktemp -d); mkdir -p $T/p; …'` | `inline bash: mktemp` |

### Row anatomy

```
[icon●] queue.test.ps1                       [retried]     waiting 26m
        docs · builder · held for win-run
```

- **Title:** `jobTitle`, one line, bold.
- **Sub-line:** at most three parts, always in this order:
  1. branch;
  2. machine, or "waiting" when there is none;
  3. a short why: the placement word or the wait reason kind.

  The placement words are short: `fastest free`, `pinned`, `only machine`, `fallback`, `-Local`. The scheduler's own
  sentence goes to the pane. The class moves to the pane, a chip in the Jobs pane and search. It is no longer in the
  row.
- **Right column:** one state word and one time. For example "running 12m", "62 %", "waiting 26m", "failed 4m ago",
  "done 1m ago" or "builder not answering".
- **Chips:** at most one in a row. The others move to the pane.

### Numbers per card

| Card | Shows (at most 4 figures) | Moves to its pane |
|---|---|---|
| Machine lane | CPU %, MEM %, running and free slots, waiting-for-it | GPU, disk, sparklines, cores, power |
| Running row | elapsed, or percent with a bar when a total is known | CPU in cores, memory, log tail |
| Job pane "Where and why" | ran on; placement in words; dispatcher; parent gate | need and room, under "Capacity" behind Show more |
| Job pane tiles | Elapsed, CPU, Memory, Progress. Hide a tile that has no value: no "—" and no "no total reported". | — |

- A fact that contradicts another one is not shown. Two examples:
  - "Log quiet for" a span longer than the elapsed time;
  - CPU "0.0 cores" for a job whose log grew in the last poll.

### Visuals

- **Background.**
  - Remove the mood link: drop `html[data-mood]`, `--glow`, `--spill`, `--edge`, the `.win::after` spill and the
    `uWarm`/`mood()` input.
  - The beams are **off by default**. The palette action turns them on and stores `mm.shader=on`; until then, no key
    means off. When on, they keep one calm colour whatever the fleet state.
  - The stage keeps a plain dark gradient.
- **Red** is used only for unread `critical` and `error` alerts, the failed state word in a row, and the bell count when
  it holds an error.
- **Chrome.** Remove the eyebrow badge, `.gb`, `#estat` and `#fstat`. The footer keeps only the key hints.
- **Rolling digits.** They are used only for the four counters, and the digit strips are `aria-hidden="true"`. A
  visually hidden text carries the value. Elapsed times never roll.
- **Type.** Keep JetBrains Mono and the current sizes. Section headers (`.sec`) use `--text-2` instead of `--text-3`, so
  that the list has a visible hierarchy.

### Narrow width (900 px or less)

- The counters form a 2 × 2 grid instead of a sideways scroller, so all four always show.
- The command bar keeps the search icon, the Live dot, the bell and the palette icon, and drops the clock.
- A row title may wrap to two lines. The sub-line stays one line.
- The alert panel is a full sheet, and the Overview's "Needs you" block shows 2 cards.

## 5. One name, one place

| Concept | Word on the page | Meaning | Main place | Also shown |
|---|---|---|---|---|
| running | running | An attempt runs on a machine that answers. | Running section; Overview Running | machine lane count |
| waiting | waiting | A live entry with no running attempt (journal `queued` or `waiting`, process `queued`). **"queued" is never shown.** | Waiting section; Jobs › Queue | lane "waiting for it" |
| held, full, exclusive, unreachable | the reason kind, as a chip | Why a job waits (`reasonKind`). Not a state. | Waiting rows | the wait alert |
| failed | failed | `isFailure`: not expected, not fixed since | an alert; Recently finished | Jobs › History |
| expected | failed as expected | A fail-first run failed. Grey, never an alert. | Jobs › History | Recently finished |
| fixed since | fixed since 14:31 | Ends a failure alert. Grey badge, links to the passing run. | History of alerts; job pane | Recently finished |
| infra | infra, or retried when a later attempt ran | Infrastructure dropped an attempt. | job pane timeline | a chip in the row |
| related | related process | A process in the job's worktree. Never counted. | job pane "Related processes" | — |
| not answering | builder not answering · last seen 7m ago | A machine that does not answer: its numbers are its last values. Replaces "stale" and "last values". | machine lane; rows | — |
| dispatcher gone | dispatcher gone | The process that started a live entry is gone. | the alert; job pane | — |
| alert | alert | Replaces "Needs attention", "notice" and "+N more". | bell panel | Overview "Needs you" |
| Jobs | Jobs | Replaces "Job split". | list row 2 | — |
| branch | branch | A project's worktree label. Replaces "Projects" in the page's words. | Branches section | Jobs filter `b` |

## Where the steering figures go

| Addition from `steer-speed` | Place |
|---|---|
| Wait totals and p90 (`waitFigures`) | Waiting counter sub-line (live: longest; window: p90); Jobs › Queue header; Jobs group headers; Jobs › Steering |
| Idle capacity while waiting (`idleCapacity`, `idleSignals`) | Idle counter; Overview machine lanes; the `idle:<machine>` alert; Steering |
| Wait alerts (`longWait`, `WAIT_ALERT_MS`, `DESKTOP_WAIT_MS`) | `wait:` alerts only. Remove the `attention:wait:` rows. |
| Lost time (`lostTime`) | Overview "Today" line (total); Steering (detail) |
| Gates per branch (`gateRepeats`) | Branch pane "Gates today"; the `repeat:` info alert; Steering |
| Daily total (`dailyOf`, `dayLine`) | Overview "Today" line; Steering |
| Desktop decision (`desktopUse`, `estimateWords`) | Job pane "Where and why" (one line: "on main: builder wait estimate ~70 min"); the `desk:` alert for `short`; Steering |
| Persistent ssh session per machine | Machine pane, "Connection" fact: "one session · last answer 1.2 s ago". No list or counter change. |
| Producer gaps (`producerGaps`) | Steering, last block (as built) |

