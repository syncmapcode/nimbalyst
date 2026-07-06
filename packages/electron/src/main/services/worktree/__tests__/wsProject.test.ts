import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

vi.mock('electron-log/main', () => ({
  default: {
    scope: () => ({
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    }),
  },
}));

vi.mock('../../../utils/store', () => ({
  getWorkspaceState: vi.fn(() => ({})),
  getRecentItems: vi.fn(() => []),
}));

import { getWorkspaceState } from '../../../utils/store';
import { __clearWsLayoutCacheForTests } from '../../../utils/workspaceDetection';
import {
  findWsBinary,
  detectWsProject,
  shouldUseWsSandbox,
  runWs,
  wsPs,
  normalizeVmStatus,
} from '../wsProject';

const FAKE_WS_SCRIPT = `#!/bin/bash
if [ "$1" = "ps" ]; then
  shift
  [ -n "$WS_FAKE_CALLS" ] && echo "ps $*" >> "$WS_FAKE_CALLS"
  for a in "$@"; do
    if [ "$a" = "--git-only" ] && [ -n "$WS_FAKE_REJECT_GIT_ONLY" ]; then
      echo "ws: unknown flag: --git-only" >&2
      exit 1
    fi
  done
  cat "$WS_FAKE_PS_JSON"
  exit 0
fi
echo "unknown command: $1" >&2
exit 1
`;

