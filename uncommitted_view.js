'use strict';

const vscode = require('vscode');
const path = require('path');
const {
  GitStatus,
  getGitApi,
  toGitUri,
  buildCompactFolderTree,
  openSingleDiff,
  openMultiDiff,
} = require('./git_utils');
const { isTrunkFolderName } = require('./settings');

const REFRESH_DEBOUNCE_MS = 150;

function statusBadge(status, isStaged) {
  switch (status) {
    case GitStatus.INDEX_ADDED:
      return 'A (Staged)';
    case GitStatus.INDEX_MODIFIED:
      return 'M (Staged)';
    case GitStatus.INDEX_DELETED:
      return 'D (Staged)';
    case GitStatus.INDEX_RENAMED:
      return 'R (Staged)';
    case GitStatus.INDEX_COPIED:
      return 'C (Staged)';
    case GitStatus.MODIFIED:
      return 'M';
    case GitStatus.DELETED:
      return 'D';
    case GitStatus.UNTRACKED:
    case GitStatus.INTENT_TO_ADD:
      return 'U';
    case GitStatus.INTENT_TO_RENAME:
      return 'R';
    case GitStatus.TYPE_CHANGED:
      return 'T';
    default:
      return isStaged ? 'Staged' : 'C';
  }
}

function buildDiffUrisForUncommitted(gitApi, fileEntry) {
  const isStaged = Boolean(fileEntry.isStaged);
  const status = fileEntry.change ? fileEntry.change.status : fileEntry.status;
  const uri = fileEntry.change ? fileEntry.change.uri : vscode.Uri.file(fileEntry.fsPath);
  const orig = fileEntry.change
    ? fileEntry.change.originalUri || uri
    : fileEntry.origFsPath
      ? vscode.Uri.file(fileEntry.origFsPath)
      : uri;

  if (isStaged) {
    if (status === GitStatus.INDEX_ADDED) {
      return { originalUri: undefined, modifiedUri: toGitUri(gitApi, uri, ''), titleSuffix: '(Staged)' };
    }
    if (status === GitStatus.INDEX_DELETED) {
      return { originalUri: toGitUri(gitApi, orig, 'HEAD'), modifiedUri: undefined, titleSuffix: '(Staged Deleted)' };
    }
    return {
      originalUri: toGitUri(gitApi, orig, 'HEAD'),
      modifiedUri: toGitUri(gitApi, uri, ''),
      titleSuffix: '(Staged)',
    };
  }

  if (status === GitStatus.UNTRACKED || status === GitStatus.INTENT_TO_ADD) {
    return { originalUri: undefined, modifiedUri: uri, titleSuffix: '(Untracked)' };
  }
  if (status === GitStatus.DELETED) {
    return { originalUri: toGitUri(gitApi, orig, ''), modifiedUri: undefined, titleSuffix: '(Deleted)' };
  }
  return { originalUri: toGitUri(gitApi, orig, ''), modifiedUri: uri, titleSuffix: '(Working Tree)' };
}

function collectRepoFileEntries(repo) {
  const state = repo.state;
  const entries = [];
  const seenWorking = new Set();

  for (const change of state.mergeChanges || []) {
    seenWorking.add(change.uri.fsPath);
    entries.push({ view: 'uncommitted', type: 'file', repo, change, isStaged: false, isMerge: true });
  }
  for (const change of state.workingTreeChanges || []) {
    if (seenWorking.has(change.uri.fsPath)) {
      continue;
    }
    seenWorking.add(change.uri.fsPath);
    entries.push({ view: 'uncommitted', type: 'file', repo, change, isStaged: false, isMerge: false });
  }
  for (const change of state.untrackedChanges || []) {
    if (seenWorking.has(change.uri.fsPath)) {
      continue;
    }
    seenWorking.add(change.uri.fsPath);
    entries.push({ view: 'uncommitted', type: 'file', repo, change, isStaged: false, isMerge: false });
  }
  for (const change of state.indexChanges || []) {
    entries.push({ view: 'uncommitted', type: 'file', repo, change, isStaged: true, isMerge: false });
  }

  entries.sort((a, b) => {
    if (a.isStaged !== b.isStaged) {
      return a.isStaged ? 1 : -1;
    }
    return a.change.uri.fsPath.localeCompare(b.change.uri.fsPath);
  });
  return entries;
}

