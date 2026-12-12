// A minimal collector: shows the 1/5/15 minute load average on macOS and Linux as a note in the machine's card.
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
  return {
    notes: [{
      id: 'load-average',
      label: 'Load average',
      value: `${one.toFixed(2)}  ${five.toFixed(2)}  ${fifteen.toFixed(2)}`,
      tone: one > 8 ? 'orange' : undefined,
    }],
  };
}
