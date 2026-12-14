import test from 'node:test';
import assert from 'node:assert/strict';
import { fuzzy, buildIndex, search, parseQuery, pieces } from '../public/palette.js';
import { keyAction } from '../public/keys.js';
import { normalizeState } from '../public/model.js';
import { deriveAlerts } from '../public/notify-model.js';

const T = 1_000_000_000_000;

test('fuzzy: a subsequence matches and its ranges are half-open and merged', () => {
  assert.deepEqual(fuzzy('dsk', 'Desktop').ranges, [[0, 1], [2, 4]]);
  assert.deepEqual(fuzzy('desk', 'Desktop').ranges, [[0, 4]]);
  assert.ok(fuzzy('wtx', 'App / wt-x'));
  assert.deepEqual(fuzzy('wtx', 'App / wt-x').ranges, [[6, 8], [9, 10]]);
  assert.equal(fuzzy('xyz', 'Desktop'), null);
  assert.deepEqual(fuzzy('', 'anything'), { score: 0, ranges: [] });
});

test('fuzzy: word starts and runs score higher, skipped characters cost', () => {
  assert.ok(fuzzy('cb', 'cargo build').score > fuzzy('cb', 'scab').score, 'cb: cargo build above scab');
  assert.ok(fuzzy('des', 'Desktop').score > fuzzy('des', 'daemons').score, 'des: Desktop above daemons');
  // a long gap is capped at -20 per token
  const far = fuzzy('ab', `a${'x'.repeat(100)}b`);
  assert.equal(far.score, 14 + 1 - 20, 'a at index 0 (1 + 8 + 5), b mid-word (1), 100 skipped capped at 20');
});

test('fuzzy: every space-separated token must match, in any order', () => {
  assert.ok(fuzzy('app lap', 'App / wt-x Laptop'));
  assert.equal(fuzzy('app mac', 'App / wt-x Laptop'), null);
  assert.deepEqual(fuzzy('lap app', 'App / wt-x Laptop').ranges, [[0, 3], [11, 14]]);
});

test('fuzzy: case and accents do not matter, and ranges point into the original text', () => {
  const m = fuzzy('resume', 'Résumé');
  assert.ok(m);
  assert.deepEqual(m.ranges, [[0, 6]]);
  assert.ok(fuzzy('RÉSUMÉ', 'resume'));
});

test('fuzzy: only runs of two or more characters and word-initial letters are marked; a lone letter inside a word is not', () => {
  assert.deepEqual(fuzzy('dk', 'Desktop').ranges, [[0, 1]], 'D starts the word, the k in the middle of it is noise');
  assert.deepEqual(fuzzy('cgb', 'cargo build').ranges, [[0, 1], [6, 7]], 'the g inside "cargo" is dropped, the two word initials stay');
  assert.deepEqual(fuzzy('cb', 'cargo build').ranges, [[0, 1], [6, 7]], 'two word initials');
  assert.deepEqual(fuzzy('build', 'cargo build').ranges, [[6, 11]], 'a written-out word is one run');
  assert.deepEqual(fuzzy('rgb', 'cargo build').ranges, [[2, 4], [6, 7]], 'a run of two, then a word initial');
});

test('fuzzy: reports whether every token is written out as typed, and how many words a scattered one is spread over', () => {
  assert.deepEqual([fuzzy('anim', 'the animation off').contiguous, fuzzy('anim', 'the animation off').spread], [true, 0]);
  const scattered = fuzzy('background', 'b a c k g r o u n d');
  assert.equal(scattered.contiguous, false);
  assert.ok(scattered.spread >= 3, `spread over ${scattered.spread} words`);
  assert.equal(fuzzy('dsk', 'Desktop').contiguous, false);
  assert.equal(fuzzy('dsk', 'Desktop').spread, 1, 'inside one word');
});

