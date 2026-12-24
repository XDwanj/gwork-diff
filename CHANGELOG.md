# Changelog

## 0.2.1

- Merge non-symlink sibling Git repositories (such as cloned `proto` / `share` repos) alongside `.gwork-meta.json` worktrees in `GWork Compare`, while skipping shared symlinks like `docs` / `linters`.
- Prefer tracking `@{upstream}` (e.g. `origin/release`) before `origin/HEAD` when checked out on integration/release branches (`release`, `release/*`, `develop`, `main`, `master`), keeping feature branches aligned with `origin/HEAD` / trunk.
- Make `GWork Uncommitted` refresh actively invoke `vscode.git` `repo.status()` (prioritizing currently dirty repos first) so externally committed worktree changes clear stale cache immediately, plus right-click `Refresh Status` on workspace and repo nodes.

## 0.2.0

- Extracted into standalone repository `XDwanj/gwork-diff` (`displayName`: `GworkDiff`) with automated VSIX packaging via GitHub Actions.
- Removed hardcoded `master` assumptions and decoupled from `gworkflow` conventions via VS Code configuration (`gworkDiff.defaultBaseRef`, `gworkDiff.baseBranches`, `gworkDiff.preferMetaBaseCommit`, `gworkDiff.trunkFolderNames`, `gworkDiff.skipTrunkFoldersInCompare`, `gworkDiff.metadataFile`).
- Added universal 6-level `merge-base` fallback chain (including `branch.<cur>.vscode-merge-base`, `origin/HEAD`, `@{upstream}`, and `HEAD → Working Tree` fallback).
- Added right-click `Set Compare Base...` and `Reset Compare Base to Auto` for workspace groups in `GWork Compare`.
- Improved repo baseline display label (e.g. `origin/main (7adc54f3) → Working Tree`).
- Added compact folder tree support inside commit diffs, streaming workspace refresh, lightweight command arguments, and `gwork-empty:` virtual document provider for Added/Untracked/Deleted diffs.
