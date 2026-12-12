// Demo mode: three invented machines with slowly changing numbers. Used for screenshots and for trying the page without config.

const GB = 1024 ** 3;
const wave = (t, period, lo, hi, phase = 0) => lo + ((Math.sin((t / period) * 2 * Math.PI + phase) + 1) / 2) * (hi - lo);

export function demoState(startedAt, now = Date.now()) {
  const t = (now - startedAt) / 1000;
  const base = (id, name, os, transport) => ({ id, name, os, transport, status: 'online', error: null, updatedAt: now - 1200, ageMs: 1200, intervalMs: 3000, collectorErrors: {} });
  const workstation = {
    ...base('workstation', 'Workstation', 'windows', 'local'),
    intervalMs: 5000,
    health: {
      cpu: { pct: wave(t, 23, 28, 74), cores: 16 },
      mem: { total: 64 * GB, used: wave(t, 41, 31, 38) * GB },
      disks: [{ name: 'C:', total: 1000 * GB, free: 412 * GB }, { name: 'D:', total: 2000 * GB, free: 1310 * GB }],
      power: { source: 'ac', percent: null, charging: false, mode: 'High performance', sleepDisabled: false },
    },
    jobs: [
      { id: 'a', kind: 'build', label: 'cargo build', project: 'parser-core', detail: 'via build.ps1', state: 'running', elapsedSec: 252 + t, cpu: wave(t, 17, 380, 640), rssBytes: wave(t, 31, 2.6, 3.4) * GB, children: 14 },
      { id: 'b', kind: 'test', label: 'cargo test', project: 'api-server', state: 'running', elapsedSec: 71 + t, cpu: wave(t, 13, 90, 260), rssBytes: 0.9 * GB, children: 5 },
      { id: 'c', kind: 'analysis', label: 'Ghidra · sample-app', project: 'sample-app.exe', detail: 'DecompilerSwitchAnalyzer · found 214 switch tables', state: 'running', elapsedSec: 1130 + t, cpu: wave(t, 19, 95, 130), rssBytes: 11.8 * GB },
      { id: 'd', kind: 'analysis', label: 'Ghidra · tools-cli', detail: 'done in 0.3 min: 1582 functions, 79501 instructions', state: 'done', finishedAgoSec: 540 + t },
    ],
    queues: [{
      title: 'Heavy queue',
      items: [
        { n: 41, state: 'running', label: 'api-server release build' },
        { n: 42, state: 'reserved', label: 'docs site rebuild' },
        { n: 43, state: 'waiting', label: 'parser-core benchmarks' },
      ],
    }],
    notes: [],
  };
  const linuxBox = {
    ...base('build-box', 'Build Box', 'linux', 'ssh'),
    intervalMs: 5000,
    health: {
      cpu: { pct: wave(t, 29, 82, 97, 1), cores: 8 },
      mem: { total: 32 * GB, used: wave(t, 37, 21.2, 23.4) * GB },
      disks: [{ name: '/', total: 512 * GB, free: 233 * GB }, { name: '/srv/cache', total: 1000 * GB, free: 640 * GB }],
      power: { source: 'ac', percent: null, charging: false, mode: 'performance', sleepDisabled: false },
    },
    jobs: [],
    queues: [],
    notes: [
      { id: 'flag', label: 'Busy flag', value: 'busy', detail: 'nightly benchmark run', tone: 'orange' },
      { id: 'top', label: 'Top processes', value: '', items: [{ label: 'bench-runner', value: `${Math.round(wave(t, 11, 640, 720))}%`, sub: '2.1 GB' }, { label: 'compress', value: '88%', sub: '310 MB' }, { label: 'sshd', value: '6%', sub: '40 MB' }] },
    ],
  };
  const mac = {
    ...base('studio-mac', 'Studio Mac', 'macos', 'ssh'),
    intervalMs: 5000,
    health: {
      cpu: { pct: wave(t, 31, 24, 41), cores: 12 },
      mem: { total: 24 * GB, used: wave(t, 47, 14.6, 15.4) * GB },
      disks: [{ name: '/System/Volumes/Data', total: 460 * GB, free: 286 * GB }],
      power: { source: 'ac', percent: 83, charging: false, mode: 'Automatic', sleepDisabled: true },
    },
    jobs: [
      { id: 'g', kind: 'analysis', label: 'Ghidra · app-bundle', project: 'app-bundle.exe', detail: 'PEFunctionsThatDoNotReturn · no-return names loaded', state: 'running', elapsedSec: 507 + t, cpu: wave(t, 21, 98, 112), rssBytes: 6.7 * GB, quietSec: 12 },
    ],
    queues: [],
    notes: [],
  };
  return [workstation, linuxBox, mac];
}
