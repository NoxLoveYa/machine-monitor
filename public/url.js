// The rows the user expanded and the address fragment that carries them (#open=key,key&view=...). No DOM; the address is
// touched only when a page has one.

// Rows the user expanded, by "<machine id>/<job id>" -> when the row was last on the page. The state lives here, not in the
// elements, so it survives a poll that replaces data, a row that is re-created and a page reload (#open=key,key).
export const openJobs = new Map();
// Long values (a command line) shown in full, by "<row key>|<stat label>".
export const fullValues = new Set();
const OPEN_KEEP_MS = 5 * 60 * 1000;
// At most this many open rows are written to or read from the address.
const MAX_OPEN = 50;

export const jobKey = (machineId, jobId) => `${machineId}/${jobId}`;
// A job id or a stat label may hold "|", so the two are joined with a NUL, which the server removes from both.
export const fullKey = (rowKey, label) => `${rowKey}\0${label}`;

const partsOf = (current) => String(current).replace(/^#/, '').split('&').filter(Boolean);

// The address fragment for the open rows: "#open=<key>,<key>", other parts of the fragment (&name=value) are kept.
export function hashFor(keys, current = '') {
  const rest = partsOf(current).filter((part) => !part.startsWith('open='));
  const open = [...keys].slice(-MAX_OPEN).map(encodeURIComponent).join(',');
  const parts = open ? [`open=${open}`, ...rest] : rest;
  return parts.length ? `#${parts.join('&')}` : '';
}

// The address fragment with the page settings set: { view, f, m }. An empty value removes the setting; a setting not named
// stays, and so do all other parts (open=, unknown names). A changed setting keeps the place of its first occurrence (the one
// readHash reads), later repeats of it are dropped; a new one goes last.
const SETTINGS = ['view', 'f', 'm'];
export function hashWith(current = '', settings = {}) {
  let parts = partsOf(current);
  for (const name of SETTINGS) {
    if (!(name in settings)) continue;
    const value = settings[name];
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

export const VIEWS = ['projects', 'machines', 'activity'];
export const FILTERS = ['running', 'attention'];
const MACHINE_ID = /^[a-z0-9][a-z0-9_-]{0,31}$/; // the rule of config.mjs for a machine id
const ALLOWED = { view: (v) => VIEWS.includes(v), f: (v) => FILTERS.includes(v), m: (v) => MACHINE_ID.test(v) };

// The page settings in an address fragment: { view, f, m } with '' for the ones not set, repeated, malformed or unknown. The
// first occurrence of a setting counts.
export function readHash(hash) {
  const out = { view: '', f: '', m: '' };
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

// Writes the open rows into the address (no history entry), so a reload opens them again.
function writeHash() {
  if (typeof history === 'undefined' || typeof location === 'undefined') return;
  try {
    history.replaceState(null, '', `${location.pathname}${location.search}${hashFor(openJobs.keys(), location.hash)}`);
  } catch {
    /* an address that cannot be changed (a sandboxed frame) only loses the reload */
  }
}

export function toggleJob(key, now = Date.now()) {
  if (openJobs.has(key)) openJobs.delete(key);
  else openJobs.set(key, now);
  writeHash();
  return openJobs.has(key);
}

// "Close all open rows": forgets every open row and long value, and clears them from the address.
export function closeAllJobs() {
  openJobs.clear();
  fullValues.clear();
  writeHash();
}

// Called after each render with the keys that are on the page: they stay open; a row gone for 5 minutes is forgotten.
export function settleOpen(seen, now = Date.now()) {
  let forgot = false;
  for (const [key, at] of [...openJobs]) {
    if (seen.has(key)) openJobs.set(key, now);
    else if (now - at > OPEN_KEEP_MS) {
      openJobs.delete(key);
      forgot = true;
    }
  }
  for (const k of [...fullValues]) if (!openJobs.has(k.split('\0')[0])) fullValues.delete(k);
  if (forgot) writeHash();
}

export function openFromHash(hash) {
  const m = /(?:^#|&)open=([^&]*)/.exec(hash || '');
  if (!m) return;
  for (const part of m[1].split(',').slice(0, MAX_OPEN)) {
    try {
      const key = decodeURIComponent(part);
      if (key) openJobs.set(key, Date.now());
    } catch {
      /* a malformed key in the address is ignored */
    }
  }
}
