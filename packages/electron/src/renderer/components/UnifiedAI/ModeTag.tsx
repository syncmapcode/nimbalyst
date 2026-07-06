import React from 'react';
import { HelpTooltip } from '../../help';

export type AIMode = 'planning' | 'agent';

interface ModeTagProps {
  mode: AIMode;
  onModeChange: (mode: AIMode) => void;
  /**
   * Session runs inside a ws sandbox: permission prompts are bypassed (the
   * sandbox is the safety boundary), which the agent tag surfaces as
   * "VM YOLO".
   */
  vmSandboxed?: boolean;
}

/**
 * ModeTag - Compact toggle between Plan and Agent modes
 *
 * Plan mode: Creates plan documents, restricted to markdown files
 * Agent mode: Full tool access, write operations enabled
 */
export function ModeTag({ mode, onModeChange, vmSandboxed = false }: ModeTagProps) {
  const handleToggle = () => {
    onModeChange(mode === 'planning' ? 'agent' : 'planning');
  };

  return (
    <HelpTooltip testId="plan-mode-toggle">
      <button
        data-testid="plan-mode-toggle"
        className={`mode-tag px-2.5 py-0.5 rounded-xl text-[11px] font-semibold uppercase tracking-wide border-none cursor-pointer transition-all duration-200 outline-none hover:-translate-y-px hover:shadow-md active:translate-y-0 ${
          mode === 'planning'
            ? 'mode-tag-plan bg-blue-100 text-blue-700 hover:bg-blue-200 dark:bg-blue-900/40 dark:text-blue-400 dark:hover:bg-blue-900/60'
            : vmSandboxed
              ? 'mode-tag-vm-yolo bg-red-100 text-red-600 hover:bg-red-200 dark:bg-red-900/40 dark:text-red-400 dark:hover:bg-red-900/60'
              : 'mode-tag-agent bg-orange-100 text-orange-600 hover:bg-orange-200 dark:bg-orange-900/40 dark:text-orange-400 dark:hover:bg-orange-900/60'
        }`}
        onClick={handleToggle}
        title={mode === 'agent' && vmSandboxed
          ? 'Runs inside the worktree sandbox with permission prompts off - the sandbox is the safety boundary'
          : undefined}
        aria-label={mode === 'planning'
          ? 'Plan mode: Creates plan documents (click to enable full agent mode)'
          : vmSandboxed
            ? 'VM YOLO mode: full tool access inside the sandbox, no permission prompts (click to switch to plan mode)'
            : 'Agent mode: Full tool access (click to switch to plan mode)'}
        type="button"
      >
        {mode === 'planning' ? 'Plan' : vmSandboxed ? 'VM YOLO' : 'Agent'}
      </button>
    </HelpTooltip>
  );
}
