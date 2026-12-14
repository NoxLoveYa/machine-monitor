// The detail pane of a machine: four big gauges (CPU, memory, GPU, disk), the hardware facts (every GPU, every disk, power), the
// notes and queues its collectors listed, and its jobs. Built once per selected machine, then updated in place every second.

import { h, setData, setHidden, setText, syncList } from './dom.js';
import { agoShort, awayState, bytes, degrees, duration, machineDot, OS_NAME, queueLine, shownStatus, STATUS, watts } from './format.js';
import { block, banner, factRows, headIcon, setTile, syncItems, syncKv, tile } from './detail-parts.js';
import { gapOf } from './history.js';
import { machineIcon } from './icons.js';
import { dispatchLine, hasSource, machineLine, statsOf } from './journal-model.js';
import { machineJobRows, machineWaitingRows, nameOfIn } from './list-model.js';
import { createRow, updateRow } from './list-row.js';
import { gpusOf, isLive, policyOf } from './model.js';

const pct = (v) => (Number.isFinite(v) ? `${Math.round(v)}%` : '—');

// The busiest GPU of a machine (by load), or null.
const busiest = (gpus) => gpus.reduce((a, g) => (a === null || (g.util ?? -1) > (a.util ?? -1) ? g : a), null);

const powerLine = (p) => {
  if (!p) return '';
  const source = p.source === 'battery' ? `Battery${p.percent != null ? ` ${p.percent}%` : ''}` : p.source === 'ac' ? `AC power${p.percent != null ? ` · ${p.percent}%${p.charging ? ' charging' : ''}` : ''}` : '';
  return [source, p.mode, p.sleepDisabled ? 'sleep disabled' : ''].filter(Boolean).join(' · ');
};

