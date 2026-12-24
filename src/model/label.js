// Readable titles for jobs (docs/ux-redesign/layout.md, "Job titles"). Pure: no DOM, no clock. The producer's label is often the whole
// command line ("powershell -NoProfile -File scripts\tests\queue.test.ps1"); the title keeps what tells jobs apart ("queue.test.ps1")
// and drops the launcher. The full command stays in the job pane.
//   jobTitle(e)   the title of a row, a pane heading, an alert and a palette result
//   jobChips(e)   the one chip a row may carry

import { badgesOf, commandKey, isGroup, waitReasons } from './journal-model.js';

const TITLE_MAX = 80;
const cut = (text, n = TITLE_MAX) => (text.length > n ? `${text.slice(0, n - 1)}…` : text);
const collapse = (text) => String(text ?? '').replace(/[\u0000-\u001f\u007f\s]+/g, ' ').trim();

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

// PowerShell's call operator and a script block: "& { cargo test -p x }" -> ['cargo', 'test', '-p', 'x'].
function unblock(tokens) {
  let t = [...tokens];
  if (t[0] === '&') t = t.slice(1);
  if (t[0]?.startsWith('{')) {
    t[0] = t[0].slice(1);
    if (t.at(-1)?.endsWith('}')) t[t.length - 1] = t.at(-1).slice(0, -1);
  }
  return t.filter((x) => x !== '');
}

// The flags of `node` that take the next token as their value (written without "=").
const NODE_VALUE_FLAGS = new Set(['--test-timeout', '--test-name-pattern', '--test-skip-pattern', '--test-reporter', '--test-reporter-destination', '--test-concurrency', '--test-shard', '--import', '--require', '-r', '--loader', '--experimental-loader', '--env-file', '--conditions', '-C', '--input-type', '--stack-size']);
const baseName = (path) => String(path).replace(/[\\/]+$/, '').split(/[\\/]/).pop() || String(path);

// The tokens of an invocation after its launchers: { rest: [token], inline?: 'bash' | 'node' }, or { title } when it is decided.
function strip(tokens, depth = 0) {
  const t = unblock(tokens);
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
    let testRun = false;
    while (i < t.length && t[i].startsWith('-')) {
      if (program === 'node' && (t[i] === '-e' || t[i] === '--eval' || t[i] === '-p' || t[i] === '--print')) return { title: 'inline node script' };
      if (t[i] === '--test') testRun = true;
      i += program === 'node' && NODE_VALUE_FLAGS.has(t[i]) ? 2 : 1;
    }
    if (testRun) {
      // the test runner: what follows are the test files, the first one names the job and the others are counted
      const files = t.slice(i).filter((x) => !x.startsWith('-'));
      return { title: files.length ? `${baseName(files[0])}${files.length > 1 ? ` +${files.length - 1}` : ''}` : 'node --test' };
    }
    return strip(t.slice(i), depth + 1);
  }
  return { rest: t };
}

// cargo test -p core -p js --target-dir target\dev -> "cargo test core, js"; --test and a test name follow, " · " apart; several test
// names are the first and a count ("resolve_a +1"). What follows `--` belongs to the test binary: its flags and their values are skipped.
const CARGO_VALUE_FLAGS = new Set(['--target-dir', '--manifest-path', '--features', '-F', '-j', '--jobs', '--profile', '--target', '--bin', '--example', '--bench', '--color', '--message-format', '-Z', '--config']);
const HARNESS_VALUE_FLAGS = new Set(['--test-threads', '--skip', '--format', '--color', '--logfile', '--shuffle-seed', '--report-time', '--ensure-time', '-Z']);
function cargoTitle(tokens) {
  let i = 1;
  if (tokens[i]?.startsWith('+')) i++;
  const sub = tokens[i] && !tokens[i].startsWith('-') ? tokens[i++] : '';
  const packages = [];
  const names = [];
  let target = '';
  let release = false;
  for (; i < tokens.length; i++) {
    const t = tokens[i];
    if (t === '--') {
      for (i++; i < tokens.length; i++) {
        if (!tokens[i].startsWith('-')) names.push(tokens[i]);
        else if (HARNESS_VALUE_FLAGS.has(tokens[i])) i++;
      }
      break;
    }
    if (t === '-p' || t === '--package') packages.push(tokens[++i] ?? '');
    else if (/^(?:-p|--package)=/.test(t)) packages.push(t.slice(t.indexOf('=') + 1));
    else if (t === '--test') target = tokens[++i] ?? '';
    else if (t.startsWith('--test=')) target = t.slice(7);
    else if (t === '--release' || t === '-r') release = true;
    else if (CARGO_VALUE_FLAGS.has(t)) i++;
    else if (t.startsWith('-')) continue; // --workspace, --all-targets, --target-dir=x ...
    else names.push(t); // a filter before `--` is a test name too (it comes first)
  }
  const head = ['cargo', sub, packages.filter(Boolean).join(', ')].filter(Boolean).join(' ');
  const name = names.length ? `${names[0]}${names.length > 1 ? ` +${names.length - 1}` : ''}` : '';
  return { title: [head, target, name].filter(Boolean).join(' · '), release };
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
  // A label that is the start of the command (the producer cut it to its first words) is the command: derived like it, so that the jobs of
  // one command have one kind of title.
  if (label && label !== commandKey(e) && !raw.startsWith(label) && !startsWithLauncher(label)) return cut(label);
  if (!raw) return cut(label || 'job');
  return cut(collapse(describe(raw).title) || 'job');
}

