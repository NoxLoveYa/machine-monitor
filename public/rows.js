// The job row and the meter: built once, then updated in place. Machine data is only set as text.

import { h, setText, setAttr, setData, setHidden } from './dom.js';
import { duration, ago, bytes, clockTime, formatStat, formatCores, pctTone, ratioOf } from './format.js';
import { openJobs, fullValues, fullKey, toggleJob } from './url.js';

const KIND_TONE = { build: 'blue', test: 'green', analysis: 'violet' };
// Rows whose state is not "running" show the state in the badge instead of the kind.
const STATE_BADGE = { done: ['done', 'green'], failed: ['failed', 'red'], queued: ['queued', 'gray'], degraded: ['degraded', 'orange'] };
const CODE_SHORT = 240;

// A load meter: label and value on top, a 6 px track below. The fill is always full width; --p moves it (0..1).
export function meter(label) {
  const value = h('span', { class: 'meter-value' });
  const fill = h('div', { class: 'fill' });
  const name = h('span', { class: 'meter-label', text: label });
  const el = h('div', { class: 'meter' }, h('div', { class: 'meter-top' }, name, value), h('div', { class: 'track' }, fill));
  return { el, name, value, fill };
}

export function setMeter(m, pct, main, small) {
  const sig = `${pct}|${main}|${small}`;
  if (m.sig === sig) return;
  m.sig = sig;
  m.fill.style.setProperty('--p', ratioOf(pct));
  setData(m.fill, 'tone', pctTone(Number.isFinite(pct) ? pct : 0));
  m.value.replaceChildren(document.createTextNode(Number.isFinite(pct) ? main : '—'), ...(small ? [h('small', { text: small })] : []));
}

let jobSeq = 0;

