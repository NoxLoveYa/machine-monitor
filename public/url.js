// The address fragment (#sel=…&f=…) that carries what the page shows, and the keys of jobs. No DOM; the address is touched by app.js.

import { GROUPS, JOBS_TABS, NO_JOBS, OUTCOME_FILTERS, SORTS, STATE_FILTERS } from './journal-model.js';

export const jobKey = (machineId, jobId) => `${machineId}/${jobId}`;

const partsOf = (current) => String(current).replace(/^#/, '').split('&').filter(Boolean);

// The address fragment with the page settings set: { view, f, m, sel }. An empty value removes the setting; a setting not named
// stays, and so do unknown parts. A changed setting keeps the place of its first occurrence (the one readHash reads), later repeats
// of it are dropped; a new one goes last. `open` is the part of an old link (#open=a/b): it is never written back, so naming it
// with an empty value removes it.
const SETTINGS = ['view', 'f', 'm', 'sel'];
// The Jobs pane's settings ride in the address too: m is its machine (the same setting as the old #m= link), c class, p project,
// o outcome, q text, st state, b branch (project/worktree), w wave, t tab, s sort and g group. readHash does not return
// them; readJobsFilter does.
const FILTER_SETTINGS = ['c', 'p', 'o', 'q', 'st', 'b', 'w', 't', 's', 'g'];
export function hashWith(current = '', settings = {}) {
  let parts = partsOf(current);
  for (const name of [...SETTINGS, ...FILTER_SETTINGS, 'open']) {
    if (!(name in settings)) continue;
    const value = name === 'open' ? '' : settings[name];
    const part = value === undefined || value === null || value === '' ? null : `${name}=${encodeURIComponent(value)}`;
    const mine = (p) => p === name || p.startsWith(`${name}=`);
    const at = parts.findIndex(mine);
    if (at < 0) {
      if (part) parts.push(part);
      continue;
    }
    parts = parts.filter((p, i) => i === at || !mine(p));
    if (part) parts[at] = part;
    else parts.splice(at, 1);
  }
  return parts.length ? `#${parts.join('&')}` : '';
}

// `view` names a section of the list: projects, machines, activity (= Recently finished).
export const VIEWS = ['projects', 'machines', 'activity'];
export const FILTERS = ['running', 'attention']; // `attention` is an old link: it opens the alerts
const MACHINE_ID = /^[a-z0-9][a-z0-9_-]{0,31}$/; // the rule of config.mjs for a machine id
// The selection: "job:<machine id>/<job id>", "machine:<id>", "project:<project id>/<worktree>", "label:<name>", "notice:<name>",
// "unassigned", "overview". What follows the colon is free text of at most 200 characters without control characters.
// "run:<origin machine id>/<entry id>" is a job of the job journal, "jobs" the Jobs pane. "alerts" opens the alert panel and
// "alert:<id>" selects one alert in it.
const SELECTION = /^(?:(?:job|run|machine|project|label|notice|alert):[^\u0000-\u001f\u007f]{1,200}|unassigned|overview|jobs|alerts)$/;
const FREE_TEXT = /^[^\u0000-\u001f\u007f]{1,80}$/;
const FREE_TEXT_SHORT = /^[^\u0000-\u001f\u007f]{1,40}$/;
// A branch is "project/worktree" (journal-model.js branchOf): a project text of 80 characters, a slash and a worktree of 80.
const BRANCH = /^[^\u0000-\u001f\u007f]{1,161}$/;
// The Jobs pane's machine filter is a scheduler-side key as well as a machine id (a scheduler name the collector's `machines` option
// does not map shows up as it is), so it takes any short text; readHash's `m` stays a machine id.
export const JOBS_ALLOWED = {
  m: (v) => FREE_TEXT_SHORT.test(v),
  c: (v) => FREE_TEXT.test(v),
  p: (v) => FREE_TEXT.test(v),
  o: (v) => OUTCOME_FILTERS.includes(v),
  q: (v) => FREE_TEXT.test(v),
  st: (v) => STATE_FILTERS.includes(v),
  b: (v) => BRANCH.test(v),
  w: (v) => FREE_TEXT_SHORT.test(v), // a wave is at most 40 characters (docs/job-journal.md)
  t: (v) => JOBS_TABS.includes(v),
  s: (v) => SORTS.includes(v),
  g: (v) => GROUPS.includes(v),
};
const ALLOWED = { view: (v) => VIEWS.includes(v), f: (v) => FILTERS.includes(v), m: (v) => MACHINE_ID.test(v), sel: (v) => SELECTION.test(v), c: (v) => FREE_TEXT.test(v), p: (v) => FREE_TEXT.test(v), o: (v) => OUTCOME_FILTERS.includes(v), q: (v) => FREE_TEXT.test(v) };

// The page settings in an address fragment: { view, f, m, sel } with '' for the ones not set, repeated, malformed or unknown. The
// first occurrence of a setting counts.
export function readHash(hash) {
  const out = { view: '', f: '', m: '', sel: '' };
  const seen = new Set();
  for (const part of partsOf(hash)) {
    const i = part.indexOf('=');
    const name = i < 0 ? part : part.slice(0, i);
    if (!SETTINGS.includes(name) || i < 0 || seen.has(name)) continue;
    seen.add(name);
    try {
      const value = decodeURIComponent(part.slice(i + 1));
      if (ALLOWED[name](value)) out[name] = value;
    } catch {
      /* a malformed value in the address is ignored */
    }
  }
  return out;
}

// The Jobs pane's settings in an address: { m, c, p, o, q, st, b, w, t, s, g } with '' for the ones not set, repeated, malformed or
// unknown (the first occurrence counts, as in readHash).
export function readJobsFilter(hash) {
  const out = { ...NO_JOBS };
  const seen = new Set();
  for (const part of partsOf(hash)) {
    const i = part.indexOf('=');
    const name = i < 0 ? part : part.slice(0, i);
    if (!(name in out) || i < 0 || seen.has(name)) continue;
    seen.add(name);
    try {
      const value = decodeURIComponent(part.slice(i + 1));
      if (JOBS_ALLOWED[name](value)) out[name] = value;
    } catch {
      /* a malformed value in the address is ignored */
    }
  }
  return out;
}

// Does a Jobs settings object (readJobsFilter's) carry any setting? Without one, the saved view applies.
export const hasJobsSettings = (s) => Object.keys(NO_JOBS).some((k) => Boolean(s[k]));

// The saved view (localStorage `mm.jobs.view`, see "Save view"): the Jobs settings as JSON text. Read back the same way as an address:
// a value that is not valid is dropped, and text that is no JSON object, or holds no valid setting, is no saved view (null). The
// default sort and "no group" say "as it is": they are left out, so a view of them alone is '{}' (nothing set).
const AS_IT_IS = { s: 'default', g: 'none' };
export const savedViewText = (s) => JSON.stringify(Object.fromEntries(Object.keys(NO_JOBS).filter((k) => s[k] && s[k] !== AS_IT_IS[k]).map((k) => [k, s[k]])));
export function readSavedView(text) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const out = { ...NO_JOBS };
  for (const k of Object.keys(NO_JOBS)) if (typeof parsed[k] === 'string' && JOBS_ALLOWED[k](parsed[k])) out[k] = parsed[k];
  return hasJobsSettings(out) ? out : null;
}

// What an address selects: `sel=`; else the first job of an old `#open=` link; else an old `#m=` machine; else ''.
export function selFromHash(hash) {
  const s = readHash(hash);
  if (s.sel) return s.sel;
  const open = /(?:^#|&)open=([^&]*)/.exec(hash || '');
  if (open) {
    try {
      const key = decodeURIComponent(open[1].split(',')[0]);
      if (key && SELECTION.test(`job:${key}`)) return `job:${key}`;
    } catch {
      /* a malformed key in the address is ignored */
    }
  }
  return s.m ? `machine:${s.m}` : '';
}
