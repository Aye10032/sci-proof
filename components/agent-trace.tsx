"use client";

import * as React from "react";
import {
  AlertCircleIcon,
  BanIcon,
  BotIcon,
  BrainIcon,
  CheckCircle2Icon,
  ChevronsDownUpIcon,
  ChevronsUpDownIcon,
  CircleDashedIcon,
  ClockIcon,
  Code2Icon,
  FileCheck2Icon,
  FileDiffIcon,
  FileSearchIcon,
  FileSpreadsheetIcon,
  FileTextIcon,
  FolderIcon,
  FolderSearchIcon,
  GitForkIcon,
  ImageIcon,
  ListTodoIcon,
  Loader2Icon,
  Minimize2Icon,
  RefreshCwIcon,
  ScanSearchIcon,
  ScrollTextIcon,
  TerminalIcon,
  UsersIcon,
} from "lucide-react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  CodeBlock,
  CodeBlockActions,
  CodeBlockContent,
  CodeBlockCopyButton,
  CodeBlockHeader,
  CodeBlockLine,
  CodeBlockTitle,
} from "@/components/ui/code-block";
import {
  Marker,
  MarkerContent,
  MarkerIcon,
} from "@/components/ui/marker";
import {
  MessageScroller,
  MessageScrollerButton,
  MessageScrollerContent,
  MessageScrollerItem,
  MessageScrollerProvider,
  MessageScrollerViewport,
} from "@/components/ui/message-scroller";
import {
  Trace,
  TraceCollapsible,
  TraceCollapsibleContent,
  TraceCollapsibleTrigger,
  TraceDescription,
  TraceIcon,
  TraceLine,
  TraceTitle,
} from "@/components/ui/trace";
import { useHighlightedCode } from "@/hooks/use-highlighted-code";
import type { AgentStatus } from "@/lib/agent/multi-agent/types";
import type {
  AgentEvent,
  PatchAppliedFileSummary,
  PlanStepItem,
  TaskMeta,
  TaskStage,
} from "@/lib/storage/types";

type PhaseStage = Exclude<TaskStage, "init" | "done" | "error">;

interface ToolTraceItem {
  kind: "tool";
  id: string;
  step: number;
  toolName: string;
  input: unknown;
  liveOutput: string;
  patchedFiles?: PatchAppliedFileSummary[];
  imageView?: {
    path: string;
    previewPath?: string;
    width?: number;
    height?: number;
    mediaType: string;
  };
  result?: {
    durationMs: number;
    success: boolean;
    output: unknown;
  };
}

interface ReasoningTraceItem {
  kind: "reasoning";
  id: string;
  step: number;
  text: string;
  streaming: boolean;
}

interface AssistantTraceItem {
  kind: "assistant";
  id: string;
  step: number;
  text: string;
  streaming: boolean;
}

interface CompactionTraceItem {
  kind: "compaction";
  id: string;
  step: number;
  beforeTokens: number;
  afterTokensEstimate: number;
  contextWindow: number;
  compactedMessages: number;
  keptMessages: number;
  summaryPreview: string;
}

interface RetryTraceItem {
  kind: "retry";
  id: string;
  step: number;
  attempt: number;
  maxAttempts: number;
  delayMs: number;
  reason: string;
}

type LeafTraceEntry =
  | ReasoningTraceItem
  | ToolTraceItem
  | AssistantTraceItem
  | CompactionTraceItem
  | RetryTraceItem;

interface SubagentTraceItem {
  kind: "subagent";
  id: string;
  nickname: string;
  depth: number;
  forkContext: boolean;
  promptPreview: string;
  status: AgentStatus;
  stepsDone: number;
  durationMs: number;
  entries: LeafTraceEntry[];
  toolCount: number;
  hasError: boolean;
}

type TraceEntry = LeafTraceEntry | SubagentTraceItem;

interface PhaseGroup {
  key: string;
  stage: PhaseStage;
  label: string;
  latestMessage: string;
  entries: TraceEntry[];
  toolCount: number;
  execCount: number;
  subagentCount: number;
  reasoningCount: number;
  totalDurationMs: number;
  hasError: boolean;
  hasRunning: boolean;
}

const PHASE_LABELS: Record<PhaseStage, string> = {
  inspect: "解析工作区材料",
  data_audit: "数据一致性与统计核查",
  figure_audit: "插图与实验图像核查",
  journal_audit: "期刊投稿规范审查",
  reporting: "校验与发布 HTML 审查报告",
};

function getPhaseIcon(stage: PhaseStage) {
  switch (stage) {
    case "inspect":
      return <FolderSearchIcon />;
    case "data_audit":
      return <FileSpreadsheetIcon />;
    case "figure_audit":
      return <ScanSearchIcon />;
    case "journal_audit":
      return <ScrollTextIcon />;
    case "reporting":
      return <FileCheck2Icon />;
  }
}

