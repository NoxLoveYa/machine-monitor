# machine-monitor

A Windows tray app that shows what your build and test machines are doing: the running and waiting jobs (builds, test
runs, analyses, queues), the finished and failed ones, and each machine's CPU, memory, disks, power and GPU. It only
reads: it never starts or stops anything on a machine. The machines can run Windows, macOS or Linux, on this computer
or over SSH.

![The window with three demo machines](docs/screenshot.png)

*Demo data: the machines and projects are invented.*

- **Now** draws every machine with its jobs, **Jobs** lists and filters them, **Figures** says how long jobs waited and
  what was lost, and the bell holds the alerts. A job opens with its timeline and log.
- **Ctrl+Alt+M** shows and hides the window. Closing the window only hides it; **Quit** in the tray menu ends the app.
- **Ctrl+K** finds pages, machines, projects and jobs by a few letters, and does what the app can do: mark alerts read,
  mute, change the theme, open the config folder, hide the window, quit.
- **Single keys**: `1` `2` `3` for the three pages, `/` to find, `n` for the alerts, `r` marks an alert read there and
  `Shift+R` all of them, Esc goes back, `?` lists every key. They rest while you type, and a switch in the settings turns
  them off.
- A failed job or a machine that stops answering raises a Windows notice while the window is not in front.
- Settings: the key, single keys, the theme, start with Windows, notices.

## Install

You need Windows 10 or 11 (x64) and [Node.js](https://nodejs.org) 22 or newer on `PATH`. SSH machines also need `ssh`
(Windows has one built in) and key login.

[Build the setup](#build-from-source) and run `machine-monitor-<version>-windows-x64-setup.exe`. It installs for your
user only, without administrator rights. It is not code signed, so Windows SmartScreen warns the first time.
Uninstalling keeps your config and settings.

## First config

Start the app and press **Begin with this computer**. That writes `%APPDATA%\machine-monitor\config.json` with only this
computer in it; the button beside it opens the folder. Add the other machines in the file ([Config](#config)), or with
the command line that is installed with the app:

```powershell
$mm = "$env:LOCALAPPDATA\Programs\Machine monitor\engine\bin\machine-monitor.mjs"
node $mm init                                          # the same first config, without the app
node $mm add mac --ssh alice@mac --name "Mac mini"     # add an SSH machine
node $mm check                                         # poll every machine once and print what was found
```

The app applies a change of the file within a few seconds. When the file has errors it lists every one with its place in
the file, and works on with the last good config.

**SSH machines must already be in your `known_hosts`.** The monitor never writes that file and refuses a host that is
not in it: run `ssh alice@mac` once by hand, check the fingerprint and accept it.

## Config

A small config is enough:

```json
{
  "version": 2,
  "machines": [
    { "id": "desktop", "name": "Desktop", "os": "windows" },
    { "id": "mac", "name": "Mac mini", "os": "macos", "ssh": "alice@mac" }
  ]
}
```

Projects, presets, poll intervals, job policies and the older version 1 format: [docs/config.md](docs/config.md), with a
complete [example](examples/config.example.json). What can be read from a machine:
[the built-in collectors](docs/builtin-collectors.md), or [write your own](docs/collectors.md).

## Commands

`node <path>\bin\machine-monitor.mjs <command> [options]`; in a clone, `.\monitor.ps1` or `./monitor.sh` do the same.
The command line works on Windows, macOS and Linux. Without a command it prints the help.

| Command | What it does | Options |
|---|---|---|
| `init` | Write a starter config with only this computer. Never overwrites. | |
| `check` | Validate the config and poll every machine once. Exit code 1 if a machine is offline or degraded, or a job breaks a [job policy](docs/config.md#job-policy). | |
| `add <id>` | Add a machine. Keeps the previous file as `<file>.bak`. An SSH machine is asked for its OS first. | `--ssh [user@]host` (without it: this computer), `--ssh-port <n>`, `--key <file>`, `--os auto\|windows\|macos\|linux`, `--name <text>`, `--root <path>`, `--paused`, `--no-probe` (needs `--os`), `--dry-run` |
| `remove <id>` | Remove a machine (backup `<file>.bak`). | `--dry-run` |
| `list` | The machines, their projects and collectors. No SSH, no polling. | `--json` |
| `expand [<id>]` | What each machine runs once defaults and projects are applied, as JSON. | |
| `migrate` | Turn a version 1 config into version 2, in `<name>.v2.json`. | `--in-place`, `--dry-run` |
| `leakcheck` | Scan the repository for private values, before you publish. | `--history` |
| `engine` | The data side of the app, which starts it itself ([protocol](docs/app-protocol.md)). | `--demo`, `--scenario busy\|idle\|away` |

Every command also takes `--config <file>` or `--profile <name>` (the file `<name>.json` beside the default one), and
`-h`. Without them the file is `%APPDATA%\machine-monitor\config.json` on Windows and
`~/.config/machine-monitor/config.json` elsewhere (`$XDG_CONFIG_HOME` if set).

Exit codes: `0` ok; `1` invalid config or value, or `check` or `leakcheck` found something; `2` wrong command line;
`3` `add` could not ask the machine for its OS, and wrote nothing.

## Security

- The collectors only read. A collector is code, so read one you got from somebody else before you use it.
- The app and the engine open no network port: they talk over a pipe.
- SSH runs in batch mode, without forwarding, with strict host key checks and a timeout.
- Config values and machine output never become shell syntax.
- Keep host names, users and key paths in your config, not in this repository.

Details: [docs/security.md](docs/security.md).

## Build from source

You need Node.js 22 or newer, Rust 1.92 or newer, the Windows SDK and, for the setup, Inno Setup 6. The Node side has no
dependencies: no `npm install`.

```powershell
node --test                                   # engine, collectors and command line
cd app
cargo run --release -- --demo                 # the app on invented data
cargo test --workspace
.\installer\build.ps1                         # release exe and setup, in installer\output
```

The app also takes `--config <file>`, `--tray` (start without a window), `--light`, `--engine <script>` and
`--replay <file.jsonl>`. Tests, the leak scan and the layout of the code: [docs/development.md](docs/development.md).

## License

[MIT](LICENSE). The setup also holds the licences of the font and libraries in the app.
