// Config v2 expansion: projects, presets and the defaults become the plain collector lists the poller has always got.
// Pure: no file, no process, no network. Every produced entry still goes through the collector's validate() (src/config.mjs), so a
// project only ever builds option *values*; quoting stays in the collector scripts.
//
//   expand(raw, registry, hostOs) -> { machines, projects, warnings, errors }
//
// `machines[i]` is the machine with its shorthands resolved (transport, os, ssh object) and
//   collectors: [{ name, id, options?, intervalMs?, project? }]  merged by name, disabled and unsupported ones removed
//   projects:   ids of the projects applied to it
//   skipped:    names of default or preset entries whose collector lacks the machine's OS
// `errors` lists every problem with its source ("projects[0].presets.step-log.log: ..."), `warnings` what was left out.

import { compile } from './template.mjs';
import { ID, ENTRY_NAME, WORKTREE_MAX, isObj } from './ids.mjs';
import { OSES, rootProblem, folderProblem } from './projectpaths.mjs';
import { PRESETS, applyPreset, checkPreset, isPreset, presetEntryNames, presetNames } from './presets.mjs';
import { detectOs } from './hostos.mjs';
import { checkJobPolicy } from './policy.mjs';

const DEFAULT_COLLECTORS = ['health', 'processes'];
const escapeRegExp = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// A root of `os` in a `{ windows?, macos?, linux? }` object; own keys only ("constructor" is no OS).
const rootOf = (roots, os) => (isObj(roots) && Object.hasOwn(roots, os) ? roots[os] : undefined);

// "[user@]host" -> { host, user? }, split at the last "@" (a user name may hold one); transport and os are inferred when absent.
// `strict` (version 2): a transport that contradicts the ssh fields is an error. Version 1 files keep loading as they always did.
export function resolveMachine(m, hostOs, at, strict = false) {
  const errors = [];
  if (!isObj(m)) return { machine: m, errors };
  const machine = { ...m };
  if (typeof m.ssh === 'string') {
    const cut = m.ssh.lastIndexOf('@');
    const host = m.ssh.slice(cut + 1);
    const user = cut >= 0 ? m.ssh.slice(0, cut) : undefined;
    if (!host || (cut >= 0 && !user)) errors.push(`${at}.ssh: use "[user@]host"`);
    else machine.ssh = user ? { host, user } : { host };
  }
  if (m.transport === undefined) machine.transport = m.ssh !== undefined ? 'ssh' : 'local';
  else if (strict && m.transport === 'local' && m.ssh !== undefined) errors.push(`${at}.transport: "local" contradicts the ssh field (remove one)`);
  if (m.os === undefined && machine.transport === 'local') machine.os = hostOs;
  return { machine, errors };
}

function checkRoots(roots, at, errors) {
  if (roots === undefined) return undefined;
  if (!isObj(roots)) {
    errors.push(`${at}: must be an object like { "windows": "C:\\\\work", "macos": "~/work" }`);
    return undefined;
  }
  for (const [os, value] of Object.entries(roots)) {
    if (!OSES.includes(os)) errors.push(`${at}.${os}: unknown OS (use ${OSES.join(', ')})`);
    else {
      const bad = rootProblem(value);
      if (bad) errors.push(`${at}.${os}: ${bad}`);
    }
  }
  return roots;
}

function pushPresetProblems(name, options, at, errors) {
  const found = checkPreset(name, options);
  for (const p of found) errors.push(`${at}${p.key ? `.${p.key}` : ''}: ${p.message}`);
  return found.length === 0;
}

// The derived pattern (2.2): the folder, then the optional worktree suffix, then a boundary so "app" does not match "application".
function derivedMatch(folder, worktree) {
  return `[\\\\/]${escapeRegExp(folder)}${worktree === undefined ? '' : `(?:${worktree})?`}(?=[\\\\/\\s"]|$)`;
}

