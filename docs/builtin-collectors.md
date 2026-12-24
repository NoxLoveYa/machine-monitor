# Built-in collectors

The collectors that come with the monitor, named in a machine's `collectors` ([config](config.md#machines)). To write one:
[collectors.md](collectors.md).

| Collector | OS | Reads | Options |
|---|---|---|---|
| `health` | all | CPU load, memory, disks, power source, battery, power mode, sleep prevention. macOS CPU is the second sample of `top -l 2` (the first is not a reading of the last second), which adds about 1 s to each poll of a Mac | `disks`: drives (Windows, e.g. `"C:"`) or folders (macOS/Linux) to show |
| `gpu` | all | GPU name, vendor, load, memory, temperature, power and encoder/decoder load (`health.gpus`), at most every 5 s. NVIDIA through `nvidia-smi` (on Windows also found in the folder of the loaded driver; about 60 ms), limited to 3 s and not started while another `nvidia-smi` runs, so a hung driver cannot hold the other collectors; PCI adapters of other vendors (an iGPU) are listed by name. Windows without it: the PCI adapter names (virtual adapters are left out), plus the 3D engine load and dedicated memory when there is one adapter (about 0.4 s, so only the `3D` engines are read; the first query after boot can take 5 s, each is cut at 3 s). macOS: `ioreg` (Apple Silicon has unified memory: memory is what the GPU has allocated, no total; Intel and AMD Macs are untested). Linux: `nvidia-smi` or AMD sysfs; `nvidia-smi` is skipped while every NVIDIA card is runtime-suspended (it would wake it), BMC and virtual display adapters are not listed. No GPU or tool: nothing shown | none |
| `processes` | all | Build and test processes as job rows: one row per process tree (cargo → rustc → linker …) with child count, CPU, memory, peak memory, elapsed time, project, and the script that started it. A **cargo** row also shows the cargo command and profile, the crates the running `rustc` processes build (longest first), the linker, build scripts and test binaries running, and, with `targetDirs`, the units rebuilt so far and a bar | `rules`, `projectPatterns`, `viaPatterns`, `ignoreChildren`, `groupChildren`, `targetDirs` |
| `top` | all | The top N processes by CPU | `count` (3), `exclude`, `minCpu` |
| `ghidra` | all | Headless Ghidra analyses, one row per project: **running** (with the current phase and log line), **done** or **failed** (with the reason), see [Ghidra rows](#ghidra-rows) | `projectsDir` (required; a folder or a list), `keepFinishedHours` (24), `processMatch` |
| `progress-log` | all | "Step N of M" from a log whose lines mark each step (for example a check script's log), put on the running jobs of the same project | `path` (required, `*` allowed), `project`, `jobMatch`, `step`, `stepDone`, `total`, `activeMinutes` |
| `openchamber-heavy` | all | The OpenChamber heavy-helper queue (`status` only): running, reserved and waiting runs in order | `node`, `script` (required) |
| `flag-file` | all | Whether a file exists and its first lines (for example a "busy" marker) | `path` (required), `label`, `presentText`, `absentText` |
| `job-journal` | all | A folder of job files that a scheduler writes, one per job: where each job was placed and why, which machine ran it, how it ended. The engine shows each job under the machine that ran it and folds the scheduler's own process into it, see [job-journal.md](job-journal.md). Read-only, at most every 4 s | `dir` (required), `machines` (the scheduler's names to machine ids), `keep` (100, at most 200) |
| `job-history` | all | **Optional.** Daily totals from the scheduler's `history.csv` (one row per finished job): jobs, busy time, failed and abandoned per day, per class and machine, and the gates per worktree. The journal holds only the last 100 jobs, about five hours. Reads the last `rows` lines, at most every 60 s (a read that went to the first of them leaves out its oldest, partial day and says how many days it covers); see [steering.md](steering.md#daily-totals-from-historycsv) | `path` (required), `days` (14, at most 60), `rows` (5000, at most 20000), `gateClass` (`^gate`) |

`processes` options, with the defaults (cargo, rustc, linkers and anything under a `target` folder):

```json
{
  "rules": [
    { "name": "^cargo$", "cmd": "cargo(?:\\.exe)?\"?\\s+(?:\\+\\S+\\s+)?(?<sub>test|nextest|bench)\\b", "kind": "test", "label": "cargo {sub}" },
    { "path": "[\\\\/]target[\\\\/]", "kind": "test", "label": "{exe}" }
  ],
  "projectPatterns": [{ "match": "(?<project>[^\\\\/\\s\"=]+)[\\\\/]target[\\\\/]", "label": "{project}" }]
}
```

A rule matches when every pattern it names matches (`name`: process name without `.exe`; `path`: executable path; `cmd`:
command line; all case-insensitive regular expressions). The first matching rule gives the `kind` (`build`, `test`,
`analysis` or any word) and the `label`. Named groups fill `{name}` or `{name|fallback}` in labels. `rules` replaces the
default list, so copy the defaults you still want. A project pattern turns a path into the project column, for example
`"match": "work[\\\\/](?<project>[^\\\\/]+)"`.

**Patterns run inside the monitor, so a bad one can freeze it (ReDoS).** A regular expression such as `(a+)+$` takes
exponential time on some inputs, and the config's patterns run on every process of every poll. The monitor refuses a
pattern that repeats a group which itself repeats (`(a+)+`, `(\w+\s?)*`, `(a+){2,}`) or which holds a `|` (`(a|a)+`,
`(?:x|xy)*`) when the config is loaded; write `[ab]+` instead of `(a|b)+`. That check is
best effort, on the text of the pattern. Keep patterns simple and anchored, and only put
patterns you wrote yourself in the config. Per rule the patterns are tried name first, then path, then the command line,
and the rest is skipped at the first miss.

## Ghidra rows

The `ghidra` collector reads the newest projects in `projectsDir` (any of `<name>.ghidra.log`, `<name>.progress.log`, `<name>.analyze.out`) and shows one row per project:

- **running**: a `java … AnalyzeHeadless <folder> <name> … -import …` process exists. A process with `-process` and no `-import` is a script run over an already analysed project (for example a query server): it is never a running analysis, gets no estimate, and adds no row; its project keeps the row of its last analysis (done, failed), and the `processes` collector can show the process itself. A command line with neither `-import` nor `-process`, or one that cannot be read, is still treated as an analysis. The row shows elapsed time, CPU, memory (and its peak), the last log line (the current analyzer) and the phase: Ghidra's headless run prints no percentage, so it says "phase N · analyzer" (N counts the analyzers that have logged since `ANALYZING all memory and code`; there is no total). If an earlier run of the project is known (a `done in N min` line left in its `progress.log`, or a run this monitor watched finish) there is also a bar, labelled as an estimate from that run.
- **done**: no process, and the log has Ghidra's success marker `REPORT: Import succeeded` or `REPORT: Save succeeded` (from `HeadlessAnalyzer`), or the last `progress.log` line is `<time>Z done in N min: …`. The row shows when it finished and how long it took.
- **failed**: no process and the last `progress.log` line is `<time>Z failed after N min: …`, or the log shows `Abort due to Headless analyzer error: …` (Ghidra's own end for an uncaught error: an `OutOfMemoryError` shows as "out of memory (Java heap space)"), `REPORT: Analysis timed out at N seconds`, `REPORT: Import failed`, `REPORT: Save failed`, `Error during analysis`, a `REPORT SCRIPT ERROR` or an `ERROR` line with no success marker after it, or nothing at all ("ended without a success marker", after the log has been quiet for 20 s).

A `<name>.ghidra.log` that every run appends to is read from its **last run** only (from the last `HEADLESS: execution starts` line, else the last `REPORT: Processing input files`, else the whole log), so an old out-of-memory does not fail a later success and the duration is the last run's; a log is read from its last 8 MB at most. Limits: a run that imports several files is one row (the project name; the first `-import` file), and one failed file makes the run `failed`; an `OutOfMemoryError` that Ghidra survived (logged, then the run went on and succeeded) still shows as `failed`, because the log cannot say that it recovered. `analyzeHeadless <dir> <project>/<folder>` is matched by the part before the `/`. The `recentMinutes` option was renamed `keepFinishedHours` (hours); the old name is refused.

Done and failed rows stay for `keepFinishedHours` (24; `0` hides them) and then drop off. A project with a running process is always shown. Log content never decides anything about the monitor itself: every log line the script prints carries a `>` prefix, so a line that looks like a marker is only text.

## Cargo rows

A `processes` row whose tree has `cargo` or `rustc` in it shows, besides CPU, memory, peak memory and elapsed time: the cargo command (`test -p crate --release …`), the profile and target folder (read from the rustc `--out-dir`), how many `rustc` run in parallel and which crates (`--crate-name`, crate type, edition, `opt-level`, longest running first), whether the linker (`link`, `lld-link`, `ld`, `rust-lld`, `cc` …) runs, how many build scripts and test binaries (`target/<profile>/deps/<name>-<hash>`) run. With `targetDirs` the row also counts the **units cargo rebuilt since the job started**: the units are the folders cargo writes in `<target>/<profile>/.fingerprint/` (older cargo) or `<target>/<profile>/build/<package>/<hash>/fingerprint` (newer cargo) when it builds a unit; their modification time is compared with the start of the cargo process. A unit that was up to date is not touched, so this counts what was rebuilt, not all units. The bar appears once the same cargo command (same project, subcommand, packages and flags) has run before while the monitor was watching: the number of units that run rebuilt is the estimate (and labelled as one). Without such an earlier run there is only the count. The script reads those folders only while a `cargo` or `rustc` process exists, and lists only the units written since the **oldest running `cargo` or `rustc`** started (at most the last 500 ten-second buckets, about 83 minutes), so its output stays a few hundred bytes however big the target folder is. The count is an estimate, with these limits:

- It counts units written since the start of the job's own process, compared with the clock of the monitored machine (start times are whole seconds; a few units at the edge may be off by one).
- When the job is a script that runs several cargo commands (`fmt`, `clippy`, `test`), every unit rebuilt since the script started is counted, not only those of the command that runs now; a build older than 83 minutes counts only the last 83 minutes.
- Two jobs that build into the same target folder at the same time share their units, and any other `cargo` or `rustc` on the machine (rust-analyzer's `cargo check`) widens the window the script reads, without changing what a job counts.
- `targetDirs` that are relative paths are read from the folder the monitor's command runs in (the home folder over ssh); use absolute paths.
- The bar needs an earlier run of the same command (same project, subcommand, packages and flags) that this monitor saw finish; a cargo that was killed or a first run gives no bar.

```json
{ "id": "processes", "options": { "targetDirs": ["C:\\work\\app*\\target\\dev"] } },
{ "id": "progress-log", "options": {
  "path": "C:\\work\\app*\\target\\dev\\checks.log",
  "project": { "match": "app(?:-wt-(?<wt>[\\w-]+))?", "label": "{wt|main}" },
  "jobMatch": "checks\\.ps1", "step": "^=== ", "stepDone": "^(PASS|FAIL):" }
}
```

`progress-log` reads the newest files that match `path` and gives the running jobs of the same project "step N of ~M: <title of the current step>". Without a `total` line in the log, M is the step count of the longest finished log (labelled with "~"); it is left out when the current run is already longer. What a log has reached is kept **per file**, so two worktrees never take each other's count as a total. The default project is the folder above a `target` folder in the file's path (`...\app-wt-x\target\dev\checks.log` → `app-wt-x`), else the file's own folder; with an own `project` pattern give every matching file its own label: of the files that share one, only the newest is the job's log. A log not written for `activeMinutes` (60) is only counted (for the estimate), not read for steps and tail. A `step`, `stepDone` or `total` pattern runs in JavaScript, `grep -E` and `Select-String`, so it may not use `(?:`, `\d \s \w \b`, `\t \n \xNN \uNNNN`, or back-references (`validate` says which); one that starts with `-` is fine.
