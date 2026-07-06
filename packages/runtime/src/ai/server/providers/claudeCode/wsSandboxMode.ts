/**
 * wsSandboxMode - SDK option shaping for ws-managed workspaces.
 *
 * In ws mode the Claude Code CLI runs INSIDE the worktree's sandbox (the
 * host-side executable is a shim that execs `ws claude`, which boots/builds
 * the sandbox itself - streaming claude-native system status messages on
 * stdout - and hardwires permission bypass; the sandbox is the safety
 * boundary). Two host-side option adjustments follow from that:
 *
 * 1. Permission mode: the sandbox is the safety boundary, so non-plan modes
 *    are forced to `bypassPermissions` - otherwise the in-sandbox CLI
 *    escalates tool calls through `canUseTool` back to Nimbalyst's
 *    permission prompts, which defeats the point of sandboxing (and pushed
 *    users toward globally disabling prompts, which is dangerous for
 *    non-sandboxed providers). `plan` is kept (it scopes SDK behavior, and
 *    planning UX is worth preserving). `canUseTool` stays registered but
 *    never fires under bypass. The UI shows "VM YOLO" on the mode tag so
 *    the override is visible.
 *
 * 2. Internal MCP servers: Nimbalyst's internal servers are SSE endpoints on
 *    127.0.0.1, unreachable from inside the VM - the CLI would hang retrying
 *    them. Drop loopback-URL servers; keep stdio servers (they spawn inside
 *    the VM) and any non-loopback URLs. Bridge-interface access is the
 *    planned Phase 3 replacement.
 */

/** True when an MCP server config points at a loopback HTTP/SSE endpoint. */
export function isLoopbackMcpServer(config: unknown): boolean {
  const url = (config as { url?: unknown } | null)?.url;
  if (typeof url !== 'string') {
    return false;
  }
  try {
    const hostname = new URL(url).hostname;
    return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '::1' || hostname === '[::1]';
  } catch {
    return false;
  }
}

export function filterLoopbackMcpServers(
  servers: Record<string, unknown> | undefined | null
): { servers: Record<string, unknown>; dropped: string[] } {
  const result: Record<string, unknown> = {};
  const dropped: string[] = [];
  for (const [name, config] of Object.entries(servers ?? {})) {
    if (isLoopbackMcpServer(config)) {
      dropped.push(name);
    } else {
      result[name] = config;
    }
  }
  return { servers: result, dropped };
}

/** Marker prefix every diagnostic line of the generated ws launch shim carries. */
export const WS_SHIM_MARKER = 'nimbalyst-ws-shim:';

/**
 * Summarize captured CLI stderr for a user-facing error message.
 *
 * Default: the first 500 chars (matches historical behavior). ws launches
 * invert that: the head of stderr is VM boot/build noise and the failure is
 * at the END - surface the shim's phase markers (which phase died) plus the
 * tail of the log instead.
 */
export function summarizeLaunchStderr(joined: string): string {
  const trimmed = joined.trim();
  if (!trimmed.includes(WS_SHIM_MARKER)) {
    return trimmed.slice(0, 500);
  }
  const lines = trimmed.split('\n');
  const tail = lines.slice(-12);
  const markers = lines.slice(0, -12).filter((line) => line.includes(WS_SHIM_MARKER));
  return [...markers, ...(markers.length > 0 ? ['[...]'] : []), ...tail].join('\n').slice(-1500);
}

/**
 * Mutates SDK options for a ws-sandboxed session. Returns what changed so the
 * caller can log it.
 */
export function applyWsSandboxMode(options: {
  permissionMode?: string;
  mcpServers?: Record<string, unknown>;
}): { permissionModeChanged: boolean; droppedMcpServers: string[] } {
  let permissionModeChanged = false;
  if (options.permissionMode !== 'plan' && options.permissionMode !== 'bypassPermissions') {
    options.permissionMode = 'bypassPermissions';
    permissionModeChanged = true;
  }
  const { servers, dropped } = filterLoopbackMcpServers(options.mcpServers);
  options.mcpServers = servers;
  return { permissionModeChanged, droppedMcpServers: dropped };
}
