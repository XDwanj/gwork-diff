# Changelog

## 0.2.0

- Extracted into standalone repository `XDwanj/gwork-diff` (`displayName`: `GworkDiff`) with automated VSIX packaging via GitHub Actions.
- Removed hardcoded `master` assumptions and decoupled from `gworkflow` conventions via VS Code configuration (`gworkDiff.defaultBaseRef`, `gworkDiff.baseBranches`, `gworkDiff.preferMetaBaseCommit`, `gworkDiff.trunkFolderNames`, `gworkDiff.skipTrunkFoldersInCompare`, `gworkDiff.metadataFile`).
- Added universal 6-level `merge-base` fallback chain (including `branch.<cur>.vscode-merge-base`, `origin/HEAD`, `@{upstream}`, and `HEAD → Working Tree` fallback).
- Added right-click `Set Compare Base...` and `Reset Compare Base to Auto` for workspace groups in `GWork Compare`.
- Improved repo baseline display label (e.g. `origin/main (7adc54f3) → Working Tree`).
- Added compact folder tree support inside commit diffs, streaming workspace refresh, lightweight command arguments, and `gwork-empty:` virtual document provider for Added/Untracked/Deleted diffs.
