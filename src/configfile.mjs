// Reading and editing the config file as raw JSON: profile paths, a size-capped read, and an atomic write with a backup.
// The only writes this program makes (besides `init`) are made here, to the user's own config file.

import { statSync, readFileSync, writeFileSync, copyFileSync, renameSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { ID } from './ids.mjs';
import { defaultConfigPath } from './config.mjs';

export const MAX_CONFIG_BYTES = 1024 * 1024;

// A wrong command line (exit code 2); other errors carry no code and exit 1.
export class UsageError extends Error {
  exitCode = 2;
}

// A file problem. The message never holds the file's path: it also reaches /api/state (config.error).
export class ConfigFileError extends Error {}

// `--profile <name>` is the file `<name>.json` beside the default config.
export function profilePath(name, base = defaultConfigPath()) {
  if (typeof name !== 'string' || !ID.test(name)) throw new UsageError('--profile: use a name of lowercase letters, digits, "-" or "_" (max 32)');
  return path.join(path.dirname(base), `${name}.json`);
}

// The config file a command works on: --config, or --profile, or the default (the two options exclude each other).
export function resolveConfigFile(values, base = defaultConfigPath()) {
  if (values.profile !== undefined && values.config !== undefined) throw new UsageError('use --config or --profile, not both');
  if (values.profile !== undefined) return profilePath(values.profile, base);
  return values.config || base;
}

// Returns { raw, stat: { mtimeMs, size } }; stat is what writeConfig compares against, so take it before anything is changed.
export function readRaw(file) {
  let stat;
  let text;
  try {
    stat = statSync(file);
    if (!stat.isFile()) throw new ConfigFileError('cannot read the file: not a file');
    if (stat.size > MAX_CONFIG_BYTES) throw new ConfigFileError(`the file is larger than ${MAX_CONFIG_BYTES / 1024 / 1024} MB`);
    text = readFileSync(file, 'utf8');
  } catch (err) {
    if (err instanceof ConfigFileError) throw err;
    throw new ConfigFileError(`cannot read the file: ${err.code === 'ENOENT' ? 'file not found (run "machine-monitor init" to create one)' : err.code || 'read error'}`);
  }
  try {
    return { raw: JSON.parse(text.replace(/^﻿/, '')), stat: { mtimeMs: stat.mtimeMs, size: stat.size } };
  } catch (err) {
    throw new ConfigFileError(`the file is not valid JSON: ${err.message}`);
  }
}

// Writes `raw` over `file` through a temp file in the same folder. The current file is copied to `<file>.bak` (one rolling backup),
// unless it changed since `before` (readRaw's stat): then nothing is replaced. On any error the temp file is removed.
// Returns the backup path.
export function writeConfig(file, raw, before) {
  const tmp = `${file}.tmp-${process.pid}`;
  const backup = `${file}.bak`;
  try {
    writeFileSync(tmp, `${JSON.stringify(raw, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
    let now;
    try {
      now = statSync(file);
    } catch {
      throw new ConfigFileError('the config changed while editing (it is gone); run again');
    }
    if (now.mtimeMs !== before.mtimeMs || now.size !== before.size) throw new ConfigFileError('the config changed while editing; run again');
    copyFileSync(file, backup);
    renameSync(tmp, file);
    return backup;
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      /* no temp file to remove */
    }
    throw err instanceof ConfigFileError ? err : new ConfigFileError(`cannot write the config: ${err.code || err.message}`);
  }
}
