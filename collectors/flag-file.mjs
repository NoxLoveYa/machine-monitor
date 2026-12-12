// A flag file: shows whether a path exists and the first lines of its content (for example a "busy" marker).
// Read-only: it only tests the path and reads at most 300 bytes.
//
// Options: path (required), label (default "Flag"), presentText (default "present"), absentText (default "absent").

export const id = 'flag-file';
export const title = 'Flag file';
export const os = ['windows', 'macos', 'linux'];

export function validate(options) {
  return typeof options.path === 'string' && options.path ? [] : ['path is required'];
}

export function script(osName, options, h) {
  const p = h.pathArg(osName, options.path);
  if (osName === 'windows') {
    return `
if (Test-Path -LiteralPath ${p} -PathType Leaf) {
'present'
Get-Content -LiteralPath ${p} -TotalCount 5 | ForEach-Object { if ($_.Length -gt 100) { $_.Substring(0, 100) } else { $_ } }
} elseif (Test-Path -LiteralPath ${p}) { 'present' } else { 'absent' }
`;
  }
  return `
if [ -f ${p} ]; then
echo present
head -c 300 ${p} | head -n 5
elif [ -e ${p} ]; then echo present
else echo absent
fi
`;
}

export function parse(stdout, options) {
  const lines = String(stdout).split('\n').map((l) => l.replace(/\r$/, '')).filter((l) => l.trim());
  const first = (lines[0] || '').trim();
  if (first !== 'present' && first !== 'absent') throw new Error('unexpected output');
  const present = first === 'present';
  const content = lines.slice(1).join(' · ');
  return {
    notes: [{
      id: `flag:${options.path}`,
      label: options.label || 'Flag',
      value: present ? options.presentText || 'present' : options.absentText || 'absent',
      detail: content || undefined,
      tone: present ? 'orange' : 'gray',
    }],
  };
}