function getToolIcon(toolName: string) {
  switch (toolName) {
    case "exec_command":
    case "write_stdin":
      return <TerminalIcon />;
    case "apply_patch":
      return <FileDiffIcon />;
    case "view_image":
    case "inspect_image":
      return <ImageIcon />;
    case "update_plan":
      return <ListTodoIcon />;
    case "publish_report":
    case "save_report":
      return <FileCheck2Icon />;
    case "spawn_agent":
      return <GitForkIcon />;
    case "wait_agent":
    case "send_input":
    case "close_agent":
    case "resume_agent":
    case "list_agents":
      return <UsersIcon />;
    case "run_python":
      return <Code2Icon />;
    case "list_workspace_files":
      return <FolderSearchIcon />;
    case "read_text_file":
      return <FileSearchIcon />;
    default:
      return <TerminalIcon />;
  }
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms} ms`;
  const sec = ms / 1000;
  if (sec < 60) return `${sec.toFixed(sec < 10 ? 1 : 0)} 秒`;
  const min = Math.floor(sec / 60);
  const rem = Math.round(sec % 60);
  return `${min} 分 ${rem} 秒`;
}

function formatTokens(tokens: number): string {
  if (tokens >= 1000) {
    return `${(tokens / 1000).toFixed(tokens >= 10000 ? 0 : 1)}K`;
  }
  return String(tokens);
}

function asRecord(val: unknown): Record<string, unknown> | null {
  return val && typeof val === "object" && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : null;
}

function isPhaseStage(stage: TaskStage): stage is PhaseStage {
  return stage !== "init" && stage !== "done" && stage !== "error";
}

function isSubagentRunning(status: AgentStatus): boolean {
  return status === "pending_init" || status === "running";
}

function isSubagentErrored(status: AgentStatus): boolean {
  return typeof status === "object" && status !== null && "errored" in status;
}

function computePhaseHasRunning(phase: PhaseGroup): boolean {
  return phase.entries.some((entry) => {
    if (entry.kind === "tool") return !entry.result;
    if (entry.kind === "subagent") {
      return (
        isSubagentRunning(entry.status) ||
        entry.entries.some((child) => child.kind === "tool" && !child.result)
      );
    }
    return false;
  });
}

function summarizeShellCmd(cmd: string, maxLen = 76): string {
  const firstLine = cmd.trim().split("\n")[0] ?? cmd;
  return firstLine.length > maxLen
    ? `${firstLine.slice(0, maxLen)}…`
    : firstLine;
}

function buildPhaseGroups(
  events: AgentEvent[],
  fallbackPlan?: PlanStepItem[],
  fallbackExplanation?: string
): {
  phases: PhaseGroup[];
  totalToolCalls: number;
  totalExecCalls: number;
  totalSubagents: number;
  latestPlan: { steps: PlanStepItem[]; explanation?: string } | null;
} {
  const sorted = [...events].sort((a, b) => a.seq - b.seq);
  const phases: PhaseGroup[] = [];
  const toolIndex = new Map<
    string,
    {
      phase: PhaseGroup;
      subagent?: SubagentTraceItem;
      item: ToolTraceItem;
    }
  >();
  const subagentIndex = new Map<
    string,
    { phase: PhaseGroup; item: SubagentTraceItem }
  >();
  const streamingReasoningByKey = new Map<
    string,
    { item: ReasoningTraceItem }
  >();
  const streamingAssistantByKey = new Map<
    string,
    { item: AssistantTraceItem }
  >();

  let currentPhase: PhaseGroup | null = null;
  let totalToolCalls = 0;
  let totalExecCalls = 0;
  let totalSubagents = 0;
  let latestPlan: { steps: PlanStepItem[]; explanation?: string } | null =
    fallbackPlan && fallbackPlan.length > 0
      ? { steps: fallbackPlan, explanation: fallbackExplanation }
      : null;

  const ensurePhase = (stage: PhaseStage, message?: string): PhaseGroup => {
    if (currentPhase && currentPhase.stage === stage) {
      if (message) currentPhase.latestMessage = message;
      return currentPhase;
    }
    const countOfStage = phases.filter((p) => p.stage === stage).length;
    const key = countOfStage === 0 ? stage : `${stage}-${countOfStage + 1}`;
    const next: PhaseGroup = {
      key,
      stage,
      label: PHASE_LABELS[stage],
      latestMessage: message || PHASE_LABELS[stage],
      entries: [],
      toolCount: 0,
      execCount: 0,
      subagentCount: 0,
      reasoningCount: 0,
      totalDurationMs: 0,
      hasError: false,
      hasRunning: false,
    };
    phases.push(next);
    currentPhase = next;
    return next;
  };

  const resolveContainer = (
    agentId?: string
  ): {
    phase: PhaseGroup;
    subagent?: SubagentTraceItem;
    pushEntry: (entry: LeafTraceEntry) => void;
  } => {
    if (agentId) {
      const sub = subagentIndex.get(agentId);
      if (sub) {
        return {
          phase: sub.phase,
          subagent: sub.item,
          pushEntry: (entry) => sub.item.entries.push(entry),
        };
      }
    }
    const phase = currentPhase ?? ensurePhase("inspect");
    return {
      phase,
      pushEntry: (entry) => phase.entries.push(entry),
    };
  };

  for (const ev of sorted) {
    if (ev.type === "status") {
      if (isPhaseStage(ev.stage)) {
        ensurePhase(ev.stage, ev.message);
      }
      continue;
    }

    if (ev.type === "plan_update") {
      latestPlan = {
        steps: ev.plan,
        explanation: ev.explanation,
      };
      continue;
    }

    if (ev.type === "subagent_spawned") {
      const phase = currentPhase ?? ensurePhase("inspect");
      const item: SubagentTraceItem = {
        kind: "subagent",
        id: ev.agentId,
        nickname: ev.nickname,
        depth: ev.depth,
        forkContext: ev.forkContext,
        promptPreview: ev.promptPreview,
        status: "running",
        stepsDone: 0,
        durationMs: 0,
        entries: [],
        toolCount: 0,
        hasError: false,
      };
      phase.entries.push(item);
      phase.subagentCount += 1;
      phase.hasRunning = true;
      totalSubagents += 1;
      subagentIndex.set(ev.agentId, { phase, item });
      continue;
    }

    if (ev.type === "subagent_status") {
      const found = subagentIndex.get(ev.agentId);
      if (found) {
        found.item.status = ev.status;
        found.item.stepsDone = ev.stepsDone;
        found.item.durationMs = ev.durationMs;
        if (isSubagentErrored(ev.status)) {
          found.item.hasError = true;
          found.phase.hasError = true;
        }
        found.phase.hasRunning = computePhaseHasRunning(found.phase);
      }
      continue;
    }

    if (ev.type === "reasoning_delta") {
      const streamKey = `${ev.agentId ?? "root"}:${ev.step}`;
      const existing = streamingReasoningByKey.get(streamKey);
      if (existing) {
        existing.item.text += ev.delta;
      } else {
        const container = resolveContainer(ev.agentId);
        const item: ReasoningTraceItem = {
          kind: "reasoning",
          id: `reason-${ev.agentId ?? "root"}-${ev.step}-${ev.seq}`,
          step: ev.step,
          text: ev.delta,
          streaming: true,
        };
        container.pushEntry(item);
        container.phase.reasoningCount += 1;
        streamingReasoningByKey.set(streamKey, { item });
      }
      continue;
    }

    if (ev.type === "reasoning") {
      const streamKey = `${ev.agentId ?? "root"}:${ev.step}`;
      const streaming = streamingReasoningByKey.get(streamKey);
      if (streaming) {
        streaming.item.text = ev.text;
        streaming.item.streaming = false;
        streamingReasoningByKey.delete(streamKey);
      } else {
        const container = resolveContainer(ev.agentId);
        container.pushEntry({
          kind: "reasoning",
          id: `reason-${ev.seq}`,
          step: ev.step,
          text: ev.text,
          streaming: false,
        });
        container.phase.reasoningCount += 1;
      }
      continue;
    }

    if (ev.type === "assistant_text_delta") {
      const streamKey = `${ev.agentId ?? "root"}:${ev.step}`;
      const existing = streamingAssistantByKey.get(streamKey);
      if (existing) {
        existing.item.text += ev.delta;
      } else {
        const container = resolveContainer(ev.agentId);
        const item: AssistantTraceItem = {
          kind: "assistant",
          id: `text-${ev.agentId ?? "root"}-${ev.step}-${ev.seq}`,
          step: ev.step,
          text: ev.delta,
          streaming: true,
        };
        container.pushEntry(item);
        streamingAssistantByKey.set(streamKey, { item });
      }
      continue;
    }

    if (ev.type === "assistant_text") {
      const streamKey = `${ev.agentId ?? "root"}:${ev.step}`;
      const streaming = streamingAssistantByKey.get(streamKey);
      if (streaming) {
        streaming.item.text = ev.text;
        streaming.item.streaming = false;
        streamingAssistantByKey.delete(streamKey);
      } else {
        const container = resolveContainer(ev.agentId);
        container.pushEntry({
          kind: "assistant",
          id: `text-${ev.seq}`,
          step: ev.step,
          text: ev.text,
          streaming: false,
        });
      }
      continue;
    }

    if (ev.type === "compaction") {
      const container = resolveContainer(ev.agentId);
      container.pushEntry({
        kind: "compaction",
        id: `compact-${ev.seq}`,
        step: ev.step,
        beforeTokens: ev.beforeTokens,
        afterTokensEstimate: ev.afterTokensEstimate,
        contextWindow: ev.contextWindow,
        compactedMessages: ev.compactedMessages,
        keptMessages: ev.keptMessages,
        summaryPreview: ev.summaryPreview,
      });
      continue;
    }

    if (ev.type === "retry") {
      const container = resolveContainer(ev.agentId);
      container.pushEntry({
        kind: "retry",
        id: `retry-${ev.seq}`,
        step: ev.step,
        attempt: ev.attempt,
        maxAttempts: ev.maxAttempts,
        delayMs: ev.delayMs,
        reason: ev.reason,
      });
      continue;
    }

    if (ev.type === "tool_call") {
      if (ev.toolName === "update_progress" || ev.toolName === "update_plan") {
        continue;
      }
      const container = resolveContainer(ev.agentId);
      const item: ToolTraceItem = {
        kind: "tool",
        id: ev.toolCallId,
        step: ev.step,
        toolName: ev.toolName,
        input: ev.input,
        liveOutput: "",
      };
      container.pushEntry(item);
      container.phase.toolCount += 1;
      if (container.subagent) {
        container.subagent.toolCount += 1;
      }
      container.phase.hasRunning = true;
      totalToolCalls += 1;
      if (
        ev.toolName === "exec_command" ||
        ev.toolName === "write_stdin" ||
        ev.toolName === "run_python"
      ) {
        container.phase.execCount += 1;
        totalExecCalls += 1;
      }
      toolIndex.set(ev.toolCallId, {
        phase: container.phase,
        subagent: container.subagent,
        item,
      });
      continue;
    }

    if (ev.type === "exec_output_delta") {
      const match = toolIndex.get(ev.toolCallId);
      if (match) {
        const next = match.item.liveOutput + ev.chunk;
        match.item.liveOutput =
          next.length > 16_000 ? `…${next.slice(-16_000)}` : next;
      }
      continue;
    }

    if (ev.type === "patch_applied") {
      const match = toolIndex.get(ev.toolCallId);
      if (match) {
        match.item.patchedFiles = ev.files;
      }
      continue;
    }

    if (ev.type === "image_view") {
      const match = toolIndex.get(ev.toolCallId);
      if (match) {
        match.item.imageView = {
          path: ev.path,
          previewPath: ev.previewPath,
          width: ev.width,
          height: ev.height,
          mediaType: ev.mediaType,
        };
      }
      continue;
    }

    if (ev.type === "tool_result") {
      if (ev.toolName === "update_progress" || ev.toolName === "update_plan") {
        continue;
      }
      const match = toolIndex.get(ev.toolCallId);
      const outputObj = asRecord(ev.output);
      const nonZeroExit =
        (ev.toolName === "exec_command" ||
          ev.toolName === "write_stdin" ||
          ev.toolName === "run_python") &&
        outputObj !== null &&
        typeof outputObj.exitCode === "number" &&
        typeof outputObj.sessionId !== "number" &&
        outputObj.exitCode !== 0;
      const isError = !ev.success || nonZeroExit;

      if (match) {
        match.item.result = {
          durationMs: ev.durationMs,
          success: ev.success,
          output: ev.output,
        };
        if (!match.subagent) {
          match.phase.totalDurationMs += ev.durationMs;
        }
        if (isError) {
          match.phase.hasError = true;
          if (match.subagent) {
            match.subagent.hasError = true;
          }
        }
        match.phase.hasRunning = computePhaseHasRunning(match.phase);
      }
    }
  }

  return {
    phases,
    totalToolCalls,
    totalExecCalls,
    totalSubagents,
    latestPlan,
  };
}

type TraceBlockItem =
  | ReasoningTraceItem
  | ToolTraceItem
  | CompactionTraceItem
  | RetryTraceItem
  | SubagentTraceItem;

function splitRuns(entries: TraceEntry[]): Array<
  | {
      type: "trace";
      items: TraceBlockItem[];
    }
  | { type: "assistant"; item: AssistantTraceItem }
> {
  const blocks: Array<
    | {
        type: "trace";
        items: TraceBlockItem[];
      }
    | { type: "assistant"; item: AssistantTraceItem }
  > = [];

  for (const entry of entries) {
    if (entry.kind === "assistant") {
      blocks.push({ type: "assistant", item: entry });
      continue;
    }
    const last = blocks[blocks.length - 1];
    if (last && last.type === "trace") {
      last.items.push(entry);
    } else {
      blocks.push({ type: "trace", items: [entry] });
    }
  }

  return blocks;
}

function HighlightedSourceBlock({
  code,
  language,
  title,
}: {
  code: string;
  language: "python" | "bash";
  title: string;
}) {
  const lines = useHighlightedCode(code, language);

  return (
    <CodeBlock size="sm">
      <CodeBlockHeader>
        <CodeBlockTitle>{title}</CodeBlockTitle>
        <CodeBlockActions>
          <CodeBlockCopyButton value={code} />
        </CodeBlockActions>
      </CodeBlockHeader>
      <CodeBlockContent lineNumbers className="max-h-72">
        {lines.map((line, index) => (
          <CodeBlockLine key={index}>{line}</CodeBlockLine>
        ))}
      </CodeBlockContent>
    </CodeBlock>
  );
}

function UnifiedDiffCodeBlock({
  title,
  diff,
}: {
  title: string;
  diff: string;
}) {
  const rawLines = React.useMemo(() => diff.split("\n"), [diff]);

  return (
    <CodeBlock size="sm">
      <CodeBlockHeader>
        <CodeBlockTitle>{title}</CodeBlockTitle>
        <CodeBlockActions>
          <CodeBlockCopyButton value={diff} />
        </CodeBlockActions>
      </CodeBlockHeader>
      <CodeBlockContent className="max-h-72">
        {rawLines.map((line, idx) => {
          const variant =
            line.startsWith("+") && !line.startsWith("+++")
              ? "added"
              : line.startsWith("-") && !line.startsWith("---")
                ? "removed"
                : line.startsWith("@@")
                  ? "highlighted"
                  : undefined;
          return (
            <CodeBlockLine key={idx} variant={variant}>
              {line || " "}
            </CodeBlockLine>
          );
        })}
      </CodeBlockContent>
    </CodeBlock>
  );
}

function describeToolRow(tool: ToolTraceItem): {
  title: string;
  description?: string;
  status?: "running" | "error";
} {
  const inputObj = asRecord(tool.input);
  const outputObj = asRecord(tool.result?.output);
  const running = !tool.result;

  if (tool.toolName === "exec_command") {
    const cmd =
      typeof inputObj?.cmd === "string" ? summarizeShellCmd(inputObj.cmd) : "命令";
    if (running) {
      return {
        title: `正在执行：${cmd}`,
        status: "running",
      };
    }
    const exitCode = outputObj?.exitCode;
    const sessionId = outputObj?.sessionId;
    const isError =
      !tool.result?.success ||
      (typeof exitCode === "number" &&
        typeof sessionId !== "number" &&
        exitCode !== 0);
    const statusDesc =
      typeof sessionId === "number"
        ? `常驻会话 #${sessionId}`
        : `exit ${String(exitCode ?? 0)}`;
    return {
      title: `执行命令：${cmd}`,
      description: `${formatDuration(tool.result?.durationMs ?? 0)} · ${statusDesc}`,
      status: isError ? "error" : undefined,
    };
  }

  if (tool.toolName === "write_stdin") {
    const sid =
      typeof inputObj?.session_id === "number"
        ? `#${inputObj.session_id}`
        : "会话";
    const isPoll =
      typeof inputObj?.chars !== "string" || inputObj.chars.length === 0;
    if (running) {
      return {
        title: isPoll ? `正在轮询会话 ${sid}` : `正在向会话 ${sid} 发送输入`,
        status: "running",
      };
    }
    const exitCode = outputObj?.exitCode;
    const activeSid = outputObj?.sessionId;
    return {
      title: isPoll ? `轮询会话 ${sid}` : `交互会话 ${sid}`,
      description: [
        formatDuration(tool.result?.durationMs ?? 0),
        typeof activeSid === "number"
          ? "仍在运行"
          : typeof exitCode === "number"
            ? `exit ${exitCode}`
            : undefined,
      ]
        .filter(Boolean)
        .join(" · "),
      status: tool.result?.success ? undefined : "error",
    };
  }

  if (tool.toolName === "apply_patch") {
    const fileList =
      tool.patchedFiles ??
      (Array.isArray(outputObj?.files)
        ? (outputObj.files as PatchAppliedFileSummary[])
        : []);
    const fileNames = fileList.map((f) => f.moveTo ?? f.path).join(", ");
    if (running) {
      return { title: "正在应用工作区补丁 (apply_patch)", status: "running" };
    }
    return {
      title: fileNames ? `应用补丁：${fileNames}` : "应用补丁 (apply_patch)",
      description: [
        fileList.length > 0 ? `${fileList.length} 个文件` : undefined,
        formatDuration(tool.result?.durationMs ?? 0),
      ]
        .filter(Boolean)
        .join(" · "),
      status: tool.result?.success ? undefined : "error",
    };
  }

  if (tool.toolName === "view_image") {
    const rel =
      typeof inputObj?.path === "string"
        ? inputObj.path
        : tool.imageView?.path ?? "图像";
    if (running) {
      return {
        title: `正在载入多模态插图：${rel}`,
        status: "running",
      };
    }
    const dims =
      tool.imageView?.width && tool.imageView?.height
        ? `${tool.imageView.width}×${tool.imageView.height}`
        : undefined;
    return {
      title: `查看插图：${rel}`,
      description: [dims, formatDuration(tool.result?.durationMs ?? 0)]
        .filter(Boolean)
        .join(" · "),
      status: tool.result?.success ? undefined : "error",
    };
  }

  if (tool.toolName === "spawn_agent") {
    const nick =
      typeof outputObj?.nickname === "string" ? outputObj.nickname : null;
    if (running) {
      return {
        title: "正在启动子智能体 (spawn_agent)",
        status: "running",
      };
    }
    return {
      title: nick ? `启动子智能体：${nick}` : "启动子智能体 (spawn_agent)",
      description: formatDuration(tool.result?.durationMs ?? 0),
      status: tool.result?.success ? undefined : "error",
    };
  }

  if (tool.toolName === "wait_agent") {
    const targets = Array.isArray(inputObj?.targets)
      ? inputObj.targets.map(String).join(", ")
      : "子智能体";
    if (running) {
      return {
        title: `正在等待子智能体返回：${targets}`,
        status: "running",
      };
    }
    const timedOut = outputObj?.timed_out === true;
    const finishedCount = outputObj?.status
      ? Object.keys(asRecord(outputObj.status) ?? {}).length
      : 0;
    return {
      title: `同步子智能体结果：${targets}`,
      description: [
        timedOut ? "等待超时" : `收到 ${finishedCount} 个完成状态`,
        formatDuration(tool.result?.durationMs ?? 0),
      ].join(" · "),
      status: tool.result?.success ? undefined : "error",
    };
  }

  if (tool.toolName === "send_input") {
    const target =
      typeof inputObj?.target === "string" ? inputObj.target : "子智能体";
    const interrupt = inputObj?.interrupt === true;
    if (running) {
      return {
        title: `正在向子智能体 ${target} 发送${interrupt ? "中断重定向" : "追问"}指令`,
        status: "running",
      };
    }
    return {
      title: `向子智能体发送指令：${target}`,
      description: interrupt ? "中断并转向新指令" : "队列投递成功",
      status: tool.result?.success ? undefined : "error",
    };
  }

  if (tool.toolName === "close_agent") {
    const target =
      typeof inputObj?.target === "string" ? inputObj.target : "子智能体";
    if (running) {
      return { title: `正在关闭子智能体：${target}`, status: "running" };
    }
    return {
      title: `关闭子智能体：${target}`,
      description: "已释放并发槽位",
      status: tool.result?.success ? undefined : "error",
    };
  }

  if (tool.toolName === "resume_agent") {
    const target =
      typeof inputObj?.id === "string" ? inputObj.id : "子智能体";
    if (running) {
      return { title: `正在恢复子智能体：${target}`, status: "running" };
    }
    return {
      title: `恢复已关闭子智能体：${target}`,
      description: formatDuration(tool.result?.durationMs ?? 0),
      status: tool.result?.success ? undefined : "error",
    };
  }

  if (tool.toolName === "list_agents") {
    const list = Array.isArray(outputObj?.agents) ? outputObj.agents.length : 0;
    if (running) {
      return { title: "正在查询子智能体列表", status: "running" };
    }
    return {
      title: "查询子智能体状态列表",
      description: `共 ${list} 个子智能体`,
      status: tool.result?.success ? undefined : "error",
    };
  }

  if (tool.toolName === "publish_report" || tool.toolName === "save_report") {
    if (running) {
      return {
        title: "正在校验 Schema 并渲染独立 HTML 报告",
        status: "running",
      };
    }
    const bytes =
      typeof outputObj?.reportBytes === "number"
        ? formatBytes(outputObj.reportBytes)
        : undefined;
    const embedded =
      typeof outputObj?.embeddedFiguresCount === "number" &&
      outputObj.embeddedFiguresCount > 0
        ? `内嵌 ${outputObj.embeddedFiguresCount} 幅图表`
        : undefined;
    return {
      title: tool.result?.success
        ? "发布 HTML 审查报告"
        : "报告 Schema 校验未通过（待智能体修补）",
      description: [bytes, embedded, formatDuration(tool.result?.durationMs ?? 0)]
        .filter(Boolean)
        .join(" · "),
      status: tool.result?.success ? undefined : "error",
    };
  }

  // Legacy task compatibility (`run_python` / `inspect_image` / `list_workspace_files` / `read_text_file`)
  if (tool.toolName === "run_python") {
    const scriptName =
      typeof inputObj?.scriptName === "string" && inputObj.scriptName.trim()
        ? inputObj.scriptName.trim()
        : "script";
    if (running) {
      return { title: `正在运行 Python：${scriptName}`, status: "running" };
    }
    const exitCode = outputObj?.exitCode;
    return {
      title: `运行 Python：${scriptName}`,
      description: `${formatDuration(tool.result?.durationMs ?? 0)} · exit ${String(
        exitCode ?? 0
      )}`,
      status:
        !tool.result?.success || (typeof exitCode === "number" && exitCode !== 0)
          ? "error"
          : undefined,
    };
  }

  if (running) {
    return { title: `正在执行 ${tool.toolName}`, status: "running" };
  }
  return {
    title: tool.toolName,
    description: formatDuration(tool.result?.durationMs ?? 0),
    status: tool.result?.success ? undefined : "error",
  };
}

