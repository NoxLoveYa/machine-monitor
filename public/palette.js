// The command palette's data side, pure: the fuzzy matcher, the index of what can be opened, and the search over it. No DOM,
// no clock (the time is an argument), so all of it is tested with invented data. The dialog itself is palette-ui.js.

import { agoShort, duration, jobDot, kindTone, machineDot, OS_NAME, stateWord, STATUS } from './format.js';
import { kindIcon, machineIcon } from './icons.js';
import { hasSource, isGroup, isLiveEntry, machineOf, namer, placementWords } from './journal-model.js';
import { jobTitle } from './label.js';
import { countedJobs, finishedAge, groupJobs, groupSentence, isLive, isStale, jobSince, lastSeen, progressOf, runsOf, runsOn } from './model.js';
import { SEVERITY_WORDS } from './notify-model.js';

const MAX_RESULTS = 50;
const WORD_START = new Set([' ', '/', '-', '_', '·', '.']);
const MAX_SKIP_PENALTY = 20;
const TYPE_ORDER = { action: 0, view: 1, filter: 1, alert: 1, machine: 2, group: 3, job: 4 };
const JOB_TONE = { running: 'blue', done: 'green', failed: 'red', degraded: 'orange' };
const PREFIX_TYPE = { '>': 'action', '@': 'machine', '#': 'group', '!': 'job' };

// One character folded for matching: lower case, accent removed ("É" -> "e"). Same length as the input, so ranges stay valid.
const fold = (s) => s.replace(/[\s\S]/g, (c) => (c.normalize('NFD')[0] || c).toLowerCase()[0]);

// Matches one token (a subsequence) starting the scan at `from`; -> { score, at: [indexes] } or null.
function scan(token, text, from, starts) {
  const at = [];
  let pos = from;
  for (const q of token.split('')) {
    const i = text.indexOf(q, pos);
    if (i < 0) return null;
    at.push(i);
    pos = i + 1;
  }
  let score = 0;
  let skipped = 0;
  at.forEach((i, n) => {
    score += 1;
    if (starts.has(i)) score += 8;
    if (i === 0) score += 5;
    if (n > 0) {
      if (i === at[n - 1] + 1) score += 4;
      else skipped += i - at[n - 1] - 1;
    }
  });
  return { score: score - Math.min(skipped, MAX_SKIP_PENALTY), at };
}

// A match that reads as the token written out: its letters are consecutive and it starts a word (or is three letters or more: that is
// no coincidence), or every letter starts a word ("ct" is the initials of "cargo test"). Two letters that happen to touch in the middle
// of a word ("ct" in "Projects") are not one: they are ranked by score only. Initials are at most four letters: "b a c k g r o u n d"
// is no more the word "background" than the ten words are one.
const runs = (at, starts) => (at.every((i, n) => n === 0 || i === at[n - 1] + 1) && (at.length >= 3 || starts.has(at[0]))) || (at.length <= 4 && at.every((i) => starts.has(i)));

// The best match of one token: the greedy scan from the start, and one scan from each place the first letter occurs; the best score
// wins, and a contiguous match (the token as it is written) beats a scattered one of any score.
function bestOf(token, text, starts) {
  let best = scan(token, text, 0, starts);
  if (!best) return null;
  best.run = runs(best.at, starts);
  for (let w = text.indexOf(token[0]); w >= 0; w = text.indexOf(token[0], w + 1)) {
    const m = scan(token, text, w, starts);
    if (!m) continue;
    m.run = runs(m.at, starts);
    if (m.run !== best.run ? m.run : m.score > best.score) best = m;
  }
  return best;
}

