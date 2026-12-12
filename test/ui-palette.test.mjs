import test from 'node:test';
import assert from 'node:assert/strict';
import { fuzzy, buildIndex, search, parseQuery, pieces } from '../public/palette.js';
import { keyAction } from '../public/keys.js';
import { normalizeState } from '../public/model.js';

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

test('search: results by score, then type; prefixes narrow; the empty query lists what needs attention first', () => {
  const index = buildIndex(state(), T);
  const titles = (q) => search(index, q).map((r) => r.item.title);
  assert.equal(titles('cargo')[0], 'cargo test');
  assert.deepEqual(search(index, 'dsk')[0].ranges, [[0, 1], [2, 4]], 'ranges cover the title only');
  assert.deepEqual(titles('@'), ['Desktop', 'Laptop']);
  assert.equal(titles('!old')[0], 'old', 'the best title match first; jobs only');
  assert.ok(search(index, '!old').every((r) => r.item.type === 'job'));
  assert.ok(titles('>').every((t) => /shortcut|animation|Keyboard/.test(t)));
  assert.deepEqual(titles('#wt'), ['App / wt-x']);
  assert.deepEqual(titles('zzzz'), []);
  const empty = search(index, '').map((r) => r.item.id);
  assert.ok(empty.indexOf('machine:laptop') < empty.indexOf('view:projects') && empty.indexOf('job:desktop/old') < empty.indexOf('view:projects'), 'offline machine and a fresh failure before the views');
  assert.ok(!empty.includes('job:laptop/docs') && !empty.includes('job:desktop/cargo test'), 'a finished job from hours ago and a running one are not attention');
  assert.ok(empty.includes('filter:running'));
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
  // No letter is a shortcut: the first character of a search typed from the list ("job") must reach the search field.
  for (const letter of 'jkabcdefghilmnopqrstuvwxyz') assert.equal(keyAction(key(letter)), null, letter);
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
  assert.equal(byId('job:desktop/old').icon, 'x', 'a failed job shows the cross');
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

test('buildIndex: a running job with a total shows its percentage on the right', () => {
  const s = normalizeState({ generatedAt: T, machines: [machine('m', 'M', [job('p', { progress: { done: 45, total: 100 } })])] });
  assert.equal(buildIndex(s, T).find((i) => i.id === 'job:m/p').right, '45%');
});
