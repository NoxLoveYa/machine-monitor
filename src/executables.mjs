// Which program file to start for the helper programs (powershell, ssh, taskkill, rundll32).
// On Windows they come from System32 by full path, so a same-named file in the current folder or earlier on PATH is never started instead.

import { existsSync } from 'node:fs';
import path from 'node:path';

const SYSTEM32 = {
  powershell: ['WindowsPowerShell', 'v1.0', 'powershell.exe'],
  taskkill: ['taskkill.exe'],
  rundll32: ['rundll32.exe'],
  ssh: ['OpenSSH', 'ssh.exe'],
};

// `sshPath` (from the config) wins for ssh. Without it Windows uses its built-in OpenSSH when that file exists, else `ssh` from PATH.
export function systemExecutable(name, { platform = process.platform, env = process.env, exists = existsSync, sshPath } = {}) {
  if (name === 'ssh' && sshPath) return sshPath;
  if (platform !== 'win32' || !SYSTEM32[name]) return name;
  const root = env.SystemRoot || env.windir || 'C:\\Windows';
  const full = path.win32.join(root, 'System32', ...SYSTEM32[name]);
  return name === 'ssh' && !exists(full) ? 'ssh' : full;
}
