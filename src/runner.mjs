// Runs one script on one machine (locally, or through ssh) with a hard timeout. Never uses a shell.

import { spawn, execFile, execFileSync } from 'node:child_process';
import path from 'node:path';
import { localCommand, remotePlan, streamPlan, splitFrames } from './script.mjs';
import { systemExecutable } from './executables.mjs';

const MAX_OUTPUT = 4 * 1024 * 1024;

// ssh must not do anything the user's ~/.ssh/config would add: no forwarding, no tunnels, no local command, no shared master
// connection, no known_hosts writes. A host has to be in known_hosts already (connect once by hand).
// LogLevel=ERROR (not -q) keeps ssh's own error lines on stderr so the card can show why a connection failed.
export function sshArgs(machine, remote) {
  const s = machine.ssh;
  const args = [
    '-T', '-a', '-x',
    '-o', 'LogLevel=ERROR',
    '-o', 'BatchMode=yes',
    '-o', 'ClearAllForwardings=yes',
    '-o', 'PermitLocalCommand=no',
    '-o', 'UpdateHostKeys=no',
    '-o', 'StrictHostKeyChecking=yes',
    '-o', 'ControlMaster=no',
    '-o', 'ControlPath=none',
    '-o', 'ConnectTimeout=3',
    '-o', 'ServerAliveInterval=3',
    '-o', 'ServerAliveCountMax=2',
  ];
  if (s.identityFile) args.push('-i', s.identityFile, '-o', 'IdentitiesOnly=yes');
  if (s.port) args.push('-p', String(s.port));
  if (s.user) args.push('-l', s.user);
  args.push(s.host, remote);
  return args;
}

// { file, args, stdin }: `stdin` (optional) is written to the process's standard input, then closed.
export function commandFor(machine, script) {
  if (machine.transport === 'local') return localCommand(machine.os, script);
  const { command, stdin } = remotePlan(machine.os, script, machine.timeoutMs);
  return { file: systemExecutable('ssh', { sshPath: machine.sshPath }), args: sshArgs(machine, command), stdin };
}

// The processes of polls that are running now, so that quitting the monitor can end them (see killAll).
const running = new Set();

// Ends every running poll process and what it started. Synchronous: it is called just before process.exit, and the polls
// run in their own process group (POSIX) so Ctrl+C in the terminal does not reach them.
export function killAll(platform = process.platform) {
  for (const child of running) {
    try {
      if (!child.pid) continue;
      if (platform === 'win32') execFileSync(systemExecutable('taskkill'), ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true, stdio: 'ignore' });
      else process.kill(-child.pid, 'SIGKILL');
    } catch {
      try {
        child.kill('SIGKILL');
      } catch {
        /* already gone */
      }
    }
  }
  running.clear();
}

// Resolves { ok, stdout, stderr, error }. Never rejects and never throws.
// `signal` (an AbortSignal, optional): when it aborts, the process and everything it started are killed and the result is { ok: false }.
export function run(machine, script, { signal } = {}) {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timer;
    const onAbort = () => {
      if (child) {
        killTree(child);
        child.stdout?.destroy();
        child.stderr?.destroy();
      }
      done({ ok: false, stdout, stderr, error: 'aborted' });
    };
    const done = (r) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (child) running.delete(child);
      resolve(r);
    };
    let file = '';
    let child;
    if (signal?.aborted) return done({ ok: false, stdout, stderr, error: 'aborted' });
    try {
      const command = commandFor(machine, script);
      file = command.file;
      // POSIX: its own process group, so the timeout can kill the shell and everything it started.
      child = spawn(file, command.args, { stdio: [command.stdin === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'], windowsHide: true, shell: false, detached: process.platform !== 'win32' });
      running.add(child);
      if (command.stdin !== undefined) {
        child.stdin.on('error', () => {}); // the process may end before it reads everything
        child.stdin.end(command.stdin);
      }
    } catch (err) {
      return done({ ok: false, stdout, stderr, error: `cannot start ${file ? path.basename(file) : 'the command'}: ${err.message}`.slice(0, 160) });
    }
    timer = setTimeout(() => {
      // Do not wait for 'close': a grandchild that keeps the pipes open would hold it back for ever.
      killTree(child);
      child.stdout.destroy();
      child.stderr.destroy();
      done({ ok: false, stdout, stderr, error: `timed out after ${machine.timeoutMs / 1000} s` });
    }, machine.timeoutMs);
    signal?.addEventListener('abort', onAbort, { once: true });
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d) => {
      if (stdout.length < MAX_OUTPUT) stdout += d;
    });
    child.stderr.on('data', (d) => {
      if (stderr.length < 8192) stderr += d;
    });
    child.on('error', (err) => done({ ok: false, stdout, stderr, error: err.code === 'ENOENT' ? `${path.basename(file)} not found` : err.message }));
    child.on('close', (code) => done({ ok: true, code, stdout, stderr, error: code === 0 ? undefined : sshReason(machine, code, stderr) }));
  });
}

