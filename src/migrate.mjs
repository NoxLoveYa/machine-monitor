// `migrate`: turns a version 1 config into version 2 (docs/design-config-v2.md section 3). Pure: no file, no process.
//
//   migrate(raw, registry, { hostOs }) -> { already: true }  |  { v2, report }
//
// Lossless first: the machines keep their collector lists (`inherit: false`). Then each project the patterns, target folders and
// progress logs of the file name is moved into `projects[]`, and the result is verified per machine: everything the version 1 machine
// ran must still be in what the version 2 file expands to, in the same order (additions are allowed). A project that fails that goes
// back onto the machines as it was. Paths of other machines are never guessed: a root exists only where a glob of that machine gave it.

import { isDeepStrictEqual } from 'node:util';
import { ID, isObj } from './ids.mjs';
import { folderProblem, relativeProblem, rootProblem, sepOf } from './projectpaths.mjs';
import { ConfigError, validateConfig } from './config.mjs';
import { expand, resolveMachine } from './expand.mjs';
import { detectOs } from './hostos.mjs';

// `Folder(?:<worktree pattern>)?` is what a hand-written project pattern looks like; anything else becomes the project's `match`.
const FOLDER_PATTERN = /^([A-Za-z0-9._-]+)\(\?:(.+)\)\?$/;
const STEP_KEYS = ['jobMatch', 'step', 'stepDone', 'total', 'activeMinutes'];
const DEFAULT_LABEL = '{wt|main}';
const NO_LABEL = '{project}'; // what the collectors use for a pattern without a label
const ACTIVATED = { top: ['projects', 'defaults'], machine: ['root', 'projects', 'inherit'] };

