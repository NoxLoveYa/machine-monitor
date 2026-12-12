// Machine health: CPU load, memory, disks, power source / battery / power mode.
// Windows sends one JSON line. macOS and Linux send the raw output of a few standard tools; this file parses them.
// macOS CPU: `top -l 2 -s 1`, second sample (about 1 s longer per poll). `top -l 1` reports a first sample that is not a
// reading of the last second, and `ps -A -o %cpu` is a lifetime average per process, so neither shows the current load.

export const id = 'health';
export const title = 'Machine health';
export const os = ['windows', 'macos', 'linux'];

export function validate(options) {
  const errors = [];
  if (options.disks !== undefined && !(Array.isArray(options.disks) && options.disks.every((d) => typeof d === 'string' && d))) {
    errors.push('disks must be a list of strings (macOS/Linux: folders to measure; Windows: drive names such as "C:")');
  }
  return errors;
}

export function script(osName, options, h) {
  if (osName === 'windows') {
    return `
$i1 = (Get-CimInstance Win32_Process -Filter 'ProcessId=0').KernelModeTime
$t1 = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
$o = Get-CimInstance Win32_OperatingSystem
$cores = [Environment]::ProcessorCount
$disks = @(Get-CimInstance Win32_LogicalDisk -Filter 'DriveType=3' | ForEach-Object { @{ name = $_.DeviceID; total = [double]$_.Size; free = [double]$_.FreeSpace } })
$b = Get-CimInstance Win32_Battery | Select-Object -First 1
$battery = $null
if ($b) { $battery = @{ percent = $b.EstimatedChargeRemaining; status = $b.BatteryStatus } }
$plan = ''
$line = (powercfg /getactivescheme) -join ' '
if ($line -match '\\(([^)]+)\\)\\s*$') { $plan = $Matches[1] }
$i2 = (Get-CimInstance Win32_Process -Filter 'ProcessId=0').KernelModeTime
$t2 = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
@{ idle1 = [double]$i1; t1 = $t1; idle2 = [double]$i2; t2 = $t2; cores = $cores; memTotal = [double]$o.TotalVisibleMemorySize * 1024; memFree = [double]$o.FreePhysicalMemory * 1024; disks = $disks; battery = $battery; plan = $plan; uptimeSec = [int]((Get-Date) - $o.LastBootUpTime).TotalSeconds } | ConvertTo-Json -Compress -Depth 4
`;
  }
  const disks = (options.disks && options.disks.length ? options.disks : [osName === 'macos' ? '/System/Volumes/Data' : '/']).slice(0, 6);
  const dfLines = disks.map((d) => `df -kP ${h.pathArg(osName, d)} | tail -n 1`).join('\n');
  if (osName === 'macos') {
    return `
echo '#hw'
sysctl -n hw.memsize hw.ncpu
echo '#vm'
vm_stat
echo '#cpu'
top -l 2 -s 1 -n 0 | grep 'CPU usage'
echo '#df'
${dfLines}
echo '#batt'
pmset -g batt
echo '#pm'
pmset -g
echo '#boot'
sysctl -n kern.boottime
`;
  }
  return `
echo '#stat'
head -n 1 /proc/stat
echo '#mem'
grep -E '^(MemTotal|MemAvailable):' /proc/meminfo
echo '#nproc'
nproc
echo '#df'
${dfLines}
echo '#power'
for d in /sys/class/power_supply/*; do
[ -r "$d/type" ] || continue
echo "type=$(cat "$d/type") status=$(cat "$d/status" 2>/dev/null) capacity=$(cat "$d/capacity" 2>/dev/null) online=$(cat "$d/online" 2>/dev/null)"
done
echo '#profile'
powerprofilesctl get 2>/dev/null
echo '#uptime'
cut -d' ' -f1 /proc/uptime
`;
}

