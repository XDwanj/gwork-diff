'use strict';

const vscode = require('vscode');
const fs = require('fs');
const path = require('path');
const {
  loadCommitDiff,
  formatLineStats,
  buildCompactFolderTree,
  buildCompareFileDiffUris,
  openSingleDiff,
  openMultiDiff,
} = require('./git_utils');
const { hasGworkMeta, discoverSingleRepoEntry, inspectRepo, scanWorkspaceDir } = require('./repo_scanner');
const { getExtensionSettings, isTrunkFolderName } = require('./settings');

const AUTO_REFRESH_DEBOUNCE_MS = 450;
const CUSTOM_COMPARISONS_STATE_KEY = 'gworkDiff.customComparisons';
const WORKSPACE_BASES_STATE_KEY = 'gworkDiff.workspaceBaseOverrides';
const COMPARE_DECORATION_SCHEME = 'gwork-compare';

const STATUS_DECORATION_MAP = Object.freeze({
  A: { badge: 'A', color: 'gitDecoration.addedResourceForeground', tooltip: 'Added' },
  U: { badge: 'U', color: 'gitDecoration.untrackedResourceForeground', tooltip: 'Untracked' },
  M: { badge: 'M', color: 'gitDecoration.modifiedResourceForeground', tooltip: 'Modified' },
  D: { badge: 'D', color: 'gitDecoration.deletedResourceForeground', tooltip: 'Deleted' },
  R: { badge: 'R', color: 'gitDecoration.renamedResourceForeground', tooltip: 'Renamed' },
  C: { badge: 'C', color: 'gitDecoration.addedResourceForeground', tooltip: 'Copied' },
  T: { badge: 'T', color: 'gitDecoration.modifiedResourceForeground', tooltip: 'Type Changed' },
});

function summarizeFolderStatus(files) {
  if (!files || files.length === 0) {
    return 'M';
  }
  const statuses = new Set(files.map((f) => f.file?.status || 'M'));
  if (Array.from(statuses).every((s) => s === 'A' || s === 'U' || s === 'C')) {
    return 'A';
  }
  if (Array.from(statuses).every((s) => s === 'D')) {
    return 'D';
  }
  return 'M';
}

function makeCompareDecorationUri(fileUri, kind, status) {
  return vscode.Uri.from({
    scheme: COMPARE_DECORATION_SCHEME,
    path: fileUri.path,
    query: `kind=${kind}&status=${encodeURIComponent(status || 'M')}`,
  });
}

class CompareDecorationProvider {
  provideFileDecoration(uri) {
    if (uri.scheme !== COMPARE_DECORATION_SCHEME) {
      return undefined;
    }
    const params = new URLSearchParams(uri.query);
    const kind = params.get('kind');
    const status = params.get('status') || 'M';
    const meta = STATUS_DECORATION_MAP[status] || STATUS_DECORATION_MAP.M;
    if (kind === 'dir') {
      return new vscode.FileDecoration('•', meta.tooltip, new vscode.ThemeColor(meta.color));
    }
    return new vscode.FileDecoration(meta.badge, meta.tooltip, new vscode.ThemeColor(meta.color));
  }
}

function makeCompareRepoNode(groupId, groupName, item, siblingRepoCount) {
  const files = (item.files || []).map((file) => ({
    view: 'compare',
    type: 'file',
    groupId,
    repoName: item.repo,
    repoPath: item.repo_path,
    baseRef: item.base_ref,
    targetRef: item.target_ref,
    file,
    uri: vscode.Uri.file(path.join(item.repo_path, file.path)),
  }));

  const commits = (item.commits || []).map((c) => ({
    view: 'compare',
    type: 'commit',
    groupId,
    groupName,
    repoName: item.repo,
    repoPath: item.repo_path,
    commit: c,
    loadedDiff: undefined,
    fileEntries: undefined,
    treeCache: undefined,
  }));

  return {
    view: 'compare',
    type: 'repo',
    groupId,
    groupName,
    name: item.repo,
    repoPath: item.repo_path,
    baseRef: item.base_ref,
    baseSource: item.base_source,
    behindBase: item.behind_base || null,
    behindCount: item.behind_count || 0,
    targetRef: item.target_ref,
    commitCount: item.commit_count || 0,
    insertions: item.insertions || 0,
    deletions: item.deletions || 0,
    siblingRepoCount,
    files,
    commits,
    treeCache: undefined,
  };
}

