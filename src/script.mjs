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

// PowerShell -EncodedCommand argument for a local run. Scripts whose plain encoding is longer than `maxPlain` travel
// gzip-compressed inside a small stub. CreateProcess allows 32 KB of command line, which is far more than any real script
// needs once compressed. (Over ssh to Windows the script does not travel in the command line at all, see remotePlan.)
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

// How long after the poll's timeout the remote watchdog fires: the local ssh is killed at `timeoutMs`, the watchdog is the backstop.
const watchdogSeconds = (timeoutMs) => Math.ceil(timeoutMs / 1000) + 2;

// Windows OpenSSH runs the remote command through `cmd.exe /c`, which refuses more than 8191 characters. So the command is
// a short stub (its length depends only on the read bound's digits) and the script itself (gzip, base64, one line) is sent on
// ssh's stdin: there is no length limit.
// The stub reads one line, so it does not depend on the end-of-file reaching the remote process.
// The script's own watchdog only starts after that read, so the stub carries one of its own for the read: a second runspace that
// ends the process tree after `readSeconds` unless the read has completed (it then sees the AppDomain flag 'm', set right after
// ReadLine; an AppDomain value, unlike an environment variable, is not inherited by the processes the script starts). Without
// it a stdin line that never arrives (a stalled sshd) leaves the PowerShell and its sshd session running for ever.
const windowsStub = (readSeconds) =>
  [
    `$d=[PowerShell]::Create();$null=$d.AddScript('Start-Sleep ${readSeconds};if(![AppDomain]::CurrentDomain.GetData(''m'')){taskkill /pid '+$PID+' /t /f}').BeginInvoke()`,
    '$s=[Console]::In.ReadLine()',
    `[AppDomain]::CurrentDomain.SetData('m',1)`,
    '$m=New-Object IO.MemoryStream(,[Convert]::FromBase64String($s))',
    '$r=New-Object IO.StreamReader((New-Object IO.Compression.GZipStream($m,[IO.Compression.CompressionMode]::Decompress)),[Text.Encoding]::UTF8)',
    'iex $r.ReadToEnd()',
  ].join(';');

// The ssh command that runs the stub. Its read bound (`readSeconds`) is the poll's watchdog plus a margin, for a poll and a session alike.
export const stubCommand = (readSeconds) =>
  `powershell -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand ${Buffer.from(windowsStub(readSeconds), 'utf16le').toString('base64')}`;
const STUB_READ_MARGIN_SECONDS = 10;
const stubReadSeconds = (timeoutMs) => watchdogSeconds(timeoutMs) + STUB_READ_MARGIN_SECONDS;

// The script as the remote shell runs it, with a watchdog that ends the remote command when the poll's timeout has passed
// (ssh -T has no SIGHUP: killing the local ssh would leave the remote command running).
// POSIX: a background subshell kills the whole process group (sshd starts the command in its own session). Its output is
// redirected so a leftover `sleep` never holds the ssh pipe open. Windows: a second runspace of the same PowerShell ends its process tree.
export function remoteScript(os, script, timeoutMs) {
  const n = watchdogSeconds(timeoutMs);
  if (os === 'windows') {
    return `$w=[PowerShell]::Create();$null=$w.AddScript('Start-Sleep ${n};taskkill /pid '+$PID+' /t /f').BeginInvoke()\n${script}`;
  }
  // The subshell waits on its own `sleep` and takes it down with it on TERM: `kill $w` alone would leave that sleep behind every poll.
  // (The same pattern as the frame watchdog of streamScript. A script that ends within a millisecond or two of the subshell's start can
  // still send its TERM before the trap exists and leave the sleep: measured about 1 run in 250 of such a script; a real one takes far longer.)
  return `( sleep ${n} & s=$!; trap 'kill $s 2>/dev/null; exit 0' TERM; wait $s; kill -KILL 0 ) >/dev/null 2>&1 & w=$!\n${script.endsWith('\n') ? script : `${script}\n`}kill $w\n`;
}

// What ssh runs and sends: { command, stdin }. `command` holds only base64 characters and fixed words; `stdin` is a line to
// write to ssh's standard input (Windows) or undefined.
export function remotePlan(os, script, timeoutMs = 8000) {
  const full = remoteScript(os, script, timeoutMs);
  if (os === 'windows') {
    return {
      command: stubCommand(stubReadSeconds(timeoutMs)),
      stdin: `${gzipSync(Buffer.from(full, 'utf8')).toString('base64')}\n`,
    };
  }
  return { command: `sh -c "$(printf %s ${Buffer.from(full, 'utf8').toString('base64')} | base64 -d)"`, stdin: undefined };
}

export const remoteCommand = (os, script, timeoutMs) => remotePlan(os, script, timeoutMs).command;

// --- a persistent session: one ssh login that prints a frame every `intervalMs`, for as long as it lives.
// A frame is the sections that are due in it (begin/end markers as in combine()), then the frame marker line.
// sections: [{ id, script, every: [k, ...] }]: a section runs in frame n when n % k is 0 for any k (a collector that asks to run
// less often than the frame has a larger k). The loop ends by itself when the connection goes: POSIX through the SIGPIPE of its
// next write; Windows through a second runspace that waits for the end of standard input (the stub reads one line of it, then the
// stream stays open). A section that hangs does not wait for either: POSIX starts a watchdog at the top of every frame that ends the
// process group (and the session with it) `watchdogSeconds(timeoutMs)` later, unless the frame is done first; Windows has the
// runspace, which ends the process tree the moment the connection closes, whatever the main thread is doing.
// Two more ends for Windows, for a stdin handle that something else holds open (so no end of file ever reaches the runspace): the frame
// marker is written so that a write that fails (the reader of standard output is gone) ends the process tree; and the session
// ends by itself after `maxSeconds` (the monitor reconnects).
export const frameMarker = (nonce) => `@@mm:${nonce}:frame@@`;
export const STREAM_MAX_SECONDS = 3600;

