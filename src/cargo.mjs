// What a cargo job is doing, read from the command lines of its process tree: the cargo command, the crates the running rustc
// processes build, the linker, build scripts and test binaries. Pure functions over the shared process snapshot.

import { stat } from './jobinfo.mjs';

// Splits a command line into arguments: "double quoted", 'single quoted' and plain words (enough for rustc and cargo).
export function splitArgs(cmd) {
  const out = [];
  for (const m of String(cmd).matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)) out.push(m[1] ?? m[2] ?? m[3]);
  return out;
}

// The value of `--name VALUE` or `--name=VALUE`.
function option(args, name) {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === name) return args[i + 1];
    if (args[i].startsWith(`${name}=`)) return args[i].slice(name.length + 1);
  }
  return undefined;
}

// `-C key=value` or `-Ckey=value`, last one wins (rustc takes the last).
function codegen(args, key) {
  let found;
  for (let i = 0; i < args.length; i++) {
    const m = new RegExp(`^-C${key}=(.*)$`).exec(args[i]);
    if (m) found = m[1];
    else if (args[i] === '-C' && args[i + 1]?.startsWith(`${key}=`)) found = args[i + 1].slice(key.length + 1);
  }
  return found;
}

// Forward slashes, and no Windows verbatim prefix (rustc is given `\\?\C:\...` paths by cargo).
const slash = (p) => String(p).replace(/\\/g, '/').replace(/^\/\/\?\//, '');

// "<...>/target/<profile>/deps" -> { profileDir, profile, targetDir }. A target triple folder (x86_64-unknown-linux-gnu) is part of the target dir.
export function profileOfOutDir(outDir) {
  const parts = slash(outDir).replace(/\/+$/, '').split('/');
  // Older cargo: <profile>/deps. Newer cargo (the build-dir layout with one folder per unit): <profile>/build/<package>/<hash>/out.
  let end = parts.length - 1;
  if (parts[end] === 'out' && /^[0-9a-f]{8,}$/i.test(parts[end - 1] || '') && parts[end - 3] === 'build') end -= 3;
  else if (parts[end] !== 'deps') return null;
  if (end < 2) return null;
  const profile = parts[end - 1];
  const profileDir = parts.slice(0, end).join('/');
  let targetParts = parts.slice(0, end - 1);
  if (/^[a-z0-9_]+-[a-z0-9_]+(-[a-z0-9_.]+)+$/i.test(targetParts[targetParts.length - 1] || '')) targetParts = targetParts.slice(0, -1);
  return { profile, profileDir, targetDir: targetParts.join('/') };
}

// The process snapshot keeps only the start and the end of a very long command line, and `--out-dir` is often in the cut part. The
// end holds `-L dependency=<profile>/deps` and `--extern name=<profile>/deps/lib<name>-<hash>.rlib`: any path in a `deps` folder or in a
// unit folder (`<profile>/build/<package>/<hash>/...`) names the profile folder too.
function profileFromPaths(args) {
  for (const a of args) {
    const p = slash(a.includes('=') ? a.slice(a.lastIndexOf('=') + 1) : a);
    // Only a whole path counts: the end of a cut command line can start in the middle of one ("rget/dev/debug/deps").
    if (!/^(?:[A-Za-z]:)?\//.test(p)) continue;
    const m = /^(.*?)\/(?:deps\/|build\/[^/]+\/[0-9a-f]{8,}\/)/i.exec(p);
    if (m && m[1].includes('/')) {
      const found = profileOfOutDir(`${m[1]}/deps`);
      if (found) return found;
    }
  }
  return null;
}

// A rustc command line -> { crate, types, edition, optLevel, debuginfo, test, profile, profileDir, targetDir, target, buildScript, tool }.
export function parseRustc(cmd, name = 'rustc') {
  const args = splitArgs(cmd);
  const crate = option(args, '--crate-name');
  const types = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--crate-type' && args[i + 1]) types.push(args[i + 1]);
    else if (args[i].startsWith('--crate-type=')) types.push(args[i].slice(13));
  }
  const outDir = option(args, '--out-dir');
  return {
    tool: name,
    crate: crate || undefined,
    types,
    edition: option(args, '--edition'),
    optLevel: codegen(args, 'opt-level'),
    debuginfo: codegen(args, 'debuginfo'),
    test: args.includes('--test'),
    target: option(args, '--target'),
    buildScript: crate === 'build_script_build' || /^build_script_/.test(crate || ''),
    ...((outDir && profileOfOutDir(outDir)) || profileFromPaths(args) || {}),
  };
}

// "cargo +nightly test -p a -p b --release --target-dir X -- --nocapture" -> the parts that say what is built.
export function parseCargo(cmd) {
  const args = splitArgs(cmd).slice(1);
  if (args[0]?.startsWith('+')) args.shift();
  const sub = args.find((a) => !a.startsWith('-')) || undefined;
  const end = args.indexOf('--');
  const own = end >= 0 ? args.slice(0, end) : args;
  const packages = [];
  const flags = [];
  let skipped = false;
  for (let i = 0; i < own.length; i++) {
    const a = own[i];
    if (!skipped && a === sub) {
      skipped = true;
      continue;
    }
    if (a === '-p' || a === '--package') packages.push(own[++i]);
    else if (a.startsWith('--package=')) packages.push(a.slice(10));
    else if (['--target-dir', '--manifest-path', '--profile', '--target', '--features', '-F', '--bin', '--test', '--example', '-j', '--jobs'].includes(a)) flags.push(`${a} ${own[++i] ?? ''}`.trim());
    else flags.push(a);
  }
  const release = own.includes('--release') || own.includes('-r');
  const profile = option(own, '--profile') || (release ? 'release' : undefined);
  return {
    sub,
    packages,
    flags,
    release,
    profile,
    targetDir: option(own, '--target-dir'),
    manifest: option(own, '--manifest-path'),
    extra: end >= 0 ? args.slice(end + 1).join(' ') : '',
    workspace: own.includes('--workspace') || own.includes('--all'),
  };
}

const LINKERS = new Set(['link', 'lld-link', 'ld', 'ld.lld', 'lld', 'rust-lld', 'cc', 'clang', 'gcc', 'g++', 'collect2', 'ld64', 'mold', 'wasm-ld', 'ld.gold']);
const RUSTC_TOOLS = new Set(['rustc', 'clippy-driver', 'rustdoc', 'rustfmt']);
const BUILD_SCRIPT = /[\\/]build[\\/][^\\/]+[\\/](?:[^\\/]+[\\/])?build[-_]script[-_]build/i;
const TEST_BINARY = /[\\/]deps[\\/]([^\\/]+?)-[0-9a-f]{16}(?:\.exe)?$/i;

// Sorts the processes below a job into compiler, linker, build script and test binary.
export function classify(members) {
  const rustc = [];
  const linkers = [];
  const buildScripts = [];
  const tests = [];
  for (const p of members) {
    const exe = p.exe || '';
    if (RUSTC_TOOLS.has(p.base)) rustc.push({ p, ...parseRustc(p.cmd, p.base) });
    else if (LINKERS.has(p.base)) linkers.push(p);
    else if (BUILD_SCRIPT.test(exe) || BUILD_SCRIPT.test(p.cmd.split(/\s/)[0] || '')) buildScripts.push(p);
    else if (TEST_BINARY.test(exe)) tests.push({ p, name: TEST_BINARY.exec(exe)[1] });
  }
  rustc.sort((a, b) => b.p.elapsedSec - a.p.elapsedSec);
  return { rustc, linkers, buildScripts, tests };
}

const crateLabel = (r) => {
  const kind = r.test ? 'test' : r.buildScript ? 'build script' : r.types.join('+') || undefined;
  const opt = r.optLevel !== undefined ? `opt ${r.optLevel}` : undefined;
  return [r.crate || r.tool, kind, r.edition && `ed. ${r.edition}`, opt].filter(Boolean).join(' · ');
};

// The cargo-specific stats and sections of a job, or null when the tree has no cargo or rustc in it.
// root: the job's main process; members: its descendants.
export function cargoFacts(root, members) {
  const isCargo = root.base === 'cargo';
  const c = classify(members);
  if (!isCargo && !c.rustc.length) return null;
  // The job's own process may be a script or a test driver that runs cargo: the oldest cargo below it is the one that was started.
  const cargoProc = isCargo ? root : [...members].filter((p) => p.base === 'cargo').sort((a, b) => b.elapsedSec - a.elapsedSec)[0];
  const cmd = cargoProc ? parseCargo(cargoProc.cmd) : null;
  const stats = [];
  const sections = [];
  if (cmd) {
    stats.push(stat('Cargo command', [cmd.sub, ...cmd.packages.map((p) => `-p ${p}`), ...cmd.flags].filter(Boolean).join(' ') || 'cargo', 'code'));
    if (cmd.extra) stats.push(stat('Arguments to the binary', cmd.extra, 'code'));
  }
  const first = c.rustc.find((r) => r.profile);
  const profile = first?.profile || cmd?.profile;
  if (profile) stats.push(stat('Profile', [profile, first?.optLevel !== undefined && `opt-level ${first.optLevel}`, first?.debuginfo !== undefined && `debuginfo ${first.debuginfo}`].filter(Boolean).join(' · ')));
  else if (first?.optLevel !== undefined) stats.push(stat('Optimization', `opt-level ${first.optLevel}${first.debuginfo !== undefined ? ` · debuginfo ${first.debuginfo}` : ''}`));
  if (first?.targetDir || cmd?.targetDir) stats.push(stat('Target dir', first?.targetDir || cmd.targetDir, 'code'));
  if (cmd?.manifest) stats.push(stat('Manifest', cmd.manifest, 'code'));
  stats.push(stat('rustc running', c.rustc.length, 'number'));
  stats.push(stat('Linker', c.linkers.length ? c.linkers.map((l) => l.name).join(', ') : 'not running'));
  stats.push(stat('Build scripts running', c.buildScripts.length, 'number'));
  stats.push(stat('Test binaries running', c.tests.length, 'number'));
  if (c.rustc.length) {
    sections.push({
      title: `Compiling now (${c.rustc.length} rustc in parallel, longest first)`,
      items: c.rustc.slice(0, 12).map((r) => ({ label: crateLabel(r), value: r.p.elapsedSec, kind: 'duration' })),
    });
  }
  if (c.tests.length) sections.push({ title: 'Running tests', items: c.tests.slice(0, 12).map((t) => ({ label: t.name, value: t.p.elapsedSec, kind: 'duration' })) });
  if (c.buildScripts.length) sections.push({ title: 'Build scripts', items: c.buildScripts.slice(0, 8).map((p) => ({ label: p.exe ? p.exe.split(/[\\/]/).slice(-2, -1)[0] : p.name, value: p.elapsedSec, kind: 'duration' })) });
  return { stats, sections, cargo: cmd, profile, profileDir: first?.profileDir, rustcCount: c.rustc.length };
}

// The units cargo rebuilt in the target dir since `elapsedSec` seconds ago, from the age buckets the script prints:
// "<bucket>:<count> ..." where a bucket is 10 s of age. A unit is a folder in .fingerprint (or build/<pkg>/<hash>/fingerprint) that cargo writes when it
// builds the unit; a unit that was fresh (up to date) is not touched, so this counts what was rebuilt, not all units.
export const BUCKET_SEC = 10;
// The script lists at most this many buckets per profile folder (the last 500 x 10 s); a build older than that counts only these.
export const MAX_BUCKETS = 500;
export function unitsSince(buckets, elapsedSec) {
  const limit = Math.floor((elapsedSec + 5) / BUCKET_SEC);
  let n = 0;
  for (const [age, count] of buckets) if (age <= limit) n += count;
  return n;
}

// "12:3 40:1 ..." -> Map(bucket -> count)
export function parseBuckets(text) {
  const out = new Map();
  for (const m of String(text).matchAll(/(\d+):(\d+)/g)) out.set(Number(m[1]), Number(m[2]));
  return out;
}

export const sameDir = (a, b) => slash(a).replace(/\/+$/, '').toLowerCase() === slash(b).replace(/\/+$/, '').toLowerCase();
