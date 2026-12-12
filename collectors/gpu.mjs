// GPU load: name, vendor, utilization, memory, temperature, power, encoder/decoder load. Read-only; fills `health.gpus`.
//
// NVIDIA (any OS): `nvidia-smi --query-gpu=...` (CSV). On Windows nvidia-smi is looked up by full path (System32, the
// DriverStore of the DCH drivers, Program Files\NVIDIA Corporation\NVSMI): nothing is taken from PATH or the current folder.
// Windows without nvidia-smi output: Win32_VideoController names, plus (for a machine with ONE real adapter) the 3D engine
// load and the dedicated memory in use from the GPU performance counters. Only the `3D` engines are read: the counters of
// all engine types take about 2 s per query on a desktop, the 3D ones about 0.35 s. With several adapters the counters cannot
// be matched to a name (they carry a LUID, the controller does not), so only names are shown. AdapterRAM is a 32-bit value
// that stops at 4 GB, so it is used only below that cap.
// macOS: `ioreg -c IOAccelerator` PerformanceStatistics. Apple Silicon (and Intel iGPUs) use unified memory: memUsed is the
// memory the GPU holds from the system, memTotal is left out. Not tried on real hardware yet.
// Linux: nvidia-smi if present, plus AMD sysfs (gpu_busy_percent, mem_info_vram_*, hwmon) and the PCI name from lspci when
// there is one; other cards (Intel, nouveau, virtual) are listed by name.
// No GPU or no tool: no `gpus` key, not an error.

import { blocks } from './health.mjs';

export const id = 'gpu';
export const title = 'GPU';
export const os = ['windows', 'macos', 'linux'];
export const intervalMs = 5000;

const MAX_GPUS = 8;
const MIB = 1024 * 1024;
const SMI_FIELDS = 'name,utilization.gpu,memory.used,memory.total,temperature.gpu,power.draw,power.limit,utilization.encoder,utilization.decoder';
const SMI = `--query-gpu=${SMI_FIELDS} --format=csv,noheader,nounits`;
const VIRTUAL = /^microsoft (basic|remote|hyper-v)|virtual|mirror|indirect display|parsec|vmware|virtualbox|qxl/i;

export function script(osName) {
  if (osName === 'windows') {
    return `
$smi = @("$env:SystemRoot\\System32\\nvidia-smi.exe", "$env:ProgramFiles\\NVIDIA Corporation\\NVSMI\\nvidia-smi.exe") + @(Get-ChildItem "$env:SystemRoot\\System32\\DriverStore\\FileRepository\\nv*\\nvidia-smi.exe" -ErrorAction SilentlyContinue | Sort-Object LastWriteTime -Descending | ForEach-Object { $_.FullName })
$smi = $smi | Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1
$out = @()
if ($smi) { $out = @(& $smi ${SMI.split(' ').map((a) => `'${a}'`).join(' ')} 2>$null | Where-Object { $_ -match ',.*,.*,' }) }
if ($out.Count) {
'#smi'
$out
return
}
'#vc'
Get-CimInstance Win32_VideoController | ForEach-Object { $v = ''; if ($_.PNPDeviceID -match 'VEN_([0-9A-Fa-f]{4})') { $v = $Matches[1] }; $_.Name + '|' + $v + '|' + $_.AdapterRAM }
'#eng'
$u = @{}
Get-CimInstance Win32_PerfFormattedData_GPUPerformanceCounters_GPUEngine -Filter "Name LIKE '%engtype_3D'" | ForEach-Object { if ($_.Name -match 'luid_(0x[0-9A-Fa-f]+_0x[0-9A-Fa-f]+)_phys_[0-9]+_eng_([0-9]+)_') { $k = $Matches[1] + '|' + $Matches[2]; $u[$k] = [double]$u[$k] + [double]$_.UtilizationPercentage } }
$m = @{}
foreach ($k in $u.Keys) { $l = $k.Split('|')[0]; $m[$l] = [Math]::Max([double]$m[$l], $u[$k]) }
foreach ($l in $m.Keys) { $l + '|' + $m[$l] }
'#mem'
Get-CimInstance Win32_PerfFormattedData_GPUPerformanceCounters_GPUAdapterMemory | ForEach-Object { if ($_.Name -match 'luid_(0x[0-9A-Fa-f]+_0x[0-9A-Fa-f]+)_phys') { $Matches[1] + '|' + $_.DedicatedUsage } }
`;
  }
  if (osName === 'macos') {
    return `
ioreg -r -d 1 -c IOAccelerator | grep -E '^[ |]*([+]-o |"(model|PerformanceStatistics)" =)'
`;
  }
  return `
echo '#smi'
command -v nvidia-smi >/dev/null 2>&1 && nvidia-smi ${SMI} 2>/dev/null
echo '#drm'
for d in /sys/class/drm/card[0-9]/device /sys/class/drm/card[0-9][0-9]/device; do
[ -r "$d/vendor" ] || continue
slot=$(sed -n 's/^PCI_SLOT_NAME=//p' "$d/uevent" 2>/dev/null)
name=
[ -n "$slot" ] && name=$(lspci -s "$slot" 2>/dev/null | sed 's/^[^ ]* [^:]*: //' | tr -d '|' | head -n 1)
printf 'gpu|%s|%s|%s|%s|%s|%s|%s|%s\\n' "$(cat "$d/vendor" 2>/dev/null)" "$name" "$(cat "$d/gpu_busy_percent" 2>/dev/null)" "$(cat "$d/mem_info_vram_used" 2>/dev/null)" "$(cat "$d/mem_info_vram_total" 2>/dev/null)" "$(cat "$d"/hwmon/hwmon*/temp1_input 2>/dev/null | head -n 1)" "$(cat "$d"/hwmon/hwmon*/power1_average 2>/dev/null | head -n 1)" "$(cat "$d"/hwmon/hwmon*/power1_cap 2>/dev/null | head -n 1)"
done
`;
}

