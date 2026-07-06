import * as path from 'path';
import * as fs from 'fs';
import { app } from 'electron';
import { getRecentItems } from './store';

/**
 * NOTE: isPathInWorkspace and getRelativeWorkspacePath have similar implementations
 * in shared/pathUtils.ts. The duplication exists because:
 *
 * - This file (workspaceDetection.ts): Uses Node.js path.normalize() and path.sep
 *   for platform-native path handling in the main process.
 *
 * - shared/pathUtils.ts: Uses forward slashes universally for cross-process
 *   compatibility (renderer process doesn't have path.sep).
 *
 * Both implementations have the same logic but different path normalization.
 * Use workspaceDetection.ts for main process, shared/pathUtils.ts for renderer.
 */

/**
 * Check if a file path is inside a workspace directory.
 * This properly handles path boundaries to avoid false positives like
 * '/foo/bar_worktrees/...' being considered inside '/foo/bar'.
 *
 * @param filePath - The file path to check
 * @param workspacePath - The workspace path to check against
 * @returns true if the file is inside the workspace
 */
export function isPathInWorkspace(filePath: string, workspacePath: string): boolean {
  if (!filePath || !workspacePath) {
    return false;
  }

  const normalizedFile = path.normalize(filePath);
  const normalizedWorkspace = path.normalize(workspacePath);

  // Must either be exactly the workspace path or start with workspace + separator
  return (
    normalizedFile === normalizedWorkspace ||
    normalizedFile.startsWith(normalizedWorkspace + path.sep)
  );
}

/**
 * Get the relative path of a file within a workspace.
 * Returns null if the file is not inside the workspace.
 *
 * @param filePath - The absolute file path
 * @param workspacePath - The workspace path
 * @returns The relative path, or null if the file is not in the workspace
 */
export function getRelativeWorkspacePath(filePath: string, workspacePath: string): string | null {
  if (!isPathInWorkspace(filePath, workspacePath)) {
    return null;
  }

  const normalizedFile = path.normalize(filePath);
  const normalizedWorkspace = path.normalize(workspacePath);

  if (normalizedFile === normalizedWorkspace) {
    return '';
  }

  // +1 for the path separator
  return normalizedFile.substring(normalizedWorkspace.length + 1);
}

/**
 * ws clone layout (github.com/syncmapcode/ws): a project directory whose
 * children are all git worktrees, sharing a `.repo` git dir sibling:
 *
 *   ~/proj/.repo/git  <- shared git dir (has HEAD/config like any git dir)
 *   ~/proj/main       <- worktree
 *   ~/proj/feature-x  <- worktree
 *
 * A directory is "in ws layout" when its parent contains a `.repo` that looks
 * like a git dir. Checks are memoized briefly because these helpers sit on
 * hot, previously fs-free paths (permission checks, IPC handlers).
 */
const wsRepoMarkerCache = new Map<string, { value: boolean; at: number }>();
const WS_MARKER_CACHE_TTL_MS = 5000;

/**
 * Whether `containerDir` holds a ws clone's shared git dir. ws nests it at
 * `.repo/git/`; also accept `.repo` itself being a bare git dir for
 * robustness.
 */
function hasWsRepoMarker(containerDir: string): boolean {
  const cached = wsRepoMarkerCache.get(containerDir);
  if (cached && Date.now() - cached.at < WS_MARKER_CACHE_TTL_MS) {
    return cached.value;
  }
  let value = false;
  try {
    const repoDir = path.join(containerDir, '.repo');
    const gitDirCandidates = [path.join(repoDir, 'git'), repoDir];
    value = gitDirCandidates.some(
      (dir) => fs.existsSync(path.join(dir, 'HEAD')) || fs.existsSync(path.join(dir, 'config'))
    );
  } catch {
    value = false;
  }
  wsRepoMarkerCache.set(containerDir, { value, at: Date.now() });
  return value;
}

export function getWsCloneParentDir(dirPath: string): string | null {
  if (!dirPath) {
    return null;
  }
  const normalized = normalizeWorkspacePath(dirPath);
  const parent = path.dirname(normalized);
  if (parent === normalized) {
    return null;
  }
  return hasWsRepoMarker(parent) ? parent : null;
}