// "#name" headed blocks -> { name: [lines] }
export function blocks(text) {
  const out = {};
  let cur = null;
  for (const line of String(text).split('\n')) {
    const m = /^#(\w+)\s*$/.exec(line);
    if (m) {
      cur = m[1];
      out[cur] = [];
    } else if (cur && line.trim()) out[cur].push(line.replace(/\r$/, ''));
  }
  return out;
}

const BATTERY_STATUS = {
  1: { source: 'battery', charging: false }, 2: { source: 'ac', charging: false }, 3: { source: 'ac', charging: false },
  4: { source: 'battery', charging: false }, 5: { source: 'battery', charging: false }, 6: { source: 'ac', charging: true },
  7: { source: 'ac', charging: true }, 8: { source: 'ac', charging: true }, 9: { source: 'ac', charging: true },
};

// CPU load on Windows comes from the idle process (pid 0): its kernel time is the idle time of all cores (100 ns units).
// Asking WMI for Win32_Processor.LoadPercentage instead takes about one second per call. The load is measured between two
// polls; the first poll uses the short window between the two samples inside the script.
export function windowsCpu(j, memory) {
  const busy = (dIdle, dMs) => (dMs > 0 && j.cores ? Math.max(0, Math.min(100, 100 * (1 - dIdle / (dMs * 10000 * j.cores)))) : null);
  if (typeof j.cpu === 'number') return j.cpu;
  let pct = memory.t !== undefined && j.t2 > memory.t ? busy(j.idle2 - memory.idle, j.t2 - memory.t) : busy(j.idle2 - j.idle1, j.t2 - j.t1);
  if (typeof j.idle2 === 'number') {
    memory.idle = j.idle2;
    memory.t = j.t2;
  }
  return pct;
}

export function parseWindows(text, options = {}, memory = {}) {
  const line = String(text).split('\n').map((l) => l.trim()).find((l) => l.startsWith('{'));
  if (!line) throw new Error('no data');
  const j = JSON.parse(line);
  const wanted = Array.isArray(options.disks) && options.disks.length ? options.disks.map((d) => d.toUpperCase()) : null;
  const health = {
    cpu: { pct: windowsCpu(j, memory), cores: j.cores ?? null },
    mem: { total: j.memTotal, used: j.memTotal - j.memFree },
    disks: (j.disks || []).filter((d) => !wanted || wanted.includes(String(d.name).toUpperCase())),
    power: { source: 'ac', plan: j.plan || null, mode: j.plan || null },
    uptimeSec: j.uptimeSec ?? null,
  };
  if (j.battery) {
    const s = BATTERY_STATUS[j.battery.status] || { source: 'unknown', charging: false };
    health.power = { ...health.power, ...s, percent: j.battery.percent ?? null };
  }
  return { health };
}

function parseDf(lines) {
  // Filesystem 1024-blocks Used Available Capacity Mounted-on
  // `df -kP` gives six columns; the macOS default (-k) adds three inode columns before the mount point.
  return lines.map((l) => /^\S+\s+(\d+)\s+\d+\s+(\d+)\s+\d+%\s+(?:\d+\s+\d+\s+\d+%\s+)?(.+)$/.exec(l)).filter(Boolean)
    .map((m) => ({ name: m[3].trim(), total: Number(m[1]) * 1024, free: Number(m[2]) * 1024 }));
}

