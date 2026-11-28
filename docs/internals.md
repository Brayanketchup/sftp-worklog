# Internals

How sftp-worklog avoids losing work, how a sync runs step by step, how the code is organized, and what is planned next. Back to the [README](../README.md).

## Never Losing Work

There is no remote. A commit that falls off a branch tip and gets garbage-collected is gone permanently, so every mutating command (`sync`, `discard`, `commit`) does three things before touching anything:

1. **Takes an advisory lock** at `.git/worklog/lock`, so two sessions sharing one working tree cannot interleave their checkouts and stashes. A lock counts as stale only when its process is gone *and* it is over an hour old.
2. **Writes a safepoint** — real refs under `refs/worklog/undo/<id>/` pinning the tips of `main`, `work`, `HEAD`, and any stash. Refs are used rather than the reflog because the reflog expires (30 days for unreachable commits) and `git gc --auto` runs implicitly. A ref never expires, stays invisible to `git branch` and `git log --all`, and pins a stash along with all three of its parents — including the third one, which is where `--include-untracked` hides files that vanished from your working tree.
3. **Journals the run** to `.git/worklog/journal/<id>.json`, so a run killed halfway is detectable afterwards instead of looking like an ordinary dirty tree.

Nothing ever deletes a `refs/worklog/` ref. `worklog doctor --lost` reads them and prints a `git cherry-pick` line for anything no branch can reach.

Sync additionally copies the captured bytes into `.git/worklog/incoming/<id>/` before disturbing the working tree, and verifies after writing that the file on disk is exactly the size it captured before staging it onto `main` — a truncated write must never become the authoritative server snapshot.

## How Sync Works Internally

The order of operations is designed so nothing is ever lost:

1. **Refuse a broken start.** An in-progress merge or an already-staged index aborts the run — sync needs sole control of the index, and you cannot switch branches mid-merge anyway.
2. **Content first.** The downloaded bytes are read into memory *and* copied into `.git/worklog/incoming/` before any Git operation, so a killed process still leaves them on disk.
3. **Pin everything.** A safepoint writes refs under `refs/worklog/` for every branch tip and stash.
4. **Clean tree.** The downloaded copy is removed from the working tree (tracked files reset to HEAD, new files deleted) — it lives in memory now. This guarantees the auto-stash never contains the synced file, which would otherwise make `git stash pop` fail after the merge reintroduces it.
5. **Stash.** If anything else is uncommitted, it is stashed (including untracked files), and the stash commit is pinned too.
6. **Snapshot.** On `main`: write bytes, verify the file on disk is the size that was captured, stage, prove the index holds exactly the expected paths, then commit. Identical content → skip.
7. **Pop, then merge.** On `work`: the stash is popped **first**, then `main` is merged in. That order matters — git refuses to leave a conflicted merge, so a stash popped afterwards would be stranded and its untracked files invisible.
8. **Restore.** Original branch checked out (unless `--no-restore`).

A conflict prints one recovery block — the conflicted files, the resolve sequence, and the stash contents including untracked files — and exits 1. The snapshot on `main` stands and is never rolled back.

Why `git commit -- <paths>` is never used anywhere in the tool: that form commits the **working tree** for those paths rather than the index, and refuses outright during a merge. Every commit here stages explicitly, asserts the index, and then commits the index.

## Architecture

```text
src/
  index.ts        CLI entry point (commander)
  commands/       One module per command (sync, commit, discard, review, report,
                  files, log, today, status, doctor)
  git/            GitService — all Git access isolated behind one class (simple-git)
  safety/         safepoint.ts (undo refs + journal), lock.ts, conflict.ts
  sync/           resolve.ts (path resolution, drop folder), message.ts (subject + body)
  report/         generator.ts (data), spec.ts (ranges), group.ts, bursts.ts, diff.ts
  report/render/  terminal.ts, markdown.ts, json.ts, standup.ts — pure (data, opts) => string
  sftp/           client.ts — one SftpSession per site per command, password prompt, byte compare
  config/         Config file loading with defaults
  utils/          Logger, error type, date helpers, repo-relative path helper
  types/          Shared interfaces (CommitInfo, FileChange, ReportData, PathFacts)
```

Design rules:

- Commands never call Git directly — everything goes through `GitService`, so swapping the Git backend or adding commands stays cheap.
- Report **data** (`buildReport`) is built separately from report **rendering**, so new output formats plug in as renderers without touching collection logic.
- Expected failures raise `WorklogError` with a message and a recovery hint; the shared `runAction` wrapper renders them cleanly and sets the exit code.
- Every mutating command takes a lock and writes a safepoint before its first mutation.
- Read-only commands call `git.setReadOnly(true)`, which makes every mutating method on `GitService` throw — so a reporting path that accidentally tried to change the repo fails loudly instead of quietly succeeding.

**Traps, all verified by experiment:**

- `git commit -- <paths>` commits the **working tree** for those paths, not the index, and refuses during a merge. Use `GitService.addAndCommit`.
- `commitPaths(msg, [])` with an empty array degrades to a bare `git commit` and commits everything staged. Both helpers throw on an empty list.
- simple-git does not raise on git commands that exit non-zero with empty stderr (`git diff --quiet`, `rev-parse -q --verify`) — detect state from output, not exit codes.
- You cannot `git checkout` out of a conflicted merge, so never plan cleanup that requires it.
- `git stash list --format=%gs` renders as `On <branch>: <message>`; never assume `stash@{0}` is yours.
- Filenames can contain spaces, so diffs are fetched per file with an explicit pathspec rather than parsed out of `diff --git` headers.

## Development

```bash
npm install
npm run dev -- report        # run from source via tsx
npm run typecheck            # tsc --noEmit
npm run build                # compile to dist/
```

[`automation-guide.md`](automation-guide.md) documents the tool for AI assistants that operate it on the user's behalf.

## Roadmap

Shipped in v0.3: batched snapshots, drop-folder imports, `--dry-run`, exact diffs in reports (`--code`),
range reports, `worklog files` / `log` / `review` / `doctor`, and the safepoint/undo-ref safety net.

- [ ] `worklog undo <id>` — restore a safepoint (the pins already exist; only the restore step is missing)
- [ ] HTML / PDF export
- [ ] Jira-friendly report format
- [ ] Automatic changelog generation
- [ ] Searchable file-history explorer
- [ ] Web dashboard, commit analytics