// One persistent session: a single ssh login (or local process) that prints a frame every `intervalMs` (src/script.mjs, streamScript).
// `onFrame(text)` is called for every complete frame. Resolves { error, code, frames } when the session ends, whatever the reason:
// the process ended, `signal` aborted, no frame came for `timeoutMs + 2 * intervalMs` (the connection hangs), or the output grew
// past MAX_OUTPUT without a frame. Never rejects. The caller opens a new session if it still wants one.
// `spawn` (optional): replaces child_process.spawn, so a test can start a stand-in for ssh on a platform that cannot run a script as a program.
export function stream(machine, { script, nonce, intervalMs }, { signal, onFrame, spawn: start = spawn } = {}) {
  return new Promise((resolve) => {
    let buffer = '';
    let stderr = '';
    let frames = 0;
    let settled = false;
    let timer;
    let child;
    const stall = machine.timeoutMs + 2 * intervalMs;
    const done = (r) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (child) running.delete(child);
      resolve({ frames, ...r });
    };
    const end = (error) => {
      if (child) {
        killTree(child);
        child.stdout?.destroy();
        child.stderr?.destroy();
      }
      done({ error });
    };
    const onAbort = () => end('aborted');
    const arm = () => {
      clearTimeout(timer);
      timer = setTimeout(() => end(frames ? `no frame for ${Math.round(stall / 1000)} s` : `no answer in ${Math.round(stall / 1000)} s`), stall);
    };
    if (signal?.aborted) return done({ error: 'aborted' });
    let file = '';
    try {
      let command;
      if (machine.transport === 'local') command = { ...localCommand(machine.os, script), keepStdin: false };
      else {
        const plan = streamPlan(machine.os, script, machine.timeoutMs);
        command = { file: systemExecutable('ssh', { sshPath: machine.sshPath }), args: sshArgs(machine, plan.command), stdin: plan.stdin, keepStdin: plan.keepStdin };
      }
      file = command.file;
      child = start(file, command.args, { stdio: [command.stdin === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'], windowsHide: true, shell: false, detached: process.platform !== 'win32' });
      running.add(child);
      if (command.stdin !== undefined) {
        child.stdin.on('error', () => {});
        if (command.keepStdin) child.stdin.write(command.stdin);
        else child.stdin.end(command.stdin);
      }
    } catch (err) {
      return done({ error: `cannot start ${file ? path.basename(file) : 'the command'}: ${err.message}`.slice(0, 160) });
    }
    arm();
    signal?.addEventListener('abort', onAbort, { once: true });
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d) => {
      buffer += d;
      const split = splitFrames(buffer, nonce);
      buffer = split.rest;
      for (const text of split.frames) {
        frames++;
        arm();
        try {
          onFrame?.(text);
        } catch {
          /* a bad frame never ends the session */
        }
      }
      if (buffer.length > MAX_OUTPUT) end('output without a frame marker');
    });
    child.stderr.on('data', (d) => {
      if (stderr.length < 8192) stderr += d;
    });
    child.on('error', (err) => done({ error: err.code === 'ENOENT' ? `${path.basename(file)} not found` : err.message }));
    child.on('close', (code) => done({ code, error: code === 0 ? 'the session ended' : sshReason(machine, code, stderr) }));
  });
}

// The reason shown in the card for a non-zero exit. ssh exits with 255 when it cannot connect or log in: its last stderr line says why.
export function sshReason(machine, code, stderr) {
  const lines = String(stderr).split('\n').map((l) => l.trim()).filter(Boolean);
  if (machine.transport === 'ssh' && code === 255) {
    if (/host key verification failed/i.test(stderr)) return `host key not trusted: run "ssh ${machine.ssh?.host ?? '<host>'}" once by hand`.slice(0, 160);
    const line = lines.filter((l) => /[A-Za-z]/.test(l) && !/^[@#\s]+$/.test(l)).pop();
    return line ? line.slice(0, 160) : 'ssh connection failed';
  }
  return lines[0] ? lines[0].slice(0, 160) : `exit code ${code}`;
}

// Kills the process and everything it started.
export function killTree(child, platform = process.platform) {
  if (!child.pid) return;
  // Already exited and its output closed: the pid may belong to an unrelated process by now.
  if (child.exitCode !== null && child.stdout?.destroyed) return;
  try {
    if (platform === 'win32') {
      execFile(systemExecutable('taskkill'), ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true }, (err) => {
        if (err) {
          try {
            child.kill();
          } catch {
            /* already gone */
          }
        }
      });
    } else process.kill(-child.pid, 'SIGKILL');
  } catch {
    try {
      child.kill('SIGKILL');
    } catch {
      /* already gone */
    }
  }
}
