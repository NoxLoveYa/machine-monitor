import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, authorize, newToken, withoutToken } from '../src/server.mjs';
import { demoState } from '../src/demo.mjs';

function listen(opts) {
  const server = createServer({ getState: () => demoState(Date.now() - 5000), ...opts });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, base: `http://127.0.0.1:${server.address().port}` })));
}

test('local mode: page, state and assets are served; embedded state escapes "<"', async () => {
  const { server, base } = await listen({});
  try {
    const state = await (await fetch(`${base}/api/state`)).json();
    assert.equal(state.machines.length, 3);
    const page = await (await fetch(`${base}/`)).text();
    assert.match(page, /<script type="application\/json" id="boot">/);
    assert.doesNotMatch(page, /<!--boot-->/);
    const boot = /id="boot">(.*?)<\/script>/s.exec(page)[1];
    assert.equal(JSON.parse(boot).machines.length, 3);
    for (const file of ['/style.css', '/app.js']) assert.equal((await fetch(base + file)).status, 200);
    const res = await fetch(`${base}/api/state`);
    assert.match(res.headers.get('content-security-policy'), /default-src 'none'/);
    assert.match(res.headers.get('content-security-policy'), /font-src 'self'/, 'the bundled fonts load');
    assert.equal(res.headers.get('cache-control'), 'no-store');
  } finally {
    server.close();
  }
});

test('/api/state and the boot JSON carry config, projects, machines[].projects and paused; the demo has its project', async () => {
  const { server, base } = await listen({});
  try {
    const state = await (await fetch(`${base}/api/state`)).json();
    const boot = JSON.parse(/id="boot">(.*?)<\/script>/s.exec(await (await fetch(`${base}/`)).text())[1]);
    for (const s of [state, boot]) {
      assert.equal(typeof s.generatedAt, 'number');
      assert.deepEqual(Object.keys(s.config).sort(), ['error', 'generation', 'loadedAt', 'version', 'warnings']);
      assert.equal(s.config.error, null);
      assert.deepEqual(s.projects, [{ id: 'workspace', name: 'Workspace', machines: ['workstation', 'studio-mac'] }]);
      assert.ok(s.machines.every((m) => m.paused === false && Array.isArray(m.projects)));
      const cargo = s.machines[0].jobs.filter((j) => j.projectId);
      assert.ok(cargo.length >= 2 && cargo.every((j) => j.projectId === 'workspace' && j.worktree), 'the demo cargo jobs carry projectId and worktree');
    }
    assert.deepEqual(state.machines.map((m) => m.projects), [['workspace'], [], ['workspace']]);
  } finally {
    server.close();
  }
});

test('the embedded state survives "$\'", "$`" and "$&" in a value (a shell command line shown as a stat)', async () => {
  const commands = ["bash -c $'echo hi'", 'echo $`date` and $& and $1 $$ $<', "x $' y $` z"];
  const jobs = commands.map((value, i) => ({ id: `j${i}`, label: 'x', stats: [{ label: 'Command', value, kind: 'code' }] }));
  const { server, base } = await listen({ getState: () => ({ machines: [{ id: 'm', jobs }] }) });
  try {
    const page = await (await fetch(`${base}/`)).text();
    assert.equal((page.match(/src="\/app\.js"/g) || []).length, 1, 'the page after the boot script is intact');
    const boot = JSON.parse(/id="boot">(.*?)<\/script>/s.exec(page)[1]);
    assert.deepEqual(boot.machines[0].jobs.map((j) => j.stats[0].value), commands);
  } finally {
    server.close();
  }
});

test('read-only: other methods are refused, unknown paths are 404, path tricks do not reach files', async () => {
  const { server, base } = await listen({});
  try {
    assert.equal((await fetch(`${base}/api/state`, { method: 'POST', body: '{}' })).status, 405);
    assert.equal((await fetch(`${base}/api/state`, { method: 'DELETE' })).status, 405);
    assert.equal((await fetch(`${base}/nope`)).status, 404);
    assert.equal((await fetch(`${base}/..%2fpackage.json`)).status, 404);
    assert.equal((await fetch(`${base}/package.json`)).status, 404);
  } finally {
    server.close();
  }
});

