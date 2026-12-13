// The two cleaners every normalizer uses: text without control characters, and a finite number.

// Control characters other than tab are dropped: a log line from a machine can hold anything.
export const str = (v, max = 200) => (v === undefined || v === null || v === '' ? undefined : String(v).replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').slice(0, max) || undefined);
export const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
