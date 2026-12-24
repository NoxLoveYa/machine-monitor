# App protocol

The desktop app (`app/`, Rust and Slint) starts the engine (`node bin/machine-monitor.mjs engine`) as a hidden child
process and talks to it over stdin and stdout. No port, no token. One JSON object per line, UTF-8, `\n`. Stderr is the
engine's log. The engine ends when stdin closes.

The engine does all the thinking: what a state means, its words, order and grouping. The app draws. A reader ignores
fields and message types it does not know, so both sides can add some. Times are Unix seconds; the app counts ages and
elapsed times itself, so a quiet moment needs no message.

## The engine

`node bin/machine-monitor.mjs engine [--config <file>]`, or `--demo [--scenario busy|idle|away]` for invented data.
Recorded messages are in `test/fixtures/app/`.

- It polls, reloads the config and keeps the last 5 minutes of loads. It ends when stdin closes or on `quit`, and takes
  its ssh processes with it.
- Stdout holds protocol lines only. The log is on stderr, which the app has to read. A reader of stdout that is slow gets
  the latest `view`, not a backlog.
- Read marks, open alerts and mutes are kept in `engine-state.json` in the folder of the default config. A file that
  cannot be read as such is renamed to `engine-state.json.broken`. With `--demo` they are kept in memory.
- While the window is hidden it polls a quarter as often. A `persistent` machine keeps its pace.

## Engine to app

| `type` | When | Fields |
|---|---|---|
| `hello` | First line | `protocol` (1), `version`, `demo` |
| `view` | At start and after a change, at most once per second | below |
| `status` | Instead of `view` while the window is hidden, after a change | `at`, `sentence`, `counts` as in `view`: what the tray shows |
| `job` | After `open`, then on each change while it is open | `id`, `found`, and the detail below |
| `notice` | Something needs a look now (the rules of the notifications) | `id`, `tone`, `title`, `text`, `target` |
| `problem` | The engine cannot work (no config, a config error). It waits for the file and starts by itself once it is good | below |

`tone` is one of `running`, `waiting`, `failed`, `done`, `quiet`, `warn`. A `target` is `{ "kind": "job" \| "machine" \|
"project" \| "alerts", "id": "..." }`. For `alerts` the `id` is the alert's own; a `job` target can be a job that `view.jobs` no longer lists (`open` still answers it).

### `view`

| Field | Holds |
|---|---|
| `at` | When it was made |
| `sentence`, `notes` | The state of everything in one sentence, and at most two facts after it |
| `counts` | `running`, `waiting`, `failed` (fresh, not fixed since), `unread` |
| `machines[]` | `id`, `name`, `os` (`windows`, `macos`, `linux`), `form` (`desktop`, `laptop`), `controller`, `state` (`busy`, `idle`, `offline`, `disabled`, `maintenance`), `words` (that state in words, with the reason), `since`, `cpu`, `memory`, `gpu` (0 to 100 or null), `cores`, `memoryGb`, `memoryUsedGb`, `diskFreeGb`, `diskGb`, `power` (`ac`, `battery`, null), `battery`, `history` (`cpu[]`, `memory[]`, `gpu[]`, oldest first, last 5 minutes), `jobs[]` (ids that run there), `waiting[]` (ids meant for it), `facts[]` |
| `projects[]` | `id`, `name`, `known` (false: only the queue names it), `sentence`, `running`, `waiting`, `failed`, `jobs[]` (ids, in display order) |
| `jobs[]` | Every running, waiting and recently finished one, in display order: `id`, `title`, `sub`, `kind`, `project`, `worktree`, `machine` (id or null), `state` (`running`, `waiting`, `failed`, `passed`, `cancelled`, `stale`), `tone`, `words`, `why` (why it waits or failed, short), `started`, `queued`, `ended`, `percent` (null when no total is known), `fixed` |
| `alerts[]` | `id`, `tone`, `title`, `text`, `at`, `unread`, `target` |
| `mutes[]` | The mutes in force: `target`, `until` (Unix seconds), also those set before the engine or the app started |
| `figures[]` | The [steering figures](steering.md): `id`, `title`, `sentence`, `facts[]`, `rows[]` (`label`, `value`, `tone`, and optional `note` and `jobs`) |

A fact is `{ "label": "...", "value": "..." }`.

A row of the figures `split` and `kinds` stands for jobs, to be drawn. `note` is a second line of words about it. `jobs` is
`{ "planned": 32, "other": 5, "none": 1 }`: how many went where they were meant to, how many somewhere else (for `split` a
fallback or asked for there, for `kinds` another machine than the preferred one), and how many are on no machine. The rows of
`split` together hold every entry of the window.

### `job`

All fields of the job in `view`, plus `command`, `facts[]`, `timeline[]` (`at`, `title`, `text`, `tone`), `failures[]`
(text lines), `log` (`lines[]`, `path`, `at`) and `notes[]`.

### `problem`

| Field | Holds |
|---|---|
| `title`, `text` | What is wrong in a few words, and what happens next |
| `path` | The config file |
| `errors[]` | Optional: every error of the file. `place` says where it is (`machines[1].ssh`, `line 3, column 5`; empty when the error names none), `text` what is wrong |
| `starter` | Optional, true when there is no config file and `starter` can write one |

## App to engine

| `type` | Fields | Does |
|---|---|---|
| `open` | `id` | Send `job` for it until another is opened |
| `close` | | Stop sending `job` |
| `visible` | `on` | `false`: the window is hidden. Poll slower, keep the notices, send `status` but no `view` until `on` is true again; then send one at once and poll the machines that were waiting longer |
| `read` | `id` or `"all"` | Mark alerts as read |
| `mute` | `target`, `until` | No `notice` for what `target` covers until `until` (Unix seconds; a past time lifts it). A job, a machine or a project covers the alerts about its jobs; `{ "kind": "alerts" }` covers all, with an `id` that one alert. Muted alerts stay listed and counted |
| `starter` | | Write the first config, with only this computer, and begin. Does nothing once a config is in use, and never changes a file |
| `quit` | | End |
