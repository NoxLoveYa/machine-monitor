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
export const ago = (sec) => `${duration(sec)} ago`;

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

// A time of day, "10:47:53" (the user's locale and clock).
export const clockTime = (ms) => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });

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

// What a running job of a kind is doing, for a sentence ("building on Desktop"), and its tone.
export const VERB = {
  build: { verb: 'building', tone: 'blue' },
  test: { verb: 'testing', tone: 'green' },
  analysis: { verb: 'analysing', tone: 'violet' },
};