const VENDOR_IDS = { '10de': 'nvidia', 1002: 'amd', 1022: 'amd', 8086: 'intel', '106b': 'apple' };

export function vendorOf(name, pciId) {
  const byId = VENDOR_IDS[String(pciId || '').toLowerCase().replace(/^0x0*/, '')];
  if (byId) return byId;
  if (/nvidia|geforce|quadro|tesla|\brtx\b|\bgtx\b/i.test(name)) return 'nvidia';
  if (/\bamd\b|radeon|\bati\b/i.test(name)) return 'amd';
  if (/intel/i.test(name)) return 'intel';
  if (/apple|^m\d/i.test(name)) return 'apple';
  return 'other';
}

const number = (s) => {
  const t = String(s ?? '').trim();
  return /^-?\d+(\.\d+)?$/.test(t) ? Number(t) : undefined;
};
const pct = (s) => {
  const n = number(s);
  return n === undefined ? undefined : Math.max(0, Math.min(100, n));
};
const clean = (g) => Object.fromEntries(Object.entries(g).filter(([, v]) => v !== undefined));

// nvidia-smi CSV, one GPU per line; a field the card does not have reads "[N/A]" or "[Not Supported]". A name can hold a comma,
// so the eight numbers are taken from the end of the line.
export function parseNvidiaCsv(text) {
  const out = [];
  for (const line of String(text).split('\n')) {
    const f = line.trim().split(/,\s*/);
    if (f.length < 9) continue;
    const name = f.slice(0, f.length - 8).join(', ').trim();
    const [util, used, total, temp, power, limit, enc, dec] = f.slice(-8);
    if (!name) continue;
    const mib = (s) => (number(s) === undefined ? undefined : number(s) * MIB);
    out.push(clean({ name, vendor: 'nvidia', util: pct(util), memUsed: mib(used), memTotal: mib(total), temp: number(temp), powerW: number(power), powerLimitW: number(limit), encUtil: pct(enc), decUtil: pct(dec) }));
  }
  return out.slice(0, MAX_GPUS);
}