function readProjects(list, errors) {
  if (list === undefined) return [];
  if (!Array.isArray(list)) {
    errors.push('projects: must be a list');
    return [];
  }
  const seen = new Set();
  const folders = new Map();
  return list.map((p, i) => {
    const at = `projects[${i}]`;
    if (!isObj(p)) {
      errors.push(`${at}: must be an object`);
      return { id: null, broken: true };
    }
    const before = errors.length;
    if (typeof p.id !== 'string' || !ID.test(p.id)) errors.push(`${at}.id: use lowercase letters, digits, "-" or "_" (max 32)`);
    else if (seen.has(p.id)) errors.push(`${at}.id: "${p.id}" is used twice`);
    else seen.add(p.id);
    const folderBad = folderProblem(p.folder);
    const folderOk = !folderBad;
    if (folderBad) errors.push(`${at}.folder: ${folderBad}`);
    else if (p.match === undefined) {
      // two projects on one folder and no own `match` would claim the same processes
      const other = folders.get(p.folder.toLowerCase());
      if (other) errors.push(`${at}.folder: "${p.folder}" is also the folder of ${other} (give one of them a "match")`);
      else folders.set(p.folder.toLowerCase(), typeof p.id === 'string' && p.id ? `project "${p.id}"` : at);
    }
    if (p.name !== undefined && (typeof p.name !== 'string' || !p.name)) errors.push(`${at}.name: a non-empty text`);
    if (p.label !== undefined && !(typeof p.label === 'string' && p.label && p.label.length <= WORKTREE_MAX)) errors.push(`${at}.label: a template of at most ${WORKTREE_MAX} characters`);
    let match = p.match;
    let worktreeOk = true;
    if (p.worktree !== undefined) {
      try {
        compile(p.worktree, `${at}.worktree`);
        if (!p.worktree) throw new TypeError(`${at}.worktree: a pattern such as "-wt-(?<wt>[\\w-]+)"`);
      } catch (err) {
        worktreeOk = false;
        errors.push(err.message);
      }
    }
    if (match !== undefined) {
      try {
        compile(match, `${at}.match`);
      } catch (err) {
        errors.push(err.message);
      }
    } else if (folderOk && worktreeOk) {
      match = derivedMatch(p.folder, p.worktree);
      try {
        compile(match, `${at}.worktree (in the pattern derived from folder)`);
      } catch (err) {
        errors.push(err.message);
      }
    }
    const roots = checkRoots(p.roots, `${at}.roots`, errors);
    const presets = {};
    if (p.presets !== undefined && !isObj(p.presets)) errors.push(`${at}.presets: must be an object like { "rust-cargo": {} }`);
    else {
      for (const [name, options] of Object.entries(p.presets || {})) {
        if (pushPresetProblems(name, options, `${at}.presets.${name}`, errors)) presets[name] = options;
      }
    }
    return {
      id: p.id,
      name: typeof p.name === 'string' && p.name ? p.name.slice(0, 40) : p.id,
      folder: p.folder,
      label: typeof p.label === 'string' && p.label ? p.label : '{wt|main}',
      match,
      roots,
      presets,
      broken: errors.length > before,
    };
  });
}

// A list of collector entries (strings or objects) -> [{ name, id, options?, intervalMs?, enabled?, project? }].
function readEntries(list, at, projectIds, errors) {
  if (!Array.isArray(list)) {
    errors.push(`${at}: must be a list`);
    return [];
  }
  const seen = new Set();
  const out = [];
  list.forEach((c, j) => {
    const entry = typeof c === 'string' ? { id: c } : c;
    if (!isObj(entry) || typeof entry.id !== 'string') return errors.push(`${at}[${j}]: use { "id": "...", "options": {...} } or just the id`);
    const name = entry.name === undefined ? entry.id : entry.name;
    if (typeof name !== 'string' || !ENTRY_NAME.test(name)) return errors.push(`${at}[${j}].name: letters, digits and _ @ . - (max 64)`);
    if (seen.has(name)) return errors.push(`${at}[${j}]: the name "${name}" is used twice in this list (give one entry a "name")`);
    seen.add(name);
    if (entry.project !== undefined && !(typeof entry.project === 'string' && projectIds.has(entry.project))) {
      return errors.push(`${at}[${j}].project: unknown project ${JSON.stringify(entry.project)} (known: ${[...projectIds].join(', ') || 'none'})`);
    }
    const e = { name, id: entry.id };
    for (const key of ['options', 'intervalMs', 'enabled', 'project']) if (entry[key] !== undefined) e[key] = entry[key];
    out.push(e);
  });
  return out;
}

const mergeOptions = (a, b) => (b === undefined ? a : isObj(a ?? {}) && isObj(b) ? { ...a, ...b } : b);

