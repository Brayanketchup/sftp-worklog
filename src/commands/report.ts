import { spawn } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Command } from 'commander';
import chalk from 'chalk';
import { loadConfig, type WorklogConfig } from '../config/config.js';
import { GitService } from '../git/repo.js';
import { buildReport } from '../report/generator.js';
import { resolveSpec } from '../report/spec.js';
import { renderJson } from '../report/render/json.js';
import { renderMarkdown } from '../report/render/markdown.js';
import { renderStandup } from '../report/render/standup.js';
import { renderTerminal } from '../report/render/terminal.js';
import { fullPath, type RenderOptions } from '../report/render/shared.js';
import type { ReportData, UncommittedFile } from '../types/index.js';
import { todayISO } from '../utils/dates.js';
import { WorklogError } from '../utils/errors.js';
import { log, runAction } from '../utils/logger.js';
import { siblingRepos } from '../utils/repos.js';

export interface ReportOptions {
  date?: string;
  since?: string;
  until?: string;
  last?: string;
  commit?: string;
  stats?: boolean;
  code?: boolean;
  context?: string;
  maxLines?: string;
  maxFileLines?: string;
  only?: string;
  group?: string;
  format?: string;
  markdown?: boolean;
  output?: string;
  all?: boolean;
  copy?: boolean;
  full?: boolean;
}

const FORMATS = ['terminal', 'markdown', 'json', 'standup'];

export function registerReportCommand(program: Command): void {
  program
    .command('report')
    .description("The paths you changed today (or in a range), one per line; --full for the whole report")
    .option('-d, --date <date>', 'a single day, YYYY-MM-DD (defaults to today)')
    .option('--since <date>', 'start of a range, YYYY-MM-DD')
    .option('--until <date>', 'end of a range, YYYY-MM-DD (defaults to today)')
    .option('--last <days>', 'the last N days, ending today')
    .option('--commit <ref>', 'one specific commit')
    .option('--stats', 'show the +N -M line counts next to each file')
    .option('--code', 'show the actual changed lines')
    .option('--context <n>', 'lines of context around each change (default 3)')
    .option('--max-lines <n>', 'total diff lines to print (default 400)')
    .option('--max-file-lines <n>', 'diff lines per file (default 80)')
    .option('--only <text>', 'with --code, only files whose path contains this text')
    .option('--group <mode>', 'group files by dir or none (default dir)')
    .option('--full', 'the whole report: commits, files, production imports, summary')
    .option('--format <fmt>', 'with --full: terminal, markdown, json or standup')
    .option('--markdown', 'alias for --format markdown')
    .option('--copy', 'put the path list on the clipboard, one path per line')
    .option('-o, --output <file>', 'write the full report to a file (.md, .txt or .json)')
    .option('--all', 'every sibling repository (folders next to this one with a worklog.config.json)')
    .action(runAction(reportAction));
}

/**
 * The repositories a command runs in: this one, or with --all every sibling
 * that worklog manages. Each comes back opened read-only with its own config.
 */
export async function openRepos(
  all: boolean | undefined,
): Promise<Array<{ git: GitService; root: string; config: WorklogConfig; name: string }>> {
  const roots = all ? await siblingRepos(await new GitService().ensureRepo()) : [process.cwd()];
  const repos = [];
  for (const dir of roots) {
    const git = new GitService(dir);
    git.setReadOnly(true);
    const root = await git.ensureRepo();
    repos.push({ git, root, config: await loadConfig(root), name: path.basename(root) });
  }
  return repos;
}

/** Shared by report/files/log: build the data for whatever range was asked for. */
export async function loadReport(
  options: ReportOptions,
  config: WorklogConfig,
  git: GitService,
  filesOnly = false,
): Promise<ReportData> {
  const spec = resolveSpec(options);
  const code = options.code
    ? {
        context: intOption(options.context, config.diffContext, '--context'),
        maxFileLines: intOption(options.maxFileLines, config.diffMaxFileLines, '--max-file-lines'),
        maxLines: intOption(options.maxLines, config.diffMaxLines, '--max-lines'),
        only: options.only,
      }
    : undefined;
  const data = await buildReport(git, config, spec, { code, filesOnly });
  // The working tree only says what is pending right now, so its edits are
  // listed under a range that reaches today and nowhere else.
  if (spec.kind !== 'commit' && (spec.until ?? '') >= todayISO()) {
    data.uncommitted = await uncommittedFiles(git);
  }
  return data;
}

