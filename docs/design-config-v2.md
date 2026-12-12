# Design: config v2 (projects, presets, machine commands, hot reload)

Status: implemented. What it describes is in the README: [Config](../README.md#config) (v2 schema, projects and presets, [version 1 files](../README.md#version-1-files), [hot reload](../README.md#hot-reload)) and [Commands](../README.md#commands) (`add`, `remove`, `list`, `expand`, `migrate`, `--profile`). This document keeps the reasoning, the build plan and the rejected options.

Scope: config schema, expansion, CLI, reload, `/api/state`. Grouping and visuals in the page belong to a
separate UX design; this doc fixes only the data the page gets.

## Recommendation

- **One loader, two versions.** `"version": 2` turns on the new rules; a file without it is v1 and loads as today.
  `migrate` is optional and never overwrites without a backup.
- **Projects are data, presets are code.** `projects[]` states a project once (folder, worktree pattern, presets).
  Built-in presets (`rust-cargo`, `step-log`) turn it into ordinary collector options on every machine. Paths are
  `root + folder* + relative path`; the root comes from the machine, the project or `defaults.roots[os]`.
- **Short machines.** `{ "id": "mac", "os": "macos", "ssh": "alice@mac" }` is a full entry: it gets `defaults.collectors`
  and every project. `add`, `remove`, `list`, `expand` edit and show the file.
- **Hot reload by `fs.watchFile` (2 s).** An invalid file keeps the running config; the error shows in `/api/state`.
- **Jobs carry `projectId` and `worktree`.** `/api/state` gains `config` and `projects`; machines gain `projects`.
- **Profiles are files.** `--profile app` = `<default config folder>/app.json`. No `extends`.

## Requirements

Brief: (1) add/remove a machine with one command or one short entry, applied without restart, invalid file kept out;
(2) a reusable project concept for all machines, per-machine path overrides, presets, several profiles; (3) v1 loads, or
migrates with a backup; (4) project info in the API for cross-machine grouping; (5) README "Security notes" stay true;
`add` never writes `known_hosts`.

Code: option values reach scripts only through `pathArg`/`globArg`/`quote`; patterns through `compile()` (ReDoS
check); `processes` takes the first matching `projectPatterns` entry; `progress-log` memory is per entry, so one entry
per project keeps estimates apart; annotations reach jobs by `project` label; ssh flags come from `sshArgs()`.

## 1. Schema v2

### Top level

| Field | Meaning |
|---|---|
| `version` | `2`. Absent or `1`: v1 (section 3). Other values: error. |
| `port`, `sshPath`, `collectorPaths` | As v1. |
| `defaults.collectors` | Entries every machine starts from. Default `["health", "processes"]` (as v1). |
| `defaults.roots` | `{ windows?, macos?, linux? }`: folder holding project checkouts, per OS. |
| `projects` | Optional list (below). |
| `machines` | List; may be empty in v2 (the page says "no machines"). |

### Project

| Field | Meaning |
|---|---|
| `id` | Machine id rule (`^[a-z0-9][a-z0-9_-]{0,31}$`), unique. |
| `name` | Display name, â‰¤ 40 chars (default: id). |
| `folder` | Folder of the main checkout, `^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`. Worktrees are `folder` + suffix. Two projects without `match` may not share a folder (error). |
| `worktree` | Optional suffix pattern with a `wt` group: `"-wt-(?<wt>[\\w-]+)"`. |
| `label` | Worktree label template (default `"{wt\|main}"`). |
| `match` | Optional: replaces the derived pattern (2.2). |
| `roots` | Optional `{ windows?, macos?, linux? }`, over `defaults.roots`. |
| `presets` | `{ "<preset>": { options } }`. Unknown preset: error listing the known ones. |

### Machine (new or changed)

| Field | Meaning |
|---|---|
| `ssh` | Object as v1, **or** `"[user@]host"` (split at the last `@`; port and key need the object). |
| `transport` | Optional: `ssh` when `ssh` is set, else `local`. Contradicting `ssh`: error. |
| `os` | Required for ssh (`add` writes it). Local default: this computer's OS. |
| `root` | Root for every project on this machine. |
| `projects` | `{ "<id>": false \| { root?, presets? } }`. `false` excludes; `presets` shallow-merge per preset; `"<preset>": false` turns one off. Unknown id: error. |
| `inherit` | `false`: do not start from `defaults.collectors` (what `migrate` writes for v1 machines with a list). Default `true`. |
| `collectors` | Merged over the defaults by **name** (2.4). |

Collector entries gain `name` (merge key, `^[a-z0-9][a-z0-9_@.-]{0,63}$`, default the id; needed only to list a collector
twice) and `project` (a project id: jobs of this entry without `projectId` get it, e.g. Ghidra rows). `enabled: false`
removes the entry of that name, including a default or preset entry.

### Full example

```json
{
  "version": 2,
  "port": 8787,
  "defaults": {
    "collectors": ["health", "processes", { "id": "top", "options": { "count": 3 } }],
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
      "id": "desktop", "name": "Desktop", "os": "windows", "root": "D:\\work",
      "collectors": [
        { "id": "ghidra", "project": "app", "options": { "projectsDir": "D:\\ghidra\\projects", "keepFinishedHours": 24 } },
        { "id": "openchamber-heavy", "options": { "node": "C:\\Apps\\OpenChamber\\Server.exe", "script": "C:\\Apps\\OpenChamber\\heavy.cjs" } }
      ]
    },
    {
      "id": "mac", "name": "Mac mini", "os": "macos", "ssh": "alice@mac",
      "collectors": [{ "id": "ghidra", "project": "app", "options": { "projectsDir": "~/ghidra/projects" } }]
    },
    {
      "id": "laptop", "name": "Laptop", "os": "windows",
      "ssh": { "host": "laptop.example", "user": "alice", "identityFile": "~/.ssh/monitor_key" },
      "projects": { "app": { "presets": { "step-log": false } } },
      "collectors": [{ "id": "flag-file", "name": "busy", "options": { "path": "C:\\work\\busy", "label": "Busy flag" } }]
    }
  ]
}
```

## 2. Expansion

`expand(raw, registry, hostOs)` is pure. It returns the **shape the poller gets today** (`machines[].collectors[] =
{ id, options, intervalMs }`) plus entry `name`/`project`, machine `projects` (ids applied) and `skipped`, and a
`warnings` list. Every produced entry then goes through the collector's `validate()`, `compile()` and the script helpers,
like a hand-written v1 entry.

### 2.1 Steps per machine

1. Start: `defaults.collectors` (unless `inherit: false`), each named.
2. Each project not excluded, in `projects` order: resolve the root (2.3) and preset options (project < machine,
   shallow), apply each preset (2.5).
3. Merge `machine.collectors` by name (2.4).
4. Drop `enabled: false`. Drop entries from steps 1â€“2 whose collector lacks the machine's OS (into `skipped`); an
   unsupported entry in the machine's own list stays an error, as in v1.
5. Finish `processes` (2.6); validate all options.

Order: defaults, preset entries, then the machine's new entries; an override keeps the slot of what it replaces.

### 2.2 Derived values

- **match**: `[\\/]` + escaped `folder` + `(?:` + `worktree` + `)?(?=[\\/\s"]|$)`, unless `match` is given. Example:
  `[\\/]app(?:-wt-(?<wt>[\w-]+))?(?=[\\/\s"]|$)`. Compiled by `compile()` (case-insensitive, ReDoS check on the whole
  pattern). It runs in JS only (`processes`, `progress-log` `project.match`), so `(?:` and lookahead are allowed.
- **glob**: `<root>` + sep + `folder` + `*`: the main checkout and every worktree folder.
- **sep**: `\` on `windows`, else `/`. Relative preset paths are written with `/` and converted.

### 2.3 Root (first set wins)

1. `machines[].projects[<id>].root` 2. `machines[].root` 3. `projects[].roots[<os>]` 4. `defaults.roots[<os>]`
5. none: the project still adds its pattern to `processes` (rows get project and worktree); path presets are skipped with
   a warning (`check`, `expand`, `config.warnings`).

### 2.4 Merge by name

- A later entry with an earlier name: same `id` required (else error); `options` shallow-merge (later keys win);
  `intervalMs`, `enabled`, `project` replace.
- The same name twice in one list: error.
- Preset entries are named `<collector>@<project>` (`progress-log@app`), so a machine can override or disable them.
  An own entry with the name of a preset entry that was not made (no root, preset set to `false` on the machine, project
  excluded) is dropped with a warning: `a: entry "progress-log@app" overrides nothing: no root for project app`.
- An own entry bound (`project`) to a project the machine excludes (`projects: { app: false }`) is kept, with a warning.

### 2.5 Presets (`src/presets.mjs`)

| Preset | Allowed options (any other key is an error, reported with the preset's own checks) | Adds |
|---|---|---|
| `rust-cargo` | `targetDir` (default `"target"`) | `processes.targetDirs += <glob>/<targetDir>` |
| `step-log` | `log` (required), `jobMatch`, `step`, `stepDone`, `total`, `activeMinutes` | entry `progress-log@<id>` with `path: <glob>/<log>`, `project: { match, label, projectId, worktree }`, the other options, and `project` binding |

A preset is `(project, os, root, options) -> { processes?: { targetDirs }, entries?: [...] }`. It builds values only;
quoting stays in the collector scripts. User-defined presets are out of scope.

### 2.6 Finishing `processes`

- Projects **append**, never replace. `projectPatterns` = the entry's own, then one per applied project
  `{ match, label, projectId, worktree: label }`, then the built-in default pattern **only if the entry had no own list**
  (an explicit list still means "replace the defaults", as in v1).
- `targetDirs` = own, then project globs, deduplicated.
- No `processes` entry on the machine: contributions dropped with a warning.

### 2.7 Result for `desktop` (`expand desktop`; `health`, `top`, `ghidra`, `openchamber-heavy` left out)

```json
[
  { "name": "processes", "id": "processes", "options": {
      "projectPatterns": [
        { "match": "[\\\\/]app(?:-wt-(?<wt>[\\w-]+))?(?=[\\\\/\\s\"]|$)", "label": "{wt|main}", "projectId": "app", "worktree": "{wt|main}" },
        { "match": "(?<project>[^\\\\/\\s\"=]+)[\\\\/]target[\\\\/]", "label": "{project}" }
      ],
      "targetDirs": ["D:\\work\\app*\\target\\dev"] } },
  { "name": "progress-log@app", "id": "progress-log", "project": "app", "options": {
      "path": "D:\\work\\app*\\target\\dev\\checks.log",
      "project": { "match": "(as above)", "label": "{wt|main}", "projectId": "app", "worktree": "{wt|main}" },
      "jobMatch": "checks\\.(ps1|sh)", "step": "^=== ", "stepDone": "^(PASS|FAIL):" } }
]
```

`mac` gets `~/work/app*/target/dev`; `laptop` gets `C:\work\app*\target\dev` and no `progress-log@app`.

### 2.8 Validation of new fields

- Roots: â‰¤ 260 chars, no NUL/CR/LF, no `* ? [ ]`; absolute (`X:\`, `\\server\share`, `/â€¦`) or `~`-prefixed. Relative
  roots are refused (over ssh they resolve against home).
- Relative preset paths (`targetDir`, `log`): `/`-separated, no empty or `..` segment, no leading `/`, `\` or drive, no
  `* ? [ ]`, â‰¤ 200.
- `folder` is a plain token, so the glob holds exactly the one `*` the project added.
- `worktree`, `match`, `jobMatch`: `compile()`. `step`, `stepDone`, `total`: the existing shell-dialect check.
- `projectId` follows the id rule; `worktree` template â‰¤ 80.
- Errors name the source: `projects[0].presets.step-log.log: â€¦`, `machines[2] (laptop), entry "progress-log@app", options.path: â€¦`.

## 3. v1 compatibility and `migrate`

**Loading.** No `version` (or `"version": 1`; `migrate` treats `1` like absent): v1 rules exactly (a listed `collectors` replaces `[health, processes]`; `machines` non-empty).
`projects` and `defaults` in a v1 file are ignored with a warning ("needs \"version\": 2"). The additive shorthands
(string `ssh`, inferred `transport`, local `os`) work in both, so `add` writes the same entry into either.

**`migrate`** (core `migrate(raw, registry) -> { v2, report }`):

1. Already v2: "already version 2", exit 0.
2. Lossless base: `version: 2`; machines that listed `collectors` get `inherit: false`.
3. Per distinct `processes.projectPatterns[i].match` (and `progress-log` `project.match`):
   - parse `^([A-Za-z0-9._-]+)\(\?:(.+)\)\?$` into `folder` + `worktree`, else keep it as `match` (id `project-<n>`); the
     id is the lowercased folder when it fits the id rule;
   - parse each `targetDirs` / `progress-log.path` as `<root><sep><folder>*<sep><rest>` (`rest` â†’ `targetDir` / `log`);
   - move pattern, those dirs and that `progress-log` entry into the project and its presets; set the root on that
     machine as `projects.<id>.root`. `project.roots` stays empty: migrate never guesses other machines' paths.
4. Verify per machine: `expand(v2)` holds everything `expand(v1)` had, same relative order, same options (ignoring added
   `projectId`/`worktree`/`name`/`project`). Additions are allowed and reported. A project that breaks this goes back
   onto the machine as it was, with the reason in the report.
5. Report per machine: `kept`, `moved to project app`, `gains: patterns of app`, `no root for app: patterns only`.

Files: default writes `<name>.v2.json` beside the source (`wx`: refuses if present). `--in-place` copies the source to
`<name>.v1.bak.json` (`wx`; `-2`, `-3` â€¦ if taken), then replaces it atomically (4.4). `--dry-run` prints JSON and report.

## 4. CLI

`--profile <name>` = `<folder of the default config>/<name>.json` (`name`: id rule). With `--config`: exit 2. All
commands take either. Two profiles served at once need two ports (`--port 0`).

```
machine-monitor add <id> [--ssh [user@]host] [--ssh-port <n>] [--key <file>] [--os auto|windows|macos|linux]
                         [--name <text>] [--root <path>] [--paused] [--no-probe] [--dry-run]
machine-monitor remove <id> [--dry-run]
machine-monitor list [--json]
machine-monitor expand [<id>]
machine-monitor migrate [--in-place] [--dry-run]
machine-monitor init [--profile <name>]          # the starter is version 2
```

`--ssh-port`, because `--port` stays the web port. Exit codes: 0 ok; 1 invalid config, file error, id taken or unknown,
a bad *value* of a known option (`--os bogus`, `--ssh-port 0`, `--root` relative); 2 usage; 3 probe failed, nothing written.

Exit 2 is a wrong command line only: unknown command or option, **an option the command does not take** (each command has
an allow-list; `--config`, `--profile` and `--help` are global; `add x --port 2222` is refused, not ignored), missing or
extra arguments, `--config` with `--profile`, a bad `--profile` name, `--in-place` with `--dry-run`, `--ssh-port`/`--key`
without `--ssh`.

### 4.1 `add`

1. Validate `id` (id rule, free), host and user (existing `HOST`/`USER`), `--ssh-port` 1â€“65535, `--key`, `--root` (2.8),
   `--name` â‰¤ 40. Without `--ssh`: local, `--os auto` = this computer.
2. Probe (ssh, unless `--no-probe`, 4.2). With `--os` the probe still checks connection and OS; a mismatch exits 1.
3. Entry in its shortest form (string `ssh` unless port or key), `os`, `name` if not the id, `root`, `paused`.
4. Apply to the raw JSON, validate and expand the whole result; write only when valid (4.4).

```
$ machine-monitor add mac --ssh alice@mac --name "Mac mini"
probing mac over ssh (read-only: uname -s) ... macos
added mac (ssh alice@mac, macos) to %APPDATA%\machine-monitor\config.json
  backup:     config.json.bak
  projects:   app (root ~/work from defaults.roots.macos)
  collectors: health, processes, top, progress-log@app
a running monitor picks this up within 2 s
```

Unknown host key (ssh exit 255, "Host key verification failed"):

```
mac is not in your known_hosts (or its key changed). machine-monitor never adds host keys.
Run this once, check the fingerprint, answer "yes", then run add again:
  ssh -i ~/.ssh/monitor_key -p 22 alice@mac exit
nothing written
```

Exit 3. With `--os` the entry is written anyway, the same text is a warning, exit 0 (a sleeping laptop can be added).
Other ssh failures print `sshReason()` under the same rule. The hint is display text only (values POSIX-quoted when they
hold anything outside `[\w.@~/:-]`) and is never run.

### 4.2 OS probe (`src/probe.mjs`)

Uses the existing `run()` with a temporary machine (`transport: ssh`, given ssh fields, `timeoutMs: 8000`): the same ssh
flags, watchdog and kill as a poll. Two fixed read-only scripts:

1. `run({ â€¦, os: 'linux' }, 'uname -s')`: first line `Darwin` â†’ `macos`, `Linux` â†’ `linux`.
2. Else, if ssh did not exit 255: `run({ â€¦, os: 'windows' }, "'windows'")` through the existing Windows stub; `windows` â†’ `windows`.
3. Else "could not tell the OS: pass --os". Exit 255 at step 1: stop and report (4.1).

### 4.3 `remove`, `list`, `expand`

- `remove <id>`: delete, validate, write with backup. A v1 file keeps at least one machine. Prints `removed mac from â€¦; backup: config.json.bak`.
- `list`: no ssh, no polling; columns `id name transport os host projects collectors`, e.g.
  `mac  Mac mini  ssh  macos  alice@mac  app  health, processes, top, progress-log@app, ghidra`. `--json`:
  `{ version, machines: [{ id, name, transport, os, host, user, paused, projects, collectors: [names] }], warnings }`.
- `expand [<id>]`: section 2's result as JSON, `{ machines: [{ id, collectors, skipped }], warnings }`.

### 4.4 Writing the file (`src/configfile.mjs`)

Read raw text (â‰¤ 1 MB, BOM stripped), parse (`readRaw` returns `{ raw, text }`), change only what the command changes,
keep key order, 2-space indent, trailing newline. A symlinked config is resolved first (`realpath`): the temp and the
`.bak` sit beside the real file and the link stays a link. Write `<file>.tmp-<pid>` (`wx`, `0o600` on POSIX); abort if
the file's text differs from the text read ("the config changed while editing; run again", compared by content, not
mtime/size); copy the current file to `<file>.bak` (one rolling backup); compare again right before the rename; rename the
temp over the file (Windows: up to 5 tries 50 ms apart on `EPERM`/`EBUSY`). On any error the temp this run created is
removed (an existing temp of another run is never deleted) and the config is untouched.

A JSON syntax error reports the reason and the position (`line L, column C`), never the text V8 quotes around it: the
message reaches `/api/state` (`config.error`) and logs.

## 5. Hot reload (`src/reload.mjs`)

- `serve` (not `--demo`) calls `fs.watchFile(file, { interval: 2000, persistent: false })`. Not `fs.watch`: it loses a
  file that an editor saves by rename, and differs per platform. One `stat` per 2 s costs nothing.
- On change: wait 300 ms, read, parse, validate, expand with the **registry loaded at start**. A changed
  `collectorPaths` or `port` gives a warning "â€¦ needs a restart"; the rest applies (no code is loaded at runtime).
- Invalid, unreadable or deleted: the running config stays, `config.error = { at, messages }`, one console line; the
  next valid save clears it.
- Valid: `generation += 1`, `loadedAt`, `warnings`, then `poller.apply(machines)`.

`poller.apply(next)` diffs by id with a fingerprint (stable JSON of the normalised machine):

| Case | Action |
|---|---|
| same | untouched: state, memory, loop |
| changed | new state, loop restarted with the new cfg; `m.memory` and each entry's `memory` carried over when `name` + `id` + options JSON are equal (cargo and step estimates survive); last `view` kept until the first poll |
| removed | `m.stopped = true` and its `AbortController` aborted: the in-flight poll process is killed (`run(machine, script, { signal })`), result dropped; gone from the snapshot at once |
| added | new state; loop started unless paused |

`apply` builds every new state first, assigns the list, aborts the old states, and only then starts the new loops, so at
most one poll per machine id is in flight. `stop()` aborts every poll. The snapshot follows the new order. Loops test
`this.stopped || m.stopped`.

`watch({ since })`: `serve` takes a stamp (`mtimeMs`, `size`) of the file before the startup read; if the file differs when
the watch starts, one reload is queued (a save between the read and the watch is not lost).

## 6. `/api/state` additions

```json
{
  "generatedAt": 1767225600000,
  "config": { "version": 2, "generation": 4, "loadedAt": 1767225500000, "error": null,
              "warnings": ["laptop: no root for project app: patterns only"] },
  "projects": [{ "id": "app", "name": "App", "machines": ["desktop", "mac", "laptop"] }],
  "machines": [{
    "id": "desktop", "â€¦": "existing fields",
    "paused": false,
    "projects": ["app"],
    "jobs": [{ "id": "proc-4120", "label": "cargo test", "project": "wt-x", "projectId": "app", "worktree": "wt-x" }]
  }]
}
```

- `config.error`: `null` or `{ "at": <ms>, "messages": [string] }` (â‰¤ 20 Ã— â‰¤ 300 chars); `warnings` â‰¤ 20. No file path.
  v1 files: `version: 1`, `projects: []`.
- `projects[]`: config order, â‰¤ 50; `machines` = ids it applies to.
- Job `projectId` (id rule, else dropped) and `worktree` (â‰¤ 80) are cleaned in `src/normalize.mjs`. Set by `processes`
  when a pattern with `projectId` matched (`worktree` = filled template), by `progress-log` annotations, and by the poller
  for jobs of an entry with `project` that lack `projectId` (no `worktree` then).
- Annotations: with `projectId`, a job needs the same `projectId` **and** `project` label; without it, label only (as
  today). Two projects whose worktrees are both "main" no longer share step counts.
- `project` keeps its meaning (the text the row shows), so the current page and custom collectors keep working.
- Page grouping key: `(projectId, worktree)`; jobs without `projectId` go to "other". The boot JSON carries the same
  object. `--demo` adds one invented project and sets `projectId`/`worktree` on its cargo jobs.

## 7. Security (README "Security notes" stay true)

- **No injection:** expansion only builds option values; scripts still get them through `pathArg`/`globArg`, patterns
  through `compile()` (derived ones too), entries through `validate()`. Roots and relative paths are checked first (2.8).
- **Read-only:** presets add read-only collectors; the probe runs two fixed scripts; the only writes are atomic, backed-up
  edits of the user's config (`add`, `remove`, `migrate`, `init`). Reload never imports modules.
- **ssh:** the probe uses `run()`/`sshArgs()` unchanged. `add` never writes `known_hosts` and never runs the hint.
- **Exposure:** project names and config errors reach the same audience as today; the page sets them as text only.
- **Leaks:** examples and tests use `alice`, `mac`, `laptop.example`, `C:\work`, `~/work`, `app`. Write the shorthand
  with a dotless alias (`alice@mac`): the leak scan reads a user, `@` and a dotted host name as an e-mail address.

## 8. Files to change

- New, all pure or with injectable I/O: `src/expand.mjs` (section 2), `src/presets.mjs` (2.5), `src/migrate.mjs`
  (section 3), `src/configfile.mjs` (profile path, raw edit, 4.4), `src/probe.mjs` (4.2), `src/reload.mjs` (section 5).
- `src/config.mjs`: version switch, v2 fields and shorthands, calls `expand`, returns
  `{ version, port, collectorPaths, machines, projects, warnings }`; `starterConfig` writes v2.
- `src/poller.mjs`: per-machine `stopped`, `apply()` with memory carry-over, `projectId` stamping, snapshot `paused` and `projects`.
- `src/normalize.mjs`: job `projectId`/`worktree`, annotation `projectId`, the annotate rule (6).
- `collectors/processes.mjs`, `collectors/progress-log.mjs`: accept, validate and emit `projectId`/`worktree`.
- `src/server.mjs`: `getState()` returns `{ config, projects, machines }`, spread after `generatedAt` (response and boot JSON).
- `src/demo.mjs`: that shape, one invented project. `src/cli.mjs`: `--profile`, the commands and flags of section 4,
  help text, reload in `serve`, warnings in `check`.
- `public/app.js`: read the new object, show `config.error` as a text banner; grouping is the UX design's.
- `examples/config.example.json`: the section 1 example; the old one moves to `examples/config.v1.example.json`.
- `README.md` (Config for v2, CLI table, hot reload, security notes for `add`) and `docs/collectors.md` (job and
  annotation fields, entry `project`).
## 9. Build plan and tests (one coding brief per step; `node --test` green after each)

1. **Job project fields** (`normalize`, `processes`, `progress-log`). Tests in `processes`, `progress-log`, `job-schema`:
   a pattern with `projectId` sets `projectId` and `worktree` (`wt-x`; `main` without suffix), a plain one neither; a bad
   `projectId` fails validation, and in a result is dropped; an annotation with `projectId` reaches only the job with the
   same id and label (two "main" stay apart).
2. **Presets + expansion**, pure. `test/expand.test.mjs`: the section 1 example expands as 2.7 (separator per OS, `~`
   kept); each root level beats those below, no root gives pattern only plus warning; merge by name (shallow options,
   `enabled:false` on default and preset entries, id clash and duplicate names are errors); `processes` order and
   dedup, missing `processes` warns; OS skip vs own-entry error; derived match hits `D:\work\app\target`,
   `D:\work\app-wt-x\src`, misses `D:\work\application\`; refused: relative root, `..` in `log`, `*` in root or folder,
   nested quantifier in `worktree`, unknown preset or project.
3. **Config v2 wiring**, both examples. `test/config.test.mjs`: v1 normalises exactly as today
   (`examples/config.v1.example.json`), v1 with `projects` warns, `version: 3` errors; string ssh, inferred transport,
   local os, contradicting `transport`; empty `machines` valid only in v2. Existing tests unchanged.
4. **Poller `apply`.** `test/poller.test.mjs` (fake runner and sleep): unchanged keeps object and memory; changed keeps
   memory of equal entries only; removed stops and leaves the snapshot; added starts; order follows; entry `project`
   stamps jobs without `projectId` and never overwrites one.
5. **Reload, API, demo, page banner.** `test/reload.test.mjs`, `test/server.test.mjs`: valid edit raises `generation`
   and reaches the poller; bad JSON, bad value or deleted file keep the old config and set `config.error`, the next
   valid save clears it; `port`/`collectorPaths` changes warn without import; `/api/state` and boot JSON hold
   `config`, `projects`, `machines[].projects`, `paused`; `--demo` has its project.
6. **File editing + CLI** (`add --no-probe`, `remove`, `list`, `expand`, `--profile`). `test/cli.test.mjs`,
   `test/configfile.test.mjs` in temp folders: `add mac --no-probe --os macos --ssh alice@mac` writes the short entry
   and `.bak`; taken id or bad host/user/root exit 1 with the file unchanged; `--dry-run` writes nothing; `remove`
   backs up, unknown id exit 1, last v1 machine refused; a file changed between read and rename aborts and leaves no
   temp file; `--profile` path, and `--profile` with `--config` or a bad name exit 2; `list`/`--json` columns.
7. **Probe** in `add`. `test/probe.test.mjs` (fake runner): `Darwin`, `Linux`, step-2 `windows`, neither â†’ "pass --os";
   exit 255 "Host key verification failed" â†’ hint, no second probe, exit 3, nothing written (with `--os`: written plus
   warning); `--os` mismatch exit 1; probe arguments equal `sshArgs()`.
8. **Migrate.** `test/migrate.test.mjs` on a three-machine v1 fixture with invented values: `app` extracted (folder,
   worktree, presets, desktop root), mac/laptop report "gains", `expand(v2) âŠ‡ expand(v1)` per machine; unparsable
   pattern becomes `match`, unparsable glob stays; `.v2.json` refused if present; `--in-place` makes `.v1.bak.json`
   (then `-2`) first; `--dry-run` writes nothing; v2 input â†’ "already version 2".
9. **Docs** (README, `docs/collectors.md`). Check: full `node --test` incl. the leak scan; by hand, `add`/`remove`
   against a running `serve` shows the machine appear and go within 2 s.
## 10. Risks, rejected options, open questions

- **Derived match misses** a checkout named without a separator before it (relative `--manifest-path app/Cargo.toml`
  run from the root). Mitigation: `match` override; `expand` shows the pattern.
- **Every project on every machine** costs one `progress-log` section per project per machine every 4 s, even where the
  glob matches nothing. Cheap; with many projects use `machines[].projects.<id>: false`.
- **A changed machine restarts its loop**; estimates survive only for unchanged entries. Collector code changes need a
  restart (by design).
- **Rejected:** named collector bundles per role (defaults + projects cover the deployed case); `extends`/includes
  (merge and error-path cost, little gain over one file with several projects); generic `{root}` templates in any option
  (no per-field validation); `fs.watch` (rename and platform quirks); data-defined presets (later, if needed).
- **Open:** none blocking. Chosen defaults: a new machine gets every project; a project applies to every machine.