// What the machine says about each project: { <id>: false } or { root?, presets? } (checked here, applied in expandMachine).
function readMachineProjects(m, where, projectIds, errors) {
  const out = new Map();
  if (m.projects === undefined) return out;
  if (!isObj(m.projects)) {
    errors.push(`${where}.projects: must be an object like { "app": false }`);
    return out;
  }
  for (const [id, v] of Object.entries(m.projects)) {
    const at = `${where}.projects.${id}`;
    if (!projectIds.has(id)) errors.push(`${at}: unknown project (known: ${[...projectIds].join(', ') || 'none'})`);
    else if (v === false) out.set(id, false);
    else if (!isObj(v)) errors.push(`${at}: use false or { "root": "...", "presets": {...} }`);
    else {
      const ov = {};
      if (v.root !== undefined) {
        const bad = rootProblem(v.root);
        if (bad) errors.push(`${at}.root: ${bad}`);
        else ov.root = v.root;
      }
      if (v.presets !== undefined && !isObj(v.presets)) errors.push(`${at}.presets: must be an object`);
      else {
        ov.presets = {};
        for (const [name, options] of Object.entries(v.presets || {})) {
          if (!isPreset(name)) errors.push(`${at}.presets.${name}: unknown preset (known: ${presetNames().join(', ')})`);
          else if (options !== false && !isObj(options)) errors.push(`${at}.presets.${name}: use false or an object of options`);
          else ov.presets[name] = options;
        }
      }
      out.set(id, ov);
    }
  }
  return out;
}

function expandMachine(raw, i, ctx) {
  const { registry, hostOs, defaults, defaultEntries, projects, projectIds, errors, warnings } = ctx;
  const { machine: m, errors: shorthand } = resolveMachine(raw, hostOs, `machines[${i}]`, true);
  errors.push(...shorthand);
  if (!isObj(m)) return m;
  const where = `machines[${i}]${typeof m.id === 'string' ? ` (${m.id})` : ''}`;
  const os = m.os;
  if (m.root !== undefined) {
    const bad = rootProblem(m.root);
    if (bad) errors.push(`${where}.root: ${bad}`);
  }
  if (m.inherit !== undefined && typeof m.inherit !== 'boolean') errors.push(`${where}.inherit: true or false`);
  const mp = readMachineProjects(m, where, projectIds, errors);

  // Steps 1-2: the defaults, then what each project adds.
  const entries = m.inherit === false ? [] : structuredClone(defaultEntries);
  const names = new Set(entries.map((e) => e.name));
  entries.forEach((e) => { e.origin = 'base'; });
  const patterns = [];
  const dirs = [];
  const applied = [];
  // Entries a preset would have made but did not (name -> why), so an override of one is reported instead of becoming a new entry.
  const missing = new Map();
  const knownOs = OSES.includes(os); // an unknown OS is reported by the machine's own validation; no project is applied to it
  for (const p of projects) {
    if (p.broken || !knownOs) continue;
    const ov = mp.get(p.id);
    if (ov === false) {
      for (const name of Object.keys(p.presets)) for (const n of presetEntryNames(name, p)) missing.set(n, `project ${p.id} is excluded on this machine`);
      continue;
    }
    applied.push(p.id);
    const root = ov?.root ?? (typeof m.root === 'string' && !rootProblem(m.root) ? m.root : undefined) ?? rootOf(p.roots, os) ?? rootOf(defaults.roots, os);
    patterns.push({ match: p.match, label: p.label, projectId: p.id, worktree: p.label });
    let skippedForRoot = false;
    for (const name of new Set([...Object.keys(p.presets), ...Object.keys(ov?.presets || {})])) {
      const override = ov?.presets?.[name];
      if (override === false) {
        for (const n of presetEntryNames(name, p)) missing.set(n, `preset ${name} is off for project ${p.id} on this machine`);
        continue;
      }
      let options = p.presets[name];
      if (override !== undefined) {
        options = { ...(options || {}), ...override };
        if (!pushPresetProblems(name, options, `${where}.projects.${p.id}.presets.${name}`, errors)) continue;
      }
      if (PRESETS[name].needsRoot && !root) {
        skippedForRoot = true;
        for (const n of presetEntryNames(name, p)) missing.set(n, `no root for project ${p.id}`);
        continue;
      }
      const made = applyPreset(name, p, os, root, options);
      dirs.push(...(made.processes?.targetDirs || []));
      for (const e of made.entries || []) {
        if (names.has(e.name)) errors.push(`${where}: preset ${name} of project ${p.id} makes the entry "${e.name}", but that name is taken`);
        else {
          names.add(e.name);
          entries.push({ ...e, origin: 'base' });
        }
      }
    }
    if (skippedForRoot) warnings.push(`${m.id}: no root for project ${p.id}: patterns only`);
  }

  // Step 3: the machine's own entries, merged by name over the ones above.
  const byName = new Map(entries.map((e) => [e.name, e]));
  for (const e of readEntries(m.collectors === undefined ? [] : m.collectors, `${where}.collectors`, projectIds, errors)) {
    const known = byName.get(e.name);
    if (!known && missing.has(e.name)) {
      warnings.push(`${m.id}: entry "${e.name}" overrides nothing: ${missing.get(e.name)}`);
    } else if (!known) {
      if (e.project !== undefined && mp.get(e.project) === false) warnings.push(`${m.id}: entry "${e.name}" is bound to project ${e.project}, which is excluded on this machine`);
      const added = { ...e, origin: 'own' };
      entries.push(added);
      byName.set(e.name, added);
    } else if (known.id !== e.id) {
      errors.push(`${where}, entry "${e.name}": it is already the collector "${known.id}", not "${e.id}" (give the new entry another "name")`);
    } else {
      if (e.options !== undefined) known.options = mergeOptions(known.options, e.options);
      for (const key of ['intervalMs', 'enabled', 'project']) if (e[key] !== undefined) known[key] = e[key];
      if (e.project !== undefined && mp.get(e.project) === false) warnings.push(`${m.id}: entry "${e.name}" is bound to project ${e.project}, which is excluded on this machine`);
      known.origin = 'own';
    }
  }

  // Step 4: disabled entries go; default and preset entries the OS cannot run are skipped (an own entry stays an error).
  const skipped = [];
  const kept = [];
  for (const { origin, enabled, ...e } of entries) {
    if (enabled === false) continue;
    const found = registry.get(e.id);
    if (origin === 'base' && found && !found.mod.os.includes(os)) skipped.push(e.name);
    else kept.push(e);
  }

  // Step 5: processes. Projects append their patterns and target folders; an explicit own list still replaces the built-in default pattern.
  if (applied.length) {
    const processes = kept.find((e) => e.id === 'processes');
    if (!processes) warnings.push(`${m.id}: no "processes" collector: the patterns and target folders of ${applied.join(', ')} were dropped`);
    else if (processes.options === undefined || isObj(processes.options)) {
      const options = { ...(processes.options || {}) };
      const own = options.projectPatterns;
      if (own === undefined || Array.isArray(own)) {
        const builtIn = own === undefined ? structuredClone(registry.get('processes')?.mod.defaults?.projectPatterns || []) : [];
        options.projectPatterns = [...(own || []), ...patterns, ...builtIn];
      }
      if (dirs.length && (options.targetDirs === undefined || Array.isArray(options.targetDirs))) options.targetDirs = [...new Set([...(options.targetDirs || []), ...dirs])];
      processes.options = options;
    }
  }

  const { root, inherit, ...rest } = m;
  // The machine's own jobPolicy replaces the default as a whole (it is checked with the machine, by validateMachine).
  if (rest.jobPolicy === undefined && defaults.jobPolicy !== undefined) rest.jobPolicy = structuredClone(defaults.jobPolicy);
  return { ...rest, projects: applied, collectors: kept, skipped };
}

