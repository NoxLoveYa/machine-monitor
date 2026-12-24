# machine-monitor

A live, read-only monitor for the machines you build and test on. One local web page shows, per machine, what is being
compiled, tested and analysed, the queue of heavy jobs, and the machine's health (CPU, memory, disks, power, GPU). Jobs
are grouped by project across all machines, so "what is `app` doing right now, and where" is one card.

![The command window with three demo machines](docs/screenshot.jpg)

*(The page at 1440 px, from `serve --demo`, with a running job selected; a failed job and a degraded machine are in the list. The machines and projects are invented.)*

- **Zero dependencies.** Node 22 or newer, standard library only. No `npm install`, no build step, no CDN.
- **Read-only.** It reads process lists, a few log tails and system numbers. It never starts, stops, claims or writes anything on a machine.
- **Local first.** It listens on `127.0.0.1`. `--lan` opens it to your network and then needs a random token.
- **Project-agnostic.** A project is stated once in the config (folder, worktree pattern, presets such as `rust-cargo`). Every machine then finds its builds, test runs and step logs, with no per-machine regular expressions.
- **One command to add or remove a machine.** `add mac --ssh alice@mac` asks the machine for its OS (read-only, host key checked first) and writes a short entry; `remove`, `list` and `expand` edit and show the file.
- **Hot reload.** A saved config applies within about 2 s without a restart. A broken file keeps the running config and shows the reason in a banner.
- **GPU.** Name, load, memory, temperature, power and encoder/decoder load for NVIDIA, AMD, Intel and Apple GPUs (the [`gpu` collector](#built-in-collectors)).
- **A page built for a screen that stays open all day.** One command window: four counters, a list (Machines, Running, Waiting, Branches, Recently finished), a bell with the alerts, and a detail pane, a `Ctrl`/`⌘`+`K` command palette, keyboard shortcuts and a WebGL light-beam background you can turn off. Dark theme in the style of modern developer tools. Motion is one-shot, and an idle page runs nothing but the background (see [The page](#the-page)).
- **Extensible.** Machines and what is read from them are config. New sources are small plug-in modules ([collectors](docs/collectors.md)).
- Windows, macOS and Linux machines, local or over SSH.

## Quick start

```sh
node bin/machine-monitor.mjs init                 # writes a starter config (version 2) with only this machine
node bin/machine-monitor.mjs add mac --ssh alice@mac --name "Mac mini"   # add an ssh machine (see below)
node bin/machine-monitor.mjs list                 # machines, projects and collectors; no ssh, no polling
node bin/machine-monitor.mjs remove mac           # take it out again
node bin/machine-monitor.mjs                      # serve: starts the page and opens it
```

`add` for an ssh machine first asks it which OS it runs (`uname -s`, then a fixed PowerShell one-liner) through the same
hardened ssh as a poll. **The machine's host key must already be in your `known_hosts`**: `add` never writes it. If it is not,
nothing is written and the command prints the `ssh` line to run once by hand; run it, check the fingerprint, accept it, then
run `add` again. With `--os windows|macos|linux` the entry is written even when the machine cannot be reached now (the same
text is then a warning). A running `serve` picks the change up within about 2 s. `--dry-run` shows the result and writes nothing.

`monitor.ps1` and `monitor.sh` are thin launchers for the same command.

## Commands

`machine-monitor [command] [options]`. Without a command it is `serve`. An option that a command does not take is a usage
error (exit 2), not ignored.

| Command | What it does | Options (besides `--config`, `--profile`, `-h`/`--help`) |
|---|---|---|
| `serve` (default) | Start the web page. A changed config file is applied within about 2 s (see [Hot reload](#hot-reload)). | `--port`, `--lan`, `--no-browser`, `--demo` |
| `engine` | The data side of the desktop app: JSON lines on stdout, commands on stdin, no web page and no port (see [Engine](#engine)). | `--demo`, `--scenario` |
| `init` | Write a starter config (version 2, this machine only) if there is none. Never overwrites. | none |
| `check` | Validate the config, load the collectors, poll every machine once and print what was found, plus config warnings. Exit code 1 if a machine is offline or degraded, or a job breaks a [job policy](#job-policy). | none |
| `add <id>` | Add a machine to the config file. Keeps the previous file as `<file>.bak`. | `--ssh [user@]host` (an ssh machine; without it: this computer), `--ssh-port <n>`, `--key <file>`, `--os auto\|windows\|macos\|linux`, `--name <text>`, `--root <path>` (folder holding the project checkouts on that machine), `--paused`, `--no-probe` (do not ask the machine for its OS; needs `--os`), `--dry-run` |
| `remove <id>` | Remove a machine from the config file (backup `<file>.bak`). A version 1 file keeps at least one machine. | `--dry-run` |
| `list` | The machines, their projects and collectors. No ssh, no polling. | `--json` (for scripts) |
| `expand [<id>]` | The collector entries each machine runs once defaults and projects are applied, as JSON. Use it to see what a project produced. | none |
| `migrate` | Turn a version 1 config into version 2: writes `<name>.v2.json` beside it and never overwrites a file. See [Version 1 files](#version-1-files). | `--in-place` (replace the file after copying the original to `<name>.v1.bak.json`), `--dry-run` (show the result, write nothing) |
| `leakcheck` | Scan the repository files for private values (see [Development](#development)). Exit code 1 on a hit. Run it before you publish. | `--history` (every stored file version and commit message too) |

| Option | Meaning |
|---|---|
| `--config <file>` | Config file. Default: `%APPDATA%\machine-monitor\config.json` on Windows, `$XDG_CONFIG_HOME/machine-monitor/config.json` (else `~/.config/...`) elsewhere. |
| `--profile <name>` | The config file `<name>.json` in the folder of the default one (`name`: lowercase letters, digits, `-`, `_`). Not together with `--config`. See [Using it for several projects](#using-it-for-several-projects). |
| `--port <n>` | Web port. Default from the config, else 8787. `0` picks a free one. |
| `--lan` | Listen on all interfaces; every request needs the token printed at start. |
| `--no-browser` | Do not open the page. |
| `--demo` | Serve three invented machines and one invented project (no config needed; no hot reload). |

**Exit codes.** `0` ok. `1` invalid config, file error, machine id taken or unknown, a bad value for a known option
(`--os bogus`, `--ssh-port 0`, a relative `--root`), a `check` with an offline or degraded machine, or `leakcheck` found
something. `2` wrong command line (unknown command or option, an option the command does not take, missing or extra
arguments, `--config` together with `--profile`, `--in-place` with `--dry-run`, `--ssh-port` or `--key` without `--ssh`).
`3` `add` could not probe the machine's OS (host key not trusted, ssh failed, a WSL login shell): nothing was written.

### Engine

`node bin/machine-monitor.mjs engine [--config <file>]` (or `--demo [--scenario busy|idle|away]`) is what the desktop app
starts as a child process. The messages are in [docs/app-protocol.md](docs/app-protocol.md); recorded ones are in
`test/fixtures/app/`.

- It polls, reloads the config and keeps the history as `serve` does. It ends when stdin closes or on `{"type":"quit"}`,
  and takes its ssh processes with it.
- Stdout holds protocol lines only; the log is on stderr, which the app has to read. A reader of stdout that is slow gets
  the latest `view`, not a backlog.
- Read marks, open alerts and mutes are kept in `engine-state.json` in the folder of the default config (the web page
  keeps its own in the browser). A file that cannot be read as such is renamed to `engine-state.json.broken`. With
  `--demo` they are kept in memory.
- Without a usable config it sends one `problem` line and waits: start it again once the config is there.
- While the window is hidden it polls a quarter as often. A `persistent` machine keeps its pace.

### Desktop app

`app/` is the Windows app over the engine (Rust and Slint; it needs Node.js 22 or newer to run). It lives in the tray:
**Ctrl+Alt+M** shows and hides its window, closing the window only hides it, and Quit in the tray's menu ends it. Its
settings are in `%APPDATA%\machine-monitor\app.json`, the engine's log in `%LOCALAPPDATA%\machine-monitor\`.

```powershell
cd app
cargo run --release -- --demo            # also --config <file>, --replay <file.jsonl>, --engine <script>, --tray, --light
cargo test --workspace                   # plain `cargo test` runs the root package only
cargo clippy --workspace --all-targets -- -D warnings
.\installer\build.ps1                    # release exe, engine folder and per-user setup (Inno Setup 6) in installer\output
```

## Config

The config is a JSON file **outside the repository**. It is data only; it is never run as code. The complete example
below is [`examples/config.example.json`](examples/config.example.json). `"version": 2` turns on projects, presets and the
short machine forms; a file without `version` is [version 1](#version-1-files) and still loads.

```json
{
  "version": 2,
  "port": 8787,
  "defaults": {
    "collectors": ["health", "gpu", "processes", { "id": "top", "options": { "count": 3 } }],
    "roots": { "windows": "C:\\work", "macos": "~/work", "linux": "~/work" }
  },
  "projects": [
    {
      "id": "app",
      "name": "App",
      "folder": "app",
      "worktree": "-wt-(?<wt>[\\w-]+)",
      "presets": {
        "rust-cargo": { "targetDir": "target/dev" },
        "step-log": { "log": "target/dev/checks.log", "jobMatch": "checks\\.(ps1|sh)", "step": "^=== ", "stepDone": "^(PASS|FAIL):" }
      }
    }
  ],
  "machines": [
    {
      "id": "desktop",
      "name": "Desktop",
      "os": "windows",
      "root": "D:\\work",
      "collectors": [
        { "id": "ghidra", "project": "app", "options": { "projectsDir": "D:\\ghidra\\projects", "keepFinishedHours": 24 } },
        { "id": "openchamber-heavy", "options": { "node": "C:\\Apps\\OpenChamber\\Server.exe", "script": "C:\\Apps\\OpenChamber\\heavy.cjs" } }
      ]
    },
    {
      "id": "mac",
      "name": "Mac mini",
      "os": "macos",
      "ssh": "alice@mac",
      "collectors": [{ "id": "ghidra", "project": "app", "options": { "projectsDir": "~/ghidra/projects" } }]
    },
    {
      "id": "laptop",
      "name": "Laptop",
      "os": "windows",
      "ssh": { "host": "laptop.example", "user": "alice", "identityFile": "~/.ssh/monitor_key" },
      "projects": { "app": { "presets": { "step-log": false } } },
      "collectors": [{ "id": "flag-file", "name": "busy", "options": { "path": "C:\\work\\busy", "label": "Busy flag" } }]
    }
  ]
}
```

What this gives: every machine runs `health`, `gpu`, `processes` and `top` (the defaults). The project `app` is applied to
every machine: the checkout is `<root>/app` and its worktrees `<root>/app-wt-<name>`. On `desktop` the root is `D:\work`, on
`mac` it is `~/work` (from `defaults.roots`), on `laptop` `C:\work`. Cargo builds under `…\app*\target\dev` get the
"units rebuilt" bar, and the check script's log gets "step N of M" on the running jobs (not on `laptop`, where the preset is
turned off). `node bin/machine-monitor.mjs expand desktop` prints exactly what a machine ends up with.

### Top level

| Field | Meaning |
|---|---|
| `version` | `2`. Absent or `1`: [version 1](#version-1-files). Any other value is an error. |
| `port` | Web port (default 8787). |
| `sshPath` | Path of the `ssh` program (optional). Default: on Windows the built-in OpenSSH (`System32\OpenSSH\ssh.exe`, else `ssh` from `PATH`); elsewhere `ssh` from `PATH`. |
| `collectorPaths` | Folders with extra collector modules (`*.mjs`). `~` is your home folder. |
| `steering` | Optional. The limit and the words of the [steering figures](docs/steering.md) that belong to one setup. `desktopWaitMinutes` (1 to 1440, default `60`): the wait after which the machine that dispatches the jobs should take one itself (it is a candidate for idle capacity only past this, and a wait over it is an error alert). `dispatcherRole` (default `"desktop"`): what that machine is called in "the desktop should take it". `waitEstimateLabel` (default `"laptop wait"`): what the producer's `placement.waitEstimateMin` is an estimate of, in "laptop wait ~35 min". Texts are 1 to 30 characters. Applied on a reload. |
| `defaults.collectors` | The collector entries every machine starts from. Default `["health", "processes"]`. |
| `defaults.roots` | `{ "windows"?, "macos"?, "linux"? }`: the folder that holds the project checkouts, per OS. |
| `defaults.jobPolicy` | The [job policy](#job-policy) of every machine that has none of its own. |
| `projects` | List of projects (below). Optional. |
| `machines` | List of machines (below). May be empty: the page then says how to add one. |

### Projects

A project is stated once and applies to every machine (a machine can opt out or override, see below).

| Field | Meaning |
|---|---|
| `id` | Short name: lowercase letters, digits, `-`, `_`. Unique. |
| `name` | Shown on the page, 40 characters at most (default: the id). |
| `folder` | Folder name of the main checkout, a plain name (`app`), not a path. Two projects without `match` may not share a folder. |
| `worktree` | Optional pattern for the worktree suffix, with a group named `wt`: `"-wt-(?<wt>[\\w-]+)"`. The folder `app-wt-docs` is then the worktree `docs` of `app`; the main checkout is `main`. |
| `label` | Template of the worktree label (default `"{wt\|main}"`). |
| `match` | Optional pattern that replaces the derived one. The derived pattern finds `folder` (plus the worktree suffix) after a path separator and before a separator, space, quote or the end, so it does not match `application`. It misses a relative path that starts at the checkout (`--manifest-path app/Cargo.toml`): give a `match` to widen it. `expand` shows the pattern. |
| `roots` | Optional `{ "windows"?, "macos"?, "linux"? }` for this project only. |
| `presets` | `{ "<preset>": { options } }`, see below. An unknown preset is an error that lists the known ones. |

A **root** is an absolute path (`C:\work`, `\\server\share`, `/srv/work`) or starts with `~`. It may not contain `* ? [ ]`
or a line break. The first of these that is set wins: `machines[].projects.<id>.root`, `machines[].root`,
`projects[].roots.<os>`, `defaults.roots.<os>`. With no root at all the project still gives the `processes` collector its
pattern (so jobs show project and worktree), but the path presets are skipped and `check`, `expand` and the page's warning pill say
`no root for project app: patterns only`.

Presets turn a project into ordinary collector options. They only build values; the collectors validate and quote them like
hand-written ones. Preset paths are relative to the project folder, written with `/`, with no `..` and no `* ? [ ]`; the glob
`<root>/<folder>*` covers the main checkout and every worktree folder.

| Preset | Options (any other key is an error) | What it adds |
|---|---|---|
| `rust-cargo` | `targetDir` (default `"target"`) | `<root>/<folder>*/<targetDir>` in the `processes` entry's `targetDirs`: the "units rebuilt" count and bar of [Cargo rows](#cargo-rows). |
| `step-log` | `log` (required), `jobMatch`, `step`, `stepDone`, `total`, `activeMinutes` | An entry named `progress-log@<project id>` that reads `<root>/<folder>*/<log>` and puts "step N of M" on the running jobs of this project, one entry per project so that estimates stay apart. The options mean what they do for [`progress-log`](#built-in-collectors). |

### Machines

| Field | Meaning |
|---|---|
| `id` | Short name: lowercase letters, digits, `-`, `_`. Unique. |
| `name` | Shown in the card (default: the id). |
| `ssh` | Either a string `"[user@]host"` (split at the last `@`) or an object `{ "host", "user"?, "identityFile"?, "port"? }`. The port and the key need the object. Needs key login: ssh runs in batch mode and never asks for a password. The host must already be in your `known_hosts` (see [Security notes](#security-notes)). |
| `transport` | `local` or `ssh`. Optional: it is `ssh` when `ssh` is set, else `local`. A value that contradicts `ssh` is an error. |
| `os` | `windows`, `macos` or `linux`: decides the shell (PowerShell or sh) and which collectors apply. Required for ssh machines (`add` writes it); a local machine defaults to this computer's OS. |
| `root` | The folder that holds the project checkouts on this machine. |
| `projects` | Per-project overrides: `{ "<project id>": false }` leaves the project out of this machine; `{ "<project id>": { "root"?, "presets"? } }` sets a root and shallow-merges preset options (`"step-log": false` turns one preset off). An unknown project id is an error. |
| `inherit` | `false`: do not start from `defaults.collectors` (what `migrate` writes for a version 1 machine that listed its collectors). Default `true`. |
| `collectors` | Entries merged over the defaults, see below. |
| `intervalMs` | Poll interval. Default 3000 (local), **5000 for a local Windows machine** (every poll starts PowerShell, about half a second of CPU: at 3 s that is roughly 15 % of a core) and **15000 (ssh)**: every ssh poll is a new login that starts a shell on the machine, and at 5 s one machine saw 733 logins in 30 minutes. The minimum is 1000 (local) and **5000 (ssh)**. |
| `persistent` | `true` (ssh machines only): one ssh login that stays open and prints a frame every `intervalMs`, instead of a login per poll. The login is reopened when it drops, after one interval; a session that ended within three intervals counts as a failed try, whatever it printed, and the wait before the next one doubles (one interval, two, four, up to a minute: a host that accepts the login and drops it again is not logged in to every interval) and when no frame comes for `timeoutMs` + two intervals. A collector with a longer `intervalMs` than the machine runs in every k-th frame. The remote loop ends by itself when the connection goes (POSIX: its next write fails, and a watchdog at the top of every frame ends the session `timeoutMs` + 2 s into a frame that hangs; Windows: it waits for the end of standard input, whatever the script is doing). A machine whose last report is older than two intervals + `timeoutMs` shows as offline ("last seen"), with its data greyed out. Default off. |
| `timeoutMs` | Hard timeout of one poll (default 10000 local, 8000 ssh). The process is killed after that. |
| `paused` | `true`: not polled, shown as "Paused". |
| `jobPolicy` | Which kinds of job should not run on this machine, see [Job policy](#job-policy). Replaces `defaults.jobPolicy` as a whole. |

A machine starts from `defaults.collectors` (unless `inherit` is `false`), then gets the entries of every project it takes
part in (`progress-log@app`, and `targetDirs` added to `processes`), then its own `collectors`. The short form
`{ "id": "mac", "os": "macos", "ssh": "alice@mac" }` is a complete machine.

**Collector entries** are `"id"` or `{ "id", "name", "options", "intervalMs", "enabled", "project" }`:

- `name` is the key for merging (default: the id). It is needed only to list a collector twice on one machine (two `flag-file` entries with different paths need two names).
- `project` is a project id. Jobs of this entry that carry no project of their own get it, so a Ghidra analysis can be shown under `app`.
- `intervalMs` is a whole number of at least the machine's minimum. `enabled: false` removes the entry of that name, including one from `defaults.collectors` or a preset.

**Merge by name.** An entry with the name of an earlier one (a default, a preset entry, `progress-log@app`) must have the same
`id`; its `options` are merged key by key (the later value wins), and `intervalMs`, `enabled` and `project` replace. The same
name twice in one list is an error. An entry that overrides a preset entry which was not made (no root, preset turned off,
project left out) is dropped with a warning. Entries that come from the defaults or a preset for a collector that does not run on the
machine's OS are skipped; an entry in the machine's own list that does not run on its OS is an error.

**`processes` and projects.** Projects append to the `processes` entry: its own `projectPatterns` come first, then one pattern per
project, then the built-in default pattern, which is kept only if the entry had no `projectPatterns` of its own (an explicit
list replaces the defaults, as before). `targetDirs` are the entry's own plus the projects' globs, without duplicates. A machine
with no `processes` entry gets a warning and nothing from its projects.

### Job policy

Builds and tests belong on the machines made for them. A **job policy** makes the monitor say so when one runs where it should
not: on the machine you work on, for example. It reads the jobs the collectors already found and changes nothing on any machine.

```json
{
  "version": 2,
  "defaults": {
    "jobPolicy": {
      "warnKinds": ["build", "test"],
      "allow": ["run-nightly\\.sh"],
      "fallback": "--local\\s+\"(?<reason>[^\"]*)\""
    }
  },
  "machines": [
    { "id": "main", "name": "Main" },
    { "id": "builder", "ssh": "alice@builder", "os": "linux", "jobPolicy": { "warnKinds": ["analysis"] } }
  ]
}
```

| Key | Meaning |
|---|---|
| `warnKinds` | Job kinds (`build`, `test`, `analysis`, or the `kind` your own collector sets; case does not matter) that should not run on this machine. Without it the policy does nothing. |
| `allow` | Patterns (case-insensitive regular expressions, written like the `processes` rules, with the same safety check; an empty pattern is refused). A job is allowed, and shown as any other, when one matches its own command line **or the command line of any of its parent processes** (up to 16 levels). A job from a collector with no process (it only has a label and detail) is matched on that text. |
| `fallback` | One pattern, matched in the same places. A match means the job runs here on purpose: it is not a warning but is marked "runs here as a fallback". A named group `(?<reason>...)` is shown as the reason. An `allow` match wins over `fallback`. |

Only a job that is running (or degraded) on a machine that answers is judged. The reason for a fallback has to be in a command
line, so let the program that starts the job put it there: in the example a launcher script run as
`launch.sh --local "remote machines offline" cargo build` makes the build a fallback with that reason. The machine's own
`jobPolicy` replaces the default as a whole (a machine with `"jobPolicy": {}` has none). A bad pattern is a config error that
names the key (`machines[0].jobPolicy.allow[1]: invalid pattern ...`). `allow` or `fallback` without `warnKinds` is a config
warning: nothing is judged.

**With a [job journal](docs/job-journal.md), the scheduler's word counts.** A process row that the server links to a journal
entry (its run id, or the entry's id, is in the command line) takes its verdict from the entry: a placement of `fallback` or
`owner` reads as a fallback, with the entry's reason; any other placement (`fastest`, `only`, `pinned`, `direct`, `fixed`) gives no
verdict, because the scheduler put the job there on purpose. A row that no entry claims is judged as above, so a `cargo test` that
somebody started by hand still warns. The change is made when `/api/state` is served; the patterns are not touched. A row that
only runs in the worktree of a running job (no run id, no dispatcher: a program the job launched) is not taken over: it stays a row
with its own verdict (a `warn` stays a `warn`), marked "in the worktree of: <job>" with a link to the job, and it is not counted as a
second running job.

Limits of the match:

- **A marker in the middle of a long command line is not seen on Windows.** The Windows probe keeps only the first 400 and the
  last 1000 characters of a command line over 1500 characters, so put the marker (a script name, a `--local "..."` flag) near
  the start or the end.
- **An unreadable command line is skipped.** A process that is elevated, or otherwise closed to the monitor, has an empty
  command line and matches no pattern. Its parents still do.
- **One `allow` marker anywhere in the 16 levels above a job allows every build under it.** If the pattern also
  matches a process high in the tree (a terminal or an editor), every build started under it is allowed. Anchor the patterns
  (`^node .*run-nightly\.sh`) so that only the process you mean matches.
- **Background checkers are the usual `allow` case.** Your editor's language server runs `cargo check` or `tsc` all day on the
  machine you work on; allow it by a pattern for its command line (such as `language-server`) rather than a warning every time.

Where a verdict shows:

- **List and panes.** A warned job's row says "should run on another machine" with an amber corner dot, and all warned jobs
  are one alert per machine ("3 jobs should run on another machine") that opens the first of them. Its pane opens with an amber banner, and the machine's card and pane count such jobs. A fallback
  row says "runs here as a fallback" (with the reason) in plain grey: it is not an alert. The Overview sentence counts the warnings.
- **`check`** prints a line under the machine for each job with a verdict, and exits 1 if any job warns. A fallback is only printed.
- **`/api/state`** carries it on the job as `policy`: `{ "state": "warn" }` or `{ "state": "fallback", "reason": "..." }`; jobs
  with no verdict, and every job of a machine that is not online or degraded, have no `policy` key. The command lines the patterns ran on are not in the state.

### Version 1 files

A file without `"version"` (or with `1`) loads exactly as before: a listed `collectors` replaces the default `health` and
`processes`, `machines` must not be empty, and `projects` or `defaults` in it are ignored with a warning (they need
`"version": 2`). The shorthands (string `ssh`, inferred `transport`, local `os`) work in both versions, so `add` writes the
same entry into either. `add --root` needs a version 2 file. [`examples/config.v1.example.json`](examples/config.v1.example.json)
is a version 1 file.

`migrate` converts it. It extracts the project patterns that machines repeat into `projects` (folder, worktree pattern,
`rust-cargo` and `step-log` presets, the machine's path as `projects.<id>.root`), writes `inherit: false` for machines that
listed their collectors, and checks per machine that the version 2 result still contains everything the version 1 file ran,
in the same order. A project that would lose something goes back onto the machine as it was. It never guesses another machine's
paths. A pattern it cannot read as `folder` plus optional worktree suffix stays where it was (`left as it was: pattern …: <reason>`;
the bundled version 1 example is such a file). The report says per machine what happened, for example for a file whose
machines carried the `app` pattern:

```
projects: app (folder app)
workstation:
  moved to project app: patterns, target folder, progress-log (root C:\work)
  kept: health, processes, progress-log, ghidra, openchamber-heavy
laptop:
  gains: patterns of app
  labels change: jobs under app* show {wt|main} instead of the folder name (the new pattern comes first and matches only app after a path separator, not a bare app inside a command line)
  no root for app: patterns only
  kept: health, processes, flag-file, top
```

`gains` means the machine now also recognises the project's jobs; `labels change` means the project pattern now comes
before a pattern the machine had, so jobs under that folder show the project label instead of the folder name; `no root`
means no path was known for that machine, so only the patterns are added. A derived project pattern needs a separator in
front of the folder name (`...\app\...`, not `--manifest-path app/...`).

Without `--in-place`, `migrate` writes `<name>.v2.json` beside the file and refuses to overwrite one that exists. With
`--in-place` it first copies the original to `<name>.v1.bak.json` (`<name>.v1.bak-2.json`, `-3` … when that exists), then
replaces the file atomically. `--dry-run` prints the result and the report and writes nothing. A file that is already version 2
reports "already version 2".

### Using it for several projects

One config can hold several projects: add them to `projects`. Every machine then watches all of them: each project that uses `step-log`
adds one `progress-log` section per machine (cheap, but it runs every 4 s even where the glob matches nothing). On a machine where a
project does not exist, leave it out with `"projects": { "other": false }`.

Or keep **one file per project** and select it with `--profile`:

```sh
node bin/machine-monitor.mjs --profile app serve --port 8787      # <config folder>/app.json
node bin/machine-monitor.mjs --profile tools serve --port 8788    # <config folder>/tools.json
node bin/machine-monitor.mjs --profile app add mac --ssh alice@mac
```

`--profile <name>` works with every command. Two profiles served at the same time need two ports (`--port 0` picks one).
There is no `extends` or include: a profile is a complete file.

### Hot reload

`serve` (not `--demo`) checks the config file every 2 s. A valid change is applied within about 2 s, without a restart:

| Change | Result |
|---|---|
| A machine is added | It starts polling at once (unless `paused`). |
| A machine is removed | Its poll is killed and it leaves the page at once. |
| A machine changes (collectors, interval, ssh, project roots …) | Its loop restarts with the new values. The cargo and step estimates it learned survive for entries that did not change. |
| Nothing about a machine changed | Untouched: no restart, no lost state. |
| `collectorPaths` or `port` changed | Not applied: a warning says "needs a restart". |

No code is loaded at runtime: the collectors found at start stay as they are, so a new collector file needs a restart. A
file that does not parse, fails validation or is deleted keeps the **running** config. The page shows a red banner
("Config not applied: the monitor keeps the last valid config") with the first reasons (never the file's text), and the next
valid save clears it. Warnings (a project without a root, a preset override that overrides nothing) show as a "1 warning" pill
in the bar. The same data is in `/api/state` as `config`.

### Polling

Every poll of a machine is **one** call: the scripts of all enabled collectors are combined into one command
(sections with random markers), run once, and each collector parses its own section. Over SSH that is one connection per
poll (a machine with `persistent: true` opens the connection once and gets a frame per interval, see [Machines](#machines); logins in 30 minutes: 360 at 5 s, 120 at the 15 s default, 1 persistent). The `gpu` collector starts `nvidia-smi` or a WMI query on every poll: leave it out of a remote machine's collectors, or set `"intervalMs": 60000` on it, when you do not look at that GPU (`"enabled": false` in the machine's entry removes one that comes from the defaults). A machine that does not answer shows "Offline" with its last good data greyed out; it never delays the others.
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
| `job-journal` | all | A folder of job files that a scheduler writes, one per job: where each job was placed and why, which machine ran it, how it ended. The server shows each job under the machine that ran it and folds the scheduler's own process into it, see [docs/job-journal.md](docs/job-journal.md). Read-only, at most every 4 s | `dir` (required), `machines` (the scheduler's names to machine ids), `keep` (100, at most 200) |
| `job-history` | all | **Optional.** Daily totals from the scheduler's `history.csv` (one row per finished job): jobs, busy time, failed and abandoned per day, per class and machine, and the gates per worktree. The journal holds only the last 100 jobs, about five hours. Reads the last `rows` lines, at most every 60 s (a read that went to the first of them leaves out its oldest, partial day and says how many days it covers); see [docs/steering.md](docs/steering.md#daily-totals-from-historycsv) | `path` (required), `days` (14, at most 60), `rows` (5000, at most 20000), `gateClass` (`^gate`) |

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

### Job rows

Every job (a build, a test run, a Ghidra analysis, a job from your own collector) is one row in the page's list: an icon for its kind (red cross when it failed), the label, the project and worktree it belongs to and the machine, and at the right a small bar with the percent while it runs and the collector knows a total, else the state (`running`, `waiting`) or when it finished (`4m ago`, red when it failed). A hatched bar and "~" mean the total is an estimate (the bar is never drawn from an invented total). **Select a row** (click, or the arrow keys) to open it in the detail pane: the big percent and a bar, tiles for the elapsed time, CPU, memory and the machine's load, the last log lines, the facts the collector listed (process ids, start time, CPU time, peak memory, the command), named sections (what rustc is compiling, the analyzer phases, the child processes) and the history. A long fact, such as a command line, is shortened until "Show more". The page keeps the selection in its address (`http://127.0.0.1:8787/#sel=job:<machine id>/<job id>`, no history entries), so a reload or a bookmark opens the same job; see [The page](#the-page). A job's CPU is shown in **cores** ("1.1 cores": the processes' CPU time per second, summed; the same meaning on Windows, macOS and Linux), with "of 12 on Desktop" under it. A job of a machine that is offline or paused reads "last seen 7m ago" and is grey: its numbers are the machine's last report, not live. Every collector fills one generic [job schema](docs/collectors.md#the-job-schema); the page does not know which collector made a row.

### Ghidra rows

The `ghidra` collector reads the newest projects in `projectsDir` (any of `<name>.ghidra.log`, `<name>.progress.log`, `<name>.analyze.out`) and shows one row per project:

- **running**: a `java … AnalyzeHeadless <folder> <name> … -import …` process exists. A process with `-process` and no `-import` is a script run over an already analysed project (for example a query server): it is never a running analysis, gets no estimate, and adds no row; its project keeps the row of its last analysis (done, failed), and the `processes` collector can show the process itself. A command line with neither `-import` nor `-process`, or one that cannot be read, is still treated as an analysis. The row shows elapsed time, CPU, memory (and its peak), the last log line (the current analyzer) and the phase: Ghidra's headless run prints no percentage, so it says "phase N · analyzer" (N counts the analyzers that have logged since `ANALYZING all memory and code`; there is no total). If an earlier run of the project is known (a `done in N min` line left in its `progress.log`, or a run this monitor watched finish) there is also a bar, hatched and labelled as an estimate from that run.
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

## The page

One floating window over a light-beam background (the beams come in at the window's top edge, wherever it is). On a tall screen (1280×1000 and up) the stage frames it: a faint horizon across the page at its top edge and two guides from its sides; from 1800 px the window is wider, from 2200×1300 it is drawn at 1.15 (CSS `zoom`, so the text stays sharp). From the top: the **command bar** (a search field, the connection pill, the clock to the minute and a "Jump to" button for the palette; on a touch screen the button is only an icon), a red strip when the config could not be applied, **four counters**, then the **list** on the left and the **detail pane** on the right, and a footer with the key hints (the fleet is said once, in the counters). The window does not change colour with the fleet: red is for an unread error (an alert, the bell's count, a failed word), nowhere else. On a screen of 900 px or less only the list shows and the detail slides over it.

- **Counters**, in this order, each a number with its word and one muted line: **Running** (`builder 4 · mac 1 · main 1`: where), **Waiting** (`longest 26m · p90 6m`: the longest wait now, and the p90 of the window once it has five waits), **Idle while waiting** (the machines with room while a job waits for them, `mac-mini 12m`; amber) and **Alerts** (the bell's count, red only when one unread is an error, with `2 errors` under it). A click selects the first thing the counter counts (the idle counter opens that machine, the alerts counter the panel). Running and Waiting count what the Running and Waiting sections list, row for row: a job once, never a gate, never a job whose dispatcher is gone (those have their own section and no counter). These are the only rolling digits of the page, and their strips are hidden from a screen reader: the button's name is the value and its word (`6 running`). On a screen of 900 px or less the four are a 2 × 2 grid, so all of them show with no sideways scroll.
- **The list.** The arrow keys move the selection, a click selects, and typing a letter anywhere starts a search that filters it. Three keys are shortcuts: `n` opens the alert panel, and while it is open `r` reads the alert the focus is on and `Shift`+`R` reads them all (with the panel shut, `r` is a letter again, and so is a Caps Lock "R"). The command palette's "Turn single-key shortcuts off" makes `n` and the digit keys letters too. The sections, in this order (an empty one is left out):
  - **Overview**: one row, with no header of its own. It is what the pane shows until you select something else. With a [job journal](docs/job-journal.md) it has a second row, **Jobs** ("last 100 · Laptop 61 · Mac 34 · Desktop 5 (3 fallback)"), which opens the Jobs pane.
  - **Alerts** (the bell in the command bar and the "unread alerts" counter; no list section): what needs a look, grouped, with a severity (`✕ ERROR`, `▲ WARN`, `● DOWN`, `i INFO`) and a read state. Open the panel with the bell or `n`; it has Unread, All and History tabs, one heading per branch and one for the fleet, and every alert has **Open** (selects what it is about) and **Read**. The kinds: a machine that does not answer (after 2 polls and 30 s: critical), a config error, a journal that cannot be read (critical); a failed job, a failed gate (its failing jobs are items of the one alert) and a job that hit its limit, grouped by command and branch ("queue.test.ps1 failed 2×"), all errors that last 8 hours unless read or fixed since; a wait of 10 minutes or more (a warning, an error from the steering limit, 60 minutes by default), grouped by the machine of its first reason; a machine idle while jobs wait; **a dispatcher that is gone** (all its entries are one alert, after they have been silent for 2 minutes); a job that breaks a [job policy](#job-policy); config warnings; a fail-first run that passed and a short-estimate desktop use (24 hours); a gate repeated more than 3 times in a day and an infra retry that passed (info). A failure that a later run of the same command in the same project and branch passed is "fixed since": no alert, no red count, a grey badge on its row that links to the passing run; a fail-first run (`expect: "fail"`) that failed is no failure ([the journal doc](docs/job-journal.md)). An alert is **read** by a click on it, its Read button, "Mark all read" or by selecting what it is about; it is unread again when the same thing happens again or gets worse. A new or returning error shows a toast for 8 seconds (never marking anything read). The read state and History (7 days, 300 records) are in this browser's `localStorage` (`mm.alerts.v1`); the server stays GET-only.
  - **Running** and **Waiting**: running and degraded jobs (grouped by machine, the longest elapsed first), and jobs that wait for a slot (the longest wait first), of the machines that answer, with a bar and percent where the collector knows a total. The word is **waiting**: "queued" is the data's word, never the page's. A journal job is **one row** in place of the process rows it is linked to and the dispatcher it is folded into: its second line has three parts at most, **branch, machine (or "waiting") and a short why** ("docs · Laptop · fastest free", "docs · waiting · held"; the why is `fastest free`, `pinned`, `only machine`, `fallback` or `-Local`, or the wait's reason kind: `held`, `full`, `exclusive`, `unreachable`; the class and the scheduler's own sentence are in the job's pane), one chip at most says `failed as expected`, `fallback`, `-Local`, `retried` or `infra` (the most telling), and the right column is the percent of its process, the elapsed time, "waiting 2m" or, when its machine does not answer, "Laptop not answering" (grey, and not counted as running); the same when the machine that dispatched it does not answer ("Main not answering · last seen 5m ago"): nothing says any more that it runs. A process row stays folded into its job when its machine stops answering. The same row is in Branches (the sentence says where it ran, never who dispatched it), Recently finished and the machine's pane.
  - **Not counted**: what is listed but is not a job of its own, so that Running and Waiting have as many rows as their counters: a gate (its jobs are the jobs), a process row that a counted job already stands for (it runs in that job's worktree), and a job of a machine that does not answer (grey: "Laptop not answering").
  - **Dispatcher gone (will be closed)**: live entries whose dispatcher process is no longer running (a session that was paused and its `job.ps1` killed, say). They are never in Running or Waiting and in no counter. The section is greyed and collapsed (a Show button, a search or a link to one of its rows opens it), one line per entry with how long ago the producer last wrote it ("written 4m ago"). An entry leaves it when the producer's sweep marks it stopped (after 10 minutes); it is then in Recently finished as stopped. The bell has one alert per dispatcher, not one per row.
  - **Machines**: every machine with its CPU, how many jobs run on it, and what is worth a flag: `▲ idle 12m` while jobs it could take wait, or `3 waiting for it`.
  - **Branches**: one row per project and worktree (then label groups and "Unassigned") **that has a running or waiting job, or an open alert**, with a sentence ("building on Desktop · failed on Mac 3m ago"). An idle branch is one search (or the palette's `#`, or the Jobs branch filter) away.
  - **Recently finished**: the six most recently finished jobs, failed ones too (a failure is also an alert behind the bell). A job title is readable: the launcher and the flags are cut (`powershell -NoProfile -File scripts\tests\queue.test.ps1` is `queue.test.ps1`, a gate is `gate`), and the full command is the first fact of the job pane.
- **The detail pane** shows what is selected:
  - **Overview**, the steering page, top to bottom: **one sentence** ("6 running, 14 waiting.", then at most two facts in this order: a machine that does not answer, a machine idle while jobs wait, a full machine while jobs wait: "Mac has been idle 12m while 3 jobs wait; Laptop is full."; "All quiet." when nothing runs or waits; it has no red, the alerts carry it); **Needs you** (the unread alerts of warning or above, at most three, the most severe first, each with Open and Read, "N unread · All alerts →" at its right, or one muted line "Nothing needs you."; two cards on a narrow screen); **Machines**, one **lane** per machine with at most four figures (CPU and memory bars, `2 running · 2 of 4 slots free` where a journal entry names the machine's slots, `9 waiting for it` or an amber `▲ idle 12m · 3 wait`; a machine that does not answer says `not answering · last seen 7m ago` in place of them, as its numbers are old); **Waiting** (the longest first, five rows, then "N more →") and **Running** (six rows, then "N more →") as compact rows (title, `branch · machine · why`, one state word with its time, or a percent and a bar); and **Today** ("212 jobs · 6h 40m busy · wait p90 6m · 1h 05m lost to failures and hangs", with a link to the steering figures; hidden without a job journal). With nothing running one quiet line says so, with the job that finished last as a link ("Nothing running. Last: Ghidra · … failed 1h ago"). The sparklines, GPU and disk are in the machine's pane. A count of zero in the counters is quiet grey, and a failure older than the counter's hour is grey text in the list (its corner dot stays red).
  - **The charts are full when the page opens.** The monitor keeps the last 5 minutes of every machine's CPU, memory and GPU load (one sample per good poll, at most 300 per machine, in memory only: a restart empties them; a machine removed by a config reload is forgotten) and serves them at `GET /api/history`: `{ "generatedAt": …, "windowS": 300, "machines": { "<machine id>": [[t, cpu, mem, gpu], …] } }`, `t` being the monitor's own clock at the end of the poll that got the report (the same `updatedAt` as in `/api/state`; it is not the remote machine's clock), the loads in percent and `null` for a series the machine does not report. A poll in which the collector that supplies the health did not run (one with a longer interval) adds no sample, and a clock that steps back drops the samples after the new time. It has the same protection as `/api/state` (GET and HEAD only, the token under `--lan`, `no-store`) and is gzipped when the browser accepts it (a few kilobytes a machine otherwise). The page asks when it loads, after a reconnect and when a tab hidden for more than 10 seconds is shown again, merges the answer with the samples it takes from `/api/state` (ordered by time, one point per report) and draws each chart on a time axis: one unit a second, a gap where a machine was silent for more than three of its intervals, the left edge fading out, and the line gliding left at the pace of the clock between two reports (`history.js`, `sparkline.js`).
  - **A job**: the percent (or, for a job with no total, the phase it is in with a hatched track), tiles for elapsed time, CPU in cores, memory and the machine (a tile with no value is not drawn, and a fact that contradicts another is not shown: "Log quiet for" a span longer than the job's elapsed time, or 0.0 cores for a job whose log just grew), the log tail (the time and level of each line are quiet, the message is the bright part), the facts the collector listed (only what the header does not already say), its sections and history. See [Job rows](#job-rows).
  - **A machine**: gauges for CPU, memory and GPU (each with its last 5 minutes as a sparkline) and disk, every GPU and disk, power, **Connection** (`ssh · one session · every 3s · last answer 1.2 s ago`), the notes and queues its collectors listed, its jobs and **the jobs waiting for it**. With a job journal one line under the jobs says where the last 100 jobs ran ("Last 100: 61 jobs here, 1h 52m busy; win-run 40 · gate 12") with a link "All jobs on Laptop"; a machine that runs the scheduler says "Dispatching 3 jobs: Laptop 2, Mac 1". A machine whose ssh host key is not in `known_hosts` shows what to do (see [Security notes](#security-notes)).
  - **A journal job**: where and why (the machine and the preferred one, the placement in the scheduler's words and the machines it passed over, who dispatched it and whether that process still runs: "running", "gone" or "not known", the gate it belongs to, and behind "Show more" the dispatcher's own process rows), a **timeline** in text (requested, waited 40s, attempt 1 on Mac dropped after 12s · infra: push failed, attempt 2 on Laptop 1m 42s · exit 0), the live numbers of the process it is linked to (elapsed, CPU in cores, memory, progress, log tail) or "starting on Laptop" / "no process seen on Laptop yet", and its facts (command, run id, log, exit code, wall time, queue wait). A gate lists its jobs. The pane of a linked process row points to its job.
  - **Steering block** (the Steering tab of the Jobs pane; [the figures](docs/steering.md)): **idle while jobs wait** first ("Laptop 31 of 32 threads idle for 39m, held for a gate, 6 waiting (win-build 6)"; the same line is an alert after ten minutes), then **waiting** (total wait, p90 and the jobs that waited over 5 minutes, per machine; the by-class table has the same columns), **time lost** (failed gates with the step, failed jobs outside a gate, hangs and limits, stops), **gates per branch and day** (more than 3 is flagged), **desktop** (what ran on the dispatching machine, with the producer's reason and its laptop wait estimate when it wrote them), **gates running** (the step each is in), **per day** (the optional [`job-history`](docs/steering.md#daily-totals-from-historycsv) collector) and **needs producer support** (what the journal does not carry yet). A job that has waited ten minutes, for any reason, is an alert with the reason the journal gives (held, full, exclusive, unreachable).
  - **The Jobs pane** (needs the [`job-journal` collector](docs/job-journal.md)): did the scheduler split the jobs the way you want? Four **tabs** (`t=queue|history|split|steering`, the Queue first): **Queue** is the live jobs (position and reasons: "2 of 3 · Laptop busy flag · Mac slot taken", "Mac unreachable since 14:02, 12m"; the jobs whose dispatcher is gone are not in it but in a greyed section under it, and no filter, group or count takes them for running or waiting), **History** is the newest 100 finished, **Split** is the figures of the whole window (one card per **machine**: jobs, busy time, a bar of the busy time cut by class with the legend in words, fallbacks, `-Local`, failures, infra failures and the time infra attempts cost; the **by-class table**: preferred machine, "ran there 34 of 36", where the others ran, fallbacks, failures, waits; each row is a two-line card on a narrow pane) and **Steering** is the block below. Queue and History have a toolbar, and every choice in it is in the address:
    - **Filters:** state (`st=running|waiting|failed|done`; the Queue shows Running and Waiting, the History Failed and Done, and a state of the other tab counts as none; *failed* is a failure that was not expected and is not fixed since, *done* every other finished job), machine chips, outcome chips (History only), branch (`b=<project>/<worktree>`), class, project, a **Wave** select (`w=`, shown only when an entry has a `wave`, the optional field of [the journal](docs/job-journal.md)) and a text search over label, machine, class, wave and run id.
    - **Sort** (`s=`): by default the running jobs (longest elapsed first), the waiting ones (longest wait first), then the finished ones (newest first); or `newest` (by request), `wait` (longest first), `duration` (longest first), `machine`, `branch` or `class`. A tie goes to the newest request.
    - **Group** (`g=none|machine|branch|class|state`): a header per group with its jobs and the p90 of their waits (from 5 waits).
    - **Save view** keeps the tab, filters, sort and group in this browser as `mm.jobs.view` in `localStorage`; the pane opens with it whenever the address names no Jobs setting. It is off while nothing is set, and says "View saved" when the view is the saved one. **Reset** forgets it and returns the pane to its defaults.
    - **Keyboard:** the tabs are one tab stop; `←` `→` move between them (and wrap), `Home` and `End` go to the first and last.

    Every number is text and the bars only repeat it; they glide once and draw at once with reduced motion. Only leaf jobs are counted (a gate is a line of its own), a finished job ran where its last attempt ran, a live one runs where its running attempt runs (between two attempts: nowhere yet), the jobs that ran on no machine are counted apart ("3 jobs ran nowhere (infra) · 4 gates") so the headline adds up ("last 100 finished + 3 live"), and the counting is the same as a scheduler's own history report: `test/fixtures/journal-100` and its `expected.json` pin it. Without the collector the pane says how to add it. A source that skipped files or stopped reading at its time budget says so in a note.
  - **A project**: the sentence, counts, its jobs across all machines and its last results.
  - **A config notice**: the error that kept the last valid config, or the warnings.
- **A machine that does not answer** (offline or paused): its jobs are not "running". Their rows and pane say "last seen 7m ago", are grey, and keep the last values readable; the machine's pane says "Not answering · last seen 7m ago". The Running section lists only machines that answer.
- **Address.** The selection is in the fragment, so a bookmark or reload restores it: `#sel=job:<machine id>/<job id>`, `machine:<id>`, `project:<project id>/<worktree>`, `label:<text>`, `unassigned`, `notice:config-error`, `notice:config-warnings`, `alerts` (opens the alert panel), `alert:<id>` (one alert in it), `run:<machine id>/<source name>/<entry id>` (a journal job), `jobs` (the Jobs pane, with `t=<tab>&st=<state>&m=<machine>&b=<project>/<worktree>&c=<class>&p=<project>&w=<wave>&o=ok|failed|infra|stopped&q=<text>&s=<sort>&g=<group>` for its tab, filters, sort and group) or `overview` (percent-encoded), and `f=running` for a filter. Older links still work: `f=attention` opens the alert panel, `#open=<machine id>/<job id>,...` selects the first of those jobs, `#m=<machine id>` selects that machine, and `#view=projects|machines|activity` selects the first row of that section. A selection that is gone falls back to the first row.
- **Command palette.** `Ctrl+K` / `⌘K` or `/` opens it; `?` opens it with the shortcut list. Type to jump to a machine, a project group or a job (fuzzy, accents and case ignored; each space-separated word must match; when something is written out as typed, results that only scatter its letters over three words or more are dropped, so "background animation off" finds the one action and not "cargo test"; only runs of two letters and word initials are lit); every result has an icon, and the machine or job state on the right. Prefixes narrow it: `>` actions (with a job journal: "Show Jobs", which opens the Split tab), `@` machines, `#` project groups, `!` jobs (journal jobs too: by label, class, machine and run id). An empty query lists the unread alerts, where to go and which filter to show; the actions "Open alerts" and "Mark all read" are there too. `↑` `↓` select, `Enter` selects the result and closes the palette, `Esc` closes it.
- **Keys.** These work anywhere on the page except in a text field:

  | Key | Does |
  |---|---|
  | `↑` `↓` | Move the selection in the list (from the list or the search field; inside the details or a log they scroll) |
  | `1` `2` `3` | Select the first row of Branches, Machines, Recently finished |
  | letters | Start typing in the search field |
  | `Enter` | Show the details (small screen) |
  | `Esc` | Close the palette; else close the details (small screen); else clear the search and filter; else, with the focus inside the details (or a log), return it to the list |
  | `/` | Open the palette |
  | `?` | Open the palette with the shortcuts |
  | `Ctrl+K` / `⌘K` | Open or close the palette (also in a text field) |

  The single-character keys (`1 2 3 / ?`; a digit typed in the search field is text) can be turned off with the palette action "Turn single-key shortcuts off" (stored in the browser's local storage as `mm.keys=off`); `Ctrl+K`, `Esc` and the arrow keys are not affected.
- **Small screens.** At 900 px or less the list fills the window and selecting a row slides the detail over it. The focus moves into the pane (to its Back button) and returns to the list on Back or `Esc`; the list is inert while the pane covers it, and the pane is while it is closed. The window fits a short screen (1280 × 720) and scrolls inside the list and the pane, never as a page.
- **Background.** The beams are unchanged by the visual redesign (owner's decision): they stay on by default, with the same shader, the same colour and the same reaction to a failure. The window itself no longer takes the colour of the fleet: no glow, no spill of light on its top edge, no ring, no badge above it. A WebGL shader draws a few broad diagonal crimson light beams, each a bright core fading into a soft glow with a faint blue fringe; they drift slowly and breathe, with no noise or flicker. A failure or an offline machine brightens and warms it; the number of running jobs sets the drift speed. It draws about 60 frames per second on any display (every refresh at 60 Hz, every second one at 120 Hz) and 30 on battery, at half the resolution of the window, smoothly upscaled, and stops while the tab is hidden or the page uses forced colors. The drift loops seamlessly every 400π seconds (about 21 minutes). Turn it off with the palette action "Turn the background animation off" (kept as `mm.shader=off`); without WebGL, or with it off, the page keeps a plain dark gradient. Add `?perf` to the address for a small readout of its cost. Text on the window keeps 4.5:1 contrast over the brightest beam.
- **Reduced motion.** (Switching the system setting while the page is open takes effect at once.) With `prefers-reduced-motion` the shader draws one still frame, the sheen, pings and rolling digits stop, and states are drawn at once. Otherwise changes play once: the digits of the four counters roll (the first value of a counter never does, and no elapsed time or percentage rolls), bars glide, a finished job glows green and a failed one red. The only motion that repeats is the beams and the sheen across a running job's big bar; the beams stand still while the command palette is open. A hidden tab pauses all animation and the page does not touch its DOM until you return, then redraws once without effects. Finished and failed jobs are announced to screen readers through a hidden live region, at most one message per 5 s.
- **No answer from the monitor** for 6 s: the pill turns amber and says "Reconnecting · 12s", the window dims a little and keeps the last data: elapsed times and "… ago" stop where they were, the sweeps and glows stop and the beams calm down, so nothing looks alive. With **no machines** in the config the pane shows the `machine-monitor add …` commands, and a **config error** shows its strip across the top of the window (the button opens the messages).

## Collectors (plug-ins)

A collector is one `.mjs` file that exports `id`, `title`, `os`, `script(os, options, helpers)` and
`parse(stdout, options, ctx)`. Put your own in a folder and name it in `collectorPaths`: no fork needed. The API, a
minimal example and the rules for safe scripts are in [docs/collectors.md](docs/collectors.md).

## Security notes

- **Read-only by design.** The built-in scripts only read. A collector is code you choose to load, so read third-party ones before you add them to `collectorPaths`.
- **Loopback by default, but not private on a shared machine.** The server binds `127.0.0.1` and rejects requests whose `Host` header is not the loopback address (DNS-rebinding guard). There is no login in this mode: **any other user account on the same computer can read `/api/state` and `/api/history`** (machine names, process names, project names, paths in labels). On a shared or multi-user machine use a firewall rule, or do not run it there.
- **`--lan` needs the token.** A random token is generated at every start. Requests without it get `403`. Opening the URL once sets a `HttpOnly; SameSite=Strict` cookie and redirects to the same address without the token. The traffic is plain HTTP: use it on a network you trust, or put it behind your own TLS proxy. **The token is printed on stdout and, unless you pass `--no-browser`, is on the command line of the program that opens the browser** (`rundll32`, `open` or `xdg-open`), where other local users can see it in the process list. Treat it as a password for the session: it changes at every start.
- **GET only.** Other methods get `405` (also on `/api/history`, which takes no input at all and holds only numbers and machine ids). The page is served with a strict Content-Security-Policy (no inline script, no remote content). Machine data is only ever set as text, never as HTML.
- **No injection.** Config values and machine output never become shell syntax. Values that go into a script (paths, names) are validated and passed as single-quoted literals; the script itself is sent as base64 (`-EncodedCommand` or `base64 -d`; to a Windows machine over ssh it travels gzip-compressed on ssh's standard input, read by a small `-EncodedCommand` stub with its own read watchdog). Local processes are started without a shell. SSH gets the user and host as separate arguments; the host and user are checked against a strict pattern. Windows helper programs (`powershell`, `taskkill`, `rundll32`, the built-in `ssh`) are started by their full System32 path, not found through `PATH` or the current folder.
- **SSH hardening.** ssh runs with `-a -x -T` and `BatchMode=yes` (no prompts, no agent or X11 forwarding), `ClearAllForwardings=yes`, `PermitLocalCommand=no`, `ControlMaster=no` and `ControlPath=none` (so a `~/.ssh/config` cannot add tunnels, a local command or a shared master connection), `UpdateHostKeys=no` and `StrictHostKeyChecking=yes`, a 3 s connect timeout and a hard kill of the local ssh process (and its process tree) after `timeoutMs`. ssh sends no hang-up to the remote command, so every remote script carries its own watchdog that ends the remote command `timeoutMs` + 2 s after it started: on Linux and macOS a background `sleep` then `kill -KILL 0` (the command's process group), on Windows a second runspace of the same PowerShell that runs `taskkill /t /f` on it. The watchdog only ends the monitor's own command. Quitting the monitor (Ctrl+C or SIGTERM) also ends every poll process that is running. **The monitor never writes `known_hosts`, and it refuses a host that is not in it.** Before the first poll of a new machine run `ssh <user>@<host>` once by hand (with the same key and port as the config), check the fingerprint and accept it. The card then shows "host key not trusted" until you do. Your `~/.ssh/config` is still read (host aliases, `ProxyJump`, `IdentityFile`), so keep it free of anything you would not want a read-only monitor to use.
- **The only writes are to your own config.** `init`, `add`, `remove` and `migrate` write the config file you point them at (atomic: a temp file in the same folder, then a rename; one rolling `<file>.bak`; refused when the file changed since it was read; a symlinked config stays a link; `init` never overwrites). `migrate` without `--in-place` writes a new `<name>.v2.json` and never overwrites a file. None of them ever writes `known_hosts`. `add` asks an ssh machine which OS it runs (`uname -s`, then a fixed PowerShell one-liner) through the same hardened ssh as a poll (batch mode, no forwarding, strict host key, timeout and kill); a host that is not in `known_hosts` is reported with the command to run by hand, never accepted. The probe reads a marker line, so a chatty login banner does not matter. A login shell that is WSL (it answers Linux for a Windows host, `uname -r` mentions Microsoft) is refused with exit 3: pass `--os windows` or `--os linux`. `add --root` needs a version 2 file (run `migrate` first). `migrate` reports per machine when a project pattern now comes before a pattern the machine had, so jobs under that folder show the project label (`{wt|main}`) instead of the folder name.
- **Hot reload loads no code.** `serve` watches the config file and applies a valid change within about 2 s. An invalid file keeps the running config and shows the reason (never the file's text) as `config.error` in `/api/state`. Collectors are not loaded again, so a changed `collectorPaths` or `port` only produces a "needs a restart" warning.
- **Job journal entries are served as written.** The `job-journal` collector shows what a scheduler's files say: an entry's `command`, the log paths of its attempts and its `worktree` text go to `/api/state` as the file holds them (cut to their length limits, control characters removed), the same as the process "Command" fact. Anyone who can read the page can read them, so a writer should keep secrets out of its command lines and paths. A file over 16 KB is never read in full, and one read of the folder prints at most 512 KB and takes at most about 2 s.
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
src/            the monitor, in modules:
                  config.mjs, expand.mjs, presets.mjs, projectpaths.mjs, template.mjs, ids.mjs, hostos.mjs
                                                      config loading, v2 expansion (defaults + projects + presets), preset and path rules, label templates and pattern compiling, id rules, this computer's OS name
                  configfile.mjs, machinecmds.mjs, migrate.mjs, probe.mjs, reload.mjs, jsonproblem.mjs
                                                      config file path and atomic edit, add/remove/list/expand/migrate, ssh OS probe, hot reload, JSON errors without file text
                  cli.mjs, server.mjs, demo.mjs       commands, HTTP server, the --demo data
                  poller.mjs, history.mjs, runner.mjs, script.mjs, quote.mjs, executables.mjs
                                                      polling (with apply on reload), the 5-minute ring of loads behind /api/history, local/ssh runner, script combiner, quoting, helper program paths
                  normalize.mjs, jobinfo.mjs, cargo.mjs, procs.mjs, format.mjs
                                                      job schema cleaning, job facts, cargo command-line parsing, process snapshot, byte formatting
                  policy.mjs                          the job policy: checking, matching and the verdict on a job
                  leakcheck.mjs                       leak scan
collectors/     the built-in collectors, one file each
app/            the desktop app: crates/gui (window, tray, settings), crates/platform (Windows), installer
public/         the page, plain ES modules, no build:
                  index.html, style.css, app.js                      the command window skeleton, styles (tokens, motion), boot / poll / selection
                  model.js, format.js, url.js, list-model.js         pure: state model, grouping, activity diff; formatting; address fragment (#sel=); the list sections
                  overview-model.js                                  pure: the Overview's lede, machine lanes and Today line
                  dom.js, motion.js, icons.js, announce.js           keyed DOM updates, one-shot effects, rolling digits, icons, screen-reader messages
                   history.js, sparkline.js                           the last 5 minutes of every machine's load (the server's history merged with the live samples); the inline-SVG chart on a time axis
                  shader.js, bg-beams.js                             the WebGL background (harness with its guards) and the beams shader
                  list-row.js, view-list.js, view-glance.js          the list rows, the list, the four counters
                  view-detail.js, view-job.js, view-machine.js, view-group.js, view-overview.js, view-notice.js, view-banner.js, view-empty.js, detail-parts.js
                                                                     the detail pane and its views
                  palette.js, palette-ui.js, keys.js                 fuzzy search and index, the dialog, shortcuts
                   fonts/                                             the page's font, bundled (no CDN): JetBrains Mono variable woff2 (OFL-1.1, the version is in the
                                                                      file name) with its license text; a system copy of "JetBrainsMono Nerd Font" /
                                                                      "JetBrains Mono" is used first when the machine has one (a Nerd Font adds the icons)
examples/       example config (version 2), the version 1 example, an example collector
docs/           collector API, the two design documents (implemented), screenshot, the page mockup
test/           node --test files
```

## License

MIT, see [LICENSE](LICENSE).
