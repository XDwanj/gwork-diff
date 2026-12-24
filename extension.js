'use strict';

const vscode = require('vscode');
const fs = require('fs');
const path = require('path');
const { EMPTY_DIFF_SCHEME, GitStatus, getGitApi, toGitUri } = require('./git_utils');
const {
  UncommittedTreeProvider,
  groupUncommittedByWorkspace,
  openUncommittedFileDiff,
  openUncommittedMultiDiff,
} = require('./uncommitted_view');
const {
  CompareDecorationProvider,
  CompareTreeProvider,
  openCompareFileDiff,
  openCompareMultiDiff,
} = require('./compare_view');
const {
  runReviewBranchFlow,
  runCustomTwoRefsFlow,
  runSwapCustomComparison,
  runToggleComparisonMode,
  runSetWorkspaceBaseFlow,
} = require('./compare_flows');

function resolveNodeFsPath(node) {
  if (!node) {
    return undefined;
  }
  if (node.type === 'file') {
    return node.view === 'uncommitted' ? node.change?.uri?.fsPath : node.uri?.fsPath;
  }
  if (node.type === 'folder') {
    return node.absPath;
  }
  if (node.type === 'repo') {
    return node.repoPath;
  }
  if (node.type === 'workspace' || node.type === 'group') {
    return node.key;
  }
  return undefined;
}

function resolveNodeRelativePath(node) {
  if (!node || node.type !== 'file') {
    return undefined;
  }
  const fsPath = resolveNodeFsPath(node);
  if (!fsPath) {
    return undefined;
  }
  const wsFolder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(fsPath));
  if (wsFolder) {
    return path.relative(wsFolder.uri.fsPath, fsPath);
  }
  if (node.view === 'compare' && node.repoPath) {
    return path.relative(path.dirname(node.repoPath), fsPath);
  }
  if (node.repo) {
    return path.relative(node.repo.rootUri.fsPath, fsPath);
  }
  return undefined;
}

async function resolveOpenSourceUri(node, gitApi) {
  const fsPath = resolveNodeFsPath(node);
  if (!fsPath) {
    return undefined;
  }
  const fileUri = vscode.Uri.file(fsPath);

  if (node.view === 'compare' && node.type === 'file' && node.file) {
    if (node.file.status === 'D') {
      const oldUri = node.file.old_path ? vscode.Uri.file(path.join(node.repoPath, node.file.old_path)) : fileUri;
      return toGitUri(gitApi, oldUri, node.baseRef);
    }
    if (node.targetRef && !fs.existsSync(fsPath)) {
      return toGitUri(gitApi, fileUri, node.targetRef);
    }
  }

  if (node.view === 'uncommitted' && node.type === 'file' && !fs.existsSync(fsPath)) {
    const ref = node.isStaged ? 'HEAD' : '';
    return toGitUri(gitApi, fileUri, ref);
  }

  return fileUri;
}

