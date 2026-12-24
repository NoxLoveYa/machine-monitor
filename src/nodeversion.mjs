// What to say on a Node.js that is too old. This file and bin/ must load on such a Node: no newer syntax, no imports.

export const NODE_NEEDED = 22;

// A `problem` line of the app protocol, or null when this version is new enough.
export function nodeProblem(version) {
  if (parseInt(version, 10) >= NODE_NEEDED) return null;
  return {
    type: 'problem',
    title: 'Node.js is too old',
    text: `Machine monitor needs Node.js ${NODE_NEEDED} or newer, and found ${version}. Get it from https://nodejs.org, then start Machine monitor again.`,
    path: '',
  };
}
