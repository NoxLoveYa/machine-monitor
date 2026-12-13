// Reading, validating and creating the config file. The config holds data only: it is never run as code.

import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ID, isObj } from './ids.mjs';
import { detectOs } from './hostos.mjs';
import { expand, resolveMachine } from './expand.mjs';
import { jsonProblem } from './jsonproblem.mjs';
import { checkJobPolicy, jobPolicyWarning } from './policy.mjs';

export const DEFAULT_PORT = 8787;
export const LIMITS = {
  local: { interval: 3000, windowsInterval: 5000, minInterval: 1000, timeout: 10000 },
  // 15 s: every poll is a new ssh login that starts a shell (PowerShell and its queries on Windows). 5 s made 733 logins in 30 min on one
  // machine. `persistent: true` keeps one login open instead (see README, Polling).
  ssh: { interval: 15000, minInterval: 5000, timeout: 8000 },
};

export function defaultConfigPath(env = process.env, platform = process.platform, home = os.homedir()) {
  if (platform === 'win32') return path.win32.join(env.APPDATA || path.win32.join(home, 'AppData', 'Roaming'), 'machine-monitor', 'config.json');
  return path.posix.join(env.XDG_CONFIG_HOME || path.posix.join(home, '.config'), 'machine-monitor', 'config.json');
}

export function expandHome(p, home = os.homedir()) {
  if (typeof p !== 'string') return p;
  if (p === '~') return home;
  return /^~[\\/]/.test(p) ? path.join(home, p.slice(2)) : p;
}

// Version 2: the machine starts from defaults.collectors (health, processes) and adds top.
export function starterConfig(platform = process.platform) {
  return {
    version: 2,
    port: DEFAULT_PORT,
    machines: [{
      id: 'this-machine',
      name: 'This machine',
      transport: 'local',
      os: detectOs(platform),
      collectors: [{ id: 'top', options: { count: 3 } }],
    }],
  };
}

// Writes the starter config unless a file is already there. Returns { path, created }.
export function initConfig(file, platform = process.platform) {
  if (existsSync(file)) return { path: file, created: false };
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(starterConfig(platform), null, 2) + '\n', { flag: 'wx' });
  return { path: file, created: true };
}

export function readConfigFile(file) {
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch (err) {
    throw new ConfigError([`cannot read ${file}: ${err.code === 'ENOENT' ? 'file not found (run "machine-monitor init" to create one)' : err.message}`]);
  }
  try {
    return JSON.parse(text.replace(/^﻿/, ''));
  } catch (err) {
    throw new ConfigError([`${file} is not valid JSON: ${jsonProblem(err)}`]); // no excerpt of the file: it ends up in logs
  }
}

export class ConfigError extends Error {
  constructor(errors) {
    super(`Invalid config:\n  - ${errors.join('\n  - ')}`);
    this.errors = errors;
  }
}

export const HOST = /^[A-Za-z0-9_][A-Za-z0-9._:-]{0,252}$/;
export const USER = /^[A-Za-z0-9_][A-Za-z0-9._ @\\-]{0,63}$/;

