import { createHash } from 'node:crypto';
import path from 'node:path';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import type { Command } from 'commander';
import chalk from 'chalk';
import { listServers, loadConfig, resolveServer, type NamedServer, type WorklogConfig } from '../config/config.js';
import { GitService } from '../git/repo.js';
import {
  PasswordCache,
  SftpSession,
  confirm,
  formatTime,
  hasTerminal,
  requireTerminal,
  type RemoteEntry,
} from '../sftp/client.js';
import { WorklogError } from '../utils/errors.js';
import { log, runAction } from '../utils/logger.js';
import { toRepoRelative } from '../utils/paths.js';
import { loadReport, openRepos, type ReportOptions } from './report.js';
import { runSync } from './sync.js';

interface RangeOptions {
  date?: string;
  since?: string;
  until?: string;
  last?: string;
  all?: boolean;
  includeUncommitted?: boolean;
  server?: string;
}

interface UploadOptions extends RangeOptions {
  yes?: boolean;
  dryRun?: boolean;
  force?: boolean;
}

interface DownloadOptions {
  dryRun?: boolean;
  force?: boolean;
  sync: boolean;
  message?: string;
  server?: string;
}

interface LsOptions {
  recursive?: boolean;
  since?: string;
  files?: boolean;
  server?: string;
}

interface CatOptions {
  head?: string;
  tail?: string;
  grep?: string;
  context?: string;
  numbers?: boolean;
  server?: string;
}

const RANGE_HELP = 'with no paths: the files committed on this day, YYYY-MM-DD (defaults to today)';
const SERVER_HELP = 'which server of the site, by its name in worklog.config.json (default: its defaultServer)';
const UNCOMMITTED_HELP = 'with no paths: also take the uncommitted working-tree edits (default: committed files only)';

export function registerSftpCommands(program: Command): void {
  program
    .command('verify')
    .description('Compare the files you changed with the copies on the SFTP server (read-only)')
    .argument('[files...]', 'files to check; default: the files committed today')
    .option('-d, --date <date>', RANGE_HELP)
    .option('--since <date>', 'with no paths: start of a range')
    .option('--until <date>', 'with no paths: end of a range')
    .option('--last <days>', 'with no paths: the last N days')
    .option('--include-uncommitted', UNCOMMITTED_HELP)
    .option('--all', 'every sibling repository')
    .option('--server <name>', SERVER_HELP)
    .action(runAction(verifyAction));

  program
    .command('upload')
    .description('Upload the files you changed to the SFTP server, after showing the differences and asking')
    .argument('[files...]', 'files to upload, in this order; default: the files committed today')
    .option('-d, --date <date>', RANGE_HELP)
    .option('--since <date>', 'with no paths: start of a range')
    .option('--until <date>', 'with no paths: end of a range')
    .option('--last <days>', 'with no paths: the last N days')
    .option('--include-uncommitted', UNCOMMITTED_HELP)
    .option('--all', 'every sibling repository')
    .option('--server <name>', SERVER_HELP)
    .option('-n, --dry-run', 'compare only; upload nothing (same as verify)')
    .option('--yes', 'skip the "Upload N files?" question (the password is still asked)')
    .option('--force', 'upload even over a server copy that changed since your snapshot, or with CRLF')
    .action(runAction(uploadAction));

  program
    .command('download')
    .description('Fetch files from the SFTP server into the working tree, then record them with sync')
    .argument('<files...>', 'repository paths to fetch from the server')
    .option('-n, --dry-run', 'show what would be fetched and whether it differs; change nothing')
    .option('--force', 'overwrite a file that has uncommitted local edits')
    .option('--no-sync', 'write the files but do not run worklog sync on them')
    .option('-m, --message <message>', 'subject for the sync commit')
    .option('--server <name>', SERVER_HELP)
    .action(runAction(downloadAction));

  const sftp = program.command('sftp').description('Look at the SFTP server directly');
  sftp
    .command('ls')
    .description('List a folder on the server with sizes and modified times')
    .argument('[dir]', 'repository-relative folder (default: the root)')
    .option('-r, --recursive', 'descend into sub-folders')
    .option('--since <date>', 'only entries modified on or after this day, YYYY-MM-DD')
    .option('--files', 'files only, as bare paths one per line')
    .option('--server <name>', SERVER_HELP)
    .action(runAction(lsAction));
  sftp
    .command('cat')
    .description('Print (part of) a file from the server without saving it: --head, --tail or --grep')
    .argument('<file>', 'repository-relative path of the server file')
    .option('--head <n>', 'first N lines')
    .option('--tail <n>', 'last N lines')
    .option('--grep <regex>', 'only lines matching this pattern (case-insensitive)')
    .option('-C, --context <n>', 'with --grep, lines of context around each match (default 0)')
    .option('-n, --numbers', 'prefix each line with its line number')
    .option('--server <name>', SERVER_HELP)
    .action(runAction(catAction));
  sftp
    .command('install-key')
    .description('Put the read key\'s public half in the account\'s authorized_keys (asks the password once)')
    .argument('[site]', 'ignored; lets the command be routed from the container folder')
    .option('--server <name>', SERVER_HELP)
    .action(runAction(installKeyAction));
  sftp
    .command('servers')
    .description('List the servers each site names in its worklog.config.json (connects to nothing)')
    .option('--all', 'every sibling repository')
    .action(runAction(serversAction));
}

