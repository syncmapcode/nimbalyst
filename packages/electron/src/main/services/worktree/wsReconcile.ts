/**
 * wsReconcile - adopt/flag ws-managed worktrees into the worktrees table.
 *
 * In ws mode the CLI (or the user, from a terminal) can create and drop
 * worktrees outside Nimbalyst. Before serving `worktree:list`, reconcile
 * `ws ps` against the database, keyed by path:
 * - unknown path on disk        -> adopt (new row, Nimbalyst metadata empty)
 * - archived row, dir is back   -> unarchive
 * - branch drift                -> update branch
 * - row whose dir vanished      -> mark archived (externally dropped)
 *
 * VM status/ports are returned transiently for the wire response - never
 * persisted (the VM lifecycle belongs to ws, not the database).
 */

import * as fs from 'fs';
import * as path from 'path';
import { ulid } from 'ulid';
import log from 'electron-log/main';
import type { Worktree } from '../WorktreeStore';
import { WsPsEntry, WsPsPort, normalizeVmStatus } from './wsProject';

const logger = log.scope('wsReconcile');

/** The subset of WorktreeStore that reconciliation needs (test seam). */
export interface WorktreeStoreLike {
  getByPath(path: string): Promise<Worktree | null>;
  create(worktree: Worktree): Promise<void>;
  list(workspaceId: string, includeArchived?: boolean): Promise<Worktree[]>;
  update(id: string, updates: Partial<Omit<Worktree, 'id' | 'createdAt'>>): Promise<void>;
  updateArchived(id: string, isArchived: boolean): Promise<void>;
}

export interface WsRuntimeStatus {
  vmStatus?: 'running' | 'stopped' | 'crashed';
  vmPorts?: WsPsPort[];
}

export interface ReconcileWsWorktreesOptions {
  worktreeStore: WorktreeStoreLike;
  /** The workspace the user opened (excluded from adoption). */
  workspacePath: string;
  /** Output of `ws ps --format json`. */
  entries: WsPsEntry[];
  /** Base branch recorded on adopted rows (ws ps doesn't report one). */
  defaultBaseBranch: string;
}

export async function reconcileWsWorktrees(
  options: ReconcileWsWorktreesOptions
): Promise<Map<string, WsRuntimeStatus>> {
  const { worktreeStore, workspacePath, entries, defaultBaseBranch } = options;
  const normalizedWorkspace = path.normalize(workspacePath);
  const statusByPath = new Map<string, WsRuntimeStatus>();
  const seenPaths = new Set<string>();

  for (const entry of entries) {
    const worktreePath = path.normalize(entry.worktree);
    if (worktreePath === normalizedWorkspace) {
      continue;
    }
    seenPaths.add(worktreePath);
    statusByPath.set(worktreePath, {
      vmStatus: normalizeVmStatus(entry.status),
      vmPorts: Array.isArray(entry.ports) ? entry.ports : undefined,
    });

    try {
      const existing = await worktreeStore.getByPath(worktreePath);
      if (!existing) {
        if (!fs.existsSync(worktreePath)) {
          // ws can keep listing a worktree whose directory was removed
          // manually; adopting it would create a row that fails the
          // send-time existence gate forever.
          logger.info('Skipping stale ws ps entry (directory missing)', { worktreePath });
          continue;
        }
        const name = path.basename(worktreePath);
        logger.info('Adopting externally created ws worktree', { worktreePath, name });
        await worktreeStore.create({
          id: ulid(),
          name,
          path: worktreePath,
          branch: entry.branch || name,
          baseBranch: defaultBaseBranch,
          projectPath: workspacePath,
          createdAt: Date.now(),
        });
        continue;
      }
      if (existing.isArchived && fs.existsSync(worktreePath)) {
        logger.info('Unarchiving ws worktree that reappeared on disk', { worktreePath });
        await worktreeStore.updateArchived(existing.id, false);
      }
      if (entry.branch && existing.branch !== entry.branch) {
        await worktreeStore.update(existing.id, { branch: entry.branch });
      }
    } catch (error) {
      // Reconciliation is best-effort; one bad row must not break listing.
      logger.warn('Failed to reconcile ws worktree entry', {
        worktreePath,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  // Externally dropped: rows ws no longer reports whose directory is gone.
  try {
    const dbRows = await worktreeStore.list(workspacePath);
    for (const row of dbRows) {
      const rowPath = path.normalize(row.path);
      if (rowPath === normalizedWorkspace || seenPaths.has(rowPath)) {
        continue;
      }
      if (!fs.existsSync(row.path)) {
        logger.info('Archiving ws worktree that was dropped externally', {
          worktreeId: row.id,
          path: row.path,
        });
        await worktreeStore.updateArchived(row.id, true);
      }
    }
  } catch (error) {
    logger.warn('Failed to reconcile externally dropped ws worktrees', {
      error: error instanceof Error ? error.message : String(error),
    });
  }

  return statusByPath;
}