// v2: `m.collectors` is the expanded list of entries ({ name, id, options?, intervalMs?, project? }); v1: the list as written.
function validateMachine(m, i, registry, errors, seen, v2 = false) {
  const at = `machines[${i}]`;
  if (!isObj(m)) {
    errors.push(`${at}: must be an object`);
    return null;
  }
  if (typeof m.id !== 'string' || !ID.test(m.id)) errors.push(`${at}.id: use lowercase letters, digits, "-" or "_" (max 32)`);
  else if (seen.has(m.id)) errors.push(`${at}.id: "${m.id}" is used twice`);
  else seen.add(m.id);
  if (!['local', 'ssh'].includes(m.transport)) errors.push(`${at}.transport: must be "local" or "ssh"`);
  if (!['windows', 'macos', 'linux'].includes(m.os)) errors.push(`${at}.os: must be "windows", "macos" or "linux"`);
  const out = {
    id: m.id,
    name: typeof m.name === 'string' && m.name ? m.name.slice(0, 40) : m.id,
    transport: m.transport,
    os: m.os,
    paused: m.paused === true,
  };
  const lim = LIMITS[m.transport] || LIMITS.local;
  // A local Windows poll starts PowerShell and takes about half a second of CPU: poll that machine less often by default.
  const defaultInterval = m.transport === 'local' && m.os === 'windows' ? LIMITS.local.windowsInterval : lim.interval;
  out.intervalMs = m.intervalMs === undefined ? defaultInterval : m.intervalMs;
  out.timeoutMs = m.timeoutMs === undefined ? lim.timeout : m.timeoutMs;
  if (!Number.isFinite(out.intervalMs) || out.intervalMs < lim.minInterval) errors.push(`${at}.intervalMs: at least ${lim.minInterval} for ${m.transport} machines`);
  if (!Number.isFinite(out.timeoutMs) || out.timeoutMs < 1000 || out.timeoutMs > 60000) errors.push(`${at}.timeoutMs: between 1000 and 60000`);
  if (m.persistent !== undefined) {
    if (typeof m.persistent !== 'boolean') errors.push(`${at}.persistent: true or false`);
    else if (m.persistent && m.transport !== 'ssh') errors.push(`${at}.persistent: only for ssh machines (a local poll costs no login)`);
    else if (m.persistent) out.persistent = true;
  }
  const policyErrors = checkJobPolicy(m.jobPolicy, `${at}.jobPolicy`);
  errors.push(...policyErrors);
  if (m.jobPolicy !== undefined && !policyErrors.length) out.jobPolicy = m.jobPolicy;
  if (m.transport === 'ssh') {
    const s = m.ssh;
    if (typeof s === 'string') { /* a malformed "[user@]host": resolveMachine already said so */ }
    else if (!isObj(s)) errors.push(`${at}.ssh: required for ssh machines ({ host, user, identityFile, port })`);
    else {
      if (typeof s.host !== 'string' || !HOST.test(s.host)) errors.push(`${at}.ssh.host: a host name or address (letters, digits, . : _ -)`);
      if (s.user !== undefined && (typeof s.user !== 'string' || !USER.test(s.user))) errors.push(`${at}.ssh.user: letters, digits, . _ - @ space and \\ only`);
      if (s.identityFile !== undefined && (typeof s.identityFile !== 'string' || !s.identityFile || /[\0\r\n]/.test(s.identityFile))) errors.push(`${at}.ssh.identityFile: a file path`);
      if (s.port !== undefined && !(Number.isInteger(s.port) && s.port > 0 && s.port < 65536)) errors.push(`${at}.ssh.port: 1-65535`);
      out.ssh = { host: s.host, user: s.user, identityFile: expandHome(s.identityFile), port: s.port };
    }
  }
  if (v2) {
    out.projects = m.projects;
    out.skipped = m.skipped;
  }
  // v1 only: in v2 expand() always hands over the finished list.
  const list = m.collectors === undefined && !v2 ? [{ id: 'health' }, { id: 'processes' }] : m.collectors;
  out.collectors = [];
  if (!Array.isArray(list)) errors.push(`${at}.collectors: must be a list`);
  else {
    list.forEach((c, j) => {
      const entry = typeof c === 'string' ? { id: c } : c;
      const cat = v2 ? `${at} (${m.id}), entry "${entry.name}"` : `${at}.collectors[${j}]`;
      if (!isObj(entry) || typeof entry.id !== 'string') return errors.push(`${cat}: use { "id": "...", "options": {...} } or just the id`);
      const found = registry.get(entry.id);
      if (!found) return errors.push(`${cat}: unknown collector "${entry.id}" (known: ${[...registry.keys()].join(', ')})`);
      if (!found.mod.os.includes(m.os)) return errors.push(`${cat}: collector "${entry.id}" does not support ${m.os}`);
      const options = entry.options === undefined ? {} : entry.options;
      if (!isObj(options)) return errors.push(`${cat}.options: must be an object`);
      const problems = found.mod.validate ? found.mod.validate(options, m.os) : [];
      for (const p of problems) errors.push(`${cat}${v2 ? ', ' : '.'}options: ${p}`);
      if (entry.intervalMs !== undefined && !(Number.isInteger(entry.intervalMs) && entry.intervalMs >= lim.minInterval)) {
        return errors.push(`${cat}${v2 ? ', ' : '.'}intervalMs: a whole number of at least ${lim.minInterval} (ms) for ${m.transport} machines`);
      }
      const every = entry.intervalMs ?? found.mod.intervalMs ?? 0;
      if (!v2 && entry.enabled === false) return; // v1 only: expand() already dropped the disabled entries of v2
      out.collectors.push(v2
        ? { name: entry.name, id: entry.id, ...(entry.project ? { project: entry.project } : {}), options, intervalMs: Math.max(0, every) }
        : { id: entry.id, options, intervalMs: Math.max(0, every) });
    });
  }
  return out;
}

