// GPU load: name, vendor, utilization, memory, temperature, power, encoder/decoder load. Read-only; fills `health.gpus`.
//
// NVIDIA (any OS): `nvidia-smi --query-gpu=...` (CSV), limited to 3 s and not started while a stale copy of our own query still runs (other nvidia-smi runs do not block it). On Windows
// nvidia-smi is looked up by full path (System32, Program Files\NVIDIA Corporation\NVSMI, the folder of the loaded driver
// from the nvlddmkm service): nothing is taken from PATH or the current folder. Hardware adapters of other vendors (an iGPU) are
// listed by name next to it.
// Windows without nvidia-smi output: Win32_VideoController names (PCI and ACPI hardware adapters only), plus (for a machine with
// ONE hardware adapter) the 3D engine load and the dedicated memory in use from the GPU performance counters. Only the `3D` engines are
// read: the counters of all engine types take about 2 s per query on a desktop, the 3D ones about 0.35 s; the first query
// after boot or a long idle can take 5 s (each query is limited to 3 s). With several adapters the counters cannot be matched
// to a name (they carry a LUID, the controller does not), so only names are shown. AdapterRAM is a 32-bit value that stops
// at 4 GB, so it is used only below that cap.
// macOS: `ioreg -c IOAccelerator` PerformanceStatistics. Apple Silicon (and Intel iGPUs) use unified memory: memUsed is the
// memory the GPU has allocated from the system ("Alloc system memory"), memTotal is left out. Verified on an M4 Pro; Intel and
// AMD Macs are not tried on real hardware.
// Linux: nvidia-smi if present and a card is awake, plus AMD sysfs (gpu_busy_percent, mem_info_vram_*, hwmon) and the PCI
// name from lspci when there is one; other cards (Intel, nouveau) are listed by name. A runtime-suspended card (RTD3) is not
// read (that would wake it) and is listed by vendor; BMC and virtual display adapters are skipped.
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
const SMI_PGREP = '^nvidia-smi --query-gpu=name,utilization.gpu,memory.used'; // the command line of our own query, for pgrep -f
const VIRTUAL = /^microsoft (basic|remote|hyper-v)|virtual|mirror|indirect display|parsec|vmware|virtualbox|qxl/i;
const SMI_SECONDS = 3; // a hung nvidia-smi (driver reset) must not hold the combined script
const CIM_SECONDS = 3; // time limit of each GPU counter query

