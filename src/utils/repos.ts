import { access, readdir } from 'node:fs/promises';
import path from 'node:path';

/**
 * The repositories a `--all` run covers: every folder next to this one that
 * is a git repository with its own worklog.config.json. One site per folder,
 * all under the same parent, is the layout this tool is used with.
 */
export async function siblingRepos(root: string): Promise<string[]> {
  const parent = path.dirname(root);
  const repos: string[] = [];
  for (const entry of await readdir(parent, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(parent, entry.name);
    try {
      await access(path.join(dir, '.git'));
      await access(path.join(dir, 'worklog.config.json'));
      repos.push(dir);
    } catch {
      // not a worklog repository
    }
  }
  return repos.sort((a, b) => a.localeCompare(b));
}
