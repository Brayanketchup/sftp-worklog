import type { AreaGroup, FileChange, ReportData, UncommittedFile } from '../../types/index.js';
import { ROOT_KEY } from '../group.js';

export interface RenderOptions {
  /** Show the +N -M counts next to each file. Hidden unless asked for. */
  stats: boolean;
  /** Include the actual changed lines. */
  code: boolean;
  /** Group files by directory rather than listing them flat. */
  group: 'dir' | 'day' | 'none';
}

export const DEFAULT_RENDER: RenderOptions = { stats: false, code: false, group: 'dir' };

/** A group heading: the real directory with a trailing slash, so it reads as a path. */
export function areaLabel(area: AreaGroup): string {
  return area.key === ROOT_KEY ? area.key : `${area.key}/`;
}

/**
 * A path as it is pasted elsewhere: repository folder first. In the
 * one-repo-per-site layout that folder is the site's domain, so the line
 * reads `example.com/app/profile.cgi` — the server and the file in one.
 */
export function fullPath(data: ReportData, filePath: string): string {
  return data.repository ? `${data.repository}/${filePath}` : filePath;
}

/** Short word for an uncommitted file's state, for the list and the TSV. */
export function uncommittedState(file: UncommittedFile): string {
  switch (file.state) {
    case 'untracked':
      return 'new';
    case 'deleted':
      return 'deleted';
    case 'conflicted':
      return 'conflicted';
    default:
      return 'edited';
  }
}

export function lineStats(file: FileChange | UncommittedFile): string {
  if (file.binary) return 'binary';
  return `+${file.insertions ?? 0} -${file.deletions ?? 0}`;
}

/** The note that tells the reader how to see what is being withheld. */
export function statsHint(opts: RenderOptions): string | null {
  return opts.stats ? null : 'line counts hidden — rerun with --stats';
}

export function excludedNote(data: ReportData): string {
  const parts: string[] = [];
  parts.push(`${data.excluded.merges} merge commit${data.excluded.merges === 1 ? '' : 's'}`);
  parts.push(`${data.excluded.sync} sync commit${data.excluded.sync === 1 ? '' : 's'}`);
  const { commits, files } = data.excluded.baseline;
  if (commits > 0) {
    parts.push(
      `${commits} initial dump${commits === 1 ? '' : 's'} (${files} file${files === 1 ? '' : 's'}, not listed)`,
    );
  }
  const misfiled = data.excluded.misfiled;
  if (misfiled && misfiled.commits > 0) {
    parts.push(
      `${misfiled.commits} misfiled download commit${misfiled.commits === 1 ? '' : 's'} (${misfiled.files} file${misfiled.files === 1 ? '' : 's'}, excludeCommits)`,
    );
  }
  return `excluded: ${parts.join(', ')}`;
}

export function burstSummary(data: ReportData): string | null {
  if (data.bursts.length === 0) return null;
  const first = data.bursts[0]!;
  const last = data.bursts[data.bursts.length - 1]!;
  const count = data.devCommits.length;
  return `${count} commit${count === 1 ? '' : 's'} · first ${time(first.firstCommitAt)}, last ${time(
    last.lastCommitAt,
  )} · ${data.bursts.length} burst${data.bursts.length === 1 ? '' : 's'}`;
}

function time(stamp: string): string {
  return stamp.split(' ')[1] ?? stamp;
}

/**
 * Every changed file as one full repo-relative path, in the order the areas
 * already establish: website first, then directory, then filename. A heading
 * plus a basename made the reader rebuild the path in their head; the path is
 * what they paste into an SFTP client, so the path is what gets printed.
 */
export function flattenAreaFiles(areas: AreaGroup[]): FileChange[] {
  return areas.flatMap((area) => area.files);
}