// ---------------------------------------------------------------------------

interface Target {
  git: GitService;
  root: string;
  config: WorklogConfig;
  name: string;
  /** Repository-relative paths, forward slashes. */
  files: string[];
  /** Changed in the range but not committed: shown, never uploaded by default. */
  skipped: string[];
  /** The server asked for with --server; absent = the site's default. */
  server?: string;
}

/**
 * How a file on the server relates to the working copy and to the versions
 * the repository holds (every blob the path had on HEAD's history, which
 * includes the `live` snapshots merged into `work`, plus `live`'s own tip):
 *   same             server == local: the change is there.
 *   not-uploaded     server != local, but the server bytes are a version we
 *                    committed or snapshotted: nobody touched the server
 *                    after it; the working copy is that version plus our
 *                    edit. Safe to upload.
 *   live-not-merged  server == the `live` tip, and HEAD's history never held
 *                    that version: the snapshot was taken but not merged
 *                    into work, so the working copy lacks it. Uploading
 *                    would overwrite what live has. Blocked.
 *   server-changed   server matches no version we hold: someone else changed
 *                    the server copy (or ours was overwritten). Blocked.
 *   missing          the server does not have the file.
 *   local-missing    the working tree does not have the file.
 */
type Status = 'same' | 'not-uploaded' | 'live-not-merged' | 'server-changed' | 'missing' | 'local-missing';

/** Statuses that stop an upload: the server holds something the working copy does not. */
const BLOCKING: ReadonlySet<Status> = new Set<Status>(['server-changed', 'live-not-merged']);

interface Comparison {
  rel: string;
  status: Status;
  local: Buffer | null;
  localTime: number | null;
  remoteTime: number | null;
  remoteSize: number | null;
  /** The server file's permission bits, null when it is not there. */
  remoteMode: number | null;
  /** The local copy has CR bytes and the server copy has none. */
  crlfIntroduced: boolean;
  /** Which known version the server holds, when it is not the working copy. */
  detail?: string;
}

/** Permission bits as the usual three octal digits. */
export function formatMode(mode: number | null): string {
  return mode === null ? '---' : (mode & 0o7777).toString(8).padStart(3, '0');
}

/**
 * The permission bits an upload must give the file: exactly what the server
 * file has now, so an upload never changes them. A file new to the server
 * gets the folder's usual values: executable for a CGI, plain otherwise.
 */
export function uploadMode(existing: number | null, rel: string): number {
  if (existing !== null) return existing & 0o7777;
  return /\.(cgi|pl)$/i.test(rel) ? 0o755 : 0o644;
}

/**
 * What is wrong with a server file's permission bits, or null: a CGI the
 * web server cannot run, or a file any account on the server may write.
 */
export function modeWarning(rel: string, mode: number | null): string | null {
  if (mode === null) return null;
  if (/\.(cgi|pl)$/i.test(rel) && (mode & 0o111) === 0) {
    return `mode ${formatMode(mode)}: no execute bit; the web server answers 500 if it runs this file directly`;
  }
  if (mode & 0o002) return `mode ${formatMode(mode)}: writable by every account on the server`;
  return null;
}

/**
 * Decide the status of a server copy that differs from the working copy.
 * Pure, so it can be checked without a server: `serverHash` is the git blob
 * id of the server bytes, `history` every blob the path had on HEAD's line
 * (newest first, HEAD's own first), `liveTip` the blob on the snapshot branch.
 */
export function classifyServerCopy(
  serverHash: string,
  history: readonly string[],
  liveTip: string | null,
  mainBranch: string,
): { status: Status; detail: string } {
  const at = history.indexOf(serverHash);
  if (at === 0) return { status: 'not-uploaded', detail: 'server has your last commit of this file' };
  if (at > 0) {
    const label = serverHash === liveTip ? `the ${mainBranch} snapshot` : 'an older version from your history';
    return { status: 'not-uploaded', detail: `server has ${label}; your working copy is newer` };
  }
  if (liveTip !== null && serverHash === liveTip) {
    return { status: 'live-not-merged', detail: `server has the ${mainBranch} snapshot, which was never merged into your branch` };
  }
  return { status: 'server-changed', detail: 'server bytes match no version in this repository' };
}

