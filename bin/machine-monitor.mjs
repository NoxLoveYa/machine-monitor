#!/usr/bin/env node
import { nodeProblem } from '../src/nodeversion.mjs';

const problem = nodeProblem(process.versions.node);
if (problem) {
  if (process.argv[2] === 'engine') process.stdout.write(`${JSON.stringify(problem)}\n`); // the app shows it
  process.stderr.write(`${problem.text}\n`);
  process.exitCode = 1;
} else {
  // loaded only now: an old Node may not even parse the rest
  const { main } = await import('../src/cli.mjs');
  const code = await main(process.argv.slice(2));
  if (code !== null) process.exitCode = code;
}
