import type { AgentStatus } from "@/lib/agent/multi-agent/types";
import type { ModelProfileId, ThinkingLevel } from "@/lib/config/env";

export interface SubAgentEventAttribution {
  agentId?: string;
  agentNickname?: string;
}

export type TaskStatus =
  | "queued"
  | "running"
  | "completed"
  | "failed"
  | "cancelled";

export type TaskStage =
  | "init"
  | "inspect"
  | "data_audit"
  | "figure_audit"
  | "journal_audit"
  | "reporting"
  | "done"
  | "error";

export type FileCategory =
  | "manuscript"
  | "data"
  | "figure"
  | "presentation"
  | "other";

export interface UploadedFileInfo {
  /** Path relative to task input/ directory */
  relativePath: string;
  name: string;
  size: number;
  category: FileCategory;
  fromZip?: string;
}

export interface ReportSummary {
  title: string;
  riskLevel: "low" | "medium" | "high" | "critical";
  executiveSummary: string;
  issueCounts: {
    critical: number;
    high: number;
    medium: number;
    low: number;
  };
  verificationCounts: {
    mismatch: number;
    suspicious: number;
    unverifiable: number;
  };
  checklistCounts: {
    pass: number;
    warning: number;
    fail: number;
    not_applicable: number;
    total: number;
  };
  journalCompliance?: {
    overallStatus: "compliant" | "minor_revisions" | "major_revisions";
    warning: number;
    fail: number;
    manual_check: number;
  };
}

export type PlanStepStatus = "pending" | "in_progress" | "completed";

export interface PlanStepItem {
  step: string;
  status: PlanStepStatus;
}

export interface TaskPlanState {
  explanation?: string;
  steps: PlanStepItem[];
  updatedAt: string;
}

export interface PatchAppliedFileSummary {
  path: string;
  action: "add" | "update" | "delete" | "move";
  moveTo?: string;
  diff: string;
}

export interface TaskMeta {
  id: string;
  title?: string;
  status: TaskStatus;
  stage: TaskStage;
  stageMessage: string;
  createdAt: string;
  updatedAt: string;
  expiresAt: string;
  modelProfile: ModelProfileId;
  modelLabel: string;
  modelName: string;
  thinkingLevel: ThinkingLevel;
  fastMode?: boolean;
  contextWindow: number;
  contextTokens?: number;
  contextEstimated?: boolean;
  totalTokens?: number;
  compactionCount?: number;
  sandboxMode?: string;
  plan?: TaskPlanState;
  hasJournalGuidelines: boolean;
  files: UploadedFileInfo[];
  totalBytes: number;
  stepCount: number;
  reportReady: boolean;
  reportSummary?: ReportSummary;
  error?: string;
  queuePosition?: number;
  queueAhead?: number;
}

export type AgentEventPayload =
  | {
      type: "status";
      status: TaskStatus;
      stage: TaskStage;
      message: string;
    }
  | {
      type: "queue_update";
      position: number;
      ahead: number;
      waitingTotal: number;
      message: string;
    }
  | ({
      type: "step_start";
      step: number;
    } & SubAgentEventAttribution)
  | ({
      type: "reasoning_delta";
      step: number;
      delta: string;
    } & SubAgentEventAttribution)
  | ({
      type: "reasoning";
      step: number;
      text: string;
    } & SubAgentEventAttribution)
  | ({
      type: "assistant_text_delta";
      step: number;
      delta: string;
    } & SubAgentEventAttribution)
  | ({
      type: "assistant_text";
      step: number;
      text: string;
    } & SubAgentEventAttribution)
  | ({
      type: "tool_call";
      step: number;
      toolCallId: string;
      toolName: string;
      input: unknown;
    } & SubAgentEventAttribution)
  | ({
      type: "exec_output_delta";
      step: number;
      toolCallId: string;
      chunk: string;
    } & SubAgentEventAttribution)
  | ({
      type: "tool_result";
      step: number;
      toolCallId: string;
      toolName: string;
      durationMs: number;
      success: boolean;
      output: unknown;
    } & SubAgentEventAttribution)
  | {
      type: "plan_update";
      step: number;
      explanation?: string;
      plan: PlanStepItem[];
    }
  | ({
      type: "patch_applied";
      step: number;
      toolCallId: string;
      files: PatchAppliedFileSummary[];
    } & SubAgentEventAttribution)
  | ({
      type: "image_view";
      step: number;
      toolCallId: string;
      path: string;
      previewPath?: string;
      width?: number;
      height?: number;
      mediaType: string;
    } & SubAgentEventAttribution)
  | ({
      type: "retry";
      step: number;
      attempt: number;
      maxAttempts: number;
      delayMs: number;
      reason: string;
    } & SubAgentEventAttribution)
  | ({
      type: "context_usage";
      step: number;
      inputTokens: number;
      contextWindow: number;
      totalTokens: number;
      estimated: boolean;
    } & SubAgentEventAttribution)
  | ({
      type: "compaction";
      step: number;
      beforeTokens: number;
      afterTokensEstimate: number;
      contextWindow: number;
      compactedMessages: number;
      keptMessages: number;
      summaryPreview: string;
    } & SubAgentEventAttribution)
  | {
      type: "subagent_spawned";
      agentId: string;
      parentAgentId?: string;
      nickname: string;
      depth: number;
      forkContext: boolean;
      promptPreview: string;
    }
  | {
      type: "subagent_status";
      agentId: string;
      nickname: string;
      status: AgentStatus;
      stepsDone: number;
      durationMs: number;
    }
  | {
      type: "report_ready";
      summary: ReportSummary;
    }
  | {
      type: "error";
      message: string;
    };

export type AgentEvent = AgentEventPayload & {
  seq: number;
  ts: string;
};
