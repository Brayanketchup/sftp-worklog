import path from 'node:path';
import type { Command } from 'commander';
import chalk from 'chalk';
import ora from 'ora';
import { loadConfig, type WorklogConfig } from '../config/config.js';
import { GitService } from '../git/repo.js';
import { WorklogError } from '../utils/errors.js';
import { log, runAction } from '../utils/logger.js';
import { siblingRepos } from '../utils/repos.js';
import { reportConflict } from '../safety/conflict.js';
import { acquireLock } from '../safety/lock.js';
import { createSafepoint, pinStash, updateJournal } from '../safety/safepoint.js';

interface PullOptions {
  restore: boolean;
  dryRun?: boolean;
  all?: boolean;
}

/**
 * The snapshot branch has two sources now: the GitHub repository, which the
 * team keeps equal to the live server, and the user's own SFTP downloads
 * (`worklog sync`). `pull` brings in the first and then merges the snapshot
 * branch into work, so a file is edited on top of what is really deployed.
 */
export function registerPullCommand(program: Command): void {
  program
    .command('pull')
    .description('Fetch the remote, bring its default branch into the snapshot branch, then merge into work')
    .option('-n, --dry-run', 'show what would happen, then exit without changes')
    .option('--all', 'run in every sibling repository (folders next to this one with a worklog.config.json)')
    .option('--no-restore', 'stay on the work branch instead of restoring the previous branch')
    .action(runAction(pullAction));
}

async function pullAction(options: PullOptions): Promise<void> {
  const roots = options.all
    ? await siblingRepos(await new GitService().ensureRepo())
    : [process.cwd()];
  let failed = 0;
  for (const dir of roots) {
    if (options.all) log.heading(path.basename(dir));
    try {
      await pullOne(new GitService(dir), options);
    } catch (err) {
      if (!options.all) throw err;
      failed += 1;
      log.error(err instanceof Error ? err.message : String(err));
      if (err instanceof WorklogError && err.hint) log.dim(`  ${err.hint}`);
    }
  }
  if (failed > 0) {
    process.exitCode = 1;
    log.plain('');
    log.warn(`${failed} repositor${failed === 1 ? 'y' : 'ies'} did not pull cleanly — see above.`);
  }
}