function computeRepoSignature(repo, files) {
  const head = repo.state.HEAD?.name || repo.state.HEAD?.commit || '';
  const parts = files.map((f) => `${f.isStaged ? 'S' : 'W'}:${f.change.status}:${f.change.uri.fsPath}`);
  return `${head}|${parts.join('\n')}`;
}

function buildMultiDiffResourcesFromFiles(gitApi, fileEntries) {
  const resources = [];
  const byPath = new Map();
  for (const entry of fileEntries) {
    const key = entry.change.uri.fsPath;
    const existing = byPath.get(key);
    if (!existing) {
      byPath.set(key, { staged: entry.isStaged ? entry : null, working: entry.isStaged ? null : entry });
    } else if (entry.isStaged) {
      existing.staged = entry;
    } else {
      existing.working = entry;
    }
  }

  for (const pair of byPath.values()) {
    if (pair.staged && pair.working) {
      const uri = pair.working.change.uri;
      const orig = pair.staged.change.originalUri || uri;
      const originalUri =
        pair.staged.change.status === GitStatus.INDEX_ADDED ? undefined : toGitUri(gitApi, orig, 'HEAD');
      const modifiedUri = pair.working.change.status === GitStatus.DELETED ? undefined : uri;
      resources.push([uri, originalUri, modifiedUri]);
    } else {
      const single = pair.working || pair.staged;
      const { originalUri, modifiedUri } = buildDiffUrisForUncommitted(gitApi, single);
      resources.push([single.change.uri, originalUri, modifiedUri]);
    }
  }
  return resources;
}

function groupUncommittedByWorkspace(gitApi) {
  const folders = (vscode.workspace.workspaceFolders || []).filter((f) => f.uri.scheme === 'file');
  const folderOrder = new Map(folders.map((f, idx) => [f.uri.fsPath, idx]));
  const groups = new Map();

  // 先预填所有已打开的工作区，即使 0 未提交变更也保留显示，保持一一对应
  for (let idx = 0; idx < folders.length; idx++) {
    const f = folders[idx];
    const wsKey = f.uri.fsPath;
    groups.set(wsKey, {
      view: 'uncommitted',
      type: 'workspace',
      key: wsKey,
      name: f.name,
      order: idx,
      repos: [],
    });
  }

  if (gitApi) {
    for (const repo of gitApi.repositories || []) {
      const files = collectRepoFileEntries(repo);
      if (files.length === 0) {
        continue;
      }
      const wsFolder = vscode.workspace.getWorkspaceFolder(repo.rootUri);
      const wsKey = wsFolder ? wsFolder.uri.fsPath : path.dirname(repo.rootUri.fsPath);
      const wsName = wsFolder ? wsFolder.name : path.basename(wsKey);
      const repoName = path.basename(repo.rootUri.fsPath);
      const order = wsFolder && folderOrder.has(wsFolder.uri.fsPath) ? folderOrder.get(wsFolder.uri.fsPath) : 9999;

      let group = groups.get(wsKey);
      if (!group) {
        group = {
          view: 'uncommitted',
          type: 'workspace',
          key: wsKey,
          name: wsName,
          order,
          repos: [],
        };
        groups.set(wsKey, group);
      }
      group.repos.push({
        view: 'uncommitted',
        type: 'repo',
        workspaceName: wsName,
        name: repoName,
        repo,
        repoPath: repo.rootUri.fsPath,
        files,
        signature: computeRepoSignature(repo, files),
        treeCache: undefined,
      });
    }
  }

  const list = Array.from(groups.values());
  list.sort((a, b) => a.order - b.order || a.name.localeCompare(b.name));
  for (const group of list) {
    group.repos.sort((a, b) => a.name.localeCompare(b.name));
    for (const repoNode of group.repos) {
      repoNode.siblingRepoCount = group.repos.length;
    }
  }
  return list;
}

