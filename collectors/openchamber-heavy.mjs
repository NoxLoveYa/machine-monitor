// The OpenChamber "heavy helper" queue: which heavy runs are running, reserved or waiting, in order.
// Only ever runs `status` (read-only); it never waits for, claims or releases a run.
//
// Options: node (required: the executable that runs the helper, run as plain Node), script (required: the helper's heavy.cjs).

export const id = 'openchamber-heavy';
export const title = 'Heavy helper queue';
export const os = ['windows', 'macos', 'linux'];
export const intervalMs = 4000;

export function validate(options) {
  const errors = [];
  if (typeof options.node !== 'string' || !options.node) errors.push('node is required (path of the executable)');
  if (typeof options.script !== 'string' || !options.script) errors.push('script is required (path of heavy.cjs)');
  else if (!/\.c?js$/i.test(options.script)) errors.push('script must be a .cjs or .js file');
  return errors;
}

export function script(osName, options, h) {
  const node = h.pathArg(osName, options.node);
  const file = h.pathArg(osName, options.script);
  if (osName === 'windows') {
    // The variable is set for this call only: later sections of the same PowerShell process must not inherit it.
    return `
$env:ELECTRON_RUN_AS_NODE = '1'
try { & ${node} ${file} status 2>&1 | ForEach-Object { "$_" } } finally { Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue }
`;
  }
  return `ELECTRON_RUN_AS_NODE=1 ${node} ${file} status 2>&1`;
}

// "#40 running  some label  owner-id"  (also waiting / reserved). The label and owner are split by two or more spaces.
export function parseLine(line) {
  const m = /^#(\d+)\s+(\S+)\s*(.*)$/.exec(line.trim());
  if (!m) return { n: null, state: 'unknown', label: line.trim().slice(0, 200) };
  const parts = m[3].split(/\s{2,}/).filter(Boolean);
  const owner = parts.length > 1 ? parts.pop() : undefined;
  return { n: Number(m[1]), state: m[2].toLowerCase(), label: parts.join('  ') || '(no label)', owner };
}

export function parse(stdout) {
  const lines = String(stdout).split('\n').map((l) => l.replace(/\r$/, '').trim()).filter(Boolean);
  if (!lines.length) throw new Error('no output');
  const items = lines.some((l) => /^no heavy runs/i.test(l)) && lines.length === 1 ? [] : lines.map(parseLine);
  return { queue: { title: 'Heavy queue', items } };
}
