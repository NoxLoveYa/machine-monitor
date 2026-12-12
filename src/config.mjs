// Reading, validating and creating the config file. The config holds data only: it is never run as code.

import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_PORT = 8787;
export const LIMITS = {
  local: { interval: 3000, windowsInterval: 5000, minInterval: 1000, timeout: 10000 },
  ssh: { interval: 5000, minInterval: 5000, timeout: 8000 },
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

export function detectOs(platform = process.platform) {
  return platform === 'win32' ? 'windows' : platform === 'darwin' ? 'macos' : 'linux';
}

export function starterConfig(platform = process.platform) {
  return {
    port: DEFAULT_PORT,
    machines: [{
      id: 'this-machine',
      name: 'This machine',
      transport: 'local',
      os: detectOs(platform),
      collectors: [{ id: 'health' }, { id: 'processes' }, { id: 'top', options: { count: 3 } }],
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
    throw new ConfigError([`${file} is not valid JSON: ${err.message}`]);
  }
}

export class ConfigError extends Error {
  constructor(errors) {
    super(`Invalid config:\n  - ${errors.join('\n  - ')}`);
    this.errors = errors;
  }
}

const ID = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const HOST = /^[A-Za-z0-9_][A-Za-z0-9._:-]{0,252}$/;
const USER = /^[A-Za-z0-9_][A-Za-z0-9._ @\\-]{0,63}$/;
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

function validateMachine(m, i, registry, errors, seen) {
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
  if (m.transport === 'ssh') {
    const s = m.ssh;
    if (!isObj(s)) errors.push(`${at}.ssh: required for ssh machines ({ host, user, identityFile, port })`);
    else {
      if (typeof s.host !== 'string' || !HOST.test(s.host)) errors.push(`${at}.ssh.host: a host name or address (letters, digits, . : _ -)`);
      if (s.user !== undefined && (typeof s.user !== 'string' || !USER.test(s.user))) errors.push(`${at}.ssh.user: letters, digits, . _ - @ space and \\ only`);
      if (s.identityFile !== undefined && (typeof s.identityFile !== 'string' || !s.identityFile || /[\0\r\n]/.test(s.identityFile))) errors.push(`${at}.ssh.identityFile: a file path`);
      if (s.port !== undefined && !(Number.isInteger(s.port) && s.port > 0 && s.port < 65536)) errors.push(`${at}.ssh.port: 1-65535`);
      out.ssh = { host: s.host, user: s.user, identityFile: expandHome(s.identityFile), port: s.port };
    }
  }
  const list = m.collectors === undefined ? [{ id: 'health' }, { id: 'processes' }] : m.collectors;
  out.collectors = [];
  if (!Array.isArray(list)) errors.push(`${at}.collectors: must be a list`);
  else {
    list.forEach((c, j) => {
      const entry = typeof c === 'string' ? { id: c } : c;
      const cat = `${at}.collectors[${j}]`;
      if (!isObj(entry) || typeof entry.id !== 'string') return errors.push(`${cat}: use { "id": "...", "options": {...} } or just the id`);
      const found = registry.get(entry.id);
      if (!found) return errors.push(`${cat}: unknown collector "${entry.id}" (known: ${[...registry.keys()].join(', ')})`);
      if (!found.mod.os.includes(m.os)) return errors.push(`${cat}: collector "${entry.id}" does not support ${m.os}`);
      const options = entry.options === undefined ? {} : entry.options;
      if (!isObj(options)) return errors.push(`${cat}.options: must be an object`);
      const problems = found.mod.validate ? found.mod.validate(options, m.os) : [];
      for (const p of problems) errors.push(`${cat}.options: ${p}`);
      if (entry.intervalMs !== undefined && !(Number.isInteger(entry.intervalMs) && entry.intervalMs >= lim.minInterval)) {
        return errors.push(`${cat}.intervalMs: a whole number of at least ${lim.minInterval} (ms) for ${m.transport} machines`);
      }
      const every = entry.intervalMs ?? found.mod.intervalMs ?? 0;
      if (entry.enabled === false) return;
      out.collectors.push({ id: entry.id, options, intervalMs: Math.max(0, every) });
    });
  }
  return out;
}

// Returns the normalised config, or throws ConfigError listing every problem.
export function validateConfig(raw, registry) {
  const errors = [];
  if (!isObj(raw)) throw new ConfigError(['the config must be a JSON object']);
  const config = { port: raw.port ?? DEFAULT_PORT, collectorPaths: [], machines: [] };
  if (!(Number.isInteger(config.port) && config.port >= 0 && config.port < 65536)) errors.push('port: 0-65535');
  let sshPath;
  if (raw.sshPath !== undefined) {
    if (typeof raw.sshPath !== 'string' || !raw.sshPath || /[\0\r\n]/.test(raw.sshPath)) errors.push('sshPath: the path of the ssh program');
    else sshPath = expandHome(raw.sshPath);
  }
  if (raw.collectorPaths !== undefined) {
    if (!Array.isArray(raw.collectorPaths) || !raw.collectorPaths.every((p) => typeof p === 'string' && p)) errors.push('collectorPaths: a list of folder paths');
    else config.collectorPaths = raw.collectorPaths.map((p) => expandHome(p));
  }
  if (!Array.isArray(raw.machines) || !raw.machines.length) errors.push('machines: a non-empty list');
  else {
    const seen = new Set();
    raw.machines.forEach((m, i) => {
      const v = validateMachine(m, i, registry, errors, seen);
      if (v) config.machines.push(sshPath && v.transport === 'ssh' ? { ...v, sshPath } : v);
    });
  }
  if (errors.length) throw new ConfigError(errors);
  return config;
}

// The config's collectorPaths are needed before the collectors can be loaded, so read them first.
export function collectorPathsOf(raw) {
  return isObj(raw) && Array.isArray(raw.collectorPaths) ? raw.collectorPaths.filter((p) => typeof p === 'string' && p).map((p) => expandHome(p)) : [];
}
