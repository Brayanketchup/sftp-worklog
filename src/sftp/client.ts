import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import SftpClient from 'ssh2-sftp-client';
import type { SftpConfig } from '../config/config.js';
import { WorklogError } from '../utils/errors.js';

export interface RemoteEntry {
  /** Path relative to the configured remote root, forward slashes. */
  rel: string;
  name: string;
  type: 'file' | 'dir' | 'link' | 'other';
  size: number;
  /** Milliseconds since the epoch, as the server reports it. */
  modifyTime: number;
}

/**
 * One SFTP connection to one site. Opened for a command, closed when the
 * command is done; nothing stays connected between runs. The password is
 * typed when the connection opens and never written anywhere.
 */
export class SftpSession {
  // The library's default global listeners print to the console whenever a
  // connection ends; a connection that ends is not news here.
  private readonly client = new SftpClient('worklog', {
    error: () => undefined,
    end: () => undefined,
    close: () => undefined,
  });
  private open = false;

  constructor(
    readonly site: string,
    readonly config: SftpConfig,
    /** The server's name in the config ("production"), or null when it has none. */
    readonly server: string | null = null,
  ) {}

  get address(): string {
    return `${this.config.username}@${this.config.host}`;
  }

  /** What messages call this connection: the server's name, then where it is. */
  get label(): string {
    return this.server ? `${this.server} ${this.address}` : this.address;
  }

  remotePath(rel: string): string {
    return path.posix.join(this.config.remoteRoot ?? '/', rel.split(path.sep).join('/'));
  }

  /** The key file named in the config, expanded, or null when none is set. */
  keyPath(): string | null {
    return expandHome(this.config.privateKey);
  }

  /**
   * The password the config stores, inline or as the first line of
   * passwordFile, or null when the person is to type it.
   */
  async storedPassword(): Promise<string | null> {
    if (this.config.password) return this.config.password;
    const file = expandHome(this.config.passwordFile);
    if (!file) return null;
    let text: string;
    try {
      text = await readFile(file, 'utf8');
    } catch {
      throw new WorklogError(
        `${this.site}: the password file ${file} cannot be read.`,
        'Create it with the SFTP password as its only line, or remove "passwordFile" from worklog.config.json to be asked.',
      );
    }
    const first = text.split(/\r?\n/)[0]?.trim() ?? '';
    if (!first) {
      throw new WorklogError(`${this.site}: the password file ${file} is empty.`, 'Put the SFTP password on its first line.');
    }
    return first;
  }

  async connect(credential: { password: string } | { privateKey: string }): Promise<void> {
    let auth: { password: string } | { privateKey: Buffer };
    if ('password' in credential) {
      auth = { password: credential.password };
    } else {
      try {
        auth = { privateKey: await readFile(credential.privateKey) };
      } catch {
        throw new WorklogError(
          `${this.label}: cannot read the private key ${credential.privateKey}.`,
          'Fix "privateKey" in worklog.config.json, or remove it to be asked for the password.',
        );
      }
    }
    try {
      await this.client.connect({
        host: this.config.host,
        port: this.config.port ?? 22,
        username: this.config.username,
        ...auth,
        readyTimeout: 20_000,
        retries: 0,
      });
      this.open = true;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (/authentication|auth/i.test(message)) {
        throw new WorklogError(
          'password' in credential
            ? `${this.label}: the server rejected the password.`
            : `${this.label}: the server rejected the key ${credential.privateKey}.`,
          'password' in credential
            ? 'Check the username in worklog.config.json ("sftp") and try again.'
            : 'Its public half must be in the account\'s authorized_keys on the server; until then read commands ask for the password.',
        );
      }
      throw new WorklogError(`${this.label}: could not connect — ${message}`);
    }
    // A wrong remote root would make every file look missing; say so once.
    const root = this.config.remoteRoot ?? '/';
    const exists = await this.client.exists(root).catch(() => false);
    if (!exists) {
      await this.close();
      throw new WorklogError(
        `${this.label}: the folder ${root} does not exist on the server.`,
        `Fix "remoteRoot" in ${this.site}/worklog.config.json (the account may be chrooted: try "/${this.site}").`,
      );
    }
  }

  async close(): Promise<void> {
    if (!this.open) return;
    this.open = false;
    try {
      await this.client.end();
    } catch {
      // Closing is best-effort; the command's work is already done.
    }
  }

  /** Size, modified time and permission bits, or null when the path does not exist. */
  async stat(rel: string): Promise<{ size: number; modifyTime: number; isFile: boolean; mode: number } | null> {
    try {
      const s = await this.client.stat(this.remotePath(rel));
      return { size: s.size, modifyTime: s.modifyTime, isFile: s.isFile, mode: s.mode & 0o7777 };
    } catch (err) {
      if (isMissing(err)) return null;
      throw rethrow(this.label, rel, err);
    }
  }

  /** The remote file's bytes. */
  async read(rel: string): Promise<Buffer> {
    try {
      const out = await this.client.get(this.remotePath(rel));
      return Buffer.isBuffer(out) ? out : Buffer.from(String(out));
    } catch (err) {
      throw rethrow(this.label, rel, err);
    }
  }

