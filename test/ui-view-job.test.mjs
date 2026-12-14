import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { installDom } from './support/fake-dom.mjs';

// The job view (public/view-job.js) run against the fake DOM.

let dom;
afterEach(() => dom?.restore());

const machine = (now) => ({ id: 'a', name: 'Alpha', os: 'linux', status: 'online', updatedAt: now - 1000, intervalMs: 3000, health: { cpu: { pct: 10, cores: 4 } } });
const job = (id, done) => ({ id, kind: 'build', label: `job ${id}`, state: 'running', elapsedSec: 5, progress: { done, total: 100, label: `${done} of 100` } });

const mount = async (j, m = machine(Date.now())) => {
  dom = installDom();
  const { mountJob } = await import('../public/view-job.js');
  const view = mountJob();
  view.update({ job: j, machine: m }, { now: Date.now(), state: { projects: [] } });
  return view;
};

test('a running job with no total: the phase is the hero, the rest of the label and "no total reported" one quiet line, a hatched track under it', async () => {
  const view = await mount({ id: 'g', kind: 'analysis', label: 'Ghidra · sample', state: 'running', elapsedSec: 90, progress: { label: 'phase 4 · DecompilerSwitchAnalyzer' } });
  const hero = view.el.querySelector('.hero');
  assert.equal(hero.dataset.phased, '');
  assert.equal(view.el.querySelector('.phase').textContent, 'Phase 4');
  assert.equal(view.el.querySelector('.phase').hidden, false);
  assert.equal(view.el.querySelector('.big').hidden, true, 'no percentage');
  assert.equal(view.el.querySelector('.l1').hidden, true);
  assert.equal(view.el.querySelector('.l2').textContent, 'DecompilerSwitchAnalyzer · no total reported');
  const bar = view.el.querySelector('.bar.xl');
  assert.equal(bar.hidden, false);
  assert.equal(bar.dataset.indet, '', 'the card\'s hatched track, no head');
  // a job with a total is the percentage again: no phase, a real bar
  view.update({ job: { id: 'g', kind: 'analysis', label: 'x', state: 'running', elapsedSec: 90, progress: { done: 50, total: 100, label: '50 of 100' } }, machine: machine(Date.now()) }, { now: Date.now(), state: { projects: [] } });
  assert.equal(hero.dataset.phased, undefined);
  assert.equal(view.el.querySelector('.phase').hidden, true);
  assert.equal(bar.dataset.indet, undefined);
  assert.equal(bar.hidden, false);
  // a queued or finished job has no track at all
  view.update({ job: { id: 'g', kind: 'analysis', label: 'x', state: 'done', finishedAgoSec: 3 }, machine: machine(Date.now()) }, { now: Date.now(), state: { projects: [] } });
  assert.equal(view.el.querySelector('.bar.xl').dataset.indet, undefined);
});

test('the facts list holds what the header does not say: no project, machine, kind or state, nothing without a value; numbers are marked', async () => {
  const view = await mount({ id: 'g', kind: 'build', label: 'cargo build', state: 'running', elapsedSec: 5, stats: [{ label: 'Profile', value: 'debug' }, { label: 'rustc running', value: 6, kind: 'number' }, { label: 'Linker', value: '' }, { label: 'Peak memory', value: 3.6 * 1024 ** 3, kind: 'bytes' }] });
  const dl = view.el.querySelector('.kv');
  const labels = dl.querySelectorAll('dt').map((d) => d.textContent);
  assert.deepEqual(labels, ['Profile', 'rustc running', 'Peak memory']);
  assert.deepEqual(dl.querySelectorAll('dd').map((d) => d.dataset.num), [undefined, '', ''], 'a number or a size is brighter than a word');
  assert.deepEqual(dl.querySelectorAll('dt').map((d) => d.attrs.title), labels, 'the label is on one line and carries its text as a tooltip');
  assert.equal(dl.parent.hidden, false);
  const bare = await mount({ id: 'g', kind: 'build', label: 'cargo build', state: 'running', elapsedSec: 5 });
  assert.equal(bare.el.querySelector('.kv').parent.hidden, true, 'no facts: no block');
});

