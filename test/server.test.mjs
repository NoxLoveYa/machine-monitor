import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, authorize, newToken } from '../src/server.mjs';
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
    assert.equal(res.headers.get('cache-control'), 'no-store');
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

test('lan mode: every request without the token gets 403; the token in the URL sets a cookie; a header works too', async () => {
  const token = newToken();
  assert.ok(token.length >= 24);
  const { server, base } = await listen({ token });
  try {
    for (const p of ['/', '/api/state', '/app.js', '/style.css']) assert.equal((await fetch(base + p)).status, 403, p);
    assert.equal((await fetch(`${base}/api/state?token=wrong`)).status, 403);
    assert.equal((await fetch(`${base}/api/state`, { headers: { 'x-monitor-token': 'wrong' } })).status, 403);
    assert.equal((await fetch(`${base}/api/state?token=${token}`)).status, 200);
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
