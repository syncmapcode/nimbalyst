import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ulid } from 'ulid';

// GitWorktreeService's import graph reaches utils/logger.ts, which calls
// log.initialize() and configures transports at import time - mock the full
// surface, not just scope().
vi.mock('electron-log/main', () => ({
  default: {
    initialize: vi.fn(),
    scope: () => ({
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
      verbose: vi.fn(),
    }),
    transports: {
      file: { level: false, format: '', maxSize: 0, resolvePathFn: undefined },
      console: { level: false, format: '' },
    },
  },
}));

import { WsWorktreeBackend } from '../WsWorktreeBackend';
import { reconcileWsWorktrees, WorktreeStoreLike } from '../wsReconcile';
import type { WsPsEntry } from '../wsProject';
import type { Worktree } from '../../WorktreeStore';

// Fake ws CLI: `new <base> <name>` creates a sibling dir of cwd's parent
// (or a child, when cwd is the clone root holding .repo), `drop -w <path>
// [--force]` removes it. Mirrors the real ws CLI contract.
const FAKE_WS_SCRIPT = `#!/bin/bash
case "$1" in
  new)
    if [ -d "$PWD/.repo" ]; then
      target="$PWD/$3"
    else
      target="$(dirname "$PWD")/$3"
    fi
    mkdir -p "$target"
    echo "$2" > "$target/.base"
    ;;
  drop)
    shift
    target=""
    while [ $# -gt 0 ]; do
      case "$1" in
        -w|--worktree) target="$2"; shift 2 ;;
        --force) shift ;;
        *) echo "unknown drop arg: $1" >&2; exit 1 ;;
      esac
    done
    [ -n "$target" ] || { echo "missing -w" >&2; exit 1; }
    rm -rf "$target"
    ;;
  *)
    echo "unknown command: $1" >&2
    exit 1
    ;;
esac
`;

const FAILING_DROP_SCRIPT = `#!/bin/bash
if [ "$1" = "drop" ]; then
  echo "vm teardown failed" >&2
  exit 1
fi
exit 1
`;

function makeFixture() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ws-backend-'));
  const proj = path.join(tmp, 'proj');
  const mainWt = path.join(proj, 'main');
  // Real ws layout: the shared git dir nests at .repo/git.
  fs.mkdirSync(path.join(proj, '.repo', 'git'), { recursive: true });
  fs.writeFileSync(path.join(proj, '.repo', 'git', 'HEAD'), 'ref: refs/heads/main\n');
  fs.mkdirSync(mainWt, { recursive: true });
  const wsBinary = path.join(tmp, 'ws');
  fs.writeFileSync(wsBinary, FAKE_WS_SCRIPT, { mode: 0o755 });
  return { tmp, proj, mainWt, wsBinary };
}

