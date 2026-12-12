// Runs one script on one machine (locally, or through ssh) with a hard timeout. Never uses a shell.

import { spawn, execFile } from 'node:child_process';
import { localCommand, remoteCommand } from './script.mjs';

const MAX_OUTPUT = 4 * 1024 * 1024;

export function sshArgs(machine, remote) {
  const s = machine.ssh;
  const args = [
    '-T', '-q',
    '-o', 'BatchMode=yes',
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

export function commandFor(machine, script) {
  if (machine.transport === 'local') return localCommand(machine.os, script);
  return { file: 'ssh', args: sshArgs(machine, remoteCommand(machine.os, script)) };
}

// Resolves { ok, stdout, stderr, error }. Never rejects.
export function run(machine, script) {
  const { file, args } = commandFor(machine, script);
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timedOut = false;
    const done = (r) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(r);
    };
    let child;
    try {
      child = spawn(file, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, shell: false });
    } catch (err) {
      return done({ ok: false, stdout, stderr, error: `cannot start ${file}: ${err.message}` });
    }
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
    }, machine.timeoutMs);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d) => {
      if (stdout.length < MAX_OUTPUT) stdout += d;
    });
    child.stderr.on('data', (d) => {
      if (stderr.length < 8192) stderr += d;
    });
    child.on('error', (err) => done({ ok: false, stdout, stderr, error: err.code === 'ENOENT' ? `${file} not found` : err.message }));
    child.on('close', (code) => {
      if (timedOut) return done({ ok: false, stdout, stderr, error: `timed out after ${machine.timeoutMs / 1000} s` });
      done({ ok: true, code, stdout, stderr, error: code === 0 ? undefined : sshReason(machine, code, stderr) });
    });
  });
}

// ssh exits with 255 when it cannot connect; the first stderr line says why.
function sshReason(machine, code, stderr) {
  const line = String(stderr).split('\n').map((l) => l.trim()).find(Boolean);
  if (machine.transport === 'ssh' && code === 255) return line ? line.slice(0, 160) : 'ssh connection failed';
  return line ? line.slice(0, 160) : `exit code ${code}`;
}

function killTree(child) {
  try {
    if (process.platform === 'win32' && child.pid) execFile('taskkill', ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true }, () => {});
    else child.kill('SIGKILL');
  } catch {
    /* already gone */
  }
}
