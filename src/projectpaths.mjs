// Paths of a project on a machine: root + folder + relative path. Pure string work; the values are quoted later by the collector
// scripts (pathArg / globArg), these checks only keep a bad value out of the config.

export const OSES = ['windows', 'macos', 'linux'];

export const sepOf = (os) => (os === 'windows' ? '\\' : '/');

// The checkout's folder name: a plain token, so the glob holds exactly the one `*` the project adds.
const FOLDER = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
export const folderProblem = (value) => (typeof value === 'string' && FOLDER.test(value) ? null : "the checkout's folder name (letters, digits, . _ -; no path, no *)");

// A root holds the project checkouts. Absolute (`X:\`, `\\server\share`, `/...`) or `~`-prefixed: over ssh a relative path would
// resolve against the home folder, which nobody means. No wildcard: the glob must hold exactly the one `*` the project adds.
export function rootProblem(value) {
  if (typeof value !== 'string' || !value) return 'a folder path';
  if (value.length > 260) return 'at most 260 characters';
  if (/[\0\r\n]/.test(value)) return 'no line breaks or NUL';
  if (/[*?[\]]/.test(value)) return 'no * ? [ ] in a root';
  if (!/^(?:[A-Za-z]:[\\/]|\\\\[^\\/]|\/|~(?:[\\/]|$))/.test(value)) return 'must be absolute (C:\\..., \\\\server\\share, /...) or start with ~';
  return null;
}

// A path inside the project's folder (`targetDir`, `log`): "/"-separated, no way out of the folder, no wildcard.
export function relativeProblem(value) {
  if (typeof value !== 'string' || !value) return 'a relative path such as "target/dev"';
  if (value.length > 200) return 'at most 200 characters';
  if (/[\0\r\n]/.test(value)) return 'no line breaks or NUL';
  if (/[*?[\]]/.test(value)) return 'no * ? [ ] in a relative path';
  if (value.includes('\\')) return 'write the path with "/" (it is converted for Windows)';
  if (value.startsWith('/') || /^[A-Za-z]:/.test(value)) return 'must be relative to the project folder (no leading "/" or drive)';
  if (value.split('/').some((s) => s === '' || s === '..')) return 'no empty or ".." segment';
  return null;
}

// `<root><sep><folder>*`: the main checkout and every worktree folder.
export function projectGlob(os, root, folder) {
  return `${root.replace(/[\\/]+$/, '')}${sepOf(os)}${folder}*`;
}

// `<base><sep><rel>`, the relative path written with "/".
export function joinRelative(os, base, rel) {
  return `${base}${sepOf(os)}${rel.split('/').join(sepOf(os))}`;
}