function activate(context) {
  const compareProvider = new CompareTreeProvider(context);
  const uncommittedProvider = new UncommittedTreeProvider(context, (changedRepoPaths) => {
    compareProvider.scheduleRefreshForRepoPaths(changedRepoPaths);
  });

  const emptyDiffProviderSub = vscode.workspace.registerTextDocumentContentProvider(EMPTY_DIFF_SCHEME, {
    provideTextDocumentContent: () => '',
  });
  const compareDecorationSub = vscode.window.registerFileDecorationProvider(new CompareDecorationProvider());
  const uncommittedView = vscode.window.createTreeView('gworkDiff.uncommitted', {
    treeDataProvider: uncommittedProvider,
    showCollapseAll: true,
  });
  const compareView = vscode.window.createTreeView('gworkDiff.compare', {
    treeDataProvider: compareProvider,
    showCollapseAll: true,
  });

  uncommittedProvider.init().catch((err) => {
    vscode.window.showErrorMessage(`GWork Diff: Failed to initialize Git API: ${err.message}`);
  });

  const wsFoldersSub = vscode.workspace.onDidChangeWorkspaceFolders(() => {
    uncommittedProvider.scheduleFullRefresh();
    compareProvider.refreshActiveWorkspaces().catch(() => {});
  });

  const configSub = vscode.workspace.onDidChangeConfiguration((e) => {
    if (e.affectsConfiguration('gworkDiff')) {
      uncommittedProvider.scheduleFullRefresh();
      compareProvider.refreshActiveWorkspaces().catch(() => {});
    }
  });

  // ---- GWork Compare 命令 ----

  const cmdCompareReferences = vscode.commands.registerCommand('gworkDiff.compareReferences', async () => {
    const mode = await vscode.window.showQuickPick(
      [
        {
          label: '$(git-branch) Review Branch (Merge-Base)',
          description: 'Enter a branch name and compare from merge-base across repos',
          action: 'branch',
        },
        {
          label: '$(git-compare) Compare Two References',
          description: 'Compare target with base (GitLens order, defaults to merge-base)',
          action: 'twoRefs',
        },
      ],
      { placeHolder: 'Choose comparison type' }
    );
    if (!mode) {
      return;
    }
    try {
      if (mode.action === 'branch') {
        await runReviewBranchFlow(compareProvider);
      } else {
        await runCustomTwoRefsFlow(compareProvider);
      }
    } catch (err) {
      vscode.window.showErrorMessage(`GWork Compare: ${err.message}`);
    }
  });

  const cmdReviewBranch = vscode.commands.registerCommand('gworkDiff.reviewBranch', async () => {
    try {
      await runReviewBranchFlow(compareProvider);
    } catch (err) {
      vscode.window.showErrorMessage(`GWork Compare: ${err.message}`);
    }
  });

  const cmdRefreshCompare = vscode.commands.registerCommand('gworkDiff.refreshCompare', async () => {
    try {
      await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: 'GWork Compare: Refreshing comparisons...' },
        () => compareProvider.refreshActiveWorkspaces()
      );
    } catch (err) {
      vscode.window.showErrorMessage(`GWork Compare: ${err.message}`);
    }
  });

  const cmdClearCustomComparisons = vscode.commands.registerCommand('gworkDiff.clearCustomComparisons', () => {
    compareProvider.clearCustomComparisons();
  });

  const cmdRemoveCustomComparison = vscode.commands.registerCommand('gworkDiff.removeCustomComparison', (node) => {
    compareProvider.removeCustomComparison(node);
  });

  const cmdSwapCustomComparison = vscode.commands.registerCommand('gworkDiff.swapCustomComparison', async (node) => {
    try {
      await runSwapCustomComparison(compareProvider, node);
    } catch (err) {
      vscode.window.showErrorMessage(`GWork Compare: ${err.message}`);
    }
  });

  const cmdToggleComparisonMode = vscode.commands.registerCommand('gworkDiff.toggleComparisonMode', async (node) => {
    try {
      await runToggleComparisonMode(compareProvider, node);
    } catch (err) {
      vscode.window.showErrorMessage(`GWork Compare: ${err.message}`);
    }
  });

  const cmdSetWorkspaceBase = vscode.commands.registerCommand('gworkDiff.setWorkspaceBase', async (node) => {
    try {
      await runSetWorkspaceBaseFlow(compareProvider, node);
    } catch (err) {
      vscode.window.showErrorMessage(`GWork Compare: ${err.message}`);
    }
  });

  const cmdResetWorkspaceBase = vscode.commands.registerCommand('gworkDiff.resetWorkspaceBase', async (node) => {
    if (!node || node.isCustom || !node.key) {
      return;
    }
    try {
      await compareProvider.resetWorkspaceBaseOverride(node.key);
    } catch (err) {
      vscode.window.showErrorMessage(`GWork Compare: ${err.message}`);
    }
  });

  // ---- 原生 Diff & Multi-Diff 共享命令 ----

  const cmdOpenFileDiff = vscode.commands.registerCommand('gworkDiff.openFileDiff', async (fileEntry) => {
    if (!fileEntry) {
      return;
    }
    try {
      const gitApi = uncommittedProvider.gitApi || (await getGitApi());
      if (fileEntry.view === 'compare') {
        await openCompareFileDiff(gitApi, fileEntry);
      } else {
        await openUncommittedFileDiff(gitApi, fileEntry);
      }
    } catch (err) {
      vscode.window.showErrorMessage(`GWork Diff: ${err.message}`);
    }
  });

  const cmdOpenNodeMultiDiff = vscode.commands.registerCommand('gworkDiff.openNodeMultiDiff', async (node) => {
    if (!node) {
      return;
    }
    try {
      const gitApi = uncommittedProvider.gitApi || (await getGitApi());
      if (node.view === 'compare') {
        await openCompareMultiDiff(gitApi, node);
      } else {
        await openUncommittedMultiDiff(gitApi, node);
      }
    } catch (err) {
      vscode.window.showErrorMessage(`GWork Diff: ${err.message}`);
    }
  });

  const cmdOpenUncommittedPick = vscode.commands.registerCommand('gworkDiff.openUncommittedPick', async () => {
    try {
      const gitApi = uncommittedProvider.gitApi || (await getGitApi());
      const groups = groupUncommittedByWorkspace(gitApi).filter((g) => g.repos.length > 0);
      if (groups.length === 0) {
        vscode.window.showInformationMessage('GWork Diff: No uncommitted changes across open workspaces.');
        return;
      }
      const quickItems = groups.map((g) => ({
        label: g.name,
        description: g.repos.map((r) => `${r.name} (${r.files.length})`).join(', '),
        group: g,
      }));
      const picked = await vscode.window.showQuickPick(quickItems, {
        matchOnDescription: true,
        placeHolder: 'Select a workspace to open all uncommitted changes in Multi-Diff',
      });
      if (!picked) {
        return;
      }
      await openUncommittedMultiDiff(gitApi, picked.group);
    } catch (err) {
      vscode.window.showErrorMessage(`GWork Diff: ${err.message}`);
    }
  });

  // ---- 右键通用动作 ----

  const cmdOpenSourceFile = vscode.commands.registerCommand('gworkDiff.openSourceFile', async (node) => {
    try {
      const gitApi = uncommittedProvider.gitApi || (await getGitApi());
      const targetUri = await resolveOpenSourceUri(node, gitApi);
      if (!targetUri) {
        return;
      }
      await vscode.commands.executeCommand('vscode.open', targetUri);
    } catch (err) {
      vscode.window.showErrorMessage(`GWork Diff: ${err.message}`);
    }
  });

  const cmdRevealInExplorer = vscode.commands.registerCommand('gworkDiff.revealInExplorer', async (node) => {
    const fsPath = resolveNodeFsPath(node);
    if (!fsPath) {
      return;
    }
    try {
      await vscode.commands.executeCommand('revealInExplorer', vscode.Uri.file(fsPath));
    } catch (err) {
      vscode.window.showErrorMessage(`GWork Diff: ${err.message}`);
    }
  });

  const cmdOpenInTerminal = vscode.commands.registerCommand('gworkDiff.openInTerminal', (node) => {
    const fsPath = resolveNodeFsPath(node);
    if (!fsPath) {
      return;
    }
    const name = node.name || node.label || path.basename(fsPath);
    const term = vscode.window.createTerminal({ name, cwd: fsPath });
    term.show();
  });

  const cmdCopyPath = vscode.commands.registerCommand('gworkDiff.copyPath', async (node) => {
    const fsPath = resolveNodeFsPath(node);
    if (!fsPath) {
      return;
    }
    await vscode.env.clipboard.writeText(fsPath);
  });

  const cmdCopyRelativePath = vscode.commands.registerCommand('gworkDiff.copyRelativePath', async (node) => {
    const rel = resolveNodeRelativePath(node);
    if (!rel) {
      return;
    }
    await vscode.env.clipboard.writeText(rel);
  });

  const cmdCopyCommitSha = vscode.commands.registerCommand('gworkDiff.copyCommitSha', async (node) => {
    if (!node || !node.commit?.sha) {
      return;
    }
    await vscode.env.clipboard.writeText(node.commit.sha);
  });

  const cmdStageFile = vscode.commands.registerCommand('gworkDiff.stageFile', async (fileEntry) => {
    if (!fileEntry?.repo || !fileEntry?.change) {
      return;
    }
    try {
      await fileEntry.repo.add([fileEntry.change.uri.fsPath]);
    } catch (err) {
      vscode.window.showErrorMessage(`GWork Diff: Stage failed: ${err.message}`);
    }
  });

  const cmdUnstageFile = vscode.commands.registerCommand('gworkDiff.unstageFile', async (fileEntry) => {
    if (!fileEntry?.repo || !fileEntry?.change) {
      return;
    }
    try {
      await fileEntry.repo.revert([fileEntry.change.uri.fsPath]);
    } catch (err) {
      vscode.window.showErrorMessage(`GWork Diff: Unstage failed: ${err.message}`);
    }
  });

  const cmdDiscardFile = vscode.commands.registerCommand('gworkDiff.discardFile', async (fileEntry) => {
    if (!fileEntry?.repo || !fileEntry?.change) {
      return;
    }
    const filePath = fileEntry.change.uri.fsPath;
    const fileName = path.basename(filePath);
    const isUntracked =
      fileEntry.change.status === GitStatus.UNTRACKED || fileEntry.change.status === GitStatus.INTENT_TO_ADD;
    const actionLabel = isUntracked ? 'Delete File' : 'Discard Changes';
    const message = isUntracked
      ? `Delete untracked file "${fileName}" permanently?`
      : `Discard all uncommitted changes in "${fileName}"?`;

    const confirmed = await vscode.window.showWarningMessage(message, { modal: true }, actionLabel);
    if (confirmed !== actionLabel) {
      return;
    }
    try {
      await fileEntry.repo.clean([filePath]);
    } catch (err) {
      vscode.window.showErrorMessage(`GWork Diff: ${actionLabel} failed: ${err.message}`);
    }
  });

  const cmdStageAll = vscode.commands.registerCommand('gworkDiff.stageAll', async (node) => {
    if (!node || !node.repo) {
      return;
    }
    const entries = (node.type === 'folder' ? node.allFiles : node.files) || [];
    const paths = Array.from(new Set(entries.filter((f) => !f.isStaged).map((f) => f.change.uri.fsPath)));
    if (paths.length === 0) {
      return;
    }
    try {
      await node.repo.add(paths);
    } catch (err) {
      vscode.window.showErrorMessage(`GWork Diff: Stage all failed: ${err.message}`);
    }
  });

  const cmdUnstageAll = vscode.commands.registerCommand('gworkDiff.unstageAll', async (node) => {
    if (!node || !node.repo) {
      return;
    }
    const entries = (node.type === 'folder' ? node.allFiles : node.files) || [];
    const paths = Array.from(new Set(entries.filter((f) => f.isStaged).map((f) => f.change.uri.fsPath)));
    if (paths.length === 0) {
      vscode.window.showInformationMessage('GWork Diff: No staged changes to unstage.');
      return;
    }
    try {
      await node.repo.revert(paths);
    } catch (err) {
      vscode.window.showErrorMessage(`GWork Diff: Unstage all failed: ${err.message}`);
    }
  });

  const cmdDiscardAll = vscode.commands.registerCommand('gworkDiff.discardAll', async (node) => {
    if (!node || !node.repo) {
      return;
    }
    const entries = (node.type === 'folder' ? node.allFiles : node.files) || [];
    const paths = Array.from(new Set(entries.filter((f) => !f.isStaged).map((f) => f.change.uri.fsPath)));
    if (paths.length === 0) {
      return;
    }
    const label = node.type === 'folder' ? node.relPath : node.name;
    const confirmed = await vscode.window.showWarningMessage(
      `Discard all ${paths.length} uncommitted file(s) in "${label}"? Untracked files will be deleted permanently.`,
      { modal: true },
      'Discard All'
    );
    if (confirmed !== 'Discard All') {
      return;
    }
    try {
      await node.repo.clean(paths);
    } catch (err) {
      vscode.window.showErrorMessage(`GWork Diff: Discard all failed: ${err.message}`);
    }
  });

  const cmdCommitRepo = vscode.commands.registerCommand('gworkDiff.commitRepo', async (node) => {
    if (!node || node.type !== 'repo' || !node.repo) {
      return;
    }
    const repo = node.repo;
    const stagedCount = (repo.state.indexChanges || []).length;
    const unstagedEntries = (node.files || []).filter((f) => !f.isStaged);
    let stageAllPaths = [];

    if (stagedCount === 0) {
      if (unstagedEntries.length === 0) {
        vscode.window.showInformationMessage(`GWork Diff: No changes to commit in ${node.name}.`);
        return;
      }
      const answer = await vscode.window.showInformationMessage(
        `No staged changes in "${node.name}". Stage all ${unstagedEntries.length} file(s) and commit?`,
        { modal: true },
        'Stage All & Commit'
      );
      if (answer !== 'Stage All & Commit') {
        return;
      }
      stageAllPaths = Array.from(new Set(unstagedEntries.map((f) => f.change.uri.fsPath)));
    }

    const branch = repo.state.HEAD?.name || 'HEAD';
    const messageInput = await vscode.window.showInputBox({
      prompt: `Commit message for ${node.name} (${branch})`,
      placeHolder: 'e.g. feat(device): ...',
      ignoreFocusOut: true,
    });
    const message = (messageInput || '').trim();
    if (!message) {
      return;
    }

    try {
      if (stageAllPaths.length > 0) {
        await repo.add(stageAllPaths);
      }
      await repo.commit(message);
      const nextAction = await vscode.window.showInformationMessage(`Committed to ${node.name} (${branch}).`, 'Push');
      if (nextAction === 'Push') {
        await vscode.window.withProgress(
          { location: vscode.ProgressLocation.Notification, title: `GWork Diff: Pushing ${node.name} (${branch})...` },
          () => {
            if (repo.state.HEAD?.upstream) {
              return repo.push();
            }
            return repo.push('origin', branch, true);
          }
        );
        vscode.window.showInformationMessage(`Pushed ${node.name} (${branch}).`);
      }
    } catch (err) {
      vscode.window.showErrorMessage(`GWork Diff: Commit/Push failed: ${err.message}`);
    }
  });

  // ---- 视图刷新与 Tree/List 切换 ----

  const cmdRefreshUncommitted = vscode.commands.registerCommand('gworkDiff.refreshUncommitted', async () => {
    try {
      await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: 'GWork Uncommitted: Refreshing Git status...' },
        () => uncommittedProvider.refreshFromGit()
      );
    } catch (err) {
      vscode.window.showErrorMessage(`GWork Diff: Refresh failed: ${err.message}`);
    }
  });
  const cmdRefreshUncommittedNode = vscode.commands.registerCommand('gworkDiff.refreshUncommittedNode', async (node) => {
    if (!node) {
      return;
    }
    try {
      await uncommittedProvider.refreshFromGit(node);
    } catch (err) {
      vscode.window.showErrorMessage(`GWork Diff: Refresh failed: ${err.message}`);
    }
  });
  const cmdUncommittedViewAsTree = vscode.commands.registerCommand('gworkDiff.uncommittedViewAsTree', () =>
    uncommittedProvider.setViewMode('tree')
  );
  const cmdUncommittedViewAsList = vscode.commands.registerCommand('gworkDiff.uncommittedViewAsList', () =>
    uncommittedProvider.setViewMode('list')
  );
  const cmdCompareViewAsTree = vscode.commands.registerCommand('gworkDiff.compareViewAsTree', () =>
    compareProvider.setViewMode('tree')
  );
  const cmdCompareViewAsList = vscode.commands.registerCommand('gworkDiff.compareViewAsList', () =>
    compareProvider.setViewMode('list')
  );

  context.subscriptions.push(
    emptyDiffProviderSub,
    compareDecorationSub,
    uncommittedProvider,
    compareProvider,
    uncommittedView,
    compareView,
    wsFoldersSub,
    configSub,
    cmdCompareReferences,
    cmdReviewBranch,
    cmdRefreshCompare,
    cmdClearCustomComparisons,
    cmdRemoveCustomComparison,
    cmdSwapCustomComparison,
    cmdToggleComparisonMode,
    cmdSetWorkspaceBase,
    cmdResetWorkspaceBase,
    cmdOpenFileDiff,
    cmdOpenNodeMultiDiff,
    cmdOpenUncommittedPick,
    cmdOpenSourceFile,
    cmdRevealInExplorer,
    cmdOpenInTerminal,
    cmdCopyPath,
    cmdCopyRelativePath,
    cmdCopyCommitSha,
    cmdStageFile,
    cmdUnstageFile,
    cmdDiscardFile,
    cmdStageAll,
    cmdUnstageAll,
    cmdDiscardAll,
    cmdCommitRepo,
    cmdRefreshUncommitted,
    cmdRefreshUncommittedNode,
    cmdUncommittedViewAsTree,
    cmdUncommittedViewAsList,
    cmdCompareViewAsTree,
    cmdCompareViewAsList
  );
}

function deactivate() {}

module.exports = { activate, deactivate, resolveOpenSourceUri };