export function parseMac(text) {
  const b = blocks(text);
  const [memsize, ncpu] = (b.hw || []).map(Number);
  const vm = {};
  let pageSize = 4096;
  for (const l of b.vm || []) {
    const ps = /page size of (\d+) bytes/.exec(l);
    if (ps) pageSize = Number(ps[1]);
    const m = /^"?([^":]+)"?:\s+(\d+)\.?$/.exec(l);
    if (m) vm[m[1].trim()] = Number(m[2]);
  }
  const usedPages = (vm['Pages active'] || 0) + (vm['Pages wired down'] || 0) + (vm['Pages occupied by compressor'] || 0);
  // `top -l 2` prints two samples. The first one is not a measurement of the last second, so the last line is the one to read.
  const idle = /([\d.]+)% idle/.exec((b.cpu || []).at(-1) || '');
  const health = {
    cpu: { pct: idle ? Math.max(0, 100 - Number(idle[1])) : null, cores: ncpu || null },
    mem: { total: memsize || null, used: usedPages * pageSize },
    disks: parseDf(b.df || []),
    power: parsePmset(b.batt || [], b.pm || []),
  };
  const boot = /sec = (\d+)/.exec((b.boot || [])[0] || '');
  if (boot) health.uptimeSec = Math.max(0, Math.floor(Date.now() / 1000) - Number(boot[1]));
  return { health };
}

export function parsePmset(battLines, pmLines) {
  const power = { source: 'unknown', percent: null, charging: false, mode: null, sleepDisabled: false };
  const head = /Now drawing from '([^']+)'/.exec(battLines.join('\n'));
  if (head) power.source = /battery/i.test(head[1]) ? 'battery' : 'ac';
  const bat = /(\d+)%;\s*([^;]+)/.exec(battLines.join('\n'));
  if (bat) {
    power.percent = Number(bat[1]);
    power.charging = /^(charging|finishing)/i.test(bat[2].trim());
  }
  for (const l of pmLines) {
    let m = /^\s*powermode\s+(\d+)/.exec(l);
    if (m) power.mode = { 0: 'Automatic', 1: 'Low Power', 2: 'High Power' }[m[1]] || `Mode ${m[1]}`;
    m = /^\s*lowpowermode\s+(\d+)/.exec(l);
    if (m && m[1] === '1' && !power.mode) power.mode = 'Low Power';
    m = /^\s*SleepDisabled\s+(\d+)/.exec(l);
    if (m) power.sleepDisabled = m[1] === '1';
  }
  return power;
}

export function parseLinux(text, ctx = {}) {
  const b = blocks(text);
  const stat = /^cpu\s+(.+)$/.exec((b.stat || [])[0] || '');
  let pct = null;
  if (stat) {
    const f = stat[1].trim().split(/\s+/).map(Number);
    const idle = (f[3] || 0) + (f[4] || 0);
    const total = f.reduce((a, n) => a + n, 0);
    const mem = ctx.memory || {};
    if (mem.total !== undefined && total > mem.total) pct = (1 - (idle - mem.idle) / (total - mem.total)) * 100;
    mem.total = total;
    mem.idle = idle;
  }
  const kb = (name) => {
    const m = new RegExp(`^${name}:\\s+(\\d+)`).exec((b.mem || []).find((l) => l.startsWith(name)) || '');
    return m ? Number(m[1]) * 1024 : null;
  };
  const total = kb('MemTotal');
  const avail = kb('MemAvailable');
  const power = { source: 'ac', percent: null, charging: false, mode: (b.profile || [])[0] || null };
  for (const l of b.power || []) {
    const m = /type=(\S+) status=(\S*) capacity=(\S*) online=(\S*)/.exec(l);
    if (!m) continue;
    if (m[1] === 'Battery') {
      power.percent = m[3] === '' ? null : Number(m[3]);
      power.charging = /^charging/i.test(m[2]);
      if (/^discharging/i.test(m[2])) power.source = 'battery';
    }
  }
  return {
    health: {
      cpu: { pct, cores: Number((b.nproc || [])[0]) || null },
      mem: { total, used: total !== null && avail !== null ? total - avail : null },
      disks: parseDf(b.df || []),
      power,
      uptimeSec: Math.floor(Number((b.uptime || [])[0])) || null,
    },
  };
}

export function parse(stdout, options, ctx) {
  if (ctx.os === 'windows') return parseWindows(stdout, options, ctx.memory);
  if (ctx.os === 'macos') return parseMac(stdout);
  return parseLinux(stdout, ctx);
}
