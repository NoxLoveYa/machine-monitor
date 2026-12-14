// The local web server: a static page, /api/state and /api/history. Read-only (GET and HEAD only).

import http from 'node:http';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { gzip } from 'node:zlib';

const PUBLIC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');
const FILES = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/index.html': ['index.html', 'text/html; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/format.js': ['format.js', 'text/javascript; charset=utf-8'],
  '/url.js': ['url.js', 'text/javascript; charset=utf-8'],
  '/dom.js': ['dom.js', 'text/javascript; charset=utf-8'],
  '/model.js': ['model.js', 'text/javascript; charset=utf-8'],
  '/journal-model.js': ['journal-model.js', 'text/javascript; charset=utf-8'],
  '/steer-model.js': ['steer-model.js', 'text/javascript; charset=utf-8'],
  '/label.js': ['label.js', 'text/javascript; charset=utf-8'],
  '/notify-model.js': ['notify-model.js', 'text/javascript; charset=utf-8'],
  '/notify-store.js': ['notify-store.js', 'text/javascript; charset=utf-8'],
  '/notify-session.js': ['notify-session.js', 'text/javascript; charset=utf-8'],
  '/overview-model.js': ['overview-model.js', 'text/javascript; charset=utf-8'],
  '/view-notify.js': ['view-notify.js', 'text/javascript; charset=utf-8'],
  '/view-steer.js': ['view-steer.js', 'text/javascript; charset=utf-8'],
  '/view-jobs.js': ['view-jobs.js', 'text/javascript; charset=utf-8'],
  '/view-run.js': ['view-run.js', 'text/javascript; charset=utf-8'],
  '/view-empty.js': ['view-empty.js', 'text/javascript; charset=utf-8'],
  '/announce.js': ['announce.js', 'text/javascript; charset=utf-8'],
  '/motion.js': ['motion.js', 'text/javascript; charset=utf-8'],
  '/palette.js': ['palette.js', 'text/javascript; charset=utf-8'],
  '/palette-ui.js': ['palette-ui.js', 'text/javascript; charset=utf-8'],
  '/keys.js': ['keys.js', 'text/javascript; charset=utf-8'],
  '/icons.js': ['icons.js', 'text/javascript; charset=utf-8'],
  '/shader.js': ['shader.js', 'text/javascript; charset=utf-8'],
  '/bg-beams.js': ['bg-beams.js', 'text/javascript; charset=utf-8'],
  '/list-model.js': ['list-model.js', 'text/javascript; charset=utf-8'],
  '/list-row.js': ['list-row.js', 'text/javascript; charset=utf-8'],
  '/view-list.js': ['view-list.js', 'text/javascript; charset=utf-8'],
  '/view-glance.js': ['view-glance.js', 'text/javascript; charset=utf-8'],
  '/detail-parts.js': ['detail-parts.js', 'text/javascript; charset=utf-8'],
  '/view-job.js': ['view-job.js', 'text/javascript; charset=utf-8'],
  '/view-machine.js': ['view-machine.js', 'text/javascript; charset=utf-8'],
  '/view-group.js': ['view-group.js', 'text/javascript; charset=utf-8'],
  '/view-notice.js': ['view-notice.js', 'text/javascript; charset=utf-8'],
  '/view-overview.js': ['view-overview.js', 'text/javascript; charset=utf-8'],
  '/view-banner.js': ['view-banner.js', 'text/javascript; charset=utf-8'],
  '/view-detail.js': ['view-detail.js', 'text/javascript; charset=utf-8'],
  '/history.js': ['history.js', 'text/javascript; charset=utf-8'],
  '/sparkline.js': ['sparkline.js', 'text/javascript; charset=utf-8'],
  '/fonts/JetBrainsMono-2.304.woff2': ['fonts/JetBrainsMono-2.304.woff2', 'font/woff2'],
  '/fonts/LICENSE-JetBrainsMono.txt': ['fonts/LICENSE-JetBrainsMono.txt', 'text/plain; charset=utf-8'],
};
// A .woff2 carries its version in its name and never changes under it: the browser keeps it for a year (the rest is no-store).
const FONT_CACHE = { 'Cache-Control': 'private, max-age=31536000, immutable' };
const HEADERS = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; font-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
};
const COOKIE = 'mm_token';
const GZIP_MIN = 1024; // a smaller answer is not worth the compression

