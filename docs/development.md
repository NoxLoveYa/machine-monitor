# Development

Build and run: [README](../README.md#build-from-source).

## Tests

```sh
node --test                                     # parsers, config, collector loading, poller, engine, leak scan
node bin/machine-monitor.mjs engine --demo      # the engine on invented data; ends when stdin closes
cd app
cargo test --workspace                          # plain `cargo test` runs the root package only
cargo clippy --workspace --all-targets -- -D warnings
cargo fmt --check
```

Tests use invented values (`host.example`, `alice`, `C:\work\demo`). Real command output used as a fixture must be scrubbed.
`test/real-shell.test.mjs` runs the generated scripts against temp files: the POSIX ones under `/bin/sh` (on Windows under
Git's `C:\Program Files\Git\bin\bash.exe`, skipped when it is missing) and the `processes` one under Windows PowerShell
(skipped elsewhere).

## Leak scan

`test/leakcheck.test.mjs` scans every tracked and not-ignored file (names and content) for IPv4
addresses, e-mail addresses and home-folder paths (the Windows, macOS and Linux user-profile roots; only the invented names `alice`, `demo`
and `a` are allowed), plus every word in an untracked `.leakcheck.local`
(one case-insensitive word or phrase per line; `#` starts a comment). The text chunks of PNG files (`tEXt`, `zTXt`, `iTXt`, `eXIf`)
are scanned too; what a screenshot shows is not, so look at it yourself. A failure prints file and line, never the word.
Keep your own private names there so they can never be committed by accident.

`node bin/machine-monitor.mjs leakcheck --history` runs the same scan over **every file version and commit message in the git
history** (a value that was committed and deleted again is still published with the history), and reports a commit author or
committer e-mail address that is not a GitHub `noreply` address. Run it before the first push; it is not part of `node --test`
because history cannot be rewritten by a test.

## Layout

```
bin/            command line entry
src/            the engine and the command line
  config.mjs, expand.mjs, presets.mjs, projectpaths.mjs, template.mjs, ids.mjs, hostos.mjs
                    config loading, version 2 expansion, preset and path rules, label templates, id rules
  configfile.mjs, machinecmds.mjs, migrate.mjs, probe.mjs, reload.mjs, jsonproblem.mjs
                    atomic config edits, add/remove/list/expand/migrate, SSH OS probe, hot reload
  poller.mjs, history.mjs, runner.mjs, script.mjs, quote.mjs, executables.mjs
                    polling, the last 5 minutes of loads, local and SSH runner, script combiner, quoting
  normalize.mjs, jobinfo.mjs, cargo.mjs, procs.mjs, journal.mjs
                    job schema cleaning, job facts, cargo command lines, process snapshot, job journal join
  policy.mjs, leakcheck.mjs, cli.mjs, demo.mjs
                    job policy, leak scan, commands, the --demo data
  engine/           the engine process: the messages to the app and its commands
  model/            what a state means: words, counts, alerts, steering figures (pure modules)
collectors/     the built-in collectors, one file each
app/            the Windows app: crates/gui (window, tray, settings), crates/platform (Windows), installer
examples/       example configs (version 2 and 1), an example collector
docs/           the documents (docs/README.md lists them)
test/           node --test files
```
