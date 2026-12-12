# machine-monitor

A live, read-only monitor for the machines you build and test on. One local web page shows, per machine, what is being
compiled, tested and analysed, the queue of heavy jobs, and the machine's health (CPU, memory, disks, power).

![machine-monitor with three demo machines](docs/screenshot.png)

*(The screenshot comes from `serve --demo`: the machines are invented.)*

- **Zero dependencies.** Node 22 or newer, standard library only. No `npm install`, no build step, no CDN.
- **Read-only.** It reads process lists, a few log tails and system numbers. It never starts, stops, claims or writes anything on a machine.
- **Local first.** It listens on `127.0.0.1`. `--lan` opens it to your network and then needs a random token.
- **Extensible.** Machines and what is read from them are config. New sources are small plug-in modules ([collectors](docs/collectors.md)).
- Windows, macOS and Linux machines, local or over SSH. Dark "liquid glass" page that follows Apple's Human Interface Guidelines.

## Quick start

```sh
node bin/machine-monitor.mjs init     # writes a starter config with only this machine
node bin/machine-monitor.mjs          # starts the page and opens it
```

`monitor.ps1` and `monitor.sh` are thin launchers for the same command. Other commands:

| Command / option | What it does |
|---|---|
| `serve` (default) | Start the web page. |
| `init` | Write a starter config if there is none. Never overwrites. |
| `check` | Validate the config, load the collectors, poll every machine once and print what was found. Exit code 1 if a machine is offline or degraded. |
| `--config <file>` | Config file. Default: `%APPDATA%\machine-monitor\config.json` on Windows, `$XDG_CONFIG_HOME/machine-monitor/config.json` (else `~/.config/...`) elsewhere. |
| `--port <n>` | Port. Default from the config, else 8787. `0` picks a free one. |
| `--lan` | Listen on all interfaces; every request needs the token printed at start. |
| `--no-browser` | Do not open the page. |
| `--demo` | Serve three invented machines (no config needed). |
| `leakcheck [--history]` | Scan the repository files (with `--history`: every stored file version and commit too) for private values, see [Development](#development). Exit code 1 on a hit. Run it before you publish. |

## Config

The config is a JSON file **outside the repository**. It is data only; it is never run as code. See
[`examples/config.example.json`](examples/config.example.json).

```json
{
  "port": 8787,
  "collectorPaths": ["~/my-collectors"],
  "machines": [
    {
      "id": "laptop",
      "name": "Laptop",
      "transport": "ssh",
      "os": "windows",
      "ssh": { "host": "laptop.example", "user": "alice", "identityFile": "~/.ssh/monitor_key", "port": 22 },
      "intervalMs": 5000,
      "timeoutMs": 8000,
      "collectors": [{ "id": "health" }, { "id": "top", "options": { "count": 3 } }]
    }
  ]
}
```

| Field | Meaning |
|---|---|
| `port` | Web port (default 8787). |
| `sshPath` | Path of the `ssh` program (optional). Default: on Windows the built-in OpenSSH (`System32\OpenSSH\ssh.exe`, else `ssh` from `PATH`); elsewhere `ssh` from `PATH`. |
| `collectorPaths` | Folders with extra collector modules (`*.mjs`). `~` is your home folder. |
| `machines[].id` | Short name: lowercase letters, digits, `-`, `_`. Unique. |
| `machines[].name` | Shown in the card (default: the id). |
| `machines[].transport` | `local` (this machine) or `ssh`. |
| `machines[].os` | `windows`, `macos` or `linux`: decides the shell (PowerShell or sh) and which collectors apply. |
| `machines[].ssh` | `host`, `user` (optional), `identityFile` (optional), `port` (optional). Needs key login: ssh runs in batch mode and never asks for a password. The host must already be in your `known_hosts`: run `ssh <user>@<host>` once by hand and accept its key (see [Security notes](#security-notes)). |
| `machines[].intervalMs` | Poll interval. Default 3000 (local), **5000 for a local Windows machine** (every poll starts PowerShell, about half a second of CPU: at 3 s that is roughly 15 % of a core) and 5000 (ssh). The minimum is 1000 (local) and **5000 (ssh)**. |
| `machines[].timeoutMs` | Hard timeout of one poll (default 10000 local, 8000 ssh). The process is killed after that. |
| `machines[].paused` | `true`: not polled, shown as "Paused". |
| `machines[].collectors` | List of `"id"` or `{ "id", "options", "intervalMs", "enabled" }`. Default: `health` and `processes`. A collector may be listed twice (two `flag-file` entries with different paths). A per-entry `intervalMs` is a whole number of at least the machine's minimum. |

### Polling

Every poll of a machine is **one** call: the scripts of all enabled collectors are combined into one command
(sections with random markers), run once, and each collector parses its own section. Over SSH that is one connection per
poll. A machine that does not answer shows "Offline" with its last good data greyed out; it never delays the others.
A poll that hits its timeout but still returned some data shows "Degraded" with the timeout as the reason, not a plain "Online". When ssh cannot connect, the card shows ssh's own message ("Connection timed out", "Permission denied", "host key not trusted").
A collector can also ask to run less often (the heavy-queue, Ghidra and progress-log collectors run at most every 4 s, `gpu` every 5 s).

### Built-in collectors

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
pattern that repeats a group which itself repeats (`(a+)+`, `(\w+\s?)*`, `(a+){2,}`) when the config is loaded. That check is
best effort: it does not see overlapping alternations such as `(a|a)+`. Keep patterns simple and anchored, and only put
patterns you wrote yourself in the config. Per rule the patterns are tried name first, then path, then the command line,
and the rest is skipped at the first miss.

### Job rows

Every job (a build, a test run, a Ghidra analysis, a job from your own collector) is one row with a **state badge**: the kind (`build`, `test`, `analysis` ...) while it runs, then `queued`, `done` (green), `failed` (red) or `degraded` (orange); the dot before the label pulses blue while it runs. A thin **bar** shows how far it is when the collector can say; a hatched bar and a "≈" mean the total is an estimate (the bar is never drawn from an invented total). **Click a row** (or focus it and press Enter or Space) to open it in place: the facts the collector listed (process ids, start time, CPU time, memory and peak memory, the command), named sections (what rustc is compiling, the analyzer phases, the child processes), the last log lines and the history. Open rows stay open across updates, and the page keeps its address in step (`http://127.0.0.1:8787/#open=<machine id>/<job id>,...`, no history entries, at most 50 rows), so a reload or a bookmark opens the same rows again. A row's CPU is shown in **cores** ("1.1 cores": the processes' CPU time per second, summed; the same meaning on Windows, macOS and Linux), and the open row says "1.1 of 12 cores · 10% of the machine" with the plain percent of one core below it. Every collector fills one generic [job schema](docs/collectors.md#the-job-schema); the page does not know which collector made a row.

### Ghidra rows

The `ghidra` collector reads the newest projects in `projectsDir` (any of `<name>.ghidra.log`, `<name>.progress.log`, `<name>.analyze.out`) and shows one row per project:

- **running**: a `java … AnalyzeHeadless <folder> <name>` process exists. The row shows elapsed time, CPU, memory (and its peak), the last log line (the current analyzer) and the phase: Ghidra's headless run prints no percentage, so it says "phase N · analyzer" (N counts the analyzers that have logged since `ANALYZING all memory and code`; there is no total). If an earlier run of the project is known (a `done in N min` line left in its `progress.log`, or a run this monitor watched finish) there is also a bar, hatched and labelled as an estimate from that run.
- **done**: no process, and the log has Ghidra's success marker `REPORT: Import succeeded` or `REPORT: Save succeeded` (from `HeadlessAnalyzer`), or the last `progress.log` line is `<time>Z done in N min: …`. The row shows when it finished and how long it took.
- **failed**: no process and the last `progress.log` line is `<time>Z failed after N min: …`, or the log shows `Abort due to Headless analyzer error: …` (Ghidra's own end for an uncaught error: an `OutOfMemoryError` shows as "out of memory (Java heap space)"), `REPORT: Analysis timed out at N seconds`, `REPORT: Import failed`, `REPORT: Save failed`, `Error during analysis`, a `REPORT SCRIPT ERROR` or an `ERROR` line with no success marker after it, or nothing at all ("ended without a success marker", after the log has been quiet for 20 s).

A `<name>.ghidra.log` that every run appends to is read from its **last run** only (from the last `HEADLESS: execution starts` line, else the last `REPORT: Processing input files`, else the whole log), so an old out-of-memory does not fail a later success and the duration is the last run's; a log is read from its last 8 MB at most. Limits: a run that imports several files is one row (the project name; the first `-import` file), and one failed file makes the run `failed`; an `OutOfMemoryError` that Ghidra survived (logged, then the run went on and succeeded) still shows as `failed`, because the log cannot say that it recovered. `analyzeHeadless <dir> <project>/<folder>` is matched by the part before the `/`. The `recentMinutes` option was renamed `keepFinishedHours` (hours); the old name is refused.

Done and failed rows stay for `keepFinishedHours` (24; `0` hides them) and then drop off. A project with a running process is always shown. Log content never decides anything about the monitor itself: every log line the script prints carries a `>` prefix, so a line that looks like a marker is only text.

### Cargo rows

A `processes` row whose tree has `cargo` or `rustc` in it shows, besides CPU, memory, peak memory and elapsed time: the cargo command (`test -p crate --release …`), the profile and target folder (read from the rustc `--out-dir`), how many `rustc` run in parallel and which crates (`--crate-name`, crate type, edition, `opt-level`, longest running first), whether the linker (`link`, `lld-link`, `ld`, `rust-lld`, `cc` …) runs, how many build scripts and test binaries (`target/<profile>/deps/<name>-<hash>`) run. With `targetDirs` the row also counts the **units cargo rebuilt since the job started**: the units are the folders cargo writes in `<target>/<profile>/.fingerprint/` (older cargo) or `<target>/<profile>/build/<package>/<hash>/fingerprint` (newer cargo) when it builds a unit; their modification time is compared with the start of the cargo process. A unit that was up to date is not touched, so this counts what was rebuilt, not all units. The bar appears once the same cargo command (same project, subcommand, packages and flags) has run before while the monitor was watching: the number of units that run rebuilt is the estimate (hatched, "≈", `est.`). Without such an earlier run there is only the count. The script reads those folders only while a `cargo` or `rustc` process exists, and lists only the units written since the **oldest running `cargo` or `rustc`** started (at most the last 500 ten-second buckets, about 83 minutes), so its output stays a few hundred bytes however big the target folder is. The count is an estimate, with these limits:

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

## Collectors (plug-ins)

A collector is one `.mjs` file that exports `id`, `title`, `os`, `script(os, options, helpers)` and
`parse(stdout, options, ctx)`. Put your own in a folder and name it in `collectorPaths`: no fork needed. The API, a
minimal example and the rules for safe scripts are in [docs/collectors.md](docs/collectors.md).

## Security notes

- **Read-only by design.** The built-in scripts only read. A collector is code you choose to load, so read third-party ones before you add them to `collectorPaths`.
- **Loopback by default, but not private on a shared machine.** The server binds `127.0.0.1` and rejects requests whose `Host` header is not the loopback address (DNS-rebinding guard). There is no login in this mode: **any other user account on the same computer can read `/api/state`** (machine names, process names, project names, paths in labels). On a shared or multi-user machine use a firewall rule, or do not run it there.
- **`--lan` needs the token.** A random token is generated at every start. Requests without it get `403`. Opening the URL once sets a `HttpOnly; SameSite=Strict` cookie and redirects to the same address without the token. The traffic is plain HTTP: use it on a network you trust, or put it behind your own TLS proxy. **The token is printed on stdout and, unless you pass `--no-browser`, is on the command line of the program that opens the browser** (`rundll32`, `open` or `xdg-open`), where other local users can see it in the process list. Treat it as a password for the session: it changes at every start.
- **GET only.** Other methods get `405`. The page is served with a strict Content-Security-Policy (no inline script, no remote content). Machine data is only ever set as text, never as HTML.
- **No injection.** Config values and machine output never become shell syntax. Values that go into a script (paths, names) are validated and passed as single-quoted literals; the script itself is sent as base64 (`-EncodedCommand` or `base64 -d`; to a Windows machine over ssh it travels gzip-compressed on ssh's standard input, read by a small fixed `-EncodedCommand` stub). Local processes are started without a shell. SSH gets the user and host as separate arguments; the host and user are checked against a strict pattern. Windows helper programs (`powershell`, `taskkill`, `rundll32`, the built-in `ssh`) are started by their full System32 path, not found through `PATH` or the current folder.
- **SSH hardening.** ssh runs with `-a -x -T` and `BatchMode=yes` (no prompts, no agent or X11 forwarding), `ClearAllForwardings=yes`, `PermitLocalCommand=no`, `ControlMaster=no` and `ControlPath=none` (so a `~/.ssh/config` cannot add tunnels, a local command or a shared master connection), `UpdateHostKeys=no` and `StrictHostKeyChecking=yes`, a 3 s connect timeout and a hard kill of the local ssh process (and its process tree) after `timeoutMs`. ssh sends no hang-up to the remote command, so every remote script carries its own watchdog that ends the remote command `timeoutMs` + 2 s after it started: on Linux and macOS a background `sleep` then `kill -KILL 0` (the command's process group), on Windows a second runspace of the same PowerShell that runs `taskkill /t /f` on it. The watchdog only ends the monitor's own command. Quitting the monitor (Ctrl+C or SIGTERM) also ends every poll process that is running. **The monitor never writes `known_hosts`, and it refuses a host that is not in it.** Before the first poll of a new machine run `ssh <user>@<host>` once by hand (with the same key and port as the config), check the fingerprint and accept it. The card then shows "host key not trusted" until you do. Your `~/.ssh/config` is still read (host aliases, `ProxyJump`, `IdentityFile`), so keep it free of anything you would not want a read-only monitor to use.
- **The only writes are to your own config.** `add`, `remove` and `migrate` write the config file you point them at (atomic: a temp file in the same folder, then a rename; one rolling `<file>.bak`; refused when the file changed since it was read; a symlinked config stays a link). `migrate` without `--in-place` writes a new `<name>.v2.json` and never overwrites a file. None of them ever writes `known_hosts`. `add` asks an ssh machine which OS it runs (`uname -s`, then a fixed PowerShell one-liner) through the same hardened ssh as a poll (batch mode, no forwarding, strict host key, timeout and kill); a host that is not in `known_hosts` is reported with the command to run by hand, never accepted. The probe reads a marker line, so a chatty login banner does not matter. A login shell that is WSL (it answers Linux for a Windows host, `uname -r` mentions Microsoft) is refused with exit 3: pass `--os windows` or `--os linux`. `add --root` needs a version 2 file (run `migrate` first). `migrate` reports per machine when a project pattern now comes before a pattern the machine had, so jobs under that folder show the project label (`{wt|main}`) instead of the folder name.
- **Hot reload loads no code.** `serve` watches the config file and applies a valid change within about 2 s. An invalid file keeps the running config and shows the reason (never the file's text) as `config.error` in `/api/state`. Collectors are not loaded again, so a changed `collectorPaths` or `port` only produces a "needs a restart" warning.
- **Secrets stay out of the repo.** Host names, users, key paths and project names belong in your config only. `.gitignore` covers `config.json`, logs and screenshots; `npm test` includes a leak scan (see below).

## Development

```sh
node --test                              # all tests: parsers, config, collector loading, poller, server, leak scan
node bin/machine-monitor.mjs serve --demo
```

Tests use invented values (`host.example`, `alice`, `C:\work\demo`). Real command output used as a fixture must be scrubbed. `test/real-shell.test.mjs` runs the generated scripts against temp files: the POSIX ones under `/bin/sh` (on Windows under Git's `C:\Program Files\Git\bin\bash.exe`, skipped when it is missing) and the `processes` one under Windows PowerShell (skipped elsewhere).

**Leak scan.** `test/leakcheck.test.mjs` scans every tracked and not-ignored file (names and content) for IPv4
addresses, e-mail addresses and home-folder paths (the Windows, macOS and Linux user-profile roots; only the invented names `alice`, `demo`
and `a` are allowed), plus every word in an untracked `.leakcheck.local`
(one case-insensitive word or phrase per line; `#` starts a comment). The text chunks of PNG files (`tEXt`, `zTXt`, `iTXt`, `eXIf`)
are scanned too; what a screenshot shows is not, so look at it yourself. A failure prints file and line, never the word.
Keep your own private names there so they can never be committed by accident.

`node bin/machine-monitor.mjs leakcheck --history` runs the same scan over **every file version and commit message in the git
history** (a value that was committed and deleted again is still published with the history), and reports a commit author or
committer e-mail address that is not a GitHub `noreply` address. Run it before the first push; it is not part of `node --test`
because history cannot be rewritten by a test.

Layout:

```
bin/            command line entry
src/            config, poller, runner (local/ssh), script combiner, server, quoting, job schema cleaning (normalize), cargo command-line parsing, leak scan
collectors/     the built-in collectors, one file each
public/         the page (index.html, style.css, app.js)
examples/       example config and an example collector
docs/           collector API
test/           node --test files
```

## License

MIT, see [LICENSE](LICENSE).
