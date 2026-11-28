import type { Command } from 'commander';
import chalk from 'chalk';
import {
  flattenAreaFiles,
  fullPath,
  lineStats,
  uncommittedState,
  type RenderOptions,
} from '../report/render/shared.js';
import type { ReportData } from '../types/index.js';
import { log, runAction } from '../utils/logger.js';
import { loadReport, openRepos, renderOptions, type ReportOptions } from './report.js';

/**
 * Just the list of files that changed — the question asked most often when
 * looking back at a day's work, without the rest of a full report.
 */
export function registerFilesCommand(program: Command): void {
  program
    .command('files')
    .description('List the files changed on a day, over a range, or in one commit')
    .option('-d, --date <date>', 'a single day, YYYY-MM-DD (defaults to today)')
    .option('--since <date>', 'start of a range, YYYY-MM-DD')
    .option('--until <date>', 'end of a range, YYYY-MM-DD')
    .option('--last <days>', 'the last N days, ending today')
    .option('--commit <ref>', 'one specific commit')
    .option('--stats', 'show the +N -M line counts next to each file')
    .option('--group <mode>', 'group by dir or none (default dir)')
    .option('--paths', 'print bare repo-relative paths, one per line')
    .option('--all', 'every sibling repository (folders next to this one with a worklog.config.json)')
    .action(runAction(filesAction));
}

async function filesAction(options: ReportOptions & { paths?: boolean }): Promise<void> {
  for (const { git, config, name } of await openRepos(options.all)) {
    const data = await loadReport(options, config, git);
    if (options.all && data.filesModified.length === 0 && data.uncommitted.length === 0) continue;
    // --paths is the committed upload list; uncommitted edits come from
    // `worklog review --paths`, so the two lists never blur.
    if (options.paths) {
      for (const file of data.filesModified) log.plain(options.all ? `${name}/${file.path}` : file.path);
      continue;
    }
    filesOne(data, renderOptions(options), options.all ? name : null);
  }
}

function filesOne(data: ReportData, opts: RenderOptions, name: string | null): void {
  log.heading(`Files changed — ${name ? `${name} — ` : ''}${data.spec.label}`);
  if (data.filesModified.length === 0 && data.uncommitted.length === 0) {
    log.plain(chalk.dim('  (none)'));
    return;
  }

  const committed = opts.group === 'dir' ? flattenAreaFiles(data.areas) : data.filesModified;
  if (committed.length === 0) log.plain(chalk.dim('  (none committed)'));
  for (const file of committed) {
    const stats = opts.stats ? chalk.dim(` (${lineStats(file)})`) : '';
    const where = file.commits?.length ? chalk.dim(` [${file.commits.join(', ')}]`) : '';
    log.plain(`  ${chalk.blueBright('•')} ${chalk.blueBright(fullPath(data, file.path))}${stats}${where}`);
  }
  if (data.uncommitted.length > 0) {
    log.plain('');
    log.plain(`  ${chalk.red.bold(`Not committed (${data.uncommitted.length})`)}`);
    for (const file of data.uncommitted) {
      const stats = opts.stats ? chalk.dim(` (${lineStats(file)})`) : '';
      const state = file.state === 'modified' ? '' : chalk.red.dim(` [${uncommittedState(file)}]`);
      log.plain(`  ${chalk.red('•')} ${chalk.red(fullPath(data, file.path))}${state}${stats}`);
    }
  }

  log.plain('');
  log.plain(
    chalk.dim(
      `  ${data.filesModified.length} committed file(s)${
        data.uncommitted.length > 0 ? `, ${data.uncommitted.length} not committed` : ''
      }${opts.stats ? '' : ' — line counts hidden, rerun with --stats'}`,
    ),
  );
  log.dim('  See the changed lines with: worklog report --code');
}
