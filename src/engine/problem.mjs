// Why the config cannot be used, in words for the app (docs/app-protocol.md, `problem`).

import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// What an error names before its colon: `machines[0].id`, `machines[3] (mac), entry "top", options`.
const PLACE = /^(\w+(?:\[\d+\]| \([\w-]+\)|\.[^\s:]+|, entry "[^"]*"|, \w+)*): (.+)$/s;
const JSON_ERROR = /^.* (is not valid JSON: .*?)(?: at (line \d+, column \d+|position \d+))?$/s;

// { place, text } of an error of the validation; `place` is '' when it names none.
export function errorOf(message) {
  const json = JSON_ERROR.exec(message);
  if (json) return { place: json[2] ?? '', text: `The file ${json[1]}` };
  const [, place, text] = PLACE.exec(message) ?? [null, '', message];
  return { place, text };
}

// messages: every error. running: the config before it stays in use.
export function configProblem(file, messages, running = false) {
  const stays = 'The last good one is still in use.';
  if (running && !existsSync(file)) return { title: 'The config file is gone', text: stays, path: file };
  const errors = messages.map(errorOf);
  const title = errors.length === 1 ? 'The config file has an error' : `The config file has ${errors.length} errors`;
  return { title, text: running ? stays : 'The monitor starts by itself once the file is good.', path: file, errors };
}

// error: what reading the config at the start threw.
export function problemOf(file, error, home = os.homedir()) {
  if (existsSync(file)) return configProblem(file, error.errors ?? [String(error.message)]);
  // the machine queue's own machine files are not read: say so, or "no config" looks wrong to who has them
  const queued = existsSync(path.join(home, '.machine-queue', 'machines'));
  const text = `There is no config file, which lists the machines. Begin with this computer, and add the others to the file later.${queued ? ' The machine files of your machine queue are not read.' : ''}`;
  return { title: 'No machines yet', text, path: file, starter: true };
}
