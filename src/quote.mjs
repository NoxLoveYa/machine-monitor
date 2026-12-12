// Quoting for values that a collector puts into a script it sends to a machine.
// Rule: a value (a path, a name) is only ever placed inside a quoted literal built here, never raw.

const BAD = /[\0\r\n]/;
const MAX = 1000;

export function checkText(value, what = 'value') {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX || BAD.test(value)) {
    throw new TypeError(`${what}: expected a non-empty single-line string of at most ${MAX} characters`);
  }
  return value;
}

// PowerShell single-quoted literal. PowerShell also treats the typographic single quotes as quote characters.
export function quotePs(value) {
  return `'${checkText(value).replace(/['‘’‚‛]/g, (m) => m + m)}'`;
}

// POSIX sh single-quoted literal.
export function quoteSh(value) {
  return `'${checkText(value).replace(/'/g, `'\\''`)}'`;
}

export function quote(os, value) {
  return os === 'windows' ? quotePs(value) : quoteSh(value);
}

// A path argument. A leading ~ means the home folder of the account the command runs under.
export function pathArg(os, value) {
  checkText(value, 'path');
  const home = /^~(?:[\\/]|$)/.test(value);
  const rest = home ? value.slice(1).replace(/^[\\/]/, '') : value;
  if (os === 'windows') {
    if (!home) return quotePs(value);
    return rest ? `(Join-Path $HOME ${quotePs(rest)})` : '$HOME';
  }
  // A relative path that starts with "-" would be read as an option by df, head, node ...: "./" makes it a file name.
  if (!home) return quoteSh(value.startsWith('-') ? `./${value}` : value);
  return rest ? `"$HOME"${quoteSh('/' + rest)}` : '"$HOME"';
}

// A name of an executable or a plain token: letters, digits and . _ + -
export function isToken(value) {
  return typeof value === 'string' && /^[\w.+-]{1,100}$/.test(value);
}

export const helpers = { quote, quotePs, quoteSh, pathArg, isToken };
