'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const cp = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');

const origLoad = Module._load;

function createVscodeMock({ folders = [], config = {} } = {}) {
  const execCalls = [];
  const registeredProviders = new Map();

  class EventEmitter {
    constructor() {
      this.events = [];
      this.listeners = [];
      this.event = (fn) => {
        this.listeners.push(fn);
        return { dispose() {} };
      };
    }
    fire(v) {
      this.events.push(v);
      for (const fn of this.listeners) {
        fn(v);
      }
    }
    dispose() {}
  }

  class TreeItem {
    constructor(label, collapsibleState) {
      this.label = label;
      this.collapsibleState = collapsibleState;
    }
  }

  class ThemeIcon {
    constructor(id) {
      this.id = id;
    }
  }
  ThemeIcon.Folder = new ThemeIcon('folder');
  ThemeIcon.File = new ThemeIcon('file');

  const vscodeMock = {
    TreeItem,
    TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
    ThemeIcon,
    ThemeColor: class ThemeColor {
      constructor(id) {
        this.id = id;
      }
    },
    EventEmitter,
    Uri: {
      file: (p) => ({
        scheme: 'file',
        path: p,
        fsPath: p,
        with: (o) => ({ scheme: 'file', path: p, fsPath: p, ...o }),
      }),
      from: (o) => ({ ...o }),
    },
    workspace: {
      get workspaceFolders() {
        return folders;
      },
      getWorkspaceFolder: (uri) =>
        folders.find((f) => uri.fsPath === f.uri.fsPath || uri.fsPath.startsWith(f.uri.fsPath + path.sep)),
      getConfiguration: () => ({
        get: (key, fallback) => (key in config ? config[key] : fallback),
      }),
      registerTextDocumentContentProvider: (scheme, provider) => {
        registeredProviders.set(scheme, provider);
        return { dispose() {} };
      },
      onDidChangeWorkspaceFolders: () => ({ dispose() {} }),
      onDidChangeConfiguration: () => ({ dispose() {} }),
    },
    commands: {
      executeCommand: async (...args) => {
        execCalls.push(args);
      },
      registerCommand: () => ({ dispose() {} }),
    },
    window: {
      registerFileDecorationProvider: () => ({ dispose() {} }),
      createTreeView: () => ({ dispose() {} }),
      showErrorMessage: () => {},
      showInformationMessage: () => {},
      showWarningMessage: () => {},
    },
    extensions: {
      getExtension: () => undefined,
    },
    _execCalls: execCalls,
    _registeredProviders: registeredProviders,
  };

  return vscodeMock;
}

function loadExtensionModules(vscodeMock) {
  const rootDir = path.resolve(__dirname, '..');
  for (const file of [
    'settings.js',
    'git_utils.js',
    'repo_scanner.js',
    'uncommitted_view.js',
    'compare_view.js',
    'compare_flows.js',
    'extension.js',
  ]) {
    delete require.cache[path.join(rootDir, file)];
  }
  Module._load = function (request, parent, isMain) {
    if (request === 'vscode') {
      return vscodeMock;
    }
    return origLoad.apply(this, arguments);
  };
  return {
    settings: require(path.join(rootDir, 'settings.js')),
    gitUtils: require(path.join(rootDir, 'git_utils.js')),
    repoScanner: require(path.join(rootDir, 'repo_scanner.js')),
    uncommittedView: require(path.join(rootDir, 'uncommitted_view.js')),
    compareView: require(path.join(rootDir, 'compare_view.js')),
    extension: require(path.join(rootDir, 'extension.js')),
  };
}

function git(cwd, args) {
  return cp
    .execFileSync('git', args, {
      cwd,
      encoding: 'utf-8',
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'Test',
        GIT_AUTHOR_EMAIL: 'test@example.com',
        GIT_COMMITTER_NAME: 'Test',
        GIT_COMMITTER_EMAIL: 'test@example.com',
      },
    })
    .trim();
}

test('fallback baseline resolves HEAD -> Working Tree on non-standard remote-less branch', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gwork-diff-fallback-'));
  try {
    git(tmp, ['init', '-b', 'custom-topic']);
    fs.writeFileSync(path.join(tmp, 'a.txt'), 'hello\n');
    git(tmp, ['add', 'a.txt']);
    git(tmp, ['commit', '-m', 'init']);
    fs.writeFileSync(path.join(tmp, 'a.txt'), 'hello\nworld\n');

    const vscodeMock = createVscodeMock();
    const { repoScanner } = loadExtensionModules(vscodeMock);
    const { changes } = await repoScanner.scanWorkspaceDir(tmp);

    assert.equal(changes.length, 1);
    assert.equal(changes[0].base_source, 'head');
    assert.equal(changes[0].files.length, 1);
    assert.equal(changes[0].files[0].path, 'a.txt');
    assert.equal(changes[0].insertions, 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
    Module._load = origLoad;
  }
});

