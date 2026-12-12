import test from 'node:test';
import assert from 'node:assert/strict';
import * as gpu from '../collectors/gpu.mjs';
import { normalizeResult } from '../src/normalize.mjs';
import { helpers } from '../src/quote.mjs';
import { minify } from '../src/script.mjs';

const MIB = 1024 * 1024;

const SMI_TWO = `NVIDIA GeForce RTX 4090, 37, 5120, 24564, 61, 212.40, 450.00, 12, 3
NVIDIA RTX A2000, 0, 310, 6138, 44, [N/A], [N/A], [N/A], [N/A]
`;

test('nvidia-smi: two GPUs, numbers in MiB become bytes, [N/A] fields are left out', () => {
  const [a, b] = gpu.parseNvidiaCsv(SMI_TWO);
  assert.deepEqual(a, { name: 'NVIDIA GeForce RTX 4090', vendor: 'nvidia', util: 37, memUsed: 5120 * MIB, memTotal: 24564 * MIB, temp: 61, powerW: 212.4, powerLimitW: 450, encUtil: 12, decUtil: 3 });
  assert.deepEqual(b, { name: 'NVIDIA RTX A2000', vendor: 'nvidia', util: 0, memUsed: 310 * MIB, memTotal: 6138 * MIB, temp: 44 });
});

test('nvidia-smi: a comma in the name, errors and noise, [Not Supported] and over 8 GPUs', () => {
  assert.equal(gpu.parseNvidiaCsv('Tesla T4, Rev 2, 10, 100, 15360, 40, 30.1, 70.0, [Not Supported], [Not Supported]\n')[0].name, 'Tesla T4, Rev 2');
  assert.deepEqual(gpu.parseNvidiaCsv('NVIDIA-SMI has failed because it could not communicate with the NVIDIA driver.\nNo devices were found\n\n'), []);
  const row = 'NVIDIA Test Card, 1, 1, 2, 30, [Not Supported], [Not Supported], [N/A], [N/A]';
  const g = gpu.parseNvidiaCsv(Array(12).fill(row).join('\n'));
  assert.equal(g.length, 8);
  assert.equal(g[0].powerW, undefined);
});

const WIN_CIM = `#vc
Intel(R) UHD Graphics 770|8086|1073741824|HW
Microsoft Remote Display Adapter||0|-
#eng
0x00000000_0x0000AB12|42.5
0x00000000_0x0000AB99|0
#mem
0x00000000_0x0000AB12|268435456
0x00000000_0x0000AB99|1048576
`;

test('windows without nvidia-smi: one real adapter gets the busiest 3D engine and the dedicated memory of the LUID that holds the most', () => {
  const [g] = gpu.parseWindows(WIN_CIM);
  assert.deepEqual(g, { name: 'Intel(R) UHD Graphics 770', vendor: 'intel', util: 42.5, memUsed: 268435456, memTotal: 1073741824 });
  const capped = gpu.parseWindows(WIN_CIM.replace('1073741824', '4293918720'))[0];
  assert.equal(capped.memTotal, undefined, 'AdapterRAM stops at 4 GB: not a size');
});

test('windows without nvidia-smi: several adapters are listed by name only (a LUID cannot be matched to a name); no counters is names only', () => {
  const two = gpu.parseWindows(`#vc\nAMD Radeon(TM) Graphics|1002|536870912|HW\nAMD Radeon RX 7600M|1002|4293918720|HW\n#eng\n0x0_0x1|10\n#mem\n0x0_0x1|100\n`);
  assert.deepEqual(two, [{ name: 'AMD Radeon(TM) Graphics', vendor: 'amd' }, { name: 'AMD Radeon RX 7600M', vendor: 'amd' }]);
  assert.deepEqual(gpu.parseWindows('#vc\nOther Vendor Card||1|HW\n#eng\n#mem\n'), [{ name: 'Other Vendor Card', vendor: 'other' }]);
  assert.deepEqual(gpu.parseWindows('#vc\nOther Vendor Card||1|-\n#eng\n#mem\n'), [], 'not on the PCI bus: not a GPU, whatever its name');
});

// Captured on a laptop (RTX 5070 Ti Laptop) with the LUIDs replaced; the #vc lines carry the PCI flag the script prints now.
const LAPTOP_SMI = 'NVIDIA GeForce RTX 5070 Ti Laptop GPU, 0, 585, 12227, 45.84, 4.99, [N/A], 0, 0';
const LAPTOP_VC = 'NVIDIA GeForce RTX 5070 Ti Laptop GPU|10DE|4293918720|HW\nSudoMaker Virtual Display Adapter|||-';
const LAPTOP_CIM = `#vc\n${LAPTOP_VC}\n#eng\n0x00000000_0x0000AAA1|0\n0x00000000_0x0000BBB2|0\n#mem\n0x00000000_0x0000AAA1|622551040\n0x00000000_0x0000BBB2|0\n`;

