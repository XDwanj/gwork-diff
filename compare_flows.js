'use strict';

const vscode = require('vscode');
const path = require('path');
const { scanWorkspaceDir, listWorkspaceRefs } = require('./repo_scanner');
const { getExtensionSettings, isTrunkFolderName } = require('./settings');

function pickPrimaryWorkspaceDir() {
  const folders = (vscode.workspace.workspaceFolders || []).filter((f) => f.uri.scheme === 'file');
  if (folders.length === 0) {
    return undefined;
  }
  const trunk = folders.find((f) => isTrunkFolderName(f.name, f.uri));
  return (trunk || folders[0]).uri.fsPath;
}

function pickRefWithQuickPick(dirPath, { title, placeholder, defaultValue = '', extraItems = [] }) {
  return new Promise((resolve) => {
    const qp = vscode.window.createQuickPick();
    qp.title = title;
    qp.placeholder = placeholder;
    qp.matchOnDescription = true;
    qp.ignoreFocusOut = true;
    qp.busy = true;

    let baseItems = [...extraItems];
    let resolved = false;

    const finish = (val) => {
      if (resolved) {
        return;
      }
      resolved = true;
      qp.hide();
      qp.dispose();
      resolve(val);
    };

    const syncItems = (inputVal) => {
      const trimmed = (inputVal || '').trim();
      if (!trimmed) {
        qp.items = baseItems;
        return;
      }
      const exact = baseItems.some((it) => it.refValue === trimmed || it.label === trimmed);
      if (exact) {
        qp.items = baseItems;
      } else {
        qp.items = [
          {
            label: `$(tag) Use custom ref: ${trimmed}`,
            description: 'Custom branch / commit SHA / tag',
            refValue: trimmed,
            alwaysShow: true,
          },
          ...baseItems,
        ];
      }
    };

    qp.items = baseItems;
    if (defaultValue) {
      qp.value = defaultValue;
    }

    qp.onDidChangeValue((val) => syncItems(val));
    qp.onDidAccept(() => {
      const selected = qp.selectedItems[0];
      if (selected && typeof selected.refValue === 'string') {
        finish(selected.refValue);
        return;
      }
      const typed = qp.value.trim();
      finish(typed || undefined);
    });
    qp.onDidHide(() => finish(undefined));
    qp.show();

    listWorkspaceRefs(dirPath)
      .then((refs) => {
        if (resolved) {
          return;
        }
        const refItems = refs.map((r) => ({
          label: r.name,
          description: `${r.shortSha}${r.relDate ? ` · ${r.relDate}` : ''}${r.repoCount > 1 ? ` · ${r.repoCount} repos` : ''}`,
          refValue: r.name,
        }));
        baseItems = [...extraItems, ...refItems];
        qp.busy = false;
        syncItems(qp.value);
      })
      .catch(() => {
        if (!resolved) {
          qp.busy = false;
        }
      });
  });
}

async function runReviewBranchFlow(compareProvider) {
  const dir = pickPrimaryWorkspaceDir();
  if (!dir) {
    vscode.window.showWarningMessage('GWork Diff: No workspace folder is currently open.');
    return;
  }

  const branch = await pickRefWithQuickPick(dir, {
    title: 'Review Branch (Merge-Base)',
    placeholder: 'Select a recent branch or type any branch / ref name',
  });
  if (!branch) {
    return;
  }

  const modeChoice = await vscode.window.showQuickPick(
    [
      { label: 'Compare directly (fast)', fetch: false },
      { label: 'Fetch origin first, then compare', fetch: true },
    ],
    { placeHolder: `Review branch: ${branch}` }
  );
  if (!modeChoice) {
    return;
  }

  const { changes, checkedRepos, matchedBranchRepos } = await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: `GWork Compare: Reviewing branch ${branch}...`,
    },
    () => scanWorkspaceDir(dir, { branch, doFetch: modeChoice.fetch })
  );

  if (matchedBranchRepos === 0) {
    vscode.window.showWarningMessage(
      `GWork Compare: Branch "${branch}" not found across ${checkedRepos} repo(s). Try with Fetch origin.`
    );
    return;
  }
  if (changes.length === 0) {
    vscode.window.showInformationMessage(`GWork Compare: Branch "${branch}" has no unmerged file changes.`);
    return;
  }

  const baseName = changes[0]?.behind_base || getExtensionSettings().baseBranches[0] || 'origin/main';
  compareProvider.addCustomComparison(`Review: ${branch}`, `merge-base → ${branch}`, changes, dir, {
    workspacePath: dir,
    workspaceLabel: path.basename(dir),
    leftRef: baseName,
    rightRef: branch,
    directBase: false,
    isBranchReview: true,
  });
  await vscode.commands.executeCommand('gworkDiff.compare.focus');
}