export function script(osName) {
  if (osName === 'windows') {
    // nvidia-smi: started as a process that is killed after SMI_SECONDS (a driver reset can hang it) and not started while a stale
    // copy of our own query is still running (older than SMI_SECONDS: a hung one would pile up; another nvidia-smi, such as
    // `-l 1` or `dmon`, or a fresh copy from another monitor does not block the read). A nvidia-smi that survives Kill() (driver
    // call in D state) still costs the poll that started it, because it holds the stdout pipe of the script; the guard only stops
    // the next polls from starting more. Then the adapters (#vc); the GPU counters (#eng, #mem) only when nvidia-smi gave nothing
    // and there is exactly one hardware adapter. Each counter query has a time limit: the first one after boot can take seconds.
    return `
$c = @("$env:SystemRoot\\System32\\nvidia-smi.exe", "$env:ProgramFiles\\NVIDIA Corporation\\NVSMI\\nvidia-smi.exe")
$drv = (Get-ItemProperty HKLM:\\SYSTEM\\CurrentControlSet\\Services\\nvlddmkm -ErrorAction SilentlyContinue).ImagePath
if ($drv -match '^\\\\SystemRoot\\\\(.+)$') { $c += Join-Path (Split-Path (Join-Path $env:SystemRoot $Matches[1])) 'nvidia-smi.exe' }
$smi = $c | Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1
$out = @()
$stale = $false
if (Get-Process nvidia-smi -ErrorAction SilentlyContinue) { $stale = [bool](Get-CimInstance Win32_Process -Filter "Name='nvidia-smi.exe'" | Where-Object { $_.CommandLine -like '*--query-gpu=name,utilization.gpu,*' -and $_.CreationDate -lt (Get-Date).AddSeconds(-${SMI_SECONDS}) }) }
if ($smi -and -not $stale) {
$psi = New-Object Diagnostics.ProcessStartInfo
$psi.FileName = $smi
$psi.Arguments = '${SMI}'
$psi.UseShellExecute = $false
$psi.CreateNoWindow = $true
$psi.RedirectStandardOutput = $true
$psi.RedirectStandardError = $true
$p = [Diagnostics.Process]::Start($psi)
$t = $p.StandardOutput.ReadToEndAsync()
$null = $p.StandardError.ReadToEndAsync()
if ($p.WaitForExit(${SMI_SECONDS * 1000})) { $out = @($t.Result -split "\\r?\\n" | Where-Object { $_ -match ',.*,.*,' }) } else { try { $p.Kill() } catch {} }
}
if ($out.Count) {
'#smi'
$out
}
'#vc'
$vc = @(Get-CimInstance Win32_VideoController | ForEach-Object { $v = ''; if ($_.PNPDeviceID -match 'VEN_([0-9A-Fa-f]{4})') { $v = $Matches[1] }; $k = '-'; if ($_.PNPDeviceID -like 'PCI\\*' -or $_.PNPDeviceID -like 'ACPI\\*') { $k = 'HW' }; $_.Name + '|' + $v + '|' + $_.AdapterRAM + '|' + $k })
$vc
if ($out.Count -or @($vc | Where-Object { $_ -like '*|HW' }).Count -ne 1) {
return
}
'#eng'
$u = @{}
Get-CimInstance Win32_PerfFormattedData_GPUPerformanceCounters_GPUEngine -OperationTimeoutSec ${CIM_SECONDS} -Filter "Name LIKE '%engtype_3D'" | ForEach-Object { if ($_.Name -match 'luid_(0x[0-9A-Fa-f]+_0x[0-9A-Fa-f]+)_phys_[0-9]+_eng_([0-9]+)_') { $k = $Matches[1] + '|' + $Matches[2]; $u[$k] = [double]$u[$k] + [double]$_.UtilizationPercentage } }
$m = @{}
foreach ($k in $u.Keys) { $l = $k.Split('|')[0]; $m[$l] = [Math]::Max([double]$m[$l], $u[$k]) }
foreach ($l in $m.Keys) { $l + '|' + $m[$l] }
'#mem'
Get-CimInstance Win32_PerfFormattedData_GPUPerformanceCounters_GPUAdapterMemory -OperationTimeoutSec ${CIM_SECONDS} | ForEach-Object { if ($_.Name -match 'luid_(0x[0-9A-Fa-f]+_0x[0-9A-Fa-f]+)_phys') { $Matches[1] + '|' + $_.DedicatedUsage } }
`;
  }
  if (osName === 'macos') {
    return `
ioreg -r -d 1 -c IOAccelerator | grep -E '^[ |]*([+]-o |"(model|PerformanceStatistics)" =)'
`;
  }
  // nvidia-smi is not started when every NVIDIA card is runtime-suspended (RTD3: it would wake the card), nor while a copy of our
  // own query runs (pgrep -f on its command line: another nvidia-smi, such as `-l 1` or `dmon`, does not block the read; the `^`
  // keeps the `sh -c` that holds this script from matching). It gets SMI_SECONDS (killed after one more second if it ignores
  // TERM). A nvidia-smi that survives that (D state) still costs the poll that started it, because it holds the stdout pipe;
  // the guard only stops the next polls from starting more. `timeout` comes in three flavours: GNU/new BusyBox (-k), old BusyBox
  // (-t SECS), none. A suspended card is not read at all (sysfs and lspci reads wake it): it is listed by its vendor.
  return `
echo '#smi'
mm_smi() {
if timeout -k 1 1 true >/dev/null 2>&1; then timeout -k 1 ${SMI_SECONDS} nvidia-smi ${SMI} 2>/dev/null
elif command -v timeout >/dev/null 2>&1 && timeout -t 1 true >/dev/null 2>&1; then timeout -t ${SMI_SECONDS} nvidia-smi ${SMI} 2>/dev/null
else nvidia-smi ${SMI} 2>/dev/null
fi
}
nv=0; asleep=0
for d in /sys/class/drm/card[0-9]/device /sys/class/drm/card[0-9][0-9]/device; do
[ "$(cat "$d/vendor" 2>/dev/null)" = 0x10de ] || continue
nv=$((nv+1))
[ "$(cat "$d/power/runtime_status" 2>/dev/null)" = suspended ] && asleep=$((asleep+1))
done
if { [ "$nv" = 0 ] || [ "$nv" != "$asleep" ]; } && command -v nvidia-smi >/dev/null 2>&1 && ! pgrep -f '${SMI_PGREP}' >/dev/null 2>&1; then
mm_smi
fi
echo '#drm'
for d in /sys/class/drm/card[0-9]/device /sys/class/drm/card[0-9][0-9]/device; do
[ -r "$d/vendor" ] || continue
vendor=$(cat "$d/vendor" 2>/dev/null)
if [ "$(cat "$d/power/runtime_status" 2>/dev/null)" = suspended ]; then printf 'gpu|%s|||||||\\n' "$vendor"; continue; fi
slot=$(sed -n 's/^PCI_SLOT_NAME=//p' "$d/uevent" 2>/dev/null)
name=
[ -n "$slot" ] && name=$(lspci -s "$slot" 2>/dev/null | sed 's/^[^ ]* [^:]*: //' | tr -d '|' | head -n 1)
power=$(cat "$d"/hwmon/hwmon*/power1_average 2>/dev/null | head -n 1)
[ -n "$power" ] || power=$(cat "$d"/hwmon/hwmon*/power1_input 2>/dev/null | head -n 1)
printf 'gpu|%s|%s|%s|%s|%s|%s|%s|%s\\n' "$vendor" "$name" "$(cat "$d/gpu_busy_percent" 2>/dev/null)" "$(cat "$d/mem_info_vram_used" 2>/dev/null)" "$(cat "$d/mem_info_vram_total" 2>/dev/null)" "$(cat "$d"/hwmon/hwmon*/temp1_input 2>/dev/null | head -n 1)" "$power" "$(cat "$d"/hwmon/hwmon*/power1_cap 2>/dev/null | head -n 1)"
done
`;
}

