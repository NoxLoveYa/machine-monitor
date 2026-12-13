// The shared process snapshot: the script that lists processes, its parser, CPU deltas and the process tree.

export const PROCS_ID = '_procs'; // not a valid collector id, so it cannot clash with one
export const PROCS_NOW = '_procsNow'; // the key of `shared` that holds the snapshot's own clock (epoch ms)

// The first line is `now=<epoch ms>`: the machine's clock when the snapshot was taken. A start time (`now` - elapsed) is only
// comparable with another time of the same clock read at that moment, not with the clock of a later part of the poll.
export function procsScript(os) {
  if (os === 'windows') {
    return `
$clock = [DateTimeOffset]::UtcNow
$now = $clock.UtcDateTime
'now=' + $clock.ToUnixTimeMilliseconds()
$inv = [Globalization.CultureInfo]::InvariantCulture
Get-CimInstance Win32_Process | ForEach-Object {
$cpu = ([double]$_.KernelModeTime + [double]$_.UserModeTime) / 1e7
$el = 0
if ($_.CreationDate) { $el = [int]($now - $_.CreationDate.ToUniversalTime()).TotalSeconds }
$cmd = ''
if ($_.CommandLine) { $cmd = $_.CommandLine -replace '[\\t\\r\\n]+', ' ' }
if ($cmd.Length -gt 1500) { $cmd = $cmd.Substring(0, 400) + ' ... ' + $cmd.Substring($cmd.Length - 1000) }
($_.ProcessId, $_.ParentProcessId, $_.Name, $cpu.ToString('0.00', $inv), $_.WorkingSetSize, $el, $_.ExecutablePath, $cmd) -join "\`t"
}
`;
  }
  // A very long command line (a Java class path can be 90 KB) keeps its start and its end, where the arguments are.
  return `echo "now=$(date +%s)000"
ps axww -o pid=,ppid=,rss=,time=,etime=,args= | awk '{ if (length($0) > 1500) print substr($0, 1, 400) " ... " substr($0, length($0) - 999); else print }'`;
}

// "[[dd-]hh:]mm:ss[.cc]" -> seconds
export function parseClock(text) {
  const m = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+(?:\.\d+)?)$/.exec(String(text).trim());
  if (!m) return null;
  return (Number(m[1] || 0) * 24 + Number(m[2] || 0)) * 3600 + Number(m[3]) * 60 + Number(m[4]);
}

export function baseName(p) {
  return String(p).split(/[\\/]/).pop();
}

function finish(p) {
  p.base = p.name.replace(/\.exe$/i, '').toLowerCase();
  return p;
}

// The machine's clock the snapshot printed (epoch ms), or undefined when the output has none.
export function parseProcsNow(text) {
  const m = /^now=(\d+)\s*$/m.exec(String(text));
  return m ? Number(m[1]) : undefined;
}

// Parses the output of procsScript(os) into [{ pid, ppid, name, base, exe, cmd, cpuSec, rssBytes, elapsedSec }].
export function parseProcs(text, os) {
  const out = [];
  for (const line of String(text).split('\n')) {
    if (!line.trim()) continue;
    if (os === 'windows') {
      const f = line.replace(/\r$/, '').split('\t');
      if (f.length < 8 || !/^\d+$/.test(f[0])) continue;
      out.push(finish({
        pid: Number(f[0]), ppid: Number(f[1]), name: f[2], exe: f[6] || '', cmd: f.slice(7).join('\t'),
        cpuSec: Number(f[3]) || 0, rssBytes: Number(f[4]) || 0, elapsedSec: Number(f[5]) || 0,
      }));
    } else {
      const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s*(.*)$/.exec(line.replace(/\r$/, ''));
      if (!m) continue;
      const args = m[6];
      const first = args.startsWith('[') ? args : args.split(/\s+/)[0];
      out.push(finish({
        pid: Number(m[1]), ppid: Number(m[2]), name: baseName(first) || first, exe: first.includes('/') ? first : '', cmd: args,
        cpuSec: parseClock(m[4]) ?? 0, rssBytes: Number(m[3]) * 1024, elapsedSec: parseClock(m[5]) ?? 0,
      }));
    }
  }
  return out;
}

// Adds cpuPct (100 = one core) from the change since the last snapshot kept in `memory`; the first sight of a process uses its lifetime average.
export function addCpu(list, memory, now) {
  const prev = memory.cpu || new Map();
  const dt = memory.at ? (now - memory.at) / 1000 : 0;
  const next = new Map();
  for (const p of list) {
    const key = `${p.pid}:${p.base}`;
    const before = prev.get(key);
    next.set(key, p.cpuSec);
    if (before !== undefined && dt > 0.5 && p.cpuSec >= before) p.cpuPct = ((p.cpuSec - before) / dt) * 100;
    else p.cpuPct = p.elapsedSec > 0 ? (p.cpuSec / p.elapsedSec) * 100 : 0;
  }
  memory.cpu = next;
  memory.at = now;
  return list;
}

// Children lookup and ancestors of a snapshot.
export function buildTree(list) {
  const byPid = new Map(list.map((p) => [p.pid, p]));
  const children = new Map();
  for (const p of list) {
    if (p.ppid === p.pid || !byPid.has(p.ppid)) continue;
    if (!children.has(p.ppid)) children.set(p.ppid, []);
    children.get(p.ppid).push(p);
  }
  const descendants = (root) => {
    const seen = new Set([root.pid]);
    const out = [];
    const stack = [...(children.get(root.pid) || [])];
    while (stack.length) {
      const p = stack.pop();
      if (seen.has(p.pid)) continue;
      seen.add(p.pid);
      out.push(p);
      stack.push(...(children.get(p.pid) || []));
    }
    return out;
  };
  const ancestors = (p, limit = 8) => {
    const out = [];
    const seen = new Set([p.pid]);
    let cur = byPid.get(p.ppid);
    while (cur && !seen.has(cur.pid) && out.length < limit) {
      // A parent that started after its child is a recycled pid, not a parent.
      if (cur.elapsedSec && p.elapsedSec && cur.elapsedSec < p.elapsedSec) break;
      out.push(cur);
      seen.add(cur.pid);
      cur = byPid.get(cur.ppid);
    }
    return out;
  };
  return { byPid, descendants, ancestors };
}

// The command lines the job policy is matched on: the process's own, then its parents' (up to POLICY_DEPTH).
const POLICY_DEPTH = 16;
export const commandChain = (tree, p) => [p, ...tree.ancestors(p, POLICY_DEPTH)].map((q) => q.cmd).filter(Boolean);
