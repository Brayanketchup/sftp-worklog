import type { Command } from 'commander';
import chalk from 'chalk';
import type { WorklogConfig } from '../config/config.js';
import type { GitService } from '../git/repo.js';
import { buildReport } from '../report/generator.js';
import { resolveSpec } from '../report/spec.js';
import { todayISO } from '../utils/dates.js';
import { log, runAction } from '../utils/logger.js';
import { openRepos } from './report.js';

export function registerTodayCommand(program: Command): void {
  program
    .command('today')
    .description('Quick overview: branch, working tree, stashes, pending merges and sync status')
    .option('--all', 'every sibling repository (folders next to this one with a worklog.config.json), one line each')
    .action(runAction(todayAction));
}

interface Snapshot {
  branch: string;
  modified: string[];
  staged: string[];
  untracked: string[];
  conflicted: string[];
  stashes: number;
  pending: number | null;
  upstream: string | null;
  behind: number;
  lastSync: string | null;
  devCommits: number;
  imports: number;
  mergeInProgress: boolean;
  strandedStashes: number;
}

async function snapshot(git: GitService, config: WorklogConfig): Promise<Snapshot> {
  const status = await git.status();
  const s: Snapshot = {
    branch: await git.currentBranch(),
    modified: status.modified,
    staged: status.staged,
    untracked: status.not_added,
    conflicted: status.conflicted,
    stashes: await git.stashCount(),
    pending: null,
    upstream: null,
    behind: 0,
    lastSync: null,
    devCommits: 0,
    imports: 0,
    mergeInProgress: (await git.mergeState()).inProgress,
    strandedStashes: (await git.stashListDetailed()).filter((x) => x.subject.includes('worklog: auto-stash')).length,
  };
  if ((await git.branchExists(config.mainBranch)) && (await git.branchExists(config.workBranch))) {
    s.pending = await git.commitsAhead(config.workBranch, config.mainBranch);
    if (await git.hasRemote(config.remote)) {
      s.upstream = await git.remoteHead(config.remote);
      s.behind = s.upstream ? await git.commitsAhead(config.mainBranch, s.upstream) : 0;
    }
    const last = await git.lastCommitMatching(config.mainBranch, config.syncCommitPrefix);
    s.lastSync = last ? `${last.message} (${last.relDate})` : null;
    const report = await buildReport(git, config, resolveSpec({ date: todayISO() }));
    s.devCommits = report.devCommits.length;
    s.imports = report.productionImports.length;
  }
  return s;
}

async function todayAction(options: { all?: boolean }): Promise<void> {
  const repos = await openRepos(options.all);
  if (!options.all) {
    const { git, config } = repos[0]!;
    printFull(await snapshot(git, config), config);
    return;
  }

  // One line per repository; the full block is for a single repository.
  log.heading(`Today — ${todayISO()} — ${repos.length} repositories`);
  log.plain('');
  const attention: string[] = [];
  for (const { git, config, name } of repos) {
    const s = await snapshot(git, config);
    const dirty = s.modified.length + s.staged.length + s.untracked.length;
    const tree = s.conflicted.length
      ? chalk.red(`${s.conflicted.length} conflict`)
      : dirty
        ? chalk.yellow(`${dirty} changed`)
        : chalk.green('clean');
    const merge =
      s.pending === null ? chalk.dim('no live/work') : s.pending > 0 ? chalk.yellow(`live +${s.pending}`) : chalk.dim('merged');
    const remote = !s.upstream
      ? chalk.dim('local-only')
      : s.behind > 0
        ? chalk.yellow(`origin +${s.behind} → pull`)
        : chalk.dim('origin ok');
    const today = s.devCommits || s.imports ? chalk.cyan(`${s.devCommits} commit(s), ${s.imports} import(s)`) : chalk.dim('—');
    log.plain(`  ${name.padEnd(26)} ${s.branch.padEnd(6)} ${tree.padEnd(22)} ${merge.padEnd(22)} ${remote.padEnd(28)} ${today}`);
    if (s.mergeInProgress) attention.push(`${name}: a merge is unfinished`);
    if (s.strandedStashes) attention.push(`${name}: worklog left a stash behind`);
    if (s.branch !== config.workBranch) attention.push(`${name}: on ${s.branch}, not ${config.workBranch}`);
  }
  if (attention.length) {
    log.plain('');
    for (const a of attention) log.warn(a);
    log.dim('  Run "worklog doctor" inside that repository.');
  }
  log.plain('');
  log.dim('  Columns: working tree · live commits waiting for work · remote vs live · your work today. Full view: worklog today inside a repository.');
}

function printFull(s: Snapshot, config: WorklogConfig): void {
  log.heading(`Today — ${todayISO()}`);
  log.plain(`  Branch:        ${chalk.cyan(s.branch)}`);
  const dirty = s.modified.length + s.staged.length + s.untracked.length;
  log.plain(`  Working tree:  ${dirty === 0 ? chalk.green('clean') : describeTree(s.modified.length, s.staged.length, s.untracked.length)}`);
  if (s.modified.length > 0) log.plain(`  Modified:      ${s.modified.join(', ')}`);
  if (s.staged.length > 0) log.plain(`  Staged:        ${s.staged.join(', ')}`);
  if (s.conflicted.length > 0) log.plain(`  Conflicted:    ${chalk.red(s.conflicted.join(', '))}`);
  log.plain(`  Stashes:       ${s.stashes}`);

  if (s.pending === null) {
    log.warn(`Branches "${config.mainBranch}"/"${config.workBranch}" not found — sync status unavailable.`);
    return;
  }
  log.plain(
    `  Pending merge: ${
      s.pending === 0
        ? chalk.green(`${config.workBranch} is up to date with ${config.mainBranch}`)
        : chalk.yellow(`${config.mainBranch} has ${s.pending} commit${s.pending === 1 ? '' : 's'} not in ${config.workBranch} — run "worklog pull"`)
    }`,
  );
  if (s.upstream !== null || s.behind) {
    log.plain(
      `  Remote:        ${
        !s.upstream
          ? chalk.dim(`${config.remote} has no default branch set`)
          : s.behind === 0
            ? chalk.green(`${config.mainBranch} matches ${s.upstream} (as of the last fetch)`)
            : chalk.yellow(`${s.upstream} has ${s.behind} commit${s.behind === 1 ? '' : 's'} not in ${config.mainBranch} — run "worklog pull"`)
      }`,
    );
  }
  log.plain(`  Last sync:     ${s.lastSync ? s.lastSync : chalk.dim('no production imports yet')}`);
  log.plain(`  Today so far:  ${s.devCommits} dev commit${s.devCommits === 1 ? '' : 's'}, ${s.imports} import${s.imports === 1 ? '' : 's'}`);

  // Anything that needs a decision gets named here rather than left to be
  // discovered later, when the cause is no longer obvious.
  if (s.mergeInProgress || s.strandedStashes > 0) {
    log.plain('');
    if (s.mergeInProgress) log.warn('A merge is unfinished in this repository.');
    if (s.strandedStashes > 0) log.warn('worklog left a stash behind.');
    log.dim('  Run "worklog doctor" for the details and the way out.');
  }
}

function describeTree(modified: number, staged: number, untracked: number): string {
  const parts: string[] = [];
  if (modified > 0) parts.push(chalk.yellow(`${modified} modified`));
  if (staged > 0) parts.push(chalk.green(`${staged} staged`));
  if (untracked > 0) parts.push(chalk.magenta(`${untracked} untracked`));
  return parts.join(', ') || 'clean';
}