// Scripts that wrap another command: when one starts a known program, the title is that command's and the script is a chip ("on-test-desktop.ps1"
// -> "test desktop"); a script that only passes the command on (the job queue's) has no chip.
const WRAPPED = new Set(['cargo', ...LAUNCHER]);
const SILENT_WRAPPERS = new Set(['job', 'remote']);
const wrapperChip = (name) => {
  const base = name.replace(/\.[^.]+$/, '').replace(/^on-/i, '').replace(/[-_]+/g, ' ').trim().toLowerCase();
  return SILENT_WRAPPERS.has(base) ? '' : base;
};

// -> { title, release?, wrapper? } of a command line: what a row says, and what a chip may say.
function describe(raw, depth = 0) {
  return describeTokens(strip(tokenize(raw)), raw, depth);
}

function describeTokens(stripped, raw, depth) {
  if (stripped.title) return { title: stripped.title };
  const t = stripped.rest;
  if (!t.length) return { title: startsWithLauncher(raw) ? 'shell command' : '' };
  const program = programOf(t[0]);
  if (program === 'cargo') return cargoTitle(t);
  // a script: its file name and the arguments that are not paths ("scripts\checks.ps1 -Machine laptop" -> "checks.ps1 -Machine laptop")
  if (SCRIPT_FILE.test(t[0]) || PATH_LIKE.test(t[0])) {
    const name = String(t[0]).split(/[\\/]/).pop();
    const args = t.slice(1);
    const dash = args.indexOf('--');
    // a script that starts a known program, or passes a command on after a bare `--`: the command is the job
    const at = WRAPPED.has(programOf(args[0] ?? '')) ? 0 : dash >= 0 && args[dash + 1] && !args[dash + 1].startsWith('-') ? dash + 1 : -1;
    if (at >= 0 && depth < 3) {
      const inner = describe(args.slice(at).join(' '), depth + 1);
      if (inner.title && inner.title !== 'shell command') return { ...inner, wrapper: wrapperChip(name) || inner.wrapper || '' };
    }
    const own = dash >= 0 ? args.slice(0, dash) : args; // what follows a bare `--` belongs to the program the script starts
    return { title: [name, ...own.filter((x) => !PATH_LIKE.test(x))].join(' ') };
  }
  // anything else is already readable (a label such as "Ghidra analysis"): left as it is
  return { title: t.join(' ') };
}

// The short why of a row's sub-line: a placement word (fastest free, pinned, only machine, fallback, -Local) for a job that has a
// machine, the wait's reason kind (held, full, exclusive, unreachable) for one that waits. The scheduler's own sentence is for the pane.
const PLACEMENT_WORDS = { fastest: 'fastest free', pinned: 'pinned', only: 'only machine', fixed: 'only machine', fallback: 'fallback', owner: '-Local' };
export function shortWhy(e, waiting = false) {
  if (waiting) {
    const kind = waitReasons(e, (id) => id).kinds[0];
    return kind && kind !== 'other' ? kind : '';
  }
  return PLACEMENT_WORDS[e.placement?.kind] ?? '';
}

// The chips of a row, one at most: [{ text, tone }]. The most telling first: infra, failed as expected, fail-first run passed,
// fallback, -Local, retried; then the script that wraps the command ("test desktop"), then a cargo --release run.
export function jobChips(e) {
  if (!Array.isArray(e.attempts)) return [];
  const badges = badgesOf(e);
  const order = ['infra', 'fail-first run passed', 'failed as expected', 'fallback', '-Local', 'retried'];
  const pick = order.map((text) => badges.find((b) => b.text === text)).find(Boolean);
  if (pick) return [pick];
  const d = describe(collapse(e.command || e.label));
  if (d.wrapper) return [{ text: d.wrapper, tone: '' }];
  return d.release ? [{ text: 'release', tone: '' }] : [];
}