class UncommittedTreeProvider {
  constructor(context, onRepoChangedCallback) {
    this._context = context;
    this._onRepoChangedCallback = onRepoChangedCallback;
    this._onDidChangeTreeData = new vscode.EventEmitter();
    this.onDidChangeTreeData = this._onDidChangeTreeData.event;
    this._gitApi = undefined;
    this._repoSubscriptions = new Map();
    this._repoSignatures = new Map();
    this._dirtyRepoKeys = new Set();
    this._needsFullRefresh = false;
    this._disposables = [];
    this._refreshTimer = undefined;
    this._workspaceGroups = [];
    this._viewMode = context.globalState.get('gworkDiff.uncommittedViewMode', 'tree');
    vscode.commands.executeCommand('setContext', 'gworkDiff.uncommittedViewMode', this._viewMode);
  }

  get gitApi() {
    return this._gitApi;
  }

  async setViewMode(mode) {
    if (this._viewMode === mode) {
      return;
    }
    this._viewMode = mode;
    await this._context.globalState.update('gworkDiff.uncommittedViewMode', mode);
    await vscode.commands.executeCommand('setContext', 'gworkDiff.uncommittedViewMode', mode);
    this.refresh();
  }

  async init() {
    this._gitApi = await getGitApi();
    if (!this._gitApi) {
      return;
    }
    for (const repo of this._gitApi.repositories) {
      this._watchRepo(repo);
    }
    this._disposables.push(
      this._gitApi.onDidOpenRepository((repo) => {
        this._watchRepo(repo);
        this.scheduleFullRefresh();
      }),
      this._gitApi.onDidCloseRepository((repo) => {
        this._unwatchRepo(repo);
        this.scheduleFullRefresh();
      })
    );
    this.refresh();
  }

  _watchRepo(repo) {
    const key = repo.rootUri.fsPath;
    if (this._repoSubscriptions.has(key)) {
      return;
    }
    const files = collectRepoFileEntries(repo);
    this._repoSignatures.set(key, computeRepoSignature(repo, files));
    const sub = repo.state.onDidChange(() => this._scheduleRepoRefresh(key));
    this._repoSubscriptions.set(key, sub);
  }

  _unwatchRepo(repo) {
    const key = repo.rootUri.fsPath;
    const sub = this._repoSubscriptions.get(key);
    if (sub) {
      sub.dispose();
      this._repoSubscriptions.delete(key);
    }
    this._repoSignatures.delete(key);
    this._dirtyRepoKeys.delete(key);
  }

  _scheduleRepoRefresh(repoKey) {
    this._dirtyRepoKeys.add(repoKey);
    this._armTimer();
  }

  scheduleFullRefresh() {
    this._needsFullRefresh = true;
    this._armTimer();
  }

  _armTimer() {
    if (this._refreshTimer) {
      clearTimeout(this._refreshTimer);
    }
    this._refreshTimer = setTimeout(() => {
      this._refreshTimer = undefined;
      this._flushRefresh();
    }, REFRESH_DEBOUNCE_MS);
  }