function ToolTraceRow({
  taskId,
  tool,
}: {
  taskId: string;
  tool: ToolTraceItem;
}) {
  const [userOpen, setUserOpen] = React.useState<boolean | null>(null);
  const meta = describeToolRow(tool);
  const inputObj = asRecord(tool.input);
  const outputObj = asRecord(tool.result?.output);

  const line = (
    <TraceLine status={meta.status}>
      <TraceIcon>{getToolIcon(tool.toolName)}</TraceIcon>
      <TraceTitle>{meta.title}</TraceTitle>
      {meta.description && (
        <TraceDescription>{meta.description}</TraceDescription>
      )}
    </TraceLine>
  );

  // Per shadcn rules/chat.md: render a bare TraceLine until there is output to open.
  if (!tool.result && !tool.liveOutput) {
    return line;
  }

  const renderDetails = () => {
    if (tool.toolName === "exec_command" || tool.toolName === "write_stdin") {
      const cmdText =
        tool.toolName === "exec_command"
          ? typeof inputObj?.cmd === "string"
            ? inputObj.cmd
            : ""
          : typeof inputObj?.chars === "string"
            ? inputObj.chars
            : "";
      const isPythonLike =
        tool.toolName === "write_stdin" ||
        cmdText.includes("python") ||
        cmdText.includes("import ");
      const outputText =
        typeof outputObj?.output === "string"
          ? outputObj.output
          : typeof outputObj?.error === "string"
            ? outputObj.error
            : tool.liveOutput;

      return (
        <div className="flex flex-col gap-2">
          {cmdText && (
            <HighlightedSourceBlock
              code={cmdText}
              language={isPythonLike ? "python" : "bash"}
              title={
                tool.toolName === "exec_command"
                  ? "命令 (exec_command)"
                  : `会话输入 (session #${String(inputObj?.session_id ?? "")})`
              }
            />
          )}
          {outputText && (
            <CodeBlock
              size="sm"
              variant={meta.status === "error" ? "destructive" : "default"}
            >
              <CodeBlockHeader>
                <CodeBlockTitle>
                  {tool.result ? "沙箱输出" : "实时输出流 (运行中…)"}
                </CodeBlockTitle>
                <CodeBlockActions>
                  <CodeBlockCopyButton value={outputText} />
                </CodeBlockActions>
              </CodeBlockHeader>
              <CodeBlockContent wrap className="max-h-64">
                {outputText}
              </CodeBlockContent>
            </CodeBlock>
          )}
        </div>
      );
    }

    if (tool.toolName === "apply_patch") {
      const files =
        tool.patchedFiles ??
        (Array.isArray(outputObj?.files)
          ? (outputObj.files as PatchAppliedFileSummary[])
          : []);
      const errText =
        typeof outputObj?.error === "string" ? outputObj.error : null;

      if (files.length > 0) {
        return (
          <div className="flex flex-col gap-2">
            {files.map((f, idx) => (
              <UnifiedDiffCodeBlock
                key={`${f.path}-${idx}`}
                title={`${f.action.toUpperCase()} · ${
                  f.moveTo ? `${f.path} → ${f.moveTo}` : f.path
                }`}
                diff={f.diff}
              />
            ))}
          </div>
        );
      }

      const rawPatch =
        typeof inputObj?.patch === "string" ? inputObj.patch : "";
      return (
        <div className="flex flex-col gap-2">
          {errText && (
            <CodeBlock size="sm" variant="destructive">
              <CodeBlockHeader>
                <CodeBlockTitle>补丁应用错误</CodeBlockTitle>
              </CodeBlockHeader>
              <CodeBlockContent wrap className="max-h-48">
                {errText}
              </CodeBlockContent>
            </CodeBlock>
          )}
          {rawPatch && (
            <UnifiedDiffCodeBlock title="apply_patch" diff={rawPatch} />
          )}
        </div>
      );
    }

    if (tool.toolName === "view_image") {
      const displayPath =
        tool.imageView?.previewPath ??
        tool.imageView?.path ??
        (typeof inputObj?.path === "string" ? inputObj.path : "");
      const errText =
        typeof outputObj?.error === "string" ? outputObj.error : null;

      if (errText) {
        return (
          <CodeBlock size="sm" variant="destructive">
            <CodeBlockContent wrap className="max-h-48">
              {errText}
            </CodeBlockContent>
          </CodeBlock>
        );
      }

      const previewUrl = displayPath
        ? `/api/tasks/${encodeURIComponent(taskId)}/image?path=${encodeURIComponent(
            displayPath
          )}`
        : null;

      return (
        <div className="flex flex-col gap-2 rounded-xl border bg-muted/20 p-3">
          <div className="text-xs text-muted-foreground">
            已作为多模态上下文直接载入智能体视觉窗口（
            {tool.imageView?.path ?? displayPath}）
          </div>
          {previewUrl && (
            /* eslint-disable-next-line @next/next/no-img-element */
            <img
              src={previewUrl}
              alt={tool.imageView?.path ?? "工作区图像预览"}
              className="max-h-72 w-auto self-start rounded-lg border bg-background object-contain"
              loading="lazy"
            />
          )}
        </div>
      );
    }

    if (tool.toolName === "run_python") {
      const code = typeof inputObj?.code === "string" ? inputObj.code : "";
      const stdout =
        typeof outputObj?.stdout === "string" ? outputObj.stdout.trim() : "";
      const stderr =
        typeof outputObj?.stderr === "string" ? outputObj.stderr.trim() : "";
      return (
        <div className="flex flex-col gap-2">
          {code && (
            <HighlightedSourceBlock
              code={code}
              language="python"
              title="Python"
            />
          )}
          {stdout && (
            <CodeBlock size="sm">
              <CodeBlockHeader>
                <CodeBlockTitle>stdout</CodeBlockTitle>
                <CodeBlockActions>
                  <CodeBlockCopyButton value={stdout} />
                </CodeBlockActions>
              </CodeBlockHeader>
              <CodeBlockContent wrap className="max-h-64">
                {stdout}
              </CodeBlockContent>
            </CodeBlock>
          )}
          {stderr && (
            <CodeBlock size="sm" variant="destructive">
              <CodeBlockHeader>
                <CodeBlockTitle>stderr</CodeBlockTitle>
                <CodeBlockActions>
                  <CodeBlockCopyButton value={stderr} />
                </CodeBlockActions>
              </CodeBlockHeader>
              <CodeBlockContent wrap className="max-h-48">
                {stderr}
              </CodeBlockContent>
            </CodeBlock>
          )}
        </div>
      );
    }

    const jsonText = JSON.stringify(
      { input: tool.input, output: tool.result?.output ?? null },
      null,
      2
    );

    return (
      <CodeBlock
        size="sm"
        variant={tool.result?.success ? "default" : "destructive"}
      >
        <CodeBlockHeader>
          <CodeBlockTitle>调用详情</CodeBlockTitle>
          <CodeBlockActions>
            <CodeBlockCopyButton value={jsonText} />
          </CodeBlockActions>
        </CodeBlockHeader>
        <CodeBlockContent wrap className="max-h-64">
          {jsonText}
        </CodeBlockContent>
      </CodeBlock>
    );
  };

  const isLiveStreaming = !tool.result && Boolean(tool.liveOutput);
  const open = userOpen ?? isLiveStreaming;

  return (
    <TraceCollapsible
      open={open}
      onOpenChange={(nextOpen) => setUserOpen(nextOpen)}
    >
      <TraceCollapsibleTrigger>{line}</TraceCollapsibleTrigger>
      <TraceCollapsibleContent>{renderDetails()}</TraceCollapsibleContent>
    </TraceCollapsible>
  );
}