// fuzzy(query, text) -> { score, ranges, contiguous, spread } or null. Case- and accent-insensitive. The query is split on spaces; every
// token must be a subsequence of the text. Per matched character +1, +8 at a word start (index 0 or after one of " /-_·."), +5 at
// index 0, +4 when it continues a run, and -1 per character skipped between matches (at most -20 per token). `ranges` are the
// half-open [start, end) index pairs worth marking, merged where they touch: a run of two or more characters, or a character that
// starts a word (a lone letter in the middle of a word is noise). `contiguous`: every token is written out in the text as it is;
// `spread`: over how many words the letters of the most scattered token lie (0 when every token is contiguous). An empty query
// matches everything with score 0.
export function fuzzy(query, text) {
  const tokens = fold(String(query)).split(/\s+/).filter(Boolean);
  if (!tokens.length) return { score: 0, ranges: [] };
  const hay = fold(String(text));
  const starts = new Set();
  for (let i = 0; i < hay.length; i++) if (i === 0 || WORD_START.has(hay[i - 1])) starts.add(i);
  const wordOf = [];
  let word = -1;
  for (let i = 0; i < hay.length; i++) wordOf.push(starts.has(i) ? ++word : word);
  let score = 0;
  let spread = 0;
  const hit = new Set();
  for (const token of tokens) {
    const m = bestOf(token, hay, starts);
    if (!m) return null;
    score += m.score;
    if (!m.run) spread = Math.max(spread, new Set(m.at.map((i) => wordOf[i])).size);
    for (const i of m.at) hit.add(i);
  }
  const ranges = [];
  for (const i of [...hit].sort((a, b) => a - b)) {
    const last = ranges[ranges.length - 1];
    if (last && last[1] === i) last[1] = i + 1;
    else ranges.push([i, i + 1]);
  }
  return { score, ranges: ranges.filter(([s, e]) => e - s >= 2 || starts.has(s)), contiguous: spread === 0, spread };
}

const item = (id, type, title, sub, target, extra = {}) => ({ id, type, title, sub, target, keywords: '', ...extra });

const jobText = (j, extraSec, stale = '', age = 0) => {
  if (stale) return stale;
  if (j.state === 'running' || j.state === 'degraded') return j.elapsedSec === undefined ? j.state : `${j.state} ${duration(j.elapsedSec + extraSec)}`;
  if (j.state === 'done' || j.state === 'failed' || j.state === 'stopped') return Number.isFinite(j.finishedAgoSec) ? `${j.state} ${agoShort(age)}` : j.state;
  return stateWord(j.state || 'job');
};

