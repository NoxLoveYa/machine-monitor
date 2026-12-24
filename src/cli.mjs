// Command line: engine, init, check, add, remove, list, expand, migrate, leakcheck.

import { parseArgs } from 'node:util';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defaultConfigPath, initConfig, readConfigFile, validateConfig, collectorPathsOf, ConfigError } from './config.mjs';
import { loadCollectors } from './collectors.mjs';
import { resolveConfigFile, UsageError } from './configfile.mjs';
import { addMachine, removeMachine, listMachines, expandMachines, migrateConfig } from './machinecmds.mjs';
import { Poller } from './poller.mjs';
import { killAll } from './runner.mjs';
import { SCENARIOS } from './demo.mjs';
import { runEngine } from './engine/run.mjs';
import { scan, scanHistory, formatHits } from './leakcheck.mjs';

const HELP = `machine-monitor: a read-only live monitor for your machines

The monitor is the Windows app. This command line sets up and checks its config.

Usage: machine-monitor <init|check|add|remove|list|expand|migrate|leakcheck|engine> [options]

  init       write a starter config with only this machine (never overwrites)
  check      validate the config, load the collectors and poll every machine once
  add <id>   add a machine to the config file (a backup is kept as <file>.bak)
               --ssh [user@]host  an ssh machine (without it: this computer)   --ssh-port <n>  ssh port   --key <file>  ssh key
               --os auto|windows|macos|linux   --name <text>   --root <path>  folder holding the project checkouts
               --paused   --no-probe  do not ask the machine for its OS (needs --os)   --dry-run  show, write nothing
  remove <id>  remove a machine from the config file (--dry-run: show only)
  list       the machines, their projects and collectors (--json for scripts); no ssh, no polling
  expand [<id>]  the collector entries each machine runs after defaults and projects are applied (JSON)
  migrate    turn a version 1 config into version 2: writes <name>.v2.json beside it (never over a file)
               --in-place  replace the file after copying the original to <name>.v1.bak.json   --dry-run  show the result, write nothing
  leakcheck  scan the repository files for private values (IP and e-mail addresses, home folders, your deny-list);
             with --history also every file version and commit message in the git history. Exit code 1 on a hit.
  engine     the data side of the app, which starts it itself: JSON lines on stdout, commands on stdin
             (docs/app-protocol.md); a changed config file is applied within about 2 s; ends when stdin closes

Options:
  --config <file>   config file (default: ${defaultConfigPath()})
  --profile <name>  config file <name>.json beside the default one (not with --config)
  --demo            engine with three invented machines (no config needed)
  --scenario <name> with --demo: busy (default), idle, or away (one machine switched off, one not answering)
  --history         with leakcheck: scan the whole git history too
  -h, --help        this text
`;

async function loadAll(file) {
  const raw = readConfigFile(file);
  const { registry, problems } = await loadCollectors(collectorPathsOf(raw));
  if (problems.length) throw new ConfigError(problems);
  return { config: validateConfig(raw, registry), registry };
}

const printWarnings = (config) => {
  for (const w of config.warnings) console.log(`warning: ${w}`);
};

function scenarioOf(values) {
  if (values.scenario !== undefined && !values.demo) throw new UsageError('--scenario needs --demo');
  const scenario = values.scenario ?? 'busy';
  if (!SCENARIOS.includes(scenario)) throw new UsageError(`--scenario must be one of ${SCENARIOS.join(', ')}`);
  return values.demo ? scenario : null;
}

async function check(values) {
  const file = resolveConfigFile(values);
  const { config, registry } = await loadAll(file);
  console.log(`config ok: ${file}`);
  printWarnings(config);
  console.log(`collectors: ${[...registry.keys()].join(', ')}`);
  const poller = new Poller(config.machines, registry);
  await Promise.all(poller.machines.filter((m) => !m.cfg.paused).map((m) => poller.pollOnce(m)));
  const { machines, journal } = poller.state();
  return reportCheck(machines, console.log, journal.sources);
}

// Prints one line per machine, then one per job the job policy flags, then one per job journal; the exit code is 1 when a machine is
// offline or degraded (a poll that only partly worked) or a job warns that it should run on another machine. A job on its fallback is
// only listed.
export function reportCheck(snapshot, log = console.log, journals = []) {
  let bad = 0;
  for (const s of snapshot) {
    const errs = Object.entries(s.collectorErrors).map(([id, e]) => `${id}: ${e}`);
    if (s.status === 'offline' || s.status === 'degraded') bad++;
    log(`  ${s.id.padEnd(16)} ${s.status.padEnd(8)} jobs ${s.jobs?.length ?? 0}, queues ${s.queues?.length ?? 0}, notes ${s.notes?.length ?? 0}${s.error ? `  (${s.error})` : ''}${errs.length ? `  [${errs.join('; ')}]` : ''}`);
    for (const j of s.jobs || []) {
      if (j.policy?.state === 'warn') {
        bad++;
        log(`    policy: ${j.kind} "${j.label}" should run on another machine`);
      } else if (j.policy?.state === 'fallback') {
        log(`    policy: ${j.kind} "${j.label}" runs here as a fallback${j.policy.reason ? ` (${j.policy.reason})` : ''}`);
      }
    }
  }
  for (const j of journals) {
    const skipped = j.skipped.unknownSchema + j.skipped.bad + j.skipped.big + (j.skipped.more ?? 0);
    log(`  ${j.machine.padEnd(16)} job-journal${j.name && j.name !== 'job-journal' ? ` (${j.name})` : ''}: ${j.ok ? `${j.entries} entries, ${j.live} live, ${skipped} skipped` : `no data (${j.error})`}`);
  }
  return bad ? 1 : 0;
}