function ReasoningTraceRow({
  item,
  isTaskActive,
}: {
  item: ReasoningTraceItem;
  isTaskActive: boolean;
}) {
  const [userOpen, setUserOpen] = React.useState<boolean | null>(null);
  const isStreaming = item.streaming && isTaskActive;
  const open = userOpen ?? isStreaming;

  return (
    <TraceCollapsible
      open={open}
      onOpenChange={(nextOpen) => setUserOpen(nextOpen)}
    >
      <TraceCollapsibleTrigger>
        <TraceLine status={isStreaming ? "running" : undefined}>
          <TraceIcon>
            <BrainIcon />
          </TraceIcon>
          <TraceTitle>{isStreaming ? "正在思考…" : "思考过程"}</TraceTitle>
          <TraceDescription>{item.text.length} 字</TraceDescription>
        </TraceLine>
      </TraceCollapsibleTrigger>
      <TraceCollapsibleContent>
        <div className="text-xs leading-relaxed whitespace-pre-wrap text-muted-foreground">
          {item.text}
        </div>
      </TraceCollapsibleContent>
    </TraceCollapsible>
  );
}

function describeSubagentStatus(
  subagent: SubagentTraceItem,
  isTaskActive: boolean
): {
  label: string;
  lineStatus?: "running" | "error";
  errorMessage?: string;
} {
  const st = subagent.status;
  if (st === "pending_init" || st === "running") {
    return {
      label: isTaskActive ? "并行核查中…" : "已停止",
      lineStatus: isTaskActive ? "running" : undefined,
    };
  }
  if (st === "interrupted") {
    return { label: "已中断转向" };
  }
  if (st === "shutdown") {
    return { label: "已完成并关闭" };
  }
  if (st === "not_found") {
    return { label: "未找到", lineStatus: "error" };
  }
  if ("errored" in st) {
    return {
      label: "执行异常",
      lineStatus: "error",
      errorMessage: st.errored,
    };
  }
  return {
    label: "已完成汇报",
  };
}

