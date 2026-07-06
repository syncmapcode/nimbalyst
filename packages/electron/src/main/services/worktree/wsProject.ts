/**
 * wsProject - detection of ws-managed projects and a thin wrapper around the
 * ws CLI (github.com/syncmapcode/ws: git worktrees paired with microVM
 * sandboxes).
 *
 * A project is ws-managed when the ws binary is installed AND the workspace
 * sits in a ws clone layout (`.repo` git dir next to the worktree siblings),
 * unless the per-project `worktreeBackend` setting forces 'git' or 'ws'.
 */

import { execFile } from 'node:child_process';
import * as fs from 'fs';
import * as path from 'path';
import log from 'electron-log/main';
import { getWorkspaceState } from '../../utils/store';
import { getWsCloneParentDir, isWsCloneRoot } from '../../utils/workspaceDetection';

const logger = log.scope('wsProject');

export interface WsProjectInfo {
  /** Absolute path to the ws binary. */
  wsBinary: string;
  /** Directory containing `.repo` and the sibling worktrees. */
  projectRoot: string;
}

export interface WsPsPort {
  host: number;
  guest: number;
}

/** One entry of `ws ps --format json`. */
export interface WsPsEntry {
  worktree: string;
  branch: string;
  current?: boolean;
  vm?: string | null;
  /** 'running' | 'stopped' | 'crashed'; null/'-' when no VM exists yet. */
  status?: string | null;
  ports?: WsPsPort[];
}

// Keyed by the PATH value so tests (and PATH changes) invalidate naturally.
let wsBinaryCache: { pathEnv: string; value: string | null; at: number } | null = null;
const WS_BINARY_CACHE_TTL_MS = 30_000;

/**
 * Locate the ws binary on PATH. Electron GUI launches can have a truncated
 * PATH compared to the user's shell; in that case detection fails closed and
 * the project stays on the git backend.
 */
export function findWsBinary(): string | null {
  const pathEnv = process.env.PATH || '';
  if (
    wsBinaryCache &&
    wsBinaryCache.pathEnv === pathEnv &&
    Date.now() - wsBinaryCache.at < WS_BINARY_CACHE_TTL_MS
  ) {
    return wsBinaryCache.value;
  }
  let value: string | null = null;
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, 'ws');
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      if (fs.statSync(candidate).isFile()) {
        value = candidate;
        break;
      }
    } catch {
      // not here - keep looking
    }
  }
  wsBinaryCache = { pathEnv, value, at: Date.now() };
  return value;
}

/**
 * Detect whether a workspace is ws-managed. Returns the project info needed
 * to run ws commands, or null (use the git backend).
 */
export function detectWsProject(workspacePath: string): WsProjectInfo | null {
  if (!workspacePath) {
    return null;
  }

  let setting: string | undefined;
  try {
    setting = getWorkspaceState(workspacePath).worktreeBackend;
  } catch {
    setting = undefined;
  }
  if (setting === 'git') {
    return null;
  }

  const wsBinary = findWsBinary();
  // Either the user opened a worktree (`.repo` next to it) or the clone root
  // itself (`.repo` inside it); both count as the ws layout.
  const layoutRoot =
    getWsCloneParentDir(workspacePath) ?? (isWsCloneRoot(workspacePath) ? workspacePath : null);

  if (setting === 'ws') {
    if (!wsBinary) {
      logger.warn('worktreeBackend forced to ws but no ws binary on PATH; falling back to git', {
        workspacePath,
      });
      return null;
    }
    // Forced on: trust the setting even without the `.repo` layout (e.g. a
    // traditional clone with ws.yaml); worktrees go next to the workspace.
    return { wsBinary, projectRoot: layoutRoot ?? path.dirname(workspacePath) };
  }

  // auto: require both the binary and the ws clone layout. ws.yaml alone is
  // deliberately not enough - a checked-in ws.yaml must not flip worktree
  // behavior for collaborators who don't use ws.
  if (!wsBinary || !layoutRoot) {
    return null;
  }
  return { wsBinary, projectRoot: layoutRoot };
}