async function runCustomTwoRefsFlow(compareProvider) {
  const folders = (vscode.workspace.workspaceFolders || []).filter((f) => f.uri.scheme === 'file');
  if (folders.length === 0) {
    vscode.window.showWarningMessage('GWork Diff: No workspace folder is currently open.');
    return;
  }

  const targetOptions = folders.map((f) => ({
    label: f.name,
    description: f.uri.fsPath,
    targetPath: f.uri.fsPath,
  }));
  const targetPick =
    targetOptions.length === 1
      ? targetOptions[0]
      : await vscode.window.showQuickPick(targetOptions, {
          placeHolder: 'Select workspace folder to compare references in',
          matchOnDescription: true,
        });
  if (!targetPick) {
    return;
  }

  const targetRef = await pickRefWithQuickPick(targetPick.targetPath, {
    title: `Compare (1/2: Target) — ${targetPick.label}`,
    placeholder: 'Choose what to compare (Working Tree, HEAD, branch, or custom SHA)',
    extraItems: [
      { label: '$(edit) Working Tree', description: 'Current local files (including uncommitted)', refValue: '' },
      { label: '$(git-commit) HEAD', description: 'Current HEAD commit', refValue: 'HEAD' },
    ],
  });
  if (targetRef === undefined) {
    return;
  }

  const targetLabel = targetRef || 'Working Tree';
  const defaultTrunk = getExtensionSettings().baseBranches[0] || 'origin/main';
  const baseRef = await pickRefWithQuickPick(targetPick.targetPath, {
    title: `Compare ${targetLabel} with... (2/2: Base) — ${targetPick.label}`,
    placeholder: `Choose base reference to compare against (e.g. ${defaultTrunk}, HEAD, branch, or SHA)`,
    extraItems: [
      { label: '$(git-commit) HEAD', description: 'Current HEAD commit', refValue: 'HEAD' },
    ],
  });
  if (!baseRef) {
    return;
  }

  const directBase = false;
  const { changes } = await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: `GWork Compare: ${targetLabel} with ${baseRef}...`,
    },
    () =>
      scanWorkspaceDir(targetPick.targetPath, {
        explicitBase: baseRef,
        directBase,
        branch: targetRef || null,
      })
  );

  if (changes.length === 0) {
    vscode.window.showInformationMessage(`GWork Compare: No changes comparing ${targetLabel} with ${baseRef}.`);
    return;
  }

  compareProvider.addCustomComparison(
    `${targetPick.label}: ${targetLabel} with ${baseRef} (...)`,
    `merge-base: ${baseRef} → ${targetLabel}`,
    changes,
    targetPick.targetPath,
    {
      workspacePath: targetPick.targetPath,
      workspaceLabel: targetPick.label,
      leftRef: baseRef,
      rightRef: targetRef,
      directBase,
      isBranchReview: false,
    }
  );
  await vscode.commands.executeCommand('gworkDiff.compare.focus');
}