function SubagentTraceRow({
  taskId,
  subagent,
  isTaskActive,
}: {
  taskId: string;
  subagent: SubagentTraceItem;
  isTaskActive: boolean;
}) {
  const statusInfo = describeSubagentStatus(subagent, isTaskActive);
  const [userOpen, setUserOpen] = React.useState<boolean | null>(null);
  const isRunning = statusInfo.lineStatus === "running";
  const open = userOpen ?? isRunning;

  const descParts: string[] = [statusInfo.label];
  if (subagent.toolCount > 0) {
    descParts.push(`${subagent.toolCount} 次工具`);
  }
  if (subagent.durationMs > 0) {
    descParts.push(formatDuration(subagent.durationMs));
  }

  const childBlocks = splitRuns(subagent.entries);

  return (
    <TraceCollapsible
      open={open}
      onOpenChange={(nextOpen) => setUserOpen(nextOpen)}
    >
      <TraceCollapsibleTrigger>
        <TraceLine status={statusInfo.lineStatus}>
          <TraceIcon>
            <BotIcon />
          </TraceIcon>
          <TraceTitle className="font-medium text-foreground">
            子智能体 {subagent.nickname}
          </TraceTitle>
          <TraceDescription>{descParts.join(" · ")}</TraceDescription>
        </TraceLine>
      </TraceCollapsibleTrigger>
      <TraceCollapsibleContent>
        <div className="flex flex-col gap-2.5 rounded-xl border bg-muted/15 p-3">
          <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
            <Badge variant="outline" className="font-mono">
              {subagent.id.slice(0, 8)}
            </Badge>
            {subagent.forkContext && (
              <Badge variant="outline">fork_context</Badge>
            )}
          </div>

          <div className="text-xs leading-relaxed whitespace-pre-wrap text-muted-foreground">
            <span className="font-medium text-foreground">委派任务：</span>
            {subagent.promptPreview}
          </div>

          {childBlocks.length > 0 && (
            <div className="flex flex-col gap-2.5 pt-1">
              {childBlocks.map((block, bIdx) => {
                if (block.type === "assistant") {
                  return (
                    <div
                      key={block.item.id}
                      className="rounded-lg border bg-background px-3 py-2 text-xs leading-relaxed text-foreground whitespace-pre-wrap"
                    >
                      {block.item.text}
                    </div>
                  );
                }

                return (
                  <Trace key={`sub-run-${bIdx}`}>
                    {block.items.map((item) => {
                      if (item.kind === "reasoning") {
                        return (
                          <ReasoningTraceRow
                            key={item.id}
                            item={item}
                            isTaskActive={isTaskActive}
                          />
                        );
                      }
                      if (item.kind === "compaction") {
                        return (
                          <TraceCollapsible key={item.id}>
                            <TraceCollapsibleTrigger>
                              <TraceLine>
                                <TraceIcon>
                                  <Minimize2Icon />
                                </TraceIcon>
                                <TraceTitle>
                                  子智能体检查点压缩
                                </TraceTitle>
                                <TraceDescription>
                                  {formatTokens(item.beforeTokens)} → 约{" "}
                                  {formatTokens(item.afterTokensEstimate)}
                                </TraceDescription>
                              </TraceLine>
                            </TraceCollapsibleTrigger>
                            <TraceCollapsibleContent>
                              <div className="text-xs leading-relaxed whitespace-pre-wrap text-muted-foreground">
                                {item.summaryPreview}
                              </div>
                            </TraceCollapsibleContent>
                          </TraceCollapsible>
                        );
                      }
                      if (item.kind === "retry") {
                        return (
                          <TraceLine key={item.id}>
                            <TraceIcon>
                              <RefreshCwIcon />
                            </TraceIcon>
                            <TraceTitle>
                              自动退避重试 ({item.attempt}/{item.maxAttempts})
                            </TraceTitle>
                            <TraceDescription>{item.reason}</TraceDescription>
                          </TraceLine>
                        );
                      }
                      if (item.kind === "subagent") {
                        return (
                          <SubagentTraceRow
                            key={item.id}
                            taskId={taskId}
                            subagent={item}
                            isTaskActive={isTaskActive}
                          />
                        );
                      }
                      return (
                        <ToolTraceRow
                          key={item.id}
                          taskId={taskId}
                          tool={item}
                        />
                      );
                    })}
                  </Trace>
                );
              })}
            </div>
          )}

          {statusInfo.errorMessage && (
            <CodeBlock size="sm" variant="destructive">
              <CodeBlockHeader>
                <CodeBlockTitle>子智能体错误</CodeBlockTitle>
              </CodeBlockHeader>
              <CodeBlockContent wrap className="max-h-40">
                {statusInfo.errorMessage}
              </CodeBlockContent>
            </CodeBlock>
          )}
        </div>
      </TraceCollapsibleContent>
    </TraceCollapsible>
  );
}

