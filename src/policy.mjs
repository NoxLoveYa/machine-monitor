// Job policy: which kinds of job should not run on a machine, and what lets one run there anyway.
//
// A machine (or `defaults`) can carry
//   "jobPolicy": { "warnKinds": ["build", "test"], "allow": ["<pattern>"], "fallback": "<pattern>" }
// A running job whose kind is in `warnKinds` gets `job.policy = { state: 'warn' }`, unless
//   - an `allow` pattern matches the job's command line or the command line of any parent process: no policy field at all, or
//   - the `fallback` pattern matches the same way: `{ state: 'fallback', reason? }` (reason: the named group (?<reason>...)).
// Patterns are case-insensitive regular expressions, compiled as the collectors' patterns are (src/template.mjs).

import { compile, test } from './template.mjs';
import { isObj } from './ids.mjs';

export const POLICY_KEYS = ['warnKinds', 'allow', 'fallback'];
const MAX_LIST = 50;
const MAX_REASON = 120;
const POLICY_STATES = new Set(['running', 'degraded']); // a job that is not running now has nothing to warn about

// The problems of a jobPolicy value (`at` names it in the messages). [] when it is fine or undefined.
export function checkJobPolicy(p, at) {
  if (p === undefined) return [];
  if (!isObj(p)) return [`${at}: must be an object like { "warnKinds": ["build", "test"], "allow": [...], "fallback": "..." }`];
  const errors = [];
  for (const key of Object.keys(p)) if (!POLICY_KEYS.includes(key)) errors.push(`${at}.${key}: unknown key (use ${POLICY_KEYS.join(', ')})`);
  if (p.warnKinds !== undefined) {
    if (!Array.isArray(p.warnKinds) || p.warnKinds.length > MAX_LIST || !p.warnKinds.every((k) => typeof k === 'string' && k.trim() && k.length <= 20)) {
      errors.push(`${at}.warnKinds: a list of job kinds such as ["build", "test"] (text, at most ${MAX_LIST})`);
    }
  }
  if (p.allow !== undefined) {
    if (!Array.isArray(p.allow) || p.allow.length > MAX_LIST) errors.push(`${at}.allow: a list of patterns (at most ${MAX_LIST})`);
    else p.allow.forEach((a, i) => pushCompileError(a, `${at}.allow[${i}]`, errors));
  }
  if (p.fallback !== undefined) pushCompileError(p.fallback, `${at}.fallback`, errors);
  return errors;
}

function pushCompileError(pattern, what, errors) {
  if (pattern === '') {
    errors.push(`${what}: an empty pattern matches every job; leave the key out instead`);
    return;
  }
  try {
    compile(pattern, what);
  } catch (err) {
    errors.push(err.message);
  }
}

// The config warning for a valid jobPolicy that cannot judge anything: patterns without `warnKinds`. '' when there is none.
export function jobPolicyWarning(p) {
  if (!isObj(p) || (Array.isArray(p.warnKinds) && p.warnKinds.length)) return '';
  const set = ['allow', 'fallback'].filter((k) => p[k] !== undefined && !(Array.isArray(p[k]) && !p[k].length));
  return set.length ? `jobPolicy has ${set.join(' and ')} but no warnKinds: it judges no job` : '';
}

// A validated jobPolicy -> { kinds: Set, allow: [RegExp], fallback?: RegExp }, or null when nothing can warn.
export function compilePolicy(p) {
  if (!isObj(p) || !Array.isArray(p.warnKinds) || !p.warnKinds.length) return null;
  return {
    kinds: new Set(p.warnKinds.map((k) => k.trim().toLowerCase())),
    allow: (p.allow || []).map((a, i) => compile(a, `allow[${i}]`)),
    fallback: compile(p.fallback, 'fallback'),
  };
}

// The text a job is matched on: the command lines its collector gave (the process and its parents), else its label and detail.
const textsOf = (j) => (j.policyText?.length ? j.policyText : [[j.label, j.detail].filter(Boolean).join(' ')]);

const reasonOf = (groups) => {
  const text = String(groups.reason ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  return text.length > MAX_REASON ? `${text.slice(0, MAX_REASON - 1)}…` : text || undefined;
};

// Sets `job.policy` on the jobs the policy flags and always removes the internal `policyText`, `pids`, `ancestorPids` and `startedAt`. Changes `jobs` in place.
export function applyPolicy(jobs, policy) {
  // Jobs of one poll share parents (a build and its test runner under one launcher): each command line is matched once per pattern.
  const allowed = new Map(); // text -> does an allow pattern match it
  const fell = new Map(); // text -> the match of the fallback pattern, or null
  const isAllowed = (t) => {
    if (!allowed.has(t)) allowed.set(t, policy.allow.some((re) => test(re, t).ok));
    return allowed.get(t);
  };
  const fallbackOf = (t) => {
    if (!fell.has(t)) {
      const r = test(policy.fallback, t);
      fell.set(t, r.ok ? r : null);
    }
    return fell.get(t);
  };
  for (const j of jobs) {
    const texts = textsOf(j);
    delete j.policyText;
    delete j.pids;
    delete j.ancestorPids;
    delete j.startedAt;
    delete j.policy;
    if (!policy || !policy.kinds.has(String(j.kind).toLowerCase()) || !POLICY_STATES.has(j.state)) continue;
    if (texts.some(isAllowed)) continue;
    let fallback = null;
    if (policy.fallback) for (const t of texts) if ((fallback = fallbackOf(t))) break;
    if (fallback) {
      const reason = reasonOf(fallback.groups);
      j.policy = reason ? { state: 'fallback', reason } : { state: 'fallback' };
    } else {
      j.policy = { state: 'warn' };
    }
  }
  return jobs;
}

// The verdict a journal entry gives the process row it is linked to (README, "Job policy"): the scheduler placed the job, so a row it
// placed as a fallback (`fallback`) or on the owner's request (`owner`) reads as a fallback, with the entry's reason; any other
// placement was on purpose and gives no verdict (null).
export function journalVerdict(entry) {
  const kind = entry.placement?.kind;
  if (kind !== 'fallback' && kind !== 'owner') return null;
  const reason = reasonOf({ reason: entry.placement.reason });
  return reason ? { state: 'fallback', reason } : { state: 'fallback' };
}

// How many jobs of a snapshot's machine the policy flags: { warn, fallback }.
export function policyCounts(jobs = []) {
  const out = { warn: 0, fallback: 0 };
  for (const j of jobs) if (j.policy?.state === 'warn' || j.policy?.state === 'fallback') out[j.policy.state]++;
  return out;
}
