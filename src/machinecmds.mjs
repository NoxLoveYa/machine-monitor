// The commands that edit or show the machines of the config file: add, remove, list, expand, migrate. They work on the raw JSON, change
// only what the command asks for, validate the whole result, and write only when it is valid (src/configfile.mjs).

import { writeFileSync, copyFileSync, constants as fsConstants } from 'node:fs';
import path from 'node:path';
import { ID, isObj } from './ids.mjs';
import { rootProblem, OSES } from './projectpaths.mjs';
import { detectOs } from './hostos.mjs';
import { HOST, USER, ConfigError, collectorPathsOf, validateConfig, expandHome } from './config.mjs';
import { loadCollectors } from './collectors.mjs';
import { ConfigFileError, UsageError, readRaw, writeConfig } from './configfile.mjs';
import { probeOs, ProbeError } from './probe.mjs';
import { migrate, formatReport } from './migrate.mjs';

function read(file) {
  try {
    return readRaw(file);
  } catch (err) {
    if (err instanceof ConfigFileError) throw new Error(`${file}: ${err.message}`);
    throw err;
  }
}

function machinesOf(raw) {
  if (!isObj(raw)) throw new Error('the config must be a JSON object');
  if (raw.machines !== undefined && !Array.isArray(raw.machines)) throw new Error('"machines" in the config must be a list');
  return raw.machines || [];
}

// Loads the collectors the raw config names and validates it. The returned config is the same one the engine would run.
async function validated(raw) {
  const { registry, problems } = await loadCollectors(collectorPathsOf(raw));
  if (problems.length) throw new ConfigError(problems);
  return validateConfig(raw, registry);
}

async function validatedOrNothingWritten(raw) {
  try {
    return await validated(raw);
  } catch (err) {
    if (err instanceof ConfigError) throw new Error(`${err.message}\nnothing written`);
    throw err;
  }
}

const hostOf = (m) => (m.ssh ? `${m.ssh.user ? `${m.ssh.user}@` : ''}${m.ssh.host}` : '');
const namesOf = (m) => m.collectors.map((c) => c.name ?? c.id);

// Where a project's root on this machine comes from, for the summary line (the order of docs/design-config-v2.md section 2.3).
function rootNote(next, entry, os, projectId) {
  const project = (Array.isArray(next.projects) ? next.projects : []).find((p) => isObj(p) && p.id === projectId);
  if (entry.root) return `root ${entry.root} from --root`;
  if (project?.roots?.[os]) return `root ${project.roots[os]} from projects.${projectId}.roots.${os}`;
  if (next.defaults?.roots?.[os]) return `root ${next.defaults.roots[os]} from defaults.roots.${os}`;
  return 'no root: patterns only';
}

function summarise(log, file, next, entry, machine, verb, backup) {
  const how = machine.transport === 'ssh' ? `ssh ${hostOf(machine)}, ${machine.os}` : `local, ${machine.os}`;
  log(`${verb} ${machine.id} (${how}) to ${file}`);
  if (backup) log(`  backup:     ${backup}`);
  if (machine.projects?.length) log(`  projects:   ${machine.projects.map((p) => `${p} (${rootNote(next, entry, machine.os, p)})`).join(', ')}`);
  log(`  collectors: ${namesOf(machine).join(', ') || '(none)'}`);
}

// Turns the flags into the shortest entry the loader accepts. Value problems throw plain errors (exit 1), a wrong command line a UsageError.
function buildEntry(id, values, hostOs) {
  if (!ID.test(id)) throw new Error(`id: use lowercase letters, digits, "-" or "_" (max 32), not "${id}"`);
  const wantsOs = values.os ?? 'auto';
  if (wantsOs !== 'auto' && !OSES.includes(wantsOs)) throw new Error(`--os: use auto, ${OSES.join(', ')}`);
  const entry = { id };
  if (values.name !== undefined) {
    if (!values.name || values.name.length > 40) throw new Error('--name: 1 to 40 characters');
    if (values.name !== id) entry.name = values.name;
  }
  let ssh;
  if (values.ssh === undefined) {
    if (values['ssh-port'] !== undefined || values.key !== undefined) throw new UsageError('--ssh-port and --key need --ssh');
    if (wantsOs !== 'auto' && wantsOs !== hostOs) throw new Error(`--os ${wantsOs}: a local machine is ${hostOs} (add --ssh for another computer)`);
    entry.os = hostOs;
  } else {
    const cut = values.ssh.lastIndexOf('@');
    const host = values.ssh.slice(cut + 1);
    const user = cut >= 0 ? values.ssh.slice(0, cut) : undefined;
    if (!HOST.test(host)) throw new Error(`--ssh: "${host}" is not a host name or address (letters, digits, . : _ -)`);
    if (cut >= 0 && !USER.test(user)) throw new Error('--ssh: the user name may hold letters, digits, . _ - @ space and \\ only');
    ssh = { host, ...(user ? { user } : {}) };
    if (values['ssh-port'] !== undefined) {
      const port = /^\d+$/.test(values['ssh-port']) ? Number(values['ssh-port']) : NaN;
      if (!(port >= 1 && port <= 65535)) throw new Error('--ssh-port: 1-65535');
      ssh.port = port;
    }
    if (values.key !== undefined) {
      if (!values.key || /[\0\r\n]/.test(values.key)) throw new Error('--key: a file path');
      ssh.identityFile = values.key;
    }
  }
  if (values.root !== undefined) {
    const bad = rootProblem(values.root);
    if (bad) throw new Error(`--root: ${bad}`);
  }
  return { entry, ssh, wantsOs };
}

