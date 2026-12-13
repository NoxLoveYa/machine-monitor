import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { gunzipSync } from 'node:zlib';
import { createServer, acceptsGzip, authorize, newToken, withoutToken } from '../src/server.mjs';
import { demoState } from '../src/demo.mjs';
import { createSamples } from '../src/history.mjs';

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

test('/api/history: { generatedAt, windowS, machines: { id: [[t, cpu, mem, gpu], …] } }, no-store, the same CSP, bounded to 5 minutes and 300 rows a machine', async () => {
  const samples = createSamples();
  const now = Date.now();
  for (let i = 0; i < 2000; i++) samples.record('a', now - 600_000 + i * 300, { cpu: { pct: i % 100 }, mem: { used: 1, total: 4 } });
  samples.record('b', now - 1000, { cpu: { pct: 5 }, gpus: [{ util: 60 }] });
  const { server, base } = await listen({ getHistory: () => ({ generatedAt: now, windowS: 300, machines: samples.export(now) }) });
  try {
    const res = await fetch(`${base}/api/history`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /^application\/json/);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.match(res.headers.get('content-security-policy'), /default-src 'none'/);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    const body = await res.json();
    assert.deepEqual(Object.keys(body).sort(), ['generatedAt', 'machines', 'windowS']);
    assert.equal(body.windowS, 300);
    assert.deepEqual(Object.keys(body.machines).sort(), ['a', 'b']);
    assert.deepEqual(body.machines.b, [[now - 1000, 5, null, 60]]);
    const rows = body.machines.a;
    assert.ok(rows.length <= 300 && rows.length > 250, `at most 300 rows (${rows.length})`);
    assert.ok(rows.every((r, i) => r.length === 4 && r[0] >= now - 300_000 && (i === 0 || r[0] > rows[i - 1][0])), 'four numbers a row, inside the window, in time order');
    assert.ok(rows.every(([, cpu, mem]) => cpu >= 0 && cpu <= 100 && mem === 25));
    const head = await fetch(`${base}/api/history`, { method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.equal(await head.text(), '');
    const plain = await listen({});
    try {
      const empty = await (await fetch(`${plain.base}/api/history`)).json();
      assert.deepEqual(empty.machines, {}, 'a server without a history answers with none');
    } finally {
      plain.server.close();
    }
  } finally {
    server.close();
  }
});

test('/api/history is gzipped when the browser accepts it (and only then, and only when it is worth it), and says Vary', async () => {
  const samples = createSamples();
  const now = Date.now();
  for (let i = 0; i < 300; i++) samples.record('a', now - 299_000 + i * 1000, { cpu: { pct: (i * 7.3) % 100 }, mem: { used: 1 + (i % 3), total: 4 }, gpus: [{ util: (i * 3.1) % 100 }] });
  const history = { generatedAt: now, windowS: 300, machines: samples.export(now) };
  const plainText = JSON.stringify(history);
  const { server, base } = await listen({ getHistory: () => history });
  const raw = (path, headers = {}, method = 'GET') => new Promise((resolve, reject) => {
    const req = http.request(base + path, { method, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ res, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    req.end();
  });
  try {
    const zipped = await raw('/api/history', { 'accept-encoding': 'gzip, deflate' });
    assert.equal(zipped.res.headers['content-encoding'], 'gzip');
    assert.equal(zipped.res.headers.vary, 'Accept-Encoding');
    assert.match(zipped.res.headers['content-type'], /^application\/json/);
    assert.equal(zipped.res.headers['cache-control'], 'no-store');
    assert.equal(zipped.body.toString('latin1', 0, 2), '\x1f\x8b', 'gzip magic');
    assert.deepEqual(JSON.parse(gunzipSync(zipped.body).toString()), history, 'the same answer');
    assert.ok(zipped.body.length < plainText.length / 2, `smaller: ${zipped.body.length} of ${plainText.length} bytes`);
    for (const header of [undefined, 'identity', 'br', 'gzip;q=0', 'deflate']) {
      const plain = await raw('/api/history', header === undefined ? {} : { 'accept-encoding': header });
      assert.equal(plain.res.headers['content-encoding'], undefined, String(header));
      assert.equal(plain.res.headers.vary, 'Accept-Encoding');
      assert.equal(plain.body.toString(), plainText);
    }
    assert.equal((await raw('/api/history', { 'accept-encoding': 'br, gzip;q=0.5' })).res.headers['content-encoding'], 'gzip');
    assert.equal((await raw('/api/history', { 'accept-encoding': 'gzip' }, 'HEAD')).res.headers['content-encoding'], undefined, 'HEAD has no body to compress');
    assert.equal(acceptsGzip('*'), true);
    assert.equal(acceptsGzip('GZIP'), true);
    assert.equal(acceptsGzip('x-gzip'), false);
    assert.equal((await raw('/api/state', { 'accept-encoding': 'gzip' })).res.headers['content-encoding'], undefined, 'only the history');
  } finally {
    server.close();
  }
  const tiny = await listen({});
  try {
    const res = await fetch(`${tiny.base}/api/history`, { headers: { 'accept-encoding': 'gzip' } });
    assert.equal(res.headers.get('content-encoding'), null, 'a small answer is not worth compressing');
    assert.deepEqual((await res.json()).machines, {});
  } finally {
    tiny.server.close();
  }
});

test('/api/history is read-only like /api/state: POST and the other methods are 405, and there are no sub-paths', async () => {
  const { server, base } = await listen({});
  try {
    for (const method of ['POST', 'PUT', 'DELETE', 'PATCH']) assert.equal((await fetch(`${base}/api/history`, { method, body: method === 'DELETE' ? undefined : '{}' })).status, 405, method);
    assert.equal((await fetch(`${base}/api/history`, { method: 'POST' })).headers.get('allow'), 'GET, HEAD');
    assert.equal((await fetch(`${base}/api/history/x`)).status, 404, 'no sub-paths');
  } finally {
    server.close();
  }
});

test('lan mode: /api/history needs the token or the cookie like everything else', async () => {
  const token = newToken();
  const { server, base } = await listen({ token });
  try {
    assert.equal((await fetch(`${base}/api/history`)).status, 403);
    assert.equal((await fetch(`${base}/api/history?token=wrong`)).status, 403);
    assert.equal((await fetch(`${base}/api/history`, { headers: { 'x-monitor-token': 'wrong' } })).status, 403);
    assert.equal((await fetch(`${base}/api/history`, { headers: { cookie: 'mm_token=wrong' } })).status, 403);
    assert.equal((await fetch(`${base}/api/history`, { method: 'POST', body: '{}' })).status, 405, 'a method check comes first, as for /api/state');
    assert.equal((await fetch(`${base}/api/history`, { headers: { 'x-monitor-token': token } })).status, 200);
    const first = await fetch(`${base}/api/history?token=${token}`, { redirect: 'manual' });
    assert.equal(first.status, 302);
    assert.equal(first.headers.get('location'), '/api/history');
    const cookie = first.headers.get('set-cookie').split(';')[0];
    const body = await (await fetch(`${base}/api/history`, { headers: { cookie } })).json();
    assert.deepEqual(body.machines, {});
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
