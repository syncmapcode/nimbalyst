/**
 * WorktreeBackend - seam between the worktree IPC/DB flow and the mechanism
 * that materializes worktrees on disk.
 *
 * The database remains the source of truth for Nimbalyst metadata (ids,
 * display names, pinning, archiving, session linkage) regardless of backend.
 * Only creation, deletion, and name de-dup differ:
 * - git (default): `git worktree add` into `../{project}_worktrees/`
 * - ws: `ws new`/`ws drop` into the flat ws clone layout, with a microVM
 *   paired to each worktree
 *
 * Diff/status/merge/commit operations stay on GitWorktreeService for both
 * backends - ws worktrees are ordinary git worktrees on the host.
 */

import { GitWorktreeService, Worktree, CreateWorktreeOptions } from '../GitWorktreeService';
import { WsWorktreeBackend } from './WsWorktreeBackend';
import { detectWsProject } from './wsProject';

export interface WorktreeBackend {
  readonly kind: 'git' | 'ws';
  createWorktree(workspacePath: string, options?: CreateWorktreeOptions): Promise<Worktree>;
  deleteWorktree(worktreePath: string, workspacePath: string): Promise<void>;
  /** Directory names already taken by worktrees of this project (name de-dup). */
  getExistingWorktreeDirectories(workspacePath: string): Set<string>;
}

export class GitWorktreeBackend implements WorktreeBackend {
  readonly kind = 'git' as const;

  constructor(private readonly service: GitWorktreeService = new GitWorktreeService()) {}

  createWorktree(workspacePath: string, options?: CreateWorktreeOptions): Promise<Worktree> {
    return this.service.createWorktree(workspacePath, options);
  }

  deleteWorktree(worktreePath: string, workspacePath: string): Promise<void> {
    return this.service.deleteWorktree(worktreePath, workspacePath);
  }

  getExistingWorktreeDirectories(workspacePath: string): Set<string> {
    return this.service.getExistingWorktreeDirectories(workspacePath);
  }
}

/**
 * Pick the backend for a workspace. ws when the project is ws-managed
 * (detection + per-project setting), git otherwise.
 */
export function resolveWorktreeBackend(workspacePath: string): WorktreeBackend {
  const wsInfo = detectWsProject(workspacePath);
  if (wsInfo) {
    return new WsWorktreeBackend(wsInfo);
  }
  return new GitWorktreeBackend();
}
