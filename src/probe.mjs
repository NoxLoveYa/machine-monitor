// The OS probe of `add`: asks an ssh machine which OS it runs, with two fixed read-only scripts, through the same run() and sshArgs()
// a poll uses (same ssh hardening, timeout, remote watchdog and kill). It never writes known_hosts and never runs the hint it prints.
//
//   probeOs({ ssh, os, sshPath? }, { runner }) -> 'windows' | 'macos' | 'linux'   or throws
//
// Errors: ProbeError (exit code 3, nothing written) with a `kind`: 'hostkey', 'failed' (ssh could not connect or log in) or 'unknown'
// (it connected but the OS is none of the three). A plain Error (exit code 1) when --os contradicts what the machine answered.

import { run, sshReason } from './runner.mjs';

export const PROBE_TIMEOUT_MS = 8000;
const HOST_KEY = /host key verification failed|remote host identification has changed|no \S+ host key is known/i;

export class ProbeError extends Error {
  exitCode = 3;
  constructor(message, kind, detail = message) {
    super(message);
    this.kind = kind;
    this.detail = detail; // the message without "nothing written": add --os shows it as a warning
  }
}

// Display text only: values are POSIX-quoted when they hold anything outside [\w.@~/:-].
const quoted = (v) => (/^[\w.@~/:-]+$/.test(v) ? v : `'${v.replace(/'/g, `'\\''`)}'`);

export function hostKeyHint(ssh) {
  const parts = ['ssh'];
  if (ssh.port) parts.push('-p', String(ssh.port));
  if (ssh.identityFile) parts.push('-i', ssh.identityFile);
  parts.push(`${ssh.user ? `${ssh.user}@` : ''}${ssh.host}`, 'exit');
  return parts.map(quoted).join(' ');
}

function failure(machine, result) {
  const host = machine.ssh.host;
  if (!result.ok) return new ProbeError(`cannot probe ${host}: ${result.error}\nnothing written (add --os to write the entry anyway)`, 'failed', `cannot probe ${host}: ${result.error}`);
  if (result.code === 255 && HOST_KEY.test(result.stderr)) {
    const detail = `${host} is not in your known_hosts (or its key changed). machine-monitor never adds host keys.\nRun this once, check the fingerprint, answer "yes", then run add again:\n  ${hostKeyHint(machine.ssh)}`;
    return new ProbeError(`${detail}\nnothing written (add --os to write the entry anyway)`, 'hostkey', detail);
  }
  const reason = sshReason(machine, result.code, result.stderr);
  return new ProbeError(`cannot probe ${host}: ${reason}\nnothing written (add --os to write the entry anyway)`, 'failed', `cannot probe ${host}: ${reason}`);
}

export async function probeOs({ ssh, os = 'auto', sshPath } = {}, { runner = run } = {}) {
  const base = { transport: 'ssh', ssh, timeoutMs: PROBE_TIMEOUT_MS, ...(sshPath ? { sshPath } : {}) };
  const firstLine = (r) => String(r.stdout).split(/\r?\n/).map((l) => l.trim()).find(Boolean);
  let found;
  const unix = { ...base, os: 'linux' };
  const first = await runner(unix, 'uname -s');
  if (!first.ok || first.code === 255) throw failure(unix, first);
  if (first.code === 0) found = { Darwin: 'macos', Linux: 'linux' }[firstLine(first)];
  if (!found) {
    // No POSIX answer: a Windows machine runs the script through the PowerShell stub (docs/design-config-v2.md 4.2).
    const windows = { ...base, os: 'windows' };
    const second = await runner(windows, "'windows'");
    if (!second.ok || second.code === 255) throw failure(windows, second);
    if (second.code === 0 && firstLine(second) === 'windows') found = 'windows';
  }
  if (!found) {
    const message = `could not tell the OS of ${ssh.host}: pass --os windows, macos or linux`;
    throw new ProbeError(`${message}\nnothing written`, 'unknown', message);
  }
  if (os !== 'auto' && os !== found) throw new Error(`--os ${os} contradicts the machine, which answered ${found}`);
  return found;
}