/**
 * Whether `dirPath` is itself a ws clone root (the container holding `.repo`
 * plus the worktree siblings) - i.e. the user opened the whole clone as their
 * workspace rather than one worktree inside it.
 */
export function isWsCloneRoot(dirPath: string): boolean {
  if (!dirPath) {
    return false;
  }
  return hasWsRepoMarker(normalizeWorkspacePath(dirPath));
}

/** Test hook: the memoized `.repo` lookups otherwise outlive tmp-dir fixtures. */
export function __clearWsLayoutCacheForTests(): void {
  wsRepoMarkerCache.clear();
}

/**
 * Human-facing name for a workspace. Plain projects use the directory
 * basename. ws worktrees use `<container>/<worktree>` (e.g. "myproj/main") -
 * every ws clone's default worktree is named after the default branch, so the
 * bare basename ("main") would make all ws projects look identical.
 */
export function getWorkspaceDisplayName(workspacePath: string): string {
  if (!workspacePath) {
    return workspacePath;
  }
  const normalized = normalizeWorkspacePath(workspacePath);
  const name = path.basename(normalized);
  if (getWsCloneParentDir(normalized)) {
    return `${path.basename(path.dirname(normalized))}/${name}`;
  }
  return name;
}

/**
 * When the user opens a ws clone root (the container holding `.repo`), the
 * workspace should be one of its worktrees instead - the container is not a
 * git repo and none of the workspace machinery (git status, diffs, explorer)
 * works on it. Pick, in order:
 * 1. the most recently opened sibling workspace
 * 2. the default-branch worktree (branch name from `.repo/git/HEAD`)
 * 3. the first sibling directory that is a git worktree (has `.git`)
 * Returns null when `dirPath` is not a clone root or no worktree exists.
 */
