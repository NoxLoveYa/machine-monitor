// Loading collector modules: the built-in ones plus those in the folders named by `collectorPaths`.

import { readdirSync, statSync } from 'node:fs';
import { pathToFileURL, fileURLToPath } from 'node:url';
import path from 'node:path';

export const BUILTIN_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'collectors');
const OSES = ['windows', 'macos', 'linux'];

// Returns the problems of a collector module, or [] when it is usable.
export function checkModule(mod) {
  const errors = [];
  if (typeof mod.id !== 'string' || !/^[a-z][a-z0-9-]*$/.test(mod.id)) errors.push('export `id` must be a lowercase name such as "my-collector"');
  if (typeof mod.title !== 'string' || !mod.title) errors.push('export `title` must be a string');
  if (!Array.isArray(mod.os) || !mod.os.length || !mod.os.every((o) => OSES.includes(o))) errors.push(`export \`os\` must be a list of: ${OSES.join(', ')}`);
  if (typeof mod.parse !== 'function') errors.push('export `parse` must be a function');
  if (mod.script !== undefined && typeof mod.script !== 'function') errors.push('export `script` must be a function');
  if (mod.validate !== undefined && typeof mod.validate !== 'function') errors.push('export `validate` must be a function');
  if (mod.uses !== undefined && !(Array.isArray(mod.uses) && mod.uses.every((u) => u === 'procs'))) errors.push('export `uses` may only list "procs"');
  if (mod.intervalMs !== undefined && !(Number.isFinite(mod.intervalMs) && mod.intervalMs >= 0)) errors.push('export `intervalMs` must be a number');
  return errors;
}

async function loadDir(dir, registry, problems, source) {
  let entries;
  try {
    if (!statSync(dir).isDirectory()) throw new Error('not a folder');
    entries = readdirSync(dir).filter((f) => f.endsWith('.mjs')).sort();
  } catch (err) {
    problems.push(`${source}: cannot read ${dir} (${err.message})`);
    return;
  }
  for (const file of entries) {
    const full = path.join(dir, file);
    try {
      const mod = await import(pathToFileURL(full).href);
      const errors = checkModule(mod);
      if (errors.length) {
        problems.push(`${full}: ${errors.join('; ')}`);
      } else if (registry.has(mod.id)) {
        problems.push(`${full}: collector id "${mod.id}" is already taken by ${registry.get(mod.id).file}`);
      } else {
        registry.set(mod.id, { mod, file: full, source });
      }
    } catch (err) {
      problems.push(`${full}: ${err.message}`);
    }
  }
}

// Returns { registry: Map(id -> { mod, file, source }), problems: [string] }.
export async function loadCollectors(extraDirs = []) {
  const registry = new Map();
  const problems = [];
  await loadDir(BUILTIN_DIR, registry, problems, 'built-in');
  for (const dir of extraDirs) await loadDir(dir, registry, problems, 'collectorPaths');
  return { registry, problems };
}