/**
 * Whether Claude sessions at this path should run inside the ws VM. The
 * project must be ws-managed AND the path itself must be one ws can resolve
 * to a worktree from cwd. The clone root (container holding `.repo`) is not
 * a worktree - sessions opened directly on it run on the host.
 */
export function shouldUseWsSandbox(workspacePath: string): boolean {
  if (!detectWsProject(workspacePath)) {
    return false;
  }
  return !isWsCloneRoot(workspacePath);
}

/**
 * Log whether a workspace is in ws mode and, when it is not, which
 * precondition failed. Called once per workspace window open so main.log
 * always answers "is this project ws-managed?".
 */
export function logWsModeForWorkspace(workspacePath: string): void {
  try {
    const info = detectWsProject(workspacePath);
    if (info) {
      logger.info('ws mode ON for workspace', {
        workspacePath,
        wsBinary: info.wsBinary,
        projectRoot: info.projectRoot,
      });
      return;
    }
    let setting: string | undefined;
    try {
      setting = getWorkspaceState(workspacePath).worktreeBackend;
    } catch {
      setting = undefined;
    }
    logger.info('ws mode off for workspace', {
      workspacePath,
      wsBinaryFound: !!findWsBinary(),
      wsLayoutDetected:
        getWsCloneParentDir(workspacePath) !== null || isWsCloneRoot(workspacePath),
      worktreeBackendSetting: setting ?? 'auto',
    });
  } catch (error) {
    logger.warn('ws mode detection failed', {
      workspacePath,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

export interface RunWsResult {
  stdout: string;
  stderr: string;
}

/**
 * Run a ws command. Never shell-interpolated; rejects with stderr included so
 * failures surface meaningfully in IPC error results.
 */
export function runWs(
  wsBinary: string,
  args: string[],
  cwd: string,
  timeoutMs = 60_000
): Promise<RunWsResult> {
  return new Promise((resolve, reject) => {
    execFile(
      wsBinary,
      args,
      { cwd, timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error) {
          const detail = stderr ? `\n${String(stderr).slice(0, 2000)}` : '';
          reject(new Error(`ws ${args.join(' ')} failed: ${error.message}${detail}`));
        } else {
          resolve({ stdout: String(stdout), stderr: String(stderr) });
        }
      }
    );
  });
}

/**
 * List ws worktrees (`ws ps --format json`).
 *
 * `gitOnly` adds `--git-only`, which skips the (slow) VM status scan - used
 * by lightweight refreshes (window focus) that only need worktree existence
 * for adoption/archival. Falls back to a full `ws ps` while the installed ws
 * predates the flag.
 */
export async function wsPs(
  info: WsProjectInfo,
  cwd: string,
  opts?: { gitOnly?: boolean }
): Promise<WsPsEntry[]> {
  let stdout: string;
  if (opts?.gitOnly) {
    try {
      ({ stdout } = await runWs(info.wsBinary, ['ps', '--git-only', '--format', 'json'], cwd, 20_000));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!/unknown flag|unknown option|unknown shorthand/i.test(message)) {
        throw error;
      }
      logger.info('ws ps does not support --git-only yet; falling back to full scan');
      ({ stdout } = await runWs(info.wsBinary, ['ps', '--format', 'json'], cwd, 20_000));
    }
  } else {
    ({ stdout } = await runWs(info.wsBinary, ['ps', '--format', 'json'], cwd, 20_000));
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch (error) {
    throw new Error(
      `ws ps returned invalid JSON: ${error instanceof Error ? error.message : String(error)}`
    );
  }
  const entries = Array.isArray(parsed) ? parsed : (parsed as any)?.worktrees;
  if (!Array.isArray(entries)) {
    throw new Error('ws ps returned an unexpected JSON shape');
  }
  return entries.filter(
    (entry): entry is WsPsEntry => !!entry && typeof entry.worktree === 'string'
  );
}

/** Narrow a raw `ws ps` status string to the wire values (undefined = no VM). */
export function normalizeVmStatus(
  status: string | null | undefined
): 'running' | 'stopped' | 'crashed' | undefined {
  if (status === 'running' || status === 'stopped' || status === 'crashed') {
    return status;
  }
  return undefined;
}