// The optional top-level "steering" object: the words and the limit of the steering figures that belong to one setup (README, "Config").
// Returns the keys that are set, or undefined (and pushes the problems). The page fills in the defaults.
const STEERING_KEYS = ['desktopWaitMinutes', 'dispatcherRole', 'waitEstimateLabel'];
function validateSteering(raw, errors) {
  if (!isObj(raw)) return void errors.push('steering: must be an object');
  const out = {};
  for (const key of Object.keys(raw)) if (!STEERING_KEYS.includes(key)) errors.push(`steering.${key}: unknown key (known: ${STEERING_KEYS.join(', ')})`);
  const v = raw.desktopWaitMinutes;
  if (v !== undefined) {
    if (typeof v === 'number' && Number.isFinite(v) && v >= 1 && v <= 1440) out.desktopWaitMinutes = v;
    else errors.push('steering.desktopWaitMinutes: a number of minutes from 1 to 1440');
  }
  for (const key of ['dispatcherRole', 'waitEstimateLabel']) {
    const t = raw[key];
    if (t === undefined) continue;
    if (typeof t === 'string' && t.trim() && t.length <= 30 && !/[\u0000-\u001f]/.test(t)) out[key] = t.trim();
    else errors.push(`steering.${key}: a short text (1 to 30 characters)`);
  }
  return out;
}

// Returns the normalised config { version, port, collectorPaths, machines, projects, warnings, steering? }, or throws ConfigError listing every
// problem. Without "version" the file is version 1 and loads exactly as before; "version": 2 turns on projects, defaults and presets
// (src/expand.mjs). `hostOs` is the OS of a local machine that does not say.
export function validateConfig(raw, registry, { hostOs = detectOs() } = {}) {
  const errors = [];
  if (!isObj(raw)) throw new ConfigError(['the config must be a JSON object']);
  if (raw.version !== undefined && raw.version !== 1 && raw.version !== 2) errors.push('version must be the number 1 or 2 (not text such as "2"); leave it out for a version 1 file');
  const v2 = raw.version === 2;
  const config = { version: v2 ? 2 : 1, port: raw.port ?? DEFAULT_PORT, collectorPaths: [], machines: [], projects: [], warnings: [] };
  if (!(Number.isInteger(config.port) && config.port >= 0 && config.port < 65536)) errors.push('port: 0-65535');
  let sshPath;
  if (raw.sshPath !== undefined) {
    if (typeof raw.sshPath !== 'string' || !raw.sshPath || /[\0\r\n]/.test(raw.sshPath)) errors.push('sshPath: the path of the ssh program');
    else sshPath = expandHome(raw.sshPath);
  }
  if (raw.steering !== undefined) {
    const steering = validateSteering(raw.steering, errors);
    if (steering) config.steering = steering;
  }
  if (raw.collectorPaths !== undefined) {
    if (!Array.isArray(raw.collectorPaths) || !raw.collectorPaths.every((p) => typeof p === 'string' && p)) errors.push('collectorPaths: a list of folder paths');
    else config.collectorPaths = raw.collectorPaths.map((p) => expandHome(p));
  }
  const add = (v) => {
    if (v) config.machines.push(sshPath && v.transport === 'ssh' ? { ...v, sshPath } : v);
  };
  const seen = new Set();
  if (v2) {
    if (raw.machines !== undefined && !Array.isArray(raw.machines)) errors.push('machines: must be a list');
    else {
      let x;
      try {
        x = expand(raw, registry, hostOs);
      } catch (err) {
        errors.push(`the config cannot be expanded: ${err.message}`);
      }
      if (x) {
        errors.push(...x.errors);
        config.warnings.push(...x.warnings);
        config.projects = x.projects;
        x.machines.forEach((m, i) => add(validateMachine(m, i, registry, errors, seen, true)));
      }
    }
  } else {
    for (const key of ['projects', 'defaults']) if (raw[key] !== undefined) config.warnings.push(`"${key}" is ignored: it needs "version": 2`);
    if (!Array.isArray(raw.machines) || !raw.machines.length) errors.push('machines: a non-empty list');
    else {
      raw.machines.forEach((m, i) => {
        const { machine, errors: shorthand } = resolveMachine(m, hostOs, `machines[${i}]`);
        errors.push(...shorthand);
        add(validateMachine(machine, i, registry, errors, seen));
      });
    }
  }
  if (errors.length) throw new ConfigError(errors);
  for (const m of config.machines) {
    const warning = jobPolicyWarning(m.jobPolicy);
    if (warning) config.warnings.push(`${m.id}: ${warning}`);
  }
  return config;
}

// The config's collectorPaths are needed before the collectors can be loaded, so read them first.
export function collectorPathsOf(raw) {
  return isObj(raw) && Array.isArray(raw.collectorPaths) ? raw.collectorPaths.filter((p) => typeof p === 'string' && p).map((p) => expandHome(p)) : [];
}