  /**
   * Write bytes to the remote path with the given permission bits, creating
   * missing parent folders. The mode is not optional: ssh2's write stream
   * runs fchmod with its own default (0666) right after opening the file,
   * so a put without a mode strips the execute bit from a CGI and leaves
   * the file writable by everyone. The caller passes the mode the file had.
   */
  async write(rel: string, content: Buffer, mode: number): Promise<void> {
    const remote = this.remotePath(rel);
    try {
      const dir = path.posix.dirname(remote);
      if (!(await this.client.exists(dir))) await this.client.mkdir(dir, true);
      await this.client.put(content, remote, { writeStreamOptions: { mode } });
    } catch (err) {
      throw rethrow(this.label, rel, err);
    }
  }

  /** The account's home folder (where the connection starts). */
  async home(): Promise<string> {
    try {
      return await this.client.realPath('.');
    } catch (err) {
      throw rethrow(this.label, '.', err);
    }
  }

  /** Read an absolute remote path, or null when it does not exist. */
  async readAbsolute(remote: string): Promise<Buffer | null> {
    try {
      const out = await this.client.get(remote);
      return Buffer.isBuffer(out) ? out : Buffer.from(String(out));
    } catch (err) {
      if (isMissing(err)) return null;
      throw rethrow(this.label, remote, err);
    }
  }

  /** Write an absolute remote path with the given mode, creating the folder. */
  async writeAbsolute(remote: string, content: Buffer, mode: number, dirMode: number): Promise<void> {
    try {
      const dir = path.posix.dirname(remote);
      if (!(await this.client.exists(dir))) {
        await this.client.mkdir(dir, true);
        await this.client.chmod(dir, dirMode);
      }
      await this.client.put(content, remote, { writeStreamOptions: { mode } });
      await this.client.chmod(remote, mode);
    } catch (err) {
      throw rethrow(this.label, remote, err);
    }
  }

  /** Entries of a remote folder, folders first, then by name. */
  async list(rel: string): Promise<RemoteEntry[]> {
    let rows;
    try {
      rows = await this.client.list(this.remotePath(rel));
    } catch (err) {
      if (isMissing(err)) {
        throw new WorklogError(`${this.label}: no such folder on the server: ${rel || '/'}`);
      }
      throw rethrow(this.label, rel, err);
    }
    const base = rel.split(path.sep).join('/').replace(/\/+$/, '');
    return rows
      .map((r) => ({
        rel: base ? `${base}/${r.name}` : r.name,
        name: r.name,
        type: r.type === 'd' ? 'dir' : r.type === '-' ? 'file' : r.type === 'l' ? 'link' : 'other',
        size: r.size,
        modifyTime: r.modifyTime,
      }))
      .sort((a, b) => Number(b.type === 'dir') - Number(a.type === 'dir') || a.name.localeCompare(b.name)) as RemoteEntry[];
  }
}

function expandHome(raw: string | undefined): string | null {
  const value = raw?.trim();
  if (!value) return null;
  return value.startsWith('~') ? path.join(os.homedir(), value.slice(1)) : value;
}

function isMissing(err: unknown): boolean {
  const e = err as { code?: unknown; message?: string };
  return e?.code === 2 || e?.code === 'ENOENT' || /no such file/i.test(e?.message ?? '');
}

function rethrow(label: string, rel: string, err: unknown): WorklogError {
  if (err instanceof WorklogError) return err;
  const message = err instanceof Error ? err.message : String(err);
  return new WorklogError(`${label}: ${rel}: ${message}`);
}

/**
 * True when a person is at the keyboard. Only the input has to be a terminal:
 * the output may be going through `Tee-Object` into a log that someone else
 * reads afterwards, and the password is still typed by the person.
 */
export function hasTerminal(): boolean {
  return Boolean(process.stdin.isTTY);
}

/** Refuse to run where nobody can type the password. */
export function requireTerminal(what: string): void {
  if (!process.stdin.isTTY) {
    throw new WorklogError(
      `${what} needs an interactive terminal to ask for the SFTP password.`,
      'Run it directly in a terminal window, not through a pipe or a script.',
    );
  }
}

/** Ask for a password with the echo turned off. */
export function promptPassword(question: string): Promise<string> {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    const raw = rl as unknown as { _writeToOutput: (s: string) => void };
    const original = raw._writeToOutput.bind(rl);
    let muted = false;
    raw._writeToOutput = (s: string) => {
      if (!muted) original(s);
    };
    rl.question(question, (answer) => {
      muted = false;
      process.stdout.write('\n');
      rl.close();
      resolve(answer);
    });
    muted = true;
  });
}

/** A yes/no question; anything but y/yes is no. */
export function confirm(question: string): Promise<boolean> {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question(`${question} [y/N] `, (answer) => {
      rl.close();
      resolve(/^y(es)?$/i.test(answer.trim()));
    });
  });
}

/**
 * Passwords typed during one run, keyed by user@host, so two sites on the
 * same account ask once. Lives only in memory for the length of the command.
 */
export class PasswordCache {
  private readonly typed = new Map<string, string>();

  async forSession(session: SftpSession): Promise<string> {
    const known = this.typed.get(session.label);
    if (known !== undefined) return known;
    requireTerminal('This command');
    const password = await promptPassword(`Password for ${session.label} (${session.site}): `);
    if (!password) throw new WorklogError('No password typed; nothing was sent.');
    this.typed.set(session.label, password);
    return password;
  }

  forget(session: SftpSession): void {
    this.typed.delete(session.label);
  }
}

export function formatTime(ms: number | null | undefined): string {
  if (!ms) return '—';
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}
