// A JSON.parse error without file content: V8 quotes up to about 20 characters around the error (`Unexpected token 'u', ..."st", "x":
// undefined}" is not valid JSON`), and a host name or key path could be there. Only the fixed reason and the position are kept.

export function jsonProblem(err) {
  const message = String(err?.message ?? '');
  const position = /at position (\d+)(?: \(line (\d+) column (\d+)\))?/.exec(message);
  const where = position ? (position[2] ? ` at line ${position[2]}, column ${position[3]}` : ` at position ${position[1]}`) : '';
  const token = /^Unexpected token '(.)'/su.exec(message); // one character, never the excerpt after it
  let reason;
  if (token) reason = `unexpected token '${token[1]}'`;
  else if (position) reason = message.slice(0, position.index).replace(/"[^"]*"/g, '').replace(/\s+(in|after) JSON\s*$/, '').trim().slice(0, 80);
  else if (/^Unexpected end of JSON input/.test(message)) reason = 'unexpected end of the file';
  else reason = 'syntax error';
  return `${reason || 'syntax error'}${where}`;
}