  _flushRefresh() {
    if (this._needsFullRefresh || !this._gitApi) {
      this._needsFullRefresh = false;
      this._dirtyRepoKeys.clear();
      this.refresh();
      return;
    }

    const dirtyKeys = Array.from(this._dirtyRepoKeys);
    this._dirtyRepoKeys.clear();
    if (dirtyKeys.length === 0) {
      return;
    }

    const repoByKey = new Map(this._gitApi.repositories.map((r) => [r.rootUri.fsPath, r]));
    const affectedWorkspaces = new Set();
    const changedRepoKeys = [];

    for (const key of dirtyKeys) {
      const repo = repoByKey.get(key);
      if (!repo) {
        this.refresh();
        return;
      }
      const files = collectRepoFileEntries(repo);
      const nextSig = computeRepoSignature(repo, files);
      const prevSig = this._repoSignatures.get(key);
      if (nextSig === prevSig) {
        continue;
      }
      this._repoSignatures.set(key, nextSig);
      changedRepoKeys.push(key);

      let matchedGroup = null;
      let matchedRepoNode = null;
      for (const group of this._workspaceGroups) {
        const found = group.repos.find((r) => r.repoPath === key);
        if (found) {
          matchedGroup = group;
          matchedRepoNode = found;
          break;
        }
      }

      if ((files.length > 0 && !matchedRepoNode) || (files.length === 0 && matchedRepoNode)) {
        this.refresh();
        if (this._onRepoChangedCallback) {
          this._onRepoChangedCallback(changedRepoKeys);
        }
        return;
      }
      if (matchedRepoNode && matchedGroup) {
        matchedRepoNode.files = files;
        matchedRepoNode.signature = nextSig;
        matchedRepoNode.treeCache = undefined;
        affectedWorkspaces.add(matchedGroup);
      }
    }

    for (const group of affectedWorkspaces) {
      this._onDidChangeTreeData.fire(group);
    }
    if (changedRepoKeys.length > 0 && this._onRepoChangedCallback) {
      this._onRepoChangedCallback(changedRepoKeys);
    }
  }

  async _runRepoStatusBatch(repos, concurrency = 6) {
    const queue = repos.filter((r) => r && typeof r.status === 'function');
    if (queue.length === 0) {
      return;
    }
    let idx = 0;
    const workers = Array.from({ length: Math.min(concurrency, queue.length) }, async () => {
      while (idx < queue.length) {
        const repo = queue[idx++];
        try {
          await repo.status();
        } catch {
          // 忽略单个仓库瞬态失败
        }
      }
    });
    await Promise.all(workers);
  }

  /**
   * 主动调用 vscode.git 的 repo.status() 刷新真实 Git 状态，避免外部 CLI commit 后残留陈旧缓存。
   * 全局刷新时先刷新当前有变更的仓库立即更新 UI，再补刷其余仓库。
   */
  async refreshFromGit(node = null) {
    if (!this._gitApi) {
      this._gitApi = await getGitApi();
    }
    if (!this._gitApi) {
      this.refresh();
      return;
    }

    const allRepos = this._gitApi.repositories || [];
    let priorityRepos = [];
    let restRepos = [];

    if (node && node.type === 'repo' && node.repo) {
      priorityRepos = [node.repo];
    } else if (node && node.type === 'workspace' && node.key) {
      const wsPrefix = node.key + path.sep;
      priorityRepos = allRepos.filter((r) => {
        const p = r.rootUri.fsPath;
        return p === node.key || p.startsWith(wsPrefix);
      });
    } else {
      for (const repo of allRepos) {
        if (collectRepoFileEntries(repo).length > 0) {
          priorityRepos.push(repo);
        } else {
          restRepos.push(repo);
        }
      }
    }

    const changedKeys = [];
    const syncAndTrack = (repos) => {
      for (const repo of repos) {
        const key = repo.rootUri.fsPath;
        const nextSig = computeRepoSignature(repo, collectRepoFileEntries(repo));
        if (nextSig !== this._repoSignatures.get(key)) {
          changedKeys.push(key);
        }
      }
      this.refresh();
    };

    if (priorityRepos.length > 0) {
      await this._runRepoStatusBatch(priorityRepos);
      syncAndTrack(priorityRepos);
    }
    if (restRepos.length > 0) {
      await this._runRepoStatusBatch(restRepos);
      syncAndTrack(restRepos);
    }
    if (priorityRepos.length === 0 && restRepos.length === 0) {
      this.refresh();
    }
    if (changedKeys.length > 0 && this._onRepoChangedCallback) {
      this._onRepoChangedCallback(Array.from(new Set(changedKeys)));
    }
  }

