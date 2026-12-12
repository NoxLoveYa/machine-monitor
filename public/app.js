// The page: polls /api/state and updates the DOM in place. All text is set with textContent (machine data is never HTML).

const POLL_MS = 2000;
const $ = (id) => document.getElementById(id);
const KIND_TONE = { build: 'blue', test: 'green', analysis: 'orange' };
const STATUS = { online: ['green', 'Online'], degraded: ['orange', 'Degraded'], offline: ['gray', 'Offline'], paused: ['gray', 'Paused'], connecting: ['blue', 'Connecting'] };
const OS_NAME = { windows: 'Windows', macos: 'macOS', linux: 'Linux' };

function h(tag, props = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'text') el.textContent = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat()) if (kid) el.append(kid);
  return el;
}

const setText = (el, text) => {
  if (el.textContent !== text) el.textContent = text;
};

export function duration(sec) {
  if (!Number.isFinite(sec) || sec < 0) return '';
  sec = Math.floor(sec);
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60);
  if (m < 60) return `${m}m ${String(sec % 60).padStart(2, '0')}s`;
  const hr = Math.floor(m / 60);
  if (hr < 24) return `${hr}h ${String(m % 60).padStart(2, '0')}m`;
  return `${Math.floor(hr / 24)}d ${hr % 24}h`;
}

export function bytes(n) {
  if (!Number.isFinite(n) || n < 0) return '';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) {
    n /= 1024;
    i++;
  }
  return `${n >= 100 || i === 0 ? Math.round(n) : n.toFixed(1)} ${u[i]}`;
}

// Removes the entries of `map` whose key is not in `keep`: a machine or disk that went away must not stay in memory.
export function prune(map, keep) {
  const keys = new Set(keep);
  for (const key of [...map.keys()]) if (!keys.has(key)) map.delete(key);
}

const LIVE = new Set(['online', 'degraded']);
const pctTone = (p) => (p >= 90 ? 'red' : p >= 70 ? 'orange' : 'blue');

// Keeps `parent`'s children in step with `items`: reuses the element of an item with the same key.
function syncList(parent, items, keyOf, create, update) {
  const existing = new Map([...parent.children].map((el) => [el.dataset.key, el]));
  const want = [];
  for (const item of items) {
    const key = String(keyOf(item));
    let el = existing.get(key);
    if (!el) {
      el = create(item);
      el.dataset.key = key;
    }
    update(el, item);
    want.push(el);
  }
  for (const [key, el] of existing) if (!want.includes(el)) el.remove();
  want.forEach((el, i) => {
    if (parent.children[i] !== el) parent.insertBefore(el, parent.children[i] || null);
  });
}

function meter(label) {
  const value = h('span', { class: 'meter-value' });
  const fill = h('div', { class: 'fill' });
  const el = h('div', { class: 'meter' }, h('div', { class: 'meter-top' }, h('span', { class: 'meter-label', text: label }), value), h('div', { class: 'track' }, fill));
  return { el, value, fill };
}

function setMeter(m, pct, main, small) {
  const p = Number.isFinite(pct) ? Math.max(0, Math.min(100, pct)) : 0;
  m.fill.style.width = `${p}%`;
  m.fill.dataset.tone = pctTone(p);
  m.fill.style.setProperty('--tone', `var(--${pctTone(p)})`);
  m.value.replaceChildren(document.createTextNode(Number.isFinite(pct) ? main : '—'), ...(small ? [h('small', { text: small })] : []));
}

function pill(text, tone) {
  return h('span', { class: tone ? 'badge' : 'badge plain', 'data-tone': tone, text });
}

function createColumn(m) {
  const root = h('article', { class: 'machine', 'data-id': m.id });
  const name = h('h2', { class: 'name' });
  const sub = h('div', { class: 'sub' });
  const status = h('span', { class: 'badge' });
  const age = h('div', { class: 'age' });
  const cpu = meter('CPU');
  const mem = meter('Memory');
  const disks = h('div', { class: 'disks meters' });
  const power = h('div', { class: 'pills' });
  const notes = h('div', { class: 'notes' });
  const body = h('div', { class: 'card-body' }, h('div', { class: 'meters' }, cpu.el, mem.el, disks), power, notes);
  const card = h('div', { class: 'card glass' }, h('div', { class: 'card-head' }, h('div', {}, name, sub), status), age, body);
  const jobsTitle = h('div', { class: 'section-title', text: 'Running' });
  const jobs = h('div', { class: 'jobs glass' });
  root.append(card, jobsTitle, jobs);
  return { root, name, sub, status, age, cpu, mem, disks, power, notes, jobs, diskMeters: new Map() };
}

