#!/usr/bin/env node
/**
 * M1 CLI simulator. Drives a plan through the graph core without the host.
 *
 *   node src/sim/cli.ts <plan.md> [--isolated] [--fail id[,id]] [--fail-once id[,id]]
 *     [--kill-at N] [--resume] [--snapshot-every N] [--dir <runDir>]
 *
 * --kill-at exits after N appended events; re-run with --resume to survive the restart.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parsePlanFile } from '../core/plan.ts';
import { formatStatus, runSimulation, type SimOptions } from './run.ts';

function main(argv: string[]): number {
  const planPath = argv.find((arg) => !arg.startsWith('--') && !isValueOf(argv, arg));
  if (!planPath) {
    console.error('usage: cli.ts <plan.md> [--isolated] [--fail ids] [--fail-once ids] [--kill-at N] [--resume] [--snapshot-every N] [--dir runDir]');
    return 2;
  }

  const plan = parsePlanFile(readFileSync(planPath, 'utf8'));
  const outcomes: Record<string, SimOptions['outcomes'] extends Record<string, infer O> | undefined ? O : never> = {};
  for (const id of listValue(argv, '--fail')) outcomes[id] = 'fail';
  for (const id of listValue(argv, '--fail-once')) outcomes[id] = 'fail-once';

  const killAt = numberValue(argv, '--kill-at');
  const snapshotEvery = numberValue(argv, '--snapshot-every');
  const dir = stringValue(argv, '--dir') ?? '.guild/runs/sim';

  const result = runSimulation({
    plan,
    runDir: resolve(dir),
    isolated: argv.includes('--isolated'),
    resume: argv.includes('--resume'),
    outcomes,
    ...(killAt !== undefined ? { killAfter: killAt } : {}),
    ...(snapshotEvery !== undefined ? { snapshotEvery } : {}),
    readBrief: (path) => {
      try {
        return readFileSync(path, 'utf8');
      } catch {
        return undefined;
      }
    },
  });

  console.log(formatStatus(result.final));
  console.log(result.killed ? `killed after ${result.appended} events; rerun with --resume` : 'run finished');
  return result.killed ? 1 : 0;
}

function isValueOf(argv: string[], arg: string): boolean {
  const index = argv.indexOf(arg);
  return index > 0 && ['--fail', '--fail-once', '--kill-at', '--snapshot-every', '--dir'].includes(argv[index - 1] ?? '');
}

function stringValue(argv: string[], flag: string): string | undefined {
  const index = argv.indexOf(flag);
  return index >= 0 ? argv[index + 1] : undefined;
}

function numberValue(argv: string[], flag: string): number | undefined {
  const raw = stringValue(argv, flag);
  return raw === undefined ? undefined : Number(raw);
}

function listValue(argv: string[], flag: string): string[] {
  const raw = stringValue(argv, flag);
  return raw === undefined ? [] : raw.split(',').map((item) => item.trim()).filter(Boolean);
}

process.exitCode = main(process.argv.slice(2));
