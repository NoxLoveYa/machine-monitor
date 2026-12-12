// Builds the one combined script for a machine and splits its output back into sections.

import { gzipSync } from 'node:zlib';
import { randomBytes } from 'node:crypto';
import { systemExecutable } from './executables.mjs';

export function newNonce() {
  return randomBytes(6).toString('hex');
}

const marker = (nonce, kind, id) => `@@mm:${nonce}:${kind}:${id}@@`;

// Drops blank lines, indentation and whole-line comments: keeps the command line short.
// It is line-based and knows nothing of quoting: inside a multi-line string or here-doc the indentation is trimmed and a line
// that starts with "#" is dropped too (see docs/collectors.md).
export function minify(script) {
  return String(script)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'))
    .join('\n');
}

// sections: [{ id, script }]. Returns the script text for the machine's shell (PowerShell for windows, sh otherwise).
export function combine(os, sections, nonce) {
  const parts = [];
  if (os === 'windows') {
    parts.push(
      `$ErrorActionPreference='SilentlyContinue';$ProgressPreference='SilentlyContinue'`,
      `try{[Console]::OutputEncoding=New-Object Text.UTF8Encoding $false}catch{}`,
    );
    for (const s of sections) {
      parts.push(`'${marker(nonce, 'begin', s.id)}'`, `try{ & {`, minify(s.script), `} }catch{}`, `'${marker(nonce, 'end', s.id)}'`);
    }
  } else {
    for (const s of sections) {
      parts.push(`printf '%s\\n' '${marker(nonce, 'begin', s.id)}'`, `(`, minify(s.script), `) 2>/dev/null`, `printf '%s\\n' '${marker(nonce, 'end', s.id)}'`);
    }
  }
  return parts.join('\n') + '\n';
}

// PowerShell -EncodedCommand argument. Scripts whose plain encoding is longer than `maxPlain` travel gzip-compressed inside a small stub.
// Local: CreateProcess allows 32 KB. Over ssh to Windows the remote cmd.exe allows 8191 characters (see remoteCommand).
export function encodePowerShell(script, maxPlain = 12000) {
  const utf16 = (s) => Buffer.from(s, 'utf16le').toString('base64');
  const direct = utf16(script);
  if (direct.length <= maxPlain) return direct;
  const b64 = gzipSync(Buffer.from(script, 'utf8')).toString('base64');
  const stub =
    `$b=[Convert]::FromBase64String('${b64}');` +
    `$m=New-Object IO.MemoryStream(,$b);` +
    `$g=New-Object IO.Compression.GZipStream($m,[IO.Compression.CompressionMode]::Decompress);` +
    `$r=New-Object IO.StreamReader($g,[Text.Encoding]::UTF8);` +
    `Invoke-Expression $r.ReadToEnd()`;
  return utf16(stub);
}

// The local process to start, as { file, args } (no shell involved).
export function localCommand(os, script, resolve = systemExecutable) {
  if (os === 'windows') {
    return { file: resolve('powershell'), args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encodePowerShell(script)] };
  }
  return { file: '/bin/sh', args: ['-c', script] };
}

// Windows OpenSSH runs the remote command through `cmd.exe /c`, which refuses more than 8191 characters.
export const WINDOWS_PLAIN_MAX = 7000;
export const WINDOWS_COMMAND_MAX = 8000;

// The one command string ssh sends to the remote account. It holds only base64 characters and fixed words.
export function remoteCommand(os, script) {
  if (os === 'windows') {
    const command = `powershell -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand ${encodePowerShell(script, WINDOWS_PLAIN_MAX)}`;
    if (command.length > WINDOWS_COMMAND_MAX) {
      throw new Error(`the combined script is too long for a Windows ssh command (${command.length} characters after compression, limit ${WINDOWS_COMMAND_MAX}): disable a collector on this machine`);
    }
    return command;
  }
  const b64 = Buffer.from(script, 'utf8').toString('base64');
  return `sh -c "$(printf %s ${b64} | base64 -d)"`;
}

// Splits combined output into { id: { text, complete } }.
export function splitSections(stdout, nonce) {
  const out = {};
  const re = new RegExp(`^@@mm:${nonce}:(begin|end):([^@\\s]+)@@\\s*$`);
  let current = null;
  let lines = [];
  for (const line of String(stdout).split('\n')) {
    const m = re.exec(line.replace(/\r$/, ''));
    if (!m) {
      if (current) lines.push(line.replace(/\r$/, ''));
      continue;
    }
    if (m[1] === 'begin') {
      current = m[2];
      lines = [];
      out[current] = { text: '', complete: false };
    } else if (current === m[2]) {
      out[current] = { text: lines.join('\n'), complete: true };
      current = null;
    }
  }
  if (current) out[current] = { text: lines.join('\n'), complete: false };
  return out;
}
