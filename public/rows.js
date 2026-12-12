// The job row and the meter: built once, then updated in place. Machine data is only set as text.

import { h, setText } from './dom.js';
import { duration, ago, bytes, clockTime, formatStat, formatCores } from './format.js';
import { openJobs, fullValues, fullKey, toggleJob } from './url.js';

const KIND_TONE = { build: 'blue', test: 'green', analysis: 'orange' };
// Rows whose state is not "running" show the state in the badge instead of the kind.
const STATE_BADGE = { done: ['done', 'green'], failed: ['failed', 'red'], queued: ['queued', 'gray'], degraded: ['degraded', 'orange'] };
const CODE_SHORT = 240;

const pctTone = (p) => (p >= 90 ? 'red' : p >= 70 ? 'orange' : 'blue');

export function meter(label) {
  const value = h('span', { class: 'meter-value' });
  const fill = h('div', { class: 'fill' });
  const el = h('div', { class: 'meter' }, h('div', { class: 'meter-top' }, h('span', { class: 'meter-label', text: label }), value), h('div', { class: 'track' }, fill));
  return { el, value, fill };
}

export function setMeter(m, pct, main, small) {
  const p = Number.isFinite(pct) ? Math.max(0, Math.min(100, pct)) : 0;
  m.fill.style.width = `${p}%`;
  m.fill.dataset.tone = pctTone(p);
  m.fill.style.setProperty('--tone', `var(--${pctTone(p)})`);
  m.value.replaceChildren(document.createTextNode(Number.isFinite(pct) ? main : '—'), ...(small ? [h('small', { text: small })] : []));
}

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

// The facts every row has, then what the collector listed, as [label, text, kind].
function factsOf(j, live, cores) {
  const facts = [];
  if (j.project) facts.push(['Project', j.project, 'text']);
  if (j.state === 'done' || j.state === 'failed') {
    facts.push([j.state === 'failed' ? 'Failed' : 'Finished', ago((j.finishedAgoSec || 0) + live), 'text']);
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
    blocks.push(h('div', { class: 'job-block' }, h('div', { class: 'job-block-title', text: 'History' }), h('div', { class: 'history' }, j.history.map((e) => h('div', {}, h('time', { text: clockTime(e.at) }), e.text)))));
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
    lines.push(h('b', { text: `${j.state} ${ago((j.finishedAgoSec || 0) + live)}` }));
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