test('windows ARM: an ACPI adapter (tag HW) is a GPU, alone and with counters; the script tags PCI and ACPI ids and no others', () => {
  const adreno = 'Qualcomm(R) Adreno(TM) X1-85 GPU||0|HW';
  assert.deepEqual(gpu.parseWindows(`#vc\n${adreno}\n`), [{ name: 'Qualcomm(R) Adreno(TM) X1-85 GPU', vendor: 'other' }]);
  assert.deepEqual(gpu.parseWindows(`#vc\n${adreno}\n#eng\n0x0_0x1|12\n#mem\n0x0_0x1|5000\n`), [{ name: 'Qualcomm(R) Adreno(TM) X1-85 GPU', vendor: 'other', util: 12, memUsed: 5000 }]);
  const win = gpu.script('windows', {}, helpers);
  assert.match(win, /PNPDeviceID -like 'PCI\\\*' -or \$_\.PNPDeviceID -like 'ACPI\\\*'/);
  assert.match(win, /\*\|HW'/);
  assert.doesNotMatch(win, /ROOT|SWD|VMBUS|USB/);
});

test('windows laptop captures: the virtual display (no vendor, no RAM) is dropped; AdapterRAM capped at 4 GB is no total', () => {
  assert.deepEqual(gpu.parseWindows(LAPTOP_CIM), [{ name: 'NVIDIA GeForce RTX 5070 Ti Laptop GPU', vendor: 'nvidia', util: 0, memUsed: 622551040 }]);
  assert.deepEqual(gpu.parseWindows(`#smi\n${LAPTOP_SMI}\n#vc\n${LAPTOP_VC}\n`), [
    { name: 'NVIDIA GeForce RTX 5070 Ti Laptop GPU', vendor: 'nvidia', util: 0, memUsed: 585 * MIB, memTotal: 12227 * MIB, temp: 45.84, powerW: 4.99, encUtil: 0, decUtil: 0 },
  ]);
});

test('windows with nvidia-smi: its lines win, CIM is not read; PCI adapters of other vendors follow by name only', () => {
  const g = gpu.parseWindows(`#smi\n${SMI_TWO}`);
  assert.equal(g.length, 2);
  assert.equal(g[0].util, 37);
  const hybrid = gpu.parseWindows(`#smi\n${LAPTOP_SMI}\n#vc\nIntel(R) Arc(TM) Graphics|8086|134217728|HW\n${LAPTOP_VC}\n`);
  assert.deepEqual(hybrid.map((x) => [x.name, x.vendor]), [['NVIDIA GeForce RTX 5070 Ti Laptop GPU', 'nvidia'], ['Intel(R) Arc(TM) Graphics', 'intel']]);
  assert.deepEqual(Object.keys(hybrid[1]), ['name', 'vendor']);
});

test('windows: nothing, or only virtual adapters, is no GPU', () => {
  assert.deepEqual(gpu.parseWindows(''), []);
  assert.deepEqual(gpu.parseWindows('#vc\nMicrosoft Basic Display Adapter||0|-\nMicrosoft Remote Display Adapter||0|-\n'), []);
  assert.deepEqual(gpu.parseWindows('#vc\nVMware SVGA 3D|15AD|134217728|HW\n'), [], 'a virtual name on the bus is dropped too');
  assert.deepEqual(gpu.parse('', {}, { os: 'windows' }), {});
});

// Captured on an M4 Pro, after the script's grep (the lines of the PerformanceStatistics dictionary kept as they are).
const MAC_APPLE = `+-o AGXAcceleratorG16X  <class AGXAcceleratorG16X, id 0x100000429, registered, matched, active, busy 0 (341 ms), retain 47>
      "PerformanceStatistics" = {"In use system memory (driver)"=0,"Alloc system memory"=1096646656,"Tiler Utilization %"=0,"recoveryCount"=0,"lastRecoveryTime"=0,"Renderer Utilization %"=0,"TiledSceneBytes"=0,"Device Utilization %"=0,"SplitSceneCount"=0,"Allocated PB Size"=31457280,"In use system memory"=14532608}
      "model" = "Apple M4 Pro"
`;
// UNVERIFIED: written after the PerformanceStatistics keys of the AMD drivers, not captured on a real Intel Mac.
const MAC_AMD = `+-o AMDRadeonX6000_AMDRadeonRDNA2  <class AMDRadeonX6000_AMDRadeonRDNA2, id 0x100000412, registered>
    "model" = <"AMD Radeon Pro 5600M">
    "PerformanceStatistics" = {"Device Utilization %"=7,"vramUsedBytes"=1073741824,"vramFreeBytes"=7516192768,"Temperature(C)"=58,"Total Power(W)"=21}
`;

test('macOS: Apple Silicon uses unified memory (what the GPU has allocated, no total), a discrete AMD GPU has VRAM, temperature and power', () => {
  const [a] = gpu.parseMac(MAC_APPLE);
  assert.deepEqual(a, { name: 'Apple M4 Pro', vendor: 'apple', util: 0, memUsed: 1096646656 });
  const [b] = gpu.parseMac(MAC_AMD);
  assert.deepEqual(b, { name: 'AMD Radeon Pro 5600M', vendor: 'amd', util: 7, memUsed: 1073741824, memTotal: 8589934592, temp: 58, powerW: 21 });
  const both = gpu.parse(MAC_AMD + MAC_APPLE, {}, { os: 'macos' }).health.gpus;
  assert.deepEqual(both.map((g) => g.vendor), ['amd', 'apple']);
});

test('macOS: no model falls back to the class name; empty output is no GPU', () => {
  const [g] = gpu.parseMac('+-o AGXAcceleratorG13G  <class AGXAcceleratorG13G, id 0x1>\n    "PerformanceStatistics" = {"Device Utilization %"=3}\n');
  assert.deepEqual(g, { name: 'AGXAcceleratorG13G', vendor: 'apple', util: 3 });
  assert.deepEqual(gpu.parseMac(''), []);
});

const LINUX = `#smi
#drm
gpu|0x1002|Advanced Micro Devices, Inc. [AMD/ATI] Navi 22 [Radeon RX 6700 XT]|64|3221225472|12868124672|57000|98000000|186000000
gpu|0x8086|||||||
`;

test('linux: AMD sysfs values are converted (m°C, µW); a card without a name or counters is listed by vendor', () => {
  const [a, b] = gpu.parseLinux(LINUX);
  assert.deepEqual(a, { name: 'Advanced Micro Devices, Inc. [AMD/ATI] Navi 22 [Radeon RX 6700 XT]', vendor: 'amd', util: 64, memUsed: 3221225472, memTotal: 12868124672, temp: 57, powerW: 98, powerLimitW: 186 });
  assert.deepEqual(b, { name: 'Intel GPU', vendor: 'intel' });
});

test('linux: nvidia-smi and the DRM entry of the same NVIDIA card are one GPU; an iGPU next to it stays', () => {
  const text = `#smi\n${SMI_TWO}#drm\ngpu|0x10de|NVIDIA Corporation AD102 [GeForce RTX 4090]||||||\ngpu|0x8086|Intel Corporation Raptor Lake-S GT1 [UHD Graphics 770]||||||\n`;
  const g = gpu.parseLinux(text);
  assert.deepEqual(g.map((x) => x.vendor), ['nvidia', 'nvidia', 'intel']);
  // without nvidia-smi (nouveau, no tool) the DRM card is shown by name
  assert.deepEqual(gpu.parseLinux('#smi\n#drm\ngpu|0x10de|NVIDIA Corporation GA106||||||\n'), [{ name: 'NVIDIA Corporation GA106', vendor: 'nvidia' }]);
  assert.deepEqual(gpu.parse('#smi\n#drm\n', {}, { os: 'linux' }), {});
  assert.deepEqual(gpu.parse('', {}, { os: 'linux' }), {});
});

test('linux: BMC and virtual display adapters are not GPUs', () => {
  const text = '#smi\n#drm\ngpu|0x1a03|ASPEED Technology, Inc. ASPEED Graphics Family||||||\ngpu|0x1234|Bochs||||||\ngpu|0x1af4|Virtio GPU||||||\ngpu|0x15ad|VMware SVGA II||||||\ngpu|0x8086|||||||\n';
  assert.deepEqual(gpu.parseLinux(text), [{ name: 'Intel GPU', vendor: 'intel' }]);
});

test('linux: a suspended card (printed with no name and no values) is listed by vendor', () => {
  assert.deepEqual(gpu.parseLinux('#smi\n#drm\ngpu|0x10de|||||||\n'), [{ name: 'NVIDIA GPU', vendor: 'nvidia' }]);
});

test('nvidia-smi: a line whose last eight fields are not numbers or [..] is skipped', () => {
  assert.deepEqual(gpu.parseNvidiaCsv('Failed to initialize NVML: a, b, c, d, e, f, g, h, i, j\n'), []);
  assert.equal(gpu.parseNvidiaCsv(`${LAPTOP_SMI}\n`).length, 1);
});

test('result: health.gpus only when there is a GPU', () => {
  assert.equal(gpu.parse(`#smi\n${SMI_TWO}`, {}, { os: 'linux' }).health.gpus.length, 2);
});

test('normalize: ranges, vendor, name length, the 8 GPU limit; an empty list leaves no key', () => {
  const clean = normalizeResult({
    health: {
      gpus: [
        { name: 'x'.repeat(200), vendor: 'matrox', util: 101, memUsed: -1, memTotal: 1e16, temp: 500, powerW: Infinity, powerLimitW: NaN, encUtil: '5', decUtil: 100 },
        { name: 'Card', vendor: 'amd', util: 0, memUsed: 1e9, memTotal: 2e9, temp: -5, powerW: 10.5, powerLimitW: 20, encUtil: 1, decUtil: 2 },
        null,
        { vendor: 'intel' },
      ],
    },
  }).health.gpus;
  assert.equal(clean.length, 3);
  assert.equal(clean[0].name.length, 80);
  assert.equal(clean[0].vendor, 'other');
  for (const k of ['util', 'memUsed', 'memTotal', 'temp', 'powerW', 'powerLimitW', 'encUtil']) assert.equal(clean[0][k], undefined, k);
  assert.equal(clean[0].decUtil, 100);
  assert.deepEqual(JSON.parse(JSON.stringify(clean[1])), { name: 'Card', vendor: 'amd', util: 0, memUsed: 1e9, memTotal: 2e9, temp: -5, powerW: 10.5, powerLimitW: 20, encUtil: 1, decUtil: 2 });
  assert.equal(clean[2].name, 'GPU');
  assert.equal(normalizeResult({ health: { gpus: Array(20).fill({ name: 'g' }) } }).health.gpus.length, 8);
  assert.equal('gpus' in normalizeResult({ health: { gpus: [] } }).health, false);
  assert.equal('gpus' in normalizeResult({ health: { gpus: 'no' } }).health, false);
});

test('scripts: fixed text with no option in it, minifier-safe, no exit on Windows, the interval is 5 s', () => {
  assert.equal(gpu.intervalMs, 5000);
  for (const os of gpu.os) {
    const text = gpu.script(os, { path: 'ignored' }, helpers);
    assert.equal(text, gpu.script(os, {}, helpers));
    assert.ok(text.length > 40);
    assert.doesNotMatch(text, /ignored/);
    assert.ok(minify(text).split('\n').every((l) => !l.startsWith('#')), `${os}: a line that starts with # would be dropped`);
  }
  const win = gpu.script('windows', {}, helpers);
  assert.doesNotMatch(win, /\bexit\b/);
  assert.match(win, /^return$/m);
  assert.match(win, /nvidia-smi\.exe/);
  assert.doesNotMatch(win, /Get-Command|\$env:Path/i, 'no PATH lookup');
  assert.doesNotMatch(win, /FileRepository|Sort-Object LastWriteTime/, 'the driver folder comes from the loaded driver, not the newest file');
  assert.match(win, /Services\\nvlddmkm/);
  assert.match(win, /WaitForExit\(3000\)/);
  assert.match(win, /Get-Process nvidia-smi[^\n]*\n?[^\n]*Get-CimInstance Win32_Process -Filter "Name='nvidia-smi\.exe'"/);
  assert.match(win, /CommandLine -like '\*--query-gpu=name,utilization\.gpu,\*' -and \$_\.CreationDate -lt \(Get-Date\)\.AddSeconds\(-3\)/);
  assert.match(gpu.script('macos', {}, helpers), /ioreg -r -d 1 -c IOAccelerator/);
  const linux = gpu.script('linux', {}, helpers);
  assert.match(linux, /timeout -k 1 3 nvidia-smi --query-gpu=name,utilization\.gpu/);
  assert.match(linux, /timeout -t 3 nvidia-smi --query-gpu=name,utilization\.gpu/, 'old BusyBox: timeout -t SECS');
  assert.match(linux, /timeout -t 1 true/);
  assert.match(linux, /pgrep -f '\^nvidia-smi --query-gpu=name,utilization\.gpu,memory\.used'/);
  assert.doesNotMatch(linux, /pgrep -x/);
  assert.match(linux, /runtime_status/);
  assert.match(linux, /power1_average[^\n]*\n[^\n]*power1_input/, 'power1_input when there is no power1_average');
});
