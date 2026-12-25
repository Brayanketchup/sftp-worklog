import chalk from 'chalk';

/**
 * What a bare `worklog` prints: the day's commands in the order the day
 * happens, each with the one-line reason to type it. Commander's generated
 * help lists every command alphabetically with its flags; this is the page
 * to read until those are second nature. `worklog --help` still shows the
 * full list, and `worklog <command> --help` every flag.
 */
export function renderCheatsheet(): string {
  const lines: string[] = [];
  const push = (s = '') => lines.push(s);
  const section = (title: string) => {
    push('');
    push(chalk.bold.underline(title));
  };
  const row = (cmd: string, what: string) => {
    push(`  ${chalk.cyan(cmd.padEnd(44))} ${what}`);
  };
  const note = (s: string) => push(chalk.dim(`  ${s}`));

  push(chalk.bold('worklog') + chalk.dim(' — SFTP-snapshot git workflow, one repo per site'));
  note('Run from the folder that holds the site repos, or inside one. Nothing here prompts.');

  section('Start of day');
  row('worklog pull', 'fetch the remote into the snapshot branch and merge it into work, every site');
  row('worklog today', 'one line per site: branch, edits, stashes, behind remote?');

  section('Server downloads (SFTP)');
  row('worklog download <site>/<path> ...', 'fetch from the server and record it as a snapshot (asks the password)');
  row('worklog sftp ls <site>/<dir> --since <day>', 'what changed on the server since a day (-r for sub-folders)');
  row('worklog sftp cat <site>/<file> --grep x', 'read part of a server file without saving it (--head N, --tail N)');
  row('worklog sync <site>/<path> ...', 'record files you downloaded yourself as a snapshot (one commit)');
  row('worklog sync --from <folder>', 'same, for everything in a drop folder');
  row('worklog discard <site>/<path>', 'take the server copy, drop your version of the file');
  note('add --dry-run to see what any of these would do first');

  section('Your edits');
  row('worklog review', 'what changed in every working tree, grouped by folder');
  row('worklog review --paths', 'just the paths, site first: the SFTP upload list');
  row('worklog commit <site>/<path> -m "..."', 'commit those files on work');
  row('worklog commit --dir <site>/<folder> -m "..."', 'commit a whole folder');
  row('worklog commit --all -m "..."', 'commit everything (check review first)');

  section('Upload to the server (SFTP)');
  row('worklog verify', "today's committed files vs the server: same / NOT UPLOADED / SERVER CHANGED / NOT MERGED");
  row('worklog upload', 'same check, then "Upload N files?" and the password; committed files only');
  row('worklog upload <site>/<path> ...', 'upload just those files, in that order (uncommitted ones too)');
  note('a range works here too: verify -d 2026-01-28 · upload --last 2 · --include-uncommitted');
  row('worklog sftp servers', 'the servers each site names (production, staging, ...) and which is the default');
  note('every SFTP command takes --server <name>; without it the site\'s defaultServer is used');
  note('reads use the stored password (passwordFile in worklog.config.json); upload ALWAYS asks you to type it');
  note('upload keeps each server file\'s permission bits; verify shows them and flags a .cgi without x');
  note('upload lists every file with its local and server path and asks y/N first; there is no delete');

  section('End of day: the report');
  row('worklog report', "today's changed paths, all sites, one per line (blue committed, red not yet)");
  note('yellow = changed on an earlier day and still not in the remote (not pushed or merged yet)');
  row('worklog report --copy', 'same, and the list goes to the clipboard: paste into an Excel column');
  row('worklog report --full', 'the whole report: commits, files, imports, summary');
  row('worklog report --full --stats', '...with +N -M line counts next to each file');
  row('worklog report --full --code', '...with the actual changed lines');
  row('worklog report --format standup', 'a short block for standup');
  row('worklog report -o <file>.md', 'write the full report to a file outside the repos');
  note('ranges on any of these: -d YYYY-MM-DD · --last 7 · --since D --until D · --commit <hash>');

  section('Looking back');
  row('worklog files', "today's changed files only (blue committed, red not committed)");
  row('worklog files --paths', 'bare committed paths, one per line');
  row('worklog log', 'which days had work, newest first; then report -d <day>');

  section('Something is off');
  row('worklog status', 'detailed state per site');
  row('worklog doctor', 'stuck merge, stranded stash, lock, CRLF damage; --fix for safe repairs');
  row('worklog doctor --lost', 'commits that fell off a branch, with the cherry-pick to recover');

  push('');
  note('Every flag: worklog <command> --help   ·   Full command list: worklog --help');
  return lines.join('\n');
}
