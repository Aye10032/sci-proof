import type { ModelMessage } from "ai";

import type { ThinkingLevel } from "@/lib/config/env";

/**
 * Codex-aligned Multi-Agent V1 Protocol Types & Helpers.
 *
 * Strictly mirrors:
 * - `codex-rs/protocol/src/protocol.rs` (`AgentStatus`)
 * - `codex-rs/core/src/agent/status.rs` (`is_final`)
 * - `codex-rs/core/src/agent/history.rs` (`keep_forked_rollout_item`)
 * - `codex-rs/core/src/context/subagent_notification.rs` (`SubagentNotification`)
 * - `codex-rs/core/src/tools/handlers/multi_agents/*`
 */

export type AgentStatus =
  | "pending_init"
  | "running"
  | "interrupted"
  | "shutdown"
  | "not_found"
  | { completed: string | null }
  | { errored: string };

export function isFinalAgentStatus(status: AgentStatus): boolean {
  return (
    status !== "pending_init" &&
    status !== "running" &&
    status !== "interrupted"
  );
}

export function summarizeAgentStatusKind(
  status: AgentStatus
):
  | "pending_init"
  | "running"
  | "interrupted"
  | "completed"
  | "errored"
  | "shutdown"
  | "not_found" {
  if (typeof status === "string") {
    return status;
  }
  if ("completed" in status) {
    return "completed";
  }
  return "errored";
}

export interface SubAgentAttribution {
  agentId: string;
  agentNickname: string;
  depth: number;
}

export interface SubAgentSummarySnapshot {
  agentId: string;
  nickname: string;
  depth: number;
  status: AgentStatus;
  closed: boolean;
  stepsDone: number;
}

export interface SpawnSubAgentParams {
  callerAgentId: string | null;
  callerDepth: number;
  message: string;
  forkContext?: boolean;
  reasoningEffort?: Exclude<ThinkingLevel, "provider-default">;
  parentMessagesSnapshot: readonly ModelMessage[];
}

/** Exact `SpawnAgentResult` from `codex-rs/core/src/tools/handlers/multi_agents/spawn.rs`. */
export interface SpawnSubAgentResult {
  agent_id: string;
  nickname: string | null;
}

export interface SendSubAgentInputParams {
  callerAgentId: string | null;
  target: string;
  message: string;
  interrupt?: boolean;
}

export interface SendSubAgentInputResult {
  submission_id: string;
}

export interface WaitSubAgentsParams {
  callerAgentId: string | null;
  targets: readonly string[];
  timeoutMs?: number;
  abortSignal: AbortSignal;
}

export interface WaitSubAgentsResult {
  status: Record<string, AgentStatus>;
  timed_out: boolean;
}

export interface CloseSubAgentResult {
  previous_status: AgentStatus;
}

export interface ResumeSubAgentResult {
  status: AgentStatus;
}

export interface SubagentNotificationRecord {
  agentReference: string;
  status: AgentStatus;
}

export interface IMultiAgentController {
  readonly maxDepth: number;
  readonly maxThreads: number;
  spawnAgent(params: SpawnSubAgentParams): Promise<SpawnSubAgentResult>;
  sendInput(params: SendSubAgentInputParams): Promise<SendSubAgentInputResult>;
  waitAgents(params: WaitSubAgentsParams): Promise<WaitSubAgentsResult>;
  closeAgent(
    callerAgentId: string | null,
    target: string
  ): Promise<CloseSubAgentResult>;
  resumeAgent(
    callerAgentId: string | null,
    callerDepth: number,
    id: string
  ): Promise<ResumeSubAgentResult>;
  listSnapshots(): SubAgentSummarySnapshot[];
  drainParentNotifications(
    parentAgentId: string | null
  ): SubagentNotificationRecord[];
  disposeAll(): void;
}

/**
 * Exact `<subagent_notification>` body from `codex-rs/core/src/context/subagent_notification.rs`.
 */
export function formatSubagentNotificationXml(
  record: SubagentNotificationRecord
): string {
  const payload = JSON.stringify({
    agent_path: record.agentReference,
    status: record.status,
  });
  return `<subagent_notification>\n${payload}\n</subagent_notification>`;
}

/**
 * Sanitizes parent conversation history for `fork_context: true`,
 * mirroring `keep_forked_rollout_item` in `codex-rs/core/src/agent/history.rs`.
 */
export function sanitizeForkedParentHistory(
  parentMessages: readonly ModelMessage[]
): ModelMessage[] {
  const forked: ModelMessage[] = [];

  for (const msg of parentMessages) {
    if (msg.role === "user") {
      if (typeof msg.content === "string") {
        if (
          msg.content.includes("<turn_budget_notice>") ||
          msg.content.includes("<subagent_notification>")
        ) {
          continue;
        }
        forked.push({ role: "user", content: msg.content });
      } else if (Array.isArray(msg.content)) {
        const textParts = msg.content
          .filter(
            (part): part is { type: "text"; text: string } =>
              part.type === "text" &&
              !part.text.startsWith("<viewed_image ") &&
              !part.text.includes("<subagent_notification>")
          )
          .map((part) => part.text.trim())
          .filter(Boolean);
        if (textParts.length > 0) {
          forked.push({
            role: "user",
            content: textParts.join("\n\n"),
          });
        }
      }
      continue;
    }

    if (msg.role === "assistant") {
      if (typeof msg.content === "string") {
        const trimmed = msg.content.trim();
        if (trimmed) {
          forked.push({ role: "assistant", content: trimmed });
        }
      } else if (Array.isArray(msg.content)) {
        const textParts = msg.content
          .filter(
            (part): part is { type: "text"; text: string } =>
              part.type === "text"
          )
          .map((part) => part.text.trim())
          .filter(Boolean);
        if (textParts.length > 0) {
          forked.push({
            role: "assistant",
            content: textParts.join("\n\n"),
          });
        }
      }
    }
  }

  return forked;
}
