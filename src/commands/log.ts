import type { Command } from 'commander';
import chalk from 'chalk';
import { buildReport } from '../report/generator.js';
import { resolveSpec } from '../report/spec.js';
import type { ReportData } from '../types/index.js';
import { log, runAction } from '../utils/logger.js';
import { openRepos } from './report.js';

interface LogOptions {
  last?: string;
  all?: boolean;
}

/**
 * An index of recent working days — the way back into older reports.
 *
 * Each row names a date that can be handed straight to `worklog report -d`
 * or `worklog files -d`, so finding what was done three weeks ago does not
 * require guessing which days had activity.
 */
export function registerLogCommand(program: Command): void {
  program
    .command('log')
    .description('List recent days that have work, as a way back into their reports')
    .option('--last <days>', 'how many days back to scan (default 30)')
    .option('--all', 'every sibling repository (folders next to this one with a worklog.config.json)')
    .action(runAction(logAction));
}

async function logAction(options: LogOptions): Promise<void> {
  const spec = resolveSpec({ last: options.last ?? '30' });
  for (const { git, config, name } of await openRepos(options.all)) {
    const data = await buildReport(git, config, spec);
    if (options.all && data.days.length === 0) continue;
    log.heading(`Work log — ${options.all ? `${name} — ` : ''}${spec.label}`);
    if (data.days.length === 0) {
      log.plain(chalk.dim('  no activity in this range'));
      continue;
    }
    logOne(data);
  }
}

function logOne(data: ReportData): void {

  log.plain('');
  for (const day of [...data.days].reverse()) {
    const dev = day.devCommits.length;
    const imports = day.syncCommits.length;
    const parts: string[] = [];
    if (dev > 0) parts.push(chalk.green(`${dev} commit${dev === 1 ? '' : 's'}`));
    if (imports > 0) parts.push(chalk.yellow(`${imports} import${imports === 1 ? '' : 's'}`));

    const first = day.devCommits[0];
    const headline = first ? chalk.dim(` ${first.message}`) : '';
    log.plain(`  ${chalk.cyan(day.day)}  ${parts.join(', ').padEnd(30)}${headline}`);
  }

  log.plain('');
  log.dim('  worklog report -d <date>     full report for that day');
  log.dim('  worklog files  -d <date>     just the files that changed');
  log.dim('  worklog report -d <date> --code   the actual lines changed');
}