test('dynamic merge-base stays clean after merging trunk even when .gwork-meta.json has stale base_commit', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gwork-diff-merge-'));
  try {
    const repoDir = path.join(tmp, 'svc');
    fs.mkdirSync(repoDir);
    git(repoDir, ['init', '-b', 'main']);
    fs.writeFileSync(path.join(repoDir, 'base.txt'), 'v1\n');
    git(repoDir, ['add', 'base.txt']);
    git(repoDir, ['commit', '-m', 'base']);
    const staleBaseCommit = git(repoDir, ['rev-parse', 'HEAD']);

    // Feature branch adds feat.txt
    git(repoDir, ['checkout', '-b', 'feat-x']);
    fs.writeFileSync(path.join(repoDir, 'feat.txt'), 'my change\n');
    git(repoDir, ['add', 'feat.txt']);
    git(repoDir, ['commit', '-m', 'feat']);

    // Main advances with unrelated.txt
    git(repoDir, ['checkout', 'main']);
    fs.writeFileSync(path.join(repoDir, 'unrelated.txt'), 'from main\n');
    git(repoDir, ['add', 'unrelated.txt']);
    git(repoDir, ['commit', '-m', 'main update']);

    // Merge main into feat-x
    git(repoDir, ['checkout', 'feat-x']);
    git(repoDir, ['merge', '--no-edit', 'main']);

    // Write .gwork-meta.json with stale base_commit
    fs.writeFileSync(
      path.join(tmp, '.gwork-meta.json'),
      JSON.stringify({
        worktrees: [
          {
            name: 'svc',
            worktree_path: repoDir,
            base: 'main',
            base_commit: staleBaseCommit,
          },
        ],
      })
    );

    const vscodeMock = createVscodeMock();
    const { repoScanner } = loadExtensionModules(vscodeMock);

    // Default (preferMetaBaseCommit: false): dynamic merge-base only shows feat.txt
    const { changes: dynamicChanges } = await repoScanner.scanWorkspaceDir(tmp);
    assert.equal(dynamicChanges.length, 1);
    assert.equal(dynamicChanges[0].base_source, 'merge-base:main');
    assert.deepEqual(
      dynamicChanges[0].files.map((f) => f.path),
      ['feat.txt']
    );

    // With preferMetaBaseCommit: true, static base_commit includes both feat.txt and unrelated.txt
    const { changes: staticChanges } = await repoScanner.scanWorkspaceDir(tmp, { preferMetaBaseCommit: true });
    assert.equal(staticChanges.length, 1);
    assert.equal(staticChanges[0].base_source, 'base_commit');
    assert.deepEqual(
      staticChanges[0].files.map((f) => f.path).sort(),
      ['feat.txt', 'unrelated.txt']
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
    Module._load = origLoad;
  }
});

test('branch.<cur>.vscode-merge-base resolves non-standard release branch automatically', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gwork-diff-vscode-mb-'));
  try {
    git(tmp, ['init', '-b', 'release/s2603']);
    fs.writeFileSync(path.join(tmp, 'rel.txt'), 'r1\n');
    git(tmp, ['add', 'rel.txt']);
    git(tmp, ['commit', '-m', 'release base']);

    git(tmp, ['checkout', '-b', 'feat-rel']);
    git(tmp, ['config', 'branch.feat-rel.vscode-merge-base', 'release/s2603']);
    fs.writeFileSync(path.join(tmp, 'feature.txt'), 'f1\n');
    git(tmp, ['add', 'feature.txt']);
    git(tmp, ['commit', '-m', 'feature commit']);

    const vscodeMock = createVscodeMock();
    const { repoScanner } = loadExtensionModules(vscodeMock);
    const { changes } = await repoScanner.scanWorkspaceDir(tmp);

    assert.equal(changes.length, 1);
    assert.equal(changes[0].base_source, 'merge-base:release/s2603');
    assert.deepEqual(
      changes[0].files.map((f) => f.path),
      ['feature.txt']
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
    Module._load = origLoad;
  }
});

test('gwork-empty provider handles Added/Untracked/Deleted diffs without git ref ~', async () => {
  const vscodeMock = createVscodeMock();
  const { gitUtils, extension } = loadExtensionModules(vscodeMock);
  try {
    const ctx = {
      subscriptions: [],
      globalState: { get: (_, d) => d, update: async () => {} },
      workspaceState: { get: (_, d) => d, update: async () => {} },
    };
    extension.activate(ctx);
    assert.ok(vscodeMock._registeredProviders.has(gitUtils.EMPTY_DIFF_SCHEME));
    assert.equal(vscodeMock._registeredProviders.get(gitUtils.EMPTY_DIFF_SCHEME).provideTextDocumentContent(), '');

    vscodeMock._execCalls.length = 0;
    const fileUri = vscodeMock.Uri.file('/repo/new.go');
    await gitUtils.openSingleDiff(null, fileUri, undefined, fileUri, 'new.go');
    assert.equal(vscodeMock._execCalls[0][0], 'vscode.diff');
    assert.equal(vscodeMock._execCalls[0][1].scheme, gitUtils.EMPTY_DIFF_SCHEME);
    assert.equal(vscodeMock._execCalls[0][2], fileUri);
  } finally {
    Module._load = origLoad;
  }
});