/**
 * Which repositories and which files a verify/upload covers. Explicit paths
 * win and keep the order they were given in (uploads happen in that order).
 * Otherwise the files *committed* in the range: an uncommitted edit may be
 * another session's half-done work, so it is listed but left alone unless
 * --include-uncommitted says otherwise.
 */
async function collectTargets(files: string[], options: RangeOptions): Promise<Target[]> {
  if (files.length > 0) {
    const git = new GitService();
    git.setReadOnly(true);
    const root = await git.ensureRepo();
    const config = await loadConfig(root);
    const rels = [...new Set(files.map((f) => toRepoRelative(f, root)))];
    return [{ git, root, config, name: path.basename(root), files: rels, skipped: [], server: options.server }];
  }
  const targets: Target[] = [];
  const without: string[] = [];
  for (const repo of await openRepos(options.all)) {
    // A named server that a site does not have is no error across many sites.
    if (options.all && options.server && !hasServer(repo.config, options.server)) {
      without.push(repo.name);
      continue;
    }
    const data = await loadReport(options as ReportOptions, repo.config, repo.git, true);
    const rels = new Set<string>(data.filesModified.map((f) => f.path));
    const skipped: string[] = [];
    for (const f of data.uncommitted) {
      if (f.state === 'deleted') continue;
      if (options.includeUncommitted) rels.add(f.path);
      else if (!rels.has(f.path)) skipped.push(f.path);
    }
    if (rels.size > 0 || skipped.length > 0) {
      targets.push({ ...repo, files: [...rels].sort(), skipped: skipped.sort(), server: options.server });
    }
  }
  if (without.length > 0) log.plain(chalk.dim(`  no server named "${options.server}": ${without.join(', ')} (skipped)`));
  return targets;
}

/** The id git would give these bytes, to match them against a snapshot blob. */
function gitBlobHash(content: Buffer): string {
  return createHash('sha1').update(`blob ${content.length}\0`).update(content).digest('hex');
}

function hasServer(config: WorklogConfig, name: string): boolean {
  return listServers(config).some((s) => s.name?.toLowerCase() === name.trim().toLowerCase());
}

function serverOf(target: Pick<Target, 'config' | 'name' | 'root' | 'server'>): NamedServer {
  return resolveServer(target.config, target.server, target.name, target.root);
}

async function compareFiles(session: SftpSession, target: Target): Promise<Comparison[]> {
  const { root, git, config } = target;
  const out: Comparison[] = [];
  for (const rel of target.files) {
    const abs = path.join(root, rel);
    let local: Buffer | null = null;
    let localTime: number | null = null;
    try {
      local = await readFile(abs);
      localTime = (await stat(abs)).mtimeMs;
    } catch {
      local = null;
    }
    const remote = await session.stat(rel);
    if (!remote || !remote.isFile) {
      out.push({ rel, status: local ? 'missing' : 'local-missing', local, localTime, remoteTime: null, remoteSize: null, remoteMode: null, crlfIntroduced: false });
      continue;
    }
    if (!local) {
      out.push({ rel, status: 'local-missing', local, localTime, remoteTime: remote.modifyTime, remoteSize: remote.size, remoteMode: remote.mode, crlfIntroduced: false });
      continue;
    }
    // Same size is not same content; only the bytes settle it.
    const bytes = await session.read(rel);
    const same = bytes.equals(local);
    let status: Status = 'same';
    let detail: string | undefined;
    if (!same) {
      // The server differs from the working copy, as it must before an
      // upload. The question is whether the difference is only our edit:
      // that holds exactly when the server bytes are a version we hold.
      const history = await git.blobHistory('HEAD', rel);
      const liveTip = await git.blobHashInRef(config.mainBranch, rel);
      ({ status, detail } = classifyServerCopy(gitBlobHash(bytes), history, liveTip, config.mainBranch));
    }
    out.push({
      rel,
      status,
      local,
      localTime,
      remoteTime: remote.modifyTime,
      remoteSize: remote.size,
      remoteMode: remote.mode,
      crlfIntroduced: !same && local.includes(13) && !bytes.includes(13),
      detail,
    });
  }
  return out;
}

const W = 15;
function tagOf(status: Status): string {
  switch (status) {
    case 'same':
      return chalk.green('same'.padEnd(W));
    case 'not-uploaded':
      return chalk.yellow('NOT UPLOADED'.padEnd(W));
    case 'live-not-merged':
      return chalk.bgRed.white.bold('NOT MERGED'.padEnd(W));
    case 'server-changed':
      return chalk.bgRed.white.bold('SERVER CHANGED'.padEnd(W));
    case 'missing':
      return chalk.yellow('not there'.padEnd(W));
    default:
      return chalk.dim('no local copy'.padEnd(W));
  }
}