test('a log line is anatomy: the time (HH:MM:SS, the whole stamp as the tooltip) and the level are quiet spans, the message is the rest; nothing is lost from the text; a line without a time is the message alone', async () => {
  const log = ['2026-01-02 03:04:01 INFO  (Analyzer) Applied archive', '2026-01-02 03:04:02 WARN slow disk', '03:04:03 ERROR boom', '[03:04:04.250] plain message', 'no time here', '12:00:00', '2026-01-02T03:04:05Z done', '03:04:06 ERROR: boom', '[03:04:07] [INFO] bracketed', '03:04:08\tDEBUGGING x', '03:04:09 INFO'];
  const view = await mount({ id: 'g', kind: 'build', label: 'x', state: 'running', elapsedSec: 5, log });
  const lines = view.el.querySelectorAll('.log > div');
  const shown = (el) => (el ? el.children.filter((n) => !n.classes.has('sr-only')).map((n) => n.textContent).join('') : undefined);
  const anatomy = (d) => ({ ts: shown(d.querySelector('.ts')), title: d.querySelector('.ts')?.attrs.title, lv: shown(d.querySelector('.lv')), level: d.querySelector('.lv')?.dataset.level });
  assert.deepEqual(lines.map((d) => d.textContent), log, 'copied or read out, a line is the line as it was written: date, fraction, zone, brackets, blanks and all');
  assert.deepEqual(anatomy(lines[0]), { ts: '03:04:01', title: '2026-01-02 03:04:01', lv: 'INFO', level: 'info' });
  assert.equal(anatomy(lines[1]).level, 'warn');
  assert.deepEqual([anatomy(lines[2]).ts, anatomy(lines[2]).title, anatomy(lines[2]).lv], ['03:04:03', undefined, 'ERROR']);
  assert.equal(lines[2].classes.has('err'), true, 'an error line keeps .err');
  assert.deepEqual([anatomy(lines[3]).ts, anatomy(lines[3]).title, anatomy(lines[3]).lv], ['03:04:04', '03:04:04.250', undefined], 'a time with no level; its fraction is in the tooltip and in the hidden text');
  assert.equal(anatomy(lines[4]).ts, undefined);
  assert.equal(anatomy(lines[5]).ts, undefined, 'a bare time with no message is left alone');
  assert.equal(anatomy(lines[6]).title, '2026-01-02T03:04:05Z');
  assert.deepEqual(lines[7].children.map((n) => n.textContent), ['03:04:06', ' ', 'ERROR', ': boom'], 'the colon belongs to the message: no space is added after the level');
  assert.deepEqual([anatomy(lines[8]).ts, anatomy(lines[8]).title, anatomy(lines[8]).lv, anatomy(lines[8]).level], ['03:04:07', undefined, 'INFO', 'info'], '[INFO] is a level too; the brackets are hidden text');
  assert.equal(lines[8].querySelector('.lv').children.filter((n) => n.classes.has('sr-only')).length, 2);
  assert.equal(anatomy(lines[9]).lv, undefined, 'DEBUGGING is a word, not a level');
  assert.deepEqual([anatomy(lines[10]).ts, anatomy(lines[10]).lv], ['03:04:09', 'INFO'], 'a level with no message');
  // markup in a log line is text: the line holds only spans and text, and says what it was given
  const hostile = '03:04:01 <img src=x onerror=1>';
  const view2 = await mount({ id: 'g', kind: 'build', label: 'x', state: 'running', elapsedSec: 5, log: [hostile] });
  const line = view2.el.querySelectorAll('.log > div')[0];
  assert.equal(line.textContent, hostile);
  assert.deepEqual(line.children.filter((c) => c.tag !== '#text').map((c) => c.tag), ['span'], 'no element but the time\'s span');
  assert.equal(line.querySelectorAll('img').length, 0);
});

test('the tiles: the machine is "Machine" with one short line, the CPU says "of 16 cores"', async () => {
  const view = await mount({ id: 'g', kind: 'build', label: 'x', state: 'running', elapsedSec: 5, cpu: 2, rssBytes: 1024 ** 3 }, { ...machine(Date.now()), health: { cpu: { pct: 26, cores: 16 }, mem: { used: 59, total: 100 } } });
  const tiles = view.el.querySelectorAll('.tile');
  assert.equal(tiles[3].querySelector('.tl').textContent, 'Machine');
  assert.equal(tiles[3].querySelector('.ts').textContent, 'mem 59%');
  assert.equal(tiles[1].querySelector('.ts').textContent, 'of 16 cores');
});