// A job row: a button (the always visible part) and a region that opens under it. Spans, because a button holds phrasing content only.
// The machine chip (Projects view) sits inside .job-label, so the head's children keep their places.
export function createJob() {
  const id = `job-more-${++jobSeq}`;
  const title = h('span', { class: 'job-title' });
  const chip = h('span', { class: 'chip' });
  chip.hidden = true;
  const progress = h('span', { class: 'job-progress', hidden: true }, h('span', { class: 'job-bar', role: 'progressbar', 'aria-valuemin': '0', 'aria-valuemax': '100' }, h('i')), h('span', { class: 'job-pct' }), h('span', { class: 'job-caption' }));
  const head = h(
    'button',
    { class: 'job-head', type: 'button', 'aria-expanded': 'false', 'aria-controls': id },
    h('span', { class: 'badge' }),
    h('span', { class: 'job-main' }, h('span', { class: 'job-label' }, h('i', { class: 'run-dot' }), title, chip), h('span', { class: 'job-sub' })),
    h('span', { class: 'job-stats' }, h('b'), h('span')),
    h('i', { class: 'chev', 'aria-hidden': 'true' }),
    progress,
  );
  const more = h('div', { class: 'job-more', id, role: 'region', inert: true }, h('div', { class: 'job-more-inner' }, h('div', { class: 'job-body' })));
  const el = h('div', { class: 'job' }, head, more);
  const refresh = () => {
    if (el.jobData) updateJob(el, el.jobData.job, el.jobData.live, el.dataset.openKey, el.jobData.cores, el.jobData.opts);
  };
  head.addEventListener('click', () => {
    toggleJob(el.dataset.openKey);
    refresh();
  });
  more.addEventListener('click', (e) => {
    const b = e.target.closest?.('[data-full]');
    if (!b) return;
    const k = fullKey(el.dataset.openKey, b.getAttribute('data-full'));
    if (!fullValues.delete(k)) fullValues.add(k);
    el.built = null;
    refresh();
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

// The facts every row has, then what the collector listed, as [label, text, kind]. The texts move between polls (the clock, CPU,
// memory, a counter); the labels and the "code" values are what the open body is built from.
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

// The open body: its blocks, and the <dd> of each plain fact (in order), whose text is moved in place by every update.
function expandedBody(j, plain, code, key) {
  const blocks = [];
  const dds = [];
  if (plain.length) {
    blocks.push(
      h(
        'dl',
        { class: 'facts' },
        plain.map(([k, v]) => {
          const dd = h('dd', { text: v });
          dds.push(dd);
          return h('div', { class: 'fact' }, h('dt', { text: k }), dd);
        }),
      ),
    );
  }
  for (const [k, v] of code) blocks.push(statBlock(key, k, v));
  for (const s of j.sections || []) {
    const rows = [...(s.stats || []).map((x) => h('div', { class: 'item' }, h('span', { class: 'l', text: x.label }), h('span', { class: 'r' }, h('b', { text: formatStat(x) })))), ...(s.items || []).map((i) => h('div', { class: 'item' }, h('span', { class: 'l', text: i.label, title: i.label }), h('span', { class: 'r' }, i.value === '' || i.value === undefined ? '' : h('b', { text: formatStat(i) }))))];
    blocks.push(h('div', { class: 'job-block' }, s.title ? h('div', { class: 'job-block-title', text: s.title }) : null, h('div', { class: 'items' }, rows)));
  }
  if (j.log && j.log.length) blocks.push(h('div', { class: 'job-block' }, h('div', { class: 'job-block-title', text: 'Log (last lines)' }), h('pre', { class: 'code', text: j.log.join('\n') })));
  if (j.history && j.history.length) {
    blocks.push(h('div', { class: 'job-block' }, h('div', { class: 'job-block-title', text: 'History' }), h('div', { class: 'history' }, j.history.map((e) => h('div', {}, h('time', { text: clockTime(e.at) }), e.text)))));
  }
  return { blocks, dds };
}

// Fills (or refreshes) a row. `live` is the seconds since the data was taken, so counters tick between polls.
// `opts`: { chip: machine name (Projects view), dim: machine not live, lastSeenSec: seconds since an offline machine's last data }.
// Every write is skipped when the value is the same (a page with hundreds of rows must not touch the DOM once per second per row).
// The open body is rebuilt only when what it is made of changed (its fact labels, long values, sections, log, history), when the row
// was just opened, or after a "Show more" click; the moving facts (clock, CPU, memory, counters) are only written into their <dd>,
// so a text selection in the body survives a poll.
export function updateJob(el, j, live, key, cores, opts = {}) {
  const [head, more] = el.children;
  const [badge, main, stats, , progress] = head.children;
  const [, title, chip] = main.firstChild.children;
  const open = openJobs.has(key);
  el.jobData = { job: j, live, cores, opts };
  setData(el, 'openKey', key);
  setData(el, 'state', j.state);
  el.classList.toggle('open', open);
  el.classList.toggle('dim', opts.dim === true);
  setAttr(head, 'aria-expanded', open ? 'true' : 'false');
  setAttr(more, 'inert', open ? null : true);
  const [stateText, stateTone] = STATE_BADGE[j.state] || [j.kind, KIND_TONE[j.kind] || 'gray'];
  setData(badge, 'tone', stateTone);
  setText(badge, stateText);
  setText(title, j.label);
  setHidden(chip, !opts.chip);
  setText(chip, opts.chip || '');
  const p = j.progress;
  const { ratio, text, caption: captionText } = progressParts(p, live);
  const [bar, pct, caption] = progress.children;
  setHidden(progress, !p);
  if (p) {
    setHidden(bar, ratio === null);
    const fill = String(ratio === null ? 0 : Math.round(ratio * 1000) / 1000);
    if (progress.fill !== fill) {
      progress.fill = fill;
      bar.firstChild.style.setProperty('--p', fill);
    }
    if (ratio !== null) setAttr(bar, 'aria-valuenow', String(Math.floor(ratio * 100)));
    setAttr(progress, 'data-estimate', p.estimate ? true : null);
    setText(pct, text);
    setText(caption, captionText);
  }
  const quiet = j.state === 'running' && j.quietSec > 120 ? `log quiet ${duration(j.quietSec + live)}` : '';
  const sub = [opts.chip ? '' : j.project, j.children ? `${j.children} child ${j.children === 1 ? 'process' : 'processes'}` : '', j.summary, j.detail, quiet].filter(Boolean).join(' · ');
  setText(main.children[1], sub);
  if (main.children[1].title !== sub) main.children[1].title = sub;
  const [first, second] = stats.children;
  let a = '';
  let b = '';
  if (j.state === 'done' || j.state === 'failed') {
    a = `${j.state} ${ago((j.finishedAgoSec || 0) + live)}`;
    if (j.durationSec !== undefined) b = `${j.state === 'failed' ? 'after' : 'took'} ${duration(j.durationSec)}`;
  } else if (j.state === 'queued') {
    a = 'waiting';
  } else {
    if (j.elapsedSec !== undefined) a = duration(j.elapsedSec + live);
    b = [j.cpu !== undefined ? formatCores(j.cpu).short : '', j.rssBytes ? bytes(j.rssBytes) : ''].filter(Boolean).join(' · ');
  }
  if (Number.isFinite(opts.lastSeenSec) && j.state !== 'done' && j.state !== 'failed') b = `last seen ${ago(opts.lastSeenSec)}`;
  setText(first, a);
  setHidden(first, !a);
  setText(second, b);
  setHidden(second, !b);
  // The body is only built while it is open: a closed row costs nothing.
  const body = more.firstChild.firstChild;
  if (!open) {
    if (el.built) body.replaceChildren();
    el.built = null;
    return;
  }
  const facts = factsOf(j, live, cores);
  const plain = facts.filter(([, , kind]) => kind !== 'code');
  const code = facts.filter(([, , kind]) => kind === 'code');
  // The expanded "Show more" values of this row are part of what the body shows.
  const expanded = [...fullValues].filter((k) => k.startsWith(`${key}\0`)).join();
  const sig = JSON.stringify([j.state, plain.map(([k]) => k), code, j.sections, j.log, j.history, expanded]);
  if (!el.built || el.built.sig !== sig) {
    const { blocks, dds } = expandedBody(j, plain, code, key);
    body.replaceChildren(...blocks);
    el.built = { sig, dds };
  }
  el.built.dds.forEach((dd, i) => setText(dd, plain[i][1]));
}
