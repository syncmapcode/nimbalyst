import { describe, it, expect } from 'vitest';
import {
  isLoopbackMcpServer,
  filterLoopbackMcpServers,
  applyWsSandboxMode,
  summarizeLaunchStderr,
} from '../wsSandboxMode';

describe('isLoopbackMcpServer', () => {
  it('flags loopback SSE/HTTP urls', () => {
    expect(isLoopbackMcpServer({ type: 'sse', url: 'http://127.0.0.1:3999/sse' })).toBe(true);
    expect(isLoopbackMcpServer({ type: 'sse', url: 'http://localhost:1234/sse' })).toBe(true);
    expect(isLoopbackMcpServer({ url: 'http://[::1]:8080/x' })).toBe(true);
  });

  it('keeps non-loopback urls and stdio servers', () => {
    expect(isLoopbackMcpServer({ type: 'sse', url: 'http://172.16.3.245:3999/sse' })).toBe(false);
    expect(isLoopbackMcpServer({ command: 'npx', args: ['-y', 'some-mcp'] })).toBe(false);
    expect(isLoopbackMcpServer({ url: 'not a url' })).toBe(false);
    expect(isLoopbackMcpServer(null)).toBe(false);
  });
});

describe('filterLoopbackMcpServers', () => {
  it('splits loopback servers from the rest', () => {
    const { servers, dropped } = filterLoopbackMcpServers({
      'nimbalyst-trackers': { type: 'sse', url: 'http://127.0.0.1:3999/sse' },
      'stdio-tool': { command: 'uvx', args: ['tool'] },
      'remote': { type: 'sse', url: 'https://mcp.example.com/sse' },
    });
    expect(dropped).toEqual(['nimbalyst-trackers']);
    expect(Object.keys(servers).sort()).toEqual(['remote', 'stdio-tool']);
  });

  it('handles empty/missing input', () => {
    expect(filterLoopbackMcpServers(undefined).dropped).toEqual([]);
    expect(filterLoopbackMcpServers(null).servers).toEqual({});
  });
});

describe('applyWsSandboxMode', () => {
  it('forces bypassPermissions (sandbox is the boundary) and filters MCP', () => {
    const options: any = {
      permissionMode: 'auto',
      mcpServers: {
        internal: { type: 'sse', url: 'http://127.0.0.1:4000/sse' },
        stdio: { command: 'npx' },
      },
    };
    const result = applyWsSandboxMode(options);
    expect(options.permissionMode).toBe('bypassPermissions');
    expect(result.permissionModeChanged).toBe(true);
    expect(result.droppedMcpServers).toEqual(['internal']);
    expect(Object.keys(options.mcpServers)).toEqual(['stdio']);
  });

  it('preserves plan mode (SDK-scoped planning still applies)', () => {
    const options: any = { permissionMode: 'plan', mcpServers: {} };
    const result = applyWsSandboxMode(options);
    expect(options.permissionMode).toBe('plan');
    expect(result.permissionModeChanged).toBe(false);
  });

  it('forces default to bypassPermissions too (no host prompts in the sandbox)', () => {
    const options: any = { permissionMode: 'default', mcpServers: {} };
    const result = applyWsSandboxMode(options);
    expect(options.permissionMode).toBe('bypassPermissions');
    expect(result.permissionModeChanged).toBe(true);
  });

  it('is idempotent on bypassPermissions', () => {
    const options: any = { permissionMode: 'bypassPermissions', mcpServers: {} };
    expect(applyWsSandboxMode(options).permissionModeChanged).toBe(false);
  });
});

describe('summarizeLaunchStderr', () => {
  it('keeps the historical head slice for non-ws stderr', () => {
    const long = 'x'.repeat(1000);
    expect(summarizeLaunchStderr(long)).toBe('x'.repeat(500));
  });

  it('surfaces shim phase markers plus the tail for ws launches', () => {
    const lines = [
      'nimbalyst-ws-shim: phase=preflight cwd=/wt',
      'nimbalyst-ws-shim: phase=ws-up starting (first boot may build the sandbox image)',
      ...Array.from({ length: 40 }, (_, i) => `==> build step ${i}`),
      'nimbalyst-ws-shim: phase=ws-up ok',
      'nimbalyst-ws-shim: phase=exec ws claude (3 args) - output below comes from inside the sandbox',
      'claude: fatal: something exploded in the VM',
    ];
    const summary = summarizeLaunchStderr(lines.join('\n'));
    // Which phase died is visible even though the build noise is elided.
    expect(summary).toContain('phase=preflight');
    expect(summary).toContain('phase=ws-up starting');
    expect(summary).toContain('[...]');
    // The actual failure at the tail survives.
    expect(summary).toContain('something exploded in the VM');
    // The bulk of the build noise does not.
    expect(summary).not.toContain('build step 5');
  });

  it('handles short ws stderr without duplication', () => {
    const short = 'nimbalyst-ws-shim: FAIL phase=ws-up exit=1 - the sandbox did not boot (see output above)';
    const summary = summarizeLaunchStderr(short);
    expect(summary).toBe(short);
    expect(summary).not.toContain('[...]');
  });
});
