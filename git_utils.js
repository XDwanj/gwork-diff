'use strict';

const vscode = require('vscode');
const cp = require('child_process');
const path = require('path');

const EMPTY_TREE_SHA = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
const EMPTY_DIFF_SCHEME = 'gwork-empty';
const MAX_GIT_CONCURRENCY = 10;

let activeGitJobs = 0;
const gitWaitQueue = [];

function withGitSlot(task) {
  return new Promise((resolve, reject) => {
    const run = () => {
      activeGitJobs += 1;
      Promise.resolve()
        .then(task)
        .then(resolve, reject)
        .finally(() => {
          activeGitJobs -= 1;
          const next = gitWaitQueue.shift();
          if (next) {
            next();
          }
        });
    };
    if (activeGitJobs < MAX_GIT_CONCURRENCY) {
      run();
    } else {
      gitWaitQueue.push(run);
    }
  });
}

// 与 VS Code 内置 vscode.git 扩展的 Status 枚举保持一致
const GitStatus = Object.freeze({
  INDEX_MODIFIED: 0,
  INDEX_ADDED: 1,
  INDEX_DELETED: 2,
  INDEX_RENAMED: 3,
  INDEX_COPIED: 4,
  MODIFIED: 5,
  DELETED: 6,
  UNTRACKED: 7,
  IGNORED: 8,
  INTENT_TO_ADD: 9,
  INTENT_TO_RENAME: 10,
  TYPE_CHANGED: 11,
});

function runGitRawTimed(repoPath, args) {
  return withGitSlot(
    () =>
      new Promise((resolve, reject) => {
        const startMs = Date.now();
        cp.execFile(
          'git',
          ['-c', 'core.quotepath=false', ...args],
          {
            cwd: repoPath,
            maxBuffer: 20 * 1024 * 1024,
          },
          (err, stdout, stderr) => {
            if (err) {
              reject(new Error((stderr || stdout || err.message || '').trim()));
              return;
            }
            resolve({ stdout, durationMs: Date.now() - startMs });
          }
        );
      })
  );
}

function runGitRaw(repoPath, args) {
  return runGitRawTimed(repoPath, args).then((res) => res.stdout);
}

function runGitQuiet(repoPath, args) {
  return withGitSlot(
    () =>
      new Promise((resolve) => {
        cp.execFile(
          'git',
          ['-c', 'core.quotepath=false', ...args],
          {
            cwd: repoPath,
            maxBuffer: 20 * 1024 * 1024,
          },
          (err, stdout, stderr) => {
            resolve({
              ok: !err,
              stdout: stdout || '',
              stderr: stderr || '',
            });
          }
        );
      })
  );
}

/**
 * 解析单条 `git diff --raw --numstat -M -z` 输出，合并状态与增删行数，避免两次扫描工作区。
 */
function parseRawNumstatZ(output) {
  if (!output) {
    return [];
  }
  const tokens = output.split('\0');
  const rawItems = [];
  const numMap = new Map();
  let i = 0;

  while (i < tokens.length) {
    const tok = tokens[i];
    if (!tok) {
      break;
    }
    if (tok.startsWith(':')) {
      // 格式: ":<oldmode> <newmode> <oldsha> <newsha> <status>"
      const lastSpace = tok.lastIndexOf(' ');
      const statusRaw = lastSpace >= 0 ? tok.slice(lastSpace + 1) : 'M';
      const letter = statusRaw[0] || 'M';
      if (letter === 'R' || letter === 'C') {
        if (i + 2 >= tokens.length) {
          break;
        }
        rawItems.push({ status: letter, old_path: tokens[i + 1], path: tokens[i + 2] });
        i += 3;
      } else {
        if (i + 1 >= tokens.length) {
          break;
        }
        rawItems.push({ status: letter, old_path: null, path: tokens[i + 1] });
        i += 2;
      }
      continue;
    }

    // numstat 段: "<ins>\t<del>\t<path>" 或重命名 "<ins>\t<del>\t\0<old>\0<new>\0"
    const parts = tok.split('\t');
    if (parts.length < 3) {
      i += 1;
      continue;
    }
    const ins = parts[0] === '-' ? null : Number.parseInt(parts[0], 10);
    const dels = parts[1] === '-' ? null : Number.parseInt(parts[1], 10);
    const pathPart = parts.slice(2).join('\t');
    if (pathPart === '') {
      if (i + 2 >= tokens.length) {
        break;
      }
      numMap.set(tokens[i + 2], { insertions: ins, deletions: dels });
      i += 3;
    } else {
      numMap.set(pathPart, { insertions: ins, deletions: dels });
      i += 1;
    }
  }

  return rawItems.map((item) => {
    const stat = numMap.get(item.path) || { insertions: null, deletions: null };
    return {
      status: item.status,
      old_path: item.old_path,
      path: item.path,
      insertions: stat.insertions,
      deletions: stat.deletions,
    };
  });
}

async function loadCommitDiff(repoPath, commitSha) {
  let parentSha = EMPTY_TREE_SHA;
  try {
    const parents = (await runGitRaw(repoPath, ['rev-list', '--parents', '-n', '1', commitSha])).trim().split(/\s+/);
    if (parents.length > 1) {
      parentSha = parents[1];
    }
  } catch {
    parentSha = EMPTY_TREE_SHA;
  }

  const diffOut = await runGitRaw(repoPath, ['diff', '--raw', '--numstat', '-M', '-z', parentSha, commitSha]);
  return { parentSha, files: parseRawNumstatZ(diffOut) };
}

