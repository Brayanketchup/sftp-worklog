import chalk from 'chalk';
import type { ReportData } from '../../types/index.js';
import {
  burstSummary,
  excludedNote,
  flattenAreaFiles,
  fullPath,
  lineStats,
  statsHint,
  uncommittedState,
  type RenderOptions,
} from './shared.js';

/** Render a report for the terminal. Files are always bullets. */
export function renderTerminal(data: ReportData, opts: RenderOptions): string {
  const lines: string[] = [];
  const push = (s = '') => lines.push(s);

  push(chalk.bold.underline(`Work Report — ${data.spec.label}`));
  const summary = burstSummary(data);
  if (summary) push(chalk.dim(`  ${summary}`));

  push('');
  push(chalk.bold('Development Commits'));
  if (data.devCommits.length === 0) push(chalk.dim('  (none)'));
  for (const commit of data.devCommits) {
    const when = data.spec.kind === 'day' ? commit.time : `${commit.day} ${commit.time}`;
    push(`  ${chalk.green('•')} ${commit.message} ${chalk.dim(`(${commit.shortHash}, ${when})`)}`);
  }

  // Committed files in blue, then whatever the working tree still holds in
  // red: two lists, one colour each, so the eye separates them before reading.
  push('');
  push(chalk.bold('Files Modified'));
  const committed = opts.group === 'dir' ? flattenAreaFiles(data.areas) : data.filesModified;
  if (committed.length === 0) push(chalk.dim('  (none committed)'));
  for (const file of committed) {
    push(`  ${chalk.blueBright('•')} ${chalk.blueBright(fullPath(data, file.path))}${opts.stats ? chalk.dim(` (${lineStats(file)})`) : ''}`);
  }
  if (data.uncommitted.length > 0) {
    push('');
    push(`  ${chalk.red.bold(`Not committed (${data.uncommitted.length})`)}`);
    for (const file of data.uncommitted) {
      const state = file.state === 'modified' ? '' : chalk.red.dim(` [${uncommittedState(file)}]`);
      push(`  ${chalk.red('•')} ${chalk.red(fullPath(data, file.path))}${state}${opts.stats ? chalk.dim(` (${lineStats(file)})`) : ''}`);
    }
  }
  const hint = statsHint(opts);
  if (hint && (committed.length > 0 || data.uncommitted.length > 0)) push(chalk.dim(`  ${hint}`));

  if (opts.code && data.diffs.length > 0) {
    push('');
    push(chalk.bold('Changed Lines'));
    for (const diff of data.diffs) {
      push('');
      push(`  ${chalk.cyan(fullPath(data, diff.path))} ${chalk.dim(`(${diff.commit})`)}`);
      if (diff.binary) {
        push(chalk.dim('    (binary file)'));
        continue;
      }
      for (const line of diff.lines) push(`    ${colorize(line)}`);
      if (diff.truncated > 0) {
        push(chalk.dim(`    … ${diff.truncated} more lines — raise --max-file-lines to see them`));
      }
    }
    if (data.diffBudget && data.diffBudget.filesOmitted > 0) {
      push('');
      push(
        chalk.dim(
          `  ${data.diffBudget.filesOmitted} more file(s) not shown — raise --max-lines to include them`,
        ),
      );
    }
  }

  push('');
  push(chalk.bold('Production Imports'));
  if (data.productionImports.length === 0) push(chalk.dim('  (none)'));
  for (const name of data.productionImports) push(`  ${chalk.yellow('•')} ${name}`);

  push('');
  push(chalk.bold('Summary'));
  push(`  Development commits: ${data.devCommits.length}`);
  push(`  Production imports:  ${data.productionImports.length}`);
  push(`  Files touched:       ${data.filesModified.length + data.productionImports.length}`);
  if (data.uncommitted.length > 0) {
    push(`  Not committed:       ${chalk.red(String(data.uncommitted.length))}`);
  }
  push(
    `  Lines:               ${chalk.green(`+${data.totals.insertions}`)} ${chalk.red(
      `-${data.totals.deletions}`,
    )}`,
  );
  push(chalk.dim(`  ${excludedNote(data)}`));

  return lines.join('\n');
}

function colorize(line: string): string {
  if (line.startsWith('@@')) return chalk.cyan(line);
  if (line.startsWith('+')) return chalk.green(line);
  if (line.startsWith('-')) return chalk.red(line);
  return chalk.dim(line);
}
