import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { WorklogError } from '../utils/errors.js';

/** How to reach one of the site's SFTP servers. */
export interface SftpConfig {
  /** A name for the server ("production"). Under `servers` the key is the name. */
  name?: string;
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
  /**
   * The site's SFTP servers by name, for verify/upload/download/sftp ls/cat:
   * `"servers": { "production": { host, … }, "staging": { host, … } }`. A command
   * picks one with `--server <name>`, otherwise `defaultServer`.
   */
  servers?: Record<string, SftpConfig>;
  /** The server the commands use when `--server` is not given. */
  defaultServer?: string;
  /** One server, the older form; `sftp.name` names it. Counts as one more entry of `servers`. */
  sftp?: SftpConfig;
}

export interface NamedServer {
  /** Null only for an `sftp` block that carries no name. */
  name: string | null;
  config: SftpConfig;
  isDefault: boolean;
}

/** Every server the config names, with the one a bare command would use marked. */
export function listServers(config: WorklogConfig): NamedServer[] {
  const found: Array<{ name: string | null; config: SftpConfig }> = [];
  for (const [name, cfg] of Object.entries(config.servers ?? {})) found.push({ name, config: cfg });
  if (config.sftp) found.push({ name: config.sftp.name?.trim() || null, config: config.sftp });
  const wanted = config.defaultServer?.trim().toLowerCase();
  return found.map((s) => ({
    ...s,
    isDefault: wanted ? s.name?.toLowerCase() === wanted : found.length === 1,
  }));
}

/**
 * The server a command talks to: the one named, else the default. With more
 * than one server and no default the command stops rather than guess, since
 * the next thing it does may be an upload.
 */
export function resolveServer(config: WorklogConfig, wanted: string | undefined, site: string, repoRoot: string): NamedServer {
  const servers = listServers(config);
  const file = join(repoRoot, CONFIG_FILENAME);
  const names = servers.map((s) => s.name ?? '(unnamed)').join(', ');
  if (servers.length === 0) {
    throw new WorklogError(
      `${site}: no SFTP server configured.`,
      `Add to ${file}:  "servers": { "<name>": { "host": "…", "username": "…", "port": 22, "remoteRoot": "/" } }`,
    );
  }
  let picked: NamedServer | undefined;
  if (wanted) {
    picked = servers.find((s) => s.name?.toLowerCase() === wanted.trim().toLowerCase());
    if (!picked) throw new WorklogError(`${site}: no server named "${wanted}".`, `Configured in ${file}: ${names}`);
  } else {
    picked = servers.find((s) => s.isDefault);
    if (!picked) {
      throw new WorklogError(
        config.defaultServer
          ? `${site}: "defaultServer" is "${config.defaultServer}", which is not one of its servers (${names}).`
          : `${site}: more than one server is configured (${names}) and none is the default.`,
        `Say which with --server <name>, or set "defaultServer" in ${file}.`,
      );
    }
  }
  if (!picked.config.host || !picked.config.username) {
    throw new WorklogError(`${site}: the server ${picked.name ?? ''} needs "host" and "username".`, `Fix it in ${file}.`);
  }
  return picked;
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
