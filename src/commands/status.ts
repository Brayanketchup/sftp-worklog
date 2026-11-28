import type { Command } from 'commander';
import chalk from 'chalk';
import type { WorklogConfig } from '../config/config.js';
import type { GitService } from '../git/repo.js';
import { log, runAction } from '../utils/logger.js';
import { openRepos } from './report.js';

export function registerStatusCommand(program: Command): void {
  program
    .command('status')
    .description('Richer git status tailored to the main/work snapshot workflow')
    .option('--all', 'every sibling repository (folders next to this one with a worklog.config.json)')
    .action(runAction(statusAction));
}

async function statusAction(options: { all?: boolean }): Promise<void> {
  const repos = await openRepos(options.all);
  if (!options.all) {
    const { git, root, config } = repos[0]!;
    await statusOne(git, root, config, null);
    return;
  }
  // One line per repository; the full block is for a single repository.
  log.heading(`Status — ${repos.length} repositories`);
  log.plain('');
  for (const { git, config, name } of repos) {
    const status = await git.status();
    const branch = await git.currentBranch();
    const dirty = status.staged.length + status.modified.length + status.created.length + status.deleted.length + status.not_added.length;
    const tree = status.conflicted.length
      ? chalk.red(`${status.conflicted.length} conflict`)
      : dirty
        ? chalk.yellow(`${dirty} changed`)
        : chalk.green('clean');
    let branches = chalk.dim('no live/work');
    if ((await git.branchExists(config.mainBranch)) && (await git.branchExists(config.workBranch))) {
      const waiting = await git.commitsAhead(config.workBranch, config.mainBranch);
      const ahead = await git.commitsAhead(config.mainBranch, config.workBranch);
      branches = `${config.workBranch} +${ahead}` + (waiting ? chalk.yellow(`  ${config.mainBranch} +${waiting} waiting`) : '');
    }
    const last = (await git.logWithStats({ branch: 'HEAD', maxCount: 1 }))[0];
    log.plain(`  ${name.padEnd(26)} ${branch.padEnd(6)} ${tree.padEnd(22)} ${branches.padEnd(34)} ${last ? chalk.dim(`${last.shortHash} ${last.message.slice(0, 50)}`) : ''}`);
  }
  log.plain('');
  log.dim('  Full view: worklog status inside a repository.');
}

async function statusOne(
  git: GitService,
  root: string,
  config: WorklogConfig,
  name: string | null,
): Promise<void> {
  const branch = await git.currentBranch();
  const status = await git.status();

  log.heading(name ? `Repository — ${name}` : 'Repository');
  log.plain(`  Root:   ${root}`);
  log.plain(`  Branch: ${chalk.cyan(branch)}`);

  log.heading('Working Tree');
  if (status.isClean()) {
    log.plain(chalk.green('  clean'));
  } else {
    for (const file of status.staged) log.plain(`  ${chalk.green('staged   ')} ${file}`);
    for (const file of status.created) {
      if (!status.staged.includes(file)) log.plain(`  ${chalk.green('new      ')} ${file}`);
    }
    for (const file of status.modified) {
      if (!status.staged.includes(file)) log.plain(`  ${chalk.yellow('modified ')} ${file}`);
    }
    for (const file of status.deleted) log.plain(`  ${chalk.red('deleted  ')} ${file}`);
    for (const file of status.not_added) log.plain(`  ${chalk.magenta('untracked')} ${file}`);
    for (const file of status.conflicted) log.plain(`  ${chalk.red('conflict ')} ${file}`);
  }

  const hasMain = await git.branchExists(config.mainBranch);
  const hasWork = await git.branchExists(config.workBranch);

  log.heading('Branches');
  if (hasMain && hasWork) {
    const mainAhead = await git.commitsAhead(config.workBranch, config.mainBranch);
    const workAhead = await git.commitsAhead(config.mainBranch, config.workBranch);
    log.plain(
      `  ${config.mainBranch} (snapshots): ${
        mainAhead === 0
          ? chalk.green(`fully merged into ${config.workBranch}`)
          : chalk.yellow(`${mainAhead} commit${mainAhead === 1 ? '' : 's'} waiting to merge into ${config.workBranch}`)
      }`,
    );
    log.plain(
      `  ${config.workBranch} (development): ${chalk.cyan(`${workAhead} commit${workAhead === 1 ? '' : 's'} ahead of ${config.mainBranch}`)}`,
    );

    const lastSync = await git.lastCommitMatching(config.mainBranch, config.syncCommitPrefix);
    log.plain(
      `  Last production sync: ${
        lastSync ? `${lastSync.message} ${chalk.dim(`(${lastSync.relDate})`)}` : chalk.dim('none')
      }`,
    );
  } else {
    if (!hasMain) log.warn(`Snapshot branch "${config.mainBranch}" not found.`);
    if (!hasWork) log.warn(`Development branch "${config.workBranch}" not found.`);
  }

  log.heading('Recent Commits');
  const recent = await git.logWithStats({ branch: 'HEAD', maxCount: 5 });
  if (recent.length === 0) {
    log.plain(chalk.dim('  (no commits yet)'));
  }
  for (const commit of recent) {
    log.plain(`  ${chalk.dim(commit.shortHash)} ${commit.message} ${chalk.dim(`(${commit.relDate})`)}`);
  }
}