async function pullOne(git: GitService, options: PullOptions): Promise<void> {
  const root = await git.ensureRepo();
  const config = await loadConfig(root);

  for (const branch of [config.mainBranch, config.workBranch]) {
    if (!(await git.branchExists(branch))) {
      throw new WorklogError(
        `Branch "${branch}" does not exist in this repository.`,
        'worklog expects a snapshot branch and a development branch (see worklog.config.json).',
      );
    }
  }
  const merge = await git.mergeState();
  if (merge.inProgress) {
    throw new WorklogError(
      'A merge is already in progress.',
      'Finish it (git add <files> && git commit) or abort it (git merge --abort), then run worklog pull again.',
    );
  }
  const preStaged = await git.stagedPaths();
  if (preStaged.length > 0) {
    throw new WorklogError(
      `Files are already staged: ${preStaged.join(', ')}`,
      'Commit them or unstage them (git restore --staged <file>) — pull needs sole control of the index.',
    );
  }

  const previousBranch = await git.currentBranch();
  const remote = (await git.hasRemote(config.remote)) ? config.remote : null;
  let upstream: string | null = null;
  if (remote) {
    if (!options.dryRun) {
      const spinner = ora(`Fetching ${remote}`).start();
      await git.fetch(remote);
      spinner.succeed(`Fetched ${remote}`);
    }
    upstream = await git.remoteHead(remote);
    if (!upstream) {
      throw new WorklogError(
        `Cannot tell which branch is the default on ${remote}.`,
        `Run: git remote set-head ${remote} -a`,
      );
    }
  }

  const fromRemote = upstream ? await git.commitsAhead(config.mainBranch, upstream) : 0;
  const localSnapshots = upstream ? await git.commitsAhead(upstream, config.mainBranch) : 0;

  if (options.dryRun) {
    git.setReadOnly(true);
    printPlan(config, upstream, fromRemote, localSnapshots, await git.commitsAhead(config.workBranch, config.mainBranch));
    return;
  }

  const lock = await acquireLock(git, 'pull');
  const safepoint = await createSafepoint(git, config, 'pull');
  let stashed = false;
  let conflictReported = false;

  try {
    if (await git.isDirty()) {
      const spinner = ora('Stashing uncommitted changes').start();
      await git.stashPush('worklog: auto-stash before pull');
      stashed = true;
      const hash = await git.resolve('refs/stash');
      if (hash) await pinStash(git, safepoint, hash);
      spinner.succeed('Stashed uncommitted changes');
    }

    if (upstream && fromRemote > 0) {
      await git.checkout(config.mainBranch);
      const spinner = ora(`Bringing ${upstream} into ${config.mainBranch}`).start();
      if (localSnapshots === 0) {
        await git.mergeFastForwardOnly(upstream);
        spinner.succeed(`${config.mainBranch}: ${fromRemote} new commit${fromRemote === 1 ? '' : 's'} from ${upstream}`);
      } else {
        // The user's SFTP snapshots and the team's sync of the same server
        // usually hold the same bytes, so this merge is normally clean.
        try {
          await git.merge(upstream);
          spinner.succeed(
            `${config.mainBranch}: ${fromRemote} new commit${fromRemote === 1 ? '' : 's'} from ${upstream}, merged over ${localSnapshots} local snapshot${localSnapshots === 1 ? '' : 's'}`,
          );
        } catch (err) {
          spinner.fail('Merge produced conflicts');
          const state = await git.mergeState();
          if (state.inProgress) {
            await reportConflict(git, {
              conflicted: state.conflicted,
              branch: config.mainBranch,
              stashed,
              safepointId: safepoint.id,
              error: err as Error,
            });
            log.dim(`  ${upstream} is what the team synced from the live server; a snapshot you downloaded later may be newer.`);
            await updateJournal(git, safepoint, { status: 'conflict' });
            conflictReported = true;
            process.exitCode = 1;
            return;
          }
          throw err;
        }
      }
    } else {
      log.info(
        upstream
          ? `${config.mainBranch} is up to date with ${upstream}`
          : `No remote "${config.remote}" — nothing to fetch`,
      );
    }

    await git.checkout(config.workBranch);

    // Pop before merging, for the same reason sync does: a conflicted merge
    // blocks every branch switch, which would strand the stash.
    if (stashed && previousBranch === config.workBranch) {
      try {
        await git.stashPop();
        stashed = false;
        log.success('Restored stashed changes');
      } catch (err) {
        log.warn(`Could not restore the stash automatically: ${(err as Error).message}`);
        log.dim('  Recover it with "git stash pop", or "worklog doctor" to inspect it.');
      }
    }

    const pending = await git.commitsAhead(config.workBranch, config.mainBranch);
    if (pending > 0) {
      const spinner = ora(`Merging ${config.mainBranch} into ${config.workBranch}`).start();
      try {
        await git.merge(config.mainBranch);
        spinner.succeed(`Merged ${config.mainBranch} into ${config.workBranch} (${pending} commit${pending === 1 ? '' : 's'})`);
      } catch (err) {
        spinner.fail('Merge produced conflicts');
        const state = await git.mergeState();
        if (state.inProgress) {
          await reportConflict(git, {
            conflicted: state.conflicted,
            branch: config.workBranch,
            stashed,
            safepointId: safepoint.id,
            error: err as Error,
          });
          await updateJournal(git, safepoint, { status: 'conflict' });
          conflictReported = true;
          process.exitCode = 1;
          return;
        }
        throw err;
      }
    } else {
      log.info(`${config.workBranch} already has everything on ${config.mainBranch}`);
    }

    if (options.restore && previousBranch !== config.workBranch && previousBranch !== 'HEAD') {
      await git.checkout(previousBranch);
      log.info(`Restored branch ${previousBranch}`);
    }
    if (stashed) {
      try {
        await git.stashPop();
        stashed = false;
        log.success('Restored stashed changes');
      } catch {
        log.warn('Could not automatically restore the stash — recover it with "git stash pop".');
      }
    }
    await updateJournal(git, safepoint, { status: 'ok' });
  } catch (err) {
    if (!conflictReported) {
      try {
        const current = await git.currentBranchOrNull();
        if (current === config.mainBranch && current !== previousBranch) {
          await git.checkout(previousBranch);
          log.info(`Returned to ${previousBranch}`);
        }
      } catch {
        log.warn(`Could not return to ${previousBranch} — run "git checkout ${previousBranch}".`);
      }
      if (stashed) {
        try {
          await git.stashPop();
          stashed = false;
          log.success('Restored stashed changes');
        } catch {
          log.warn('Your uncommitted changes are stashed — run "worklog doctor --pop-stash".');
        }
      }
    }
    await updateJournal(git, safepoint, { status: 'failed', note: (err as Error).message });
    throw err;
  } finally {
    await lock.release();
  }
}

function printPlan(
  config: WorklogConfig,
  upstream: string | null,
  fromRemote: number,
  localSnapshots: number,
  pending: number,
): void {
  log.heading('Dry run — nothing has been changed');
  if (!upstream) {
    log.plain(`  No remote "${config.remote}": only ${config.mainBranch} would be merged into ${config.workBranch}.`);
  } else if (fromRemote === 0) {
    log.plain(`  ${config.mainBranch} is up to date with ${upstream} (as of the last fetch).`);
  } else {
    log.plain(
      `  ${chalk.bold(String(fromRemote))} commit${fromRemote === 1 ? '' : 's'} on ${upstream} would come into ${config.mainBranch}` +
        (localSnapshots > 0
          ? ` by merge (${config.mainBranch} holds ${localSnapshots} local snapshot${localSnapshots === 1 ? '' : 's'} the remote lacks).`
          : ' by fast-forward.'),
    );
  }
  const total = pending + fromRemote;
  log.plain(
    total > 0
      ? `  Then ${config.mainBranch} would be merged into ${config.workBranch} (${total} commit${total === 1 ? '' : 's'}).`
      : `  ${config.workBranch} already has everything on ${config.mainBranch}.`,
  );
  log.dim('  Run without --dry-run to fetch for real; the counts above use the last fetch.');
}
