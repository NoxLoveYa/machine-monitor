// Readable titles for jobs (docs/ux-redesign/layout.md, "Job titles"). Pure: no DOM, no clock. The producer's label is often the whole
// command line ("powershell -NoProfile -File scripts\tests\queue.test.ps1"); the title keeps what tells jobs apart ("queue.test.ps1")
// and drops the launcher. The full command stays in the job pane.
//   jobTitle(e)   the title of a row, a pane heading, an alert and a palette result
//   jobChips(e)   the one chip a row may carry

import { badgesOf, commandKey, isGroup } from './journal-model.js';

const TITLE_MAX = 80;
const cut = (text, n = TITLE_MAX) => (text.length > n ? `${text.slice(0, n - 1)}…` : text);
const collapse = (text) => String(text ?? '').replace(/\s+/g, ' ').trim();

// A program name from a token: its file name, lower case, without ".exe".
const programOf = (token) => String(token).split(/[\\/]/).pop().replace(/\.exe$/i, '').toLowerCase();
const POWERSHELL = new Set(['powershell', 'pwsh']);
const POSIX_SHELL = new Set(['bash', 'sh', 'zsh', 'dash']);
const LAUNCHER = new Set([...POWERSHELL, ...POSIX_SHELL, 'cmd', 'node', 'npx']);
const PATH_LIKE = /[\\/]|^~|^[A-Za-z]:/;
const SCRIPT_FILE = /\.(?:ps1|sh|bash|cmd|bat|py|js|mjs|cjs|ts)$/i;

