#!/usr/bin/env node
/**
 * Executable entry for the user-facing Guildhall CLI (issue #19).
 * The logic lives in run.ts; this file only wires process IO.
 */
import { runCli } from './run.ts';

process.exitCode = runCli(process.argv.slice(2), {
  cwd: process.cwd(),
  stdout: (line) => console.log(line),
  stderr: (line) => console.error(line),
});