test('the big percentage rolls while one job advances, and lands without a roll when the view is handed another job', async () => {
  dom = installDom();
  const frames = [];
  const saved = globalThis.requestAnimationFrame;
  globalThis.requestAnimationFrame = (fn) => frames.push(fn);
  try {
    const { mountJob } = await import('../public/view-job.js');
    const view = mountJob();
    const now = Date.now();
    const ctx = { now, state: { projects: [] } };
    const big = view.el.querySelector('.big');
    const strips = () => big.querySelectorAll('.s');
    view.update({ job: job('j1', 40), machine: machine(now) }, ctx);
    frames.splice(0).forEach((fn) => fn());
    const first = strips();
    assert.equal(first.length, 2);
    view.update({ job: job('j1', 41), machine: machine(now) }, ctx);
    assert.deepEqual(strips(), first, 'the same job: the strips roll');
    assert.equal('still' in big.dataset, false);
    view.update({ job: job('j2', 87), machine: machine(now) }, ctx);
    assert.notDeepEqual(strips(), first, 'another job: new strips, no roll from 41 to 87');
    assert.equal('still' in big.dataset, true, 'and they land still');
  } finally {
    if (saved) globalThis.requestAnimationFrame = saved;
    else delete globalThis.requestAnimationFrame;
  }
});

// ---- UX round 2: a fact that contradicts another one is not shown, and a tile with no value is not drawn ----

const factLabels = (view) => view.el.querySelectorAll('.kv dt').map((d) => d.textContent);
const shownTiles = (view) => view.el.querySelectorAll('.tile').filter((t) => !t.hidden).map((t) => t.querySelector('.tl').textContent);

test('26: the job pane never shows "Log quiet for" a span longer than the job\'s elapsed time', async () => {
  const quiet = (elapsedSec, quietSec) => ({ id: 'g', kind: 'build', label: 'cargo build', state: 'running', elapsedSec, quietSec });
  assert.deepEqual(factLabels(await mount(quiet(600, 300))), ['Log quiet for'], 'quiet for 5m of 10m: true, and shown');
  assert.deepEqual(factLabels(await mount(quiet(200, 900))), [], 'quiet for 15m in a job that ran 3m: it contradicts the elapsed time, so it is not shown');
  assert.deepEqual(factLabels(await mount(quiet(121, 3600))), []);
  assert.deepEqual(factLabels(await mount(quiet(3600, 3000))), ['Log quiet for']);
});

test('a CPU of 0.0 cores is not shown for a job whose log grew in the last poll', async () => {
  const j = (extra) => ({ id: 'g', kind: 'build', label: 'cargo build', state: 'running', elapsedSec: 90, cpu: 0, rssBytes: 2 ** 30, ...extra });
  assert.deepEqual(shownTiles(await mount(j({ quietSec: 1 }))), ['Elapsed', 'Memory', 'Machine'], 'the log just grew: it is not idle');
  assert.deepEqual(shownTiles(await mount(j({ quietSec: 200 }))), ['Elapsed', 'CPU', 'Memory', 'Machine'], 'quiet for a while: 0.0 cores is plausible');
  assert.deepEqual(shownTiles(await mount(j({ quietSec: 1, cpu: 150 }))), ['Elapsed', 'CPU', 'Memory', 'Machine'], 'a real number stays');
});

test('a tile with no value is not drawn: no dash, no "no data", no "no total reported"', async () => {
  const view = await mount({ id: 'g', kind: 'build', label: 'cargo build', state: 'running', elapsedSec: 90 });
  assert.deepEqual(shownTiles(view), ['Elapsed', 'Machine']);
  assert.equal(view.el.querySelector('.tiles').dataset.n, '2');
  const text = view.el.querySelectorAll('.tile').filter((t) => !t.hidden).map((t) => t.textContent).join(' ');
  assert.doesNotMatch(text, /—|no data|not running/);
  const done = await mount({ id: 'g', kind: 'build', label: 'x', state: 'done', finishedAgoSec: 3, durationSec: 80 });
  assert.deepEqual(shownTiles(done), ['Elapsed', 'Machine'], 'a finished job: how long it ran, and the machine');
  const nothing = await mount({ id: 'g', kind: 'build', label: 'x', state: 'done', finishedAgoSec: 3 }, { ...machine(Date.now()), status: 'offline', updatedAt: Date.now() - 600_000 });
  assert.equal(nothing.el.querySelector('.tiles').hidden, true, 'no value at all: not even the row of tiles');
});