export function expand(raw, registry, hostOs = detectOs()) {
  const errors = [];
  const warnings = [];
  if (raw.defaults !== undefined && !isObj(raw.defaults)) errors.push('defaults: must be an object');
  const defaults = { ...(isObj(raw.defaults) ? raw.defaults : {}) };
  defaults.roots = checkRoots(defaults.roots, 'defaults.roots', errors);
  const policyProblems = checkJobPolicy(defaults.jobPolicy, 'defaults.jobPolicy');
  errors.push(...policyProblems);
  if (policyProblems.length) delete defaults.jobPolicy; // not inherited: each machine would repeat the same errors
  const projects = readProjects(raw.projects, errors);
  const projectIds = new Set(projects.map((p) => p.id).filter(Boolean));
  const defaultEntries = readEntries(defaults.collectors === undefined ? DEFAULT_COLLECTORS : defaults.collectors, 'defaults.collectors', projectIds, errors);
  const ctx = { registry, hostOs, defaults, defaultEntries, projects, projectIds, errors, warnings };
  const machines = (Array.isArray(raw.machines) ? raw.machines : []).map((m, i) => expandMachine(m, i, ctx));
  return {
    machines,
    projects: projects.filter((p) => p.id).map((p) => ({ id: p.id, name: p.name, machines: machines.filter((m) => isObj(m) && m.projects.includes(p.id)).map((m) => m.id) })),
    warnings,
    errors,
  };
}
