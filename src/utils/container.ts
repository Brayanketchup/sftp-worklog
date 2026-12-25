import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';

const ALL_COMMANDS = new Set(['pull', 'report', 'files', 'log', 'today', 'status']);
const PATH_COMMANDS = new Set(['sync', 'commit', 'discard', 'review', 'verify', 'upload', 'download', 'sftp']);
/** Path commands that, given no path from the container, mean every repository. */
const ALL_WHEN_NO_PATH = new Set(['review', 'verify', 'upload']);

/**
 * Let the CLI run from the folder that holds the site repositories (one repo
 * per website) as if it were run inside one of them: read-only commands and
 * `pull` cover every repository, and a command that names files runs in the
 * repository their first folder names, with that prefix stripped. Inside a
 * repository nothing changes.
 */
export function routeFromContainer(argv: string[]): string[] {
  const cwd = process.cwd();
  if (existsSync(path.join(cwd, '.git'))) return argv;
  let repos: string[];
  try {
    repos = readdirSync(cwd, { withFileTypes: true })
      .filter(
        (d) =>
          d.isDirectory() &&
          existsSync(path.join(cwd, d.name, '.git')) &&
          existsSync(path.join(cwd, d.name, 'worklog.config.json')),
      )
      .map((d) => d.name);
  } catch {
    return argv;
  }
  if (repos.length === 0) return argv;

  const cmd = argv[2];
  const rest = argv.slice(3);

  if (cmd && ALL_COMMANDS.has(cmd)) {
    process.chdir(path.join(cwd, repos[0]!));
    return rest.includes('--all') ? argv : [...argv.slice(0, 3), '--all', ...rest];
  }

  if (cmd && PATH_COMMANDS.has(cmd)) {
    const repoOf = (arg: string): string | null => {
      if (arg.startsWith('-')) return null;
      const rel = path.isAbsolute(arg) ? path.relative(cwd, arg) : arg;
      const first = rel.split(/[\\/]/)[0] ?? '';
      return repos.includes(first) ? first : null;
    };
    // The value after --server is a server's name, even when a site folder has the same one.
    const isServerName = (i: number): boolean => rest[i - 1] === '--server';
    const targets = new Set(rest.filter((_, i) => !isServerName(i)).map(repoOf).filter((r): r is string => r !== null));
    if (targets.size === 0) {
      // `review`/`verify`/`upload` with no path from the container mean every repository.
      if (ALL_WHEN_NO_PATH.has(cmd)) {
        process.chdir(path.join(cwd, repos[0]!));
        return rest.includes('--all') ? argv : [...argv.slice(0, 3), '--all', ...rest];
      }
      // `sftp servers` from the container lists every repository's servers.
      if (cmd === 'sftp' && rest[0] === 'servers') {
        process.chdir(path.join(cwd, repos[0]!));
        return rest.includes('--all') ? argv : [...argv, '--all'];
      }
      return argv;
    }
    if (targets.size > 1) {
      console.error(
        `x The paths name more than one repository (${[...targets].join(', ')}). Run the command once per repository.`,
      );
      process.exit(1);
    }
    const repo = [...targets][0]!;
    const rewritten = rest.map((arg, i) => {
      if (isServerName(i)) return arg;
      if (repoOf(arg) !== repo) {
        // A relative path outside the repository (a drop folder next to it)
        // must still point at the same place after the directory change.
        return !arg.startsWith('-') && !path.isAbsolute(arg) && existsSync(path.join(cwd, arg))
          ? path.join(cwd, arg)
          : arg;
      }
      const rel = path.isAbsolute(arg) ? path.relative(cwd, arg) : arg;
      return rel.split(/[\\/]/).slice(1).join('/') || '.';
    });
    process.chdir(path.join(cwd, repo));
    return [...argv.slice(0, 3), ...rewritten];
  }
  return argv;
}
