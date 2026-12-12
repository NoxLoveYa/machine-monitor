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

// Compiles a pattern from the config; throws a readable error for a bad one.
export function compile(pattern, what) {
  if (pattern === undefined) return undefined;
  if (typeof pattern !== 'string' || pattern.length > 500) throw new TypeError(`${what}: expected a pattern string of at most 500 characters`);
  try {
    return new RegExp(pattern, 'i');
  } catch (err) {
    throw new TypeError(`${what}: invalid pattern (${err.message})`);
  }
}
