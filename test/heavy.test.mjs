import test from 'node:test';
import assert from 'node:assert/strict';
import * as heavy from '../collectors/openchamber-heavy.mjs';
import { helpers } from '../src/quote.mjs';

test('running, reserved and waiting lines keep their order', () => {
  const out = '#40 running  web release build  ses_demo0001\r\n#41 reserved  demo fixes  ses_demo0002\r\n#42 waiting   release build  ses_demo0003\r\n';
  const { queue } = heavy.parse(out);
  assert.equal(queue.title, 'Heavy queue');
  assert.deepEqual(queue.items, [
    { n: 40, state: 'running', label: 'web release build', owner: 'ses_demo0001' },
    { n: 41, state: 'reserved', label: 'demo fixes', owner: 'ses_demo0002' },
    { n: 42, state: 'waiting', label: 'release build', owner: 'ses_demo0003' },
  ]);
});

test('"No heavy runs." is an empty queue', () => {
  assert.deepEqual(heavy.parse('No heavy runs.\r\n').queue.items, []);
});

test('a line that does not parse is shown raw, as unknown', () => {
  const { items } = heavy.parse('#7 running  ok  owner\nsomething odd happened').queue;
  assert.equal(items.length, 2);
  assert.deepEqual(items[1], { n: null, state: 'unknown', label: 'something odd happened' });
});

test('a label without an owner column', () => {
  assert.deepEqual(heavy.parseLine('#5 waiting  just a label'), { n: 5, state: 'waiting', label: 'just a label', owner: undefined });
});

test('empty output is an error', () => {
  assert.throws(() => heavy.parse('  \n'), /no output/);
});

test('the script only runs `status` and quotes both paths', () => {
  const opts = { node: "C:\\Apps\\o'brien\\Server.exe", script: 'C:\\Apps\\heavy.cjs' };
  const ps = heavy.script('windows', opts, helpers);
  assert.match(ps, /& 'C:\\Apps\\o''brien\\Server\.exe' 'C:\\Apps\\heavy\.cjs' status/);
  assert.doesNotMatch(ps, /wait|claim|release/);
  assert.match(heavy.script('linux', { node: '/opt/app/node', script: '/opt/app/heavy.cjs' }, helpers), /^ELECTRON_RUN_AS_NODE=1 '\/opt\/app\/node' '\/opt\/app\/heavy\.cjs' status/);
  assert.equal(heavy.validate({}).length, 2);
});

test('the helper script must be a .cjs or .js file; a path that starts with "-" cannot become a node option', () => {
  assert.deepEqual(heavy.validate({ node: 'node', script: '/opt/app/heavy.cjs' }), []);
  assert.deepEqual(heavy.validate({ node: 'node', script: 'heavy.JS' }), []);
  assert.equal(heavy.validate({ node: 'node', script: '/opt/app/heavy.sh' }).length, 1);
  assert.equal(heavy.validate({ node: 'node', script: '-e' }).length, 1);
  assert.match(heavy.script('linux', { node: 'node', script: '-p.cjs' }, helpers), /'\.\/-p\.cjs' status/);
  assert.match(heavy.script('macos', { node: '-x', script: 'h.cjs' }, helpers), /'\.\/-x' 'h\.cjs' status/);
});

test('on Windows the ELECTRON_RUN_AS_NODE variable is removed again, also after an error, so later sections do not inherit it', () => {
  const ps = heavy.script('windows', { node: 'C:\\n\\node.exe', script: 'C:\\n\\heavy.cjs' }, helpers);
  assert.match(ps, /\$env:ELECTRON_RUN_AS_NODE = '1'\n.*try \{ & .* status .*\} finally \{ Remove-Item Env:ELECTRON_RUN_AS_NODE/);
});
