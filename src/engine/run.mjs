// `machine-monitor engine`: the engine on this process's stdin and stdout, over the same poller and hot reload as `serve`.
// Only protocol lines go to stdout; the log goes to stderr.

import { existsSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { defaultConfigPath } from '../config.mjs';
import { demoHistory, demoState } from '../demo.mjs';
import { Poller } from '../poller.mjs';
import { createReloader, fileStamp, watchConfig } from '../reload.mjs';
import { killAll } from '../runner.mjs';
import { createAlertBook } from './alerts.mjs';
import { createEngine } from './engine.mjs';
import { createLineReader, createWriter, exitAfterFlush, fdSink } from './lines.mjs';

export function demoSource(scenario, now = Date.now) {
  const startedAt = now();
  return { state: () => demoState(startedAt, now(), scenario), history: () => demoHistory(startedAt, now(), scenario), pace() {}, stop() {} };
}

// The poller and hot reload of the config file, as a source.
function liveSource(file, { config, registry }, since, log) {
  const poller = new Poller(config.machines, registry);
  poller.start();
  const reloader = createReloader({ file, registry, poller, config, log });
  reloader.watch({ since });
  return {
    state: () => ({ ...reloader.view(), ...poller.state() }),
    history: () => poller.history(),
    pace: (n) => poller.setPace(n),
    stop: () => {
      reloader.stop();
      poller.stop();
    },
  };
}

// Why the engine cannot work, in words for the app.
export function problemOf(file, error, home = os.homedir()) {
  if (existsSync(file)) return { title: 'Config not usable', text: String(error.message).slice(0, 600), path: file };
  // the machine queue's own machine files are not read: say so, or "no config" looks wrong to who has them
  const queued = existsSync(path.join(home, '.machine-queue', 'machines'));
  const text = queued
    ? 'There is no config file. The machine files of your machine queue are not read: write the monitor config at this path.'
    : 'There is no config file. Run "machine-monitor init", or write the config at this path.';
  return { title: 'No config', text, path: file };
}

// file: the config file (not used with a demo scenario). load: reads and validates it (src/cli.mjs loadAll).
export async function runEngine({ file, scenario = null, load }) {
  const log = (text) => process.stderr.write(`${text}\n`);
  console.log = console.info = console.debug = console.error; // stdout is the protocol's: a collector must not write there
  const demo = scenario !== null;
  let source = null;
  let problem = null;
  let since = null;
  const open = async () => {
    since = fileStamp(file); // before the read: a save after this point is applied by the first watch
    try {
      const loaded = await load(file);
      for (const w of loaded.config.warnings) log(`warning: ${w}`);
      return { source: liveSource(file, loaded, since, log) };
    } catch (err) {
      const why = problemOf(file, err);
      log(why.text);
      return { problem: why };
    }
  };
  if (demo) source = demoSource(scenario);
  else ({ source = null, problem = null } = await open());
  const { version } = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
  const book = createAlertBook({ file: demo ? null : path.join(path.dirname(defaultConfigPath()), 'engine-state.json'), log });
  let engine;
  const writer = createWriter(fdSink(1), () => engine.stop());
  engine = createEngine({ writer, source, problem, book, demo, version, log });

  process.stdin.setEncoding('utf8');
  process.stdin.on('data', createLineReader(engine.command, log));
  for (const event of ['end', 'error']) process.stdin.on(event, () => engine.stop());
  process.on('SIGINT', engine.stop);
  process.on('SIGTERM', engine.stop);
  engine.start();

  // No usable config: the same watch as the hot reload, until there is one. One try at a time.
  let stopWaiting = () => {};
  if (problem) {
    let trying = Promise.resolve();
    const retry = async () => {
      if (JSON.stringify(fileStamp(file)) === JSON.stringify(since)) return; // nothing new (a missing file is reported once at the start)
      const next = await open();
      if (next.problem) return engine.report(next.problem);
      stopWaiting();
      engine.attach(next.source);
    };
    stopWaiting = watchConfig(file, () => (trying = trying.then(retry, retry)), { since });
  }

  await engine.done;
  stopWaiting();
  killAll(); // the polls run in their own process group
  await exitAfterFlush(writer);
}