/** Working-tree changes that no commit holds yet, with their line counts. */
async function uncommittedFiles(git: GitService): Promise<UncommittedFile[]> {
  const entries = await git.statusEntries();
  if (entries.length === 0) return [];
  const stats = new Map((await git.numstatAgainst('HEAD')).map((f) => [f.path, f]));
  return entries
    .map((entry) => {
      const stat = stats.get(entry.path);
      return {
        path: entry.path,
        state: entry.state,
        insertions: stat?.insertions ?? null,
        deletions: stat?.deletions ?? null,
        binary: Boolean(stat?.binary),
      };
    })
    .sort((a, b) => a.path.localeCompare(b.path));
}

export interface RemoteDiff {
  /** The remote branch compared against (origin/master), or null when the repository has none. */
  upstream: string | null;
  /** Paths whose working-tree copy is not what the remote holds, deletions left out. */
  paths: string[];
  /** Files the remote has that the working tree no longer does. */
  deleted: number;
  /** Commits on the remote that work has not merged yet. */
  behind: number;
}

/**
 * What a pull request would still have to carry: every tracked file whose
 * working-tree copy differs from the remote's default branch, whether the
 * change was committed today, last week, or not at all. The comparison is
 * against the last remote commit work already contains, so a commit the remote
 * received since the last pull is counted in `behind`, not listed as yours.
 * Reads the tracking ref as it stands: `worklog pull` is what refreshes it.
 */
export async function remoteDiff(git: GitService, config: WorklogConfig): Promise<RemoteDiff> {
  const none: RemoteDiff = { upstream: null, paths: [], deleted: 0, behind: 0 };
  if (!(await git.hasRemote(config.remote))) return none;
  const upstream = await git.remoteHead(config.remote);
  if (!upstream) return none;
  const base = await git.mergeBase(upstream, 'HEAD');
  if (!base) return { ...none, upstream };
  const rows = await git.namesDifferingFrom(base);
  return {
    upstream,
    paths: rows.filter((r) => r.status !== 'D').map((r) => r.path).sort((a, b) => a.localeCompare(b)),
    deleted: rows.filter((r) => r.status === 'D').length,
    behind: await git.commitsAhead('HEAD', upstream),
  };
}

/** Does the range end today? Only then does the working tree belong in the report. */
function reachesToday(options: ReportOptions): boolean {
  const spec = resolveSpec(options);
  return spec.kind !== 'commit' && (spec.until ?? '') >= todayISO();
}

export function renderOptions(options: ReportOptions): RenderOptions {
  const group = options.group ?? 'dir';
  if (!['dir', 'day', 'none'].includes(group)) {
    throw new WorklogError(`Unknown --group "${group}".`, 'Use dir or none.');
  }
  return {
    stats: Boolean(options.stats),
    code: Boolean(options.code),
    group: group as RenderOptions['group'],
  };
}

/** Flags that only mean something on the full report switch it on. */
function wantsFull(options: ReportOptions): boolean {
  return Boolean(
    options.full ||
      options.stats ||
      options.code ||
      options.format ||
      options.markdown ||
      options.output ||
      options.group,
  );
}

async function reportAction(options: ReportOptions): Promise<void> {
  if (wantsFull(options)) {
    await fullReport(options);
    return;
  }
  await pathList(options);
}

/**
 * The default: every changed path across every repository, one per line,
 * nothing else on the line. The repository folder comes first, so a line
 * reads `example.com/app/profile.cgi`, and the list is sorted by it:
 * all sites together, ordered by name. Committed paths print blue, the
 * working-tree edits below them red; selecting the block and pasting into a
 * spreadsheet fills one column, one path per row.
 */
