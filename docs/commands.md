# Command reference

Full reference for every `worklog` command, the configuration file, a typical day, troubleshooting and FAQ. For the overview and setup, see the [README](../README.md). For how it works inside, see [internals.md](internals.md).

- [Commands](#commands)
- [Configuration](#configuration)
- [A Typical Day](#a-typical-day)
- [Troubleshooting](#troubleshooting)
- [FAQ](#faq)

## Commands

Type `worklog` on its own for a cheat sheet of the commands below in the order a day uses them; `worklog --help` lists them all and `worklog <command> --help` shows a command's flags.

### `worklog pull`

Fetch the remote and bring its default branch into the snapshot branch (fast-forward, or a merge when the snapshot branch holds local SFTP imports the remote lacks), then merge the snapshot branch into the work branch. Options: `--dry-run`, `--no-restore`, and `--all` to run it in every sibling repository that has a `worklog.config.json` (the layout used for one repository per website). `report`, `files`, `log`, `today` and `status` take `--all` too. Run from the parent folder of the repositories and the CLI routes itself: those commands act on every repository, and `sync`/`commit`/`discard`/`review` act on the repository named by the first folder of the paths given, with that prefix stripped. New in v0.4; added for the case where a teammate mirrors the live server into GitHub daily, so the snapshot branch has two sources.

Every command must be run from inside the target Git repository (any subdirectory works — the repo root is auto-detected). All commands exit with code `0` on success and `1` on failure, printing a human-readable error plus a recovery hint.

---

### `worklog sync <files...>`

Import newly downloaded SFTP file(s) into `main` and merge them into `work`.

**Usage:** copy the downloaded file over your local copy first, then:

```bash
worklog sync path/to/profile.cgi
worklog sync file1.cgi file2.cgi file3.cgi   # all three → ONE snapshot commit
worklog sync --from ~/sftp-downloads         # import a whole drop folder
worklog sync file1.cgi --dry-run             # show the plan, change nothing
```

**What it does, in order:**

1. Refuses to start if a merge is already underway or files are already staged — sync needs sole control of the index.
2. Captures the downloaded bytes into memory *and* into `.git/worklog/incoming/`, then writes a safepoint pinning every branch tip.
3. Removes the download from the working tree (the bytes are safe) so it cannot collide with the stash.
4. Stashes any other uncommitted changes.
5. Switches to `main`, writes each file, verifies the bytes landed intact, stages them, and proves the index holds exactly those paths before committing.
6. Switches to `work`, **pops the stash**, then merges `main` in.
7. Restores the branch you started on.

**Behaviors to know:**

- **All the files you name become one commit**, with every path listed as a bullet in the body. Earlier versions made one commit per file, which turned a large import into a long list of commits. Use `--per-file` for the old behavior.
- **Directories and globs are refused.** Expanding them would sweep in your own uncommitted edits, wipe them from the working tree, and publish them on `main` as if the server had sent them. Use `--from <folder>` — everything in a drop folder is a download by definition.
- A file identical to what `main` already has is **skipped** with a warning (no empty commits).
- The stash is popped **before** the merge. Git will not let you leave a conflicted merge, so a stash popped afterwards would be stranded with its untracked files invisible.
- On a **merge conflict**, WorkLog stops on `work` and prints one recovery block: the conflicted files, the resolve sequence, and the stash contents including untracked files. It never guesses at a resolution.

| Option | Effect |
| --- | --- |
| `--from <dir>` | Import every file under a drop folder, mirroring its paths into the repo. |
| `-m, --message <subject>` | Override the generated snapshot subject. |
| `--per-file` | One commit per file instead of one batched commit. |
| `-n, --dry-run` | Print the exact plan and exit without changing anything. |
| `--yes` | Allow a batch larger than 50 files. |
| `--no-restore` | Stay on `work` after the merge instead of returning to the branch you started on. |

---

### `worklog commit [files...] -m "message"`

Stage files and create a development commit on `work`.

```bash
worklog commit lib/pages/gallery.cgi -m "Fix the gallery page title"
worklog commit --all -m "Add a contact page and its stylesheet"
worklog commit -m "Commit whatever is already staged"
```

**Behaviors to know:**

- Refuses to run on any branch other than `work` (guard against polluting `main`).
- With file arguments: stages exactly those files.
- With `--all`: stages everything, including new and deleted files.
- With neither: commits whatever you already staged with `git add`.
- Fails with a clear message when nothing is staged or the message is empty.

| Option | Effect |
| --- | --- |
| `-m, --message <message>` | Commit message (**required**). |
| `-a, --all` | Stage all changes, including new and deleted files. |
| `--dir <path>` | Stage every changed file under a directory. |
| `--include-untracked` | With `--dir`, also stage new files. |
| `-n, --dry-run` | List what would be committed and exit. |
| `--any-branch` | Allow committing on a branch other than `work`. |

It refuses to run mid-merge, and warns (without blocking) when a file you are committing is byte-identical to the server snapshot — usually a sign it is a download that belongs in `sync`.

---

### `worklog discard <files...>`

Accept newly downloaded SFTP file(s) as authoritative and replace their existing versions on `work`.

Use this when:

1. The file is already tracked by WorkLog.
2. You previously committed changes to it on `work`.
3. Those changes are no longer needed.
4. You downloaded a fresh server copy over the local file.
5. The downloaded copy must replace your previous development version exactly.

```bash
# First, download the current server copy over the local file.
worklog discard example.com/app/search.cgi

# Multiple already-tracked files are supported.
worklog discard app/search.cgi app/profile.cgi
```

**What it does, in order:**

1. Requires the command to run from `work`.
2. Reads all downloaded file contents into memory and validates every path before changing anything.
3. Refuses files that are untracked or missing from `main`; new files must use `worklog sync`.
4. Removes the downloaded target files from the working tree while their bytes remain safe in memory.
5. Stashes any unrelated uncommitted work.
6. Switches to `main` and records each downloaded file as the latest `SFTP sync: update <file>` snapshot.
7. Switches to `work` and restores each target file from the new `main` snapshot.
8. Creates a replacement commit on `work` when its previous content differed.
9. Merges `main` into `work` and restores unrelated stashed changes.

The previous development commits remain in Git history. Their code is no longer present in the current file, but the history is not rewritten or deleted.

| Option | Effect |
| --- | --- |
| `-m, --message <message>` | Override the replacement commit message on `work`. The default is `Accept server version of <file>`. |

**Important:** download the server copy first. `discard` treats the file currently on disk as the authoritative server version.

Use `worklog sync` instead when importing a new file or when normal merging should preserve your development changes.

---

### `worklog review`

Read-only. Shows what is sitting in your working tree right now, grouped by directory, with the facts about each file: its state, line counts, whether it matches the server snapshot, whether it contains CRLF, and how many of your commits versus snapshot commits have touched it.

```bash
worklog review
worklog review --dir site/blog
worklog review --json
```

It reports **state**, and deliberately never guesses **provenance**. Whether a changed file is an SFTP download or your own editing simply is not recoverable from the repository: the number of changed lines proves nothing, and every file's mtime is just the last checkout. So it prints both the `sync` command and the `commit` command for each group and leaves the call to you.

---

### `worklog report`

Report a day's, a range's, or a single commit's work: development commits, the files changed, the actual lines changed, production imports, and a summary.

```bash
worklog report                     # today's changed paths, one per line, all sites
worklog report --copy              # ...and put the list on the clipboard
worklog report --full              # the whole report: commits, files, imports, summary
worklog report --stats             # ...with per-file line counts (implies --full)
worklog report --code              # ...with the actual changed lines (implies --full)
worklog report --last 7            # the past week
worklog report --since 2026-01-01 --until 2026-01-15
worklog report --commit abc1234    # one specific commit
worklog report --format standup    # a block to paste into standup
worklog report -o ~/report.md      # write Markdown to a file
```

**The default output is a path list.** Every file changed in the range, across every repository, one path per line with the repository folder first (`example.com/app/profile.cgi`), sorted by that path; committed in blue, then the uncommitted working-tree edits in red, then in yellow the files changed on an earlier day that the remote's default branch still does not have (only when the range reaches today); one dim count line at the end, plus a warning when the remote has commits `work` lacks. Select it and paste into a spreadsheet: one path per row. `--copy` does the paste side for you. `--full` (or any of `--stats`, `--code`, `--format`, `-o`) gives the whole report below.

**How the numbers are computed:**

- **Development commits** — commits reachable from `work` but not `main` (`main..work`), in range, excluding merges and anything carrying the sync prefix (snapshot commits reach `work` through the merge, so they are filtered on both branches). Merged-in snapshots never count as your work.
- **Files Modified** — the union of files touched by those commits, rendered as **bullet points grouped by their real directory**, each path prefixed with the repository folder (`example.com/app/profile.cgi`). Below them, in red, the working-tree edits that no commit holds yet (only when the range reaches today).
- **`--copy`** — puts the path list (committed, then uncommitted) on the clipboard, one path per line, ready to paste into an Excel column.
- **Production Imports** — files named by that range's `SFTP sync:` commits on `main`.
- **Summary** — commit counts, files touched, total lines, and a footer stating exactly what was excluded.

**Line counts are hidden by default** and revealed with `--stats`; every output format says so rather than leaving you to wonder. `--code` prints the real diff hunks under a line budget, truncating only at hunk boundaries, with binary files collapsed to a note.

The header summarizes bursts of activity as plain facts — first commit, last commit, how many bursts. It does **not** estimate hours worked: a commit timestamp records when work was saved, not how long it took, and a number invented here would end up in someone's timesheet.

| Option | Effect |
| --- | --- |
| `-d, --date <date>` | A single day, `YYYY-MM-DD` (defaults to today). |
| `--since` / `--until` | A range of days. |
| `--last <n>` | The last N days, ending today. |
| `--commit <ref>` | One specific commit. |
| `--stats` | Show the `+N -M` counts next to each file. |
| `--code` | Show the actual changed lines. |
| `--context <n>` | Context lines around each change (default 3). |
| `--max-lines <n>` | Total diff lines to print (default 400). |
| `--max-file-lines <n>` | Diff lines per file (default 80). |
| `--only <text>` | With `--code`, only files whose path contains this text. |
| `--group <mode>` | `dir` (default) or `none`. |
| `--full` | The whole report instead of the path list. |
| `--format <fmt>` | With `--full`: `terminal`, `markdown`, `json` or `standup`. |
| `--markdown` | Alias for `--format markdown`. |
| `--copy` | Put the path list on the clipboard, one path per line. |
| `-o, --output <file>` | Write the full report to a file. |
| `--force` | Allow `-o` to overwrite, or to write inside the repository. |

**Output guards.** `-o` accepts only `.md`, `.txt` and `.json`; it refuses a **tracked file outright with no override**, because this working tree is the deploy payload and a report written over a `.cgi` would be uploaded to the server. A path inside the repo needs `--force`.

---

### `worklog files`

Just the list of files that changed — the fastest way back into a past day's work. Shows which commits touched each file.

```bash
worklog files                      # today
worklog files -d 2026-01-10        # a past day
worklog files --last 7 --stats     # a week, with line counts
worklog files --paths              # bare paths, one per line (pipe-friendly)
```

---

### `worklog log`

An index of the recent days that actually have work, newest first, each with its commit and import counts and a headline. This is the way back: it tells you which dates are worth passing to `report -d` or `files -d`.

```bash
worklog log
worklog log --last 60
```

---

### `worklog today`

A quick dashboard for "where am I right now":

```text
Today — 2026-01-15
  Branch:        work
  Working tree:  1 modified
  Modified:      app/lib/pages/gallery.cgi
  Stashes:       0
  Pending merge: work is up to date with main
  Last sync:     SFTP sync: add upload.cgi (2 hours ago)
  Today so far:  3 dev commits, 2 imports
```

Shows: current branch, modified/staged/conflicted files, stash count, whether `main` has snapshots not yet merged into `work`, the most recent production sync, and today's commit counts.

---

### `worklog status`

A richer `git status` tailored to the snapshot workflow:

- Repository root and current branch
- Working tree breakdown (staged / new / modified / deleted / untracked / conflicted)
- Branch relationship in both directions — snapshots waiting to merge into `work`, and how many commits `work` is ahead of `main`
- Last production sync
- The five most recent commits on the current branch

### `worklog doctor`

Checks the repository for the states that strand work, and repairs only what cannot possibly be lost by repairing it.

```bash
worklog doctor              # diagnose (read-only)
worklog doctor --fix        # apply only the strictly safe repairs
worklog doctor --pop-stash  # restore a stash worklog left behind
worklog doctor --lost       # commits pinned by worklog that no branch can reach
```

It detects: a stuck or resolved-but-uncommitted merge, a rebase in progress, stashes worklog left behind (**listing their untracked files**, which are otherwise invisible in `git stash list`), a detached HEAD, being on the wrong branch, `main` ahead of `work`, stale locks, interrupted runs, and CRLF damage. It exits 1 only when something is critical.

`--fix` will clear a provably stale lock and perform a **fast-forward-only** merge when `work` is strictly behind and the tree is clean. It will never run `merge --abort`, `reset --hard`, `stash drop`, `clean`, or `checkout -f` — each of those can destroy work that has no remote to restore it from.

### `worklog verify` / `upload` / `download` / `sftp ls`

The SFTP side, added in v0.6 (`ssh2-sftp-client`). Each site's `worklog.config.json` names its server:

```json
{
  "mainBranch": "live",
  "sftp": { "host": "sftp.example.com", "username": "deploy", "port": 22, "remoteRoot": "/" }
}
```

A site with more than one server names them under `servers` instead, and says which one a bare command uses:

```json
{
  "servers": {
    "production": { "host": "sftp.example.com", "username": "deploy" },
    "staging": { "host": "staging.example.com", "username": "deploy", "remoteRoot": "/site" }
  },
  "defaultServer": "production"
}
```

Every SFTP command takes `--server <name>`. With several servers and no `defaultServer` the command stops instead of guessing, because the next thing it does may be an upload. `worklog sftp servers` lists what each site has. The snapshot branch mirrors the **default** server only: a `download` from another one is written to the working tree and never recorded as a snapshot.

The password can be stored: `"passwordFile": "~/.worklog/<any-name>"` (first line = the password; keep it outside the repositories) or `"password"` inline; then the read commands stop asking. `upload` always asks: writing to the live site is typed by a person every time. `verify`, `download`, `sftp ls` and `sftp cat` may instead use `"privateKey": "~/.ssh/<key>"` (its public half in the account's `authorized_keys`). There is no delete, rename or chmod command. `upload` lists every file with its local and server path before asking `[y/N]`. **`upload` never uses the key:** it needs a real terminal and asks for the password every time (echo off, once per `user@host` per run, never stored). That is deliberate: reading the server can be automated, writing the live site is always a person's act. `worklog sftp install-key` is the one-time setup: it asks the password, appends the key's public half to the account's `authorized_keys`, and reconnects with the key to prove it. A connection is opened for the command and closed at the end.

```bash
worklog verify                      # today's committed files vs the server: same / NOT UPLOADED / SERVER CHANGED / NOT MERGED
worklog verify -d 2026-01-28        # ...for another day; exit 1 if anything is not on the server
worklog upload                      # same check, then "Upload N files? [y/N]", then uploads and reads back
worklog upload app/lib/x.cgi app/y.cgi   # just those files, uploaded in that order
worklog download app/profile.cgi     # fetch the server copy and record it with sync
worklog sftp ls app/lib              # a server folder with dates and sizes
worklog sftp cat app/profile.cgi --grep "sub main"   # read part of a server file, nothing saved
worklog sftp cat app/logs/debug.log --tail 40
worklog sftp ls app -r --since 2026-01-29 --files   # what changed on the server today, as paths
worklog verify --server staging     # the same check against another server of the site
worklog sftp servers                # the servers each site names, connects to nothing
```

`verify` and `upload` compare **bytes**, not dates: the server copy is downloaded into memory and compared with the working-tree file. A differing server copy is then hashed and looked up among every version the repository holds of that path (each commit on the current branch's history, which includes the merged snapshots, plus the snapshot branch's own tip) to tell `NOT UPLOADED` (the server holds a version you committed or snapshotted, so the only difference is your edit; a dim line says which one) from `SERVER CHANGED` (the server bytes match nothing you hold: someone changed the server copy after your snapshot; a red *ACTION NEEDED* banner says what to download) and `NOT MERGED` (the server holds the snapshot branch's version but that snapshot was never merged into your branch, usually an unfinished merge; blocked, run `worklog doctor` / `worklog pull`). Until v0.6.0 only the snapshot tip was consulted, so a file whose server copy was your own earlier upload came out as `SERVER CHANGED`. The modified times are printed next to each other for context. By default both take the files **committed** in the range; uncommitted edits are listed but not touched, since they may be another session's unfinished work (`--include-uncommitted`, or name the files). `upload` sends only the `NOT UPLOADED`/missing files, in the order given, creates missing folders, reads each file back and reports `uploaded` or `MISMATCH after upload`. Each file keeps the permission bits it had on the server (the mode is read before the write and passed to the transfer; a file new to the server gets 755 for `.cgi`/`.pl`, 644 otherwise), the mode is read back and shown, and `MODE CHANGED by upload` is an error. Until v0.6.1 the transfer left every uploaded file at 666 (the ssh2 write stream's default, applied with fchmod right after opening the file): a CGI run directly by the web server lost its execute bit and answered 500. `verify` prints each server file's mode and flags, in red and with exit 1, a `.cgi`/`.pl` without an execute bit or any file writable by every account. A `SERVER CHANGED` or `NOT MERGED` file stops the site's upload unless `--force`. It also refuses a file that would put CRLF line endings on a server copy that has none (`--force`). `download` refuses to overwrite a file with uncommitted local edits (`--force`), writes the fetched files, then runs `sync` on them (`--no-sync` to skip, `-m` for the subject).

Run `worklog verify` before opening the day's pull requests: the PR should carry exactly what the server has.

## Configuration

Defaults work out of the box. To override, drop a `worklog.config.json` in the **repository root** (of the repo you manage, not of WorkLog itself). A full example with the SFTP block is in [`worklog.config.example.json`](../worklog.config.example.json). The shape:

```json
{
  "mainBranch": "main",
  "workBranch": "work",
  "syncCommitPrefix": "SFTP sync:"
}
```

| Key | Default | Meaning |
| --- | --- | --- |
| `mainBranch` | `main` | Branch that mirrors the server (snapshot timeline). |
| `workBranch` | `work` | Your development branch. |
| `syncCommitPrefix` | `SFTP sync:` | Subject prefix that marks a commit as a production import. Reports use it to separate imports from development work. |
| `syncBatchLimit` | `50` | Refuse a batch larger than this unless `--yes` is passed. |
| `syncIncomingDir` | `.worklog/incoming` | Default drop folder suggested for `sync --from`. |
| `syncBaselineMarker` | `initial dump` | A snapshot whose subject continues with this after the prefix (`sync -m "initial dump: …"`) is a one-time bulk import: reports count it in the footer but don't list its files. |
| `sessionGapMinutes` | `90` | Silence that separates two bursts of commits in a report. |
| `sftp` | — | `{ host, username, port, remoteRoot, passwordFile, password, privateKey }` for verify/upload/download/sftp ls/sftp cat. `passwordFile` (first line) or `password` skips the prompt for reads; a key serves reads only. `upload` always asks for the password. |
| `servers` | — | Several servers by name, each with the same keys as `sftp`. Pick one with `--server <name>`. |
| `defaultServer` | — | The server used without `--server`. Not needed when there is only one. |
| `diffContext` | `3` | Context lines around each change under `--code`. |
| `diffMaxFileLines` | `80` | Diff lines printed per file under `--code`. |
| `diffMaxLines` | `400` | Total diff lines printed under `--code`. |

Any key may be omitted; missing keys fall back to defaults. A malformed file is reported as an error rather than silently ignored.

## A Typical Day

```bash
# Morning: three pages changed on the server.
# Download them via SFTP over your local copies, then import them as ONE snapshot:
worklog sync site/pages/*.html --dry-run   # look first
worklog sync site/pages/about.html \
             site/pages/news.html \
             site/pages/contact.html

# Not sure what is in your tree and what came from the server?
worklog review

# Work on a fix:
vim app/lib/pages/gallery.cgi
worklog commit app/lib/pages/gallery.cgi -m "Fix the gallery page title"

# Or commit a whole subtree at once:
worklog commit --dir site/blog -m "Add pagination to the archive page"

# Later, your committed search.cgi changes are no longer needed.
# Download the newest server copy over the local file, then:
worklog discard app/search.cgi

# Check where things stand:
worklog today

# Everything on the server? Then upload what is not:
worklog verify
worklog upload

# End of day:
worklog report                 # the paths you changed, all sites, one per line
worklog report --copy          # ...and on the clipboard, ready for the Excel column
worklog report --full          # the whole report: commits, files, imports, summary
worklog report --code          # the actual lines you changed
worklog report --format standup

# Forgot a command? A bare `worklog` prints the cheat sheet.

# Looking back:
worklog log                    # which days had work
worklog files -d 2026-01-10    # what changed that day
```

## Troubleshooting

| Symptom | Cause / Fix |
| --- | --- |
| `Not inside a Git repository.` | Run the command from within the repo you manage. |
| `Branch "main" does not exist…` | Create the two branches, or point `worklog.config.json` at the names you use. |
| `…is identical to the version already on main — skipped` | The downloaded file matches the latest snapshot; nothing to import. Not an error. |
| `Merge produced conflicts` | Resolve the listed files, `git add` them, `git commit`. If WorkLog stashed changes, `git stash pop` afterwards. |
| `You are on "X" but development commits belong on "work".` | `git checkout work` first, or pass `--any-branch` if you really mean it. |
| `Nothing staged to commit.` | Pass file paths, use `--all`, or `git add` something first. |
| `…is not already tracked on work.` | This command only replaces existing tracked files. Use `worklog sync <path>` for a new file. |
| `…does not exist on main.` | There is no existing server snapshot for that file. Import it first with `worklog sync <path>`. |
| `You are on "X" but discard must run from "work".` | Run `git checkout work`, then run `worklog discard` again. |
| Stash didn't pop automatically | Run `worklog doctor` to see exactly what it holds (including untracked files), then `worklog doctor --pop-stash`. Nothing is lost — the stash stays until popped successfully. |
| `A merge is already in progress.` | Finish it (`git add <files> && git commit`) or abort it (`git merge --abort`), then re-run. `worklog doctor` shows the state. |
| `Files are already staged: …` | Sync needs sole control of the index. Commit them, or `git restore --staged <file>`. |
| `… is a directory.` | `sync` takes explicit file paths. Put the downloads in a folder and use `worklog sync --from <folder>`. |
| `That is N files, above the limit of 50.` | Inspect it with `--dry-run`, then confirm with `--yes`. |
| `Refusing to write a report to …` | Reports may only be written to `.md`, `.txt` or `.json`, and never over a tracked file. Write it outside the repository. |
| `Another worklog command is running` | Another session holds the lock. `worklog doctor` shows who; a lock is stale only when its process is gone and it is over an hour old. |
| Something is wrong and you are not sure what | `worklog doctor`. If you think a commit went missing, `worklog doctor --lost`. |

## FAQ

**What is sftp-worklog?**
A Node.js command-line tool that adds safe Git version control, upload verification and daily work reports to websites deployed over SFTP, where there is no Git on the server and no `git pull`.

**How do I use Git with a website I can only access through SFTP?**
Keep two local branches: one that mirrors the server (every SFTP download is committed there as a snapshot) and one for your own work. Server changes are merged into your branch like any other Git merge. `worklog sync` and `worklog download` automate the snapshot-and-merge step.

**How do I know my changes actually reached the server?**
Run `worklog verify`. It downloads each server copy into memory, compares it byte for byte with your file, and reports `same`, `NOT UPLOADED`, `NOT MERGED` or `SERVER CHANGED`. It also flags scripts missing their execute bit.

**Where do I put the SFTP password?**
Nowhere, if you're happy typing it. Otherwise put it alone in a file in your home folder (e.g. `~/.worklog/my-site`) and point `passwordFile` at it, or use an SSH key with `privateKey`. See [First-time setup](../README.md#first-time-setup). Uploads always ask for the password.

**Can it lose my uncommitted work?**
It is built not to. Commands refuse to run mid-merge, stash unrelated changes and pop them before merging, and pin every branch tip and stash under `refs/worklog/` before changing anything. `worklog doctor` diagnoses and recovers.

**Can it generate a timesheet or standup report?**
Yes. `worklog report` prints today's changed files (`--copy` puts them on the clipboard, one per line, ready for a spreadsheet). `--format standup`, `--format markdown` and `--format json` give other views. `--last 7` covers a week.

**Can an AI coding assistant run it?**
Yes. Every command is non-interactive except the password prompts, and [`automation-guide.md`](automation-guide.md) gives an assistant the command contracts and safety rules. The upload password is the hard line: an assistant can prepare an upload but a person must type it.

**Does it work on Windows?**
Yes. It is developed on Windows and handles its quirks: command-line length limits, CRLF detection, PID reuse in lock files.