function printComparison(target: Target, session: SftpSession, rows: Comparison[]): void {
  log.plain('');
  log.plain(chalk.bold(`${target.name}  (${session.label}:${session.remotePath('')})`));
  if (rows.length > 0) {
    log.plain(chalk.dim(`  ${'status'.padEnd(W)} ${'server modified'.padEnd(17)} ${'local modified'.padEnd(17)} mode path`));
  }
  for (const row of rows) {
    log.plain(`  ${tagOf(row.status)} ${formatTime(row.remoteTime).padEnd(17)} ${formatTime(row.localTime).padEnd(17)} ${formatMode(row.remoteMode)}  ${row.rel}`);
    const warning = modeWarning(row.rel, row.remoteMode);
    if (warning) log.plain(`  ${' '.repeat(W)} ${chalk.red(warning)}`);
    if (row.detail) {
      const paint = BLOCKING.has(row.status) ? chalk.red : chalk.dim;
      log.plain(`  ${' '.repeat(W)} ${paint(row.detail)}`);
    }
    if (row.crlfIntroduced) log.plain(`  ${' '.repeat(W)} ${chalk.red('local copy has CRLF; the server copy does not')}`);
  }
  for (const rel of target.skipped) {
    log.plain(`  ${chalk.dim('not committed'.padEnd(W))} ${chalk.dim('(not checked: name it, or --include-uncommitted)'.padEnd(35))} ${chalk.dim(rel)}`);
  }
}

function summarize(rows: Comparison[]): Record<Status, number> {
  const n: Record<Status, number> = { same: 0, 'not-uploaded': 0, 'live-not-merged': 0, 'server-changed': 0, missing: 0, 'local-missing': 0 };
  for (const r of rows) n[r.status] += 1;
  return n;
}

interface Conflict {
  name: string;
  rel: string;
  status: Status;
  /** Set when --server picked the server: the advice must name the same one. */
  server?: string;
}

/** The message that must not be missed: the server holds work the working copy does not. */
function emergency(rows: Conflict[]): void {
  const changed = rows.filter((r) => r.status === 'server-changed');
  const unmerged = rows.filter((r) => r.status === 'live-not-merged');
  log.plain('');
  log.plain(chalk.bgRed.white.bold(' !!! ACTION NEEDED — the server has changes that are not in your working copy '));
  if (changed.length > 0) {
    for (const row of changed) log.plain(chalk.red(`   ${row.name}/${row.rel}`));
    log.plain(chalk.red('   Someone else changed these files on the server after your snapshot (or your upload was overwritten).'));
    log.plain(chalk.red('   Do NOT upload over them. Bring the server copy in first:'));
    for (const row of changed) log.plain(chalk.red(`     worklog download ${row.name}/${row.rel}${row.server ? ` --server ${row.server}` : ''}`));
    log.plain(chalk.red('   then merge your change on top and upload again.'));
  }
  if (unmerged.length > 0) {
    if (changed.length > 0) log.plain('');
    for (const row of unmerged) log.plain(chalk.red(`   ${row.name}/${row.rel}`));
    log.plain(chalk.red('   The server holds the snapshot version of these files, but that snapshot was never merged into your branch,'));
    log.plain(chalk.red('   so your working copy lacks what the server has. Do NOT upload over them. Finish the merge first:'));
    log.plain(chalk.red('     worklog doctor          (an unfinished merge or a stash is the usual cause)'));
    log.plain(chalk.red('     worklog pull            (merges the snapshot branch into work)'));
    log.plain(chalk.red('   then check your change is still what you want and upload again.'));
  }
}

/**
 * Open a session per target, run `fn` with it, always close.
 *
 * Reads may use the key named in the config, so an assistant or a script can
 * check the server on its own. A write to the live site never does: `upload`
 * passes `mode: 'write'` and the password is typed by a person every time,
 * whatever the config says. That is the safeguard, and it lives here on
 * purpose rather than in a rule somewhere.
 */