async function pathList(options: ReportOptions): Promise<void> {
  const repos = await openRepos(options.all);
  const committed: string[] = [];
  const pending: string[] = [];
  const offRemote: string[] = [];
  const behind: string[] = [];
  const withRemote = reachesToday(options);
  for (const { git, config, name } of repos) {
    const data = await loadReport(options, config, git, true);
    const listed = new Set<string>();
    for (const file of data.filesModified) {
      committed.push(fullPath(data, file.path));
      listed.add(file.path);
    }
    for (const file of data.uncommitted) {
      if (file.state === 'deleted') continue;
      pending.push(fullPath(data, file.path));
      listed.add(file.path);
    }
    if (!withRemote) continue;
    const gh = await remoteDiff(git, config);
    for (const p of gh.paths) if (!listed.has(p)) offRemote.push(fullPath(data, p));
    if (gh.behind > 0) behind.push(`${name} +${gh.behind}`);
  }
  committed.sort((a, b) => a.localeCompare(b));
  pending.sort((a, b) => a.localeCompare(b));
  offRemote.sort((a, b) => a.localeCompare(b));

  for (const line of committed) log.plain(chalk.blueBright(line));
  for (const line of pending) log.plain(chalk.red(line));
  for (const line of offRemote) log.plain(chalk.yellow(line));

  const all = [...committed, ...pending, ...offRemote];
  if (all.length === 0) {
    log.dim(`No changed files for ${resolveSpec(options).label}.`);
  } else {
    if (options.copy) await copyToClipboard(`${all.join('\r\n')}\r\n`);
    const parts = [chalk.blueBright(`${committed.length} committed`)];
    if (pending.length > 0) parts.push(chalk.red(`${pending.length} not committed`));
    if (offRemote.length > 0) {
      parts.push(chalk.yellow(`${offRemote.length} from earlier days, still not in the remote`));
    }
    if (options.copy) parts.push(`${all.length} path${all.length === 1 ? '' : 's'} copied`);
    log.dim(`  ${parts.join(' · ')} · whole report: worklog report --full`);
  }
  if (behind.length > 0) {
    log.plain(chalk.yellow(`  ! The remote has commits work lacks (${behind.join(', ')}): run worklog pull`));
  }
}

async function fullReport(options: ReportOptions): Promise<void> {
  const repos = await openRepos(options.all);
  const opts = renderOptions(options);
  const format = resolveFormat(options);
  const sections: string[] = [];
  const paths: string[] = [];
  const idle: string[] = [];
  const offRemote: string[] = [];
  const withRemote = reachesToday(options);
  let pending = 0;

  for (const { git, config, name } of repos) {
    const data = await loadReport(options, config, git);
    pending += data.uncommitted.length;
    if (withRemote) {
      const gh = await remoteDiff(git, config);
      for (const p of gh.paths) offRemote.push(fullPath(data, p));
    }
    for (const file of data.filesModified) paths.push(fullPath(data, file.path));
    for (const file of data.uncommitted) {
      if (file.state !== 'deleted') paths.push(fullPath(data, file.path));
    }
    // With --all, a repository with nothing in the range is one line, not a
    // whole empty report. Edits that were never committed count as activity:
    // without that, an afternoon of work looks like "none".
    if (
      options.all &&
      data.devCommits.length === 0 &&
      data.productionImports.length === 0 &&
      data.uncommitted.length === 0
    ) {
      idle.push(name);
      continue;
    }

    const render = (fmt: string): string =>
      fmt === 'markdown'
        ? renderMarkdown(data, opts)
        : fmt === 'json'
          ? renderJson(data, opts)
          : fmt === 'standup'
            ? renderStandup(data)
            : renderTerminal(data, opts);

    if (options.output) {
      const body = render(format === 'terminal' ? 'markdown' : format);
      sections.push(options.all ? `# ${name}\n\n${body}` : body);
      continue;
    }
    if (options.all) log.heading(`▶ ${name}`);
    log.plain(render(format));
  }

  if (options.output) {
    const first = repos[0]!;
    const target = await safeOutputPath(options.output, first.root, first.git);
    await writeFile(target, sections.join('\n\n'), 'utf8');
    log.success(`Report written to ${target}${options.all ? ` (${sections.length} repositor${sections.length === 1 ? 'y' : 'ies'})` : ''}`);
  } else if (options.all && idle.length > 0) {
    log.plain(
      idle.length === repos.length
        ? `Nothing in this range in any of the ${repos.length} repositories.`
        : `Nothing in this range: ${idle.join(', ')}.`,
    );
  }

  if (options.copy) {
    if (paths.length === 0) {
      log.warn('Nothing to copy: no changed files in this range.');
    } else {
      paths.sort((a, b) => a.localeCompare(b));
      await copyToClipboard(`${paths.join('\r\n')}\r\n`);
      log.success(`${paths.length} path${paths.length === 1 ? '' : 's'} copied, one per line.`);
    }
  }

  if (offRemote.length > 0 && format !== 'json' && !options.output) {
    offRemote.sort((a, b) => a.localeCompare(b));
    log.plain('');
    log.plain(chalk.yellow(`Not in the remote (${offRemote.length}), committed or not, any day:`));
    for (const line of offRemote) log.plain(chalk.yellow(`  ${line}`));
  }

  if (pending > 0 && format !== 'json' && !options.output) {
    log.plain('');
    log.plain(
      chalk.red(`! ${pending} file${pending === 1 ? '' : 's'} edited but not committed`) +
        chalk.dim(' — listed in red above. Record them with: worklog commit <files> -m "..."'),
    );
  }
}