async function getGitApi() {
  const ext = vscode.extensions.getExtension('vscode.git');
  if (!ext) {
    return undefined;
  }
  if (!ext.isActive) {
    await ext.activate();
  }
  return ext.exports?.getAPI ? ext.exports.getAPI(1) : undefined;
}

function toGitUri(gitApi, uri, ref) {
  if (gitApi && typeof gitApi.toGitUri === 'function') {
    return gitApi.toGitUri(uri, ref);
  }
  return uri.with({
    scheme: 'git',
    path: uri.path,
    query: JSON.stringify({ path: uri.fsPath, ref }),
  });
}

function formatLineStats(insertions, deletions) {
  const parts = [];
  if (typeof insertions === 'number' && insertions > 0) {
    parts.push(`+${insertions}`);
  }
  if (typeof deletions === 'number' && deletions > 0) {
    parts.push(`-${deletions}`);
  }
  return parts.join(' ');
}

function buildCompactFolderTree(rootPath, fileEntries, getRelPath, makeFolderNode) {
  const root = { dirs: new Map(), files: [] };

  for (const fileEntry of fileEntries) {
    const relPath = getRelPath(fileEntry);
    const parts = relPath.split(/[\\/]/).filter(Boolean);
    let current = root;
    for (let i = 0; i < parts.length - 1; i++) {
      const seg = parts[i];
      let next = current.dirs.get(seg);
      if (!next) {
        next = { name: seg, dirs: new Map(), files: [] };
        current.dirs.set(seg, next);
      }
      current = next;
    }
    current.files.push(fileEntry);
  }

  function toChildren(dirNode, parentRelPath) {
    const folderNodes = [];
    for (const seg of Array.from(dirNode.dirs.keys()).sort((a, b) => a.localeCompare(b))) {
      let cur = dirNode.dirs.get(seg);
      const compactParts = [cur.name];
      while (cur.dirs.size === 1 && cur.files.length === 0) {
        const onlyChild = cur.dirs.values().next().value;
        compactParts.push(onlyChild.name);
        cur = onlyChild;
      }
      const label = compactParts.join('/');
      const relPath = parentRelPath ? `${parentRelPath}/${label}` : label;
      const children = toChildren(cur, relPath);
      const allFiles = [];
      for (const child of children) {
        if (child.allFiles) {
          allFiles.push(...child.allFiles);
        } else {
          allFiles.push(child);
        }
      }
      folderNodes.push(makeFolderNode({ label, relPath, absPath: path.join(rootPath, relPath), children, allFiles }));
    }

    const sortedFiles = [...dirNode.files].sort((a, b) => {
      const nameA = path.basename(getRelPath(a));
      const nameB = path.basename(getRelPath(b));
      const cmp = nameA.localeCompare(nameB);
      if (cmp !== 0) {
        return cmp;
      }
      return Number(Boolean(a.isStaged)) - Number(Boolean(b.isStaged));
    });

    return [...folderNodes, ...sortedFiles];
  }

  return toChildren(root, '');
}

function buildCompareFileDiffUris(gitApi, fileEntry) {
  const { repoPath, baseRef, targetRef, file } = fileEntry;
  const targetUri = vscode.Uri.file(path.join(repoPath, file.path));
  const oldUri = file.old_path ? vscode.Uri.file(path.join(repoPath, file.old_path)) : targetUri;

  const isAdded = file.status === 'A' || file.status === 'U' || baseRef === EMPTY_TREE_SHA;
  const isDeleted = file.status === 'D';

  const originalUri = isAdded ? undefined : toGitUri(gitApi, oldUri, baseRef);
  let modifiedUri;
  if (isDeleted) {
    modifiedUri = undefined;
  } else if (targetRef) {
    modifiedUri = toGitUri(gitApi, targetUri, targetRef);
  } else {
    modifiedUri = targetUri;
  }

  return { labelUri: targetUri, originalUri, modifiedUri };
}

function toEmptyDiffUri(labelUri) {
  return vscode.Uri.from({
    scheme: EMPTY_DIFF_SCHEME,
    path: labelUri.path,
    query: 'empty',
  });
}

async function openSingleDiff(gitApi, labelUri, originalUri, modifiedUri, title) {
  if (!originalUri && modifiedUri) {
    await vscode.commands.executeCommand('vscode.diff', toEmptyDiffUri(labelUri), modifiedUri, title);
    return;
  }
  if (originalUri && !modifiedUri) {
    await vscode.commands.executeCommand('vscode.diff', originalUri, toEmptyDiffUri(labelUri), title);
    return;
  }
  await vscode.commands.executeCommand('vscode.diff', originalUri, modifiedUri, title);
}

async function openMultiDiff(title, resources) {
  if (!resources || resources.length === 0) {
    vscode.window.showInformationMessage('GWork Diff: No changed files to open.');
    return;
  }
  await vscode.commands.executeCommand('vscode.changes', title, resources);
}

module.exports = {
  EMPTY_TREE_SHA,
  EMPTY_DIFF_SCHEME,
  GitStatus,
  runGitRaw,
  runGitRawTimed,
  runGitQuiet,
  parseRawNumstatZ,
  loadCommitDiff,
  getGitApi,
  toGitUri,
  toEmptyDiffUri,
  formatLineStats,
  buildCompactFolderTree,
  buildCompareFileDiffUris,
  openSingleDiff,
  openMultiDiff,
};