async function withSessions(
  targets: Target[],
  fn: (session: SftpSession, target: Target) => Promise<void>,
  mode: 'read' | 'write' = 'read',
): Promise<void> {
  const passwords = new PasswordCache();
  for (const target of targets) {
    const picked = serverOf(target);
    const session = new SftpSession(target.name, picked.config, picked.name);
    // A stored password or key serves reads only. Writing to the live site
    // always goes through a password typed by a person, whatever the config
    // holds: that is the gate, and it lives here on purpose.
    const stored = mode === 'read' ? await session.storedPassword() : null;
    const key = mode === 'read' && !stored ? session.keyPath() : null;
    let connected = false;
    if (stored) {
      await session.connect({ password: stored });
      connected = true;
    } else if (key) {
      try {
        await session.connect({ privateKey: key });
        connected = true;
      } catch (err) {
        // A key the server does not know yet is no reason to stop a person
        // who can type the password; a script gets the error.
        if (!hasTerminal()) throw err;
        log.warn(err instanceof WorklogError ? err.message : String(err));
        log.dim(`  Falling back to the password. Install the key with: worklog sftp install-key${target.server ? ` --server ${target.server}` : ''}`);
      }
    }
    if (!connected) {
      if (mode === 'write') requireTerminal('upload');
      const password = await passwords.forSession(session);
      try {
        await session.connect({ password });
      } catch (err) {
        passwords.forget(session);
        throw err;
      }
    }
    try {
      await fn(session, target);
    } finally {
      await session.close();
    }
  }
}

// ---------------------------------------------------------------------------

async function verifyAction(files: string[], options: RangeOptions): Promise<void> {
  const targets = await collectTargets(files, options);
  if (targets.length === 0) {
    log.info('No changed files to check in this range.');
    return;
  }
  let notUploaded = 0;
  let checked = 0;
  let badModes = 0;
  const conflicts: Conflict[] = [];
  await withSessions(targets, async (session, target) => {
    const rows = await compareFiles(session, target);
    printComparison(target, session, rows);
    const n = summarize(rows);
    checked += rows.length;
    notUploaded += n['not-uploaded'] + n.missing;
    badModes += rows.filter((r) => modeWarning(r.rel, r.remoteMode) !== null).length;
    for (const r of rows) if (BLOCKING.has(r.status)) conflicts.push({ name: target.name, rel: r.rel, status: r.status, server: target.server });
    log.plain(chalk.dim(`  ${n.same} same · ${n['not-uploaded']} not uploaded · ${n.missing} not there · ${n['server-changed']} server changed${n['live-not-merged'] ? ` · ${n['live-not-merged']} not merged` : ''}${n['local-missing'] ? ` · ${n['local-missing']} no local copy` : ''}`));
  });
  log.plain('');
  if (conflicts.length > 0) {
    emergency(conflicts);
    process.exitCode = 1;
  }
  if (notUploaded > 0) {
    log.warn(`${notUploaded} file${notUploaded === 1 ? '' : 's'} not on the server yet. Upload with: worklog upload`);
    process.exitCode = 1;
  }
  if (badModes > 0) {
    log.warn(`${badModes} file${badModes === 1 ? '' : 's'} with wrong permission bits on the server (see the red lines). Fix the mode on the server before the PRs.`);
    process.exitCode = 1;
  }
  if (conflicts.length === 0 && notUploaded === 0 && badModes === 0 && checked > 0) {
    log.success(`All ${checked} file${checked === 1 ? '' : 's'} on the server match your copies.`);
  }
}

