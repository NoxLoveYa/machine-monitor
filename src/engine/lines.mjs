// The wire of the desktop app protocol (docs/app-protocol.md): one JSON object per line, in both directions.

import { write } from 'node:fs';

const MAX_LINE = 64 * 1024; // a command is short: a longer line without an end is not one
const MAX_QUEUED = 100; // notices and problems that wait for a slow reader

// -> feed(chunk). Calls onLine for every complete line, however the chunks split or join them.
export function createLineReader(onLine, log = () => {}) {
  let buffer = '';
  return (chunk) => {
    const lines = (buffer + chunk).split('\n');
    buffer = lines.pop();
    for (const line of lines) if (line.trim()) onLine(line);
    if (buffer.length > MAX_LINE) {
      log('a command line is too long: ignored');
      buffer = '';
    }
  };
}

// A sink for createWriter: all of `text` to a file descriptor, then done(err). Not process.stdout: on Windows a write to a full
// pipe there stops the whole process until the reader reads; here it only holds a worker thread.
export function fdSink(fd) {
  return (text, done) => {
    const buffer = Buffer.from(text);
    let offset = 0;
    const next = () =>
      write(fd, buffer, offset, buffer.length - offset, null, (err, n) => {
        if (err?.code === 'EAGAIN') return setTimeout(next, 20);
        if (err) return done(err);
        offset += n;
        return offset < buffer.length ? next() : done();
      });
    next();
  };
}

// Writes messages to sink(line, done), one at a time. A slow reader gets the latest `view`, `status` and `job`, never a growing queue of old
// ones. onError: the reader is gone.
export function createWriter(sink, onError = () => {}) {
  let busy = false;
  let broken = false;
  const latest = new Map(); // type -> line
  const queued = [];
  let waiting = [];

  function pump() {
    if (busy || broken) return;
    let line = queued.shift();
    if (line === undefined) {
      const [type] = latest.keys();
      if (type === undefined) {
        for (const done of waiting.splice(0)) done();
        return;
      }
      line = latest.get(type);
      latest.delete(type);
    }
    busy = true;
    sink(line, (err) => {
      busy = false;
      if (!err) return pump();
      broken = true;
      for (const done of waiting.splice(0)) done();
      return onError(err);
    });
  }

  return {
    send(message) {
      const line = `${JSON.stringify(message)}\n`;
      if (message.type === 'view' || message.type === 'job' || message.type === 'status') latest.set(message.type, line);
      else if (queued.length < MAX_QUEUED) queued.push(line);
      pump();
    },
    drop: (type) => latest.delete(type),
    // Resolves when everything is written, or nothing can be any more.
    flushed: () => new Promise((resolve) => (broken || (!busy && !queued.length && !latest.size) ? resolve() : waiting.push(resolve))),
  };
}

// Ends the process once the last lines are out. A reader that stopped reading must not keep it: the write in flight would also
// block process.exit(), so the process is killed.
export async function exitAfterFlush(writer, ms = 1000) {
  const stuck = setTimeout(() => process.kill(process.pid, 'SIGKILL'), ms);
  await writer.flushed();
  clearTimeout(stuck);
  process.exit(0);
}