test('local mode rejects a foreign Host header (DNS rebinding)', () => {
  const req = (host) => ({ headers: { host } });
  const url = new URL('http://x/');
  assert.equal(authorize(req('127.0.0.1:8787'), url, { token: null }).ok, true);
  assert.equal(authorize(req('localhost:1'), url, { token: null }).ok, true);
  assert.equal(authorize(req('[::1]:1'), url, { token: null }).ok, true);
  assert.equal(authorize(req('evil.example:8787'), url, { token: null }).ok, false);
  assert.equal(authorize(req(undefined), url, { token: null }).ok, false);
});

test('lan mode: ?token= is redirected away on every path, with the cookie set and the other query parameters kept', async () => {
  const token = newToken();
  const { server, base } = await listen({ token });
  try {
    for (const [asked, expected] of [
      [`/api/state?token=${token}`, '/api/state'],
      [`/app.js?token=${token}`, '/app.js'],
      [`/?x=1&token=${token}&y=2`, '/?x=1&y=2'],
      [`/nope?token=${token}`, '/nope'],
      [`//evil.example/?token=${token}`, '/'],
    ]) {
      const res = await fetch(base + asked, { redirect: 'manual' });
      assert.equal(res.status, 302, asked);
      assert.equal(res.headers.get('location'), expected, asked);
      assert.match(res.headers.get('set-cookie'), /^mm_token=.+; Path=\/; HttpOnly; SameSite=Strict$/);
      assert.equal(res.headers.get('location').includes(token), false);
    }
    // A wrong token is not redirected, and does not set a cookie.
    const bad = await fetch(`${base}/api/state?token=wrong`, { redirect: 'manual' });
    assert.equal(bad.status, 403);
    assert.equal(bad.headers.get('set-cookie'), null);
    // The cookie from the redirect opens the page and the state.
    const cookie = (await fetch(`${base}/api/state?token=${token}`, { redirect: 'manual' })).headers.get('set-cookie').split(';')[0];
    assert.equal((await fetch(`${base}/api/state`, { headers: { cookie } })).status, 200);
  } finally {
    server.close();
  }
});

test('the redirect address never starts with two slashes (no redirect to another host)', () => {
  assert.equal(withoutToken(new URL('http://h/.//evil.example/p?token=1&a=b')), '/evil.example/p?a=b');
  assert.equal(withoutToken(new URL('http://h/?token=1')), '/');
  assert.equal(withoutToken(new URL('http://h/a?token=1&token=2')), '/a');
});

test('lan mode: every request without the token gets 403; the token in the URL sets a cookie; a header works too', async () => {
  const token = newToken();
  assert.ok(token.length >= 24);
  const { server, base } = await listen({ token });
  try {
    for (const p of ['/', '/api/state', '/app.js', '/style.css']) assert.equal((await fetch(base + p)).status, 403, p);
    assert.equal((await fetch(`${base}/api/state?token=wrong`)).status, 403);
    assert.equal((await fetch(`${base}/api/state`, { headers: { 'x-monitor-token': 'wrong' } })).status, 403);
    assert.equal((await fetch(`${base}/api/state`, { headers: { 'x-monitor-token': token } })).status, 200);
    const first = await fetch(`${base}/?token=${token}`, { redirect: 'manual' });
    assert.equal(first.status, 302);
    const cookie = first.headers.get('set-cookie');
    assert.match(cookie, /HttpOnly; SameSite=Strict/);
    const withCookie = await fetch(`${base}/api/state`, { headers: { cookie: cookie.split(';')[0] } });
    assert.equal(withCookie.status, 200);
    assert.equal((await fetch(`${base}/api/state`, { headers: { cookie: 'mm_token=wrong' } })).status, 403);
  } finally {
    server.close();
  }
});