async function uploadAction(files: string[], options: UploadOptions): Promise<void> {
  // Writing to the live site is a person's act: a terminal, the password, and
  // the y/N answer. None of it can be scripted away except the question (--yes).
  requireTerminal('upload');
  const targets = await collectTargets(files, options);
  if (targets.length === 0) {
    log.info('No changed files to upload in this range.');
    return;
  }
  let uploaded = 0;
  let failed = 0;
  await withSessions(
    targets,
    async (session, target) => {
    const rows = await compareFiles(session, target);
    printComparison(target, session, rows);
    const conflicts = rows.filter((r) => BLOCKING.has(r.status));
    if (conflicts.length > 0 && !options.force) {
      emergency(conflicts.map((r) => ({ name: target.name, rel: r.rel, status: r.status, server: target.server })));
      throw new WorklogError(
        `${target.name}: nothing uploaded — ${conflicts.length} file(s) hold something on the server that your working copy does not.`,
        'Bring the server copy in first (see above). --force uploads anyway and destroys the server version.',
      );
    }
    const todo = rows.filter(
      (r) => r.status === 'not-uploaded' || r.status === 'missing' || (options.force && BLOCKING.has(r.status)),
    );
    const blocked = todo.filter((r) => r.crlfIntroduced);
    if (blocked.length > 0 && !options.force) {
      throw new WorklogError(
        `${target.name}: ${blocked.length} file(s) would put CRLF line endings on the server. Nothing uploaded.`,
        'Fix the line endings (the repo keeps each file\'s own), or pass --force if that is really wanted.',
      );
    }
    if (todo.length === 0) {
      log.plain(chalk.dim('  nothing to upload — every file already matches the server'));
      return;
    }
    if (options.dryRun) {
      log.plain(chalk.dim(`  ${todo.length} file(s) would be uploaded (dry run)`));
      return;
    }
    // Both ends of every transfer, in the order they will happen, before the
    // question: the person checks names and folders here, not after.
    log.plain('');
    log.plain(chalk.bold(`  About to upload ${todo.length} file${todo.length === 1 ? '' : 's'}, in this order:`));
    todo.forEach((row, i) => {
      log.plain(`  ${String(i + 1).padStart(3)}. ${row.rel}`);
      log.plain(chalk.dim(`       from  ${path.join(target.root, row.rel)}`));
      log.plain(chalk.dim(`       to    ${session.label}:${session.remotePath(row.rel)}`));
    });
    log.plain('');
    const go = options.yes || (await confirm(`  Upload ${todo.length} file${todo.length === 1 ? '' : 's'} to ${target.name} on ${session.label}?`));
    if (!go) {
      log.plain(chalk.dim(`  skipped ${target.name}`));
      return;
    }
    // In the order given: a caller that depends on a library goes up after it.
    for (const row of todo) {
      // The server file keeps the permission bits it had; a new file gets
      // the usual ones for its kind. Read back bytes and mode afterwards.
      const mode = uploadMode(row.remoteMode, row.rel);
      await session.write(row.rel, row.local!, mode);
      const check = await session.read(row.rel);
      const after = await session.stat(row.rel);
      const bytesOk = check.equals(row.local!);
      const modeOk = after !== null && after.mode === mode;
      if (bytesOk && modeOk) {
        uploaded += 1;
        log.plain(`  ${chalk.green('uploaded')} ${row.rel} ${chalk.dim(`(server now ${formatTime(after.modifyTime)}, mode ${formatMode(after.mode)})`)}`);
      } else if (!bytesOk) {
        failed += 1;
        log.plain(`  ${chalk.bgRed.white.bold(' MISMATCH after upload ')} ${row.rel}`);
      } else {
        failed += 1;
        log.plain(`  ${chalk.bgRed.white.bold(' MODE CHANGED by upload ')} ${row.rel} ${chalk.red(`wanted ${formatMode(mode)}, server has ${formatMode(after?.mode ?? null)}`)}`);
      }
      const warning = modeWarning(row.rel, after?.mode ?? null);
      if (warning) log.plain(`  ${' '.repeat(9)} ${chalk.red(warning)}`);
    }
    },
    'write',
  );
  log.plain('');
  if (failed > 0) {
    log.plain(chalk.bgRed.white.bold(` !!! ACTION NEEDED — ${failed} file(s) did not read back as sent (bytes or permission bits) `));
    log.error('The server copy is not what was sent. Check the file on the server before anything else.');
    process.exitCode = 1;
  } else if (uploaded > 0) {
    log.success(`${uploaded} file${uploaded === 1 ? '' : 's'} uploaded and read back identical.`);
  }
}

async function downloadAction(files: string[], options: DownloadOptions): Promise<void> {
  const git = new GitService();
  git.setReadOnly(true);
  const root = await git.ensureRepo();
  const config = await loadConfig(root);
  const name = path.basename(root);
  const rels = [...new Set(files.map((f) => toRepoRelative(f, root)))].sort();

  // A download lands on top of the working copy. Edits that were never
  // committed would vanish with it, so they stop the run unless forced.
  const dirty = new Set((await git.statusEntries()).map((e) => e.path));
  const clobbered = rels.filter((r) => dirty.has(r));
  if (clobbered.length > 0 && !options.force) {
    throw new WorklogError(
      `${clobbered.length} file(s) have uncommitted local edits: ${clobbered.join(', ')}`,
      'Commit them first (worklog commit), or pass --force to overwrite them with the server copy.',
    );
  }

  const target: Target = { git, root, config, name, files: rels, skipped: [], server: options.server };
  const picked = serverOf(target);
  // The snapshot branch mirrors one server, the default. Files from another one
  // stay in the working tree, or the snapshot would claim the default has them.
  const mirrorsSnapshot = picked.isDefault;
  const written: string[] = [];
  await withSessions([target], async (session) => {
    const rows = await compareFiles(session, target);
    printComparison(target, session, rows);
    const missing = rows.filter((r) => r.status === 'missing' || (r.status === 'local-missing' && r.remoteTime === null));
    if (missing.length > 0) {
      throw new WorklogError(`Not on the server: ${missing.map((r) => r.rel).join(', ')}`);
    }
    const fetch = rows.filter((r) => r.status !== 'same');
    if (fetch.length === 0) {
      log.plain(chalk.dim('  every file already matches the server — nothing to download'));
      return;
    }
    if (options.dryRun) {
      log.plain(chalk.dim(`  ${fetch.length} file(s) would be written (dry run)`));
      return;
    }
    for (const row of fetch) {
      const bytes = await session.read(row.rel);
      const abs = path.join(root, row.rel);
      await mkdir(path.dirname(abs), { recursive: true });
      await writeFile(abs, bytes);
      written.push(row.rel);
      log.plain(`  ${chalk.green('fetched')} ${row.rel}`);
    }
  });

  if (written.length > 0 && options.sync && !mirrorsSnapshot) {
    log.warn(`Written to the working tree, not recorded: "${picked.name}" is not the default server, and the ${config.mainBranch} snapshot mirrors the default one.`);
    log.dim('  Review with git diff, then worklog commit.');
    return;
  }
  if (written.length === 0 || !options.sync) {
    if (written.length > 0) log.info(`Written to the working tree, not recorded. Record with: worklog sync ${written.join(' ')}`);
    return;
  }
  log.plain('');
  await runSync(written, { restore: true, message: options.message });
}