const entryOf = (c) => (typeof c === 'string' ? { id: c } : c);
const sameFolder = (os, a, b) => (os === 'windows' ? a.toLowerCase() === b.toLowerCase() : a === b);
const normPath = (os, p) => (typeof p !== 'string' ? p : os === 'windows' ? p.replace(/\//g, '\\').replace(/(?!^)\\+/g, '\\') : p.replace(/(?!^)\/+/g, '/'));
// Windows paths differ in case only when nobody cares: compare them lowercased there.
const cmpPath = (os, p) => (os === 'windows' && typeof p === 'string' ? normPath(os, p).toLowerCase() : normPath(os, p));
const rootKey = (os, r) => cmpPath(os, r).replace(/[\\/]+$/, '');
const onlyKeys = (o, keys) => isObj(o) && Object.keys(o).every((k) => keys.includes(k));

// `<root><sep><folder>*[<sep><rest>]` with exactly one `*` -> { root, folder, rest (written with "/") } or null.
function parseGlob(value, os) {
  if (typeof value !== 'string' || /[?[\]]/.test(value) || value.split('*').length !== 2) return null;
  const sep = os === 'windows' ? '[\\\\/]' : '/';
  const m = new RegExp(`^(.*?)${sep}+([A-Za-z0-9][A-Za-z0-9._-]{0,63})\\*${sep}+(.+)$`).exec(value);
  if (!m) return null;
  let root = m[1];
  if (!root || /^[A-Za-z]:$/.test(root)) root += sepOf(os); // "C:" + "\" ; "" + "/"
  const rest = m[3].split(os === 'windows' ? /[\\/]+/ : /\/+/).join('/');
  if (rootProblem(root) || relativeProblem(rest)) return null;
  return { root, folder: m[2], rest };
}

// Step 2: version 2, machines that listed collectors stop inheriting the defaults; a repeated collector id gets a name.
function lossless(raw) {
  const out = { version: 2 };
  for (const [key, value] of Object.entries(raw)) {
    if (key === 'version') continue;
    out[key] = key === 'machines' ? value.map(losslessMachine) : structuredClone(value);
  }
  return out;
}

function losslessMachine(m) {
  const out = {};
  for (const [key, value] of Object.entries(m)) {
    if (key !== 'collectors') out[key] = structuredClone(value);
    else {
      out.inherit = false;
      const seen = new Map();
      out.collectors = structuredClone(value).map((c) => {
        const e = entryOf(c);
        const name = isObj(e) && typeof e.name === 'string' ? e.name : e?.id;
        if (typeof name !== 'string') return c;
        const n = (seen.get(name) || 0) + 1;
        seen.set(name, n);
        return n > 1 && typeof c === 'string' ? { id: c, name: `${c}-${n}` } : n > 1 && e.name === undefined ? { ...c, name: `${c.id}-${n}` } : c;
      });
    }
  }
  return out;
}

// Every distinct project pattern in the file, in order of appearance: { match, label, clean, logs: [{ os, path }] }.
function findPatterns(machines, oses) {
  const found = new Map();
  const note = (match, label, clean, log) => {
    if (!found.has(match)) found.set(match, { match, label: label ?? NO_LABEL, clean: true, logs: [] });
    const f = found.get(match);
    if (!clean) f.clean = false;
    if (log) f.logs.push(log);
  };
  machines.forEach((m, i) => {
    for (const c of Array.isArray(m.collectors) ? m.collectors : []) {
      const e = entryOf(c);
      if (!isObj(e) || !isObj(e.options) || e.enabled === false) continue; // a disabled entry runs nothing: it names no project
      if (e.id === 'processes' && Array.isArray(e.options.projectPatterns)) {
        for (const p of e.options.projectPatterns) if (isObj(p) && typeof p.match === 'string') note(p.match, p.label, onlyKeys(p, ['match', 'label']));
      } else if (e.id === 'progress-log' && isObj(e.options.project) && typeof e.options.project.match === 'string') {
        note(e.options.project.match, e.options.project.label, onlyKeys(e.options.project, ['match', 'label']), { os: oses[i], path: e.options.path });
      }
    }
  });
  return [...found.values()];
}

// The projects to try: [{ id, name, folder, match?, worktree?, label?, origin (the version 1 match), rawLabel }] and what was left alone.
function planProjects(patterns, oses) {
  const projects = [];
  const left = [];
  const ids = new Set();
  const folders = new Set();
  const named = new Set(patterns.map((p) => FOLDER_PATTERN.exec(p.match)?.[1]?.toLowerCase()).filter(Boolean)); // ids a folder may still take
  patterns.forEach((p, i) => {
    if (!p.clean) return left.push({ match: p.match, reason: 'the pattern carries more than match and label' });
    const parsed = FOLDER_PATTERN.exec(p.match);
    let folder = parsed && !folderProblem(parsed[1]) ? parsed[1] : undefined;
    const byFolder = folder !== undefined;
    if (!byFolder) {
      for (const log of p.logs) {
        const g = parseGlob(log.path, log.os);
        if (g) {
          folder = g.folder;
          break;
        }
      }
    }
    if (folder === undefined) return left.push({ match: p.match, reason: 'not of the form Folder(?:suffix)? and no progress-log path names its folder' });
    if (byFolder && folders.has(folder.toLowerCase())) return left.push({ match: p.match, reason: `the folder ${folder} belongs to another project already` });
    if (byFolder) folders.add(folder.toLowerCase());
    const lower = folder.toLowerCase();
    let id = byFolder && ID.test(lower) && !ids.has(lower) ? lower : undefined;
    for (let n = i + 1; id === undefined; n++) if (!ids.has(`project-${n}`) && !named.has(`project-${n}`)) id = `project-${n}`;
    ids.add(id);
    const project = { id, ...(folder !== id ? { name: folder } : {}), folder, ...(byFolder ? { worktree: parsed[2] } : { match: p.match }), ...(p.label !== DEFAULT_LABEL ? { label: p.label } : {}) };
    projects.push(Object.defineProperties(project, { origin: { value: p.match }, rawLabel: { value: p.label } }));
  });
  return { projects, left };
}

// Moves what belongs to project `p` out of machine `m` (a copy, changed in place). Returns what moved, for the report and the presets.
function takeFromMachine(m, os, p) {
  const got = { patterns: false, dirs: undefined, log: undefined, root: undefined, dropped: new Set() };
  if (!Array.isArray(m.collectors)) return got;
  const ownPattern = (el) => isObj(el) && el.match === p.origin && onlyKeys(el, ['match', 'label']) && (el.label ?? NO_LABEL) === p.rawLabel;
  for (const c of m.collectors) {
    if (!isObj(c) || c.id !== 'processes' || !isObj(c.options) || c.enabled === false) continue;
    const o = c.options;
    if (Array.isArray(o.projectPatterns)) {
      const keep = o.projectPatterns.filter((el) => !ownPattern(el));
      if (keep.length !== o.projectPatterns.length) got.patterns = true;
      o.projectPatterns = keep; // an emptied list stays: an explicit list still replaces the built-in default pattern
    }
    if (got.dirs === undefined && Array.isArray(o.targetDirs)) {
      const at = o.targetDirs.findIndex((g) => {
        const parsed = parseGlob(g, os);
        return parsed && sameFolder(os, parsed.folder, p.folder);
      });
      if (at >= 0) {
        const parsed = parseGlob(o.targetDirs[at], os);
        got.root = parsed.root;
        got.dirs = { targetDir: parsed.rest };
        o.targetDirs.splice(at, 1);
        if (!o.targetDirs.length) delete o.targetDirs;
      }
    }
  }
  m.collectors.forEach((c, index) => {
    if (got.log || !isObj(c) || c.id !== 'progress-log' || !isObj(c.options) || !onlyKeys(c, ['id', 'options'])) return; // (an `enabled` key fails onlyKeys)
    const o = c.options;
    if (!onlyKeys(o, ['path', 'project', ...STEP_KEYS]) || !isObj(o.project) || !ownPattern(o.project)) return;
    const g = parseGlob(o.path, os);
    if (!g || !sameFolder(os, g.folder, p.folder) || (got.root !== undefined && rootKey(os, got.root) !== rootKey(os, g.root))) return;
    got.root = g.root;
    got.log = { log: g.rest, ...Object.fromEntries(STEP_KEYS.filter((k) => o[k] !== undefined).map((k) => [k, o[k]])) };
    got.dropped.add(index);
  });
  return got;
}

// Tidies a processes entry whose options became empty.
function tidy(m) {
  m.collectors = m.collectors.map((c) => {
    if (!isObj(c) || !isObj(c.options) || Object.keys(c.options).length) return c;
    const { options, ...rest } = c;
    return Object.keys(rest).length === 1 ? rest.id : rest;
  });
}

// Version 2 file with `defs` moved out of the machines: { v2, took: [machine][project id] -> got, moved: [{ machine, index, entry, name, projectId }] }.
function build(base, defs, oses) {
  const v2 = structuredClone(base);
  const projects = defs.map((p) => ({ ...p }));
  const preset = new Map(defs.map((p) => [p.id, {}]));
  const took = v2.machines.map(() => ({}));
  const moved = [];
  v2.machines.forEach((m, i) => {
    const before = Array.isArray(m.collectors) ? m.collectors.map(entryOf) : [];
    const originals = structuredClone(before);
    for (const p of defs) {
      const got = takeFromMachine(m, oses[i], p);
      took[i][p.id] = got;
      const mine = {};
      for (const [name, options] of [['rust-cargo', got.dirs], ['step-log', got.log]]) {
        if (!options) continue;
        const project = preset.get(p.id);
        if (!project[name]) project[name] = options;
        else if (!isDeepStrictEqual(project[name], options)) (mine.presets ||= {})[name] = options;
      }
      if (got.root !== undefined || mine.presets) {
        m.projects ||= {};
        m.projects[p.id] = { ...(got.root !== undefined ? { root: got.root } : {}), ...mine };
      }
      for (const index of got.dropped) moved.push({ machine: i, entry: originals[index], name: `progress-log@${p.id}`, projectId: p.id, index });
    }
    if (Array.isArray(m.collectors)) {
      const drop = new Set(moved.filter((x) => x.machine === i).map((x) => x.index));
      m.collectors = m.collectors.filter((_, index) => !drop.has(index));
      tidy(m);
    }
  });
  projects.forEach((p) => {
    const presets = preset.get(p.id);
    if (Object.keys(presets).length) p.presets = presets;
  });
  const out = {};
  for (const [key, value] of Object.entries(v2)) {
    if (key === 'machines' && projects.length) out.projects = projects;
    out[key] = value;
  }
  return { v2: out, took, moved };
}

// What a machine ran in version 1: the entries in order, without the disabled ones.
const v1Entries = (m) => (Array.isArray(m.collectors) ? m.collectors : ['health', 'processes']).map((c, index) => ({ ...entryOf(c), index })).filter((e) => e.enabled !== false);

// Patterns compared without the `projectId`/`worktree` a project adds; a migrated project's pattern counts as the version 1 match it came from.
function patternList(list, origins) {
  return list.map((el) => {
    if (!isObj(el)) return el;
    const { projectId, worktree, ...rest } = el;
    return origins && origins.has(projectId) ? { ...rest, match: origins.get(projectId) } : rest;
  });
}

const isSubsequence = (wanted, have) => {
  let at = 0;
  for (const w of wanted) {
    const k = have.findIndex((h, j) => j >= at && isDeepStrictEqual(h, w));
    if (k < 0) return false;
    at = k + 1;
  }
  return true;
};

// Does the version 2 entry `b` hold everything the version 1 entry `a` had?
function covers(a, b, os, origins) {
  if (a.intervalMs !== b.intervalMs) return false;
  const ao = a.options ?? {};
  const bo = b.options ?? {};
  for (const [key, value] of Object.entries(ao)) {
    if (key === 'projectPatterns' && Array.isArray(value) && Array.isArray(bo[key])) {
      if (!isSubsequence(patternList(value), patternList(bo[key], origins))) return false;
    } else if (key === 'targetDirs' && Array.isArray(value) && Array.isArray(bo[key])) {
      if (!isSubsequence(value.map((g) => cmpPath(os, g)), bo[key].map((g) => cmpPath(os, g)))) return false;
    } else if (!isDeepStrictEqual(value, bo[key])) return false;
  }
  // What a project adds to `processes` is allowed; any other new option is not.
  return Object.keys(bo).every((key) => key in ao || (a.id === 'processes' && (key === 'projectPatterns' || key === 'targetDirs')));
}

// A preset entry against the version 1 entry it replaced.
function sameMovedEntry(moved, b, os, origins) {
  if (!b || b.id !== 'progress-log' || b.project !== moved.projectId) return false;
  const norm = (o, fromV2) => {
    const { path, project, ...rest } = o;
    return { ...rest, path: cmpPath(os, path), project: { match: fromV2 ? origins.get(project?.projectId) ?? project?.match : project?.match, label: project?.label } };
  };
  return isDeepStrictEqual(norm(moved.entry.options ?? {}, false), norm(b.options ?? {}, true));
}

// The project patterns a processes entry ends up with (an own list replaces the collector's built-in one), as the collector sees them.
const effectivePatterns = (registry, options) => options?.projectPatterns ?? registry.get('processes')?.mod.defaults?.projectPatterns ?? [];

// Project patterns that the expanded entry `b` tries before a pattern that version 1 `a` already had: jobs they match change label.
// The real regexes are compared (version 1's own list, or the built-in one when it gave none); nothing is substituted.
function labelChanges(a, b, registry) {
  const before = effectivePatterns(registry, a.options);
  const after = effectivePatterns(registry, b.options);
  const out = new Map();
  after.forEach((el, j) => {
    if (!isObj(el) || el.projectId === undefined) return;
    if (after.slice(j + 1).some((later) => isObj(later) && later.projectId === undefined && before.some((v) => isDeepStrictEqual(v, later)))) out.set(el.projectId, el.label ?? NO_LABEL);
  });
  return out;
}

// { problems: [string] (empty when nothing is lost), labels: [machine] -> Map(project id -> label of the pattern that now comes first) }.
function verify(raw, v2, registry, hostOs, oses, defs, moved) {
  const labels = raw.machines.map(() => new Map());
  let x;
  try {
    validateConfig(v2, registry, { hostOs });
    x = expand(v2, registry, hostOs);
  } catch (err) {
    return { problems: err instanceof ConfigError ? err.errors : [err.message], labels };
  }
  const origins = new Map(defs.map((p) => [p.id, p.origin]));
  const problems = [];
  raw.machines.forEach((m, i) => {
    const out = x.machines[i].collectors;
    const gone = new Set(moved.filter((mv) => mv.machine === i).map((mv) => mv.index));
    let at = 0;
    for (const a of v1Entries(m).filter((e) => !gone.has(e.index))) {
      const k = out.findIndex((b, j) => j >= at && b.id === a.id && covers(a, b, oses[i], origins));
      if (k < 0) problems.push(`${m.id}: the ${a.id} entry no longer holds what it did`);
      else {
        at = k + 1;
        if (a.id === 'processes') for (const [id, label] of labelChanges(a, out[k], registry)) labels[i].set(id, label);
      }
    }
    for (const mv of moved.filter((x2) => x2.machine === i)) {
      if (!sameMovedEntry(mv, out.find((b) => b.name === mv.name), oses[i], origins)) problems.push(`${m.id}: ${mv.name} differs from the progress-log entry it replaces`);
    }
  });
  return { problems, labels };
}

function guard(raw) {
  for (const key of ACTIVATED.top) if (raw[key] !== undefined) throw new Error(`the file has "${key}", which version 1 ignores and version 2 would switch on: remove it first`);
  raw.machines.forEach((m) => {
    for (const key of ACTIVATED.machine) if (isObj(m) && m[key] !== undefined) throw new Error(`machine ${m.id}: "${key}" is ignored by version 1 and would be switched on by version 2: remove it first`);
  });
}

export function migrate(raw, registry, { hostOs = detectOs() } = {}) {
  if (isObj(raw) && raw.version === 2) return { already: true };
  validateConfig(raw, registry, { hostOs }); // a version 1 file that does not load is not migrated
  guard(raw);
  const oses = raw.machines.map((m, i) => resolveMachine(m, hostOs, `machines[${i}]`).machine.os);
  const base = lossless(raw);
  const baseProblems = verify(raw, base, registry, hostOs, oses, [], []).problems;
  if (baseProblems.length) throw new Error(`cannot migrate without losing something:\n  - ${baseProblems.join('\n  - ')}`);

  const { projects: planned, left } = planProjects(findPatterns(base.machines, oses), oses);
  const dropped = [...left];
  const attempt = (defs) => {
    const built = build(base, defs, oses);
    return { ...built, ...verify(raw, built.v2, registry, hostOs, oses, defs, built.moved) };
  };
  // All projects together first; when that fails, each alone, then the largest combined set of the ones that pass alone.
  let keep = planned;
  let result = attempt(keep);
  if (result.problems.length) {
    const alone = [];
    for (const p of planned) {
      const r = attempt([p]);
      if (r.problems.length) dropped.push({ match: p.origin, project: p.id, reason: r.problems[0] });
      else alone.push(p);
    }
    keep = [];
    for (const p of alone) {
      const r = attempt([...keep, p]);
      if (r.problems.length) dropped.push({ match: p.origin, project: p.id, reason: `does not combine with the other projects (${r.problems[0]})` });
      else keep.push(p);
    }
    result = attempt(keep);
  }
  return { v2: result.v2, report: reportOf(raw, result, keep, oses, dropped) };
}

function reportOf(raw, result, defs, oses, dropped) {
  const machines = raw.machines.map((m, i) => {
    const lines = [];
    for (const p of defs) {
      const got = result.took[i][p.id];
      const parts = [got.patterns && 'patterns', got.dirs && 'target folder', got.log && 'progress-log'].filter(Boolean);
      const has = result.v2.projects.find((q) => q.id === p.id).presets || {};
      if (parts.length) lines.push(`moved to project ${p.id}: ${parts.join(', ')}${got.root !== undefined ? ` (root ${got.root})` : ''}`);
      if (!got.patterns) lines.push(`gains: patterns of ${p.id}`);
      if (result.labels[i].has(p.id)) {
        lines.push(`labels change: jobs under ${p.folder}* show ${result.labels[i].get(p.id)} instead of the folder name (the new pattern comes first and matches only ${p.match === undefined ? `${p.folder} after a path separator` : 'what its own "match" says'}, not a bare ${p.folder} inside a command line)`);
      }
      if (got.root === undefined) lines.push(`no root for ${p.id}: patterns only`);
      else {
        if (has['rust-cargo'] && !got.dirs) lines.push(`gains: target folder of ${p.id}`);
        if (has['step-log'] && !got.log) lines.push(`gains: progress-log@${p.id}`);
      }
    }
    const kept = (Array.isArray(result.v2.machines[i].collectors) ? result.v2.machines[i].collectors : ['health', 'processes']).map((c) => entryOf(c)).map((c) => c.name ?? c.id);
    lines.push(`kept: ${kept.join(', ') || '(none)'}`);
    return { id: m.id, os: oses[i], lines };
  });
  return {
    projects: defs.map((p) => ({ id: p.id, folder: p.folder, byMatch: p.match !== undefined })),
    dropped,
    machines,
  };
}

export function formatReport(report) {
  const lines = [];
  if (report.projects.length) lines.push(`projects: ${report.projects.map((p) => `${p.id} (folder ${p.folder}${p.byMatch ? ', own match' : ''})`).join(', ')}`);
  else lines.push('projects: none found (the machines were converted as they are)');
  for (const d of report.dropped) lines.push(`left as it was: pattern ${JSON.stringify(d.match)}${d.project ? ` (project ${d.project})` : ''}: ${d.reason}`);
  for (const m of report.machines) {
    lines.push(`${m.id}:`);
    for (const l of m.lines) lines.push(`  ${l}`);
  }
  if (report.projects.some((p) => !p.byMatch)) lines.push('note: a derived project pattern needs a separator before the folder name (...\\app\\..., not --manifest-path app/...); give the project a "match" to widen it');
  return lines;
}