// Server management controllers and virtual displays (ASPEED, Matrox, virtio, QEMU, Bochs/VirtualBox, Cirrus, VMware, VirtualBox).
const SKIP_VENDORS = new Set(['1a03', '102b', '1af4', '1b36', '1234', '1013', '15ad', '80ee']);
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
const FIELD = /^(-?\d+(\.\d+)?|\[[^\]]*\])$/; // a number, or "[N/A]" and its kind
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
    if (!name || !f.slice(-8).every((x) => FIELD.test(x))) continue;
    const mib = (s) => (number(s) === undefined ? undefined : number(s) * MIB);
    out.push(clean({ name, vendor: 'nvidia', util: pct(util), memUsed: mib(used), memTotal: mib(total), temp: number(temp), powerW: number(power), powerLimitW: number(limit), encUtil: pct(enc), decUtil: pct(dec) }));
  }
  return out.slice(0, MAX_GPUS);
}

// Windows: "name|pciVendor|AdapterRAM|HW or -" (#vc), "luid|busiest 3D engine %" (#eng), "luid|dedicated bytes" (#mem).
// Only hardware adapters count (HW: PCI\ or ACPI\ device ids, the latter for ARM SoC GPUs; ROOT\, SWD\, VMBUS\ and USB\ display
// adapters are virtual, remote or a dock); a virtual name is dropped too.
// With nvidia-smi lines, the hardware adapters of other vendors (an iGPU) follow by name only.
export function parseWindows(text) {
  const b = blocks(text);
  const smi = parseNvidiaCsv((b.smi || []).join('\n'));
  const cards = (b.vc || []).map((l) => l.split('|')).filter((p) => p.length >= 4 && p.at(-1).trim() === 'HW' && p[0].trim() && !VIRTUAL.test(p[0])).slice(0, MAX_GPUS)
    .map((p) => ({ name: p.slice(0, -3).join('|').trim(), vendor: vendorOf(p.slice(0, -3).join('|'), p.at(-3)), ram: number(p.at(-2)) }));
  if (smi.length) return [...smi, ...cards.filter((c) => c.vendor !== 'nvidia').map(({ name, vendor }) => ({ name, vendor }))].slice(0, MAX_GPUS);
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
      memUsed: vramUsed ?? stats['Alloc system memory'],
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
    if (SKIP_VENDORS.has(p[1].trim().toLowerCase().replace(/^0x0*/, ''))) continue;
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
