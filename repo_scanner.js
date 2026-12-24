'use strict';

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { runGitRaw, runGitRawTimed, runGitQuiet, parseRawNumstatZ } = require('./git_utils');
const { DEFAULT_BASE_BRANCHES, DEFAULT_METADATA_FILE, getExtensionSettings } = require('./settings');

const RACY_INDEX_HEAL_THRESHOLD_MS = 150;
const RACY_INDEX_HEAL_COOLDOWN_MS = 5 * 60 * 1000;
const lastIndexHealAt = new Map();
const healingRepos = new Set();

/**
 * 后台异步刷新 Git index 的 stat 缓存，在插件内部自愈 racy-git 慢 diff，不依赖外部脚本。
 * 同一仓库在冷却期内不重复触发；遇到 index.lock 冲突时静默跳过，不阻塞当前扫描。
 */
function scheduleIndexRefresh(repoPath) {
  const now = Date.now();
  const prev = lastIndexHealAt.get(repoPath) || 0;
  if (healingRepos.has(repoPath) || now - prev < RACY_INDEX_HEAL_COOLDOWN_MS) {
    return;
  }
  healingRepos.add(repoPath);
  lastIndexHealAt.set(repoPath, now);
  runGitQuiet(repoPath, ['update-index', '-q', '--refresh'])
    .catch(() => {})
    .finally(() => {
      healingRepos.delete(repoPath);
    });
}

