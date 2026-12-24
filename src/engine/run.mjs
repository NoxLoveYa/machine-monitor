// `machine-monitor engine`: the engine on this process's stdin and stdout, over the poller and the hot reload.
// Only protocol lines go to stdout; the log goes to stderr.

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { defaultConfigPath, initConfig } from '../config.mjs';
import { demoHistory, demoState } from '../demo.mjs';
import { Poller } from '../poller.mjs';
import { createReloader, fileStamp, watchConfig } from '../reload.mjs';
import { killAll } from '../runner.mjs';
import { createAlertBook } from './alerts.mjs';
import { createEngine } from './engine.mjs';
import { createLineReader, createWriter, exitAfterFlush, fdSink } from './lines.mjs';
import { problemOf } from './problem.mjs';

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
    file,
    state: () => ({ ...reloader.view(), ...poller.state() }),
    history: () => poller.history(),
    pace: (n) => poller.setPace(n),
    stop: () => {
      reloader.stop();
      poller.stop();
    },
  };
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
      log([why.title, ...(why.errors ?? []).map((e) => [e.place, e.text].filter(Boolean).join(': '))].join('\n  - '));
      return { problem: why };
    }
  };
  if (demo) source = demoSource(scenario);
  else ({ source = null, problem = null } = await open());
  const { version } = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
  const book = createAlertBook({ file: demo ? null : path.join(path.dirname(defaultConfigPath()), 'engine-state.json'), log });
  let engine;
  const writer = createWriter(fdSink(1), () => engine.stop());
  let retryNow = () => {};
  const starter = () => {
    try {
      initConfig(file); // never over a file that is there
      retryNow();
    } catch (err) {
      engine.report({ title: 'The config file could not be written', text: String(err.message), path: file, starter: true });
    }
  };
  engine = createEngine({ writer, source, problem, starter, book, demo, version, log });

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
    retryNow = () => (trying = trying.then(retry, retry));
    stopWaiting = watchConfig(file, retryNow, { since });
  }

  await engine.done;
  stopWaiting();
  killAll(); // the polls run in their own process group
  await exitAfterFlush(writer);
}
