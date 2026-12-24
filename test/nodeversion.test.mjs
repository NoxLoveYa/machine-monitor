import test from 'node:test';
import assert from 'node:assert/strict';
import { nodeProblem } from '../src/nodeversion.mjs';

test('a Node.js older than 22 is a problem that says what is needed and where it is', () => {
  assert.equal(nodeProblem(process.versions.node), null);
  assert.equal(nodeProblem('22.0.0'), null);
  const old = nodeProblem('18.19.0');
  assert.deepEqual([old.type, old.path], ['problem', '']);
  assert.match(old.text, /22 or newer.*18\.19\.0.*https:\/\/nodejs\.org/);
});
