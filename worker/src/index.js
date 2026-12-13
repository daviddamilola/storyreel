#!/usr/bin/env node
// StoryReel worker CLI. See queue/loop.js.
import { main } from './queue/loop.js';

main(process.argv.slice(2)).then(
  (code) => { process.exitCode = code; },
  (err) => {
    process.stderr.write(`[${new Date().toISOString()}] Fatal: ${String((err && err.message) || err).split('\n')[0]}\n`);
    process.exitCode = 1;
  },
);