function formatCompareBaseLabel(baseRef, baseSource) {
  const shortSha = (baseRef || '').slice(0, 8);
  if (!baseSource) {
    return shortSha;
  }
  if (baseSource.startsWith('ref:')) {
    return `${baseSource.slice(4)} (..)`;
  }
  if (baseSource.startsWith('merge-base:')) {
    return `${baseSource.slice('merge-base:'.length)} (${shortSha})`;
  }
  if (baseSource === 'base_commit') {
    return `base_commit (${shortSha})`;
  }
  if (baseSource === 'head') {
    return `HEAD (${shortSha})`;
  }
  return shortSha;
}

function resolveDefaultCompareFolders() {
  const folders = (vscode.workspace.workspaceFolders || []).filter((f) => f.uri.scheme === 'file');
  if (folders.length <= 1) {
    return folders;
  }
  const { skipTrunkFoldersInCompare } = getExtensionSettings();
  if (!skipTrunkFoldersInCompare) {
    return folders;
  }
  // 多根工作区中默认跳过纯主干目录（无元数据文件），可通过 gworkDiff.skipTrunkFoldersInCompare 关闭
  const nonTrunk = folders.filter((f) => !(isTrunkFolderName(f.name, f.uri) && !hasGworkMeta(f.uri.fsPath)));
  return nonTrunk.length > 0 ? nonTrunk : folders;
}

function scanOptionsFromCustomMeta(meta) {
  if (!meta) {
    return null;
  }
  if (meta.isBranchReview) {
    return {
      branch: meta.rightRef,
      explicitBase: null,
      directBase: false,
    };
  }
  return {
    explicitBase: meta.leftRef,
    directBase: Boolean(meta.directBase),
    branch: meta.rightRef || null,
  };
}

class CompareTreeProvider {
  constructor(context) {
    this._context = context;
    this._onDidChangeTreeData = new vscode.EventEmitter();
    this.onDidChangeTreeData = this._onDidChangeTreeData.event;
    this._workspaceGroups = [];
    this._customGroups = [];
    this._viewMode = context.globalState.get('gworkDiff.compareViewMode', 'tree');
    this._pendingRepoPaths = new Set();
    this._autoRefreshTimer = undefined;
    this._initialized = false;
    this._refreshSeq = 0;
    vscode.commands.executeCommand('setContext', 'gworkDiff.compareViewMode', this._viewMode);
  }

  _persistCustomGroups() {
    const records = this._customGroups
      .filter((g) => g.meta && g.meta.workspacePath)
      .map((g) => ({
        id: g.id,
        name: g.name,
        subtitle: g.subtitle,
        key: g.key,
        meta: g.meta,
      }));
    return this._context.workspaceState.update(CUSTOM_COMPARISONS_STATE_KEY, records);
  }

  async setViewMode(mode) {
    if (this._viewMode === mode) {
      return;
    }
    this._viewMode = mode;
    await this._context.globalState.update('gworkDiff.compareViewMode', mode);
    await vscode.commands.executeCommand('setContext', 'gworkDiff.compareViewMode', mode);
    for (const group of [...this._workspaceGroups, ...this._customGroups]) {
      for (const repo of group.repos) {
        repo.treeCache = undefined;
        for (const commit of repo.commits || []) {
          commit.treeCache = undefined;
        }
      }
    }
    this._onDidChangeTreeData.fire();
  }

  _getWorkspaceBaseOverrides() {
    const saved = this._context.workspaceState.get(WORKSPACE_BASES_STATE_KEY, {});
    return saved && typeof saved === 'object' ? saved : {};
  }