/**
 * Look at a server file without bringing it into the repository: a quick
 * check that a change is there, or a log's tail, with nothing written to disk.
 */
async function catAction(file: string, options: CatOptions): Promise<void> {
  const git = new GitService();
  git.setReadOnly(true);
  const root = await git.ensureRepo();
  const config = await loadConfig(root);
  const name = path.basename(root);
  const rel = toRepoRelative(file, root);
  const n = (raw: string | undefined, flag: string): number | null => {
    if (raw === undefined) return null;
    const v = Number.parseInt(raw, 10);
    if (!Number.isFinite(v) || v < 0) throw new WorklogError(`${flag} needs a non-negative number, got "${raw}".`);
    return v;
  };
  const head = n(options.head, '--head');
  const tail = n(options.tail, '--tail');
  const context = n(options.context, '--context') ?? 0;
  const pattern = options.grep ? new RegExp(options.grep, 'i') : null;
  if (!head && !tail && !pattern) {
    throw new WorklogError('Say which part: --head <n>, --tail <n> or --grep <regex>.', 'To take the whole file into the repository use: worklog download <path>');
  }

  const target: Target = { git, root, config, name, files: [], skipped: [], server: options.server };
  await withSessions([target], async (session) => {
    const remote = await session.stat(rel);
    if (!remote || !remote.isFile) throw new WorklogError(`${session.label}: not on the server: ${rel}`);
    const bytes = await session.read(rel);
    if (bytes.includes(0)) throw new WorklogError(`${rel} is binary (${bytes.length} bytes); nothing to print.`);
    const lines = bytes.toString('utf8').split(/\r?\n/);
    if (lines[lines.length - 1] === '') lines.pop();
    log.plain(chalk.dim(`${name}/${rel} — ${bytes.length} bytes, ${lines.length} lines, server modified ${formatTime(remote.modifyTime)}`));

    let picked = new Set<number>();
    if (pattern) {
      lines.forEach((l, i) => {
        if (pattern.test(l)) for (let j = Math.max(0, i - context); j <= Math.min(lines.length - 1, i + context); j += 1) picked.add(j);
      });
    } else {
      picked = new Set(lines.map((_, i) => i));
    }
    let indexes = [...picked].sort((a, b) => a - b);
    if (head !== null) indexes = indexes.slice(0, head);
    if (tail !== null) indexes = indexes.slice(-tail);
    if (indexes.length === 0) {
      log.plain(chalk.dim(pattern ? '  no line matches' : '  (empty)'));
      return;
    }
    let last = -2;
    for (const i of indexes) {
      if (pattern && last >= 0 && i > last + 1) log.plain(chalk.dim('  …'));
      const num = options.numbers || pattern ? chalk.dim(`${String(i + 1).padStart(6)}: `) : '';
      log.plain(`${num}${lines[i]}`);
      last = i;
    }
    if (pattern) log.plain(chalk.dim(`  ${indexes.length} line${indexes.length === 1 ? '' : 's'} shown`));
  });
}

/**
 * One-time setup for the read key: append its public half to the account's
 * authorized_keys, then prove it works by reconnecting with the key alone.
 * The only SFTP write a person does not inspect file by file, so it edits
 * nothing but that one file and shows what it did.
 */
