# AI Operator Guide — WorkLog CLI

This document tells an AI coding assistant everything it needs to run the **WorkLog CLI** on the user's behalf. Read it fully before executing any command. Human-oriented docs live in the [README](../README.md) and [docs/commands.md](commands.md); this file is about *operating* the tool correctly and safely.

> **Adapting this guide:** copy it next to your repositories (or into your assistant's instructions file) and fill in the *Your installation* block below. Everything else is generic.

```text
Your installation
- Tool location:        <path to the worklog clone>      (npm link'ed → `worklog` on PATH)
- Repositories folder:  <folder that holds one repository per site>
- Snapshot branch name: main                             (set "mainBranch" in worklog.config.json to change it)
- Who types uploads:    <the person's name>
```

## 1. What This Tool Is

WorkLog automates a Git workflow for a web application that is deployed by **SFTP upload** — there is no `git pull` from the server. Optionally the server's code is also mirrored to a Git remote (for example by a scheduled job). A common layout is **one repository per site**, all in the same parent folder; `--all` runs a read-only command (or `pull`) across all of them. WorkLog wraps the repetitive Git commands and generates work reports.

**The repository model — memorize this:**

- **`main`** (configurable via `mainBranch`) = the *server snapshot* branch: the remote's default branch brought in by `worklog pull`, plus files downloaded from SFTP, committed with the subject prefix `SFTP sync:`. It is NOT a deployment branch, NOT where development happens, and it is never pushed.
- **`work`** = the development branch. ALL of the user's own commits live here. It must never lose commits. Server snapshots flow into it through normal Git merges.

**`work` has no remote copy.** A `work` commit that falls off a branch tip and is garbage-collected is gone permanently. This single fact drives every safety decision below.

Branch names, the remote and the commit prefix default to `main` / `work` / `origin` / `SFTP sync:`, overridable via `worklog.config.json` at the repo root (keep it out of git with `.git/info/exclude` if the repository is shared).

## 2. How to Invoke the Tool

A bare `worklog` prints a **cheat sheet** of the day's commands in order. `worklog --help` lists every command; `worklog <command> --help` lists every flag. Source: `src/commands/cheatsheet.ts`; keep it in step when a command or flag changes.

```text
worklog <command> [args]
node <path-to-worklog>/dist/index.js <command> [args]   # if not on PATH
```

After editing the tool's source, rebuild with `npm run build`. A linked install picks it up immediately.

**Run worklog commands from inside a site repository, or from the folder that holds them.** From that folder the CLI routes itself: `pull`, `report`, `files`, `log`, `today` and `status` run across every repository (as if `--all` were given); `sync`, `commit`, `discard` and `review` run in the repository named by the first folder of the paths you pass (`worklog commit example.com/app/profile.cgi -m "..."` runs in `example.com` on `app/profile.cgi`). Paths that name two repositories are refused; run once per repository. Plain `git` does not do this: `git status` in the container folder fails, use `worklog today`.

Exit codes: `0` success, `1` failure (an error line starting with `x` plus a hint). Nothing prompts **except the SFTP commands**, which may ask for the password (see their section).

## 3. Mapping User Requests to Commands

| The user says… | Run |
| --- | --- |
| "get the latest" / start of the day | `worklog pull` (`--all` for every site) |
| "I downloaded `profile.cgi` from the server" | `worklog sync <path>` |
| "I downloaded these six templates" | `worklog sync <a> <b> <c> …` — **one commit for all of them** |
| "I dropped a bunch of downloads in a folder" | `worklog sync --from <folder>` |
| "show me what it would do first" | add `--dry-run` to `sync`, `discard` or `commit` |
| "discard my changes and take the server copy" | `worklog discard <path>` |
| "commit my changes as *message*" | `worklog commit <files...> -m "<message>"` |
| "commit everything under this folder" | `worklog commit --dir <path> -m "<message>"` |
| "commit everything" | `worklog commit --all -m "<message>"` |
| "what's changed in my working tree?" | `worklog review` |
| "what did I do today / generate my report" | `worklog report` (`--all` for every site) |
| "…with the line counts" | `worklog report --stats` |
| "…show me the actual code I changed" | `worklog report --code` |
| "what did I do this week / last N days" | `worklog report --last 7` |
| "what files did I change on <date>" | `worklog files -d YYYY-MM-DD` |
| "give me the paths of my edited files" | `worklog review --paths` (uncommitted) and `worklog files --paths` (committed, for a date) |
| "what days did I work recently" | `worklog log` |
| "give me something for standup" | `worklog report --format standup` |
| "copy the file list (for a spreadsheet)" | `worklog report --copy` |
| "the whole report, with the commits" | `worklog report --full` |
| "is everything on the server?" | `worklog verify` |
| "upload my changes to the server" | prepare `worklog upload <paths in order>` — **the person types it** |
| "get X from the server" | `worklog download <site>/<path>` (fetches + syncs) |
| "what changed on the server today" | `worklog sftp ls <site>/<dir> -r --since <today> --files` |
| "save the report to a file" | `worklog report -o <path outside the repo>.md` |
| "where am I / anything pending?" | `worklog today` or `worklog status` |
| "something is broken / I'm stuck mid-merge" | `worklog doctor` |

**Commit message style.** Imperative, sentence case, no trailing period, ~9 words. Name the *behavior*, not the file:

- `Fix the empty state of the archive page`
- `Keep the selected language after a reload`
- `Blog: show the author under each title`

An optional `Feature:` prefix is fine. Compound subjects joined with "and" are fine.

## 4. Command Contracts

### `worklog pull [--all] [--dry-run] [--no-restore]`

Fetch the remote (`config.remote`, default `origin`), bring its default branch (`refs/remotes/origin/HEAD`) into the snapshot branch — a fast-forward when the snapshot branch has no local SFTP commits, a normal merge otherwise — then merge the snapshot branch into `work`. Same safety model as `sync`: lock, safepoint, auto-stash popped before the merge, conflict report and exit 1 if a merge stops. A repository with no remote only merges the snapshot branch into `work`. `--all` runs it in every sibling repository (folders next to this one holding a `.git` and a `worklog.config.json`), continuing past failures and summarizing them. Run it before editing anything, and after a pull request is merged. `commit` warns, without refusing, when the remote default branch has commits `work` lacks: run `worklog pull` first, or the change lands on stale code.

### `worklog sync <files...>` / `worklog sync --from <dir>`

Import server downloads onto `main`, then merge into `work`.

**Precondition: the downloaded bytes are already sitting at the named path(s)** (or inside the drop folder).

**Batching is the default.** Every file named in one invocation becomes **one** `SFTP sync:` commit whose body lists each path. `--per-file` gives one commit per file.

**Directories and globs are refused, deliberately.** Expanding a directory would sweep in the user's *own uncommitted edits*, wipe them from the working tree, and publish them on `main` as though the server had sent them. Use `--from <folder>`: everything in a drop folder is a download by construction.

Order: validate → capture bytes to memory *and* to `.git/worklog/incoming/` → remove the download from the tree → auto-stash unrelated work → commit on `main` → return to `work` → **pop the stash** → merge → restore the original branch. The stash is popped *before* the merge on purpose: Git will not let you leave a conflicted merge, so a stash popped afterwards would be stranded.

Options: `-m <subject>`, `--per-file`, `--dry-run`/`-n`, `--yes` (allow a batch over `syncBatchLimit`), `--no-restore`.

A file identical to the version on `main` prints `!` and is skipped — report that as "already up to date", not an error. A file matching `.gitignore` is refused before anything is touched. Path lists are staged in chunks, so batches of thousands work on Windows.

**Bulk import.** `-m "initial dump: <what>"` makes a snapshot whose subject starts with `syncBaselineMarker`; reports count it in the footer instead of listing every file.

### `worklog discard <files...>`

Accept the downloaded server copy as authoritative, replacing the `work` version. Preconditions: on `work`; each file tracked on `work` and present on `main`; downloaded bytes on disk. Untracked files or files absent from `main` need `sync`. When every file already matches the server copy it still merges, pops the stash, says "Nothing to do" and exits 0. The superseded content stays in history and is pinned by a safepoint.

### `worklog commit [files...] -m "msg"`

Development commit on `work`. Refuses off `work` (`--any-branch` to override) and mid-merge. File arguments stage exactly those paths; `--dir <path>` stages every change under a directory (`--include-untracked` for new files); `--all` stages everything; no arguments commits what is staged; `--dry-run` lists and exits. Warns when a file is byte-identical to the server snapshot — usually a download that belongs in `sync`.

### `worklog review`

Read-only. Lists what is dirty in the working tree, grouped by directory, with per-file facts: state, line counts, whether it matches the server snapshot, CRLF, how many own vs snapshot commits touched it.

**It reports state; it never decides provenance.** Whether a changed file is a download or the user's own editing is not recoverable from the repository. It prints *both* the `sync` and the `commit` command for each group.

**Never chain `review` output into `sync` or `discard` automatically.** Ask the user which files are downloads.

`--dir`, `--json`, `--paths`, `--all`.

### `worklog report`

Read-only. **Default output is a plain path list**: every file changed in the range, one per line with the repository folder first (`example.com/app/profile.cgi`), committed in blue then uncommitted edits in red, one count line at the end. `--copy` puts it on the clipboard.

`--full` (implied by `--stats`, `--code`, `--format`, `--markdown`, `--group`, `-o`) is the whole report. Development commits are `main..work`, excluding merges and `SFTP sync:` subjects, so imports never inflate the numbers; the footer states what was excluded.

- Ranges (mutually exclusive): `-d <date>` (default today), `--since`/`--until`, `--last <n>`, `--commit <ref>`.
- Files are bullets grouped by real directory. A red `Not committed` list appears only when the range reaches today — it is work not yet recorded, not work done.
- `--stats` shows line counts; `--code` prints the changed lines within `--context`/`--max-file-lines`/`--max-lines` budgets; `--only <text>` narrows it.
- `--format terminal|markdown|json|standup`. JSON is `schemaVersion: 2`.
- `-o <file>`: extension `.md`/`.txt`/`.json`; a **tracked file is refused with no override** (the working tree is the deploy payload); inside the repo needs `--force`. Prefer writing outside the repository.

Bursts of activity are reported as plain facts. The tool does **not** estimate hours worked.

### `worklog verify` / `upload` / `download` / `sftp ls` / `sftp cat`

The only commands that talk to the server. Each site's `worklog.config.json` needs an `"sftp"` block (`host`, `username`, `port`, `remoteRoot`, and optionally `privateKey` or `passwordFile`). A connection is opened per command and closed at the end.

**Who may do what — built into the tool:**

- **Reads** (`verify`, `download`, `sftp ls`, `sftp cat`) may use a `privateKey` or a stored password (`passwordFile`), so an assistant can run them unattended. Without either they ask for the password and need a terminal.
- **`upload` never uses the key or the stored password.** It requires an interactive terminal, asks `Upload N files? [y/N]` (`--yes` skips only the question) and then the **password, typed by a person, every run**. No flag, variable or config removes that. **An assistant therefore cannot write to the live site:** prepare the exact `worklog upload <paths in order>` line, show the paths, and let the person type it. Then run `verify` and read the result.
- `download` writes only into the local working tree (reversible through git).
- `worklog sftp install-key <site>` is a one-time setup typed by the person: it appends the key's public half to the account's `authorized_keys` and reconnects with the key to prove it.

Command details:

- **`verify [paths]`** — read-only, byte-for-byte comparison of server vs working tree. A differing server copy is hashed and looked up among every version the repository holds of that path, giving: `same`, `NOT UPLOADED` (server has a version we hold; the only difference is our edit), `NOT MERGED` (server == snapshot tip, never merged into `work`; run `worklog doctor` then `worklog pull`), `SERVER CHANGED` (matches nothing we hold: someone changed it after our snapshot — red **ACTION NEEDED** banner with the `download` lines), `not there`. Default set = files **committed** in the range; uncommitted edits are listed as not checked (`--include-uncommitted` or name them). Also flags a `.cgi`/`.pl` without an execute bit or a world-writable file. Exit 1 when anything needs action.
- **`upload [paths]`** — same comparison, then only `NOT UPLOADED`/`not there` files, **in the order given**, creating missing folders and **keeping the server file's permission bits** (new files: 755 for `.cgi`/`.pl`, 644 otherwise). Reads bytes and mode back. Any `SERVER CHANGED`/`NOT MERGED` file stops the whole site's upload unless `--force`. Refuses to introduce CRLF line endings on a server file that has none.
- **`download <paths...>`** — fetches server copies into the working tree, then runs `sync` on them. Refuses a path with uncommitted edits unless `--force`. `--no-sync`, `--dry-run`, `-m`.
- **`--server <name>`** — works on every SFTP command. Without it the site's `defaultServer` is used. A `download` from a non-default server is not recorded as a snapshot.
- **`sftp servers`** — list the servers each site names; connects to nothing.
- **`sftp cat <file>`** — print part of a server file: `--head N`, `--tail N`, `--grep <regex>` (`-C n`), `-n`.
- **`sftp ls [dir]`** — `-r` (depth cap 12), `--since YYYY-MM-DD`, `--files` for bare `site/path` lines to pass to `download`.
- **There is no delete, rename or chmod.**

The comparison is by bytes, never by date. Suggested flow: after editing N files, propose the upload order (callers after the libraries they need), the person types `worklog upload <paths>`, then `worklog verify`; `same` everywhere = done, anything else = report it as urgent.

### `worklog files` / `log` / `today` / `status`

- `files` — files changed for any day, range or commit, with the commits that touched each. `--stats`, `--paths`, `--group none`.
- `log` — recent days with activity, newest first; tells you which dates to pass to `report -d`. `--last <n>` (default 30).
- `today` / `status` — read-only overviews; warn about unfinished merges or outstanding worklog stashes.

### `worklog doctor`

Diagnoses stuck merges, rebases, leftover worklog stashes (listing their untracked files), detached HEAD, wrong branch, `main` ahead of `work`, stale locks, interrupted runs, CRLF damage. Exit 1 only when critical.

- `--fix` applies only repairs that cannot lose anything (stale lock, fast-forward-only merge on a clean tree). Never `merge --abort`, `reset --hard`, `stash drop`, `clean` or `checkout -f`.
- `--pop-stash` restores a worklog stash, printing its contents first.
- `--lost` lists commits pinned under `refs/worklog/` that no branch reaches, with the `git cherry-pick` line for each.

## 5. Safety Model

Every mutating command (`sync`, `discard`, `commit`, `pull`) first:

1. **Takes an advisory lock** at `.git/worklog/lock`. Stale only when its process is gone *and* it is over an hour old.
2. **Writes a safepoint**: refs under `refs/worklog/undo/<id>/` pinning `main`, `work`, `HEAD` and any stash (including the untracked-files parent). Refs never expire, unlike the reflog.
3. **Journals the run** to `.git/worklog/journal/<id>.json`, so an interrupted run is detectable.

Nothing deletes a `refs/worklog/` ref.

### Rules for you, the assistant

1. **Never commit development work on `main`.** It is exclusively for `SFTP sync:` snapshots.
2. **Never rebase, force-push, `reset --hard`, or rewrite history.**
3. **Never delete or drop a stash.** Recover with `worklog doctor --pop-stash`.
4. **Never clean/checkout/restore the working tree without asking.** A modified file may be a download (→ `sync`), an authoritative copy (→ `discard`), or the user's work (→ `commit`). Run `worklog review` and ask.
5. **Never guess whether a file is a download.**
6. **Keep line endings as they are** (usually LF). A CR on a CGI shebang stops the server running it. `worklog doctor` flags CRLF damage.
7. **Never write reports over tracked files.** The working tree is the deploy payload.
8. **Never upload.** Prepare the command; a person types it.
9. Use `--dry-run` when the user is unsure, and show them the plan first.

### After acting, verify

- post-`sync`: `git log --oneline -3 main` shows the new `SFTP sync:` commit; `worklog today` shows "up to date with main".
- post-`discard`: `git diff main work -- <path>` is empty; the superseded commit is still in `git log --all`.
- post-`commit`: `git log --oneline -1 work` shows the message.
- After anything unexpected: `worklog doctor`.

### On a merge conflict

The repo is left on `work`, mid-merge, with the snapshot safe on `main`. The tool prints the conflicted files, the resolve sequence and any outstanding stash. Exit 1. Do **not** `git merge --abort` unless asked. Resolve (incoming = server version), `git add`, `git commit`, then `worklog doctor`.

## 6. Modifying the Tool Itself

TypeScript, Node ≥ 18, ESM (NodeNext — **relative imports need `.js` extensions**). `npm run build`, `npm run dev -- <cmd>`, `npm run typecheck`. Test against a throwaway repo.

```
src/index.ts                 commander wiring
src/commands/*.ts            one file per command, each exporting register<Name>Command(program)
src/git/repo.ts              GitService — the ONLY place that touches git
src/safety/                  safepoint.ts, lock.ts, conflict.ts
src/sync/                    resolve.ts, message.ts
src/report/                  generator.ts, spec.ts, group.ts, bursts.ts, diff.ts
src/report/render/           terminal.ts, markdown.ts, json.ts, standup.ts — pure (data, opts) => string
src/sftp/client.ts           SFTP session, password prompt, byte compare
src/config/, src/utils/, src/types/
```

Conventions: new command → `src/commands/<name>.ts` + wire in `index.ts`, wrapped in `runAction`. Expected failures → `throw new WorklogError(message, hint)`; never `process.exit` in command logic. New output format → a new renderer taking `ReportData`.

**Traps, all verified by experiment:**

- `git commit -- <paths>` commits the **working tree** for those paths, not the index, and refuses during a merge. Use `GitService.addAndCommit`.
- `commitPaths(msg, [])` with an empty array commits **everything staged**. Both helpers throw on an empty list.
- simple-git does not raise on commands that exit non-zero with empty stderr (`git diff --quiet`, `rev-parse -q --verify`) — detect state from output.
- You cannot `git checkout` out of a conflicted merge.
- `git stash list --format=%gs` renders as `On <branch>: <message>`; never assume `stash@{0}` is yours.
- Filenames can contain spaces; diffs are fetched per file with an explicit pathspec.