  refresh() {
    this._workspaceGroups = groupUncommittedByWorkspace(this._gitApi);
    if (this._gitApi) {
      for (const repo of this._gitApi.repositories) {
        const key = repo.rootUri.fsPath;
        const files = collectRepoFileEntries(repo);
        this._repoSignatures.set(key, computeRepoSignature(repo, files));
      }
    }
    this._onDidChangeTreeData.fire();
  }

  getTreeItem(element) {
    if (element.type === 'workspace') {
      const totalFiles = element.repos.reduce((sum, r) => sum + r.files.length, 0);
      if (element.repos.length === 0) {
        const item = new vscode.TreeItem(element.name, vscode.TreeItemCollapsibleState.None);
        item.id = `u:ws:${element.key}`;
        item.description = 'No changes';
        item.contextValue = 'gworkWorkspaceEmpty';
        item.iconPath = new vscode.ThemeIcon('folder-library');
        item.tooltip = `${element.key}\nNo uncommitted changes`;
        return item;
      }
      const isTrunk = isTrunkFolderName(element.name);
      const collapsible = isTrunk
        ? vscode.TreeItemCollapsibleState.Collapsed
        : vscode.TreeItemCollapsibleState.Expanded;
      const item = new vscode.TreeItem(element.name, collapsible);
      item.id = `u:ws:${element.key}`;
      item.description = `${element.repos.length} repo${element.repos.length > 1 ? 's' : ''}, ${totalFiles} file${totalFiles > 1 ? 's' : ''}`;
      item.contextValue = 'gworkWorkspace';
      item.iconPath = new vscode.ThemeIcon('folder-library');
      item.tooltip = element.key;
      return item;
    }

    if (element.type === 'repo') {
      const branch = element.repo.state.HEAD?.name || element.repo.state.HEAD?.commit?.slice(0, 7) || '';
      const shouldExpand = !isTrunkFolderName(element.workspaceName) && element.siblingRepoCount === 1;
      const collapsible = shouldExpand
        ? vscode.TreeItemCollapsibleState.Expanded
        : vscode.TreeItemCollapsibleState.Collapsed;
      const item = new vscode.TreeItem(element.name, collapsible);
      item.id = `u:repo:${element.repoPath}`;
      item.description = branch ? `${branch} · ${element.files.length}` : `${element.files.length}`;
      item.contextValue = 'gworkRepo';
      item.iconPath = new vscode.ThemeIcon('repo');
      item.tooltip = element.repoPath;
      return item;
    }

    if (element.type === 'folder') {
      const item = new vscode.TreeItem(element.label, vscode.TreeItemCollapsibleState.Expanded);
      item.id = `u:dir:${element.repoPath}:${element.relPath}`;
      item.resourceUri = vscode.Uri.file(element.absPath);
      item.description = `${element.allFiles.length}`;
      item.contextValue = 'gworkFolder';
      item.iconPath = vscode.ThemeIcon.Folder;
      item.tooltip = element.absPath;
      return item;
    }

    const fileName = path.basename(element.change.uri.fsPath);
    const badge = statusBadge(element.change.status, element.isStaged);
    const item = new vscode.TreeItem(fileName, vscode.TreeItemCollapsibleState.None);
    item.id = `u:file:${element.isStaged ? 'S' : 'W'}:${element.change.uri.fsPath}`;
    item.resourceUri = element.change.uri;
    if (this._viewMode === 'tree') {
      item.description = element.isStaged ? 'Staged' : element.isMerge ? 'Merge' : undefined;
    } else {
      const relDir = path.dirname(path.relative(element.repo.rootUri.fsPath, element.change.uri.fsPath));
      const tag = element.isStaged ? ' [Staged]' : element.isMerge ? ' [Merge]' : '';
      item.description = relDir && relDir !== '.' ? `${relDir}${tag}` : tag.trim() || undefined;
    }
    item.contextValue = element.isStaged ? 'gworkFileStaged' : 'gworkFileWorking';
    item.tooltip = `${element.change.uri.fsPath} (${badge})`;
    item.command = {
      command: 'gworkDiff.openFileDiff',
      title: 'Open Changes',
      // 仅传递轻量纯数据，避免把整个 vscode.git Repository 对象缓存在 CommandsConverter / RPC 参数里
      arguments: [
        {
          view: 'uncommitted',
          type: 'file',
          repoPath: element.repo.rootUri.fsPath,
          fsPath: element.change.uri.fsPath,
          origFsPath: (element.change.originalUri || element.change.uri).fsPath,
          status: element.change.status,
          isStaged: element.isStaged,
        },
      ],
    };
    return item;
  }

