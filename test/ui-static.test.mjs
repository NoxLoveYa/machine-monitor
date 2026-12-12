import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from '../src/server.mjs';
import { demoState } from '../src/demo.mjs';
import { hashWith, readHash } from '../public/url.js';
import { h } from '../public/dom.js';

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
      // static imports and re-exports, both quote styles, bare `import './x.js'`, and `import('./x.js')`
      for (const m of read(f).matchAll(/(?:import|export)\s*(?:[^'"]*?from\s*)?['"](\.[^'"]+)['"]|import\(\s*['"](\.[^'"]+)['"]\s*\)/g)) {
        const spec = m[1] ?? m[2];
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
  const banned = [
    /\binnerHTML\b/, /\bouterHTML\b/, /\binsertAdjacentHTML\b/, /\bdocument\.write/, /\bsetHTMLUnsafe\b/, /\bcreateContextualFragment\b/, /\bDOMParser\b/,
    /\bsrcdoc\b/, /\.cssText\b/, /\beval\(/, /\bnew\s+Function\b/, /setAttribute\(\s*['"]style['"]/,
  ];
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

// WCAG contrast of a text token on the card surfaces (the gradient runs from --s2 to --s1).
function contrast(a, b) {
  const lum = (hex) => {
    const [r, g, bl] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * bl;
  };
  const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

test('style.css: secondary and tertiary text reach 4.5:1 on the card surfaces', () => {
  const css = read('style.css');
  const token = (name) => new RegExp(`--${name}:\\s*(#[0-9a-f]{6})\\b`, 'i').exec(css)?.[1];
  for (const text of ['text', 'text-2', 'text-3', 'text-dim']) {
    for (const surface of ['s1', 's2']) {
      assert.ok(contrast(token(text), token(surface)) >= 4.5, `--${text} on --${surface}`);
    }
  }
  assert.ok(contrast(token('gray'), token('s2')) >= 3, 'grey fills of a dimmed row are visible');
});

test('style.css: rows and cards that are not live are dimmed by colour, never by opacity', () => {
  const css = read('style.css');
  for (const [, selector, body] of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (/\.job\.dim|data-dim|data-status="(?:offline|paused)"\]\s+\.card-body/.test(selector)) {
      assert.doesNotMatch(body, /opacity/, `${selector.trim()} must not use opacity`);
    }
  }
  assert.match(css, /\.job\.dim \.job-head[^{]*\{[^}]*var\(--text-dim\)/);
  assert.match(css, /@media \(forced-colors: active\)[^@]*forced-color-adjust:\s*none/, 'meters keep their colours in forced-colors mode');
});

test('every view module is a mount() and no module touches the page at import time', () => {
  for (const f of modules.filter((x) => x.startsWith('view-'))) assert.match(read(f), /export function mount\w*\(/, `${f} exports mount`);
  for (const f of modules.filter((x) => x !== 'app.js')) assert.doesNotMatch(read(f), /^(?:document|window|location|history)\b/m, `${f} runs against the page at import time`);
});

test('h() never writes an on… or style attribute', () => {
  globalThis.document = { createElement: (tag) => ({ tag, attrs: {}, setAttribute(k, v) { this.attrs[k] = v; }, append() {} }) };
  try {
    assert.equal(h('div', { 'aria-label': 'x', class: 'y', 'data-onclick': 'z' }, 'kid').attrs['aria-label'], 'x');
    for (const attrs of [{ onclick: 'x()' }, { onError: 'x()' }, { ONLOAD: 'x' }, { style: 'color:red' }]) assert.throws(() => h('img', attrs), /not allowed/, JSON.stringify(attrs));
  } finally {
    delete globalThis.document;
  }
});

test('hashWith: sets page settings, keeps the rest, an empty value removes, every repeat of a setting goes', () => {
  assert.equal(hashWith('#open=a%2F1&view=compact', { f: 'running' }), '#open=a%2F1&view=compact&f=running');
  assert.equal(hashWith('#open=a%2F1&view=compact', { view: '' }), '#open=a%2F1');
  assert.equal(hashWith('#view=machines&f=running', { view: 'projects' }), '#view=projects&f=running');
  assert.equal(hashWith('', { m: 'desktop' }), '#m=desktop');
  assert.equal(hashWith('#m=desktop', { m: '' }), '');
  assert.equal(hashWith('#view=projects', {}), '#view=projects');
  assert.equal(hashWith('#open=x', { open: 'y' }), '#open=x', 'open rows are not a page setting');
  assert.equal(hashWith('#f=attention&x=1&f=running', { f: 'all' }), '#f=all&x=1', 'one place: the first');
  assert.equal(hashWith('#f=attention&x=1&f=running', { f: '' }), '#x=1');
  assert.equal(hashWith('#f&f=a', { f: 'running' }), '#f=running', 'a bare name is an occurrence too');
});

test('readHash: the first occurrence counts, unknown values and bad machine ids are ignored', () => {
  assert.deepEqual(readHash(''), { view: '', f: '', m: '' });
  assert.deepEqual(readHash('#open=x&view=machines&f=running&m=desk-top_1'), { view: 'machines', f: 'running', m: 'desk-top_1' });
  assert.deepEqual(readHash('#view=activity&f=attention'), { view: 'activity', f: 'attention', m: '' });
  assert.deepEqual(readHash('#view=nope&f=all&m=%3Cimg%20src%3Dx%3E'), { view: '', f: '', m: '' });
  assert.deepEqual(readHash('#m=Desk%20Top&view=%E0%A4%A'), { view: '', f: '', m: '' }, 'a bad id, a malformed value');
  assert.deepEqual(readHash('#m=a&m=b&f=running&f=attention'), { view: '', f: 'running', m: 'a' }, 'the first one, like hashWith');
  assert.equal(readHash('#m=' + 'a'.repeat(33)).m, '', 'longer than a machine id can be');
  assert.deepEqual(readHash('#f=bad&f=running'), { view: '', f: '', m: '' }, 'an invalid first value is not replaced by a later one');
  const written = hashWith('#f=attention&f=running', { f: 'running' });
  assert.equal(readHash(written).f, 'running', 'what hashWith writes, readHash reads');
});
