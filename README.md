# GworkDiff

Self-contained VS Code extension providing two native Source Control views tailored for multi-root and multi-repo Git workspaces (including optional `gworkflow` `.gwork-meta.json` support, with full fallback for standard Git repos):

- **GWork Uncommitted**: Workspace-grouped uncommitted changes with compact folder tree, native Multi-Diff (`vscode.changes`), inline Stage/Unstage/Discard/Commit/Push, and zero external dependencies.
- **GWork Compare**: Native Compare References view with dynamic `merge-base → Working Tree` comparison, per-commit expandable compact trees, `Set Compare Base...` workspace overrides, branch review, custom two-reference comparisons (Three-Dot / Two-Dot toggle & Swap), streaming workspace refresh, and self-healing racy-git index optimization.

## Baseline Resolution Order

For each repository in **GWork Compare** (Working Tree mode), the baseline is resolved automatically in order:

1. Per-workspace override (`Set Compare Base...` right-click menu) or `gworkDiff.defaultBaseRef`
2. Optional `.gwork-meta.json` static `base_commit` (when `gworkDiff.preferMetaBaseCommit` is `true` and valid)
3. Dynamic `merge-base` against:
   - `.gwork-meta.json` `base` branch (if present)
   - `git config branch.<current>.vscode-merge-base`
   - `refs/remotes/origin/HEAD`
   - `gworkDiff.baseBranches` candidates (`origin/main`, `origin/master`, `origin/develop`, `main`, `master`, `develop`)
   - `@{upstream}`
4. Validated `.gwork-meta.json` `base_commit` fallback
5. `HEAD → Working Tree` fallback (never silently drops local changes on non-standard or remote-less branches)

## Install from GitHub Releases

Download the `.vsix` from [Releases](https://github.com/XDwanj/gwork-diff/releases) and install via VS Code CLI:

```bash
code --install-extension gwork-diff-*.vsix --force
```

Or using `code-install`:

```bash
code-install github.com/XDwanj/gwork-diff
```

## Development & Release

```bash
npm run check
npm test
npm run package
```

Push a semver tag (e.g. `git tag v0.2.0 && git push origin v0.2.0`) to trigger GitHub Actions to run tests, package the `.vsix`, and publish a GitHub Release automatically.