export function resolveWsCloneRootOpenTarget(dirPath: string): string | null {
  if (!dirPath || !isWsCloneRoot(dirPath)) {
    return null;
  }
  const root = normalizeWorkspacePath(dirPath);

  const isWorktreeDir = (p: string): boolean => {
    try {
      return fs.statSync(p).isDirectory() && fs.existsSync(path.join(p, '.git'));
    } catch {
      return false;
    }
  };

  try {
    for (const item of getRecentItems('workspaces')) {
      if (!item?.path) continue;
      const recentPath = normalizeWorkspacePath(item.path);
      if (path.dirname(recentPath) === root && isWorktreeDir(recentPath)) {
        return recentPath;
      }
    }
  } catch {
    // recents unavailable - fall through
  }

  for (const gitDir of [path.join(root, '.repo', 'git'), path.join(root, '.repo')]) {
    try {
      const head = fs.readFileSync(path.join(gitDir, 'HEAD'), 'utf8').trim();
      const match = head.match(/^ref: refs\/heads\/(.+)$/);
      if (match) {
        const candidate = path.join(root, match[1]);
        if (isWorktreeDir(candidate)) {
          return candidate;
        }
      }
      break;
    } catch {
      // try the next candidate git dir
    }
  }

  try {
    const entries = fs
      .readdirSync(root, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
      .map((e) => path.join(root, e.name))
      .sort();
    for (const candidate of entries) {
      if (isWorktreeDir(candidate)) {
        return candidate;
      }
    }
  } catch {
    // unreadable - no redirect
  }
  return null;
}

/**
 * Walk up from `p` (inclusive) to the nearest directory that is itself a ws
 * worktree (its parent contains `.repo`). Returns null when `p` is not inside
 * a ws clone layout. Handles subfolders inside a worktree the same way the
 * `_worktrees` regex handles subfolders of git-backend worktrees.
 */
export function findWsWorktreeRoot(p: string): string | null {
  if (!p) {
    return null;
  }
  return findNearestAncestor(normalizeWorkspacePath(p), (dir) => getWsCloneParentDir(dir) !== null);
}

/**
 * Resolve the "project" for a ws worktree: whatever the user actually opened
 * as a workspace. In ws layout every sibling (including `main`) is a
 * worktree, so the project is a convention, not a path shape:
 * 1. the worktree itself, if it was opened as a workspace (recent workspaces)
 * 2. else the most recently opened clone root (the container holding `.repo`)
 *    or sibling workspace
 * 3. else a sibling named `main`, if present
 * 4. else the worktree itself
 */
function resolveWsProjectForWorktree(wsWorktreeRoot: string): string {
  const parentDir = path.dirname(wsWorktreeRoot);
  let recents: Array<{ path: string }> = [];
  try {
    recents = getRecentItems('workspaces');
  } catch {
    recents = [];
  }
  for (const item of recents) {
    if (!item?.path) continue;
    const recentPath = normalizeWorkspacePath(item.path);
    if (recentPath === wsWorktreeRoot) {
      return wsWorktreeRoot;
    }
  }
  for (const item of recents) {
    if (!item?.path) continue;
    const recentPath = normalizeWorkspacePath(item.path);
    if (recentPath === parentDir && isWsCloneRoot(recentPath)) {
      return recentPath;
    }
    if (path.dirname(recentPath) === parentDir && getWsCloneParentDir(recentPath) !== null) {
      return recentPath;
    }
  }
  const mainSibling = path.join(parentDir, 'main');
  try {
    if (fs.existsSync(mainSibling) && fs.statSync(mainSibling).isDirectory()) {
      return mainSibling;
    }
  } catch {
    // fall through
  }
  return wsWorktreeRoot;
}

/**
 * Resolve a workspace path to its parent project path.
 * If the path is a worktree (matches {project}_worktrees/<name> pattern, where
 * <name> may be nested for branch-style worktree names like `feature/foo`),
 * returns the parent project path. ws-layout worktrees (siblings of a `.repo`
 * dir) resolve to the sibling the user opened as a workspace (see
 * resolveWsProjectForWorktree). Otherwise returns the original path.
 *
 * This is used by the permission system to ensure worktrees inherit
 * trust status and tool patterns from their parent project.
 *
 * @param workspacePath - The workspace path to resolve
 * @returns The parent project path, or the original path if not a worktree
 */
export function resolveProjectPath(workspacePath: string): string {
  if (!workspacePath) {
    return workspacePath;
  }

  // Normalize the path to remove trailing slashes for consistent matching
  const normalizedPath = normalizeWorkspacePath(workspacePath);

  // Match pattern: /{project}_worktrees/{...name}
  // The trailing segment may itself contain slashes: branch-style worktree
  // names like `feature/foo` create nested directories
  // (`{project}_worktrees/feature/foo`). Match the whole remainder, not a
  // single segment, so those resolve to the project too. The greedy (.+)
  // anchors on the last `_worktrees/`. Use [\\/] for forward+backslash.
  const match = normalizedPath.match(/^(.+)_worktrees[\\/].+$/);
  if (match) {
    return match[1];
  }

  const wsWorktreeRoot = findWsWorktreeRoot(normalizedPath);
  if (wsWorktreeRoot) {
    return resolveWsProjectForWorktree(wsWorktreeRoot);
  }

  return normalizedPath;
}

/**
 * Check if a path is a worktree path.
 *
 * @param workspacePath - The path to check
 * @returns true if the path appears to be a worktree
 */
export function isWorktreePath(workspacePath: string): boolean {
  if (!workspacePath) {
    return false;
  }

  const normalizedPath = normalizeWorkspacePath(workspacePath);
  // Use [\\/] to match both forward and backslash (Windows and Unix).
  // `.+$` (not `[^\\/]+$`) so nested/branch-style worktree names match too.
  if (/_worktrees[\\/].+$/.test(normalizedPath)) {
    return true;
  }
  // ws clone layout: every sibling of `.repo` is a worktree (including the
  // one the user opened as their workspace; resolveProjectPath handles that).
  return findWsWorktreeRoot(normalizedPath) !== null;
}

/**
 * Walk up the directory tree from `startPath` (inclusive) and return the first
 * ancestor for which `predicate` is true, or null if none match.
 *
 * If `stopAt` is provided, the walk is bounded above by that directory
 * (inclusive): `stopAt` is still tested, but the walk never climbs past it.
 * Otherwise the walk is bounded only by the filesystem root.
 *
 * Used by the permission layer so a subfolder inherits the agent permissions of
 * the nearest ancestor directory that has them explicitly set (the project the
 * user trusted), while `stopAt` keeps that inheritance from crossing a project
 * boundary. Pure and synchronous — the caller supplies the lookup.
 */
export function findNearestAncestor(
  startPath: string,
  predicate: (dir: string) => boolean,
  stopAt?: string,
): string | null {
  if (!startPath) {
    return null;
  }

  let current = normalizeWorkspacePath(startPath);
  const root = path.parse(current).root;
  const boundary = stopAt ? normalizeWorkspacePath(stopAt) : null;

  // Bounded by `stopAt` (if given) and the filesystem root; dirname() converges.
  while (true) {
    if (predicate(current)) {
      return current;
    }
    // Reached the inclusive upper boundary without a match - do not climb past it.
    if (boundary && current === boundary) {
      return null;
    }
    const parent = path.dirname(current);
    if (parent === current || current === root) {
      return null;
    }
    current = parent;
  }
}

/**
 * Walk up from `startPath` (inclusive) to the nearest directory that is a git
 * repository root (contains a `.git` directory or file), or null if none is
 * found up to the filesystem root.
 *
 * The permission cascade uses this as the upper bound of its trust walk: a real
 * project is a git repo, so bounding the walk here means a subfolder inherits
 * its OWN project's trust, but a distinct project (its own `.git`) nested under
 * a trusted parent directory does not silently inherit that parent's trust.
 */
export function findProjectRoot(startPath: string): string | null {
  return findNearestAncestor(startPath, (dir) => {
    try {
      return fs.existsSync(path.join(dir, '.git'));
    } catch {
      return false;
    }
  });
}

/**
 * Normalize workspace paths for matching while preserving filesystem roots.
 * Example: "C:\\" must stay "C:\\" (not "C:").
 */
function normalizeWorkspacePath(workspacePath: string): string {
  const normalizedPath = path.normalize(workspacePath);

  // Preserve Windows roots (drive and UNC) even when running on non-Windows hosts.
  const windowsRoot = path.win32.parse(normalizedPath).root;
  if (
    windowsRoot &&
    normalizedPath.replace(/[\\/]/g, '/') === windowsRoot.replace(/[\\/]/g, '/')
  ) {
    return windowsRoot;
  }

  // Preserve POSIX root.
  const posixRoot = path.posix.parse(normalizedPath).root;
  if (normalizedPath === posixRoot) {
    return posixRoot;
  }

  return normalizedPath.replace(/[\\/]+$/, '');
}

/**
 * Check if a file is within a workspace, including worktree relationships.
 * This handles three cases:
 * 1. Direct match - file is inside the workspace path
 * 2. Worktree parent - if workspace is a worktree, checks if file is in the parent project
 * 3. Worktree child - if file is in a worktree of the workspace
 *
 * @param filePath - The file path to check
 * @param workspacePath - The workspace path to check against
 * @returns true if the file is within the workspace or a related worktree
 */
export function isFileInWorkspaceOrWorktree(filePath: string, workspacePath: string): boolean {
  if (!filePath || !workspacePath) {
    return false;
  }

  // Direct match - use path.sep for cross-platform compatibility
  if (filePath.startsWith(workspacePath + path.sep) || filePath === workspacePath) {
    return true;
  }

  // If workspace is a worktree, check if file is in the parent project
  if (isWorktreePath(workspacePath)) {
    const projectPath = resolveProjectPath(workspacePath);
    if (filePath.startsWith(projectPath + path.sep) || filePath === projectPath) {
      return true;
    }
  }

  // If file path looks like it's in a worktree of this workspace
  // e.g., workspace is /foo/bar, file is /foo/bar_worktrees/branch/file.txt
  // Use escaped path.sep in regex for cross-platform compatibility
  const escapedSep = path.sep.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const worktreePattern = new RegExp(`^${workspacePath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}_worktrees${escapedSep}`);
  if (worktreePattern.test(filePath)) {
    return true;
  }

  // ws clone layout: sibling worktrees (and the shared .repo git dir) live
  // directly under the workspace's parent directory.
  const wsParent = getWsCloneParentDir(workspacePath);
  if (wsParent && (filePath === wsParent || filePath.startsWith(wsParent + path.sep))) {
    return true;
  }

  return false;
}

/**
 * Detects which known workspace (if any) contains the given file path.
 * Checks recent workspaces and returns the workspace path if the file
 * is located within any known workspace directory.
 *
 * @param filePath - Absolute path to the file
 * @returns The workspace path if found, null otherwise
 */
export function detectFileWorkspace(filePath: string): string | null {
  if (!filePath || !path.isAbsolute(filePath)) {
    return null;
  }

  const recentWorkspaces = getRecentItems('workspaces');

  // Normalize the file path for comparison
  const normalizedFilePath = path.normalize(filePath);

  for (const workspace of recentWorkspaces) {
    const normalizedWorkspacePath = path.normalize(workspace.path);

    // Check if file is inside this workspace
    // Use path.sep to ensure we match complete directory names
    if (
      normalizedFilePath.startsWith(normalizedWorkspacePath + path.sep) ||
      normalizedFilePath === normalizedWorkspacePath
    ) {
      return workspace.path;
    }
  }

  return null;
}

/**
 * Finds the closest parent directory that could be a workspace root.
 * Looks for common project indicators like .git, package.json, etc.
 *
 * @param filePath - Absolute path to the file
 * @returns Suggested workspace path or the file's directory
 */
export function suggestWorkspaceForFile(filePath: string): string {
  const fs = require('fs');

  let currentDir = path.dirname(filePath);
  const root = path.parse(currentDir).root;

  // Walk up the directory tree looking for project indicators
  while (currentDir !== root) {
    // Check for common project root indicators
    const indicators = ['.git', 'package.json', '.vscode', '.idea', 'Cargo.toml', 'go.mod'];

    for (const indicator of indicators) {
      const indicatorPath = path.join(currentDir, indicator);
      try {
        if (fs.existsSync(indicatorPath)) {
          return currentDir;
        }
      } catch (err) {
        // Ignore errors checking for indicators
      }
    }

    // Move up one directory
    const parentDir = path.dirname(currentDir);
    if (parentDir === currentDir) {
      break; // Reached root
    }
    currentDir = parentDir;
  }

  // If no project root found, use the file's directory
  return path.dirname(filePath);
}

/**
 * Checks if a workspace directory is a Nimbalyst extension project.
 * An extension project is identified by having a manifest.json with an 'id' field
 * that looks like an extension ID (contains a dot, e.g., 'com.example.my-extension').
 *
 * @param workspacePath - Absolute path to the workspace directory
 * @returns true if the workspace appears to be an extension project
 */
export function isExtensionProject(workspacePath: string): boolean {
  if (!workspacePath) {
    return false;
  }

  const manifestPath = path.join(workspacePath, 'manifest.json');

  try {
    if (!fs.existsSync(manifestPath)) {
      return false;
    }

    const manifestContent = fs.readFileSync(manifestPath, 'utf8');
    const manifest = JSON.parse(manifestContent);

    // Check for extension-like manifest structure:
    // - Has an 'id' field with a dot (like 'com.example.extension')
    // - Has a 'name' field
    // - Has 'contributions' or 'main' field (extension entry point indicators)
    if (
      manifest.id &&
      typeof manifest.id === 'string' &&
      manifest.id.includes('.') &&
      manifest.name &&
      (manifest.contributions || manifest.main)
    ) {
      return true;
    }
  } catch (error) {
    // Invalid JSON or read error - not an extension project
  }

  return false;
}

/**
 * Gets the path to the Extension SDK documentation.
 * In development, this is the source folder. In production, it's bundled in resources.
 *
 * @returns The path to the SDK docs, or null if not found
 */
export function getExtensionSDKDocsPath(): string | null {
  // In development: use the source folder
  // __dirname is packages/electron/out/main when running from built code
  if (process.env.NODE_ENV === 'development' || !app.isPackaged) {
    // Go up to packages/electron, then to packages/extension-sdk-docs
    const devPath = path.join(__dirname, '..', '..', '..', 'extension-sdk-docs');
    if (fs.existsSync(devPath)) {
      return devPath;
    }
  }

  // In production: use bundled resources
  const resourcesPath = path.join(process.resourcesPath, 'extension-sdk-docs');
  if (fs.existsSync(resourcesPath)) {
    return resourcesPath;
  }

  return null;
}

/**
 * Gets additional directories that should be accessible to Claude for the given workspace.
 * This includes:
 * - Extension SDK documentation when working on an extension project
 * - Parent project directory when working in a worktree
 *
 * @param workspacePath - The current workspace path
 * @returns Array of additional directory paths Claude should have access to
 */
export function getAdditionalDirectoriesForWorkspace(workspacePath: string): string[] {
  const additionalDirs = new Set<string>();
  const projectPath = resolveProjectPath(workspacePath);

  // If this is a worktree, add the parent project directory so the agent can
  // read shared configs (.claude/settings.json, package.json) and reach the
  // shared .git common dir for operations like `git rebase --continue`.
  // (In ws layout the opened workspace can BE the project - skip the self-grant.)
  if (isWorktreePath(workspacePath) && projectPath !== normalizeWorkspacePath(workspacePath)) {
    additionalDirs.add(projectPath);
  }

  // ws clone layout: the shared git dir is `.repo` next to the worktrees, not
  // inside the project dir - grant it so in-worktree git operations work.
  const wsParent = getWsCloneParentDir(workspacePath);
  if (wsParent) {
    additionalDirs.add(path.join(wsParent, '.repo'));
  }

  // Include every sibling worktree for this project. Without this, an
  // orchestrator session running in the parent project (or in one worktree)
  // hits Codex's workspace-write sandbox the moment it tries to coordinate
  // edits in a sibling worktree, and `--add-dir` is never set on the spawned
  // CLI invocation. Listing the filesystem keeps this sync and self-contained
  // (no DB query) and matches the existing worktree directory convention used
  // by GitWorktreeService.
  const siblingWorktrees = listSiblingWorktreePaths(projectPath);
  for (const siblingPath of siblingWorktrees) {
    if (siblingPath !== workspacePath) {
      additionalDirs.add(siblingPath);
    }
  }

  if (isExtensionProject(projectPath)) {
    const sdkDocsPath = getExtensionSDKDocsPath();
    if (sdkDocsPath) {
      additionalDirs.add(sdkDocsPath);
    }
  }

  return Array.from(additionalDirs);
}

/**
 * List full filesystem paths of every sibling worktree directory for a
 * project, following Nimbalyst's `<project>_worktrees/<name>` convention.
 * Returns an empty list if the worktrees directory does not exist or cannot
 * be read. Sync so it can be used from the synchronous additionalDirectories
 * loader contract.
 */
function listSiblingWorktreePaths(projectPath: string): string[] {
  if (!projectPath) {
    return [];
  }

  // ws clone layout: siblings under the shared parent (skip `.repo`/dotdirs;
  // require a `.git` entry so unrelated directories don't get access grants).
  const wsParent = getWsCloneParentDir(projectPath);
  if (wsParent) {
    try {
      const entries = fs.readdirSync(wsParent, { withFileTypes: true });
      return entries
        .filter(
          (entry) =>
            entry.isDirectory() &&
            !entry.name.startsWith('.') &&
            fs.existsSync(path.join(wsParent, entry.name, '.git'))
        )
        .map((entry) => path.join(wsParent, entry.name));
    } catch {
      return [];
    }
  }

  const projectName = path.basename(projectPath);
  const worktreesDir = path.resolve(projectPath, '..', `${projectName}_worktrees`);
  if (!fs.existsSync(worktreesDir)) {
    return [];
  }
  try {
    const entries = fs.readdirSync(worktreesDir, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isDirectory())
      .map((entry) => path.join(worktreesDir, entry.name));
  } catch {
    return [];
  }
}
