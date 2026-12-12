import test from 'node:test';
import assert from 'node:assert/strict';
import * as health from '../collectors/health.mjs';
import { helpers } from '../src/quote.mjs';

const WINDOWS_JSON = '{"cpu":23,"cores":8,"memTotal":17179869184,"memFree":6442450944,"disks":[{"name":"C:","total":511000000000,"free":212000000000},{"name":"D:","total":1000000000000,"free":900000000000}],"battery":{"percent":76,"status":1},"plan":"Balanced","uptimeSec":3600}';

test('windows: JSON line becomes health, battery status 1 is discharging', () => {
  const { health: h } = health.parse(`noise\r\n${WINDOWS_JSON}\r\n`, {}, { os: 'windows' });
  assert.equal(h.cpu.pct, 23);
  assert.equal(h.cpu.cores, 8);
  assert.equal(h.mem.used, 17179869184 - 6442450944);
  assert.equal(h.disks.length, 2);
  assert.deepEqual({ ...h.power }, { source: 'battery', charging: false, plan: 'Balanced', mode: 'Balanced', percent: 76 });
});

test('windows: no battery means AC; the disks option filters drives; status 6 is charging on AC', () => {
  const desk = JSON.parse(WINDOWS_JSON);
  desk.battery = null;
  assert.equal(health.parseWindows(JSON.stringify(desk)).health.power.source, 'ac');
  assert.deepEqual(health.parseWindows(WINDOWS_JSON, { disks: ['d:'] }).health.disks.map((d) => d.name), ['D:']);
  desk.battery = { percent: 40, status: 6 };
  const p = health.parseWindows(JSON.stringify(desk)).health.power;
  assert.equal(p.source, 'ac');
  assert.equal(p.charging, true);
});

test('windows: CPU load comes from the idle-process time, over the poll interval once there is a previous poll', () => {
  // 4 cores; idle time counts in 100 ns units. Window inside the script: 200 ms with 6e6 idle units of 8e6 possible = 25% busy.
  const sample = (idle1, t1, idle2, t2) => JSON.stringify({ ...JSON.parse(WINDOWS_JSON), cpu: undefined, cores: 4, idle1, t1, idle2, t2 });
  const memory = {};
  const first = health.parse(sample(1_000_000, 1000, 7_000_000, 1200), {}, { os: 'windows', memory }).health;
  assert.equal(Math.round(first.cpu.pct), 25);
  // 4 s later: 4 cores * 4 s = 160e6 idle units possible; 120e6 idle -> 25% busy again, then a busy poll: 40e6 idle -> 75% busy.
  const second = health.parse(sample(7_100_000, 5100, 127_000_000, 5200), {}, { os: 'windows', memory }).health;
  assert.equal(Math.round(second.cpu.pct), Math.round(100 * (1 - (127_000_000 - 7_000_000) / (4000 * 10000 * 4))));
  const third = health.parse(sample(127_100_000, 9100, 167_000_000, 9200), {}, { os: 'windows', memory }).health;
  assert.equal(Math.round(third.cpu.pct), Math.round(100 * (1 - 40_000_000 / (4000 * 10000 * 4))));
  assert.equal(health.windowsCpu({ cores: 0, idle1: 1, t1: 1, idle2: 2, t2: 2 }, {}), null);
});

test('windows: output without JSON is an error', () => {
  assert.throws(() => health.parseWindows('nothing here'), /no data/);
});

const MAC = `#hw
17179869184
8
#vm
Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free:                                    20000.
Pages active:                                 400000.
Pages inactive:                               300000.
Pages speculative:                               900.
Pages wired down:                             100000.
Pages purgeable:                                2000.
"Translation faults":                        9508720.
Pages stored in compressor:                   300000.
Pages occupied by compressor:                 100000.
#cpu
CPU usage: 18.85% user, 9.1% sys, 72.13% idle
#df
/dev/disk3s5   482797652 157787520 300395272    35% 1205186 3003952720    0%   /System/Volumes/Data
#batt
Now drawing from 'Battery Power'
 -InternalBattery-0 (id=1234567)	67%; discharging; 4:05 remaining present: true
#pm
System-wide power settings:
Currently in use:
 standbydelaylow      10800
 powermode            1
 SleepDisabled		0
#boot
{ sec = 1797000000, usec = 123456 } Fri Dec 11 10:00:00 2026
`;