  getWorkspaceBaseOverride(wsPath) {
    const map = this._getWorkspaceBaseOverrides();
    const rec = map[wsPath];
    if (!rec || !rec.baseRef) {
      return null;
    }
    return { baseRef: String(rec.baseRef), directBase: Boolean(rec.directBase) };
  }

  async setWorkspaceBaseOverride(wsPath, baseRef, directBase = false) {
    const map = { ...this._getWorkspaceBaseOverrides(), [wsPath]: { baseRef, directBase: Boolean(directBase) } };
    await this._context.workspaceState.update(WORKSPACE_BASES_STATE_KEY, map);
    await this.refreshActiveWorkspaces();
  }

  async resetWorkspaceBaseOverride(wsPath) {
    const map = { ...this._getWorkspaceBaseOverrides() };
    if (!(wsPath in map)) {
      return;
    }
    delete map[wsPath];
    await this._context.workspaceState.update(WORKSPACE_BASES_STATE_KEY, map);
    await this.refreshActiveWorkspaces();
  }

  _buildAutoScanOptions(wsPath) {
    const override = this.getWorkspaceBaseOverride(wsPath);
    if (override) {
      return {
        explicitBase: override.baseRef,
        directBase: override.directBase,
      };
    }
    return {};
  }

  _formatAutoGroupSubtitle(wsPath, changes) {
    const override = this.getWorkspaceBaseOverride(wsPath);
    if (override) {
      const modeTag = override.directBase ? '..' : '...';
      return `${override.baseRef} (${modeTag}) → Working Tree`;
    }
    if (changes && changes.length > 0) {
      const firstSource = changes[0].base_source || '';
      if (firstSource === 'base_commit') {
        return 'base_commit → Working Tree';
      }
      if (firstSource === 'head') {
        return 'HEAD → Working Tree';
      }
      if (firstSource.startsWith('merge-base:')) {
        return `${firstSource.slice('merge-base:'.length)} (merge-base) → Working Tree`;
      }
    }
    return 'merge-base → Working Tree';
  }