// host: { select(row) } for a click on one of its jobs, { openJobs(filter) } for "All jobs on …".
export function mountMachine(host) {
  const title = h('h2');
  const crumbs = h('p', { class: 'crumbs' });
  const pill = h('span', { class: 'pill' });
  const note = banner();
  const head = headIcon();
  const gauges = [tile('CPU', { gauge: true, spark: true }), tile('Memory', { gauge: true, spark: true }), tile('GPU', { gauge: true, spark: true }), tile('Disk', { gauge: true })];
  const tiles = h('div', { class: 'tiles gauges two' }, ...gauges.map((t) => t.el));
  const hardware = h('dl', { class: 'kv' });
  const hardwareBlock = block('Hardware and power', hardware);
  const connection = h('dl', { class: 'kv' });
  const connectionBlock = block('Connection', connection);
  const notes = h('div', { class: 'notes' });
  const queues = h('div', { class: 'queues' });
  const jobs = h('div', { class: 'jl', role: 'list', 'aria-label': 'Jobs on this machine' });
  const jobsBlock = block('Jobs on this machine', jobs);
  const waiting = h('div', { class: 'jl', role: 'list', 'aria-label': 'Jobs waiting for this machine' });
  const waitingBlock = block('Waiting for this machine', waiting);
  // the job journal's view of this machine, under its jobs: where the last 100 jobs ran, and what it dispatches
  const split = h('p', { class: 'muted jsum' });
  const dispatching = h('p', { class: 'muted jsum' });
  const allJobs = h('button', { class: 'link', type: 'button' });
  const jobsLine = h('div', { class: 'jline' }, split, dispatching, allJobs);
  let machineId = '';
  allJobs.addEventListener('click', () => host.openJobs && host.openJobs({ m: machineId, t: 'history' }));
  const el = h('div', { class: 'dv' }, h('div', { class: 'd-head' }, head.el, h('div', { class: 'hx' }, title, crumbs), pill), note.el, tiles, hardwareBlock.el, connectionBlock.el, notes, queues, jobsBlock.el, waitingBlock.el, jobsLine);

  function updateNotes(m) {
    syncList(
      notes,
      m.notes,
      (n) => n.id || 'note',
      () => {
        const rows = h('div', { class: 'items' });
        const detail = h('div', { class: 'note-detail' });
        const head = h('div', { class: 'note-row' }, h('span', { class: 'k' }), h('span', { class: 'v' }));
        const item = h('div', { class: 'dsec note' }, h('h3'), head, detail, rows);
        item.parts = { head, detail, rows };
        return item;
      },
      (item, n) => {
        setText(item.firstChild, n.label || '');
        setText(item.parts.head.firstChild, n.value || '');
        setData(item.parts.head, 'tone', n.tone || null);
        setHidden(item.parts.head, !n.value);
        setText(item.parts.detail, n.detail || '');
        setHidden(item.parts.detail, !n.detail);
        syncItems(item.parts.rows, (n.items || []).map((i) => ({ label: i.label, value: i.value || '', sub: i.sub || '' })));
      },
    );
  }

  function updateQueues(m) {
    syncList(
      queues,
      m.queues.map((queue, i) => ({ queue, i })),
      ({ i }) => i,
      () => h('div', { class: 'dsec' }, h('h3'), h('div', { class: 'items' })),
      (item, { queue }) => {
        setText(item.firstChild, queue.title || 'Queue');
        const items = Array.isArray(queue.items) ? queue.items : [];
        syncItems(item.lastChild, items.length ? items.map((i) => ({ label: `${i.n != null ? `#${i.n} ` : ''}${i.label || ''}`, value: i.state || '' })) : [{ label: 'No runs', value: '' }]);
      },
    );
  }

  function update(data, ctx) {
    const m = data.machine;
    const now = ctx.now;
    const live = isLive(m);
    const status = shownStatus(m);
    const [tone, word] = STATUS[status] || STATUS.offline;
    const hl = m.health || {};
    const ageSec = m.updatedAt ? Math.max(0, (now - m.updatedAt) / 1000) : null;
    const gpus = gpusOf(hl);
    const gpu = busiest(gpus);
    const disks = (hl.disks || []).filter((d) => d.total).map((d) => ({ ...d, used: ((d.total - d.free) / d.total) * 100 }));
    const disk = disks.reduce((a, d) => (a === null || d.used > a.used ? d : a), null);

    head.set(machineIcon(m), 'neutral', machineDot(tone));
    setText(title, m.name || m.id);
    setText(crumbs, [OS_NAME[m.os] || m.os || '', m.transport === 'ssh' ? 'remote' : 'this machine', m.paused ? 'paused in the config' : ageSec === null ? 'waiting for the first data' : `updated ${duration(ageSec)} ago`].filter(Boolean).join(' · '));
    setData(pill, 'tone', tone);
    setText(pill, word);
    const noData = live ? Object.keys(m.collectorErrors || {}) : [];
    const hostKey = typeof m.error === 'string' && /host key/i.test(m.error);
    // the scheduler's state comes before what the polls say: a machine it switched off is quiet on purpose
    const polled = hostKey
      ? `${m.error} · Run ssh to this machine once by hand, check the fingerprint and accept it. The monitor never adds host keys.`
      : m.status === 'offline'
        ? `Not answering${ageSec !== null ? ` · last seen ${agoShort(ageSec)}` : ''}${m.error ? ` · ${m.error}` : ''}`
        : m.error
          ? `Degraded · ${m.error}`
          : noData.length
            ? `No data from: ${noData.join(', ')}`
            : '';
    const message = m.paused ? '' : awayState(m) ? queueLine(m.queue, now) : [m.queue ? queueLine(m.queue, now) : '', polled].filter(Boolean).join(' · ');
    // A machine that answers and runs jobs it should not (the job policy): said in words when nothing else needs the banner.
    const unwanted = live ? m.jobs.filter((j) => policyOf(m, j) === 'warn').length : 0;
    const policy = unwanted ? `${unwanted} ${unwanted === 1 ? 'job' : 'jobs'} running here should run on another machine` : '';
    note.set(message || policy, m.status === 'offline' || awayState(m) ? 'gray' : 'orange');
    setData(tiles, 'dim', live ? null : '');

    const cpu = hl.cpu || {};
    setTile(gauges[0], pct(cpu.pct), '', cpu.cores ? `${cpu.cores} cores` : '', Number.isFinite(cpu.pct) ? cpu.pct : null);
    const mem = hl.mem || {};
    const memPct = mem.total ? (mem.used / mem.total) * 100 : null;
    setTile(gauges[1], pct(memPct), '', mem.total ? `${bytes(mem.used)} of ${bytes(mem.total)}` : '', memPct);
    setTile(gauges[2], gpu && gpu.util !== null ? pct(gpu.util) : '—', '', gpu ? [gpu.name, degrees(gpu.temp), watts(gpu.powerW, gpu.powerLimitW)].filter(Boolean).join(' · ') : 'no GPU reported', gpu ? gpu.util : null);
    setTile(gauges[3], disk ? pct(disk.used) : '—', '', disk ? `${disk.name} · ${bytes(disk.free)} free` : 'no disk reported', disk ? disk.used : null);
    // the last minutes of the three loads that move; a chart is drawn once there is a line to draw, and only for a new sample
    const past = ctx.history.get(m.id);
    ['cpu', 'mem', 'gpu'].forEach((key, i) => {
      const chart = gauges[i].chart;
      chart.hide(past[key].length < 2);
      chart.set(past[key], past.n[key], { gapMs: gapOf(m) });
    });

    const rows = [];
    gpus.forEach((g, i) => {
      const vram = g.memPct !== null ? `VRAM ${bytes(g.memUsed)} of ${bytes(g.memTotal)}` : g.memUsed !== null ? `${g.vendor === 'apple' ? 'unified memory' : 'VRAM'} ${bytes(g.memUsed)} used` : '';
      rows.push([gpus.length > 1 ? `GPU ${i} · ${g.name}` : `GPU · ${g.name}`, [g.util !== null ? `${Math.round(g.util)}% load` : '', vram, degrees(g.temp), watts(g.powerW, g.powerLimitW), g.encUtil > 0 ? `enc ${Math.round(g.encUtil)}%` : '', g.decUtil > 0 ? `dec ${Math.round(g.decUtil)}%` : ''].filter(Boolean).join(' · ') || '—']);
    });
    for (const d of disks) rows.push([`Disk ${d.name}`, `${Math.round(d.used)}% used · ${bytes(d.free)} free of ${bytes(d.total)}`]);
    const power = powerLine(hl.power);
    if (power) rows.push(['Power', power]);
    const shown = factRows(rows);
    setHidden(hardwareBlock.el, shown.length === 0);
    syncKv(hardware, shown);
    // how the monitor reaches it: ssh (one session when the machine keeps one) or this machine, how often it asks, how old the last answer is
    const poll = ageSec === null ? '' : `last answer ${ageSec < 60 ? `${ageSec.toFixed(1)} s` : duration(ageSec)} ago`;
    const reach = [m.transport === 'ssh' ? (m.persistent ? 'ssh · one session' : 'ssh') : 'this machine', Number.isFinite(m.intervalMs) ? `every ${duration(m.intervalMs / 1000)}` : '', m.paused ? 'paused in the config' : poll].filter(Boolean).join(' · ');
    syncKv(connection, factRows([['Connection', reach]]));
    updateNotes(m);
    updateQueues(m);
    const jobRows = machineJobRows(ctx.state, m, now);
    setHidden(jobsBlock.el, jobRows.length === 0);
    syncList(jobs, jobRows, (r) => r.key, () => createRow(host, { inPane: true }), (rowEl, r) => updateRow(rowEl, r, false));
    const waitingRows = machineWaitingRows(ctx.state, m, now);
    setHidden(waitingBlock.el, waitingRows.length === 0);
    syncList(waiting, waitingRows, (r) => r.key, () => createRow(host, { inPane: true }), (rowEl, r) => updateRow(rowEl, r, false));

    machineId = m.id;
    const entries = ctx.state.journal?.entries || [];
    const line = hasSource(ctx.state) ? machineLine(statsOf(entries), m.id) : '';
    const dispatch = hasSource(ctx.state) ? dispatchLine(entries, m.id, nameOfIn(ctx.state)) : '';
    setText(split, line);
    setHidden(split, !line);
    setText(dispatching, dispatch);
    setHidden(dispatching, !dispatch);
    setText(allJobs, `All jobs on ${m.name || m.id}`);
    setHidden(allJobs, !line);
    setHidden(jobsLine, !line && !dispatch);
  }

  return { el, update };
}
