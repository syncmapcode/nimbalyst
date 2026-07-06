import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

vi.mock('../store', () => ({
  getRecentItems: vi.fn(() => []),
}));

import { getRecentItems } from '../store';
import {
  getWsCloneParentDir,
  isWsCloneRoot,
  resolveWsCloneRootOpenTarget,
  getWorkspaceDisplayName,
  findWsWorktreeRoot,
  resolveProjectPath,
  isWorktreePath,
  isFileInWorkspaceOrWorktree,
  getAdditionalDirectoriesForWorkspace,
  __clearWsLayoutCacheForTests,
} from '../workspaceDetection';

/**
 * ws clone layout fixture (real layout — the shared git dir nests at .repo/git):
 *   <tmp>/proj/.repo/git/HEAD   (shared git dir marker)
 *   <tmp>/proj/main/.git
 *   <tmp>/proj/feature1/.git
 *   <tmp>/proj/feature1/sub/
 *   <tmp>/plain                 (ordinary directory, no ws layout)
 */
describe('workspaceDetection - ws clone layout', () => {
  let tmp: string;
  let proj: string;
  let mainWt: string;
  let feature1: string;
  let plain: string;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ws-layout-'));
    proj = path.join(tmp, 'proj');
    mainWt = path.join(proj, 'main');
    feature1 = path.join(proj, 'feature1');
    plain = path.join(tmp, 'plain');

    fs.mkdirSync(path.join(proj, '.repo', 'git'), { recursive: true });
    fs.writeFileSync(path.join(proj, '.repo', 'git', 'HEAD'), 'ref: refs/heads/main\n');
    for (const wt of [mainWt, feature1]) {
      fs.mkdirSync(wt, { recursive: true });
      fs.writeFileSync(path.join(wt, '.git'), 'gitdir: ../.repo/git/worktrees/x\n');
    }
    fs.mkdirSync(path.join(feature1, 'sub'), { recursive: true });
    fs.mkdirSync(plain, { recursive: true });

    __clearWsLayoutCacheForTests();
    vi.mocked(getRecentItems).mockReturnValue([]);
  });

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
    __clearWsLayoutCacheForTests();
  });

  describe('getWsCloneParentDir / findWsWorktreeRoot', () => {
    it('detects the parent dir for ws worktrees', () => {
      expect(getWsCloneParentDir(feature1)).toBe(proj);
      expect(getWsCloneParentDir(mainWt)).toBe(proj);
    });

    it('returns null outside a ws layout', () => {
      expect(getWsCloneParentDir(plain)).toBeNull();
      expect(getWsCloneParentDir(tmp)).toBeNull();
    });

    it('also accepts a flat .repo git dir (no git/ nesting)', () => {
      const flatProj = path.join(tmp, 'flat');
      const wt = path.join(flatProj, 'main');
      fs.mkdirSync(path.join(flatProj, '.repo'), { recursive: true });
      fs.writeFileSync(path.join(flatProj, '.repo', 'HEAD'), 'ref: refs/heads/main\n');
      fs.mkdirSync(wt, { recursive: true });
      expect(getWsCloneParentDir(wt)).toBe(flatProj);
    });

    it('resolves subfolders to their worktree root', () => {
      expect(findWsWorktreeRoot(path.join(feature1, 'sub'))).toBe(feature1);
      expect(findWsWorktreeRoot(feature1)).toBe(feature1);
      expect(findWsWorktreeRoot(plain)).toBeNull();
    });
  });

  describe('resolveWsCloneRootOpenTarget', () => {
    it('redirects the clone root to the default-branch worktree', () => {
      expect(resolveWsCloneRootOpenTarget(proj)).toBe(mainWt);
    });

    it('prefers the most recently opened sibling workspace', () => {
      vi.mocked(getRecentItems).mockReturnValue([{ path: feature1, timestamp: 1 } as any]);
      expect(resolveWsCloneRootOpenTarget(proj)).toBe(feature1);
    });

    it('falls back to any sibling worktree when the default branch has no dir', () => {
      fs.rmSync(mainWt, { recursive: true, force: true });
      expect(resolveWsCloneRootOpenTarget(proj)).toBe(feature1);
    });

    it('returns null for non-clone-root paths', () => {
      expect(resolveWsCloneRootOpenTarget(mainWt)).toBeNull();
      expect(resolveWsCloneRootOpenTarget(plain)).toBeNull();
    });

    it('returns null when the clone root has no worktrees yet', () => {
      for (const wt of [mainWt, feature1]) {
        fs.rmSync(wt, { recursive: true, force: true });
      }
      __clearWsLayoutCacheForTests();
      expect(resolveWsCloneRootOpenTarget(proj)).toBeNull();
    });
  });

  describe('getWorkspaceDisplayName', () => {
    it('shows <container>/<worktree> for ws worktrees', () => {
      expect(getWorkspaceDisplayName(mainWt)).toBe('proj/main');
      expect(getWorkspaceDisplayName(feature1)).toBe('proj/feature1');
    });

    it('shows the basename for ordinary projects', () => {
      expect(getWorkspaceDisplayName(plain)).toBe('plain');
    });
  });

  describe('isWsCloneRoot', () => {
    it('recognizes the container holding .repo', () => {
      expect(isWsCloneRoot(proj)).toBe(true);
    });

    it('is false for worktrees and ordinary directories', () => {
      expect(isWsCloneRoot(feature1)).toBe(false);
      expect(isWsCloneRoot(plain)).toBe(false);
    });
  });

  describe('isWorktreePath', () => {
    it('treats ws siblings as worktrees', () => {
      expect(isWorktreePath(feature1)).toBe(true);
      expect(isWorktreePath(mainWt)).toBe(true);
    });

    it('still matches the classic _worktrees convention', () => {
      expect(isWorktreePath('/path/to/project_worktrees/swift-falcon')).toBe(true);
    });

    it('is false for ordinary directories', () => {
      expect(isWorktreePath(plain)).toBe(false);
    });
  });

  describe('resolveProjectPath', () => {
    it('resolves to the worktree itself when it was opened as a workspace', () => {
      vi.mocked(getRecentItems).mockReturnValue([
        { path: feature1, timestamp: 2 } as any,
        { path: mainWt, timestamp: 1 } as any,
      ]);
      expect(resolveProjectPath(feature1)).toBe(feature1);
    });

    it('resolves to the most recent sibling workspace otherwise', () => {
      vi.mocked(getRecentItems).mockReturnValue([{ path: mainWt, timestamp: 1 } as any]);
      expect(resolveProjectPath(feature1)).toBe(mainWt);
    });

    it('resolves to the clone root when the container was opened as the workspace', () => {
      vi.mocked(getRecentItems).mockReturnValue([{ path: proj, timestamp: 1 } as any]);
      expect(resolveProjectPath(feature1)).toBe(proj);
    });

    it('falls back to the main sibling when no recent workspace matches', () => {
      expect(resolveProjectPath(feature1)).toBe(mainWt);
    });

    it('falls back to the worktree itself when there is no main sibling', () => {
      fs.rmSync(mainWt, { recursive: true, force: true });
      expect(resolveProjectPath(feature1)).toBe(feature1);
    });

    it('resolves subfolders inside a ws worktree', () => {
      vi.mocked(getRecentItems).mockReturnValue([{ path: mainWt, timestamp: 1 } as any]);
      expect(resolveProjectPath(path.join(feature1, 'sub'))).toBe(mainWt);
    });

    it('leaves non-ws paths unchanged', () => {
      expect(resolveProjectPath(plain)).toBe(plain);
    });
  });

  describe('getAdditionalDirectoriesForWorkspace', () => {
    it('grants the shared .repo dir and sibling worktrees', () => {
      vi.mocked(getRecentItems).mockReturnValue([{ path: feature1, timestamp: 1 } as any]);
      const dirs = getAdditionalDirectoriesForWorkspace(feature1);
      expect(dirs).toContain(path.join(proj, '.repo'));
      expect(dirs).toContain(mainWt);
      expect(dirs).not.toContain(feature1);
    });
  });

  describe('isFileInWorkspaceOrWorktree', () => {
    it('accepts files in sibling worktrees and the shared git dir', () => {
      expect(isFileInWorkspaceOrWorktree(path.join(mainWt, 'foo.txt'), feature1)).toBe(true);
      expect(isFileInWorkspaceOrWorktree(path.join(proj, '.repo', 'HEAD'), feature1)).toBe(true);
    });

    it('rejects files outside the ws project', () => {
      expect(isFileInWorkspaceOrWorktree(path.join(plain, 'foo.txt'), feature1)).toBe(false);
    });
  });
});