  getChildren(element) {
    if (!element) {
      return this._workspaceGroups;
    }
    if (element.type === 'workspace') {
      return element.repos;
    }
    if (element.type === 'repo') {
      if (this._viewMode !== 'tree') {
        return element.files;
      }
      if (!element.treeCache) {
        element.treeCache = buildCompactFolderTree(
          element.repoPath,
          element.files,
          (f) => path.relative(element.repoPath, f.change.uri.fsPath),
          ({ label, relPath, absPath, children, allFiles }) => ({
            view: 'uncommitted',
            type: 'folder',
            workspaceName: element.workspaceName,
            repoName: element.name,
            repo: element.repo,
            repoPath: element.repoPath,
            label,
            relPath,
            absPath,
            children,
            allFiles,
          })
        );
      }
      return element.treeCache;
    }
    if (element.type === 'folder') {
      return element.children;
    }
    return [];
  }

  dispose() {
    if (this._refreshTimer) {
      clearTimeout(this._refreshTimer);
    }
    for (const sub of this._repoSubscriptions.values()) {
      sub.dispose();
    }
    this._repoSubscriptions.clear();
    this._repoSignatures.clear();
    this._dirtyRepoKeys.clear();
    for (const d of this._disposables) {
      d.dispose();
    }
    this._onDidChangeTreeData.dispose();
  }
}

async function openUncommittedFileDiff(gitApi, fileEntry) {
  const { originalUri, modifiedUri, titleSuffix } = buildDiffUrisForUncommitted(gitApi, fileEntry);
  const fsPath = fileEntry.change ? fileEntry.change.uri.fsPath : fileEntry.fsPath;
  const repoPath = fileEntry.repo ? fileEntry.repo.rootUri.fsPath : fileEntry.repoPath;
  const fileUri = fileEntry.change ? fileEntry.change.uri : vscode.Uri.file(fsPath);
  const fileName = path.basename(fsPath);
  const repoName = path.basename(repoPath);
  await openSingleDiff(gitApi, fileUri, originalUri, modifiedUri, `${fileName} (${repoName} ${titleSuffix})`);
}

async function openUncommittedMultiDiff(gitApi, node) {
  let title;
  let resources;
  if (node.type === 'folder') {
    title = `Uncommitted: ${node.workspaceName}/${node.repoName}/${node.relPath}`;
    resources = buildMultiDiffResourcesFromFiles(gitApi, node.allFiles);
  } else if (node.type === 'repo') {
    title = `Uncommitted: ${node.workspaceName}/${node.name}`;
    resources = buildMultiDiffResourcesFromFiles(gitApi, node.files);
  } else {
    title = `Uncommitted: ${node.name}`;
    resources = [];
    for (const repoNode of node.repos) {
      resources.push(...buildMultiDiffResourcesFromFiles(gitApi, repoNode.files));
    }
  }
  await openMultiDiff(title, resources);
}

module.exports = {
  UncommittedTreeProvider,
  groupUncommittedByWorkspace,
  openUncommittedFileDiff,
  openUncommittedMultiDiff,
};