// "a 'b c' \"d\"" -> ['a', 'b c', 'd']. A quote that never closes runs to the end.
export function tokenize(text) {
  const out = [];
  const re = /"((?:[^"\\]|\\.)*)"?|'([^']*)'?|(\S+)/gy;
  const source = String(text);
  for (let m = re.exec(source); m; m = re.exec(source)) {
    out.push(m[1] !== undefined ? m[1].replace(/\\(["\\])/g, '$1') : m[2] !== undefined ? m[2] : m[3]);
    while (/\s/.test(source[re.lastIndex] ?? 'x')) re.lastIndex++;
  }
  return out;
}

// Does the text start with a launcher word (the launchers of the layout doc)?
export const startsWithLauncher = (text) => LAUNCHER.has(programOf(tokenize(String(text).trim())[0] ?? ''));

// The first command of a shell script: "T=$(mktemp -d); mkdir -p $T/p; …" -> "mktemp".
function firstCommandName(script) {
  const first = String(script).split(/&&|\|\||[;|\n]/).map((s) => s.trim()).find(Boolean) ?? '';
  const assignment = /^[A-Za-z_][A-Za-z0-9_]*=/.test(first);
  const sub = /\$\(\s*([^\s)]+)|`\s*([^\s`]+)/.exec(first);
  if (assignment && sub) return programOf(sub[1] || sub[2]);
  const words = first.split(/\s+/).filter((w) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(w));
  return programOf(words[0] || '') || 'script';
}

const isSingleCommand = (script) => !/[;\n]|&&|\|\||\|/.test(String(script).trim());

// The tokens of an invocation after its launchers: { rest: [token], inline?: 'bash' | 'node' }, or { title } when it is decided.
function strip(tokens, depth = 0) {
  let t = [...tokens];
  if (t[0] === '&') t = t.slice(1); // PowerShell's call operator
  if (!t.length) return { rest: [] };
  const program = programOf(t[0]);
  if (POWERSHELL.has(program)) {
    let i = 1;
    let command = null;
    while (i < t.length) {
      const flag = t[i].toLowerCase();
      if (!flag.startsWith('-')) break;
      if (flag === '-executionpolicy' || flag === '-ep' || flag === '-windowstyle' || flag === '-wd' || flag === '-workingdirectory') i += 2;
      else if (flag === '-command' || flag === '-c') {
        command = t.slice(i + 1);
        break;
      } else i++; // -NoProfile, -NonInteractive, -NoLogo, -File, ...
    }
    const rest = command ?? t.slice(i);
    if (command && depth < 3) return strip(command.length === 1 ? tokenize(command[0]) : command, depth + 1);
    return strip(rest, depth + 1);
  }
  if (POSIX_SHELL.has(program) && depth < 3) {
    let i = 1;
    while (i < t.length && /^-[a-z]+$/i.test(t[i])) {
      if (/c/.test(t[i])) {
        const script = t[i + 1] ?? '';
        if (isSingleCommand(script)) return strip(tokenize(script), depth + 1);
        return { title: `inline ${program === 'sh' ? 'sh' : 'bash'}: ${firstCommandName(script)}` };
      }
      i++;
    }
    return strip(t.slice(i), depth + 1);
  }
  if (program === 'cmd' && depth < 3) {
    let i = 1;
    while (i < t.length && /^\/[a-z]$/i.test(t[i])) {
      if (/^\/[ck]$/i.test(t[i])) {
        i++;
        break;
      }
      i++;
    }
    return strip(t.length === i + 1 ? tokenize(t[i]) : t.slice(i), depth + 1);
  }
  if ((program === 'node' || program === 'npx') && depth < 3) {
    let i = 1;
    while (i < t.length && t[i].startsWith('-')) {
      if (program === 'node' && (t[i] === '-e' || t[i] === '--eval' || t[i] === '-p' || t[i] === '--print')) return { title: 'inline node script' };
      i++;
    }
    return strip(t.slice(i), depth + 1);
  }
  return { rest: t };
}

// cargo test -p core -p js --target-dir target\dev -> "cargo test core, js"; --test and a test filter follow, " · " apart.
const CARGO_VALUE_FLAGS = new Set(['--target-dir', '--manifest-path', '--features', '-F', '-j', '--jobs', '--profile', '--target', '--bin', '--example', '--bench', '--color', '--message-format', '-Z', '--config']);
function cargoTitle(tokens) {
  let i = 1;
  if (tokens[i]?.startsWith('+')) i++;
  const sub = tokens[i] && !tokens[i].startsWith('-') ? tokens[i++] : '';
  const packages = [];
  let target = '';
  let filter = '';
  let release = false;
  for (; i < tokens.length; i++) {
    const t = tokens[i];
    if (t === '--') break; // what follows belongs to the test binary
    if (t === '-p' || t === '--package') packages.push(tokens[++i] ?? '');
    else if (/^(?:-p|--package)=/.test(t)) packages.push(t.slice(t.indexOf('=') + 1));
    else if (t === '--test') target = tokens[++i] ?? '';
    else if (t.startsWith('--test=')) target = t.slice(7);
    else if (t === '--release' || t === '-r') release = true;
    else if (CARGO_VALUE_FLAGS.has(t)) i++;
    else if (t.startsWith('-')) continue; // --workspace, --all-targets, --target-dir=x ...
    else if (!filter) filter = t;
  }
  const head = ['cargo', sub, packages.filter(Boolean).join(', ')].filter(Boolean).join(' ');
  return { title: [head, target, filter].filter(Boolean).join(' · '), release };
}

// The flags of a gate that are worth showing: -Full and -Fast.
const gateFlags = (e) => tokenize(collapse(e.command || e.label)).filter((t) => /^-(?:full|fast)$/i.test(t)).join(' ');

const isGate = (e) => isGroup(e) || /^gate/i.test(e.class || '');

// The title of an entry (or of anything with a `label` and maybe a `command`). Rules, first match wins:
//   1 a gate: "gate" and its -Full / -Fast flag;  2 a producer label that is not the command: kept;  3 derived from the command;
//   4 the label cut to 80 characters. It never starts with a launcher.
export function jobTitle(e) {
  const label = collapse(e.label);
  const raw = collapse(e.command || e.label);
  if (isGate(e)) return ['gate', gateFlags(e)].filter(Boolean).join(' ');
  if (label && label !== commandKey(e) && !startsWithLauncher(label)) return cut(label);
  if (!raw) return cut(label || 'job');
  const derived = derive(raw);
  return cut(derived.title || label || 'job');
}

function derive(raw) {
  const stripped = strip(tokenize(raw));
  if (stripped.title) return { title: stripped.title };
  const t = stripped.rest;
  if (!t.length) return { title: startsWithLauncher(raw) ? 'shell command' : '' };
  const program = programOf(t[0]);
  if (program === 'cargo') return cargoTitle(t);
  // a script: its file name and the arguments that are not paths ("scripts\checks.ps1 -Machine laptop" -> "checks.ps1 -Machine laptop")
  if (SCRIPT_FILE.test(t[0]) || PATH_LIKE.test(t[0])) {
    const name = String(t[0]).split(/[\\/]/).pop();
    const args = t.slice(1);
    const own = args.includes('--') ? args.slice(0, args.indexOf('--')) : args; // what follows a bare `--` belongs to the program the script starts
    return { title: [name, ...own.filter((x) => !PATH_LIKE.test(x))].join(' ') };
  }
  // anything else is already readable (a label such as "Ghidra analysis"): left as it is
  return { title: t.join(' ') };
}

// "release" for a cargo --release run, else ''.
const releaseOf = (e) => {
  const stripped = strip(tokenize(collapse(e.command || e.label)));
  return stripped.rest?.length && programOf(stripped.rest[0]) === 'cargo' && cargoTitle(stripped.rest).release ? 'release' : '';
};

// The chips of a row, one at most: [{ text, tone }]. The most telling first: infra, failed as expected, fail-first run passed,
// fallback, -Local, retried; a cargo --release run has "release" when nothing else needs the place.
export function jobChips(e) {
  if (!Array.isArray(e.attempts)) return [];
  const badges = badgesOf(e);
  const order = ['infra', 'fail-first run passed', 'failed as expected', 'fallback', '-Local', 'retried'];
  const pick = order.map((text) => badges.find((b) => b.text === text)).find(Boolean);
  if (pick) return [pick];
  const release = releaseOf(e);
  return release ? [{ text: release, tone: '' }] : [];
}