export function AgentTrace({
  meta,
  events,
}: {
  meta: TaskMeta;
  events: AgentEvent[];
}) {
  const { phases, latestPlan } = React.useMemo(
    () =>
      buildPhaseGroups(
        events,
        meta.plan?.steps,
        meta.plan?.explanation
      ),
    [events, meta.plan?.steps, meta.plan?.explanation]
  );

  const [openOverrides, setOpenOverrides] = React.useState<
    Record<string, boolean>
  >({});

  const isTaskActive = meta.status === "queued" || meta.status === "running";
  const lastPhaseKey =
    phases.length > 0 ? phases[phases.length - 1].key : undefined;

  const isPhaseOpen = (phase: PhaseGroup): boolean => {
    if (phase.key in openOverrides) {
      return openOverrides[phase.key];
    }
    if (isTaskActive) {
      return phase.key === lastPhaseKey;
    }
    if (meta.status === "failed" && phase.hasError) {
      return true;
    }
    return false;
  };

  const allPhasesExpanded =
    phases.length > 0 && phases.every((phase) => isPhaseOpen(phase));

  const toggleAllPhases = () => {
    const nextOpen = !allPhasesExpanded;
    const next: Record<string, boolean> = {};
    for (const phase of phases) {
      next[phase.key] = nextOpen;
    }
    setOpenOverrides(next);
  };

  const completedPlanSteps =
    latestPlan?.steps.filter((s) => s.status === "completed").length ?? 0;

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-2xl border bg-card">
      {phases.length > 0 && (
        <div className="flex shrink-0 items-center justify-end border-b bg-muted/30 px-4 py-1.5">
          <Button
            type="button"
            variant="ghost"
            size="xs"
            onClick={toggleAllPhases}
          >
            {allPhasesExpanded ? (
              <>
                <ChevronsDownUpIcon data-icon="inline-start" />
                折叠全部阶段
              </>
            ) : (
              <>
                <ChevronsUpDownIcon data-icon="inline-start" />
                展开全部阶段
              </>
            )}
          </Button>
        </div>
      )}

      <MessageScrollerProvider autoScroll>
        <MessageScroller className="min-h-80 flex-1 sm:min-h-0">
          <MessageScrollerViewport className="px-4 py-4 sm:px-5">
            <MessageScrollerContent className="gap-4">
              <MessageScrollerItem messageId="workspace-files">
                <Trace>
                  <TraceCollapsible>
                    <TraceCollapsibleTrigger>
                      <TraceLine>
                        <TraceIcon>
                          <FolderIcon />
                        </TraceIcon>
                        <TraceTitle>工作区只读输入材料</TraceTitle>
                        <TraceDescription>
                          {meta.files.length} 个文件 ·{" "}
                          {formatBytes(meta.totalBytes)}
                        </TraceDescription>
                      </TraceLine>
                    </TraceCollapsibleTrigger>
                    <TraceCollapsibleContent>
                      <Trace>
                        {meta.files.map((file) => (
                          <TraceLine key={file.relativePath}>
                            <TraceIcon>
                              <FileTextIcon />
                            </TraceIcon>
                            <TraceTitle className="font-mono text-xs">
                              {file.relativePath}
                            </TraceTitle>
                            <TraceDescription>
                              {file.category} · {formatBytes(file.size)}
                            </TraceDescription>
                          </TraceLine>
                        ))}
                      </Trace>
                    </TraceCollapsibleContent>
                  </TraceCollapsible>
                </Trace>
              </MessageScrollerItem>

              {latestPlan && latestPlan.steps.length > 0 && (
                <MessageScrollerItem messageId="audit-plan">
                  <Trace>
                    <TraceCollapsible defaultOpen>
                      <TraceCollapsibleTrigger>
                        <TraceLine
                          status={
                            isTaskActive &&
                            completedPlanSteps < latestPlan.steps.length
                              ? "running"
                              : undefined
                          }
                        >
                          <TraceIcon>
                            <ListTodoIcon />
                          </TraceIcon>
                          <TraceTitle className="font-medium text-foreground">
                            审查任务清单 (update_plan)
                          </TraceTitle>
                          <TraceDescription>
                            已完成 {completedPlanSteps} /{" "}
                            {latestPlan.steps.length} 项
                          </TraceDescription>
                        </TraceLine>
                      </TraceCollapsibleTrigger>
                      <TraceCollapsibleContent>
                        <div className="flex flex-col gap-2">
                          {latestPlan.explanation && (
                            <div className="text-xs text-muted-foreground">
                              {latestPlan.explanation}
                            </div>
                          )}
                          <Trace>
                            {latestPlan.steps.map((planItem, idx) => {
                              const stepStatus =
                                meta.status === "completed" ||
                                planItem.status === "completed"
                                  ? undefined
                                  : planItem.status === "in_progress" &&
                                      isTaskActive
                                    ? "running"
                                    : "pending";
                              return (
                                <TraceLine
                                  key={`${idx}-${planItem.step}`}
                                  status={stepStatus}
                                >
                                  <TraceIcon>
                                    {meta.status === "completed" ||
                                    planItem.status === "completed" ? (
                                      <CheckCircle2Icon />
                                    ) : planItem.status === "in_progress" &&
                                      isTaskActive ? (
                                      <Loader2Icon className="animate-spin" />
                                    ) : (
                                      <CircleDashedIcon />
                                    )}
                                  </TraceIcon>
                                  <TraceTitle>{planItem.step}</TraceTitle>
                                </TraceLine>
                              );
                            })}
                          </Trace>
                        </div>
                      </TraceCollapsibleContent>
                    </TraceCollapsible>
                  </Trace>
                </MessageScrollerItem>
              )}

              {phases.length === 0 ? (
                <MessageScrollerItem messageId="waiting">
                  <Trace>
                    {meta.status === "queued" ? (
                      <TraceLine status="pending">
                        <TraceIcon>
                          <ClockIcon />
                        </TraceIcon>
                        <TraceTitle>
                          {meta.stageMessage ||
                            "当前正在排队等待前方审查任务完成…"}
                        </TraceTitle>
                      </TraceLine>
                    ) : meta.status === "cancelled" ? (
                      <TraceLine>
                        <TraceIcon>
                          <BanIcon />
                        </TraceIcon>
                        <TraceTitle>任务在启动前已被用户手动取消</TraceTitle>
                      </TraceLine>
                    ) : meta.status === "failed" ? (
                      <TraceLine status="error">
                        <TraceIcon>
                          <AlertCircleIcon />
                        </TraceIcon>
                        <TraceTitle>任务在启动前异常中止</TraceTitle>
                      </TraceLine>
                    ) : (
                      <TraceLine status="running">
                        <TraceIcon>
                          <TerminalIcon />
                        </TraceIcon>
                        <TraceTitle>
                          等待审查引擎启动工作区分析…
                        </TraceTitle>
                      </TraceLine>
                    )}
                  </Trace>
                </MessageScrollerItem>
              ) : (
                phases.map((phase) => {
                  const isCurrentRunning =
                    isTaskActive &&
                    (phase.key === lastPhaseKey || phase.hasRunning);
                  const phaseStatus = isCurrentRunning
                    ? "running"
                    : phase.hasError
                      ? "error"
                      : undefined;

                  const summaryParts: string[] = [];
                  if (phase.subagentCount > 0) {
                    summaryParts.push(`${phase.subagentCount} 个子智能体`);
                  }
                  if (phase.toolCount > 0) {
                    summaryParts.push(`${phase.toolCount} 次工具`);
                  }
                  if (phase.reasoningCount > 0) {
                    summaryParts.push(`${phase.reasoningCount} 段思考`);
                  }
                  if (!isCurrentRunning && phase.totalDurationMs > 0) {
                    summaryParts.push(formatDuration(phase.totalDurationMs));
                  }

                  const blocks = splitRuns(phase.entries);

                  return (
                    <MessageScrollerItem key={phase.key} messageId={phase.key}>
                      <Trace>
                        <TraceCollapsible
                          open={isPhaseOpen(phase)}
                          onOpenChange={(open) =>
                            setOpenOverrides((prev) => ({
                              ...prev,
                              [phase.key]: open,
                            }))
                          }
                        >
                          <TraceCollapsibleTrigger>
                            <TraceLine status={phaseStatus}>
                              <TraceIcon>
                                {isCurrentRunning || phase.hasError ? (
                                  getPhaseIcon(phase.stage)
                                ) : (
                                  <CheckCircle2Icon />
                                )}
                              </TraceIcon>
                              <TraceTitle className="font-medium text-foreground">
                                {phase.label}
                              </TraceTitle>
                              <TraceDescription>
                                {summaryParts.join(" · ") ||
                                  phase.latestMessage}
                              </TraceDescription>
                            </TraceLine>
                          </TraceCollapsibleTrigger>

                          <TraceCollapsibleContent>
                            <div className="flex flex-col gap-3">
                              {blocks.map((block, idx) => {
                                if (block.type === "assistant") {
                                  return (
                                    <div
                                      key={block.item.id}
                                      className="rounded-xl border bg-muted/20 px-3.5 py-2.5 text-sm leading-relaxed text-foreground whitespace-pre-wrap"
                                    >
                                      {block.item.text}
                                    </div>
                                  );
                                }

                                return (
                                  <Trace key={`run-${idx}`}>
                                    {block.items.map((item) => {
                                      if (item.kind === "reasoning") {
                                        return (
                                          <ReasoningTraceRow
                                            key={item.id}
                                            item={item}
                                            isTaskActive={isTaskActive}
                                          />
                                        );
                                      }

                                      if (item.kind === "subagent") {
                                        return (
                                          <SubagentTraceRow
                                            key={item.id}
                                            taskId={meta.id}
                                            subagent={item}
                                            isTaskActive={isTaskActive}
                                          />
                                        );
                                      }

                                      if (item.kind === "compaction") {
                                        return (
                                          <TraceCollapsible key={item.id}>
                                            <TraceCollapsibleTrigger>
                                              <TraceLine>
                                                <TraceIcon>
                                                  <Minimize2Icon />
                                                </TraceIcon>
                                                <TraceTitle>
                                                  检查点上下文压缩 (Checkpoint Compaction)
                                                </TraceTitle>
                                                <TraceDescription>
                                                  {formatTokens(
                                                    item.beforeTokens
                                                  )}{" "}
                                                  → 约{" "}
                                                  {formatTokens(
                                                    item.afterTokensEstimate
                                                  )}{" "}
                                                  · 折叠{" "}
                                                  {item.compactedMessages} 条历史
                                                </TraceDescription>
                                              </TraceLine>
                                            </TraceCollapsibleTrigger>
                                            <TraceCollapsibleContent>
                                              <div className="text-xs leading-relaxed whitespace-pre-wrap text-muted-foreground">
                                                {item.summaryPreview}
                                              </div>
                                            </TraceCollapsibleContent>
                                          </TraceCollapsible>
                                        );
                                      }

                                      if (item.kind === "retry") {
                                        return (
                                          <TraceLine key={item.id}>
                                            <TraceIcon>
                                              <RefreshCwIcon />
                                            </TraceIcon>
                                            <TraceTitle>
                                              网络/限流自动退避重试 ({item.attempt}/
                                              {item.maxAttempts})
                                            </TraceTitle>
                                            <TraceDescription>
                                              等待 {formatDuration(item.delayMs)} ·{" "}
                                              {item.reason}
                                            </TraceDescription>
                                          </TraceLine>
                                        );
                                      }

                                      return (
                                        <ToolTraceRow
                                          key={item.id}
                                          taskId={meta.id}
                                          tool={item}
                                        />
                                      );
                                    })}
                                  </Trace>
                                );
                              })}
                            </div>
                          </TraceCollapsibleContent>
                        </TraceCollapsible>
                      </Trace>
                    </MessageScrollerItem>
                  );
                })
              )}

              {meta.status === "completed" && (
                <MessageScrollerItem messageId="marker-done">
                  <Marker variant="separator">
                    <MarkerIcon>
                      <CheckCircle2Icon />
                    </MarkerIcon>
                    <MarkerContent>审查完成 · HTML 报告已就绪</MarkerContent>
                  </Marker>
                </MessageScrollerItem>
              )}

              {meta.status === "cancelled" && (
                <MessageScrollerItem messageId="marker-cancelled">
                  <Marker variant="separator">
                    <MarkerIcon>
                      <BanIcon />
                    </MarkerIcon>
                    <MarkerContent>任务已由用户手动取消</MarkerContent>
                  </Marker>
                </MessageScrollerItem>
              )}

              {meta.status === "failed" && (
                <MessageScrollerItem messageId="marker-failed">
                  <Marker variant="separator">
                    <MarkerIcon>
                      <AlertCircleIcon />
                    </MarkerIcon>
                    <MarkerContent>任务异常中止</MarkerContent>
                  </Marker>
                </MessageScrollerItem>
              )}
            </MessageScrollerContent>
          </MessageScrollerViewport>
          <MessageScrollerButton />
        </MessageScroller>
      </MessageScrollerProvider>
    </div>
  );
}
