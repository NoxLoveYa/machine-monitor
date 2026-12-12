// Reading and editing the config file as raw JSON: profile paths, a size-capped read, and an atomic write with a backup.
// The only writes this program makes (besides `init`) are made here, to the user's own config file.

import { statSync, lstatSync, realpathSync, readFileSync, writeFileSync, copyFileSync, renameSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { ID } from './ids.mjs';
import { defaultConfigPath } from './config.mjs';
import { jsonProblem } from './jsonproblem.mjs';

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

// Returns { raw, text }; `text` is the file as read, and what writeConfig compares the file against, so take it before anything is changed.
export function readRaw(file) {
  let text;
  try {
    const stat = statSync(file);
    if (!stat.isFile()) throw new ConfigFileError('cannot read the file: not a file');
    if (stat.size > MAX_CONFIG_BYTES) throw new ConfigFileError(`the file is larger than ${MAX_CONFIG_BYTES / 1024 / 1024} MB`);
    text = readFileSync(file, 'utf8');
  } catch (err) {
    if (err instanceof ConfigFileError) throw err;
    throw new ConfigFileError(`cannot read the file: ${err.code === 'ENOENT' ? 'file not found (run "machine-monitor init" to create one)' : err.code || 'read error'}`);
  }
  try {
    return { raw: JSON.parse(text.replace(/^﻿/, '')), text };
  } catch (err) {
    throw new ConfigFileError(`the file is not valid JSON: ${jsonProblem(err)}`);
  }
}

const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

// Windows: an editor, an antivirus scan or a file watcher can hold the target for a moment (EPERM, EBUSY): try again a few times.
export function renameWithRetry(from, to, { platform = process.platform, rename = renameSync, sleep = sleepSync, tries = 5, delayMs = 50 } = {}) {
  for (let n = 1; ; n++) {
    try {
      return rename(from, to);
    } catch (err) {
      if (platform !== 'win32' || !['EPERM', 'EBUSY'].includes(err.code) || n >= tries) throw err;
      sleep(delayMs);
    }
  }
}

// Writes `raw` over `file` through a temp file in the same folder. The current file is copied to `<file>.bak` (one rolling backup),
// unless its text differs from `before` (readRaw's text): then nothing is replaced. On any error the temp file this run created is removed.
// A symlinked config stays a symlink: the real file is replaced, and the temp and backup files are beside the real file.
// Returns the backup path.
export function writeConfig(file, raw, before) {
  try {
    // Only a link is resolved: a plain path stays as the caller wrote it (realpath would also rewrite 8.3 names and the case on Windows).
    if (lstatSync(file).isSymbolicLink()) file = realpathSync(file);
  } catch {
    /* missing: the check below says so */
  }
  const tmp = `${file}.tmp-${process.pid}`;
  const backup = `${file}.bak`;
  let created = false;
  const unchanged = () => {
    let now;
    try {
      now = readFileSync(file, 'utf8');
    } catch {
      throw new ConfigFileError('the config changed while editing (it is gone); run again');
    }
    if (now !== before) throw new ConfigFileError('the config changed while editing; run again');
  };
  try {
    writeFileSync(tmp, `${JSON.stringify(raw, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
    created = true;
    unchanged();
    copyFileSync(file, backup);
    unchanged(); // again right before the rename: the copy takes time too
    renameWithRetry(tmp, file);
    return backup;
  } catch (err) {
    if (created) {
      try {
        unlinkSync(tmp);
      } catch {
        /* no temp file to remove */
      }
    }
    throw err instanceof ConfigFileError ? err : new ConfigFileError(`cannot write the config: ${err.code || err.message}`);
  }
}
