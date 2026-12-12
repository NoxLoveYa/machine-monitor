// The page: polls /api/state and updates the DOM in place. All text is set with textContent (machine data is never HTML).

const POLL_MS = 2000;
const $ = (id) => document.getElementById(id);
const KIND_TONE = { build: 'blue', test: 'green', analysis: 'orange' };
// Rows whose state is not "running" show the state in the badge instead of the kind.
const STATE_BADGE = { done: ['done', 'green'], failed: ['failed', 'red'], queued: ['queued', 'gray'], degraded: ['degraded', 'orange'] };
const CODE_SHORT = 240;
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

// Rows the user expanded, by "<machine id>/<job id>" -> when the row was last on the page. The state lives here, not in the
// elements, so it survives a poll that replaces data, a row that is re-created and a page reload (#open=key,key).
export const openJobs = new Map();
// Long values (a command line) shown in full, by "<row key>|<stat label>".
export const fullValues = new Set();
const OPEN_KEEP_MS = 5 * 60 * 1000;
// At most this many open rows are written to or read from the address.
const MAX_OPEN = 50;

export const jobKey = (machineId, jobId) => `${machineId}/${jobId}`;
// A job id or a stat label may hold "|", so the two are joined with a NUL, which the server removes from both.
export const fullKey = (rowKey, label) => `${rowKey}\0${label}`;

