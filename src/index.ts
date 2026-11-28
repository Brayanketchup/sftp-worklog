#!/usr/bin/env node
import { Command } from 'commander';
import { registerSyncCommand } from './commands/sync.js';
import { registerCommitCommand } from './commands/commit.js';
import { registerReportCommand } from './commands/report.js';
import { registerFilesCommand } from './commands/files.js';
import { registerLogCommand } from './commands/log.js';
import { registerTodayCommand } from './commands/today.js';
import { registerStatusCommand } from './commands/status.js';
import { registerDiscardCommand } from './commands/discard.js';
import { registerReviewCommand } from './commands/review.js';
import { registerDoctorCommand } from './commands/doctor.js';
import { registerPullCommand } from './commands/pull.js';
import { renderCheatsheet } from './commands/cheatsheet.js';
import { registerSftpCommands } from './commands/sftp.js';
import { routeFromContainer } from './utils/container.js';

// `worklog status | head` closes the pipe early; that is not an error worth a stack trace.
process.stdout.on('error', (err: NodeJS.ErrnoException) => {
  if (err.code === 'EPIPE') process.exit(0);
  throw err;
});

const program = new Command();

program
  .name('worklog')
  .description(
    'Automates a Git-based SFTP sync workflow (snapshot branch + work branch) and generates daily work reports.',
  )
  .version('0.6.2');

registerPullCommand(program);
registerSyncCommand(program);
registerCommitCommand(program);
registerDiscardCommand(program);
registerReviewCommand(program);
registerReportCommand(program);
registerFilesCommand(program);
registerLogCommand(program);
registerTodayCommand(program);
registerStatusCommand(program);
registerDoctorCommand(program);
registerSftpCommands(program);

// A bare `worklog` prints the cheat sheet: the day's commands in the order
// the day happens. Commander's full help stays behind --help.
const argv = routeFromContainer(process.argv);
if (argv.length <= 2) {
  console.log(renderCheatsheet());
} else {
  await program.parseAsync(argv);
}