async function installKeyAction(_site: string | undefined, options: { server?: string }): Promise<void> {
  requireTerminal('sftp install-key');
  const git = new GitService();
  git.setReadOnly(true);
  const root = await git.ensureRepo();
  const config = await loadConfig(root);
  const name = path.basename(root);
  const target: Target = { git, root, config, name, files: [], skipped: [], server: options.server };
  const picked = serverOf(target);
  const probe = new SftpSession(name, picked.config, picked.name);
  const keyPath = probe.keyPath();
  if (!keyPath) {
    throw new WorklogError(`${name}: no "privateKey" in worklog.config.json for this server.`, 'Add e.g. "privateKey": "~/.ssh/worklog_read" and run this again.');
  }
  const pub = (await readFile(`${keyPath}.pub`, 'utf8').catch(() => '')).trim();
  if (!pub) throw new WorklogError(`No public key next to ${keyPath} (${keyPath}.pub).`, 'Create the pair with: ssh-keygen -t ed25519 -N "" -f <path>');

  let home = '';
  await withSessions(
    [target],
    async (session) => {
      home = await session.home();
      const file = `${home}/.ssh/authorized_keys`;
      const existing = (await session.readAbsolute(file))?.toString('utf8') ?? '';
      const lines = existing.split(/\r?\n/).filter((l) => l.trim().length > 0);
      if (lines.some((l) => l.trim() === pub)) {
        log.info(`${file} already holds this key.`);
        return;
      }
      lines.push(pub);
      await session.writeAbsolute(file, Buffer.from(`${lines.join('\n')}\n`), 0o600, 0o700);
      log.success(`Added the key to ${file} (${lines.length} key${lines.length === 1 ? '' : 's'} there now).`);
    },
    'write',
  );

  const check = new SftpSession(name, picked.config, picked.name);
  try {
    await check.connect({ privateKey: keyPath });
    log.success(`The key works: ${check.label} accepted ${keyPath}. Read commands no longer ask for the password.`);
  } finally {
    await check.close();
  }
}

async function lsAction(dir: string | undefined, options: LsOptions): Promise<void> {
  const git = new GitService();
  git.setReadOnly(true);
  const root = await git.ensureRepo();
  const config = await loadConfig(root);
  const name = path.basename(root);
  const rel = dir ? toRepoRelative(dir, root).replace(/^\.$/, '') : '';
  const since = options.since ? Date.parse(`${options.since}T00:00:00`) : null;
  if (options.since && (since === null || Number.isNaN(since))) {
    throw new WorklogError(`Invalid --since "${options.since}" — expected YYYY-MM-DD.`);
  }

  const target: Target = { git, root, config, name, files: [], skipped: [], server: options.server };
  await withSessions([target], async (session) => {
    const entries: RemoteEntry[] = [];
    const walk = async (folder: string, depth: number): Promise<void> => {
      for (const entry of await session.list(folder)) {
        if (entry.type === 'dir' && options.recursive && depth < 12) {
          if (!options.files && (!since || entry.modifyTime >= since)) entries.push(entry);
          await walk(entry.rel, depth + 1);
        } else if (!since || entry.modifyTime >= since) {
          if (!options.files || entry.type === 'file') entries.push(entry);
        }
      }
    };
    await walk(rel, 0);

    if (options.files) {
      for (const e of entries) log.plain(`${name}/${e.rel}`);
      return;
    }
    log.plain('');
    log.plain(chalk.bold(`${name}:${session.remotePath(rel)}  (${session.label})`));
    if (entries.length === 0) {
      log.plain(chalk.dim(since ? '  nothing modified since that day' : '  (empty)'));
      return;
    }
    for (const e of entries) {
      const kind = e.type === 'dir' ? chalk.cyan('dir ') : e.type === 'link' ? chalk.dim('link') : '    ';
      const size = e.type === 'dir' ? '' : String(e.size);
      log.plain(`  ${kind} ${formatTime(e.modifyTime)}  ${size.padStart(9)}  ${options.recursive ? e.rel : e.name}`);
    }
    log.plain(chalk.dim(`  ${entries.length} entr${entries.length === 1 ? 'y' : 'ies'}`));
  });
}

/** What each site calls its servers. Reads the config files only. */
async function serversAction(options: { all?: boolean }): Promise<void> {
  for (const repo of await openRepos(options.all)) {
    const servers = listServers(repo.config);
    log.plain('');
    log.plain(chalk.bold(repo.name));
    if (servers.length === 0) {
      log.plain(chalk.dim('  no server configured'));
      continue;
    }
    const width = Math.max(...servers.map((s) => (s.name ?? '(unnamed)').length));
    for (const s of servers) {
      const name = (s.name ?? '(unnamed)').padEnd(width);
      const where = `${s.config.username}@${s.config.host}:${s.config.remoteRoot ?? '/'}${(s.config.port ?? 22) === 22 ? '' : `  port ${s.config.port}`}`;
      log.plain(`  ${s.isDefault ? chalk.green(name) : name}  ${where}${s.isDefault ? chalk.dim('  (default)') : ''}`);
    }
    if (!servers.some((s) => s.isDefault)) log.plain(chalk.yellow('  no default: every command needs --server <name>'));
  }
}