// What the palette can open, in index order: actions, views, filters, machines, groups, jobs. `state` is a normalized state,
// `now` the page clock (ms). `opts`: { view, filter, keysOn, anyOpen }. Ids are stable across polls (a machine, a group key, a job key).
// `attention` marks what the empty query lists first: the unread alerts. `alerts`: [{ alert, read }] of notify-model.js, the open ones.
export function buildIndex(state, now, { view = '', filter = '', keysOn = true, shaderOn = true, alerts = [] } = {}) {
  const extra = Math.max(0, (now - state.generatedAt) / 1000);
  const out = [];
  // `icon` is an icon name of icons.js, `right` the small text at the end of the row (a keycap for a view).
  for (const { alert: a, read } of alerts) {
    const [, word] = SEVERITY_WORDS[a.sev] || SEVERITY_WORDS.info;
    const bad = a.sev === 'critical' || a.sev === 'error';
    out.push(item(`alert:${a.id}`, 'alert', a.title, [word.toLowerCase(), a.groupTitle === 'Fleet' ? '' : a.groupTitle, a.sub].filter(Boolean).join(' · '), { kind: 'alert', id: a.id }, { tone: read ? 'gray' : bad ? 'red' : 'orange', iconTone: read ? 'gray' : bad ? 'red' : 'orange', st: read ? 'stale' : bad ? 'bad' : 'warn', icon: 'warn', right: read ? 'read alert' : 'alert', keywords: `${a.kind} alert`, attention: !read }));
  }
  out.push(item('action:alerts', 'action', 'Open alerts', '', { kind: 'action', name: 'alerts' }, { keywords: 'alerts notifications bell unread errors', icon: 'warn', right: 'action' }));
  out.push(item('action:read-all', 'action', 'Mark all read', '', { kind: 'action', name: 'read-all' }, { keywords: 'alerts read clear dismiss', icon: 'ok', right: 'action' }));
  out.push(item('action:keys', 'action', keysOn ? 'Turn single-key shortcuts off' : 'Turn single-key shortcuts on', '', { kind: 'action', name: 'keys' }, { keywords: 'keyboard keys 1 2 3', icon: 'cog', right: 'action' }));
  out.push(item('action:shader', 'action', shaderOn ? 'Turn the background animation off' : 'Turn the background animation on', '', { kind: 'action', name: 'shader' }, { keywords: 'shader background gpu beams animation motion', icon: 'pulse', right: 'action' }));
  out.push(item('action:help', 'action', 'Keyboard shortcuts', '', { kind: 'action', name: 'help' }, { keywords: 'keys help ?', icon: 'queue', right: 'action' }));
  if (hasSource(state)) out.push(item('action:jobs', 'action', 'Show Jobs', '', { kind: 'action', name: 'jobs', filter: { t: 'split' } }, { keywords: 'jobs job split scheduler history placement where ran', icon: 'queue', right: 'action' }));
  [['overview', 'Overview', '', 'grid'], ['projects', 'Branches', '1', 'branch'], ['machines', 'Machines', '2', 'desktop'], ['activity', 'Recently finished', '3', 'ok']].forEach(([id, title, key, glyph]) => {
    out.push(item(`view:${id}`, 'view', title, 'view', { kind: 'view', view: id }, { key, current: view === id, icon: glyph, iconTone: id === 'projects' ? 'violet' : 'neutral', right: 'view' }));
  });
  for (const [f, title, glyph] of [['running', 'Show running only', 'pulse'], ['', 'Show all', 'grid']]) {
    if (f === filter) continue;
    out.push(item(`filter:${f || 'all'}`, 'filter', title, '', { kind: 'filter', f }, { icon: glyph, right: 'filter' }));
  }
  for (const m of state.machines) {
    const live = isLive(m);
    const hl = m.health || {};
    const running = countedJobs(state, m).filter((j) => j.state === 'running' || j.state === 'degraded').length + runsOn(state, m.id).filter((r) => r.e.state === 'running' && r.originLive && !r.gone).length; // as the fleet strip counts
    const jobsText = !running ? '' : live ? `${running} running` : `${running} not seen`;
    const status = (STATUS[m.paused ? 'paused' : m.status] || STATUS.offline)[1].toLowerCase();
    const sub = [status, jobsText, live && Number.isFinite(hl.cpu?.pct) ? `CPU ${Math.round(hl.cpu.pct)}%` : ''].filter(Boolean).join(' · ');
    const tone = (STATUS[m.paused ? 'paused' : m.status] || STATUS.offline)[0];
    out.push(item(`machine:${m.id}`, 'machine', m.name || m.id, sub, { kind: 'machine', id: m.id }, { tone, iconTone: 'neutral', st: machineDot(tone), icon: machineIcon(m), right: OS_NAME[m.os] || m.os || 'machine', keywords: `${OS_NAME[m.os] || m.os || ''} ${m.id}` }));
  }
  for (const g of groupJobs(state)) {
    const sentence = groupSentence(g, now).map((c) => (c.more ? c.verb : `${c.verb}${c.machines.length ? ` on ${c.machines.join(', ')}` : ''}`)).join(' · ');
    const name = g.type === 'project' ? `${g.name} / ${g.worktree}` : g.name;
    out.push(item(`group:${g.key}`, 'group', name, g.idle ? `idle · ${g.machines.join(', ')}` : sentence || 'quiet', { kind: 'group', key: g.key }, { keywords: g.projectId, tone: 'violet', icon: 'branch', right: g.type === 'project' ? 'project' : 'group' }));
    for (const r of g.rows) {
      if (r.run) continue; // a journal entry: indexed below, with the gates
      const j = r.job;
      const m = state.machines.find((x) => x.id === r.machineId);
      const stale = isStale(m, j);
      const where = g.type === 'unassigned' ? '' : name;
      const pct = !stale && (j.state === 'running' || j.state === 'degraded') ? progressOf(j, jobSince(m, now)).pct : null;
      out.push(item(`job:${r.key}`, 'job', jobTitle({ label: j.label || j.id }), [r.machineName, where, jobText(j, extra, stale ? lastSeen(m, now) : '', finishedAge(m, j, now, extra))].filter(Boolean).join(' · '), { kind: 'job', key: r.key }, { tone: stale ? 'gray' : JOB_TONE[j.state] || 'gray', iconTone: stale ? 'gray' : j.state === 'queued' ? 'gray' : kindTone(j.kind), st: jobDot(j.state, stale), icon: kindIcon(j.kind), right: pct !== null ? `${pct}%` : stale ? 'last seen' : stateWord(j.state), keywords: `${j.kind || ''} ${j.project || ''} ${j.label || ''}` }));
    }
  }
  // the jobs of the job journal (and its gates): found by label, class, machine and run id (`!`)
  const nameOf = namer(state.machines);
  for (const { e, m, j, originLive, gone: flagged } of runsOf(state)) {
    // `gone`: a live entry whose dispatcher process is gone is not running: grey, with the words of its section (when its dispatcher
    // machine does not answer, the flag is its old file's and the entry reads "last seen")
    const gone = flagged && originLive;
    const stale = isStale(m, j) || !originLive || gone; // originLive is false only for a live entry whose dispatcher machine does not answer
    const on = machineOf(e);
    const pct = !stale && j.state === 'running' ? progressOf(j, jobSince(m, now)).pct : null;
    const runIds = e.attempts.flatMap((a) => [a.runId, a.machine]).filter(Boolean).join(' ');
    out.push(item(`run:${e.key}`, 'job', jobTitle(e), [on ? nameOf(on) : isLiveEntry(e) ? 'waiting' : 'no machine', e.class, gone ? 'dispatcher gone' : jobText(j, extra, stale ? lastSeen(m, now) : '', finishedAge(m, j, now, extra)), placementWords(e)].filter(Boolean).join(' · '), { kind: 'run', key: e.key }, { tone: stale ? 'gray' : JOB_TONE[j.state] || 'gray', iconTone: stale ? 'gray' : j.state === 'queued' ? 'gray' : kindTone(j.kind), st: jobDot(j.state, stale), icon: isGroup(e) ? 'check' : kindIcon(e.kind), right: gone ? 'gone' : pct !== null ? `${pct}%` : stale ? 'last seen' : stateWord(j.state), keywords: `${e.kind} ${e.project} ${e.class} ${e.id} ${e.label} ${e.command || ''} ${runIds}` }));
  }
  return out;
}