  async refreshActiveWorkspaces() {
    const firstLoad = !this._initialized;
    this._initialized = true;
    const seq = ++this._refreshSeq;
    const folders = resolveDefaultCompareFolders();

    const prevWsByKey = new Map(this._workspaceGroups.map((g) => [g.key, g]));
    let structureChanged = firstLoad || folders.length !== this._workspaceGroups.length;
    const nextGroups = folders.map((folder, idx) => {
      const wsPath = folder.uri.fsPath;
      const prev = prevWsByKey.get(wsPath);
      if (prev) {
        if (this._workspaceGroups[idx]?.key !== wsPath) {
          structureChanged = true;
        }
        prev.name = folder.name;
        prev.isLoading = true;
        return prev;
      }
      structureChanged = true;
      return {
        view: 'compare',
        type: 'group',
        isCustom: false,
        id: `auto:${wsPath}`,
        key: wsPath,
        name: folder.name,
        subtitle: this._formatAutoGroupSubtitle(wsPath, []),
        isLoading: true,
        repos: [],
      };
    });
    this._workspaceGroups = nextGroups;

    let customRecordsToScan;
    if (firstLoad) {
      const saved = this._context.workspaceState.get(CUSTOM_COMPARISONS_STATE_KEY, []);
      customRecordsToScan = (Array.isArray(saved) ? saved : []).filter((rec) => {
        const wsPath = rec?.meta?.workspacePath || rec?.key;
        return Boolean(wsPath && fs.existsSync(wsPath) && scanOptionsFromCustomMeta(rec.meta));
      });
      this._customGroups = customRecordsToScan.map((rec) => ({
        view: 'compare',
        type: 'group',
        isCustom: true,
        id: rec.id,
        key: rec.meta?.workspacePath || rec.key,
        name: rec.name,
        subtitle: rec.subtitle,
        meta: rec.meta,
        isLoading: true,
        repos: [],
      }));
      if (Array.isArray(saved) && customRecordsToScan.length !== saved.length) {
        this._persistCustomGroups();
      }
    } else {
      customRecordsToScan = this._customGroups.map((g) => {
        g.isLoading = true;
        return g;
      });
    }

    // 首次加载或工作区列表变化时立刻渲染骨架，随后每个工作区扫完即流式更新
    if (structureChanged) {
      this._onDidChangeTreeData.fire();
    }

    const wsTasks = nextGroups.map(async (group) => {
      try {
        const { changes } = await scanWorkspaceDir(group.key, this._buildAutoScanOptions(group.key));
        if (seq !== this._refreshSeq) {
          return;
        }
        const safeChanges = changes || [];
        group.subtitle = this._formatAutoGroupSubtitle(group.key, safeChanges);
        group.repos = safeChanges.map((item) => makeCompareRepoNode(group.id, group.name, item, safeChanges.length));
        group.isLoading = false;
        this._onDidChangeTreeData.fire(group);
      } catch {
        if (seq === this._refreshSeq) {
          group.isLoading = false;
          this._onDidChangeTreeData.fire(group);
        }
      }
    });

    const customTasks = this._customGroups.map(async (group) => {
      const wsPath = group.meta?.workspacePath || group.key;
      const scanOpts = scanOptionsFromCustomMeta(group.meta);
      if (!wsPath || !fs.existsSync(wsPath) || !scanOpts) {
        if (seq === this._refreshSeq) {
          this._customGroups = this._customGroups.filter((g) => g.id !== group.id);
          this._persistCustomGroups();
          this._onDidChangeTreeData.fire();
        }
        return;
      }
      try {
        const { changes } = await scanWorkspaceDir(wsPath, scanOpts);
        if (seq !== this._refreshSeq) {
          return;
        }
        const safeChanges = changes || [];
        group.repos = safeChanges.map((item) => makeCompareRepoNode(group.id, group.name, item, safeChanges.length));
        group.isLoading = false;
        this._onDidChangeTreeData.fire(group);
      } catch {
        if (seq === this._refreshSeq) {
          group.isLoading = false;
          this._onDidChangeTreeData.fire(group);
        }
      }
    });

    await Promise.all([...wsTasks, ...customTasks]);
  }

  scheduleRefreshForRepoPaths(repoPaths) {
    if (!this._initialized || !repoPaths || repoPaths.length === 0) {
      return;
    }
    for (const repoPath of repoPaths) {
      this._pendingRepoPaths.add(path.resolve(repoPath));
    }
    if (this._pendingRepoPaths.size === 0) {
      return;
    }
    if (this._autoRefreshTimer) {
      clearTimeout(this._autoRefreshTimer);
    }
    this._autoRefreshTimer = setTimeout(() => {
      this._autoRefreshTimer = undefined;
      this._flushPendingRepoRefreshes().catch(() => {});
    }, AUTO_REFRESH_DEBOUNCE_MS);
  }

  _applySingleRepoChangeToGroup(group, repoPath, change) {
    const repoIdx = group.repos.findIndex((r) => r.repoPath === repoPath);
    if (!change) {
      if (repoIdx < 0) {
        return false;
      }
      group.repos.splice(repoIdx, 1);
      for (const r of group.repos) {
        r.siblingRepoCount = group.repos.length;
      }
      return true;
    }

    const nextCount = repoIdx >= 0 ? group.repos.length : group.repos.length + 1;
    const node = makeCompareRepoNode(group.id, group.name, change, nextCount);
    if (repoIdx >= 0) {
      group.repos[repoIdx] = node;
    } else {
      group.repos.push(node);
      group.repos.sort((a, b) => a.name.localeCompare(b.name));
      for (const r of group.repos) {
        r.siblingRepoCount = group.repos.length;
      }
    }
    return true;
  }

