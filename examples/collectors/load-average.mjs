// A small collector: shows the 1/5/15 minute load average on macOS and Linux as a note in the machine's card, and, when the
// machine is busy, a job row that uses the generic job schema (progress bar, stats, a section) so you can see how a row is filled.
//
// Use it by putting this folder in the config:  "collectorPaths": ["/path/to/examples/collectors"]
// and adding { "id": "load-average" } to a machine's "collectors".

export const id = 'load-average';
export const title = 'Load average';
export const os = ['macos', 'linux'];

// A fixed command for the machine's shell (sh here). Values from `options` must go through the helpers, never into the text raw.
export function script() {
  return 'uptime';
}

// stdout is exactly what the script printed. Return any of { health, jobs, queue, notes }; throw when the output is unusable.
export function parse(stdout) {
  const m = /load averages?:\s*([\d.,]+)[ ,]+([\d.,]+)[ ,]+([\d.,]+)/i.exec(stdout);
  if (!m) throw new Error('no load average in the output');
  const [one, five, fifteen] = m.slice(1).map((v) => Number(v.replace(',', '.')));
  const result = {
    notes: [{
      id: 'load-average',
      label: 'Load average',
      value: `${one.toFixed(2)}  ${five.toFixed(2)}  ${fifteen.toFixed(2)}`,
      tone: one > 8 ? 'orange' : undefined,
    }],
  };
  // A job row for a busy machine. Every field except `label` is optional; the page draws what is there and nothing else.
  if (one >= 4) {
    result.jobs = [{
      id: 'load-average',                       // stable while the job lasts, so the row keeps its place and stays expanded
      kind: 'load',
      label: 'Busy machine',
      state: one > 12 ? 'degraded' : 'running', // running | queued | done | failed | degraded
      summary: `load ${one.toFixed(1)} over 1 minute`,
      progress: { done: Math.min(one, 16), total: 16, unit: 'load', label: 'load against a 16-core ceiling', estimate: true },
      stats: [                                  // label + value; kind: text | number | bytes | duration | percent | time | code
        { label: '1 minute', value: one, kind: 'number' },
        { label: '5 minutes', value: five, kind: 'number' },
        { label: '15 minutes', value: fifteen, kind: 'number' },
        { label: 'Command', value: 'uptime', kind: 'code' },
      ],
      sections: [{ title: 'Trend', items: [{ label: one > fifteen ? 'rising' : 'falling', value: `${(one - fifteen).toFixed(2)} against 15 minutes ago` }] }],
      log: [stdout.trim()],                     // the last lines of whatever you read
      history: [{ at: Date.now(), text: `load was ${one.toFixed(2)}` }], // timestamped events (epoch ms)
    }];
  }
  return result;
}