// The prefix of a query picks one kind of item: `>` actions, `@` machines, `#` groups, `!` jobs. -> { type, text }.
export function parseQuery(raw) {
  const q = String(raw).trimStart();
  const type = PREFIX_TYPE[q[0]];
  return type ? { type, text: q.slice(1) } : { type: '', text: q };
}

const rank = (a, b) => Number(b.contiguous) - Number(a.contiguous) || b.score - a.score || (TYPE_ORDER[a.item.type] ?? 9) - (TYPE_ORDER[b.item.type] ?? 9) || a.order - b.order;

// The results for a query: [{ item, ranges }], at most 50. `ranges` are the matched parts of the title only. Order: score, then
// type (actions, views, machines, groups, jobs), then index order. An empty query lists attention items, then views, then filters.
export function search(index, raw, limit = MAX_RESULTS) {
  const { type, text } = parseQuery(raw);
  const pool = type ? index.filter((i) => i.type === type) : index;
  if (!text.trim()) {
    if (type) return pool.slice(0, limit).map((i) => ({ item: i, ranges: [] }));
    const pick = (fn) => pool.filter(fn).map((i) => ({ item: i, ranges: [] }));
    return [...pick((i) => i.attention), ...pick((i) => i.type === 'view'), ...pick((i) => i.type === 'filter')].slice(0, limit);
  }
  const hits = [];
  pool.forEach((i, order) => {
    const m = fuzzy(text, `${i.title} ${i.sub} ${i.keywords}`);
    if (!m) return;
    const ranges = m.ranges.filter(([s]) => s < i.title.length).map(([s, e]) => [s, Math.min(e, i.title.length)]);
    hits.push({ item: i, ranges, score: m.score, order, contiguous: m.contiguous, spread: m.spread });
  });
  // Something is written out as typed: a result whose letters are scattered over three words or more is a coincidence ("background
  // animation off" is not "cargo test"), and goes. With nothing contiguous, the loose matches are all there is.
  const keep = hits.some((x) => x.contiguous) ? hits.filter((x) => x.contiguous || x.spread < 3) : hits;
  return keep.sort(rank).slice(0, limit).map(({ item: i, ranges }) => ({ item: i, ranges }));
}

// The text pieces of a title around its matched ranges: [{ text, mark }]. The dialog builds <mark> elements from them.
export function pieces(title, ranges) {
  const out = [];
  let at = 0;
  for (const [s, e] of ranges) {
    if (s > at) out.push({ text: title.slice(at, s), mark: false });
    out.push({ text: title.slice(s, e), mark: true });
    at = e;
  }
  if (at < title.length) out.push({ text: title.slice(at), mark: false });
  return out;
}