  async _flushPendingRepoRefreshes() {
    const repoPaths = Array.from(this._pendingRepoPaths);
    this._pendingRepoPaths.clear();
    if (repoPaths.length === 0) {
      return;
    }

    const folders = resolveDefaultCompareFolders();
    const affectedGroups = new Set();
    let needsRootFire = false;

    await Promise.all(
      repoPaths.map(async (repoPath) => {
        // 1. 仅单仓重扫所属自动工作区分组中的这一个仓库
        const matchedFolder = folders.find(
          (f) => repoPath === f.uri.fsPath || repoPath.startsWith(f.uri.fsPath + path.sep)
        );
        if (matchedFolder) {
          const wsPath = matchedFolder.uri.fsPath;
          try {
            const entry = await discoverSingleRepoEntry(wsPath, repoPath);
            if (entry) {
              const { change } = await inspectRepo(entry, this._buildAutoScanOptions(wsPath));
              const groupIdx = this._workspaceGroups.findIndex((g) => g.key === wsPath);
              if (groupIdx >= 0) {
                const group = this._workspaceGroups[groupIdx];
                if (this._applySingleRepoChangeToGroup(group, repoPath, change)) {
                  affectedGroups.add(group);
                }
              } else if (change) {
                const groupId = `auto:${wsPath}`;
                this._workspaceGroups.push({
                  view: 'compare',
                  type: 'group',
                  isCustom: false,
                  id: groupId,
                  key: wsPath,
                  name: matchedFolder.name,
                  subtitle: this._formatAutoGroupSubtitle(wsPath, [change]),
                  repos: [makeCompareRepoNode(groupId, matchedFolder.name, change, 1)],
                });
                needsRootFire = true;
              }
            }
          } catch {
            // 忽略瞬态 git 锁冲突
          }
        }

        // 2. 仅单仓重扫右端为 Working Tree 且包含该仓库的自定义对比分组
        for (const custom of this._customGroups) {
          if (
            !custom.meta ||
            custom.meta.rightRef ||
            !custom.key ||
            !(repoPath === custom.key || repoPath.startsWith(custom.key + path.sep))
          ) {
            continue;
          }
          const scanOpts = scanOptionsFromCustomMeta(custom.meta);
          if (!scanOpts) {
            continue;
          }
          try {
            const entry = await discoverSingleRepoEntry(custom.key, repoPath);
            if (!entry) {
              continue;
            }
            const { change } = await inspectRepo(entry, scanOpts);
            if (this._applySingleRepoChangeToGroup(custom, repoPath, change)) {
              affectedGroups.add(custom);
            }
          } catch {
            // 忽略瞬态 git 锁冲突
          }
        }
      })
    );

    if (needsRootFire) {
      this._onDidChangeTreeData.fire();
      return;
    }
    for (const group of affectedGroups) {
      this._onDidChangeTreeData.fire(group);
    }
  }

  addCustomComparison(name, subtitle, changes, keyPath, meta = null) {
    const id = `custom:${name}:${subtitle}`;
    const repos = changes.map((item) => makeCompareRepoNode(id, name, item, changes.length));
    const group = {
      view: 'compare',
      type: 'group',
      isCustom: true,
      id,
      key: keyPath || '',
      name,
      subtitle,
      meta,
      repos,
    };
    const existingIdx = this._customGroups.findIndex((g) => g.id === id);
    if (existingIdx >= 0) {
      this._customGroups[existingIdx] = group;
    } else {
      this._customGroups.unshift(group);
    }
    this._persistCustomGroups();
    this._onDidChangeTreeData.fire();
  }

  replaceCustomComparison(oldGroupId, name, subtitle, changes, keyPath, meta = null) {
    const id = `custom:${name}:${subtitle}`;
    const repos = changes.map((item) => makeCompareRepoNode(id, name, item, changes.length));
    const group = {
      view: 'compare',
      type: 'group',
      isCustom: true,
      id,
      key: keyPath || '',
      name,
      subtitle,
      meta,
      repos,
    };
    const idx = this._customGroups.findIndex((g) => g.id === oldGroupId);
    if (idx >= 0) {
      this._customGroups[idx] = group;
    } else {
      this._customGroups.unshift(group);
    }
    this._persistCustomGroups();
    this._onDidChangeTreeData.fire();
  }