test('macOS: vm_stat, top, df, pmset sections', () => {
  const { health: h } = health.parse(MAC, {}, { os: 'macos' });
  assert.equal(h.cpu.cores, 8);
  assert.ok(Math.abs(h.cpu.pct - 27.87) < 0.01);
  assert.equal(h.mem.total, 17179869184);
  assert.equal(h.mem.used, (400000 + 100000 + 100000) * 16384);
  assert.deepEqual(h.disks, [{ name: '/System/Volumes/Data', total: 482797652 * 1024, free: 300395272 * 1024 }]);
  assert.deepEqual({ ...h.power }, { source: 'battery', percent: 67, charging: false, mode: 'Low Power', sleepDisabled: false });
});

test('pmset: battery power, discharging, power mode 0 and low-power fallback', () => {
  const batt = ["Now drawing from 'Battery Power'", ' -InternalBattery-0 (id=1)\t80%; discharging; 3:10 remaining present: true'];
  const p = health.parsePmset(batt, [' powermode            0', ' SleepDisabled\t\t0']);
  assert.deepEqual({ ...p }, { source: 'battery', percent: 80, charging: false, mode: 'Automatic', sleepDisabled: false });
  assert.equal(health.parsePmset([], [' lowpowermode         1']).mode, 'Low Power');
  assert.equal(health.parsePmset(["Now drawing from 'AC Power'"], []).percent, null);
  const high = health.parsePmset(["Now drawing from 'AC Power'", ' -InternalBattery-0 (id=2)\t90%; charging; 0:30 remaining'], [' powermode            2', ' SleepDisabled\t\t1']);
  assert.deepEqual({ ...high }, { source: 'ac', percent: 90, charging: true, mode: 'High Power', sleepDisabled: true });
});

const LINUX = (idle, busy) => `#stat
cpu  ${busy} 0 0 ${idle} 0 0 0 0 0 0
#mem
MemTotal:        8000000 kB
MemAvailable:    2000000 kB
#nproc
4
#df
/dev/sda1  100000000 40000000 60000000 40% /
#power
type=Battery status=Discharging capacity=55 online=
type=Mains status= capacity= online=0
#profile
balanced
#uptime
1234.56
`;

test('linux: CPU is the change between two polls of /proc/stat', () => {
  const memory = {};
  assert.equal(health.parseLinux(LINUX(1000, 1000), { memory }).health.cpu.pct, null);
  const second = health.parseLinux(LINUX(1300, 1100), { memory }).health;
  assert.equal(Math.round(second.cpu.pct), 25);
  assert.equal(second.mem.used, 6000000 * 1024);
  assert.equal(second.power.source, 'battery');
  assert.equal(second.power.percent, 55);
  assert.equal(second.power.mode, 'balanced');
  assert.equal(second.uptimeSec, 1234);
});

test('scripts: every OS produces a non-empty script and quotes the disks option', () => {
  for (const os of health.os) assert.ok(health.script(os, {}, helpers).length > 50);
  assert.match(health.script('macos', { disks: ["/data/it's"] }, helpers), /df -kP '\/data\/it'\\''s'/);
  assert.deepEqual(health.validate({ disks: 'C:' }).length, 1);
});

test('scripts: a folder that starts with "-" is not an option of df; the mac CPU is a second top sample', () => {
  assert.match(health.script('linux', { disks: ['-x'] }, helpers), /df -kP '\.\/-x'/);
  assert.match(health.script('macos', {}, helpers), /top -l 2 -s 1 -n 0/);
});

test('macOS: with two top samples the CPU is read from the last one', () => {
  const two = MAC.replace('CPU usage: 18.85% user, 9.1% sys, 72.13% idle', 'CPU usage: 90.0% user, 5.0% sys, 5.0% idle\nCPU usage: 6.0% user, 4.0% sys, 90.0% idle');
  assert.ok(Math.abs(health.parse(two, {}, { os: 'macos' }).health.cpu.pct - 10) < 0.01);
});
