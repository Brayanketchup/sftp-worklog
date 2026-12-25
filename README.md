# sftp-worklog

**Git version control and daily work reports for websites you can only reach over SFTP.**

[![build](https://github.com/Brayanketchup/sftp-worklog/actions/workflows/build.yml/badge.svg)](https://github.com/Brayanketchup/sftp-worklog/actions/workflows/build.yml)
![Node 18+](https://img.shields.io/badge/node-18%2B-brightgreen)
![TypeScript](https://img.shields.io/badge/TypeScript-strict-blue)
![License: MIT](https://img.shields.io/badge/license-MIT-green)

Many legacy websites live on a server you can only reach through SFTP: no Git remote, no `git pull`, no deploy pipeline. When someone changes a file on the server you download it over your copy, and soon nobody can tell which changes came from the server, which are yours, and what actually got uploaded.

`sftp-worklog` (the `worklog` command) fixes that with a two-branch Git workflow. Every SFTP download becomes a snapshot commit on a server-mirror branch, your own work lives on a separate branch, and the two are merged safely. On top of that it verifies uploads byte for byte and turns your Git history into a daily work report.

**Stack:** TypeScript (strict), Node.js 18+, Commander, simple-git, ssh2-sftp-client, GitHub Actions CI (Windows + Linux, Node 18 and 22). About 6,600 lines of TypeScript.

```text
$ worklog today
Today — 2026-01-15
  Branch:        work
  Working tree:  1 modified
  Modified:      app/lib/pages/gallery.cgi
  Stashes:       0
  Pending merge: work is up to date with main
  Last sync:     SFTP sync: add upload.cgi (2 hours ago)
  Today so far:  3 dev commits, 2 imports
```

## What it does

| You want to… | Command |
|---|---|
| Record files someone changed on the server | `worklog sync <files>` |
| Commit your own work | `worklog commit <files> -m "Fix contact form validation"` |
| See what you changed today (paste into a timesheet) | `worklog report --copy` |
| Check every change actually reached the server | `worklog verify` |
| Upload only what's missing, in order, keeping file permissions | `worklog upload <files>` |
| Recover from a stuck merge or lost stash | `worklog doctor` |

## Engineering highlights

- **Never loses work.** Every command that changes the repository takes a lock, pins all branch tips and stashes under undo refs that never expire, and journals the run. A process killed halfway is detectable, and `worklog doctor --lost` lists anything recoverable.
- **Server-aware verification.** `verify` downloads each server file into memory, compares it byte for byte with yours, and explains *why* they differ: not uploaded yet, not merged, or changed on the server by someone else. It also catches scripts that lost their execute bit.
- **Safe by design.** Reading the server can be automated; **uploading always needs a person to type the password**. No flag, setting or stored credential gets around that.
- **Reports from Git history.** Daily, range or standup reports in terminal, Markdown or JSON. Server imports never inflate your numbers.
- **Clean architecture.** All Git access goes through one service class; read-only commands switch it into a mode where any write throws. Report data is built separately from rendering, so each output format is a pure function.
- **Multi-site, multi-server.** One repository per website, all driven from the parent folder. A site can name several servers (production, staging) and every SFTP command takes `--server <name>`.

## How it works

| Branch | Holds |
|---|---|
| `main` | A mirror of the server. Every SFTP download is committed here as a snapshot (`SFTP sync: update profile.cgi`). |
| `work` | Your development. Server snapshots arrive through normal Git merges, so your commits are never overwritten. |

`worklog sync` records a download on `main` and merges it into `work`, stashing and restoring anything else you had open. A merge conflict stops with one clear recovery block instead of guessing. The full step-by-step is in [docs/internals.md](docs/internals.md#how-sync-works-internally).

## Installation

Requirements: Node.js 18+ and Git on `PATH`.

```bash
git clone https://github.com/Brayanketchup/sftp-worklog.git
cd sftp-worklog
npm install
npm run build
npm link        # makes the `worklog` command available globally
```

## First-time setup

**1. Prepare the repository** (once per site):

```bash
cd my-site                       # a Git repo with the site's files
git checkout -b main             # the server mirror; skip if it exists
git checkout -b work             # your development branch
```

**2. Point worklog at the server** (only needed for `verify`, `upload`, `download` and `sftp`). Create `worklog.config.json` in the repository root, based on [`worklog.config.example.json`](worklog.config.example.json), and keep it out of Git:

```json
{
  "sftp": { "host": "sftp.example.com", "username": "deploy", "port": 22, "remoteRoot": "/" }
}
```

**3. Choose how read commands get the password:** type it each time, point `passwordFile` at a file in your home folder, or use an SSH key with `privateKey`. `upload` ignores all of these and always asks in the terminal. Details in [docs/commands.md](docs/commands.md#configuration).

## A typical day

```bash
worklog sync site/pages/news.html        # someone changed it on the server
worklog commit app/lib/pages/gallery.cgi -m "Fix the gallery page title"
worklog verify                                       # what is not on the server yet?
worklog upload                                       # upload it, then read it back
worklog report --copy                                # today's files, ready for the timesheet
```

## Documentation

- [docs/commands.md](docs/commands.md): every command and flag, configuration, troubleshooting, FAQ.
- [docs/internals.md](docs/internals.md): the safety model, how sync works step by step, code architecture, roadmap.
- [docs/automation-guide.md](docs/automation-guide.md): command contracts and safety rules for scripts and AI assistants that run the tool.

## Development

```bash
npm install
npm run dev -- report        # run from source via tsx
npm run typecheck            # tsc --noEmit
npm run build                # compile to dist/
```

## License

MIT, see [LICENSE](LICENSE).