  removeCustomComparison(groupNode) {
    if (!groupNode || !groupNode.isCustom) {
      return;
    }
    this._customGroups = this._customGroups.filter((g) => g.id !== groupNode.id);
    this._persistCustomGroups();
    this._onDidChangeTreeData.fire();
  }

  clearCustomComparisons() {
    if (this._customGroups.length === 0) {
      return;
    }
    this._customGroups = [];
    this._persistCustomGroups();
    this._onDidChangeTreeData.fire();
  }

  getTreeItem(element) {
    if (element.type === 'group') {
      if (element.repos.length === 0) {
        const item = new vscode.TreeItem(element.name, vscode.TreeItemCollapsibleState.None);
        item.id = `c:grp:${element.id}`;
        if (element.isLoading) {
          item.description = 'Scanning...';
          item.iconPath = new vscode.ThemeIcon('sync~spin');
          item.tooltip = `${element.name} — ${element.subtitle}\nScanning repositories...`;
        } else {
          item.description = 'No changes';
          item.iconPath = new vscode.ThemeIcon(element.isCustom ? 'git-compare' : 'folder-library');
          item.tooltip = `${element.name} — ${element.subtitle}\nNo changes`;
        }
        item.contextValue = element.isCustom ? 'gworkCompareCustomGroupEmpty' : 'gworkCompareGroupEmpty';
        return item;
      }
      const totalFiles = element.repos.reduce((s, r) => s + r.files.length, 0);
      const totalIns = element.repos.reduce((s, r) => s + r.insertions, 0);
      const totalDel = element.repos.reduce((s, r) => s + r.deletions, 0);
      const stats = formatLineStats(totalIns, totalDel);
      const item = new vscode.TreeItem(element.name, vscode.TreeItemCollapsibleState.Expanded);
      item.id = `c:grp:${element.id}`;
      const meta = `${element.repos.length} repo${element.repos.length > 1 ? 's' : ''}, ${totalFiles} file${totalFiles > 1 ? 's' : ''}`;
      item.description = stats ? `${meta} (${stats})` : meta;
      item.contextValue = element.isCustom ? 'gworkCompareCustomGroup' : 'gworkCompareGroup';
      item.iconPath = new vscode.ThemeIcon(element.isCustom ? 'git-compare' : 'folder-library');
      item.tooltip = `${element.name} — ${element.subtitle}`;
      return item;
    }

    if (element.type === 'repo') {
      const targetLabel = element.targetRef || 'Working Tree';
      const stats = formatLineStats(element.insertions, element.deletions);
      const collapsible =
        element.siblingRepoCount === 1
          ? vscode.TreeItemCollapsibleState.Expanded
          : vscode.TreeItemCollapsibleState.Collapsed;
      const item = new vscode.TreeItem(element.name, collapsible);
      item.id = `c:repo:${element.groupId}:${element.repoPath}`;
      const baseLabel = formatCompareBaseLabel(element.baseRef, element.baseSource);
      const parts = [`${baseLabel} → ${targetLabel}`, `${element.files.length} files`];
      if (stats) {
        parts.push(stats);
      }
      if (element.behindCount > 0) {
        parts.push(`↓${element.behindCount}`);
      }
      item.description = parts.join(' · ');
      item.contextValue = 'gworkCompareRepo';
      item.iconPath = new vscode.ThemeIcon('repo');
      const behindTip =
        element.behindCount > 0
          ? `\nBehind ${element.behindBase || 'upstream'}: ${element.behindCount} commit(s)`
          : '';
      item.tooltip = `${element.repoPath}\n${element.baseRef} (${element.baseSource}) → ${targetLabel}${behindTip}`;
      return item;
    }

    if (element.type === 'commitsBucket') {
      const item = new vscode.TreeItem(
        `Commits (${element.commits.length})`,
        vscode.TreeItemCollapsibleState.Collapsed
      );
      item.id = `c:commits:${element.groupId}:${element.repoPath}`;
      item.contextValue = 'gworkCompareCommitsBucket';
      item.iconPath = new vscode.ThemeIcon('git-commit');
      return item;
    }

    if (element.type === 'commit') {
      const c = element.commit;
      const item = new vscode.TreeItem(c.subject || c.short_sha, vscode.TreeItemCollapsibleState.Collapsed);
      item.id = `c:commit:${element.groupId}:${element.repoPath}:${c.sha}`;
      item.description = `${c.short_sha} · ${c.author} · ${c.date}`;
      item.contextValue = 'gworkCompareCommit';
      item.iconPath = new vscode.ThemeIcon('git-commit');
      item.tooltip = `${c.sha}\n${c.subject}\n${c.author} (${c.date})`;
      return item;
    }

    if (element.type === 'folder') {
      const dirStatus = summarizeFolderStatus(element.allFiles);
      const item = new vscode.TreeItem(element.label, vscode.TreeItemCollapsibleState.Expanded);
      item.id = `c:dir:${element.groupId}:${element.commitSha || 'summary'}:${element.repoPath}:${element.relPath}`;
      item.resourceUri = makeCompareDecorationUri(vscode.Uri.file(element.absPath), 'dir', dirStatus);
      item.description = `${element.allFiles.length}`;
      item.contextValue = 'gworkCompareFolder';
      item.iconPath = vscode.ThemeIcon.Folder;
      item.tooltip = element.absPath;
      return item;
    }

    const fileName = path.basename(element.file.path);
    const stats = formatLineStats(element.file.insertions, element.file.deletions);
    const statusTag = element.file.status || 'M';
    const statusMeta = STATUS_DECORATION_MAP[statusTag] || STATUS_DECORATION_MAP.M;
    const item = new vscode.TreeItem(fileName, vscode.TreeItemCollapsibleState.None);
    item.id = `c:file:${element.groupId}:${element.commitSha || 'summary'}:${element.repoPath}:${element.file.path}`;
    item.resourceUri = makeCompareDecorationUri(element.uri, 'file', statusTag);
    item.iconPath = vscode.ThemeIcon.File;
    if (this._viewMode === 'tree') {
      item.description = stats || undefined;
    } else {
      const relDir = path.dirname(element.file.path);
      const dirPart = relDir && relDir !== '.' ? relDir : '';
      item.description = dirPart && stats ? `${dirPart}  ${stats}` : dirPart || stats || undefined;
    }
    item.contextValue = 'gworkCompareFile';
    item.tooltip = `${element.uri.fsPath}\n${statusMeta.tooltip}${stats ? ` (${stats})` : ''}`;
    item.command = {
      command: 'gworkDiff.openFileDiff',
      title: 'Open Changes',
      arguments: [
        {
          view: 'compare',
          type: 'file',
          repoName: element.repoName,
          repoPath: element.repoPath,
          baseRef: element.baseRef,
          targetRef: element.targetRef,
          file: element.file,
        },
      ],
    };
    return item;
  }

