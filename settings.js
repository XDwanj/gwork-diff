'use strict';

const vscode = require('vscode');

const DEFAULT_BASE_BRANCHES = ['origin/main', 'origin/master', 'origin/develop', 'main', 'master', 'develop'];
const DEFAULT_TRUNK_FOLDERS = ['master', 'main'];
const DEFAULT_METADATA_FILE = '.gwork-meta.json';

function getConfig(scopeUri) {
  if (!vscode.workspace || typeof vscode.workspace.getConfiguration !== 'function') {
    return {
      get: (_key, fallback) => fallback,
    };
  }
  return vscode.workspace.getConfiguration('gworkDiff', scopeUri);
}

function getExtensionSettings(scopeUri) {
  const cfg = getConfig(scopeUri);

  const rawBaseBranches = cfg.get('baseBranches', DEFAULT_BASE_BRANCHES);
  const baseBranches =
    Array.isArray(rawBaseBranches) && rawBaseBranches.length > 0
      ? rawBaseBranches.map((v) => String(v || '').trim()).filter(Boolean)
      : DEFAULT_BASE_BRANCHES;

  const rawTrunkFolders = cfg.get('trunkFolderNames', DEFAULT_TRUNK_FOLDERS);
  const trunkFolderNames =
    Array.isArray(rawTrunkFolders) && rawTrunkFolders.length > 0
      ? rawTrunkFolders.map((v) => String(v || '').trim()).filter(Boolean)
      : DEFAULT_TRUNK_FOLDERS;

  const defaultBaseRef = String(cfg.get('defaultBaseRef', '') || '').trim();
  const preferMetaBaseCommit = Boolean(cfg.get('preferMetaBaseCommit', false));
  const skipTrunkFoldersInCompare = Boolean(cfg.get('skipTrunkFoldersInCompare', true));
  const metadataFile = String(cfg.get('metadataFile', DEFAULT_METADATA_FILE) || '').trim();

  return {
    baseBranches,
    trunkFolderNames,
    defaultBaseRef,
    preferMetaBaseCommit,
    skipTrunkFoldersInCompare,
    metadataFile,
  };
}

function isTrunkFolderName(name, scopeUri) {
  const { trunkFolderNames } = getExtensionSettings(scopeUri);
  return trunkFolderNames.includes(name);
}

module.exports = {
  DEFAULT_BASE_BRANCHES,
  DEFAULT_TRUNK_FOLDERS,
  DEFAULT_METADATA_FILE,
  getExtensionSettings,
  isTrunkFolderName,
};