async function rebuildCustomComparison(compareProvider, groupNode, nextMeta) {
  const { workspacePath, workspaceLabel, leftRef, rightRef, directBase } = nextMeta;
  const targetLabel = rightRef || 'Working Tree';
  const modeTag = directBase ? '..' : '...';
  const modeLabel = directBase ? 'two-dot direct' : 'three-dot merge-base';

  const { changes } = await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: `GWork Compare: ${targetLabel} with ${leftRef} (${modeTag})...`,
    },
    () =>
      scanWorkspaceDir(workspacePath, {
        explicitBase: leftRef,
        directBase,
        branch: rightRef || null,
      })
  );

  if (changes.length === 0) {
    vscode.window.showInformationMessage(
      `GWork Compare: No changes comparing ${targetLabel} with ${leftRef} (${modeLabel}).`
    );
    return;
  }

  compareProvider.replaceCustomComparison(
    groupNode.id,
    `${workspaceLabel}: ${targetLabel} with ${leftRef} (${modeTag})`,
    `${modeLabel}: ${leftRef} → ${targetLabel}`,
    changes,
    workspacePath,
    nextMeta
  );
}

async function runSwapCustomComparison(compareProvider, groupNode) {
  if (!groupNode || !groupNode.isCustom || !groupNode.meta) {
    vscode.window.showWarningMessage('GWork Compare: This comparison cannot be swapped.');
    return;
  }
  const { workspacePath, workspaceLabel, leftRef, rightRef, directBase } = groupNode.meta;
  const newBase = rightRef || 'HEAD';
  const newTarget = leftRef;
  if (!rightRef) {
    vscode.window.showInformationMessage(
      `GWork Compare: Working Tree cannot be base; swapped to ${newTarget} with HEAD.`
    );
  }
  await rebuildCustomComparison(compareProvider, groupNode, {
    workspacePath,
    workspaceLabel,
    leftRef: newBase,
    rightRef: newTarget,
    directBase,
    isBranchReview: false,
  });
}

async function runToggleComparisonMode(compareProvider, groupNode) {
  if (!groupNode || !groupNode.isCustom || !groupNode.meta) {
    vscode.window.showWarningMessage('GWork Compare: Cannot switch mode for this comparison.');
    return;
  }
  await rebuildCustomComparison(compareProvider, groupNode, {
    ...groupNode.meta,
    directBase: !groupNode.meta.directBase,
    isBranchReview: false,
  });
}

async function runSetWorkspaceBaseFlow(compareProvider, groupNode) {
  if (!groupNode || groupNode.isCustom || !groupNode.key) {
    vscode.window.showWarningMessage('GWork Compare: Only workspace groups support setting a compare base.');
    return;
  }
  const current = compareProvider.getWorkspaceBaseOverride(groupNode.key);
  const pickedRef = await pickRefWithQuickPick(groupNode.key, {
    title: `Set Compare Base — ${groupNode.name}`,
    placeholder: current
      ? `Current base: ${current.baseRef}. Select a branch, tag, or commit SHA`
      : 'Select a branch, tag, or commit SHA to compare this workspace against',
    extraItems: [
      { label: '$(git-commit) HEAD', description: 'Compare Working Tree against HEAD only', refValue: 'HEAD' },
    ],
  });
  if (!pickedRef) {
    return;
  }

  const modePick = await vscode.window.showQuickPick(
    [
      {
        label: '$(git-merge) Three-Dot (merge-base, recommended)',
        description: `Compare from merge-base(${pickedRef}, HEAD) → Working Tree`,
        directBase: false,
      },
      {
        label: '$(git-compare) Two-Dot (direct)',
        description: `Compare directly from ${pickedRef} → Working Tree`,
        directBase: true,
      },
    ],
    { placeHolder: `Choose comparison mode for base "${pickedRef}"` }
  );
  if (!modePick) {
    return;
  }

  await compareProvider.setWorkspaceBaseOverride(groupNode.key, pickedRef, modePick.directBase);
}

module.exports = {
  runReviewBranchFlow,
  runCustomTwoRefsFlow,
  runSwapCustomComparison,
  runToggleComparisonMode,
  runSetWorkspaceBaseFlow,
};