// `probe({ ssh: { host, user?, port?, identityFile? }, os, sshPath? })` is the ssh OS probe (src/probe.mjs; tests inject a fake). `os` is what
// --os asked for ("auto" when absent). It returns the detected OS or throws: a ProbeError (exit code 3), or a plain error for a mismatch (1).
export async function addMachine(values, id, file, { probe = probeOs, log = console.log, hostOs = detectOs() } = {}) {
  if (!id) throw new UsageError('add: give the machine id (machine-monitor add <id> [--ssh [user@]host] ...)');
  const { entry, ssh, wantsOs } = buildEntry(id, values, hostOs);
  const { raw, text } = read(file);
  const machines = machinesOf(raw);
  if (machines.some((m) => isObj(m) && m.id === id)) throw new Error(`a machine "${id}" already exists in ${file}`);
  if (values.root !== undefined && raw.version !== 2) throw new Error('--root needs version 2: run migrate first'); // version 1 ignores root, and migrate refuses a file that has one
  if (ssh) {
    if (values['no-probe']) {
      if (wantsOs === 'auto') throw new Error('--no-probe needs --os (nothing can tell the OS without the probe)');
      entry.os = wantsOs;
    } else {
      const sshPath = typeof raw.sshPath === 'string' && raw.sshPath ? expandHome(raw.sshPath) : undefined;
      try {
        entry.os = await probe({ ssh, os: wantsOs, ...(sshPath ? { sshPath } : {}) });
        log(`probing ${id} over ssh (read-only: uname -s) ... ${entry.os}`);
      } catch (err) {
        // With --os the entry is written anyway (a sleeping laptop can be added): the failure becomes a warning. A mismatch still fails.
        if (wantsOs === 'auto' || !(err instanceof ProbeError)) throw err;
        log(`warning: ${err.detail}`);
        entry.os = wantsOs;
      }
    }
    entry.ssh = ssh.port === undefined && ssh.identityFile === undefined ? `${ssh.user ? `${ssh.user}@` : ''}${ssh.host}` : ssh;
  }
  if (values.root !== undefined) entry.root = values.root;
  if (values.paused) entry.paused = true;
  const next = { ...raw, machines: [...machines, entry] };
  const machine = (await validatedOrNothingWritten(next)).machines.find((m) => m.id === id);
  if (values['dry-run']) {
    summarise(log, file, next, entry, machine, 'would add');
    log(`  entry:      ${JSON.stringify(entry)}`);
    log('dry run: nothing written');
    return 0;
  }
  const backup = writeConfig(file, next, text);
  summarise(log, file, next, entry, machine, 'added', backup);
  log('a running monitor picks this up within 2 s');
  return 0;
}

export async function removeMachine(values, id, file, { log = console.log } = {}) {
  if (!id) throw new UsageError('remove: give the machine id (machine-monitor remove <id>)');
  const { raw, text } = read(file);
  const machines = machinesOf(raw);
  if (!machines.some((m) => isObj(m) && m.id === id)) throw new Error(`no machine "${id}" in ${file}`);
  if (raw.version !== 2 && machines.length === 1) throw new Error('a version 1 config needs at least one machine: add another before removing this one');
  const next = { ...raw, machines: machines.filter((m) => !(isObj(m) && m.id === id)) };
  await validatedOrNothingWritten(next);
  if (values['dry-run']) {
    log(`would remove ${id} from ${file}\ndry run: nothing written`);
    return 0;
  }
  const backup = writeConfig(file, next, text);
  log(`removed ${id} from ${file}`);
  log(`  backup:     ${backup}`);
  log('a running monitor picks this up within 2 s');
  return 0;
}

