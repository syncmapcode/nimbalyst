/**
 * WsWorktreeBackend - worktree creation/deletion via the ws CLI.
 *
 * ws places worktrees flat in the project root (siblings of `.repo`), names
 * the branch after the worktree (no `worktree/` prefix), and pairs each
 * worktree with a microVM that boots lazily on first `ws up`/`ws claude`.
 */

import * as fs from 'fs';
import * as path from 'path';
import { ulid } from 'ulid';
import log from 'electron-log/main';
import { GitWorktreeService, Worktree, CreateWorktreeOptions } from '../GitWorktreeService';
import type { WorktreeBackend } from './WorktreeBackend';
import { WsProjectInfo, runWs } from './wsProject';

const logger = log.scope('WsWorktreeBackend');

export class WsWorktreeBackend implements WorktreeBackend {
  readonly kind = 'ws' as const;

  constructor(
    private readonly info: WsProjectInfo,
    private readonly gitService: GitWorktreeService = new GitWorktreeService()
  ) {}

  getExistingWorktreeDirectories(_workspacePath: string): Set<string> {
    const names = new Set<string>();
    try {
      const entries = fs.readdirSync(this.info.projectRoot, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.isDirectory() && !entry.name.startsWith('.')) {
          names.add(entry.name);
        }
      }
    } catch (error) {
      logger.warn('Failed to list ws project root for name de-dup', {
        projectRoot: this.info.projectRoot,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    return names;
  }

  async createWorktree(workspacePath: string, options: CreateWorktreeOptions = {}): Promise<Worktree> {
    if (!workspacePath) {
      throw new Error('workspacePath is required');
    }
    const name = options.name;
    if (!name) {
      // Handlers always generate a name before calling the backend.
      throw new Error('WsWorktreeBackend.createWorktree requires an explicit name');
    }

    const baseBranch = options.baseBranch || (await this.resolveDefaultBaseBranch(workspacePath));
    const worktreePath = path.join(this.info.projectRoot, name);

    if (fs.existsSync(worktreePath)) {
      // 'already exists' keeps the create handler's name-collision retry working.
      throw new Error(`Worktree directory already exists: ${worktreePath}`);
    }

    logger.info('Creating ws worktree', { workspacePath, name, baseBranch, worktreePath });
    await runWs(this.info.wsBinary, ['new', baseBranch, name], workspacePath, 120_000);

    if (!fs.existsSync(worktreePath)) {
      throw new Error(
        `ws new succeeded but the expected worktree directory was not created: ${worktreePath}`
      );
    }

    // ws names the branch after the worktree; read the real one to be safe.
    let branch = name;
    try {
      branch = (await this.gitService.getRepoCurrentBranch(worktreePath)) || name;
    } catch {
      // keep the convention-based fallback
    }

    return {
      id: ulid(),
      name,
      path: worktreePath,
      branch,
      baseBranch,
      projectPath: workspacePath,
      createdAt: Date.now(),
    };
  }

  /**
   * The workspace may be the clone root (container holding `.repo`), which is
   * not itself a git repo - fall back to the shared repo's HEAD.
   */
  private async resolveDefaultBaseBranch(workspacePath: string): Promise<string> {
    try {
      const branch = await this.gitService.getRepoCurrentBranch(workspacePath);
      if (branch) {
        return branch;
      }
    } catch {
      // container mode - read the shared git dir below
    }
    for (const gitDir of [
      path.join(this.info.projectRoot, '.repo', 'git'),
      path.join(this.info.projectRoot, '.repo'),
    ]) {
      try {
        const head = fs.readFileSync(path.join(gitDir, 'HEAD'), 'utf8').trim();
        const match = head.match(/^ref: refs\/heads\/(.+)$/);
        if (match) {
          return match[1];
        }
      } catch {
        // try the next candidate
      }
    }
    return 'main';
  }

  async deleteWorktree(worktreePath: string, workspacePath: string): Promise<void> {
    if (!worktreePath) {
      throw new Error('worktreePath is required');
    }
    if (!workspacePath) {
      throw new Error('workspacePath is required');
    }

    // `ws drop -w <path>` tears down the VM and removes the worktree;
    // `--force` matches the git backend's remove-even-if-dirty semantics.
    // Generous timeout: VM teardown can be slow.
    let dropError: unknown = null;
    try {
      await runWs(this.info.wsBinary, ['drop', '-w', worktreePath, '--force'], workspacePath, 180_000);
    } catch (error) {
      dropError = error;
      logger.warn('ws drop failed; falling back to git removal', {
        worktreePath,
        error: error instanceof Error ? error.message : String(error),
      });
    }

    if (fs.existsSync(worktreePath)) {
      // Fallback keeps archiving from wedging when ws is broken; the VM (if
      // any) is left for `ws gc` to collect.
      logger.info('Worktree still on disk after ws drop attempts; using git removal', {
        worktreePath,
      });
      await this.gitService.deleteWorktree(worktreePath, workspacePath);
    } else if (dropError) {
      // ws errored but the directory is gone - treat as success, log it.
      logger.info('ws drop reported an error but the worktree directory is gone', { worktreePath });
    }
  }
}