  async getChildren(element) {
    if (!element) {
      if (!this._initialized) {
        this.refreshActiveWorkspaces().catch(() => {});
      }
      return [...this._customGroups, ...this._workspaceGroups];
    }

    if (element.type === 'group') {
      return element.repos;
    }

    if (element.type === 'repo') {
      const children = [];
      if (element.commits.length > 0) {
        children.push({
          view: 'compare',
          type: 'commitsBucket',
          groupId: element.groupId,
          repoPath: element.repoPath,
          commits: element.commits,
        });
      }
      if (this._viewMode === 'tree') {
        if (!element.treeCache) {
          element.treeCache = buildCompactFolderTree(
            element.repoPath,
            element.files,
            (f) => f.file.path,
            ({ label, relPath, absPath, children: subChildren, allFiles }) => ({
              view: 'compare',
              type: 'folder',
              groupId: element.groupId,
              groupName: element.groupName,
              repoName: element.name,
              repoPath: element.repoPath,
              label,
              relPath,
              absPath,
              children: subChildren,
              allFiles,
            })
          );
        }
        children.push(...element.treeCache);
      } else {
        children.push(...element.files);
      }
      return children;
    }

    if (element.type === 'commitsBucket') {
      return element.commits;
    }

    if (element.type === 'commit') {
      if (!element.loadedDiff) {
        try {
          element.loadedDiff = await loadCommitDiff(element.repoPath, element.commit.sha);
        } catch (err) {
          vscode.window.showErrorMessage(`GWork Compare: Failed to load commit ${element.commit.short_sha}: ${err.message}`);
          return [];
        }
      }
      if (!element.fileEntries) {
        element.fileEntries = element.loadedDiff.files.map((file) => ({
          view: 'compare',
          type: 'file',
          groupId: element.groupId,
          commitSha: element.commit.sha,
          repoName: element.repoName,
          repoPath: element.repoPath,
          baseRef: element.loadedDiff.parentSha,
          targetRef: element.commit.sha,
          file,
          uri: vscode.Uri.file(path.join(element.repoPath, file.path)),
        }));
      }
      if (this._viewMode === 'tree') {
        if (!element.treeCache) {
          element.treeCache = buildCompactFolderTree(
            element.repoPath,
            element.fileEntries,
            (f) => f.file.path,
            ({ label, relPath, absPath, children: subChildren, allFiles }) => ({
              view: 'compare',
              type: 'folder',
              groupId: element.groupId,
              groupName: element.groupName,
              commitSha: element.commit.sha,
              commitShortSha: element.commit.short_sha,
              repoName: element.repoName,
              repoPath: element.repoPath,
              label,
              relPath,
              absPath,
              children: subChildren,
              allFiles,
            })
          );
        }
        return element.treeCache;
      }
      return element.fileEntries;
    }

    if (element.type === 'folder') {
      return element.children;
    }

    return [];
  }

