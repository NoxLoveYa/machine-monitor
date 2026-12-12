// Build and test processes. Reads the shared process snapshot; sends no script of its own.
//
// Options (all optional):
//   rules:            [{ name?, path?, cmd?, kind?, label? }]  the first rule that matches decides. name / path / cmd are patterns
//                     (case-insensitive) for the process name without ".exe", the executable path and the command line; every
//                     pattern given must match. Named groups ((?<sub>...)) can be used in label as {sub} or {sub|fallback}.
//                     Also available in label: {name} {exe} {pid}.
//   projectPatterns:  [{ match, label }]  tried on the path and command line of the job's processes; names the project column.
//   viaPatterns:      [pattern]  tried on the command line of the parents (script runners only); shown as "via <name>".
//   ignoreChildren:   [name]  processes that are not counted as children of a job.
//   groupChildren:    false to show every matching process as its own row.

import { PROCS_ID, buildTree } from '../src/procs.mjs';
import { compile, test, fill } from '../src/template.mjs';

export const id = 'processes';
export const title = 'Builds and tests';
export const os = ['windows', 'macos', 'linux'];
export const uses = ['procs'];

export const defaults = {
  rules: [
    { name: '^cargo$', cmd: 'cargo(?:\\.exe)?"?\\s+(?:\\+\\S+\\s+)?(?<sub>test|nextest|bench)\\b', kind: 'test', label: 'cargo {sub}' },
    { name: '^cargo$', cmd: 'cargo(?:\\.exe)?"?\\s+(?:\\+\\S+\\s+)?(?<sub>[a-z][\\w-]*)', kind: 'build', label: 'cargo {sub}' },
    { name: '^cargo$', kind: 'build', label: 'cargo' },
    { name: '^(?:rustc|clippy-driver|rustfmt|rustdoc|link|lld-link|cl|ld|cc|clang|gcc|g\\+\\+|ninja|make|cmake|msbuild)$', kind: 'build', label: '{name}' },
    { path: '[\\\\/]target[\\\\/]', kind: 'test', label: '{exe}' },
  ],
  projectPatterns: [{ match: '(?<project>[^\\\\/\\s"=]+)[\\\\/]target[\\\\/]', label: '{project}' }],
  viaPatterns: ['(?<via>[\\w.-]+\\.(?:ps1|sh|cmd|bat))'],
  ignoreChildren: ['conhost', 'cmd'], // names are compared without ".exe"
};

const RUNNERS = /^(?:pwsh|powershell|bash|sh|zsh|cmd|node)$/;

function compileRules(options) {
  const o = { ...defaults, ...options };
  return {
    rules: o.rules.map((r, i) => ({
      name: compile(r.name, `rules[${i}].name`), path: compile(r.path, `rules[${i}].path`), cmd: compile(r.cmd, `rules[${i}].cmd`),
      kind: r.kind || 'process', label: r.label || '{name}',
    })),
    projects: o.projectPatterns.map((p, i) => ({ re: compile(p.match, `projectPatterns[${i}].match`), label: p.label || '{project}' })),
    via: o.viaPatterns.map((p, i) => compile(p, `viaPatterns[${i}]`)),
    ignore: new Set(o.ignoreChildren.map((n) => String(n).toLowerCase().replace(/\.exe$/, ''))),
    group: o.groupChildren !== false,
  };
}

export function validate(options) {
  const errors = [];
  try {
    compileRules(options);
  } catch (err) {
    errors.push(err.message);
  }
  for (const key of ['rules', 'projectPatterns', 'viaPatterns', 'ignoreChildren']) {
    if (options[key] !== undefined && !Array.isArray(options[key])) errors.push(`${key} must be a list`);
  }
  return errors;
}

export function script() {
  return '';
}

// Exported for tests. The patterns run cheapest first (name, then path, then the long command line) and stop at the first miss.
export function matchRule(rules, p) {
  const exeName = p.exe ? p.exe.split(/[\\/]/).pop().replace(/\.[^.]+$/, '') : p.base;
  for (const r of rules) {
    if (!r.name && !r.path && !r.cmd) continue;
    const a = test(r.name, p.base);
    if (!a.ok) continue;
    const b = test(r.path, p.exe);
    if (!b.ok) continue;
    const c = test(r.cmd, p.cmd);
    if (!c.ok) continue;
    const vars = { name: p.base, exe: exeName, pid: p.pid, ...a.groups, ...b.groups, ...c.groups };
    return { kind: r.kind, label: fill(r.label, vars) };
  }
  return null;
}

export function parse(_stdout, options, ctx) {
  const procs = ctx.shared[PROCS_ID];
  if (!procs) throw new Error('no process snapshot');
  const cfg = compileRules(options);
  const tree = buildTree(procs);
  const matched = new Map();
  for (const p of procs) {
    const m = matchRule(cfg.rules, p);
    if (m) matched.set(p.pid, m);
  }
  const hasMatchedAncestor = (p) => tree.ancestors(p).some((a) => matched.has(a.pid));
  const jobs = [];
  for (const p of procs) {
    const m = matched.get(p.pid);
    if (!m || (cfg.group && hasMatchedAncestor(p))) continue;
    const members = cfg.group ? tree.descendants(p) : [];
    const children = members.filter((c) => !cfg.ignore.has(c.base));
    const all = [p, ...members];
    let project = '';
    for (const pp of cfg.projects) {
      for (const q of all) {
        const r = test(pp.re, `${q.exe} ${q.cmd}`);
        if (r.ok && pp.re) {
          project = fill(pp.label, r.groups);
          break;
        }
      }
      if (project) break;
    }
    let via = '';
    for (const a of tree.ancestors(p)) {
      if (!RUNNERS.test(a.base)) continue;
      for (const re of cfg.via) {
        const r = test(re, a.cmd);
        if (r.ok && r.groups.via) via = r.groups.via;
      }
      if (via) break;
    }
    jobs.push({
      id: `proc-${p.pid}`,
      kind: m.kind,
      label: m.label,
      project: project || undefined,
      detail: via ? `via ${via}` : undefined,
      state: 'running',
      elapsedSec: p.elapsedSec,
      cpu: all.reduce((s, q) => s + (q.cpuPct || 0), 0),
      rssBytes: all.reduce((s, q) => s + q.rssBytes, 0),
      children: children.length,
    });
  }
  jobs.sort((a, b) => b.elapsedSec - a.elapsedSec);
  return { jobs };
}