export function streamScript(os, sections, intervalMs, nonce, timeoutMs = 8000, maxSeconds = STREAM_MAX_SECONDS) {
  const seconds = Math.max(1, Math.round(intervalMs / 1000));
  const due = (s, test) => s.every.map((k) => test(k)).join(os === 'windows' ? ' -or ' : ' || ');
  const parts = [];
  if (os === 'windows') {
    parts.push(
      `$ErrorActionPreference='SilentlyContinue';$ProgressPreference='SilentlyContinue'`,
      `try{[Console]::OutputEncoding=New-Object Text.UTF8Encoding $false}catch{}`,
      `$w=[PowerShell]::Create();$null=$w.AddScript('[void][Console]::In.Read();taskkill /pid '+$PID+' /t /f').BeginInvoke()`,
      `$mw=$false;try{Add-Type -ErrorAction Stop -Name W -Namespace M -MemberDefinition '[DllImport("kernel32.dll")]public static extern IntPtr GetStdHandle(int n);[DllImport("kernel32.dll")]public static extern bool WriteFile(IntPtr h,byte[] b,int n,out int w,IntPtr o);';$mw=$true}catch{}`,
      `$i=0;$t=[Diagnostics.Stopwatch]::StartNew()`,
      `while($t.Elapsed.TotalSeconds -lt ${maxSeconds}){`,
    );
    for (const s of sections) {
      parts.push(`if(${due(s, (k) => `($i % ${k}) -eq 0`)}){`, `'${marker(nonce, 'begin', s.id)}'`, `try{ & {`, minify(s.script), `} }catch{}`, `'${marker(nonce, 'end', s.id)}'`, `}`);
    }
    // The frame marker goes out through WriteFile: .NET's console stream swallows a broken pipe (a write to a reader that is gone
    // returns as if it had worked), WriteFile reports it. Without the type (Add-Type needs the compiler) the .NET write is the fallback.
    // [Environment]::Exit: the runspace that waits for the end of standard input is still blocked in its read.
    const mark = frameMarker(nonce);
    parts.push(
      `[Console]::Out.Flush()`,
      `try{if($mw){$b=[Text.Encoding]::UTF8.GetBytes('${mark}'+[char]10);$n=0;if(![M.W]::WriteFile([M.W]::GetStdHandle(-11),$b,$b.Length,[ref]$n,[IntPtr]::Zero)){taskkill /pid $PID /t /f}}else{[Console]::Out.WriteLine('${mark}');[Console]::Out.Flush()}}catch{taskkill /pid $PID /t /f}`,
      `$i++`,
      `Start-Sleep -Seconds ${seconds}`,
      `}`,
      `[Environment]::Exit(0)`,
    );
  } else {
    parts.push(`i=0`, `while :; do`, `( sleep ${watchdogSeconds(timeoutMs)} & s=$!; trap 'kill $s 2>/dev/null; exit 0' TERM; wait $s; kill -KILL 0 ) >/dev/null 2>&1 & w=$!`);
    for (const s of sections) {
      parts.push(`if ${due(s, (k) => `[ $((i % ${k})) -eq 0 ]`)}; then`, `printf '%s\\n' '${marker(nonce, 'begin', s.id)}'`, `(`, minify(s.script), `) 2>/dev/null`, `printf '%s\\n' '${marker(nonce, 'end', s.id)}'`, `fi`);
    }
    parts.push(`kill $w 2>/dev/null`, `printf '%s\\n' '${frameMarker(nonce)}' || exit 0`, `i=$((i+1))`, `sleep ${seconds}`, `done`);
  }
  return parts.join('\n') + '\n';
}

// What ssh runs and sends for a persistent session: { command, stdin, keepStdin }. The same stub and encoding as remotePlan, without
// the watchdog of one poll (the stub's read bound is the same as a poll's); on Windows the script line is written and standard input stays open (see streamScript).
export function streamPlan(os, script, timeoutMs = 8000) {
  if (os === 'windows') {
    return {
      command: stubCommand(stubReadSeconds(timeoutMs)),
      stdin: `${gzipSync(Buffer.from(script, 'utf8')).toString('base64')}\n`,
      keepStdin: true,
    };
  }
  return { command: `sh -c "$(printf %s ${Buffer.from(script, 'utf8').toString('base64')} | base64 -d)"`, stdin: undefined, keepStdin: false };
}

// Splits what a session has printed so far into the frames that are complete: { frames: [text], rest }. A marker counts only as a whole
// line (as in splitSections): the same text in the middle of a line of a section's output is no frame end.
export function splitFrames(buffer, nonce) {
  const mark = frameMarker(nonce);
  const frames = [];
  let rest = String(buffer);
  for (;;) {
    let i = -1;
    for (let from = 0; ; ) {
      const at = rest.indexOf(mark, from);
      if (at < 0) break;
      const end = at + mark.length;
      if ((at === 0 || rest[at - 1] === '\n') && (rest[end] === '\n' || (rest[end] === '\r' && rest[end + 1] === '\n'))) {
        i = at;
        break;
      }
      from = at + 1;
    }
    if (i < 0) break;
    frames.push(rest.slice(0, i));
    rest = rest.slice(rest.indexOf('\n', i) + 1);
  }
  return { frames, rest };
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