test('UncommittedTreeProvider retains empty workspaces and uses configurable trunkFolderNames', () => {
  const folders = [
    { name: 'main', uri: { scheme: 'file', fsPath: '/ws/main' } },
    { name: 'feat_empty', uri: { scheme: 'file', fsPath: '/ws/feat_empty' } },
    { name: 'feat_dirty', uri: { scheme: 'file', fsPath: '/ws/feat_dirty' } },
  ];
  const vscodeMock = createVscodeMock({ folders, config: { trunkFolderNames: ['main'] } });
  const { uncommittedView } = loadExtensionModules(vscodeMock);
  try {
    const gitApi = {
      repositories: [
        {
          rootUri: vscodeMock.Uri.file('/ws/main/svc'),
          state: {
            HEAD: { name: 'main' },
            mergeChanges: [],
            workingTreeChanges: [{ uri: vscodeMock.Uri.file('/ws/main/svc/a.go'), status: 5 }],
            untrackedChanges: [],
            indexChanges: [],
          },
        },
        {
          rootUri: vscodeMock.Uri.file('/ws/feat_dirty/svc'),
          state: {
            HEAD: { name: 'feat' },
            mergeChanges: [],
            workingTreeChanges: [{ uri: vscodeMock.Uri.file('/ws/feat_dirty/svc/b.go'), status: 5 }],
            untrackedChanges: [],
            indexChanges: [],
          },
        },
      ],
    };

    const dummyCtx = {
      globalState: { get: (_, d) => d, update: async () => {} },
      workspaceState: { get: (_, d) => d, update: async () => {} },
    };
    const prov = new uncommittedView.UncommittedTreeProvider(dummyCtx);
    prov._gitApi = gitApi;
    prov.refresh();

    const groups = prov.getChildren();
    assert.deepEqual(
      groups.map((g) => g.name),
      ['main', 'feat_empty', 'feat_dirty']
    );
    // 'main' is configured as trunk -> collapsed
    assert.equal(prov.getTreeItem(groups[0]).collapsibleState, 1);
    // empty workspace -> None + No changes
    assert.equal(prov.getTreeItem(groups[1]).collapsibleState, 0);
    assert.equal(prov.getTreeItem(groups[1]).description, 'No changes');
    // dirty workspace -> Expanded, and file click payload excludes live repo object
    assert.equal(prov.getTreeItem(groups[2]).collapsibleState, 2);
    const fileItem = prov.getTreeItem(groups[2].repos[0].files[0]);
    assert.equal('repo' in fileItem.command.arguments[0], false);
  } finally {
    Module._load = origLoad;
  }
});

test('CompareTreeProvider supports workspace base override and commit compact folder tree', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gwork-diff-cmp-'));
  try {
    git(tmp, ['init', '-b', 'main']);
    fs.writeFileSync(path.join(tmp, 'init.txt'), '0\n');
    git(tmp, ['add', 'init.txt']);
    git(tmp, ['commit', '-m', 'init']);

    git(tmp, ['checkout', '-b', 'feat-tree']);
    fs.mkdirSync(path.join(tmp, 'internal/app/svc'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'internal/app/svc/a.go'), 'package svc\n');
    git(tmp, ['add', '.']);
    git(tmp, ['commit', '-m', 'feat: add svc']);

    const folders = [{ name: 'ws', uri: { scheme: 'file', fsPath: tmp } }];
    const vscodeMock = createVscodeMock({ folders });
    const { compareView } = loadExtensionModules(vscodeMock);

    const store = new Map();
    const dummyCtx = {
      globalState: { get: (_, d) => d, update: async () => {} },
      workspaceState: {
        get: (k, d) => (store.has(k) ? store.get(k) : d),
        update: async (k, v) => {
          store.set(k, v);
        },
      },
    };

    const prov = new compareView.CompareTreeProvider(dummyCtx);
    await prov.refreshActiveWorkspaces();
    const [group] = await prov.getChildren();
    assert.equal(group.repos.length, 1);
    const repoItem = prov.getTreeItem(group.repos[0]);
    assert.match(repoItem.description, /main \([0-9a-f]{8}\) → Working Tree/);

    // Commit expands into compact folder tree
    const repoChildren = await prov.getChildren(group.repos[0]);
    const commitsBucket = repoChildren.find((c) => c.type === 'commitsBucket');
    const [commitNode] = await prov.getChildren(commitsBucket);
    const commitChildren = await prov.getChildren(commitNode);
    assert.equal(commitChildren.length, 1);
    assert.equal(commitChildren[0].type, 'folder');
    assert.equal(commitChildren[0].label, 'internal/app/svc');

    // Override workspace base to HEAD -> 0 changes
    await prov.setWorkspaceBaseOverride(tmp, 'HEAD', false);
    const [updatedGroup] = await prov.getChildren();
    assert.equal(updatedGroup.repos.length, 0);
    assert.equal(prov.getTreeItem(updatedGroup).description, 'No changes');

    // Reset workspace base -> restored to 1 repo
    await prov.resetWorkspaceBaseOverride(tmp);
    const [restoredGroup] = await prov.getChildren();
    assert.equal(restoredGroup.repos.length, 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
    Module._load = origLoad;
  }
});