/**
 * Put text on the system clipboard with whatever the platform ships:
 * clip.exe on Windows, pbcopy on macOS, wl-copy, xclip or xsel on Linux.
 */
async function copyToClipboard(text: string): Promise<void> {
  const candidates: Array<[string, string[]]> =
    process.platform === 'win32'
      ? [['clip', []]]
      : process.platform === 'darwin'
        ? [['pbcopy', []]]
        : [
            ['wl-copy', []],
            ['xclip', ['-selection', 'clipboard']],
            ['xsel', ['--clipboard', '--input']],
          ];
  let lastError: Error | null = null;
  for (const [cmd, args] of candidates) {
    try {
      await new Promise<void>((resolve, reject) => {
        const child = spawn(cmd, args, { stdio: ['pipe', 'ignore', 'ignore'] });
        child.on('error', reject);
        child.on('close', (code) =>
          code === 0 ? resolve() : reject(new Error(`${cmd} exited ${code}`)),
        );
        child.stdin.on('error', reject);
        child.stdin.end(text);
      });
      return;
    } catch (err) {
      lastError = err instanceof Error ? err : new Error(String(err));
    }
  }
  throw new WorklogError(
    `Could not reach the clipboard${lastError ? ` (${lastError.message})` : ''}.`,
    'Select the printed list and copy it by hand.',
  );
}

function resolveFormat(options: ReportOptions): string {
  if (options.format) {
    if (!FORMATS.includes(options.format)) {
      throw new WorklogError(
        `Unknown --format "${options.format}".`,
        'Use terminal, markdown, json or standup.',
      );
    }
    return options.format;
  }
  if (options.markdown) return 'markdown';
  if (options.output) return 'markdown';
  return 'terminal';
}

function intOption(raw: string | undefined, fallback: number, flag: string): number {
  if (raw === undefined) return fallback;
  const value = Number.parseInt(raw, 10);
  if (!Number.isFinite(value) || value < 0) {
    throw new WorklogError(`${flag} needs a non-negative number, got "${raw}".`);
  }
  return value;
}

/**
 * Decide where a report may be written.
 *
 * The working tree of these repositories *is* the deployment payload, so a
 * report accidentally written over a source file would be uploaded to the
 * server. A tracked file is therefore never a valid target, with no override.
 */
async function safeOutputPath(output: string, root: string, git: GitService): Promise<string> {
  const target = path.resolve(process.cwd(), output);
  const ext = path.extname(target).toLowerCase();
  if (!['.md', '.txt', '.json'].includes(ext)) {
    throw new WorklogError(
      `Refusing to write a report to "${output}".`,
      'Use a .md, .txt or .json file name.',
    );
  }

  const rel = path.relative(root, target).split(path.sep).join('/');
  const insideRepo = !rel.startsWith('..') && !path.isAbsolute(rel);

  // The one hard rule: never write over a file git is tracking. This working
  // tree is the deploy payload, so a report landing on a source file would be
  // uploaded to the server. There is no --force for this.
  if (insideRepo && (await git.isTracked(rel))) {
    throw new WorklogError(
      `${rel} is a tracked file in this repository.`,
      'Reports must never overwrite source: this working tree is what gets deployed.',
    );
  }

  // Writing an untracked report inside the repo is allowed — a reports/ folder
  // in the repo is a documented habit — but it is worth saying out loud, since
  // an untracked file here can still be swept up by "worklog commit --all".
  if (insideRepo) {
    log.warn(`${rel} is inside the repository; it could be committed by "commit --all".`);
  }

  return target;
}
