// Built-in project presets: a project's folder, worktree pattern and a few options become ordinary collector options.
// A preset only builds values (it never touches a script); the collectors quote them like hand-written options.
//
//   check(options)            -> [{ key, message }]
//   apply(project, os, root, options) -> { processes?: { targetDirs }, entries?: [{ name, id, project, options }] }
// `project` is { id, folder, match, label }; `root` is the machine's folder for the project checkouts.

import { compile } from './template.mjs';
import { projectGlob, joinRelative, relativeProblem } from './projectpaths.mjs';

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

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
      return { entries: [{ name: `progress-log@${project.id}`, id: 'progress-log', project: project.id, options: entryOptions }] };
    },
  },
};

export const presetNames = () => Object.keys(PRESETS);

// -> [{ key, message }]; key '' is the options object itself.
export function checkPreset(name, options) {
  const preset = PRESETS[name];
  if (!preset) return [problem('', `unknown preset (known: ${presetNames().join(', ')})`)];
  if (!isObj(options)) return [problem('', 'must be an object')];
  const found = Object.keys(options).filter((k) => !preset.keys.includes(k)).map((k) => problem(k, `unknown option (known: ${preset.keys.join(', ')})`));
  return found.length ? found : preset.check(options);
}

export function applyPreset(name, project, os, root, options) {
  return PRESETS[name].apply(project, os, root, options);
}