test('pieces: the title around its ranges', () => {
  assert.deepEqual(pieces('Desktop', [[0, 1], [2, 4]]), [{ text: 'D', mark: true }, { text: 'e', mark: false }, { text: 'sk', mark: true }, { text: 'top', mark: false }]);
  assert.deepEqual(pieces('abc', []), [{ text: 'abc', mark: false }]);
});

const job = (id, extra) => ({ id, kind: 'build', label: id, state: 'running', elapsedSec: 94, ...extra });
const machine = (id, name, jobs, extra = {}) => ({ id, name, os: 'linux', transport: 'ssh', status: 'online', updatedAt: T, jobs, ...extra });
const state = () =>
  normalizeState({
    generatedAt: T,
    projects: [{ id: 'app', name: 'App', machines: ['desktop', 'laptop'] }],
    machines: [
      machine('desktop', 'Desktop', [job('cargo test', { projectId: 'app', worktree: 'wt-x' }), job('old', { state: 'failed', finishedAgoSec: 120, projectId: 'app', worktree: 'wt-x' })], { health: { cpu: { pct: 62 } } }),
      machine('laptop', 'Laptop', [job('docs', { state: 'done', finishedAgoSec: 7200, projectId: 'app', worktree: 'main' })], { status: 'offline' }),
    ],
  });

test('buildIndex: one item per machine, group and job, with stable ids', () => {
  const a = buildIndex(state(), T);
  const ids = a.map((i) => i.id);
  assert.ok(ids.includes('machine:desktop') && ids.includes('machine:laptop'));
  assert.ok(ids.includes('job:desktop/cargo test') && ids.includes('job:desktop/old') && ids.includes('job:laptop/docs'));
  assert.ok(ids.includes('group:app\0wt-x') && ids.includes('group:app\0main'));
  assert.deepEqual(ids.filter((i) => i.startsWith('view:')), ['view:overview', 'view:projects', 'view:machines', 'view:activity']);
  const later = buildIndex(state(), T + 5000).map((i) => i.id);
  assert.deepEqual(later, ids, 'the same data at another time gives the same ids in the same order');
  const job1 = a.find((i) => i.id === 'job:desktop/cargo test');
  assert.equal(job1.sub, 'Desktop · App / wt-x · running 1m 34s');
  assert.equal(a.find((i) => i.id === 'machine:desktop').sub, 'online · 1 running · CPU 62%');
});

test('buildIndex: a machine that does not answer has "not seen" jobs, not running ones', () => {
  const s = normalizeState({ generatedAt: T, machines: [machine('desktop', 'Desktop', [job('a'), job('b', { state: 'degraded' })], { status: 'offline' }), machine('laptop', 'Laptop', [job('c')], { status: 'online', paused: true })] });
  const items = buildIndex(s, T);
  assert.equal(items.find((i) => i.id === 'machine:desktop').sub, 'offline · 2 not seen');
  assert.equal(items.find((i) => i.id === 'machine:laptop').sub, 'paused · 1 not seen');
});

test('buildIndex: filters and actions follow the page settings', () => {
  const ids = (opts) => buildIndex(state(), T, opts).map((i) => i.id);
  assert.ok(!ids({ filter: 'running' }).includes('filter:running'), 'the filter that is on is not offered');
  assert.ok(ids({ filter: 'running' }).includes('filter:all'));
  assert.ok(ids({}).includes('action:shader'));
  assert.equal(buildIndex(state(), T, { shaderOn: false }).find((i) => i.id === 'action:shader').title, 'Turn the background animation on');
  assert.equal(buildIndex(state(), T, { keysOn: false }).find((i) => i.id === 'action:keys').title, 'Turn single-key shortcuts on');
});

test('parseQuery: a prefix picks one kind of item', () => {
  assert.deepEqual(parseQuery('>close'), { type: 'action', text: 'close' });
  assert.deepEqual(parseQuery('@desk'), { type: 'machine', text: 'desk' });
  assert.deepEqual(parseQuery('#app'), { type: 'group', text: 'app' });
  assert.deepEqual(parseQuery('!cargo'), { type: 'job', text: 'cargo' });
  assert.deepEqual(parseQuery('plain'), { type: '', text: 'plain' });
});