// Does the Accept-Encoding header name gzip (or *) with a quality above 0?
export function acceptsGzip(header) {
  for (const part of String(header || '').split(',')) {
    const [name, ...params] = part.trim().toLowerCase().split(';');
    if (name !== 'gzip' && name !== '*') continue;
    const q = params.map((p) => /^\s*q=([\d.]+)\s*$/.exec(p)?.[1]).find((v) => v !== undefined);
    if (q === undefined || Number(q) > 0) return true;
  }
  return false;
}

export function newToken() {
  return randomBytes(18).toString('base64url');
}

function sameToken(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
}

function cookieOf(req, name) {
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return '';
}

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);

// Decides whether a request may be served. Returns { ok, setCookie? }.
export function authorize(req, url, { token }) {
  if (!token) {
    // Loopback only: the Host header must name the loopback address, which blocks DNS-rebinding pages.
    const host = String(req.headers.host || '').replace(/:\d+$/, '').toLowerCase();
    return { ok: LOOPBACK.has(host) };
  }
  const given = url.searchParams.get('token');
  if (given && sameToken(given, token)) return { ok: true, setCookie: true };
  const supplied = cookieOf(req, COOKIE) || req.headers['x-monitor-token'];
  return { ok: Boolean(supplied) && sameToken(supplied, token) };
}

// The address to redirect to: same path and query, without the token. Leading slashes are collapsed so it can never be a "//host" address.
export function withoutToken(url) {
  const rest = new URLSearchParams(url.searchParams);
  rest.delete('token');
  const query = rest.toString();
  return `/${url.pathname.replace(/^\/+/, '')}${query ? `?${query}` : ''}`;
}

// Returns an http.Server (not yet listening). getState() -> { config, projects, machines }, served at /api/state after generatedAt.
// getHistory() -> { generatedAt, windowS, machines: { id: [[t, cpu, mem, gpu], …] } }, served at /api/history (the page asks at load and
// again after a reconnect or a long time hidden), gzipped when the browser accepts it.
export function createServer({ getState, getHistory = () => ({ generatedAt: Date.now(), windowS: 300, machines: {} }), token = null }) {
  const files = Object.fromEntries(Object.entries(FILES).map(([url, [name, type]]) => [url, { body: readFileSync(path.join(PUBLIC_DIR, name)), type }]));
  return http.createServer((req, res) => {
    const send = (status, body, type = 'text/plain; charset=utf-8', extra = {}) => {
      res.writeHead(status, { ...HEADERS, 'Content-Type': type, ...extra });
      res.end(req.method === 'HEAD' ? undefined : body);
    };
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(405, 'Method not allowed', undefined, { Allow: 'GET, HEAD' });
    let url;
    try {
      url = new URL(req.url, 'http://x');
    } catch {
      return send(400, 'Bad request');
    }
    const auth = authorize(req, url, { token });
    if (!auth.ok) return send(403, 'Forbidden');
    if (auth.setCookie) {
      // Any path: take the token out of the address (history, Referer-less logs, screen shares) and keep it in the cookie.
      const cookie = `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Strict`;
      return send(302, '', undefined, { 'Set-Cookie': cookie, Location: withoutToken(url) });
    }
    if (url.pathname === '/api/state') {
      return send(200, JSON.stringify({ generatedAt: Date.now(), ...getState() }), 'application/json; charset=utf-8');
    }
    if (url.pathname === '/api/history') {
      const body = JSON.stringify(getHistory());
      const type = 'application/json; charset=utf-8';
      const vary = { Vary: 'Accept-Encoding' };
      if (req.method !== 'GET' || body.length < GZIP_MIN || !acceptsGzip(req.headers['accept-encoding'])) return send(200, body, type, vary);
      // The rows are numbers in a few columns: about a quarter of the size (measured: 100 machines x 300 rows, 763 KB -> 174 KB, 17 ms).
      return gzip(body, (err, zipped) => (err ? send(200, body, type, vary) : send(200, zipped, type, { ...vary, 'Content-Encoding': 'gzip' })));
    }
    const file = files[url.pathname];
    if (!file) return send(404, 'Not found');
    if (file.type.startsWith('text/html')) {
      // The first state travels inside the page, so the first paint already shows data.
      const json = JSON.stringify({ generatedAt: Date.now(), ...getState() }).replace(/</g, '\\u003c');
      // A replacer function: a string would read "$'", "$`" and "$&" in the JSON (a command line such as `bash -c $'...'`) as patterns.
      return send(200, file.body.toString('utf8').replace('<!--boot-->', () => `<script type="application/json" id="boot">${json}</script>`), file.type);
    }
    return send(200, file.body, file.type, file.type === 'font/woff2' ? FONT_CACHE : {});
  });
}