// The address fragment for the open rows: "#open=<key>,<key>", other parts of the fragment (&name=value) are kept.
export function hashFor(keys, current = '') {
  const rest = String(current).replace(/^#/, '').split('&').filter((part) => part && !part.startsWith('open='));
  const open = [...keys].slice(-MAX_OPEN).map(encodeURIComponent).join(',');
  const parts = open ? [`open=${open}`, ...rest] : rest;
  return parts.length ? `#${parts.join('&')}` : '';
}

// Writes the open rows into the address (no history entry), so a reload opens them again.
function writeHash() {
  if (typeof history === 'undefined' || typeof location === 'undefined') return;
  try {
    history.replaceState(null, '', `${location.pathname}${location.search}${hashFor(openJobs.keys(), location.hash)}`);
  } catch {
    /* an address that cannot be changed (a sandboxed frame) only loses the reload */
  }
}

export function toggleJob(key, now = Date.now()) {
  if (openJobs.has(key)) openJobs.delete(key);
  else openJobs.set(key, now);
  writeHash();
  return openJobs.has(key);
}

// Called after each render with the keys that are on the page: they stay open; a row gone for 5 minutes is forgotten.
export function settleOpen(seen, now = Date.now()) {
  let forgot = false;
  for (const [key, at] of [...openJobs]) {
    if (seen.has(key)) openJobs.set(key, now);
    else if (now - at > OPEN_KEEP_MS) {
      openJobs.delete(key);
      forgot = true;
    }
  }
  for (const k of [...fullValues]) if (!openJobs.has(k.split('\0')[0])) fullValues.delete(k);
  if (forgot) writeHash();
}

export function openFromHash(hash) {
  const m = /(?:^#|&)open=([^&]*)/.exec(hash || '');
  if (!m) return;
  for (const part of m[1].split(',').slice(0, MAX_OPEN)) {
    try {
      const key = decodeURIComponent(part);
      if (key) openJobs.set(key, Date.now());
    } catch {
      /* a malformed key in the address is ignored */
    }
  }
}

// One stat value as text. Unknown kinds were already turned into text by the server; a bad value never throws.
export function formatStat(s) {
  const v = s.value;
  switch (s.kind) {
    case 'bytes':
      return bytes(v) || String(v);
    case 'duration':
      return duration(v) || String(v);
    case 'percent':
      return `${Math.round(v)}%`;
    case 'time':
      return new Date(v).toLocaleString([], { hour: '2-digit', minute: '2-digit', second: '2-digit', month: 'short', day: 'numeric' });
    case 'number':
      return `${Number.isInteger(v) ? v.toLocaleString() : Math.round(v * 10) / 10}${s.unit ? ` ${s.unit}` : ''}`;
    default:
      return String(v ?? '');
  }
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
    () => createJob(),
    (el, j) => {
      const key = jobKey(m.id, j.id);
      seenJobs.add(key);
      updateJob(el, j, live, key, m.health && m.health.cpu ? m.health.cpu.cores : undefined);
    },
  );
}

const seenJobs = new Set();
let jobSeq = 0;

// A job row: a button (the always visible part) and a region that opens under it. Spans, because a button holds phrasing content only.
export function createJob() {
  const id = `job-more-${++jobSeq}`;
  const label = h('span');
  const progress = h('span', { class: 'job-progress', hidden: true }, h('span', { class: 'job-bar', role: 'progressbar', 'aria-valuemin': '0', 'aria-valuemax': '100' }, h('i')), h('span', { class: 'job-pct' }), h('span', { class: 'job-caption' }));
  const head = h(
    'button',
    { class: 'job-head', type: 'button', 'aria-expanded': 'false', 'aria-controls': id },
    h('span', { class: 'badge' }),
    h('span', { class: 'job-main' }, h('span', { class: 'job-label' }, h('i', { class: 'run-dot' }), label), h('span', { class: 'job-sub' })),
    h('span', { class: 'job-stats' }),
    h('i', { class: 'chev', 'aria-hidden': 'true' }),
    progress,
  );
  const more = h('div', { class: 'job-more', id, role: 'region', inert: true }, h('div', { class: 'job-more-inner' }, h('div', { class: 'job-body' })));
  const el = h('div', { class: 'job' }, head, more);
  head.addEventListener('click', () => {
    toggleJob(el.dataset.openKey);
    if (el.jobData) updateJob(el, el.jobData.job, el.jobData.live, el.dataset.openKey, el.jobData.cores);
  });
  more.addEventListener('click', (e) => {
    const b = e.target.closest?.('[data-full]');
    if (!b) return;
    const k = fullKey(el.dataset.openKey, b.getAttribute('data-full'));
    if (!fullValues.delete(k)) fullValues.add(k);
    if (el.jobData) updateJob(el, el.jobData.job, el.jobData.live, el.dataset.openKey, el.jobData.cores);
  });
  return el;
}

// The ratio, "≈42%" for the end of the bar, and the line under it: the collector's label, "estimate" when the total is a guess, "~3m left".
function progressParts(p, live) {
  const ratio = p && p.total > 0 && Number.isFinite(p.done) ? Math.max(0, Math.min(1, p.done / p.total)) : null;
  const eta = p && Number.isFinite(p.etaSeconds) ? Math.max(0, p.etaSeconds - live) : null;
  const label = (p && p.label) || '';
  const caption = [label, ratio !== null && p.estimate && !/estimate/i.test(label) ? 'estimate' : '', eta !== null ? `~${duration(eta)} left` : ''].filter(Boolean).join(' · ');
  return { ratio, text: ratio === null ? '' : `${p.estimate ? '≈' : ''}${Math.floor(ratio * 100)}%`, caption };
}

// A job's CPU as cores, so that it cannot be misread: `cpu` is the sum over its processes in percent of one core (114 = 1.1 cores),
// the same on Windows, macOS and Linux. -> { short: "1.1 cores", long: "1.1 of 12 cores · 10% of the machine" }
export function formatCores(cpu, machineCores) {
  const used = (Math.round(cpu / 10) / 10).toFixed(1);
  const short = `${used} ${used === '1.0' ? 'core' : 'cores'}`;
  if (!(machineCores > 0)) return { short, long: short };
  return { short, long: `${used} of ${machineCores} cores · ${Math.round(cpu / machineCores)}% of the machine` };
}

// The facts every row has, then what the collector listed, as [label, text, kind].
function factsOf(j, live, cores) {
  const facts = [];
  if (j.project) facts.push(['Project', j.project, 'text']);
  if (j.state === 'done' || j.state === 'failed') {
    facts.push([j.state === 'failed' ? 'Failed' : 'Finished', `${duration((j.finishedAgoSec || 0) + live)} ago`, 'text']);
    if (j.durationSec !== undefined) facts.push(['Took', duration(j.durationSec), 'text']);
  } else {
    if (j.elapsedSec !== undefined) facts.push(['Elapsed', duration(j.elapsedSec + live), 'text']);
    if (j.cpu !== undefined) {
      facts.push(['CPU', formatCores(j.cpu, cores).long, 'text']);
      facts.push(['CPU (percent of one core)', `${Math.round(j.cpu)}%`, 'text']);
    }
    if (j.rssBytes) facts.push(['Memory', bytes(j.rssBytes), 'text']);
    if (j.children) facts.push(['Child processes', String(j.children), 'text']);
  }
  for (const s of j.stats || []) facts.push([s.label, formatStat(s), s.kind]);
  return facts;
}

function statBlock(key, label, text) {
  const full = fullValues.has(fullKey(key, label));
  const long = text.length > CODE_SHORT;
  return h('div', { class: 'job-block' }, h('div', { class: 'job-block-title', text: label }), h('pre', { class: 'code', text: long && !full ? `${text.slice(0, CODE_SHORT)}…` : text }), long ? h('button', { class: 'link', type: 'button', 'data-full': label, text: full ? 'Show less' : 'Show more' }) : null);
}

function expandedBody(j, live, key, cores) {
  const facts = factsOf(j, live, cores);
  const plain = facts.filter(([, , kind]) => kind !== 'code');
  const blocks = [];
  if (plain.length) blocks.push(h('dl', { class: 'facts' }, plain.map(([k, v]) => h('div', { class: 'fact' }, h('dt', { text: k }), h('dd', { text: v })))));
  for (const [k, v] of facts.filter(([, , kind]) => kind === 'code')) blocks.push(statBlock(key, k, v));
  for (const s of j.sections || []) {
    const rows = [...(s.stats || []).map((x) => h('div', { class: 'item' }, h('span', { class: 'l', text: x.label }), h('span', { class: 'r' }, h('b', { text: formatStat(x) })))), ...(s.items || []).map((i) => h('div', { class: 'item' }, h('span', { class: 'l', text: i.label, title: i.label }), h('span', { class: 'r' }, i.value === '' || i.value === undefined ? '' : h('b', { text: formatStat(i) }))))];
    blocks.push(h('div', { class: 'job-block' }, s.title ? h('div', { class: 'job-block-title', text: s.title }) : null, h('div', { class: 'items' }, rows)));
  }
  if (j.log && j.log.length) blocks.push(h('div', { class: 'job-block' }, h('div', { class: 'job-block-title', text: 'Log (last lines)' }), h('pre', { class: 'code', text: j.log.join('\n') })));
  if (j.history && j.history.length) {
    blocks.push(h('div', { class: 'job-block' }, h('div', { class: 'job-block-title', text: 'History' }), h('div', { class: 'history' }, j.history.map((e) => h('div', {}, h('time', { text: new Date(e.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }) }), e.text)))));
  }
  return blocks;
}

