import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { WorklogError } from '../utils/errors.js';

/** How to reach the site's SFTP server. The password is never stored. */
export interface SftpConfig {
  host: string;
  username: string;
  /** Default 22. */
  port?: number;
  /** Folder on the server that the repository root maps to. Default "/". */
  remoteRoot?: string;
  /**
   * Path to a private key the READ commands (verify, download, sftp ls) may
   * use instead of asking for the password. `upload` never uses it: writing
   * to the live site always goes through a password typed by a person.
   */
  privateKey?: string;
  /**
   * A file whose first line is the SFTP password (e.g. "~/.worklog/<any-name>"),
   * so the commands do not ask for it. Keep it outside the repositories.
   */
  passwordFile?: string;
  /** The password itself. Prefer passwordFile. */
  password?: string;
}

export interface WorklogConfig {
  /** Branch that mirrors the server state (SFTP snapshots). */
  mainBranch: string;
  /** Branch that holds your own development commits. */
  workBranch: string;
  /** Remote whose default branch `worklog pull` brings into the snapshot branch. */
  remote: string;
  /** Subject prefix used for production import commits. */
  syncCommitPrefix: string;
  /** Refuse a batch larger than this unless --yes is passed. */
  syncBatchLimit: number;
  /** Default drop folder for `worklog sync --from` (repo-relative or absolute). */
  syncIncomingDir: string;
  /**
   * A snapshot whose subject continues with this after the prefix is a
   * one-time bulk import (e.g. `-m "initial dump"`). Reports count it but do
   * not list its files as production imports.
   */
  syncBaselineMarker: string;
  /**
   * Hashes (7+ characters) of commits on the work branch that only hold
   * server downloads committed by mistake as development. Reports leave them
   * out of your work and count them in the footer; history is not rewritten.
   */
  excludeCommits: string[];
  /** Minutes of silence that separate two bursts of commits in a report. */
  sessionGapMinutes: number;
  /** Diff budgets for `worklog report --code`. */
  diffContext: number;
  diffMaxFileLines: number;
  diffMaxLines: number;
  /** SFTP server for verify/upload/download/sftp ls. Absent = those commands refuse. */
  sftp?: SftpConfig;
}

export const DEFAULT_CONFIG: WorklogConfig = {
  mainBranch: 'main',
  workBranch: 'work',
  remote: 'origin',
  syncCommitPrefix: 'SFTP sync:',
  syncBatchLimit: 50,
  syncIncomingDir: '.worklog/incoming',
  syncBaselineMarker: 'initial dump',
  excludeCommits: [],
  sessionGapMinutes: 90,
  diffContext: 3,
  diffMaxFileLines: 80,
  diffMaxLines: 400,
};

const CONFIG_FILENAME = 'worklog.config.json';

/**
 * Load worklog.config.json from the repository root, falling back to
 * defaults for any missing key. A missing file is fine; a broken one is not.
 */
export async function loadConfig(repoRoot: string): Promise<WorklogConfig> {
  const configPath = join(repoRoot, CONFIG_FILENAME);
  let raw: string;
  try {
    raw = await readFile(configPath, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return { ...DEFAULT_CONFIG };
    }
    throw err;
  }
  try {
    const parsed = JSON.parse(raw) as Partial<WorklogConfig>;
    return { ...DEFAULT_CONFIG, ...parsed };
  } catch (err) {
    throw new WorklogError(
      `Could not parse ${CONFIG_FILENAME}: ${(err as Error).message}`,
      `Fix or delete ${configPath}`,
    );
  }
}
