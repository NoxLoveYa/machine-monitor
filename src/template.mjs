// Label templates: "{name}" and "{name|fallback}". Unknown or empty names use the fallback, or nothing.

export function fill(template, vars) {
  return String(template)
    .replace(/\{(\w+)(?:\|([^}]*))?\}/g, (_, key, fallback) => {
      const v = vars[key];
      return v === undefined || v === null || v === '' ? (fallback ?? '') : String(v);
    })
    .replace(/\s+/g, ' ')
    .trim();
}

// Runs an optional regex over text and returns { ok, groups }. `re` is a RegExp or undefined (always matches).
export function test(re, text) {
  if (!re) return { ok: true, groups: {} };
  const m = re.exec(text || '');
  return m ? { ok: true, groups: { ...(m.groups || {}) } } : { ok: false, groups: {} };
}

// True when a quantified group contains a quantifier, as in (a+)+ or (\w+\s?)*: such a pattern can take exponential time on
// a non-matching input and would freeze the server. Best effort: it does not see overlapping alternations such as (a|a)+.
export function hasNestedQuantifier(pattern) {
  const stack = [];
  let inClass = false;
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === '\\') {
      i++;
    } else if (inClass) {
      if (ch === ']') inClass = false;
    } else if (ch === '[') {
      inClass = true;
    } else if (ch === '(') {
      stack.push(false);
    } else if (ch === ')') {
      const inner = stack.pop();
      const next = pattern[i + 1];
      const quantified = next === '+' || next === '*' || (next === '{' && /^\{\d+(?:,\d*)?\}/.test(pattern.slice(i + 1)));
      if (quantified && inner) return true;
      if (stack.length && (inner || quantified)) stack[stack.length - 1] = true;
    } else if ((ch === '+' || ch === '*' || (ch === '{' && /^\{\d+(?:,\d*)?\}/.test(pattern.slice(i)))) && stack.length) {
      stack[stack.length - 1] = true;
    }
  }
  return false;
}

// Compiles a pattern from the config; throws a readable error for a bad one.
export function compile(pattern, what) {
  if (pattern === undefined) return undefined;
  if (typeof pattern !== 'string' || pattern.length > 500) throw new TypeError(`${what}: expected a pattern string of at most 500 characters`);
  if (hasNestedQuantifier(pattern)) throw new TypeError(`${what}: a repeated group that itself repeats (such as "(a+)+") can freeze the monitor; rewrite it`);
  try {
    return new RegExp(pattern, 'i');
  } catch (err) {
    throw new TypeError(`${what}: invalid pattern (${err.message})`);
  }
}