describe('WsWorktreeBackend', () => {
  let fixture: ReturnType<typeof makeFixture>;

  beforeEach(() => {
    fixture = makeFixture();
  });

  afterEach(() => {
    fs.rmSync(fixture.tmp, { recursive: true, force: true });
  });

  it('creates a worktree via ws new in the flat layout', async () => {
    const backend = new WsWorktreeBackend({ wsBinary: fixture.wsBinary, projectRoot: fixture.proj });
    const worktree = await backend.createWorktree(fixture.mainWt, {
      name: 'swift-falcon',
      baseBranch: 'main',
    });

    expect(worktree.path).toBe(path.join(fixture.proj, 'swift-falcon'));
    expect(fs.existsSync(worktree.path)).toBe(true);
    // Branch follows the ws convention (worktree name, no worktree/ prefix);
    // the fixture isn't a real git repo so the convention fallback applies.
    expect(worktree.branch).toBe('swift-falcon');
    expect(worktree.baseBranch).toBe('main');
    expect(worktree.projectPath).toBe(fixture.mainWt);
    expect(fs.readFileSync(path.join(worktree.path, '.base'), 'utf8').trim()).toBe('main');
  });

  it('creates a worktree when the workspace is the clone root (container mode)', async () => {
    const backend = new WsWorktreeBackend({ wsBinary: fixture.wsBinary, projectRoot: fixture.proj });
    // No baseBranch: the container is not a git repo, so the default must
    // come from the shared repo's HEAD at .repo/git/HEAD.
    const worktree = await backend.createWorktree(fixture.proj, { name: 'swift-falcon' });

    expect(worktree.path).toBe(path.join(fixture.proj, 'swift-falcon'));
    expect(fs.existsSync(worktree.path)).toBe(true);
    expect(worktree.baseBranch).toBe('main');
    expect(worktree.projectPath).toBe(fixture.proj);
  });

  it('throws an already-exists error for name collisions (create handler retries on it)', async () => {
    const backend = new WsWorktreeBackend({ wsBinary: fixture.wsBinary, projectRoot: fixture.proj });
    fs.mkdirSync(path.join(fixture.proj, 'taken'), { recursive: true });
    await expect(
      backend.createWorktree(fixture.mainWt, { name: 'taken', baseBranch: 'main' })
    ).rejects.toThrow(/already exists/);
  });

  it('requires an explicit name', async () => {
    const backend = new WsWorktreeBackend({ wsBinary: fixture.wsBinary, projectRoot: fixture.proj });
    await expect(backend.createWorktree(fixture.mainWt, { baseBranch: 'main' })).rejects.toThrow(
      /requires an explicit name/
    );
  });

  it('lists sibling directories for name de-dup (excluding dot dirs)', () => {
    const backend = new WsWorktreeBackend({ wsBinary: fixture.wsBinary, projectRoot: fixture.proj });
    fs.mkdirSync(path.join(fixture.proj, 'feature1'), { recursive: true });
    const names = backend.getExistingWorktreeDirectories(fixture.mainWt);
    expect(names.has('main')).toBe(true);
    expect(names.has('feature1')).toBe(true);
    expect(names.has('.repo')).toBe(false);
  });

  it('deletes a worktree via ws drop', async () => {
    const backend = new WsWorktreeBackend({ wsBinary: fixture.wsBinary, projectRoot: fixture.proj });
    const target = path.join(fixture.proj, 'doomed');
    fs.mkdirSync(target, { recursive: true });
    await backend.deleteWorktree(target, fixture.mainWt);
    expect(fs.existsSync(target)).toBe(false);
  });

  it('falls back to git-level removal when ws drop fails', async () => {
    fs.writeFileSync(fixture.wsBinary, FAILING_DROP_SCRIPT, { mode: 0o755 });
    const backend = new WsWorktreeBackend({ wsBinary: fixture.wsBinary, projectRoot: fixture.proj });
    const target = path.join(fixture.proj, 'stubborn');
    fs.mkdirSync(target, { recursive: true });
    // GitWorktreeService's own fallback chain ends in fs.rmSync, so this
    // succeeds even though the fixture is not a real git repo.
    await backend.deleteWorktree(target, fixture.mainWt);
    expect(fs.existsSync(target)).toBe(false);
  }, 30_000);
});

