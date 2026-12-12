// Built-in project presets: a project's folder, worktree pattern and a few options become ordinary collector options.
// A preset only builds values (it never touches a script); the collectors quote them like hand-written options.
//
//   check(options)            -> [{ key, message }]
//   apply(project, os, root, options) -> { processes?: { targetDirs }, entries?: [{ name, id, project, options }] }
//   entryNames(project)       -> names of the entries apply() makes (so a machine's override of a missing one can be told)
// `project` is { id, folder, match, label }; `root` is the machine's folder for the project checkouts.

import { compile } from './template.mjs';
import { isObj } from './ids.mjs';
import { projectGlob, joinRelative, relativeProblem } from './projectpaths.mjs';

const problem = (key, message) => ({ key, message });

function relativeOption(options, key, found, { required = false } = {}) {
  if (options[key] === undefined) {
    if (required) found.push(problem(key, 'is required'));
    return;
  }
  const bad = relativeProblem(options[key]);
  if (bad) found.push(problem(key, bad));
}

function patternOption(options, key, found, { dialect = false } = {}) {
  if (options[key] === undefined) return;
  if (typeof options[key] !== 'string') return found.push(problem(key, 'must be a pattern string'));
  if (dialect) return; // grep / Select-String compatibility is checked by the progress-log collector on the finished entry
  try {
    compile(options[key], key);
  } catch (err) {
    found.push(problem(key, err.message.replace(/^[^:]+: /, '')));
  }
}

export const PRESETS = {
  'rust-cargo': {
    needsRoot: true,
    keys: ['targetDir'],
    entryNames: () => [],
    check(options) {
      const found = [];
      relativeOption(options, 'targetDir', found);
      return found;
    },
    apply(project, os, root, options) {
      const glob = projectGlob(os, root, project.folder);
      return { processes: { targetDirs: [joinRelative(os, glob, options.targetDir ?? 'target')] } };
    },
  },
  'step-log': {
    needsRoot: true,
    keys: ['log', 'jobMatch', 'step', 'stepDone', 'total', 'activeMinutes'],
    entryNames: (project) => [`progress-log@${project.id}`],
    check(options) {
      const found = [];
      relativeOption(options, 'log', found, { required: true });
      patternOption(options, 'jobMatch', found);
      for (const key of ['step', 'stepDone', 'total']) patternOption(options, key, found, { dialect: true });
      if (options.activeMinutes !== undefined && !(Number.isFinite(options.activeMinutes) && options.activeMinutes > 0)) found.push(problem('activeMinutes', 'must be a positive number'));
      return found;
    },
    apply(project, os, root, options) {
      const glob = projectGlob(os, root, project.folder);
      const entryOptions = {
        path: joinRelative(os, glob, options.log),
        project: { match: project.match, label: project.label, projectId: project.id, worktree: project.label },
      };
      for (const key of ['jobMatch', 'step', 'stepDone', 'total', 'activeMinutes']) if (options[key] !== undefined) entryOptions[key] = options[key];
      return { entries: [{ name: PRESETS['step-log'].entryNames(project)[0], id: 'progress-log', project: project.id, options: entryOptions }] };
    },
  },
};

export const presetNames = () => Object.keys(PRESETS);
// Own keys only: a config key such as "toString" or "__proto__" is no preset.
export const isPreset = (name) => Object.hasOwn(PRESETS, name);

// -> [{ key, message }]; key '' is the options object itself.
export function checkPreset(name, options) {
  if (!isPreset(name)) return [problem('', `unknown preset (known: ${presetNames().join(', ')})`)];
  const preset = PRESETS[name];
  if (!isObj(options)) return [problem('', 'must be an object')];
  const unknown = Object.keys(options).filter((k) => !preset.keys.includes(k)).map((k) => problem(k, `unknown option (known: ${preset.keys.join(', ')})`));
  const known = Object.fromEntries(Object.entries(options).filter(([k]) => preset.keys.includes(k)));
  return [...unknown, ...preset.check(known)];
}

export function applyPreset(name, project, os, root, options) {
  return PRESETS[name].apply(project, os, root, options);
}

export const presetEntryNames = (name, project) => PRESETS[name].entryNames(project);
