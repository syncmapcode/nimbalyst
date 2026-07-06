import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { execFile } from 'node:child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { app } from 'electron';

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

vi.mock('../../../utils/store', () => ({
  getWorkspaceState: vi.fn(() => ({})),
  getRecentItems: vi.fn(() => []),
}));

import { ensureWsClaudeShim, getWsClaudeShimPath, maybeWsClaudeShimPath } from '../wsClaudeShim';
import { __clearWsLayoutCacheForTests } from '../../../utils/workspaceDetection';

// Fake ws CLI exercising the shim's contract:
// - `exec claude --version` reports a version for the skew check
// - `claude` (porcelain) streams a claude-native boot status line, then a
//   stream-json-ish line echoing its argv - all on stdout
const FAKE_WS_SCRIPT = `#!/bin/bash
case "$1" in
  exec)
    if [ "$2" = "claude" ] && [ "$3" = "--version" ]; then
      echo "2.34.5 (Claude Code)"
      exit 0
    fi
    exit 1
    ;;
  claude)
    shift
    echo "{\\"type\\":\\"system\\",\\"subtype\\":\\"status\\",\\"message\\":\\"Starting sandbox ws-test-vm...\\"}"
    echo "{\\"type\\":\\"system\\",\\"argv\\":\\"$*\\"}"
    exit 0
    ;;
  *)
    exit 1
    ;;
esac
`;

function runShim(
  shimPath: string,
  args: string[],
  env: Record<string, string | undefined>
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(shimPath, args, { env: { ...process.env, ...env } as any, timeout: 15_000 }, (error, stdout, stderr) => {
      const code = error ? ((error as any).code ?? 1) : 0;
      resolve({ code: typeof code === 'number' ? code : 1, stdout: String(stdout), stderr: String(stderr) });
    });
  });
}