function updateColumn(c, m, now) {
  const [tone, label] = STATUS[m.status] || STATUS.offline;
  c.root.dataset.status = m.status;
  setText(c.name, m.name);
  setText(c.sub, `${OS_NAME[m.os] || m.os} · ${m.transport === 'ssh' ? 'remote' : 'this machine'}`);
  setText(c.status, label);
  c.status.dataset.tone = tone;
  const ageSec = m.updatedAt ? (now - m.updatedAt) / 1000 : null;
  c.age.replaceChildren(
    document.createTextNode(m.updatedAt ? `Updated ${duration(Math.max(0, ageSec))} ago` : m.status === 'paused' ? 'Not polled' : 'Waiting for the first data'),
    ...(m.error ? [h('span', { class: 'err', text: ` · ${m.error}` })] : []),
    ...(LIVE.has(m.status) && Object.keys(m.collectorErrors || {}).length ? [h('span', { class: 'err', text: ` · no data: ${Object.keys(m.collectorErrors).join(', ')}` })] : []),
  );

  const hl = m.health || {};
  const cpu = hl.cpu || {};
  setMeter(c.cpu, cpu.pct, `${Math.round(cpu.pct)}%`, cpu.cores ? `${cpu.cores} cores` : '');
  const mem = hl.mem || {};
  const memPct = mem.total ? (mem.used / mem.total) * 100 : NaN;
  setMeter(c.mem, memPct, `${Math.round(memPct)}%`, mem.total ? `${bytes(mem.used)} of ${bytes(mem.total)}` : '');
  const disks = (hl.disks || []).filter((d) => d.total);
  prune(c.diskMeters, disks.map((d) => d.name));
  syncList(
    c.disks,
    disks,
    (d) => d.name,
    (d) => {
      const dm = meter(`Disk ${d.name}`);
      dm.el.dataset.key = d.name;
      c.diskMeters.set(d.name, dm);
      return dm.el;
    },
    (el, d) => {
      const used = ((d.total - d.free) / d.total) * 100;
      setMeter(c.diskMeters.get(d.name), used, `${Math.round(used)}%`, `${bytes(d.free)} free`);
    },
  );

  const p = hl.power;
  const pills = [];
  if (p) {
    if (p.source === 'battery') pills.push(pill(`Battery${p.percent != null ? ` ${p.percent}%` : ''}`, p.percent != null && p.percent < 20 ? 'red' : 'orange'));
    else if (p.source === 'ac') pills.push(pill(p.percent != null ? `AC power · ${p.percent}%${p.charging ? ' charging' : ''}` : 'AC power', 'green'));
    if (p.mode) pills.push(pill(p.mode));
    if (p.sleepDisabled) pills.push(pill('Sleep disabled'));
  }
  c.power.replaceChildren(...pills);

  syncList(c.notes, m.notes || [], (n) => n.id, () => h('div', { class: 'note' }, h('div', { class: 'note-row' }, h('span', { class: 'k' }), h('span', { class: 'v' })), h('div', { class: 'note-detail' }), h('div', { class: 'items' })), (el, n) => {
    const [k, v] = el.firstChild.children;
    setText(k, n.label);
    setText(v, n.value || '');
    if (n.tone) v.dataset.tone = n.tone;
    else delete v.dataset.tone;
    const d = el.children[1];
    setText(d, n.detail || '');
    d.hidden = !n.detail;
    el.children[2].replaceChildren(...(n.items || []).map((i) => h('div', { class: 'item' }, h('span', { class: 'l', text: i.label }), h('span', { class: 'r' }, h('b', { text: i.value || '' }), i.sub || ''))));
  });

  const live = LIVE.has(m.status) ? Math.max(0, ageSec || 0) : 0;
  syncList(
    c.jobs,
    m.jobs || [],
    (j) => j.id,
    (j) => {
      const label = h('span');
      return h(
        'div',
        { class: 'job' },
        h('span', { class: 'badge' }),
        h('div', { class: 'job-main' }, h('div', { class: 'job-label' }, h('i', { class: 'run-dot' }), label), h('div', { class: 'job-sub' })),
        h('div', { class: 'job-stats' }),
      );
    },
    (el, j) => {
      const [badge, main, stats] = el.children;
      el.dataset.state = j.state;
      const tone = j.state === 'done' ? 'gray' : KIND_TONE[j.kind] || 'gray';
      badge.dataset.tone = tone;
      el.style.setProperty('--tone', `var(--${tone})`);
      setText(badge, j.kind);
      setText(main.firstChild.lastChild, j.label);
      const quiet = j.state === 'running' && j.quietSec > 120 ? `log quiet ${duration(j.quietSec + live)}` : '';
      const sub = [j.project, j.children ? `${j.children} child ${j.children === 1 ? 'process' : 'processes'}` : '', j.detail, quiet].filter(Boolean).join(' · ');
      setText(main.lastChild, sub);
      main.lastChild.title = sub;
      const lines = [];
      if (j.state === 'done') lines.push(h('b', { text: `done ${duration((j.finishedAgoSec || 0) + live)} ago` }));
      else {
        if (j.elapsedSec !== undefined) lines.push(h('b', { text: duration(j.elapsedSec + live) }));
        const bits = [j.cpu !== undefined ? `${Math.round(j.cpu)}% CPU` : '', j.rssBytes ? bytes(j.rssBytes) : ''].filter(Boolean).join(' · ');
        if (bits) lines.push(h('span', { text: bits }));
      }
      stats.replaceChildren(...lines);
    },
  );
}