// Scans the working tree (and with --history every stored version) of the repository the monitor runs from.
function leakcheck(values) {
  const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
  const hits = [...scan(root), ...(values.history ? scanHistory(root) : [])];
  console.log(hits.length ? `private values found:\n${formatHits(hits)}` : `no private values found${values.history ? ' (files and git history)' : ''}`);
  return hits.length ? 1 : 0;
}

const OPTIONS = {
  config: { type: 'string' },
  profile: { type: 'string' },
  demo: { type: 'boolean' },
  scenario: { type: 'string' },
  history: { type: 'boolean' },
  ssh: { type: 'string' },
  'ssh-port': { type: 'string' },
  key: { type: 'string' },
  os: { type: 'string' },
  name: { type: 'string' },
  root: { type: 'string' },
  paused: { type: 'boolean' },
  'no-probe': { type: 'boolean' },
  'dry-run': { type: 'boolean' },
  'in-place': { type: 'boolean' },
  json: { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
};

// Commands that take one machine id (as the only positional after the command) -> their handler.
const ID_COMMANDS = { add: addMachine, remove: removeMachine, expand: expandMachines };

// The options each command takes, besides the global ones. Any other option is a usage error: a flag that is silently
// ignored (`add x --port 2222` writing an entry without an ssh port) is worse than a refusal.
const GLOBAL_OPTIONS = ['config', 'profile', 'help'];
const COMMAND_OPTIONS = {
  engine: ['demo', 'scenario'],
  init: [],
  check: [],
  add: ['ssh', 'ssh-port', 'key', 'os', 'name', 'root', 'paused', 'no-probe', 'dry-run'],
  remove: ['dry-run'],
  list: ['json'],
  expand: [],
  migrate: ['in-place', 'dry-run'],
  leakcheck: ['history'],
};

function checkOptions(command, values) {
  const allowed = COMMAND_OPTIONS[command];
  if (!allowed) return; // an unknown command is reported by main
  for (const name of Object.keys(values)) {
    if (!GLOBAL_OPTIONS.includes(name) && !allowed.includes(name)) throw new UsageError(`${command}: --${name} is not an option of this command (see --help)`);
  }
}

// `deps` is for tests: { probe } replaces the ssh OS probe of `add`.
export async function main(argv, deps = {}) {
  let parsed;
  try {
    parsed = parseArgs({ args: argv, allowPositionals: true, options: OPTIONS });
  } catch (err) {
    console.error(`${err.message}\n\n${HELP}`);
    return 2;
  }
  const { values, positionals } = parsed;
  const command = positionals[0];
  if (values.help || command === undefined) {
    console.log(HELP);
    return 0;
  }
  try {
    checkOptions(command, values);
    if (command === 'engine') {
      const scenario = scenarioOf(values);
      return await runEngine({ file: scenario ? null : resolveConfigFile(values), scenario, load: loadAll }); // ends the process itself
    }
    if (command === 'init') {
      const r = initConfig(resolveConfigFile(values));
      console.log(r.created ? `wrote ${r.path}` : `${r.path} already exists: left as it is`);
      return 0;
    }
    if (command === 'check') return await check(values);
    if (command === 'leakcheck') return leakcheck(values);
    if (command === 'list') {
      if (positionals.length > 1) throw new UsageError('list: no arguments');
      return await listMachines(values, resolveConfigFile(values));
    }
    if (command === 'migrate') {
      if (positionals.length > 1) throw new UsageError('migrate: no arguments');
      return await migrateConfig(values, resolveConfigFile(values));
    }
    if (command in ID_COMMANDS) {
      if (positionals.length > 2) throw new UsageError(`${command}: one machine id only`);
      return await ID_COMMANDS[command](values, positionals[1], resolveConfigFile(values), command === 'add' ? { probe: deps.probe } : {});
    }
    console.error(`unknown command "${command}"\n\n${HELP}`);
    return 2;
  } catch (err) {
    console.error(err instanceof ConfigError ? err.message : `error: ${err.message}`);
    return err.exitCode ?? 1;
  }
}