  dispose() {
    if (this._autoRefreshTimer) {
      clearTimeout(this._autoRefreshTimer);
    }
    this._onDidChangeTreeData.dispose();
  }
}

async function openCompareFileDiff(gitApi, fileEntry) {
  const { labelUri, originalUri, modifiedUri } = buildCompareFileDiffUris(gitApi, fileEntry);
  const fileName = path.basename(fileEntry.file.path);
  const rightLabel = fileEntry.targetRef ? fileEntry.targetRef.slice(0, 18) : 'Working Tree';
  const leftLabel = fileEntry.baseRef.slice(0, 8);
  const title = `${fileName} (${fileEntry.repoName}: ${leftLabel} ↔ ${rightLabel})`;
  await openSingleDiff(gitApi, labelUri, originalUri, modifiedUri, title);
}

async function openCompareMultiDiff(gitApi, node) {
  let title;
  let fileEntries = [];

  if (node.type === 'commit') {
    if (!node.loadedDiff) {
      node.loadedDiff = await loadCommitDiff(node.repoPath, node.commit.sha);
    }
    title = `Commit ${node.commit.short_sha}: ${node.commit.subject}`;
    fileEntries = node.loadedDiff.files.map((file) => ({
      repoPath: node.repoPath,
      baseRef: node.loadedDiff.parentSha,
      targetRef: node.commit.sha,
      file,
    }));
  } else if (node.type === 'folder') {
    title = node.commitShortSha
      ? `Commit ${node.commitShortSha}: ${node.repoName}/${node.relPath}`
      : `Compare: ${node.groupName}/${node.repoName}/${node.relPath}`;
    fileEntries = node.allFiles;
  } else if (node.type === 'repo') {
    title = `Compare: ${node.groupName}/${node.name}`;
    fileEntries = node.files;
  } else if (node.type === 'group') {
    title = `Compare: ${node.name}`;
    for (const repo of node.repos) {
      fileEntries.push(...repo.files);
    }
  }

  const resources = fileEntries.map((entry) => {
    const { labelUri, originalUri, modifiedUri } = buildCompareFileDiffUris(gitApi, entry);
    return [labelUri, originalUri, modifiedUri];
  });
  await openMultiDiff(title, resources);
}

module.exports = {
  CompareDecorationProvider,
  CompareTreeProvider,
  openCompareFileDiff,
  openCompareMultiDiff,
};