describe('wsProject', () => {
  let tmp: string;
  let binDir: string;
  let proj: string;
  let mainWt: string;
  let plain: string;
  const originalPath = process.env.PATH;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ws-project-'));
    binDir = path.join(tmp, 'bin');
    fs.mkdirSync(binDir, { recursive: true });
    fs.writeFileSync(path.join(binDir, 'ws'), FAKE_WS_SCRIPT, { mode: 0o755 });

    proj = path.join(tmp, 'proj');
    mainWt = path.join(proj, 'main');
    plain = path.join(tmp, 'plain');
    // Real ws layout: the shared git dir nests at .repo/git.
    fs.mkdirSync(path.join(proj, '.repo', 'git'), { recursive: true });
    fs.writeFileSync(path.join(proj, '.repo', 'git', 'HEAD'), 'ref: refs/heads/main\n');
    fs.mkdirSync(mainWt, { recursive: true });
    fs.mkdirSync(plain, { recursive: true });

    process.env.PATH = `${binDir}${path.delimiter}${originalPath}`;
    __clearWsLayoutCacheForTests();
    vi.mocked(getWorkspaceState).mockReturnValue({} as any);
  });

  afterEach(() => {
    process.env.PATH = originalPath;
    fs.rmSync(tmp, { recursive: true, force: true });
    __clearWsLayoutCacheForTests();
  });

  describe('findWsBinary', () => {
    it('finds the ws binary on PATH', () => {
      expect(findWsBinary()).toBe(path.join(binDir, 'ws'));
    });

    it('returns null when ws is not on PATH', () => {
      process.env.PATH = path.join(tmp, 'empty-bin');
      expect(findWsBinary()).toBeNull();
    });
  });

  describe('detectWsProject', () => {
    it('detects a ws clone layout in auto mode', () => {
      const info = detectWsProject(mainWt);
      expect(info).not.toBeNull();
      expect(info!.projectRoot).toBe(proj);
      expect(info!.wsBinary).toBe(path.join(binDir, 'ws'));
    });

    it('detects the clone root itself as a ws project (container mode)', () => {
      const info = detectWsProject(proj);
      expect(info).not.toBeNull();
      expect(info!.projectRoot).toBe(proj);
    });

    it('returns null for ordinary projects in auto mode', () => {
      expect(detectWsProject(plain)).toBeNull();
    });

    it('returns null when the setting forces git', () => {
      vi.mocked(getWorkspaceState).mockReturnValue({ worktreeBackend: 'git' } as any);
      expect(detectWsProject(mainWt)).toBeNull();
    });

    it('honors a forced ws setting outside the clone layout', () => {
      vi.mocked(getWorkspaceState).mockReturnValue({ worktreeBackend: 'ws' } as any);
      const info = detectWsProject(plain);
      expect(info).not.toBeNull();
      expect(info!.projectRoot).toBe(path.dirname(plain));
    });

    it('falls back to git when ws is forced but the binary is missing', () => {
      process.env.PATH = path.join(tmp, 'empty-bin');
      vi.mocked(getWorkspaceState).mockReturnValue({ worktreeBackend: 'ws' } as any);
      expect(detectWsProject(mainWt)).toBeNull();
    });

    it('returns null in auto mode when the binary is missing', () => {
      process.env.PATH = path.join(tmp, 'empty-bin');
      expect(detectWsProject(mainWt)).toBeNull();
    });
  });

  describe('shouldUseWsSandbox', () => {
    it('sandboxes worktrees but not the clone root or ordinary projects', () => {
      expect(shouldUseWsSandbox(mainWt)).toBe(true);
      expect(shouldUseWsSandbox(proj)).toBe(false);
      expect(shouldUseWsSandbox(plain)).toBe(false);
    });
  });

  describe('runWs / wsPs', () => {
    it('parses ws ps json output', async () => {
      const fixture = [
        {
          worktree: path.join(proj, 'feature1'),
          branch: 'feature1',
          current: false,
          vm: 'ws-abc-feature1',
          status: 'running',
          ports: [{ host: 20005, guest: 8080 }],
        },
        {
          worktree: mainWt,
          branch: 'main',
          current: true,
          vm: null,
          status: null,
          ports: [],
        },
      ];
      const fixturePath = path.join(tmp, 'ps.json');
      fs.writeFileSync(fixturePath, JSON.stringify(fixture));
      process.env.WS_FAKE_PS_JSON = fixturePath;
      try {
        const info = detectWsProject(mainWt)!;
        const entries = await wsPs(info, mainWt);
        expect(entries).toHaveLength(2);
        expect(entries[0].branch).toBe('feature1');
        expect(entries[0].ports).toEqual([{ host: 20005, guest: 8080 }]);
      } finally {
        delete process.env.WS_FAKE_PS_JSON;
      }
    });

    it('passes --git-only when requested', async () => {
      const fixturePath = path.join(tmp, 'ps.json');
      const callsPath = path.join(tmp, 'calls.log');
      fs.writeFileSync(fixturePath, '[]');
      process.env.WS_FAKE_PS_JSON = fixturePath;
      process.env.WS_FAKE_CALLS = callsPath;
      try {
        const info = detectWsProject(mainWt)!;
        await wsPs(info, mainWt, { gitOnly: true });
        expect(fs.readFileSync(callsPath, 'utf8')).toContain('ps --git-only --format json');
      } finally {
        delete process.env.WS_FAKE_PS_JSON;
        delete process.env.WS_FAKE_CALLS;
      }
    });

    it('falls back to a full scan when ws does not know --git-only', async () => {
      const fixturePath = path.join(tmp, 'ps.json');
      const callsPath = path.join(tmp, 'calls.log');
      fs.writeFileSync(
        fixturePath,
        JSON.stringify([{ worktree: path.join(proj, 'feature1'), branch: 'feature1' }])
      );
      process.env.WS_FAKE_PS_JSON = fixturePath;
      process.env.WS_FAKE_CALLS = callsPath;
      process.env.WS_FAKE_REJECT_GIT_ONLY = '1';
      try {
        const info = detectWsProject(mainWt)!;
        const entries = await wsPs(info, mainWt, { gitOnly: true });
        expect(entries).toHaveLength(1);
        const calls = fs.readFileSync(callsPath, 'utf8').trim().split('\n');
        expect(calls[0]).toContain('--git-only');
        expect(calls[1]).toBe('ps --format json');
      } finally {
        delete process.env.WS_FAKE_PS_JSON;
        delete process.env.WS_FAKE_CALLS;
        delete process.env.WS_FAKE_REJECT_GIT_ONLY;
      }
    });

    it('rejects on invalid json', async () => {
      const fixturePath = path.join(tmp, 'bad.json');
      fs.writeFileSync(fixturePath, 'not json');
      process.env.WS_FAKE_PS_JSON = fixturePath;
      try {
        const info = detectWsProject(mainWt)!;
        await expect(wsPs(info, mainWt)).rejects.toThrow(/invalid JSON/);
      } finally {
        delete process.env.WS_FAKE_PS_JSON;
      }
    });

    it('rejects with stderr detail when the command fails', async () => {
      const info = detectWsProject(mainWt)!;
      await expect(runWs(info.wsBinary, ['nope'], mainWt)).rejects.toThrow(/unknown command/);
    });
  });

  describe('normalizeVmStatus', () => {
    it('passes through known statuses and drops the rest', () => {
      expect(normalizeVmStatus('running')).toBe('running');
      expect(normalizeVmStatus('stopped')).toBe('stopped');
      expect(normalizeVmStatus('crashed')).toBe('crashed');
      expect(normalizeVmStatus('-')).toBeUndefined();
      expect(normalizeVmStatus(null)).toBeUndefined();
      expect(normalizeVmStatus(undefined)).toBeUndefined();
    });
  });
});