async function gitRevParse(repoPath, ref) {
  const res = await runGitQuiet(repoPath, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
  if (!res.ok) {
    return null;
  }
  const sha = res.stdout.trim();
  return sha || null;
}

function loadWorktreesFromMeta(metaPath) {
  const raw = JSON.parse(fs.readFileSync(metaPath, 'utf-8'));
  const items = Array.isArray(raw.worktrees) ? raw.worktrees : [];
  const wsPath = path.dirname(metaPath);
  const wsName = path.basename(wsPath);
  const entries = [];
  for (const item of items) {
    if (!item || typeof item !== 'object') {
      continue;
    }
    const name = String(item.name || '').trim();
    const wtRaw = String(item.worktree_path || '').trim();
    if (!name || !wtRaw) {
      continue;
    }
    entries.push({
      name,
      repoPath: path.resolve(wtRaw),
      workspaceName: wsName,
      workspacePath: wsPath,
      base: item.base ? String(item.base).trim() : null,
      baseCommit: item.base_commit ? String(item.base_commit).trim() : null,
    });
  }
  return entries;
}

function scanImmediateChildRepos(resolved, { includeSymlinks = true } = {}) {
  const entries = [];
  let children = [];
  try {
    children = fs.readdirSync(resolved, { withFileTypes: true });
  } catch {
    return [];
  }
  for (const child of children) {
    if (child.name.startsWith('.')) {
      continue;
    }
    const childPath = path.join(resolved, child.name);
    let isDir = child.isDirectory();
    if (child.isSymbolicLink()) {
      if (!includeSymlinks) {
        continue;
      }
      try {
        isDir = fs.statSync(childPath).isDirectory();
      } catch {
        isDir = false;
      }
    }
    if (!isDir) {
      continue;
    }
    if (fs.existsSync(path.join(childPath, '.git'))) {
      entries.push({
        name: child.name,
        repoPath: childPath,
        workspaceName: path.basename(resolved),
        workspacePath: resolved,
        base: null,
        baseCommit: null,
      });
    }
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  return entries;
}

async function discoverReposInDir(dirPath, options = {}) {
  const resolved = path.resolve(dirPath);
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
    return [];
  }

  const metadataFile =
    options.metadataFile !== undefined ? options.metadataFile : getExtensionSettings().metadataFile;
  if (metadataFile) {
    const metaPath = path.join(resolved, metadataFile);
    if (fs.existsSync(metaPath) && fs.statSync(metaPath).isFile()) {
      let metaEntries = [];
      try {
        metaEntries = loadWorktreesFromMeta(metaPath);
      } catch {
        metaEntries = [];
      }
      // 合并发现同级非软链子仓库（如独立 clone 的 proto/share），同时跳过 docs/linters 等指向主干的软链
      const byPath = new Map(metaEntries.map((e) => [e.repoPath, e]));
      for (const sibling of scanImmediateChildRepos(resolved, { includeSymlinks: false })) {
        if (!byPath.has(sibling.repoPath)) {
          byPath.set(sibling.repoPath, sibling);
        }
      }
      const merged = Array.from(byPath.values());
      merged.sort((a, b) => a.name.localeCompare(b.name));
      return merged;
    }
  }

  const topRes = await runGitQuiet(resolved, ['rev-parse', '--show-toplevel']);
  if (topRes.ok && topRes.stdout.trim()) {
    const top = path.resolve(topRes.stdout.trim());
    return [
      {
        name: path.basename(top),
        repoPath: top,
        workspaceName: path.basename(resolved),
        workspacePath: resolved,
        base: null,
        baseCommit: null,
      },
    ];
  }

  return scanImmediateChildRepos(resolved, { includeSymlinks: true });
}

async function discoverSingleRepoEntry(workspacePath, repoPath) {
  const target = path.resolve(repoPath);
  const entries = await discoverReposInDir(workspacePath);
  return entries.find((e) => e.repoPath === target) || null;
}

function isIntegrationBranchName(branchName, baseBranches = DEFAULT_BASE_BRANCHES) {
  if (!branchName) {
    return false;
  }
  const builtIn = new Set(['main', 'master', 'develop', 'release']);
  if (builtIn.has(branchName) || branchName.startsWith('release/')) {
    return true;
  }
  for (const ref of baseBranches || []) {
    const shortName = ref.replace(/^origin\//, '');
    if (shortName === branchName) {
      return true;
    }
  }
  return false;
}

async function detectDefaultBaseCandidates(entry, includeUpstream, baseBranches = DEFAULT_BASE_BRANCHES) {
  const candidates = [];
  if (entry.base) {
    candidates.push(entry.base);
  }
  let upstreamRef = '';
  let branchName = '';
  if (includeUpstream) {
    const [curBranch, upstream] = await Promise.all([
      runGitQuiet(entry.repoPath, ['symbolic-ref', '-q', '--short', 'HEAD']),
      runGitQuiet(entry.repoPath, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}']),
    ]);
    branchName = curBranch.ok ? curBranch.stdout.trim() : '';
    upstreamRef = upstream.ok ? upstream.stdout.trim() : '';
    // 当前处于 release/develop/main/master 等集成或发布分支时，优先对齐自身 upstream（如 origin/release）
    if (upstreamRef && isIntegrationBranchName(branchName, baseBranches)) {
      candidates.push(upstreamRef);
    }
    if (branchName) {
      const vscodeBase = await runGitQuiet(entry.repoPath, [
        'config',
        '--get',
        `branch.${branchName}.vscode-merge-base`,
      ]);
      if (vscodeBase.ok && vscodeBase.stdout.trim()) {
        candidates.push(vscodeBase.stdout.trim());
      }
    }
  }
  const originHead = await runGitQuiet(entry.repoPath, ['symbolic-ref', '-q', '--short', 'refs/remotes/origin/HEAD']);
  if (originHead.ok && originHead.stdout.trim()) {
    candidates.push(originHead.stdout.trim());
  }
  candidates.push(...(baseBranches && baseBranches.length > 0 ? baseBranches : DEFAULT_BASE_BRANCHES));
  if (upstreamRef) {
    candidates.push(upstreamRef);
  }
  return Array.from(new Set(candidates));
}

async function resolveMergeBase(entry, targetRef, explicitBase, includeUpstream, baseBranches = DEFAULT_BASE_BRANCHES) {
  const candidates = explicitBase
    ? [explicitBase]
    : await detectDefaultBaseCandidates(entry, includeUpstream, baseBranches);

  for (const baseRef of candidates) {
    const exists = await gitRevParse(entry.repoPath, baseRef);
    if (!exists) {
      continue;
    }
    const res = await runGitQuiet(entry.repoPath, ['merge-base', baseRef, targetRef]);
    if (res.ok && res.stdout.trim()) {
      return { baseSha: res.stdout.trim(), baseSource: `merge-base:${baseRef}` };
    }
  }
  return null;
}

async function resolveBranchRef(entry, branch) {
  const localSha = await gitRevParse(entry.repoPath, branch);
  if (localSha) {
    return branch;
  }
  if (!branch.startsWith('origin/') && !branch.startsWith('refs/')) {
    const remoteRef = `origin/${branch}`;
    const remoteSha = await gitRevParse(entry.repoPath, remoteRef);
    if (remoteSha) {
      return remoteRef;
    }
  }
  return null;
}

async function countFileLinesAsync(filePath) {
  try {
    const stat = await fsp.stat(filePath);
    if (!stat.isFile() || stat.size > 1024 * 1024) {
      return null;
    }
    const buf = await fsp.readFile(filePath);
    if (buf.includes(0)) {
      return null;
    }
    if (buf.length === 0) {
      return 0;
    }
    let count = 0;
    for (let i = 0; i < buf.length; i++) {
      if (buf[i] === 10) {
        count += 1;
      }
    }
    return buf[buf.length - 1] === 10 ? count : count + 1;
  } catch {
    return null;
  }
}

async function resolveDefaultUpstreamRef(entry, baseBranches = DEFAULT_BASE_BRANCHES) {
  if (entry.base) {
    return entry.base;
  }
  const candidates = await detectDefaultBaseCandidates(entry, false, baseBranches);
  for (const ref of candidates) {
    if (await gitRevParse(entry.repoPath, ref)) {
      return ref;
    }
  }
  return null;
}

async function collectDetailedDiff(entry, diffRangeArgs, commitRange, includeUntracked, behindTarget, compareBaseName) {
  // 阶段 1：单条 merged diff + 未跟踪文件探测；0 变更时立刻短路，跳过 log 和 rev-list
  const [diffRes, untrackedOut] = await Promise.all([
    runGitRawTimed(entry.repoPath, ['diff', '--raw', '--numstat', '-M', '-z', ...diffRangeArgs]),
    includeUntracked
      ? runGitRaw(entry.repoPath, ['ls-files', '--others', '--exclude-standard', '-z'])
      : Promise.resolve(''),
  ]);

  if (includeUntracked && diffRes.durationMs >= RACY_INDEX_HEAL_THRESHOLD_MS) {
    scheduleIndexRefresh(entry.repoPath);
  }

  const diffOut = diffRes.stdout;
  const files = parseRawNumstatZ(diffOut);
  const untrackedPaths = includeUntracked && untrackedOut ? untrackedOut.split('\0').filter(Boolean) : [];
  if (files.length === 0 && untrackedPaths.length === 0) {
    return null;
  }

  // 阶段 2：仅对确实有变更的仓库，并行采集 commits、落后主干计数与未跟踪文件行数
  const upstreamRef = compareBaseName || (await resolveDefaultUpstreamRef(entry));
  const behindRange = upstreamRef && upstreamRef !== behindTarget ? `${behindTarget}..${upstreamRef}` : null;

  const [logRes, behindRes, untrackedLineCounts] = await Promise.all([
    runGitQuiet(entry.repoPath, ['log', '--format=%H%x1f%h%x1f%s%x1f%an%x1f%cs', commitRange]),
    behindRange
      ? runGitQuiet(entry.repoPath, ['rev-list', '--count', behindRange])
      : Promise.resolve({ ok: false, stdout: '' }),
    untrackedPaths.length > 0
      ? Promise.all(untrackedPaths.map((relPath) => countFileLinesAsync(path.join(entry.repoPath, relPath))))
      : Promise.resolve([]),
  ]);

  let totalIns = 0;
  let totalDel = 0;
  for (const f of files) {
    if (typeof f.insertions === 'number') {
      totalIns += f.insertions;
    }
    if (typeof f.deletions === 'number') {
      totalDel += f.deletions;
    }
  }

  for (let i = 0; i < untrackedPaths.length; i++) {
    const lines = untrackedLineCounts[i];
    if (typeof lines === 'number') {
      totalIns += lines;
    }
    files.push({
      path: untrackedPaths[i],
      old_path: null,
      status: 'U',
      insertions: lines,
      deletions: 0,
    });
  }

  const commits = [];
  if (logRes.ok && logRes.stdout) {
    for (const line of logRes.stdout.split('\n')) {
      if (!line) {
        continue;
      }
      const parts = line.split('\x1f');
      if (parts.length >= 5) {
        commits.push({
          sha: parts[0],
          short_sha: parts[1],
          subject: parts[2],
          author: parts[3],
          date: parts[4],
        });
      }
    }
  }

  const behindCount = behindRes.ok ? Number.parseInt(behindRes.stdout.trim(), 10) || 0 : 0;
  return {
    files,
    commits,
    insertions: totalIns,
    deletions: totalDel,
    behindBase: upstreamRef,
    behindCount,
  };
}

async function inspectRepo(entry, options = {}) {
  const settings = getExtensionSettings();
  const {
    branch = null,
    explicitBase = null,
    directBase = false,
    headOnly = false,
    baseBranches = settings.baseBranches,
    preferMetaBaseCommit = settings.preferMetaBaseCommit,
    defaultBaseRef = settings.defaultBaseRef,
  } = options;
  if (!fs.existsSync(entry.repoPath)) {
    return { change: null, matchedBranch: false };
  }

  let baseSha = null;
  let baseSource = '';
  let compareBaseName = null;
  let targetRef = null;
  let commitRange = '';
  let diffRangeArgs = [];
  let matchedBranch = false;

  if (branch) {
    const resolvedBranch = await resolveBranchRef(entry, branch);
    if (!resolvedBranch) {
      return { change: null, matchedBranch: false };
    }
    matchedBranch = true;
    const effectiveBase = explicitBase || defaultBaseRef || null;
    if (directBase && effectiveBase) {
      baseSha = await gitRevParse(entry.repoPath, effectiveBase);
      if (!baseSha) {
        return { change: null, matchedBranch: true };
      }
      baseSource = `ref:${effectiveBase}`;
      compareBaseName = effectiveBase;
    } else {
      const mb = await resolveMergeBase(entry, resolvedBranch, effectiveBase, false, baseBranches);
      if (!mb) {
        return { change: null, matchedBranch: true };
      }
      baseSha = mb.baseSha;
      baseSource = mb.baseSource;
      compareBaseName = mb.baseSource.replace(/^merge-base:/, '');
    }
    targetRef = resolvedBranch;
    commitRange = `${baseSha}..${resolvedBranch}`;
    diffRangeArgs = [commitRange];
  } else {
    const effectiveBase = explicitBase || defaultBaseRef || null;
    if (directBase && effectiveBase) {
      baseSha = await gitRevParse(entry.repoPath, effectiveBase);
      if (!baseSha) {
        return { change: null, matchedBranch: false };
      }
      baseSource = `ref:${effectiveBase}`;
      compareBaseName = effectiveBase;
    } else {
      // 若配置显式优先使用 .gwork-meta.json 静态 base_commit，则先校验 SHA 有效性再采用
      if (!effectiveBase && preferMetaBaseCommit && entry.baseCommit) {
        const verified = await gitRevParse(entry.repoPath, entry.baseCommit);
        if (verified) {
          baseSha = verified;
          baseSource = 'base_commit';
          compareBaseName = entry.base || null;
        }
      }

      if (!baseSha) {
        const headSha = await gitRevParse(entry.repoPath, 'HEAD');
        if (!headSha) {
          return { change: null, matchedBranch: false };
        }
        const mb = await resolveMergeBase(entry, 'HEAD', effectiveBase, true, baseBranches);
        if (mb) {
          baseSha = mb.baseSha;
          baseSource = mb.baseSource;
          compareBaseName = mb.baseSource.replace(/^merge-base:/, '');
        } else if (!effectiveBase && entry.baseCommit) {
          // 动态 merge-base 未命中时，回退校验 .gwork-meta.json 的 base_commit
          const verified = await gitRevParse(entry.repoPath, entry.baseCommit);
          if (verified) {
            baseSha = verified;
            baseSource = 'base_commit';
            compareBaseName = entry.base || null;
          }
        }
        if (!baseSha) {
          // 终极兜底：纯本地新仓或非标准分支退化为 HEAD -> Working Tree，不静默丢弃改动
          baseSha = headSha;
          baseSource = 'head';
          compareBaseName = null;
        }
      }
    }
    targetRef = headOnly ? 'HEAD' : null;
    commitRange = `${baseSha}..HEAD`;
    diffRangeArgs = headOnly ? [commitRange] : [baseSha];
  }

  try {
    const detail = await collectDetailedDiff(
      entry,
      diffRangeArgs,
      commitRange,
      targetRef === null,
      targetRef || 'HEAD',
      compareBaseName
    );
    if (!detail) {
      return { change: null, matchedBranch };
    }
    const untrackedCount = detail.files.filter((f) => f.status === 'U').length;
    return {
      matchedBranch,
      change: {
        workspace: entry.workspaceName,
        workspace_path: entry.workspacePath,
        repo: entry.name,
        repo_path: entry.repoPath,
        base_ref: baseSha,
        base_source: baseSource,
        behind_base: detail.behindBase,
        behind_count: detail.behindCount,
        target_ref: targetRef,
        commit_count: detail.commits.length,
        changed_files: detail.files.length - untrackedCount,
        untracked_files: untrackedCount,
        insertions: detail.insertions,
        deletions: detail.deletions,
        files: detail.files,
        commits: detail.commits,
      },
    };
  } catch {
    return { change: null, matchedBranch };
  }
}

async function fetchOriginRepos(entries) {
  await Promise.all(
    entries.map(async (entry) => {
      if (fs.existsSync(entry.repoPath)) {
        await runGitQuiet(entry.repoPath, ['fetch', 'origin']);
      }
    })
  );
}

async function scanWorkspaceDir(dirPath, options = {}) {
  const entries = await discoverReposInDir(dirPath);
  if (entries.length === 0) {
    return { changes: [], checkedRepos: 0, matchedBranchRepos: 0 };
  }
  if (options.doFetch) {
    await fetchOriginRepos(entries);
  }
  const results = await Promise.all(entries.map((entry) => inspectRepo(entry, options)));
  const changes = [];
  let matchedBranchRepos = 0;
  for (const r of results) {
    if (r.matchedBranch) {
      matchedBranchRepos += 1;
    }
    if (r.change) {
      changes.push(r.change);
    }
  }
  return { changes, checkedRepos: entries.length, matchedBranchRepos };
}

async function listWorkspaceRefs(dirPath, { maxPerRepo = 40 } = {}) {
  const entries = await discoverReposInDir(dirPath);
  if (entries.length === 0) {
    return [];
  }

  const refMap = new Map();
  await Promise.all(
    entries.map(async (entry) => {
      if (!fs.existsSync(entry.repoPath)) {
        return;
      }
      const res = await runGitQuiet(entry.repoPath, [
        'for-each-ref',
        '--sort=-committerdate',
        `--count=${maxPerRepo}`,
        '--format=%(refname:short)%1f%(committerdate:unix)%1f%(committerdate:relative)%1f%(objectname:short)',
        'refs/heads',
        'refs/remotes/origin',
      ]);
      if (!res.ok || !res.stdout) {
        return;
      }
      for (const line of res.stdout.split('\n')) {
        if (!line) {
          continue;
        }
        const [name, tsRaw, relDate, shortSha] = line.split('\x1f');
        if (!name || name === 'origin/HEAD' || name === 'HEAD' || name === 'origin') {
          continue;
        }
        const ts = Number.parseInt(tsRaw, 10) || 0;
        const existing = refMap.get(name);
        if (!existing) {
          refMap.set(name, { name, ts, relDate: relDate || '', shortSha: shortSha || '', repoCount: 1 });
        } else {
          existing.repoCount += 1;
          if (ts > existing.ts) {
            existing.ts = ts;
            existing.relDate = relDate || existing.relDate;
            existing.shortSha = shortSha || existing.shortSha;
          }
        }
      }
    })
  );

  return Array.from(refMap.values()).sort((a, b) => b.ts - a.ts || a.name.localeCompare(b.name));
}

function hasGworkMeta(dirPath, metadataFile) {
  const file = metadataFile !== undefined ? metadataFile : getExtensionSettings().metadataFile;
  if (!file) {
    return false;
  }
  return fs.existsSync(path.join(dirPath, file));
}

module.exports = {
  META_FILE: DEFAULT_METADATA_FILE,
  hasGworkMeta,
  discoverReposInDir,
  discoverSingleRepoEntry,
  inspectRepo,
  scanWorkspaceDir,
  listWorkspaceRefs,
};