// Fills (or refreshes) a row. `live` is the seconds since the data was taken, so counters tick between polls.
export function updateJob(el, j, live, key, cores) {
  const [head, more] = el.children;
  const [badge, main, stats, , progress] = head.children;
  const open = openJobs.has(key);
  el.jobData = { job: j, live, cores };
  el.dataset.openKey = key;
  el.dataset.state = j.state;
  el.classList.toggle('open', open);
  head.setAttribute('aria-expanded', open ? 'true' : 'false');
  if (open) more.removeAttribute('inert');
  else more.setAttribute('inert', '');
  const [stateText, stateTone] = STATE_BADGE[j.state] || [j.kind, KIND_TONE[j.kind] || 'gray'];
  badge.dataset.tone = stateTone;
  setText(badge, stateText);
  setText(main.firstChild.lastChild, j.label);
  const p = j.progress;
  const { ratio, text, caption: captionText } = progressParts(p, live);
  const [bar, pct, caption] = progress.children;
  progress.hidden = !p;
  if (p) {
    bar.hidden = ratio === null;
    bar.firstChild.style.width = `${ratio === null ? 0 : Math.round(ratio * 1000) / 10}%`;
    if (ratio !== null) bar.setAttribute('aria-valuenow', String(Math.floor(ratio * 100)));
    if (p.estimate) progress.setAttribute('data-estimate', '');
    else progress.removeAttribute('data-estimate');
    setText(pct, text);
    setText(caption, captionText);
  }
  const quiet = j.state === 'running' && j.quietSec > 120 ? `log quiet ${duration(j.quietSec + live)}` : '';
  const sub = [j.project, j.children ? `${j.children} child ${j.children === 1 ? 'process' : 'processes'}` : '', j.summary, j.detail, quiet].filter(Boolean).join(' · ');
  setText(main.children[1], sub);
  main.children[1].title = sub;
  const lines = [];
  if (j.state === 'done' || j.state === 'failed') {
    lines.push(h('b', { text: `${j.state} ${duration((j.finishedAgoSec || 0) + live)} ago` }));
    if (j.durationSec !== undefined) lines.push(h('span', { text: `${j.state === 'failed' ? 'after' : 'took'} ${duration(j.durationSec)}` }));
  } else if (j.state === 'queued') {
    lines.push(h('b', { text: 'waiting' }));
  } else {
    if (j.elapsedSec !== undefined) lines.push(h('b', { text: duration(j.elapsedSec + live) }));
    const bits = [j.cpu !== undefined ? formatCores(j.cpu).short : '', j.rssBytes ? bytes(j.rssBytes) : ''].filter(Boolean).join(' · ');
    if (bits) lines.push(h('span', { text: bits }));
  }
  stats.replaceChildren(...lines);
  // The body is only built while it is open: a closed row costs nothing.
  more.firstChild.firstChild.replaceChildren(...(open ? expandedBody(j, live, key, cores) : []));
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
  seenJobs.clear();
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
  if (last) settleOpen(seenJobs, now);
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
  openFromHash(location.hash);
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