// Windows: "name|pciVendor|AdapterRAM" (#vc), "luid|busiest 3D engine %" (#eng), "luid|dedicated bytes" (#mem).
export function parseWindows(text) {
  const b = blocks(text);
  const smi = parseNvidiaCsv((b.smi || []).join('\n'));
  if (smi.length) return smi;
  const cards = (b.vc || []).map((l) => l.split('|')).filter((p) => p.length >= 3 && p[0].trim() && !VIRTUAL.test(p[0])).slice(0, MAX_GPUS)
    .map((p) => ({ name: p.slice(0, -2).join('|').trim(), vendor: vendorOf(p.slice(0, -2).join('|'), p.at(-2)), ram: number(p.at(-1)) }));
  const pairs = (lines) => (lines || []).map((l) => l.split('|')).filter((p) => p.length === 2 && number(p[1]) !== undefined);
  const mem = pairs(b.mem);
  const eng = new Map(pairs(b.eng).map(([luid, v]) => [luid, Number(v)]));
  const gpus = cards.map(({ name, vendor }) => ({ name, vendor }));
  if (cards.length === 1) {
    const [luid, dedicated] = mem.reduce((best, [l, v]) => (Number(v) > Number(best[1]) ? [l, v] : best), mem[0] || [undefined, 0]);
    if (luid !== undefined) {
      const g = gpus[0];
      g.util = eng.has(luid) ? pct(eng.get(luid)) : undefined;
      g.memUsed = Number(dedicated) > 0 ? Number(dedicated) : undefined;
      g.memTotal = cards[0].ram > 0 && cards[0].ram < 4293918720 ? cards[0].ram : undefined;
    }
  }
  return gpus.map(clean);
}

const quoted = /^[ |]*"([^"]+)" = (?:<?"([^"]*)"?>?|(.*))$/;

// ioreg: "+-o ClassName <...>", `"model" = "Apple M2 Pro"` and `"PerformanceStatistics" = {"Device Utilization %"=12,...}`.
export function parseMac(text) {
  const out = [];
  let cur = null;
  const finish = () => {
    if (cur) out.push(cur);
  };
  for (const line of String(text).split('\n')) {
    const head = /^[ |]*\+-o (\S+)/.exec(line);
    if (head) {
      finish();
      cur = { cls: head[1], name: undefined, stats: {} };
      continue;
    }
    if (!cur) continue;
    const m = quoted.exec(line.trimEnd());
    if (!m) continue;
    if (m[1] === 'model' && m[2]) cur.name = m[2];
    if (m[1] === 'PerformanceStatistics') {
      for (const [, k, v] of line.matchAll(/"([^"]+)"=(-?\d+(?:\.\d+)?)/g)) cur.stats[k] = Number(v);
    }
  }
  finish();
  return out.slice(0, MAX_GPUS).map(({ cls, name, stats }) => {
    const label = name || cls;
    const vramUsed = stats.vramUsedBytes;
    const vramTotal = vramUsed !== undefined && stats.vramFreeBytes !== undefined ? vramUsed + stats.vramFreeBytes : undefined;
    return clean({
      name: label,
      vendor: /^AGX/.test(cls) ? 'apple' : vendorOf(label),
      util: pct(stats['Device Utilization %']),
      memUsed: vramUsed ?? stats['In use system memory'],
      memTotal: vramTotal,
      temp: stats['Temperature(C)'],
      powerW: stats['Total Power(W)'],
    });
  });
}

// Linux: nvidia-smi CSV (#smi) and "gpu|vendor|name|busy%|vramUsed|vramTotal|temp m°C|power µW|powerCap µW" per DRM card (#drm).
export function parseLinux(text) {
  const b = blocks(text);
  const gpus = parseNvidiaCsv((b.smi || []).join('\n'));
  for (const line of b.drm || []) {
    const p = line.split('|');
    if (p[0] !== 'gpu' || p.length !== 9) continue;
    const vendor = vendorOf(p[2], p[1].trim());
    if (vendor === 'nvidia' && gpus.some((g) => g.vendor === 'nvidia')) continue;
    const milli = (s) => (number(s) === undefined ? undefined : number(s) / 1000);
    const micro = (s) => (number(s) === undefined ? undefined : number(s) / 1e6);
    gpus.push(clean({
      name: p[2].trim() || `${{ amd: 'AMD', intel: 'Intel', nvidia: 'NVIDIA' }[vendor] || 'Unknown'} GPU`,
      vendor,
      util: pct(p[3]),
      memUsed: number(p[4]),
      memTotal: number(p[5]),
      temp: milli(p[6]),
      powerW: micro(p[7]),
      powerLimitW: micro(p[8]),
    }));
  }
  return gpus.slice(0, MAX_GPUS);
}

export function parse(stdout, options, ctx) {
  const gpus = ctx.os === 'windows' ? parseWindows(stdout) : ctx.os === 'macos' ? parseMac(stdout) : parseLinux(stdout);
  return gpus.length ? { health: { gpus } } : {};
}