test('search: results by score, then type; prefixes narrow; the empty query lists the unread alerts first', () => {
  const s = state();
  const alerts = deriveAlerts(s, T).map((alert) => ({ alert, read: false }));
  assert.ok(alerts.length > 0, 'the state has something to alert on');
  const index = buildIndex(s, T, { alerts });
  const titles = (q) => search(index, q).map((r) => r.item.title);
  assert.equal(titles('cargo')[0], 'cargo test');
  assert.deepEqual(search(index, 'dsk')[0].ranges, [[0, 1], [2, 4]], 'ranges cover the title only');
  assert.deepEqual(titles('@'), ['Desktop', 'Laptop']);
  assert.equal(titles('!old')[0], 'old', 'the best title match first; jobs only');
  assert.ok(search(index, '!old').every((r) => r.item.type === 'job'));
  assert.ok(titles('>').every((t) => /shortcut|animation|Keyboard|alerts|read/.test(t)));
  assert.deepEqual(titles('#wt'), ['App / wt-x']);
  assert.deepEqual(titles('zzzz'), []);
  const empty = search(index, '').map((r) => r.item.id);
  assert.deepEqual(empty.slice(0, alerts.length), alerts.map((a) => `alert:${a.alert.id}`), 'the unread alerts, in their order, before the views');
  assert.ok(empty.indexOf('view:projects') >= alerts.length);
  assert.ok(!empty.some((id) => id.startsWith('machine:') || id.startsWith('job:')), 'a machine or a job is no attention item of its own any more: its alert is');
  assert.ok(empty.includes('filter:running'));
  assert.equal(empty.includes('filter:attention'), false, '"Show attention" is gone: Open alerts replaces it');
  const read = buildIndex(s, T, { alerts: alerts.map((a) => ({ ...a, read: true })) });
  assert.equal(search(read, '').some((r) => r.item.id.startsWith('alert:')), false, 'read alerts are not listed under the empty query');
  assert.equal(search(index, '>alerts')[0].item.title, 'Open alerts');
  assert.equal(search(index, '>mark')[0].item.title, 'Mark all read');
});

test('search: a query written out as typed drops the matches that only scatter its letters over three words or more ("background animation off" is not "cargo test")', () => {
  const index = buildIndex(state(), T);
  const titles = (q) => search(index, q).map((r) => r.item.title);
  assert.ok(index.some((i) => i.title === 'cargo test'), 'the job that used to match');
  assert.deepEqual(titles('background animation off'), ['Turn the background animation off'], 'only the action: no cargo, no old');
  assert.deepEqual(titles('cargo'), ['cargo test'], '"cargo" is not the c, a, r, g, o of "Turn the background animation off" (that was the bug: letters picked out of four words)');
  assert.deepEqual(titles('animation'), ['Turn the background animation off']);
  assert.deepEqual(search(index, 'background animation off')[0].ranges, [[9, 19], [20, 29], [30, 33]].map(([s, e]) => [s, e]), 'every written-out word is marked, whole');
  // with nothing written out anywhere the loose matches are all there is: "dsk" still finds Desktop
  assert.equal(titles('dsk')[0], 'Desktop');
});

test('search: the initials of two words are the query written out ("ct" is "cargo test"), two letters that touch inside a word are not ("Projects")', () => {
  const index = buildIndex(state(), T);
  const titles = (q) => search(index, q).map((r) => r.item.title);
  assert.ok(index.some((i) => i.title === 'Projects'), 'the view that used to win');
  assert.equal(titles('ct')[0], 'cargo test');
  assert.ok(titles('ct').includes('Projects'), 'still found, by score');
  assert.deepEqual([fuzzy('ct', 'Projects').contiguous, fuzzy('ct', 'Projects').spread], [false, 1], 'not written out, but inside one word: ranked by score, never dropped');
  assert.equal(fuzzy('ct', 'cargo test').contiguous, true);
  assert.equal(titles('cargo')[0], 'cargo test');
  assert.ok(!titles('cargo').includes('Turn the background animation off'));
  assert.ok(!titles('background animation off').includes('cargo test'));
});

