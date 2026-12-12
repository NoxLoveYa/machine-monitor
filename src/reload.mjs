// Hot reload: watches the config file and applies a valid change to the running poller. An invalid file (or a deleted one) keeps the
// running config and shows up as `config.error` in /api/state; the next valid save clears it. No collector code is loaded here: the
// registry from the start is used, so a changed collectorPaths or port only produces a warning.

import { watchFile, unwatchFile } from 'node:fs';
import { ConfigError, validateConfig } from './config.mjs';
import { readRaw } from './configfile.mjs';

const MAX_MESSAGES = 20;
const MAX_TEXT = 300;
const MAX_PROJECTS = 50;
const clip = (list) => list.slice(0, MAX_MESSAGES).map((s) => String(s).slice(0, MAX_TEXT));

// config: the config the poller started with (validateConfig's result). `poller.apply(machines)` receives every valid change.
export function createReloader({ file, registry, poller, config, log = () => {}, now = Date.now }) {
  const started = { port: config.port, collectorPaths: JSON.stringify(config.collectorPaths) };
  const state = { version: config.version, generation: 1, loadedAt: now(), error: null, warnings: config.warnings, projects: config.projects };
  let timer = null;
  let listener = null;
  let running = Promise.resolve();

  // The `config` and `projects` parts of /api/state.
  function view() {
    return {
      config: { version: state.version, generation: state.generation, loadedAt: state.loadedAt, error: state.error, warnings: clip(state.warnings) },
      projects: state.projects.slice(0, MAX_PROJECTS),
    };
  }

  function fail(messages) {
    state.error = { at: now(), messages: clip(messages) };
    log(`config not reloaded, the running config stays: ${state.error.messages[0]}`);
  }

  // Reads the file once and applies it. Returns true when the new config is running.
  async function reload() {
    let next;
    try {
      next = validateConfig(readRaw(file).raw, registry);
      poller.apply(next.machines);
    } catch (err) {
      fail(err instanceof ConfigError ? err.errors : [err.message || 'the config could not be loaded']);
      return false;
    }
    const warnings = [...next.warnings];
    if (next.port !== started.port) warnings.push('port changed in the file: needs a restart');
    if (JSON.stringify(next.collectorPaths) !== started.collectorPaths) warnings.push('collectorPaths changed in the file: needs a restart (no collector code is loaded while running)');
    Object.assign(state, { version: next.version, generation: state.generation + 1, loadedAt: now(), error: null, warnings, projects: next.projects });
    log(`config reloaded (generation ${state.generation})`);
    return true;
  }

  // Reloads are queued one after the other, so two quick saves never apply out of order.
  const queued = () => (running = running.then(reload, reload));

  // fs.watchFile, not fs.watch: it keeps working when an editor saves by rename and behaves the same on every platform.
  function watch({ interval = 2000, debounceMs = 300 } = {}) {
    listener = () => {
      clearTimeout(timer);
      timer = setTimeout(queued, debounceMs);
      timer.unref?.();
    };
    watchFile(file, { interval, persistent: false }, listener);
  }

  function stop() {
    clearTimeout(timer);
    if (listener) unwatchFile(file, listener);
    listener = null;
  }

  return { view, reload: queued, watch, stop };
}
