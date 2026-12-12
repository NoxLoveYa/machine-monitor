// The OS probe of `add`: asks an ssh machine which OS it runs, with two fixed read-only scripts, through the same run() and sshArgs()
// a poll uses (same ssh hardening, timeout, remote watchdog and kill). It never writes known_hosts and never runs the hint it prints.
//
//   probeOs({ ssh, os, sshPath? }, { runner }) -> 'windows' | 'macos' | 'linux'   or throws
//
// Errors: ProbeError (exit code 3, nothing written) with a `kind`: 'hostkey', 'failed' (ssh could not connect or log in), 'wsl' (the
// login shell is WSL: it answers Linux for a Windows host) or 'unknown' (it connected but the OS is none of the three). A plain Error (exit code 1) when --os contradicts what the machine answered.

import { run, sshReason } from './runner.mjs';
import { detectOs } from './hostos.mjs';

export const PROBE_TIMEOUT_MS = 8000;
const HOST_KEY = /host key verification failed|remote host identification has changed|no \S+ host key is known/i;

// `@@mm-os:<uname -s>:<uname -r>@@` (POSIX) or `@@mm-os:windows@@` (the PowerShell stub).
const MARKER = /^@@mm-os:([A-Za-z0-9_-]+)(?::([^@\r\n]*))?@@$/;
export const UNIX_SCRIPT = `printf '@@mm-os:%s:%s@@\\n' "$(uname -s)" "$(uname -r)"`;
export const WINDOWS_SCRIPT = "'@@mm-os:windows@@'";

export class ProbeError extends Error {
  exitCode = 3;
  constructor(message, kind, detail = message) {
    super(message);
    this.kind = kind;
    this.detail = detail; // the message without "nothing written": add --os shows it as a warning
  }
}

// Display text only. A POSIX shell gets single quotes around anything outside [\w.@~/:-]. cmd.exe and PowerShell do not read
// '...' as one word (the user name of a Windows account can hold a space), so on a Windows host it is "..." around anything
// outside [\w.@~/:\\-]; a trailing backslash is doubled so it cannot escape the closing quote (USER forbids " $ and `).
const posixQuoted = (v) => (/^[\w.@~/:-]+$/.test(v) ? v : `'${v.replace(/'/g, `'\\''`)}'`);
const windowsQuoted = (v) => (/^[\w.@~/:\\-]+$/.test(v) ? v : `"${v.replace(/"/g, '\\"').replace(/\\+$/, (s) => s + s)}"`);

// `windows`: the computer that runs the monitor, which is where the user pastes the hint. `sshPath`: the ssh program of the config.
export function hostKeyHint(ssh, { windows = detectOs() === 'windows', sshPath } = {}) {
  const parts = [sshPath || 'ssh'];
  if (ssh.port) parts.push('-p', String(ssh.port));
  if (ssh.identityFile) parts.push('-i', ssh.identityFile);
  if (ssh.user) parts.push('-l', ssh.user); // like sshArgs(): a user with a space or a backslash stays one word
  parts.push(ssh.host, 'exit');
  return parts.map(windows ? windowsQuoted : posixQuoted).join(' ');
}

function failure(machine, result) {
  const host = machine.ssh.host;
  if (!result.ok) return new ProbeError(`cannot probe ${host}: ${result.error}\nnothing written (add --os to write the entry anyway)`, 'failed', `cannot probe ${host}: ${result.error}`);
  if (result.code === 255 && HOST_KEY.test(result.stderr)) {
    const detail = `${host} is not in your known_hosts (or its key changed). machine-monitor never adds host keys.\nRun this once, check the fingerprint, answer "yes", then run add again:\n  ${hostKeyHint(machine.ssh, { sshPath: machine.sshPath })}`;
    return new ProbeError(`${detail}\nnothing written (add --os to write the entry anyway)`, 'hostkey', detail);
  }
  const reason = sshReason(machine, result.code, result.stderr);
  return new ProbeError(`cannot probe ${host}: ${reason}\nnothing written (add --os to write the entry anyway)`, 'failed', `cannot probe ${host}: ${reason}`);
}

export async function probeOs({ ssh, os = 'auto', sshPath } = {}, { runner = run } = {}) {
  const base = { transport: 'ssh', ssh, timeoutMs: PROBE_TIMEOUT_MS, ...(sshPath ? { sshPath } : {}) };
  // The answer is a marker line anywhere in the output: a ~/.bashrc banner or a PowerShell CLIXML preamble may come before it.
  const marker = (r) => {
    for (const line of String(r.stdout).split(/\r?\n/)) {
      const m = MARKER.exec(line.trim());
      if (m) return { name: m[1], kernel: m[2] ?? '' };
    }
    return undefined;
  };
  let found;
  const unix = { ...base, os: 'linux' };
  const first = await runner(unix, UNIX_SCRIPT);
  if (!first.ok || first.code === 255) throw failure(unix, first);
  const answer = first.code === 0 ? marker(first) : undefined;
  if (answer) found = { Darwin: 'macos', Linux: 'linux' }[answer.name];
  if (found === 'linux' && /microsoft|wsl/i.test(answer.kernel)) {
    const message = `WSL shell detected: pass --os windows or --os linux (the ssh login of ${ssh.host} runs in WSL, which answers Linux for a Windows host)`;
    throw new ProbeError(`${message}\nnothing written`, 'wsl', message);
  }
  if (!found) {
    // No POSIX answer: a Windows machine runs the script through the PowerShell stub (docs/design-config-v2.md 4.2).
    const windows = { ...base, os: 'windows' };
    const second = await runner(windows, WINDOWS_SCRIPT);
    if (!second.ok || second.code === 255) throw failure(windows, second);
    if (second.code === 0 && marker(second)?.name === 'windows') found = 'windows';
  }
  if (!found) {
    const message = `could not tell the OS of ${ssh.host}: pass --os windows, macos or linux`;
    throw new ProbeError(`${message}\nnothing written`, 'unknown', message);
  }
  if (os !== 'auto' && os !== found) throw new Error(`--os ${os} contradicts the machine, which answered ${found}`);
  return found;
}
