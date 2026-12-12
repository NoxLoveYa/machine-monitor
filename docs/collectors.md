# Writing a collector

A collector is one ES module (`*.mjs`) that knows how to read one kind of information from a machine and turn it into
rows for the page. The built-in ones are in [`collectors/`](../collectors). Yours live anywhere you like: list the folder
in the config under `collectorPaths` and add the collector's `id` to a machine's `collectors`.

A collector is code that runs inside the monitor with your account's rights. Only load collectors you have read.

## The module

```js
export const id = 'load-average';          // lowercase letters, digits, "-"; unique across all loaded collectors
export const title = 'Load average';       // for messages
export const os = ['macos', 'linux'];      // where it works: "windows", "macos", "linux"

export const uses = ['procs'];             // optional: ask for the shared process snapshot (see below)
export const intervalMs = 4000;            // optional: run at most this often (the last result is kept in between)

export function validate(options, os) { return []; }                // optional: list of problems with the options
export function script(os, options, helpers) { return 'uptime'; }   // optional: the command to run on the machine
export function parse(stdout, options, ctx) { return { notes: [] }; }
```

Only `id`, `title`, `os` and `parse` are required. A module that is invalid, or whose id is already taken, is reported
when the config is loaded and nothing starts. See [`examples/collectors/load-average.mjs`](../examples/collectors/load-average.mjs)
for a complete one.

### `script(os, options, helpers)`

Returns the text of a command for the machine's shell: **PowerShell** for `windows`, **POSIX sh** for `macos` and
`linux`. It must be read-only and should be cheap: all collectors of a machine run in one combined call per poll.
Return `''` (or leave `script` out) when you only use the shared process snapshot.

Rules for a safe script:

1. The script is a fixed text. Never put anything read from a machine into a script.
2. A value from `options` (a path, a name) goes into the script **only** through the helpers, which return a quoted,
   validated literal and refuse empty values, newlines and NUL:

   | Helper | Use |
   |---|---|
   | `helpers.pathArg(os, p)` | A path argument. A leading `~` means the home folder of the account the script runs under. |
   | `helpers.quote(os, s)` | Any other value as a single-quoted literal for the machine's shell. |
   | `helpers.isToken(s)` | `true` for a plain token (letters, digits, `. _ + -`): for names you want to check yourself. |

3. Do not write, delete, start, stop or claim anything.
4. Keep the output small. Text only.
5. Keep the script short: all scripts of a machine run as one command, every poll. Over ssh to a **Windows** machine the
   script is sent gzip-compressed on ssh's standard input (the command line is a small fixed stub, so the remote
   `cmd.exe` limit of 8191 characters does not apply). Over ssh to Linux and macOS it is base64 in the command line, which
   those systems allow to be much longer. A **local** Windows machine passes the script (compressed when over about 4.5 KB of
   text) in the command line, which Windows limits to 32 KB. With every built-in collector the combined Windows script is
   about 3.4 KB of text.
6. The script is **minified** before it is sent: each line is trimmed, and blank lines and lines that start with `#` are
   dropped. The minifier does not know about quoting, so inside a multi-line string or a here-doc the indentation is lost
   and a line that starts with `#` disappears. Put such text on one line (`\n`, `printf`, `"`a`n"`) instead.
7. A section must not end the whole script. On **POSIX** each section runs in a subshell, so `exit` only ends your
   section. On **Windows** all sections run in one PowerShell process: `exit` there ends every later section too (they
   then show "no data"). Use `return`, or let the script run to its end. Setting an environment variable
   (`$env:NAME = ...`) also stays set for the later sections: remove it again (see `openchamber-heavy`).
8. A path starting with `-` is passed as `./-name` to POSIX tools, so it cannot be read as an option; use `helpers.pathArg`
   for every path.

The monitor wraps your script in a section with a random marker, so you do not print markers yourself. Output that
looks like a marker but does not carry the poll's random value is ignored. The section is named after the collector and its
position in the machine's `collectors` list (`flag-file.0`, `flag-file.1`), so a collector may be used twice on one machine.
If your script prints text from files that could look like your own markers (a log line starting with `##`), prefix every
such line (the `ghidra` collector prefixes them with `>`) and strip the prefix in `parse`.

### `parse(stdout, options, ctx)`

`stdout` is what your script printed, lines joined with `\n` (a trailing `\r` is already removed from each line). Throw an `Error` when the output is not what you expect: the card shows
"no data: <id>" and the other collectors are not affected. `parse` may be `async`.

`ctx`:

| Field | Meaning |
|---|---|
| `ctx.os` | The machine's OS. |
| `ctx.machine` | The machine id. |
| `ctx.memory` | A plain object that is yours for this machine: keep what you need from the previous poll (for example a CPU counter) here. |
| `ctx.shared` | Shared data, see below. |
| `ctx.now` | The time of the poll in ms. |

### Result

Return any of these (all optional). The server cleans every field and bounds sizes, so a bug cannot break the page.

```js
{
  health: {
    cpu:   { pct, cores },                         // pct 0-100
    mem:   { total, used },                        // bytes
    disks: [{ name, total, free }],                // bytes
    power: { source: 'ac' | 'battery', percent, charging, mode, sleepDisabled },
    uptimeSec,
  },
  jobs: [{                                         // rows under the machine card
    id,                                            // stable while the job runs (left out: a hash of machine, kind and label)
    kind,                                          // 'build' | 'test' | 'analysis' | any word
    label, project, detail,                        // title, second line parts
    state,                                         // 'running' (default) | 'done'
    elapsedSec, finishedAgoSec, quietSec,
    cpu,                                           // percent of one core (400 = four cores)
    rssBytes, children,
  }],
  queue: { title, items: [{ n, state, label, owner }] },   // a queue section under the machines
  notes: [{                                        // small facts in the card
    id, label, value, detail,
    tone,                                          // 'blue' | 'green' | 'orange' | 'red' | 'gray'
    items: [{ label, value, sub }],                // optional short list (for example the top processes)
  }],
}
```

Several collectors can fill `health` (their keys are merged), `jobs` and `notes` (concatenated) and `queue` (one section each).

## Shared process snapshot (`uses: ['procs']`)

Process-based collectors would each query the process list. Instead, a collector that declares `uses = ['procs']` gets one
snapshot per poll in `ctx.shared`, taken once for all of them:

```js
const list = ctx.shared['_procs'];   // [{ pid, ppid, name, base, exe, cmd, cpuSec, cpuPct, rssBytes, elapsedSec }]
```

`base` is the lower-case name without `.exe`. `cpuPct` is the change since the previous poll, in percent of one core
(the lifetime average the first time a process is seen). The snapshot is read with a single CIM query (Windows) or one
`ps` call (macOS/Linux).

## Testing a collector

`parse` is a pure function: feed it a string. Keep sample output in your test with **invented** values and scrub anything
real. Try it against the real machine with:

```sh
node bin/machine-monitor.mjs check --config my-config.json
```

`check` prints, per machine, its status and how many jobs, queues and notes each poll produced, and lists collectors
that returned no data.
