// The cleaners every normalizer uses: text without control characters, one-line text, and a finite number.

// Control characters other than tab are dropped: a log line from a machine can hold anything.
export const str = (v, max = 200) => (v === undefined || v === null || v === '' ? undefined : String(v).replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').slice(0, max) || undefined);
// Text for a value the address and the saved view carry (the Jobs pane's wave): every control character goes, tab and newline included
// (the address refuses them), and a cut that left half of a surrogate pair drops that half (encodeURIComponent throws on it).
export const line = (v, max = 200) => (v === undefined || v === null || v === '' ? undefined : String(v).replace(/[\u0000-\u001f\u007f]/g, '').slice(0, max).replace(/[\uD800-\uDBFF]$/, '') || undefined);
export const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