test('search: contiguous matches rank above scattered ones, whatever their score', () => {
  const s = normalizeState({ generatedAt: T, machines: [machine('m', 'M', ['xbxuxixlxd', 'a build job', 'b u i l d'].map((id) => job(id, { kind: 'bench' })))] });
  const out = search(buildIndex(s, T), '!build').map((r) => r.item.title);
  assert.equal(out[0], 'a build job', 'written out: first');
  assert.deepEqual(out, ['a build job', 'xbxuxixlxd'], 'one word of scattered letters stays below it; letters over five words ("b u i l d") are a coincidence and go');
});

test('search: at most 50 results', () => {
  const many = normalizeState({ generatedAt: T, machines: [machine('m', 'M', Array.from({ length: 80 }, (_, i) => job(`job ${i}`)))] });
  assert.equal(search(buildIndex(many, T), 'job').length, 50);
});

test('keyAction: Ctrl/Cmd K always, single keys only outside fields and when on', () => {
  const key = (k, extra = {}) => ({ key: k, ...extra });
  assert.equal(keyAction(key('k', { ctrlKey: true })), 'palette-toggle');
  assert.equal(keyAction(key('K', { metaKey: true }), { typing: true }), 'palette-toggle', 'also in a field');
  assert.equal(keyAction(key('k', { ctrlKey: true }), { paletteOpen: true }), 'palette-toggle', 'and to close it');
  assert.equal(keyAction(key('/')), 'palette');
  assert.equal(keyAction(key('?', { shiftKey: true })), 'help');
  assert.deepEqual(['1', '2', '3'].map((k) => keyAction(key(k))), ['view:projects', 'view:machines', 'view:activity']);
  assert.equal(keyAction(key('Escape')), 'escape');
  // No letter is a shortcut but the alert keys: the first character of a search typed from the list ("job") must reach the search field.
  for (const letter of 'jkabcdefghilmopqstuvwxyz') assert.equal(keyAction(key(letter)), null, letter);
  assert.deepEqual([keyAction(key('n')), keyAction(key('r')), keyAction(key('R', { shiftKey: true }))], ['alerts', 'read', 'read-all'], 'n opens the alerts; r and Shift+R read (the page answers them only while the panel is open)');
  assert.equal(keyAction(key('R')), null, 'L4: an "R" without Shift is Caps Lock, not Shift+R (and it is not "r" either)');
  assert.equal(keyAction(key('R', { shiftKey: true }), { keysOn: false }), null);
  assert.deepEqual(['n', 'r'].map((k) => keyAction(key(k), { keysOn: false })), [null, null], 'the single-key switch covers them');
  assert.deepEqual(['n', 'r'].map((k) => keyAction(key(k), { typing: true })), [null, null], 'and a field');
  assert.equal(keyAction(key('1'), { typing: true }), null);
  assert.equal(keyAction(key('1', { altKey: true })), null);
  assert.equal(keyAction(key('1', { ctrlKey: true })), null);
  assert.equal(keyAction(key('1'), { paletteOpen: true }), null);
  assert.equal(keyAction(key('Escape'), { paletteOpen: true }), null, 'the dialog closes itself');
  assert.equal(keyAction(key('1'), { keysOn: false }), null, 'single keys can be turned off');
  assert.equal(keyAction(key('Escape'), { keysOn: false }), 'escape', 'Esc is not a single-character shortcut');
  assert.equal(keyAction(key('k', { ctrlKey: true }), { keysOn: false }), 'palette-toggle');
});