function updateQueues(machines) {
  const all = machines.flatMap((m) => (m.queues || []).map((q, i) => ({ key: `${m.id}-${i}`, machine: m, queue: q })));
  syncList(
    $('queues'),
    all,
    (q) => q.key,
    () => h('div', { class: 'queue glass' }, h('div', { class: 'queue-head' }, h('h2'), h('span')), h('div', { class: 'qbody' })),
    (el, q) => {
      setText(el.firstChild.firstChild, q.queue.title);
      setText(el.firstChild.lastChild, q.machine.name);
      const body = el.lastChild;
      if (!q.queue.items.length) {
        body.replaceChildren(h('div', { class: 'q-empty', text: 'No runs' }));
        return;
      }
      body.replaceChildren(
        ...q.queue.items.map((i) =>
          h(
            'div',
            { class: 'qrow' },
            h('span', { class: 'n', text: i.n != null ? `#${i.n}` : '' }),
            h('span', { class: 'badge', 'data-tone': i.state === 'running' ? 'blue' : i.state === 'unknown' ? 'orange' : 'gray', text: i.state }),
            h('span', { class: 'label', text: i.label, title: i.label }),
          ),
        ),
      );
    },
  );
}

let last = null;
let lastOk = 0;

function render() {
  const now = Date.now();
  const machines = last ? last.machines : [];
  $('empty').hidden = machines.length > 0 || !last;
  const root = $('machines');
  const cols = (render.cols ||= new Map());
  prune(cols, machines.map((m) => m.id));
  syncList(
    root,
    machines,
    (m) => m.id,
    (m) => {
      const c = createColumn(m);
      cols.set(m.id, c);
      return c.root;
    },
    (el, m) => updateColumn(cols.get(m.id), m, last.generatedAt + (now - lastOk)),
  );
  updateQueues(machines);
  const stale = lastOk && now - lastOk > POLL_MS * 3;
  const conn = $('conn');
  conn.dataset.state = !lastOk ? 'connecting' : stale ? 'lost' : 'live';
  setText($('conn-text'), !lastOk ? 'Connecting' : stale ? 'Connection lost' : 'Live');
  setText($('clock'), new Date(now).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }));
}

async function poll() {
  try {
    const res = await fetch('/api/state', { cache: 'no-store' });
    if (!res.ok) throw new Error(String(res.status));
    last = await res.json();
    lastOk = Date.now();
  } catch {
    /* keep the last data; render() shows the connection state */
  }
  render();
}

if (typeof document !== 'undefined') {
  try {
    last = JSON.parse($('boot').textContent);
    lastOk = Date.now();
  } catch {
    /* no embedded state: the first poll fills the page */
  }
  render();
  setInterval(poll, POLL_MS);
  setInterval(render, 1000);
}
