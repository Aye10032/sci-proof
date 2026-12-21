import type { ModelProfileId, ThinkingLevel } from "@/lib/config/env";

export type TaskStatus = "queued" | "running" | "completed" | "failed";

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
    match: number;
    mismatch: number;
    suspicious: number;
    unverifiable: number;
  };
  journalCompliance?: {
    overallStatus: "compliant" | "minor_revisions" | "major_revisions";
    pass: number;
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
}

export type AgentEventPayload =
  | {
      type: "status";
      status: TaskStatus;
      stage: TaskStage;
      message: string;
    }
  | {
      type: "step_start";
      step: number;
    }
  | {
      type: "reasoning_delta";
      step: number;
      delta: string;
    }
  | {
      type: "reasoning";
      step: number;
      text: string;
    }
  | {
      type: "assistant_text_delta";
      step: number;
      delta: string;
    }
  | {
      type: "assistant_text";
      step: number;
      text: string;
    }
  | {
      type: "tool_call";
      step: number;
      toolCallId: string;
      toolName: string;
      input: unknown;
    }
  | {
      type: "exec_output_delta";
      step: number;
      toolCallId: string;
      chunk: string;
    }
  | {
      type: "tool_result";
      step: number;
      toolCallId: string;
      toolName: string;
      durationMs: number;
      success: boolean;
      output: unknown;
    }
  | {
      type: "plan_update";
      step: number;
      explanation?: string;
      plan: PlanStepItem[];
    }
  | {
      type: "patch_applied";
      step: number;
      toolCallId: string;
      files: PatchAppliedFileSummary[];
    }
  | {
      type: "image_view";
      step: number;
      toolCallId: string;
      path: string;
      previewPath?: string;
      width?: number;
      height?: number;
      mediaType: string;
    }
  | {
      type: "retry";
      step: number;
      attempt: number;
      maxAttempts: number;
      delayMs: number;
      reason: string;
    }
  | {
      type: "context_usage";
      step: number;
      inputTokens: number;
      contextWindow: number;
      totalTokens: number;
      estimated: boolean;
    }
  | {
      type: "compaction";
      step: number;
      beforeTokens: number;
      afterTokensEstimate: number;
      contextWindow: number;
      compactedMessages: number;
      keptMessages: number;
      summaryPreview: string;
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
