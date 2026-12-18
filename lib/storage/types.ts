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
      type: "reasoning";
      step: number;
      text: string;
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
      type: "tool_result";
      step: number;
      toolCallId: string;
      toolName: string;
      durationMs: number;
      success: boolean;
      output: unknown;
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
