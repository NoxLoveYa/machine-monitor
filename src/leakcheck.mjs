// Scans the files of the repository for private values before they are committed or published.
// Built-in patterns: IPv4 addresses, e-mail addresses, home folders. Plus a deny-list of words from an untracked local file
// (`.leakcheck.local`, one case-insensitive word or phrase per line, "#" starts a comment).

import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import path from 'node:path';

export const DENY_FILE = '.leakcheck.local';

export const PATTERNS = [
  ['IPv4 address', /\b(?!127\.0\.0\.1\b|0\.0\.0\.0\b)(?:\d{1,3}\.){3}\d{1,3}\b/],
  ['e-mail address', /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/],
  ['Windows home folder', /[A-Za-z]:[\\/]+Users[\\/]/i],
  ['macOS home folder', /\/Users\//],
];

const SKIP_EXT = new Set(['.png', '.jpg', '.jpeg', '.gif', '.ico', '.webp', '.woff', '.woff2']);
const SKIP_DIRS = new Set(['.git', 'node_modules']);
const MAX_BYTES = 1024 * 1024;

export function listFiles(root) {
  try {
    const out = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    return out.split('\0').filter(Boolean);
  } catch {
    const files = [];
    const walk = (dir) => {
      for (const name of readdirSync(path.join(root, dir))) {
        const rel = path.join(dir, name);
        if (statSync(path.join(root, rel)).isDirectory()) {
          if (!SKIP_DIRS.has(name)) walk(rel);
        } else files.push(rel);
      }
    };
    walk('');
    return files;
  }
}

export function readDenyList(root) {
  const file = path.join(root, DENY_FILE);
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8').split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#')).map((l) => l.toLowerCase());
}

// Returns [{ file, line, what }]. A hit on the deny-list names its entry number, never its text.
export function scan(root, { files = listFiles(root), deny = readDenyList(root) } = {}) {
  const hits = [];
  for (const rel of files) {
    const norm = rel.split(path.sep).join('/');
    if (norm === DENY_FILE || SKIP_EXT.has(path.extname(rel).toLowerCase())) continue;
    const full = path.join(root, rel);
    let text;
    try {
      if (statSync(full).size > MAX_BYTES) continue;
      text = readFileSync(full, 'utf8');
    } catch {
      continue;
    }
    // The path itself must be clean too.
    const lines = [`${norm}`, ...text.split(/\r?\n/)];
    lines.forEach((line, i) => {
      const where = i === 0 ? 0 : i;
      for (const [what, re] of PATTERNS) if (re.test(line)) hits.push({ file: norm, line: where, what });
      const lower = line.toLowerCase();
      deny.forEach((word, n) => {
        if (lower.includes(word)) hits.push({ file: norm, line: where, what: `deny-list entry #${n + 1}` });
      });
    });
  }
  return hits;
}

export function formatHits(hits) {
  return hits.map((h) => `${h.file}${h.line ? `:${h.line}` : ' (file name)'}  ${h.what}`).join('\n');
}
