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
| `check` | Validate the config, load the collectors, poll every machine once and print what was found. Exit code 1 if a machine is offline. |
| `--config <file>` | Config file. Default: `%APPDATA%\machine-monitor\config.json` on Windows, `$XDG_CONFIG_HOME/machine-monitor/config.json` (else `~/.config/...`) elsewhere. |
| `--port <n>` | Port. Default from the config, else 8787. `0` picks a free one. |
| `--lan` | Listen on all interfaces; every request needs the token printed at start. |
| `--no-browser` | Do not open the page. |
| `--demo` | Serve three invented machines (no config needed). |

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
| `collectorPaths` | Folders with extra collector modules (`*.mjs`). `~` is your home folder. |
| `machines[].id` | Short name: lowercase letters, digits, `-`, `_`. Unique. |
| `machines[].name` | Shown in the card (default: the id). |
| `machines[].transport` | `local` (this machine) or `ssh`. |
| `machines[].os` | `windows`, `macos` or `linux`: decides the shell (PowerShell or sh) and which collectors apply. |
| `machines[].ssh` | `host`, `user` (optional), `identityFile` (optional), `port` (optional). Needs key login: ssh runs in batch mode and never asks for a password. |
| `machines[].intervalMs` | Poll interval. Default 3000 (local) or 5000 (ssh). The minimum is 1000 (local) and **5000 (ssh)**. |
| `machines[].timeoutMs` | Hard timeout of one poll (default 10000 local, 8000 ssh). The process is killed after that. |
| `machines[].paused` | `true`: not polled, shown as "Paused". |
| `machines[].collectors` | List of `"id"` or `{ "id", "options", "intervalMs", "enabled" }`. Default: `health` and `processes`. |

### Polling

Every poll of a machine is **one** call: the scripts of all enabled collectors are combined into one command
(sections with random markers), run once, and each collector parses its own section. Over SSH that is one connection per
poll. A machine that does not answer shows "Offline" with its last good data greyed out; it never delays the others.
A collector can also ask to run less often (the heavy-queue and Ghidra collectors run at most every 4 s).

### Built-in collectors

| Collector | OS | Reads | Options |
|---|---|---|---|
| `health` | all | CPU load, memory, disks, power source, battery, power mode, sleep prevention | `disks`: drives (Windows, e.g. `"C:"`) or folders (macOS/Linux) to show |
| `processes` | all | Build and test processes as job rows: one row per process tree (cargo → rustc → linker …) with child count, CPU, memory, elapsed time, project, and the script that started it | `rules`, `projectPatterns`, `viaPatterns`, `ignoreChildren`, `groupChildren` |
| `top` | all | The top N processes by CPU | `count` (3), `exclude`, `minCpu` |
| `ghidra` | all | Headless Ghidra analyses: running ones with the latest log line (the current analyzer), recently finished ones | `projectsDir` (required), `recentMinutes`, `processMatch` |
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

## Collectors (plug-ins)

A collector is one `.mjs` file that exports `id`, `title`, `os`, `script(os, options, helpers)` and
`parse(stdout, options, ctx)`. Put your own in a folder and name it in `collectorPaths`: no fork needed. The API, a
minimal example and the rules for safe scripts are in [docs/collectors.md](docs/collectors.md).

## Security notes

- **Read-only by design.** The built-in scripts only read. A collector is code you choose to load, so read third-party ones before you add them to `collectorPaths`.
- **Loopback by default.** The server binds `127.0.0.1` and rejects requests whose `Host` header is not the loopback address (DNS-rebinding guard).
- **`--lan` needs the token.** A random token is generated at every start and printed in the URL. Requests without it get `403`. Opening the URL once sets a `HttpOnly; SameSite=Strict` cookie. The traffic is plain HTTP: use it on a network you trust, or put it behind your own TLS proxy.
- **GET only.** Other methods get `405`. The page is served with a strict Content-Security-Policy (no inline script, no remote content). Machine data is only ever set as text, never as HTML.
- **No injection.** Config values and machine output never become shell syntax. Values that go into a script (paths, names) are validated and passed as single-quoted literals; the script itself is sent as base64 (`-EncodedCommand` or `base64 --decode`). Local processes are started without a shell. SSH gets the user and host as separate arguments; the host and user are checked against a strict pattern.
- **SSH hardening.** Batch mode (no prompts), 3 s connect timeout, a hard kill after `timeoutMs`. The monitor never changes `known_hosts`: connect once by hand to trust a new host.
- **Secrets stay out of the repo.** Host names, users, key paths and project names belong in your config only. `.gitignore` covers `config.json`, logs and screenshots; `npm test` includes a leak scan (see below).

## Development

```sh
node --test                              # all tests: parsers, config, collector loading, poller, server, leak scan
node bin/machine-monitor.mjs serve --demo
```

Tests use invented values (`host.example`, `alice`, `C:\work\demo`). Real command output used as a fixture must be scrubbed.

**Leak scan.** `test/leakcheck.test.mjs` scans every tracked and not-ignored file (names and content) for IPv4
addresses, e-mail addresses and home-folder paths (the Windows and macOS user-profile roots), plus every word in an untracked `.leakcheck.local`
(one case-insensitive word or phrase per line; `#` starts a comment). A failure prints file and line, never the word.
Keep your own private names there so they can never be committed by accident.

Layout:

```
bin/            command line entry
src/            config, poller, runner (local/ssh), script combiner, server, quoting, leak scan
collectors/     the built-in collectors, one file each
public/         the page (index.html, style.css, app.js)
examples/       example config and an example collector
docs/           collector API
test/           node --test files
```

## License

MIT, see [LICENSE](LICENSE).
