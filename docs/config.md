# Config

What the config file holds. Commands and where the file is: [README](../README.md#commands).

The config is a JSON file **outside the repository**. It is data only; it is never run as code. The complete example
below is [`examples/config.example.json`](../examples/config.example.json). `"version": 2` turns on projects, presets and the
short machine forms; a file without `version` is [version 1](#version-1-files) and still loads.

```json
{
  "version": 2,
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

## Top level

| Field | Meaning |
|---|---|
| `version` | `2`. Absent or `1`: [version 1](#version-1-files). Any other value is an error. |
| `sshPath` | Path of the `ssh` program (optional). Default: on Windows the built-in OpenSSH (`System32\OpenSSH\ssh.exe`, else `ssh` from `PATH`); elsewhere `ssh` from `PATH`. |
| `collectorPaths` | Folders with extra collector modules (`*.mjs`). `~` is your home folder. |
| `steering` | Optional. The limit and the words of the [steering figures](steering.md) that belong to one setup. `desktopWaitMinutes` (1 to 1440, default `60`): the wait after which the machine that dispatches the jobs should take one itself (it is a candidate for idle capacity only past this, and a wait over it is an error alert). `dispatcherRole` (default `"desktop"`): what that machine is called in "the desktop should take it". `waitEstimateLabel` (default `"laptop wait"`): what the producer's `placement.waitEstimateMin` is an estimate of, in "laptop wait ~35 min". Texts are 1 to 30 characters. Applied on a reload. |
| `defaults.collectors` | The collector entries every machine starts from. Default `["health", "processes"]`. |
| `defaults.roots` | `{ "windows"?, "macos"?, "linux"? }`: the folder that holds the project checkouts, per OS. |
| `defaults.jobPolicy` | The [job policy](#job-policy) of every machine that has none of its own. |
| `projects` | List of projects (below). Optional. |
| `machines` | List of machines (below). May be empty: the app then says that no machine is watched. |

## Projects

A project is stated once and applies to every machine (a machine can opt out or override, see below).

| Field | Meaning |
|---|---|
| `id` | Short name: lowercase letters, digits, `-`, `_`. Unique. |
| `name` | The name the app shows, 40 characters at most (default: the id). |
| `folder` | Folder name of the main checkout, a plain name (`app`), not a path. Two projects without `match` may not share a folder. |
| `worktree` | Optional pattern for the worktree suffix, with a group named `wt`: `"-wt-(?<wt>[\\w-]+)"`. The folder `app-wt-docs` is then the worktree `docs` of `app`; the main checkout is `main`. |
| `label` | Template of the worktree label (default `"{wt\|main}"`). |
| `match` | Optional pattern that replaces the derived one. The derived pattern finds `folder` (plus the worktree suffix) after a path separator and before a separator, space, quote or the end, so it does not match `application`. It misses a relative path that starts at the checkout (`--manifest-path app/Cargo.toml`): give a `match` to widen it. `expand` shows the pattern. |
| `roots` | Optional `{ "windows"?, "macos"?, "linux"? }` for this project only. |
| `presets` | `{ "<preset>": { options } }`, see below. An unknown preset is an error that lists the known ones. |

A **root** is an absolute path (`C:\work`, `\\server\share`, `/srv/work`) or starts with `~`. It may not contain `* ? [ ]`
or a line break. The first of these that is set wins: `machines[].projects.<id>.root`, `machines[].root`,
`projects[].roots.<os>`, `defaults.roots.<os>`. With no root at all the project still gives the `processes` collector its
pattern (so jobs show project and worktree), but the path presets are skipped and `check`, `expand` and the app's alerts say
`no root for project app: patterns only`.

Presets turn a project into ordinary collector options. They only build values; the collectors validate and quote them like
hand-written ones. Preset paths are relative to the project folder, written with `/`, with no `..` and no `* ? [ ]`; the glob
`<root>/<folder>*` covers the main checkout and every worktree folder.

| Preset | Options (any other key is an error) | What it adds |
|---|---|---|
| `rust-cargo` | `targetDir` (default `"target"`) | `<root>/<folder>*/<targetDir>` in the `processes` entry's `targetDirs`: the "units rebuilt" count and bar of [Cargo rows](builtin-collectors.md#cargo-rows). |
| `step-log` | `log` (required), `jobMatch`, `step`, `stepDone`, `total`, `activeMinutes` | An entry named `progress-log@<project id>` that reads `<root>/<folder>*/<log>` and puts "step N of M" on the running jobs of this project, one entry per project so that estimates stay apart. The options mean what they do for [`progress-log`](builtin-collectors.md). |

## Machines

| Field | Meaning |
|---|---|
| `id` | Short name: lowercase letters, digits, `-`, `_`. Unique. |
| `name` | The name the app shows (default: the id). |
| `ssh` | Either a string `"[user@]host"` (split at the last `@`) or an object `{ "host", "user"?, "identityFile"?, "port"? }`. The port and the key need the object. Needs key login: ssh runs in batch mode and never asks for a password. The host must already be in your `known_hosts` (see [Security](security.md)). |
| `transport` | `local` or `ssh`. Optional: it is `ssh` when `ssh` is set, else `local`. A value that contradicts `ssh` is an error. |
| `os` | `windows`, `macos` or `linux`: decides the shell (PowerShell or sh) and which collectors apply. Required for ssh machines (`add` writes it); a local machine defaults to this computer's OS. |
| `root` | The folder that holds the project checkouts on this machine. |
| `projects` | Per-project overrides: `{ "<project id>": false }` leaves the project out of this machine; `{ "<project id>": { "root"?, "presets"? } }` sets a root and shallow-merges preset options (`"step-log": false` turns one preset off). An unknown project id is an error. |
| `inherit` | `false`: do not start from `defaults.collectors` (what `migrate` writes for a version 1 machine that listed its collectors). Default `true`. |
| `collectors` | Entries merged over the defaults, see below. |
| `intervalMs` | Poll interval. Default 3000 (local), **5000 for a local Windows machine** (every poll starts PowerShell, about half a second of CPU: at 3 s that is roughly 15 % of a core) and **15000 (ssh)**: every ssh poll is a new login that starts a shell on the machine, and at 5 s one machine saw 733 logins in 30 minutes. The minimum is 1000 (local) and **5000 (ssh)**. |
| `persistent` | `true` (ssh machines only): one ssh login that stays open and prints a frame every `intervalMs`, instead of a login per poll. The login is reopened when it drops, after one interval; a session that ended within three intervals counts as a failed try, whatever it printed, and the wait before the next one doubles (one interval, two, four, up to a minute: a host that accepts the login and drops it again is not logged in to every interval) and when no frame comes for `timeoutMs` + two intervals. A collector with a longer `intervalMs` than the machine runs in every k-th frame. The remote loop ends by itself when the connection goes (POSIX: its next write fails, and a watchdog at the top of every frame ends the session `timeoutMs` + 2 s into a frame that hangs; Windows: it waits for the end of standard input, whatever the script is doing). A machine whose last report is older than two intervals + `timeoutMs` shows as not answering. Default off. |
| `timeoutMs` | Hard timeout of one poll (default 10000 local, 8000 ssh). The process is killed after that. |
| `paused` | `true`: not polled, shown as paused. |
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

## Job policy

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

**With a [job journal](job-journal.md), the scheduler's word counts.** A process row that the engine links to a journal
entry (its run id, or the entry's id, is in the command line) takes its verdict from the entry: a placement of `fallback` or
`owner` reads as a fallback, with the entry's reason; any other placement (`fastest`, `only`, `pinned`, `direct`, `fixed`) gives no
verdict, because the scheduler put the job there on purpose. A row that no entry claims is judged as above, so a `cargo test` that
somebody started by hand still warns. The patterns are not touched. A row that only
runs in the worktree of a running job (no run id, no dispatcher: a program the job launched) is not taken over: it keeps its
own verdict (a `warn` stays a `warn`, and raises the alert), and while that job is counted the app does not list it or count
it as a second job.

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

- **The app.** A warned job is marked as one that should run on another machine, and the warned jobs of a machine are one
  alert. A fallback says "runs here as a fallback" (with the reason) and is not an alert.
- **`check`** prints a line under the machine for each job with a verdict, and exits 1 if any job warns. A fallback is only
  printed.

The command lines the patterns ran on never reach the app.

## Version 1 files

A file without `"version"` (or with `1`) loads exactly as before: a listed `collectors` replaces the default `health` and
`processes`, `machines` must not be empty, and `projects` or `defaults` in it are ignored with a warning (they need
`"version": 2`). The shorthands (string `ssh`, inferred `transport`, local `os`) work in both versions, so `add` writes the
same entry into either. `add --root` needs a version 2 file. [`examples/config.v1.example.json`](../examples/config.v1.example.json)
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

## Using it for several projects

One config can hold several projects: add them to `projects`. Every machine then watches all of them: each project that uses `step-log`
adds one `progress-log` section per machine (cheap, but it runs every 4 s even where the glob matches nothing). On a machine where a
project does not exist, leave it out with `"projects": { "other": false }`.

Or keep **one file per project** and select it with `--profile`:

```sh
node bin/machine-monitor.mjs --profile app check          # <config folder>/app.json
node bin/machine-monitor.mjs --profile app add mac --ssh alice@mac
```

`--profile <name>` works with every command. There is no `extends` or include: a profile is a complete file. The app takes
the file as `--config <file>`.

## Hot reload

The engine checks the config file every 2 s. A valid change is applied within about 2 s, without a restart:

| Change | Result |
|---|---|
| A machine is added | It starts polling at once (unless `paused`). |
| A machine is removed | Its poll is killed and it leaves the app at once. |
| A machine changes (collectors, interval, ssh, project roots …) | Its loop restarts with the new values. The cargo and step estimates it learned survive for entries that did not change. |
| Nothing about a machine changed | Untouched: no restart, no lost state. |
| `collectorPaths` changed | Not applied: a warning says "needs a restart". |

No code is loaded at runtime: the collectors found at start stay as they are, so a new collector file needs a restart. A
file that does not parse, fails validation or is deleted keeps the **running** config: the app raises the alert "Config not
applied" with the first reason (never the file's text), and the next valid save clears it. Warnings (a project without a
root, a preset override that overrides nothing) are an alert too. `check` prints every one.

## Polling

Every poll of a machine is **one** call: the scripts of all enabled collectors are combined into one command
(sections with random markers), run once, and each collector parses its own section. Over SSH that is one connection per
poll (a machine with `persistent: true` opens the connection once and gets a frame per interval, see [Machines](#machines); logins in 30 minutes: 360 at 5 s, 120 at the 15 s default, 1 persistent). The `gpu` collector starts `nvidia-smi` or a WMI query on every poll: leave it out of a remote machine's collectors, or set `"intervalMs": 60000` on it, when you do not look at that GPU (`"enabled": false` in the machine's entry removes one that comes from the defaults). A machine that does not answer shows as not answering; it never delays the others.
A poll that hits its timeout but still returned some data shows as degraded, with the timeout as the reason. When ssh cannot
connect, the app shows ssh's own message ("Connection timed out", "Permission denied", "host key not trusted").
A collector can also ask to run less often (the heavy-queue, Ghidra and progress-log collectors run at most every 4 s, `gpu` every 5 s).