test('buildIndex: every item has an icon and a right-hand word; a job of an offline machine says "last seen"', () => {
  const idx = buildIndex(state(), T + 300_000);
  const byId = (id) => idx.find((i) => i.id === id);
  assert.equal(byId('machine:desktop').icon, 'server');
  assert.equal(byId('machine:desktop').right, 'Linux');
  assert.equal(byId('group:app\0wt-x').icon, 'branch');
  assert.equal(byId('job:desktop/old').icon, 'build', 'a failed job keeps its kind icon');
  assert.equal(byId('job:desktop/old').st, 'bad', 'and says it failed with the corner dot');
  assert.equal(byId('job:desktop/old').iconTone, 'blue', 'the tint is the kind');
  assert.deepEqual([byId('machine:desktop').iconTone, byId('machine:desktop').st], ['neutral', 'ok'], 'a machine is neutral glass with a status dot');
  assert.equal(byId('job:desktop/old').right, 'failed');
  assert.equal(byId('job:desktop/cargo test').icon, 'build');
  assert.equal(byId('view:machines').right, 'view');
  assert.ok(idx.every((i) => typeof i.icon === 'string' && i.icon && typeof i.right === 'string' && i.right), 'no item without an icon or a right-hand word');
  const off = buildIndex(normalizeState({ generatedAt: T, machines: [machine('laptop', 'Laptop', [job('x')], { status: 'offline', updatedAt: T - 90_000 })] }), T);
  const stale = off.find((i) => i.id === 'job:laptop/x');
  assert.match(stale.sub, /last seen 1m ago$/);
  assert.equal(stale.right, 'last seen');
  assert.equal(stale.tone, 'gray');
});

// the jobs of the job journal (docs/job-journal.md) in the palette
const run = (id, over = {}) => ({
  key: `main/job-journal/${id}`, id, kind: 'test', label: `cargo test ${id}`, class: 'win-run', project: 'app', worktree: '', state: 'done', outcome: 'ok', exit: 0,
  times: { requested: T - 600_000, started: T - 540_000, ended: T - 420_000 }, attempts: [{ n: 1, machine: 'laptop', started: T - 540_000, ended: T - 420_000, outcome: 'ok', runId: `run-${id}`, link: [] }],
  placement: { kind: 'fastest', machine: 'laptop', reason: 'fastest free', skipped: [] }, updated: T - 420_000, originMachine: 'desktop', ranOn: 'laptop', links: [], folded: [], dispatcherGone: false, ...over,
});
const journalState = (entries, desktop = {}) => normalizeState({
  generatedAt: T,
  machines: [machine('desktop', 'Desktop', [], desktop), machine('laptop', 'Laptop', [])],
  journal: { entries, sources: [{ machine: 'desktop', name: 'job-journal', ok: true, entries: entries.length, live: 0, skipped: {} }] },
});

test('buildIndex: ">" finds Jobs (it opens the Split tab), and "!" finds a journal job by its run id', () => {
  const index = buildIndex(journalState([run('a1', { attempts: [{ n: 1, machine: 'laptop', started: T - 540_000, ended: T - 420_000, outcome: 'ok', runId: 'run-x7q9', link: [] }] }), run('b2')]), T);
  const actions = search(index, '>jobs');
  assert.equal(actions[0].item.title, 'Show Jobs');
  assert.deepEqual(actions[0].item.target, { kind: 'action', name: 'jobs', filter: { t: 'split' } }, 'the palette opens the split, as the old row did');
  assert.ok(actions.every((r) => r.item.type === 'action'));
  assert.equal(search(index, '>job split')[0].item.id, 'action:jobs', 'the old name still finds it');
  const found = search(index, '!run-x7q9').map((r) => r.item.id);
  assert.deepEqual(found, ['run:main/job-journal/a1'], 'the run id of an attempt finds its job, and no other');
  assert.equal(buildIndex(normalizeState({ generatedAt: T, machines: [machine('desktop', 'Desktop', [])] }), T).some((i) => i.id === 'action:jobs'), false, 'no journal, no action');
});