describe('reconcileWsWorktrees', () => {
  let fixture: ReturnType<typeof makeFixture>;

  beforeEach(() => {
    fixture = makeFixture();
  });

  afterEach(() => {
    fs.rmSync(fixture.tmp, { recursive: true, force: true });
  });

  function makeFakeStore(initial: Worktree[] = []) {
    const rows = new Map<string, Worktree>(initial.map((w) => [w.path, { ...w }]));
    const store: WorktreeStoreLike & { rows: Map<string, Worktree> } = {
      rows,
      async getByPath(p: string) {
        return rows.get(p) ?? null;
      },
      async create(worktree: Worktree) {
        rows.set(worktree.path, { ...worktree });
      },
      async list(workspaceId: string) {
        return [...rows.values()].filter((r) => r.projectPath === workspaceId && !r.isArchived);
      },
      async update(id: string, updates: Partial<Omit<Worktree, 'id' | 'createdAt'>>) {
        const row = [...rows.values()].find((r) => r.id === id);
        if (row) Object.assign(row, updates);
      },
      async updateArchived(id: string, isArchived: boolean) {
        const row = [...rows.values()].find((r) => r.id === id);
        if (row) row.isArchived = isArchived;
      },
    };
    return store;
  }

  function makeRow(overrides: Partial<Worktree>): Worktree {
    return {
      id: ulid(),
      name: 'row',
      path: '/nowhere',
      branch: 'row',
      baseBranch: 'main',
      projectPath: fixture.mainWt,
      createdAt: Date.now(),
      ...overrides,
    };
  }

  it('adopts externally created worktrees and skips the workspace itself', async () => {
    const feature1 = path.join(fixture.proj, 'feature1');
    fs.mkdirSync(feature1, { recursive: true });
    const store = makeFakeStore();
    const entries: WsPsEntry[] = [
      { worktree: fixture.mainWt, branch: 'main', current: true, vm: null, status: null },
      {
        worktree: feature1,
        branch: 'feature1',
        current: false,
        vm: 'ws-abc',
        status: 'running',
        ports: [{ host: 20005, guest: 8080 }],
      },
    ];

    const status = await reconcileWsWorktrees({
      worktreeStore: store,
      workspacePath: fixture.mainWt,
      entries,
      defaultBaseBranch: 'main',
    });

    expect(store.rows.has(fixture.mainWt)).toBe(false);
    const adopted = store.rows.get(feature1);
    expect(adopted).toBeDefined();
    expect(adopted!.name).toBe('feature1');
    expect(adopted!.branch).toBe('feature1');
    expect(adopted!.baseBranch).toBe('main');
    expect(adopted!.projectPath).toBe(fixture.mainWt);

    expect(status.get(feature1)).toEqual({
      vmStatus: 'running',
      vmPorts: [{ host: 20005, guest: 8080 }],
    });
    expect(status.has(fixture.mainWt)).toBe(false);
  });

  it('skips adopting stale ws ps entries whose directory is missing', async () => {
    const ghost = path.join(fixture.proj, 'ghost');
    const store = makeFakeStore();

    await reconcileWsWorktrees({
      worktreeStore: store,
      workspacePath: fixture.mainWt,
      entries: [{ worktree: ghost, branch: 'ghost', status: 'stopped' }],
      defaultBaseBranch: 'main',
    });

    expect(store.rows.has(ghost)).toBe(false);
  });

  it('updates branch drift on known rows', async () => {
    const feature1 = path.join(fixture.proj, 'feature1');
    fs.mkdirSync(feature1, { recursive: true });
    const row = makeRow({ path: feature1, branch: 'stale-branch', name: 'feature1' });
    const store = makeFakeStore([row]);

    await reconcileWsWorktrees({
      worktreeStore: store,
      workspacePath: fixture.mainWt,
      entries: [{ worktree: feature1, branch: 'feature1' }],
      defaultBaseBranch: 'main',
    });

    expect(store.rows.get(feature1)!.branch).toBe('feature1');
  });

  it('unarchives rows whose directory reappeared', async () => {
    const feature1 = path.join(fixture.proj, 'feature1');
    fs.mkdirSync(feature1, { recursive: true });
    const row = makeRow({ path: feature1, name: 'feature1', isArchived: true });
    const store = makeFakeStore([row]);

    await reconcileWsWorktrees({
      worktreeStore: store,
      workspacePath: fixture.mainWt,
      entries: [{ worktree: feature1, branch: 'feature1' }],
      defaultBaseBranch: 'main',
    });

    expect(store.rows.get(feature1)!.isArchived).toBe(false);
  });

  it('archives rows dropped externally (gone from ws ps and disk)', async () => {
    const vanished = path.join(fixture.proj, 'vanished');
    const surviving = path.join(fixture.proj, 'surviving');
    fs.mkdirSync(surviving, { recursive: true });
    const vanishedRow = makeRow({ path: vanished, name: 'vanished' });
    const survivingRow = makeRow({ path: surviving, name: 'surviving' });
    const store = makeFakeStore([vanishedRow, survivingRow]);

    await reconcileWsWorktrees({
      worktreeStore: store,
      workspacePath: fixture.mainWt,
      entries: [{ worktree: surviving, branch: 'surviving' }],
      defaultBaseBranch: 'main',
    });

    expect(store.rows.get(vanished)!.isArchived).toBe(true);
    expect(store.rows.get(surviving)!.isArchived).toBeUndefined();
  });

  it('does not archive rows that are off ws ps but still on disk', async () => {
    const offPs = path.join(fixture.proj, 'off-ps');
    fs.mkdirSync(offPs, { recursive: true });
    const row = makeRow({ path: offPs, name: 'off-ps' });
    const store = makeFakeStore([row]);

    await reconcileWsWorktrees({
      worktreeStore: store,
      workspacePath: fixture.mainWt,
      entries: [],
      defaultBaseBranch: 'main',
    });

    expect(store.rows.get(offPs)!.isArchived).toBeUndefined();
  });

  it('normalizes unknown vm statuses to undefined', async () => {
    const feature1 = path.join(fixture.proj, 'feature1');
    fs.mkdirSync(feature1, { recursive: true });
    const store = makeFakeStore();

    const status = await reconcileWsWorktrees({
      worktreeStore: store,
      workspacePath: fixture.mainWt,
      entries: [{ worktree: feature1, branch: 'feature1', status: '-' }],
      defaultBaseBranch: 'main',
    });

    expect(status.get(feature1)!.vmStatus).toBeUndefined();
  });
});
