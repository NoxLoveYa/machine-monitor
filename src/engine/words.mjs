// The app's words are plain text: the models write separators and marks that are taken out here (docs/app-protocol.md).

export const plain = (text) =>
  String(text ?? '')
    .replace(/ [·—–] /g, ', ')
    .replace(/(\d+)×/g, '$1 times')
    .replace(/×/g, 'x')
    .replace(/…/g, '...')
    .replace(/→/g, 'to')
    .replace(/~(?=\d)/g, 'about ')
    .replace(/[▲⏸●✕✖]\s*/g, '');

export const cap = (text) => text.charAt(0).toUpperCase() + text.slice(1);
export const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

// Unix seconds, or null when the time is not known.
export const secs = (ms) => (Number.isFinite(ms) ? Math.round(ms / 1000) : null);

// The models' tone names as the protocol's.
export const toneOf = (tone) => ({ red: 'failed', orange: 'warn', green: 'done' })[tone] || 'quiet';

export const fact = (label, value) => ({ label, value: String(value) });
export const factsOf = (rows) => rows.filter(([, value]) => value !== '' && value !== undefined && value !== null).map(([label, value]) => fact(label, value));

// Fields that are data and are sent as they are: ids (and lists of them), a command, a path, log lines.
const AS_IS = new Set(['id', 'command', 'path', 'lines', 'worktree', 'project', 'machine', 'jobs', 'waiting']);

// A message with every other string made plain. The errors of a config quote the file: they stay as they are too.
export function tidy(value, asIs = false) {
  if (typeof value === 'string') return asIs ? value : plain(value);
  if (Array.isArray(value)) return value.map((v) => tidy(v, asIs));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, k === 'errors' ? v : tidy(v, AS_IS.has(k))]));
  return value;
}
