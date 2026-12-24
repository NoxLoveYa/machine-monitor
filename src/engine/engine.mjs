// The engine of the desktop app: looks at the monitor's state once a second and says what changed (docs/app-protocol.md).

import { setSteering } from '../model/journal-model.js';
import { normalizeState } from '../model/model.js';
import { targetOf } from './alerts.mjs';
import { describeJob, jobDetail, listedItems } from './jobs.mjs';
import { alertTone, buildStatus, buildView } from './view.mjs';
import { tidy } from './words.mjs';

const TICK_MS = 1000; // a view at most this often
const HIDDEN_PACE = 4; // the polls of a hidden window come this many times slower

// source: { file, state(), history(), pace(n), stop() } of the monitor; null with `problem` (problem.mjs). starter(): writes the first
// config. book: createAlertBook.
export function createEngine({ writer, source = null, problem = null, starter = () => {}, book, demo = false, version, now = Date.now, log = () => {} }) {
  let visible = true;
  let openId = null;
  let lastView = '';
  let lastJob = '';
  let state = null;
  let ready = false; // the first look at the alerts is the baseline: not before every machine has answered or failed once
  let stopped = false;
  let timer = null;
  let finish;
  const done = new Promise((resolve) => (finish = resolve));

  function look() {
    const at = now();
    const next = normalizeState({ generatedAt: at, ...source.state() });
    setSteering(next.config.steering);
    return next;
  }

  function sendJob() {
    if (openId === null) return;
    const message = tidy(jobDetail(state, openId, state.generatedAt));
    const text = JSON.stringify(message);
    if (text === lastJob) return;
    lastJob = text;
    writer.send(message);
  }

  function sendNotices(news) {
    if (!news.length) return;
    const at = state.generatedAt;
    const jobs = new Map(listedItems(state, at).map((item) => describeJob(state, item, at)).map((job) => [job.id, job]));
    for (const a of news) {
      if (!book.muted(a, jobs)) writer.send(tidy({ type: 'notice', id: a.id, tone: alertTone(a.sev), title: a.title, text: a.sub, target: targetOf(a) }));
    }
  }

  function tick() {
    try {
      state = look();
      ready ||= state.machines.every((m) => m.status !== 'connecting');
      const { alerts, news } = ready ? book.refresh(state, state.generatedAt) : { alerts: [], news: [] };
      sendNotices(news);
      // hidden: only what the tray shows, so that it stays true
      const about = { history: visible ? source.history() : undefined, alerts, isRead: book.isRead, mutes: book.mutes(), file: source.file };
      const view = tidy(visible ? buildView(state, state.generatedAt, about) : buildStatus(state, state.generatedAt, about));
      const text = JSON.stringify({ ...view, at: 0 });
      if (text !== lastView) {
        lastView = text;
        writer.send(view);
      }
      sendJob();
      book.flush();
    } catch (err) {
      log(`could not build the view: ${err.stack || err.message}`); // the next tick tries again
    }
  }

  function every() {
    clearInterval(timer);
    timer = setInterval(tick, TICK_MS);
  }

  const COMMANDS = {
    open({ id }) {
      if (typeof id !== 'string') return;
      openId = id;
      lastJob = '';
      writer.drop('job');
      if (state) sendJob();
    },
    close() {
      openId = null;
      writer.drop('job');
    },
    visible({ on }) {
      if (typeof on !== 'boolean' || on === visible) return;
      visible = on;
      source?.pace(on ? 1 : HIDDEN_PACE);
      lastView = '';
      writer.drop(on ? 'status' : 'view'); // what is queued and unsent is out of date
      if (on && source) {
        tick();
        every();
      }
    },
    read({ id }) {
      if (typeof id === 'string') book.read(id); // the next tick sends the new count
    },
    mute({ target, until }) {
      if (!book.mute(target, until)) log('mute needs a target and until: ignored');
    },
    starter() {
      if (!source) starter();
    },
    quit: () => stop(),
  };

  function command(line) {
    if (stopped) return;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      log('a command line is not JSON: ignored');
      return;
    }
    if (!Object.hasOwn(COMMANDS, message?.type ?? '')) return log('unknown command: ignored');
    try {
      COMMANDS[message.type](message);
    } catch (err) {
      log(`${message.type} failed: ${err.message}`);
    }
  }

  function start() {
    writer.send({ type: 'hello', protocol: 1, version, demo });
    if (problem) return writer.send(tidy({ type: 'problem', ...problem }));
    tick();
    every();
  }

  // The config that was missing or wrong has changed: its monitor, or what is wrong with it now.
  function attach(next) {
    if (stopped) return next.stop();
    source = next;
    source.pace(visible ? 1 : HIDDEN_PACE);
    tick();
    every();
  }

  function report(next) {
    if (!stopped) writer.send(tidy({ type: 'problem', ...next }));
  }

  function stop() {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
    source?.stop();
    book.flush(true);
    finish();
  }

  return { start, command, tick, attach, report, stop, done };
}