test('buildIndex: a journal job says where it is: the machine, "waiting" (live, none yet), or "no machine" (finished, ran nowhere); a dispatcher that does not answer reads "last seen"', () => {
  const index = buildIndex(journalState([
    run('w1', { state: 'waiting', outcome: null, exit: null, attempts: [], ranOn: null, wait: { since: T - 60_000, position: 1, of: 1, machines: [] }, times: { requested: T - 60_000 }, updated: T - 1000 }),
    run('n1', { state: 'failed', outcome: 'infra', exit: null, attempts: [], ranOn: null }),
    run('ok', {}),
  ]), T);
  const sub = (id) => index.find((i) => i.id === `run:main/job-journal/${id}`).sub;
  assert.match(sub('w1'), /^waiting · win-run/);
  assert.match(sub('n1'), /^no machine · win-run/);
  assert.match(sub('ok'), /^Laptop · win-run/);
  const silent = buildIndex(journalState([run('r1', { state: 'running', outcome: null, exit: null, attempts: [{ n: 1, machine: 'laptop', started: T - 60_000, outcome: 'running', link: [] }], times: { requested: T - 70_000, started: T - 60_000 } })], { status: 'offline', updatedAt: T - 120_000 }), T);
  const r1 = silent.find((i) => i.id === 'run:main/job-journal/r1');
  assert.deepEqual([r1.right, r1.tone], ['last seen', 'gray']);
});

test('buildIndex: a machine counts its running jobs as the fleet strip does: a row that is an entry\'s is not counted, the entry is', () => {
  const entry = run('r1', { state: 'running', outcome: null, exit: null, attempts: [{ n: 1, machine: 'laptop', started: T - 60_000, outcome: 'running', link: [] }], times: { requested: T - 70_000, started: T - 60_000 } });
  const s = normalizeState({
    generatedAt: T,
    machines: [machine('desktop', 'Desktop', []), machine('laptop', 'Laptop', [job('stray'), job('linked', { journalId: entry.key }), job('by-tree', { inWorktreeOf: entry.key })])],
    journal: { entries: [entry], sources: [{ machine: 'desktop', name: 'job-journal', ok: true, entries: 1, live: 1, skipped: {} }] },
  });
  assert.equal(buildIndex(s, T).find((i) => i.id === 'machine:laptop').sub, 'online · 2 running', 'the stray and the entry; the row of the entry\'s worktree is listed, not counted');
  assert.ok(buildIndex(s, T).some((i) => i.id === 'job:laptop/by-tree'), 'it is still in the palette');
});

test('buildIndex: a running job with a total shows its percentage on the right', () => {
  const s = normalizeState({ generatedAt: T, machines: [machine('m', 'M', [job('p', { progress: { done: 45, total: 100 } })])] });
  assert.equal(buildIndex(s, T).find((i) => i.id === 'job:m/p').right, '45%');
});

test('buildIndex: a live entry whose dispatcher is gone is grey and says so: it is not a running job with a percentage', () => {
  const running = (id, over = {}) => run(id, { state: 'running', outcome: null, exit: null, attempts: [{ n: 1, machine: 'laptop', started: T - 60_000, outcome: 'running', link: [] }], times: { requested: T - 70_000, started: T - 60_000 }, updated: T - 5 * 60_000, ownerAlive: true, ...over });
  const index = buildIndex(journalState([running('alive'), running('lost', { dispatcherGone: true, ownerAlive: false, originAlive: false })]), T);
  const lost = index.find((i) => i.id === 'run:main/job-journal/lost');
  assert.deepEqual([lost.right, lost.tone], ['gone', 'gray']);
  assert.match(lost.sub, /dispatcher gone/);
  assert.doesNotMatch(lost.sub, /running|%/);
  const alive = index.find((i) => i.id === 'run:main/job-journal/alive');
  assert.notEqual(alive.right, 'gone');
  assert.notEqual(alive.tone, 'gray');
});
