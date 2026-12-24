// Text formatting for the page. Pure: no DOM, no globals.

export function duration(sec) {
  if (!Number.isFinite(sec) || sec < 0) return '';
  sec = Math.floor(sec);
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60);
  if (m < 60) return `${m}m ${String(sec % 60).padStart(2, '0')}s`;
  const hr = Math.floor(m / 60);
  if (hr < 24) return `${hr}h ${String(m % 60).padStart(2, '0')}m`;
  return `${Math.floor(hr / 24)}d ${hr % 24}h`;
}

// "3m 05s ago"
const ago = (sec) => `${duration(sec)} ago`;

export function bytes(n) {
  if (!Number.isFinite(n) || n < 0) return '';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) {
    n /= 1024;
    i++;
  }
  return `${n >= 100 || i === 0 ? Math.round(n) : n.toFixed(1)} ${u[i]}`;
}

// A time of day without seconds, "10:47".
export const clockShort = (ms) => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

// One stat value as text. Unknown kinds were already turned into text by the server; a bad value never throws.
export function formatStat(s) {
  const v = s.value;
  switch (s.kind) {
    case 'bytes':
      return bytes(v) || String(v);
    case 'duration':
      return duration(v) || String(v);
    case 'percent':
      return `${Math.round(v)}%`;
    case 'time':
      return new Date(v).toLocaleString([], { hour: '2-digit', minute: '2-digit', second: '2-digit', month: 'short', day: 'numeric' });
    case 'number':
      return `${Number.isInteger(v) ? v.toLocaleString() : Math.round(v * 10) / 10}${s.unit ? ` ${s.unit}` : ''}`;
    default:
      return String(v ?? '');
  }
}

// A job's CPU as cores, so that it cannot be misread: `cpu` is the sum over its processes in percent of one core (114 = 1.1 cores),
// the same on Windows, macOS and Linux. -> { short: "1.1 cores", long: "1.1 of 12 cores · 10% of the machine" }
export function formatCores(cpu, machineCores) {
  const used = (Math.round(cpu / 10) / 10).toFixed(1);
  const short = `${used} ${used === '1.0' ? 'core' : 'cores'}`;
  if (!(machineCores > 0)) return { short, long: short };
  return { short, long: `${used} of ${machineCores} cores · ${Math.round(cpu / machineCores)}% of the machine` };
}

// A coarse age for sentences that must not change every second: "just now", "3m ago", "2h ago", "1d ago".
export function agoShort(sec) {
  if (!Number.isFinite(sec) || sec < 0) return '';
  if (sec < 5) return 'just now';
  if (sec < 60) return `${Math.floor(sec)}s ago`;
  if (sec < 3600) return `${Math.floor(sec / 60)}m ago`;
  if (sec < 86400) return `${Math.floor(sec / 3600)}h ago`;
  return `${Math.floor(sec / 86400)}d ago`;
}

// The words of the page, one per concept (docs/ux-redesign/layout.md, "One name, one place"). A job the scheduler holds back is
// "waiting": the word "queued" is the data's, never the page's. A machine that does not answer is "not answering".
const STATE_WORDS = { queued: 'waiting', waiting: 'waiting' };
export const stateWord = (state) => STATE_WORDS[state] ?? String(state);
// The scheduler's word about a machine (`queue`, from machines.json: src/queuestate.mjs): 'disabled' or 'maintenance' when it places no
// jobs there (no machine-down or idle-capacity alert for it), else ''. An 'invalid' config is a warning, not a status.
export const awayState = (m) => (m && m.queue && (m.queue.state === 'disabled' || m.queue.state === 'maintenance') ? m.queue.state : '');
// "Tue 14:00" within the next week, "Dec 20 14:00" past it, "14:00" today.
function whenWords(ms, now = Date.now()) {
  const d = new Date(ms);
  const t = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  if (d.toDateString() === new Date(now).toDateString()) return t;
  const day = Math.abs(ms - now) < 6 * 86_400_000 ? d.toLocaleDateString([], { weekday: 'short' }) : d.toLocaleDateString([], { month: 'short', day: 'numeric' });
  return `${day} ${t}`;
}

// The card's one line for a scheduler state: "disabled until Tue 14:00: builder rebuild", "maintenance until 06:30: weekly restart",
// "invalid config: Root is required". '' for a machine with no `queue`.
export function queueLine(q, now = Date.now()) {
  if (!q) return '';
  if (q.state === 'invalid') return `invalid config: ${q.reason}`;
  const until = Number.isFinite(q.until) ? ` until ${whenWords(q.until, now)}` : '';
  const why = q.reason && !(q.state === 'maintenance' && q.reason === 'maintenance') ? `: ${q.reason}` : '';
  return `${q.state}${until}${why}`;
}
export const OS_NAME = { windows: 'Windows', macos: 'macOS', linux: 'Linux' };

// "62 °C", "118 W", "118 / 200 W"
export const degrees = (t) => (Number.isFinite(t) ? `${Math.round(t)} °C` : '');
export const watts = (w, limit) => (Number.isFinite(w) ? `${Math.round(w)}${Number.isFinite(limit) ? ` / ${Math.round(limit)}` : ''} W` : '');

// A time span for a card that must not change every second: "<1m", "4m", "1h 05m" (a minute at a time, rounded down).
export function coarse(sec) {
  if (!Number.isFinite(sec) || sec < 0) return '';
  const m = Math.floor(sec / 60);
  if (m < 1) return '<1m';
  if (m < 60) return `${m}m`;
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`;
}

// What a running job of a kind is doing, for a sentence ("building on Desktop"), and its tone.
export const VERB = {
  build: { verb: 'building', tone: 'blue' },
  test: { verb: 'testing', tone: 'green' },
  analysis: { verb: 'analysing', tone: 'violet' },
};
