import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from '../src/server.mjs';
import { demoState } from '../src/demo.mjs';
import { hashWith } from '../public/url.js';

const PUBLIC = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');
const files = readdirSync(PUBLIC);
const modules = files.filter((f) => f.endsWith('.js'));
const read = (f) => readFileSync(path.join(PUBLIC, f), 'utf8');

function listen() {
  const server = createServer({ getState: () => demoState(Date.now() - 5000) });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, base: `http://127.0.0.1:${server.address().port}` })));
}

test('every public module is served, and every module a module imports is a public module', async () => {
  const { server, base } = await listen();
  try {
    for (const f of modules) {
      const res = await fetch(`${base}/${f}`);
      assert.equal(res.status, 200, `/${f} is missing from FILES in src/server.mjs`);
      assert.match(res.headers.get('content-type'), /^text\/javascript/);
    }
    for (const f of modules) {
      for (const [, spec] of read(f).matchAll(/(?:import|export)\s[^'"]*?from\s+'(\.[^']+)'/g)) {
        assert.match(spec, /^\.\/[\w-]+\.js$/, `${f}: import "${spec}" is not a plain sibling module`);
        assert.ok(modules.includes(spec.slice(2)), `${f} imports ${spec}, which is not in public/`);
      }
    }
    assert.equal((await fetch(`${base}/nope.js`)).status, 404);
  } finally {
    server.close();
  }
});

test('no HTML is built from strings, and no inline style is written, in public/', () => {
  const banned = [/\binnerHTML\b/, /\bouterHTML\b/, /\binsertAdjacentHTML\b/, /\bdocument\.write\b/, /setAttribute\(\s*['"]style['"]/];
  for (const f of files.filter((x) => /\.(js|html|css)$/.test(x))) {
    const src = read(f);
    for (const re of banned) assert.doesNotMatch(src, re, `${f} uses ${re}`);
  }
});

test('index.html: no inline script but the boot placeholder, no style attributes; style.css: reduced motion, no remote urls', () => {
  const html = read('index.html');
  assert.doesNotMatch(html, /\sstyle\s*=/i);
  assert.doesNotMatch(html, /<style\b/i);
  const scripts = [...html.matchAll(/<script\b([^>]*)>/gi)].map((m) => m[1]);
  assert.ok(scripts.length > 0);
  for (const attrs of scripts) assert.match(attrs, /\bsrc="\/[\w-]+\.js"/, 'only external module scripts; the boot data comes from <!--boot-->');
  assert.match(html, /<!--boot-->/);
  assert.match(read('style.css'), /@media\s*\(prefers-reduced-motion:\s*reduce\)/);
  assert.doesNotMatch(read('style.css'), /url\(\s*['"]?https?:/i);
});

test('hashWith keeps the open rows and other parts, and removes a setting with an empty value', () => {
  assert.equal(hashWith('#open=a%2F1&view=compact', { f: 'running' }), '#open=a%2F1&view=compact&f=running');
  assert.equal(hashWith('#open=a%2F1&view=compact', { view: '' }), '#open=a%2F1');
});