describe('wsClaudeShim', () => {
  let tmp: string;
  let binDir: string;
  const originalPath = process.env.PATH;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ws-shim-'));
    binDir = path.join(tmp, 'bin');
    fs.mkdirSync(binDir, { recursive: true });
    fs.writeFileSync(path.join(binDir, 'ws'), FAKE_WS_SCRIPT, { mode: 0o755 });
    vi.mocked(app.getPath).mockReturnValue(path.join(tmp, 'userData'));
    __clearWsLayoutCacheForTests();
  });

  afterEach(() => {
    process.env.PATH = originalPath;
    fs.rmSync(tmp, { recursive: true, force: true });
    __clearWsLayoutCacheForTests();
  });

  describe('ensureWsClaudeShim', () => {
    it('writes an executable shim under userData and is idempotent', () => {
      const shimPath = ensureWsClaudeShim();
      expect(shimPath).toBe(getWsClaudeShimPath());
      expect(fs.statSync(shimPath).mode & 0o111).toBeTruthy();
      const content = fs.readFileSync(shimPath, 'utf8');
      expect(ensureWsClaudeShim()).toBe(shimPath);
      expect(fs.readFileSync(shimPath, 'utf8')).toBe(content);
    });

    it('rewrites a stale or tampered shim', () => {
      const shimPath = ensureWsClaudeShim();
      fs.writeFileSync(shimPath, '#!/bin/bash\necho old\n');
      ensureWsClaudeShim();
      expect(fs.readFileSync(shimPath, 'utf8')).toContain('ws claude');
    });
  });

  describe('shim execution (stdout stays byte-clean for stream-json)', () => {
    it('passes argv through and leaves ws claude stdout untouched', async () => {
      const shimPath = ensureWsClaudeShim();
      const { code, stdout, stderr } = await runShim(
        shimPath,
        ['--output-format', 'stream-json'],
        { PATH: `${binDir}${path.delimiter}${originalPath}` }
      );
      expect(code).toBe(0);
      // Both ws claude stdout lines arrive verbatim: the claude-native boot
      // status message and the argv echo.
      const lines = stdout.trim().split('\n');
      expect(JSON.parse(lines[0])).toEqual({
        type: 'system',
        subtype: 'status',
        message: 'Starting sandbox ws-test-vm...',
      });
      expect(JSON.parse(lines[1]).argv).toBe('--output-format stream-json');
      expect(stderr).not.toContain('Starting sandbox');
    });

    it('emits phase markers on stderr (never stdout) for diagnosis', async () => {
      const shimPath = ensureWsClaudeShim();
      const { stdout, stderr } = await runShim(shimPath, ['-p', 'hi'], {
        PATH: `${binDir}${path.delimiter}${originalPath}`,
      });
      expect(stderr).toContain('nimbalyst-ws-shim: phase=preflight');
      expect(stderr).toContain('nimbalyst-ws-shim: phase=exec ws claude');
      expect(stdout).not.toContain('nimbalyst-ws-shim');
    });

    it('surfaces a ws claude failure on stderr with the exec marker present', async () => {
      const failingClaude = `#!/bin/bash
case "$1" in
  claude) echo "claude: fatal: sandbox build failed" >&2; exit 1 ;;
  *) exit 1 ;;
esac
`;
      fs.writeFileSync(path.join(binDir, 'ws'), failingClaude, { mode: 0o755 });
      const shimPath = ensureWsClaudeShim();
      const { code, stderr } = await runShim(shimPath, [], {
        PATH: `${binDir}${path.delimiter}${originalPath}`,
      });
      expect(code).toBe(1);
      expect(stderr).toContain('phase=exec ws claude');
      expect(stderr).toContain('sandbox build failed');
    });

    it('exits 127 when ws is not on PATH', async () => {
      const shimPath = ensureWsClaudeShim();
      const emptyBin = path.join(tmp, 'empty-bin');
      fs.mkdirSync(emptyBin, { recursive: true });
      // bash itself must stay reachable
      const { code, stderr } = await runShim(shimPath, [], {
        PATH: `${emptyBin}${path.delimiter}/usr/bin:/bin`,
      });
      expect(code).toBe(127);
      expect(stderr).toContain("'ws' not found");
    });

    it('warns on version skew when NIMBALYST_EXPECTED_CLAUDE_VERSION mismatches', async () => {
      const shimPath = ensureWsClaudeShim();
      const env = { PATH: `${binDir}${path.delimiter}${originalPath}` };
      const mismatch = await runShim(shimPath, [], {
        ...env,
        NIMBALYST_EXPECTED_CLAUDE_VERSION: '9.9.9',
      });
      expect(mismatch.stderr).toContain('WARNING');
      expect(mismatch.stdout).not.toContain('WARNING');

      const match = await runShim(shimPath, [], {
        ...env,
        NIMBALYST_EXPECTED_CLAUDE_VERSION: '2.34.5',
      });
      expect(match.stderr).not.toContain('WARNING');
    });
  });

  describe('maybeWsClaudeShimPath', () => {
    it('returns the shim for ws-managed workspaces', () => {
      const proj = path.join(tmp, 'proj');
      const mainWt = path.join(proj, 'main');
      fs.mkdirSync(path.join(proj, '.repo'), { recursive: true });
      fs.writeFileSync(path.join(proj, '.repo', 'HEAD'), 'ref: refs/heads/main\n');
      fs.mkdirSync(mainWt, { recursive: true });
      process.env.PATH = `${binDir}${path.delimiter}${originalPath}`;

      const shimPath = maybeWsClaudeShimPath(mainWt);
      expect(shimPath).toBe(getWsClaudeShimPath());
      expect(fs.existsSync(shimPath!)).toBe(true);
    });

    it('returns null for non-ws workspaces', () => {
      const plain = path.join(tmp, 'plain');
      fs.mkdirSync(plain, { recursive: true });
      process.env.PATH = `${binDir}${path.delimiter}${originalPath}`;
      expect(maybeWsClaudeShimPath(plain)).toBeNull();
    });

    it('returns null for the clone root itself (ws cannot resolve a worktree from it)', () => {
      const proj = path.join(tmp, 'proj-root');
      fs.mkdirSync(path.join(proj, '.repo', 'git'), { recursive: true });
      fs.writeFileSync(path.join(proj, '.repo', 'git', 'HEAD'), 'ref: refs/heads/main\n');
      process.env.PATH = `${binDir}${path.delimiter}${originalPath}`;
      expect(maybeWsClaudeShimPath(proj)).toBeNull();
    });
  });
});