// Copies `file` to `<name>.v1.bak.json` beside it (never over an older backup: `<name>.v1.bak-2.json`, ...). Returns the backup path.
function backupOriginal(file) {
  const { dir, name } = path.parse(file);
  for (let n = 1; n < 1000; n++) {
    const target = path.join(dir, `${name}.v1.bak${n === 1 ? '' : `-${n}`}.json`);
    try {
      copyFileSync(file, target, fsConstants.COPYFILE_EXCL);
      return target;
    } catch (err) {
      if (err.code !== 'EEXIST') throw new ConfigFileError(`cannot write the backup: ${err.code || err.message}`);
    }
  }
  throw new ConfigFileError('too many backups of the original next to it: remove some first');
}

// Writes the version 2 file: beside the source as `<name>.v2.json` (never over an existing file), or with --in-place over the source after
// a copy of the original. --dry-run writes nothing. The source is only replaced through writeConfig (atomic, aborts when it changed).
export async function migrateConfig(values, file, { log = console.log } = {}) {
  if (values['in-place'] && values['dry-run']) throw new UsageError('migrate: use --in-place or --dry-run, not both');
  const { raw, text } = read(file);
  if (isObj(raw) && raw.version === 2) {
    log(`${file} is already version 2: nothing to do`);
    return 0;
  }
  const { registry, problems } = await loadCollectors(collectorPathsOf(raw));
  if (problems.length) throw new ConfigError(problems);
  const { v2, report } = migrate(raw, registry);
  const lines = formatReport(report);
  if (values['dry-run']) {
    log(JSON.stringify(v2, null, 2));
    for (const l of lines) log(l);
    log('dry run: nothing written');
    return 0;
  }
  if (values['in-place']) {
    const original = backupOriginal(file);
    writeConfig(file, v2, text);
    log(`migrated ${file} to version 2`);
    log(`  original:   ${original}`);
  } else {
    const { dir, name } = path.parse(file);
    const out = path.join(dir, `${name}.v2.json`);
    try {
      writeFileSync(out, `${JSON.stringify(v2, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
    } catch (err) {
      throw new Error(err.code === 'EEXIST' ? `${out} exists already: move it away first (nothing written)` : `cannot write ${out}: ${err.code || err.message}`);
    }
    log(`wrote ${out} (${file} is unchanged; use --config to try it, or run migrate --in-place)`);
  }
  for (const l of lines) log(`  ${l}`);
  return 0;
}

// No ssh and no polling: only the file.
export async function listMachines(values, file, { log = console.log } = {}) {
  const config = await validated(read(file).raw);
  const rows = config.machines.map((m) => ({
    id: m.id, name: m.name, transport: m.transport, os: m.os, host: m.ssh?.host ?? null, user: m.ssh?.user ?? null, paused: m.paused, projects: m.projects || [], collectors: namesOf(m),
  }));
  if (values.json) {
    log(JSON.stringify({ version: config.version, machines: rows, warnings: config.warnings }, null, 2));
    return 0;
  }
  const cells = [['id', 'name', 'transport', 'os', 'host', 'projects', 'collectors'], ...config.machines.map((m, i) => [rows[i].id, rows[i].name, rows[i].transport, rows[i].os, hostOf(m) || '-', rows[i].projects.join(', ') || '-', rows[i].collectors.join(', ') + (m.paused ? '  [paused]' : '')])];
  const widths = cells[0].map((_, c) => Math.max(...cells.map((r) => r[c].length)));
  for (const r of cells) log(r.map((cell, c) => (c === r.length - 1 ? cell : cell.padEnd(widths[c]))).join('  '));
  for (const w of config.warnings) log(`warning: ${w}`);
  return 0;
}

// What the poller will run for each machine: the collector entries after defaults and projects were applied.
export async function expandMachines(values, id, file, { log = console.log } = {}) {
  const config = await validated(read(file).raw);
  const machines = config.machines.filter((m) => !id || m.id === id);
  if (id && !machines.length) throw new Error(`no machine "${id}" in ${file}`);
  const out = machines.map((m) => ({
    id: m.id,
    collectors: m.collectors.map((c) => ({ name: c.name ?? c.id, id: c.id, ...(c.project ? { project: c.project } : {}), options: c.options, ...(c.intervalMs ? { intervalMs: c.intervalMs } : {}) })),
    skipped: m.skipped || [],
  }));
  log(JSON.stringify({ machines: out, warnings: config.warnings }, null, 2));
  return 0;
}
