"use client";

import * as React from "react";
import {
  AlertCircleIcon,
  BrainIcon,
  CheckCircle2Icon,
  ChevronsDownUpIcon,
  ChevronsUpDownIcon,
  Code2Icon,
  FileCheck2Icon,
  FileSearchIcon,
  FileSpreadsheetIcon,
  FileTextIcon,
  FolderIcon,
  FolderSearchIcon,
  ImageIcon,
  ScanSearchIcon,
  ScrollTextIcon,
  TerminalIcon,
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
import type { AgentEvent, TaskMeta, TaskStage } from "@/lib/storage/types";

type PhaseStage = Exclude<TaskStage, "init" | "done" | "error">;

interface ToolTraceItem {
  kind: "tool";
  id: string;
  step: number;
  toolName: string;
  input: unknown;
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
}

interface AssistantTraceItem {
  kind: "assistant";
  id: string;
  step: number;
  text: string;
}

type TraceEntry = ReasoningTraceItem | ToolTraceItem | AssistantTraceItem;

interface PhaseGroup {
  key: string;
  stage: PhaseStage;
  label: string;
  latestMessage: string;
  entries: TraceEntry[];
  toolCount: number;
  pythonCount: number;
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
  reporting: "生成 HTML 审查报告",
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
    case "run_python":
      return <Code2Icon />;
    case "inspect_image":
      return <ImageIcon />;
    case "list_workspace_files":
      return <FolderSearchIcon />;
    case "read_text_file":
      return <FileSearchIcon />;
    case "save_report":
      return <FileCheck2Icon />;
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

function asRecord(val: unknown): Record<string, unknown> | null {
  return val && typeof val === "object" && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : null;
}

function isPhaseStage(stage: TaskStage): stage is PhaseStage {
  return stage !== "init" && stage !== "done" && stage !== "error";
}

function buildPhaseGroups(events: AgentEvent[]): {
  phases: PhaseGroup[];
  totalToolCalls: number;
  totalPythonCalls: number;
} {
  const sorted = [...events].sort((a, b) => a.seq - b.seq);
  const phases: PhaseGroup[] = [];
  const toolIndex = new Map<string, { phase: PhaseGroup; item: ToolTraceItem }>();

  let currentPhase: PhaseGroup | null = null;
  let totalToolCalls = 0;
  let totalPythonCalls = 0;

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
      pythonCount: 0,
      reasoningCount: 0,
      totalDurationMs: 0,
      hasError: false,
      hasRunning: false,
    };
    phases.push(next);
    currentPhase = next;
    return next;
  };

  for (const ev of sorted) {
    if (ev.type === "status") {
      if (isPhaseStage(ev.stage)) {
        ensurePhase(ev.stage, ev.message);
      }
      continue;
    }

    if (ev.type === "reasoning") {
      const phase = currentPhase ?? ensurePhase("inspect");
      phase.entries.push({
        kind: "reasoning",
        id: `reason-${ev.seq}`,
        step: ev.step,
        text: ev.text,
      });
      phase.reasoningCount += 1;
      continue;
    }

    if (ev.type === "assistant_text") {
      const phase = currentPhase ?? ensurePhase("inspect");
      phase.entries.push({
        kind: "assistant",
        id: `text-${ev.seq}`,
        step: ev.step,
        text: ev.text,
      });
      continue;
    }

    if (ev.type === "tool_call") {
      if (ev.toolName === "update_progress") {
        continue;
      }
      const phase = currentPhase ?? ensurePhase("inspect");
      const item: ToolTraceItem = {
        kind: "tool",
        id: ev.toolCallId,
        step: ev.step,
        toolName: ev.toolName,
        input: ev.input,
      };
      phase.entries.push(item);
      phase.toolCount += 1;
      phase.hasRunning = true;
      totalToolCalls += 1;
      if (ev.toolName === "run_python") {
        phase.pythonCount += 1;
        totalPythonCalls += 1;
      }
      toolIndex.set(ev.toolCallId, { phase, item });
      continue;
    }

    if (ev.type === "tool_result") {
      if (ev.toolName === "update_progress") {
        continue;
      }
      const match = toolIndex.get(ev.toolCallId);
      const outputObj = asRecord(ev.output);
      const pythonFailed =
        ev.toolName === "run_python" &&
        outputObj !== null &&
        ((typeof outputObj.exitCode === "number" && outputObj.exitCode !== 0) ||
          Boolean(outputObj.timedOut));
      const isError = !ev.success || pythonFailed;

      if (match) {
        match.item.result = {
          durationMs: ev.durationMs,
          success: ev.success,
          output: ev.output,
        };
        match.phase.totalDurationMs += ev.durationMs;
        if (isError) {
          match.phase.hasError = true;
        }
        match.phase.hasRunning = match.phase.entries.some(
          (entry) => entry.kind === "tool" && !entry.result
        );
      }
    }
  }

  return { phases, totalToolCalls, totalPythonCalls };
}

function splitRuns(entries: TraceEntry[]): Array<
  | { type: "trace"; items: Array<ReasoningTraceItem | ToolTraceItem> }
  | { type: "assistant"; item: AssistantTraceItem }
> {
  const blocks: Array<
    | { type: "trace"; items: Array<ReasoningTraceItem | ToolTraceItem> }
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

function PythonCodeBlock({
  code,
  title,
}: {
  code: string;
  title: string;
}) {
  const lines = useHighlightedCode(code, "python");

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

function describeToolRow(tool: ToolTraceItem): {
  title: string;
  description?: string;
  status?: "running" | "error";
} {
  const inputObj = asRecord(tool.input);
  const outputObj = asRecord(tool.result?.output);
  const running = !tool.result;

  if (tool.toolName === "run_python") {
    const scriptName =
      typeof inputObj?.scriptName === "string" && inputObj.scriptName.trim()
        ? inputObj.scriptName.trim()
        : "script";
    if (running) {
      return {
        title: `正在运行 Python：${scriptName}`,
        status: "running",
      };
    }
    const exitCode = outputObj?.exitCode;
    const timedOut = Boolean(outputObj?.timedOut);
    const isError =
      !tool.result?.success ||
      (typeof exitCode === "number" && exitCode !== 0) ||
      timedOut;
    return {
      title: `运行 Python：${scriptName}`,
      description: `${formatDuration(tool.result?.durationMs ?? 0)} · exit ${String(
        exitCode ?? "-"
      )}${timedOut ? " (超时)" : ""}`,
      status: isError ? "error" : undefined,
    };
  }

  if (tool.toolName === "inspect_image") {
    const rel =
      typeof inputObj?.relativePath === "string"
        ? inputObj.relativePath
        : "图像";
    if (running) {
      return {
        title: `正在查看图像：${rel}`,
        status: "running",
      };
    }
    return {
      title: `查看图像：${rel}`,
      description: formatDuration(tool.result?.durationMs ?? 0),
      status: tool.result?.success ? undefined : "error",
    };
  }

  if (tool.toolName === "list_workspace_files") {
    if (running) {
      return { title: "正在盘点工作区文件", status: "running" };
    }
    const totalFiles =
      typeof outputObj?.totalFiles === "number"
        ? `${outputObj.totalFiles} 个文件`
        : undefined;
    return {
      title: "盘点工作区文件",
      description: [totalFiles, formatDuration(tool.result?.durationMs ?? 0)]
        .filter(Boolean)
        .join(" · "),
      status: tool.result?.success ? undefined : "error",
    };
  }

  if (tool.toolName === "read_text_file") {
    const rel =
      typeof inputObj?.relativePath === "string"
        ? inputObj.relativePath
        : "文本文件";
    if (running) {
      return { title: `正在读取文件：${rel}`, status: "running" };
    }
    const lines =
      typeof outputObj?.returnedLines === "number"
        ? `${outputObj.returnedLines} 行`
        : undefined;
    return {
      title: `读取文本：${rel}`,
      description: [lines, formatDuration(tool.result?.durationMs ?? 0)]
        .filter(Boolean)
        .join(" · "),
      status: tool.result?.success ? undefined : "error",
    };
  }

  if (tool.toolName === "save_report") {
    if (running) {
      return { title: "正在生成并保存 HTML 审查报告", status: "running" };
    }
    const bytes =
      typeof outputObj?.reportBytes === "number"
        ? formatBytes(outputObj.reportBytes)
        : undefined;
    return {
      title: "保存 HTML 审查报告",
      description: [bytes, formatDuration(tool.result?.durationMs ?? 0)]
        .filter(Boolean)
        .join(" · "),
      status: tool.result?.success ? undefined : "error",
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

function ToolTraceRow({ tool }: { tool: ToolTraceItem }) {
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

  // Per shadcn chat.md: a tool row is a bare TraceLine until its output arrives.
  if (!tool.result) {
    return line;
  }

  const renderDetails = () => {
    if (tool.toolName === "run_python") {
      const code = typeof inputObj?.code === "string" ? inputObj.code : "";
      const savedScript =
        typeof outputObj?.savedScript === "string"
          ? outputObj.savedScript
          : "script.py";
      const stdout =
        typeof outputObj?.stdout === "string" ? outputObj.stdout.trim() : "";
      const stderr =
        typeof outputObj?.stderr === "string" ? outputObj.stderr.trim() : "";

      return (
        <div className="flex flex-col gap-2">
          {code && <PythonCodeBlock code={code} title={savedScript} />}
          {stdout && (
            <CodeBlock size="sm">
              <CodeBlockHeader>
                <CodeBlockTitle>标准输出 (stdout)</CodeBlockTitle>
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
                <CodeBlockTitle>错误输出 (stderr)</CodeBlockTitle>
                <CodeBlockActions>
                  <CodeBlockCopyButton value={stderr} />
                </CodeBlockActions>
              </CodeBlockHeader>
              <CodeBlockContent wrap className="max-h-48">
                {stderr}
              </CodeBlockContent>
            </CodeBlock>
          )}
          {!stdout && !stderr && (
            <CodeBlock size="sm">
              <CodeBlockContent wrap className="max-h-32">
                {`执行完成（exit ${String(outputObj?.exitCode ?? 0)}，无标准输出）`}
              </CodeBlockContent>
            </CodeBlock>
          )}
        </div>
      );
    }

    if (tool.toolName === "inspect_image") {
      const question =
        typeof inputObj?.question === "string" ? inputObj.question : "";
      const analysis =
        typeof outputObj?.analysis === "string"
          ? outputObj.analysis
          : typeof outputObj?.message === "string"
            ? outputObj.message
            : JSON.stringify(tool.result?.output ?? null, null, 2);
      const combined = question
        ? `核查问题：${question}\n\n视觉分析结论：\n${analysis}`
        : analysis;
      return (
        <CodeBlock size="sm" variant={tool.result?.success ? "default" : "destructive"}>
          <CodeBlockHeader>
            <CodeBlockTitle>图像分析结果</CodeBlockTitle>
            <CodeBlockActions>
              <CodeBlockCopyButton value={combined} />
            </CodeBlockActions>
          </CodeBlockHeader>
          <CodeBlockContent wrap className="max-h-64">
            {combined}
          </CodeBlockContent>
        </CodeBlock>
      );
    }

    const jsonText = JSON.stringify(
      { input: tool.input, output: tool.result?.output ?? null },
      null,
      2
    );

    return (
      <CodeBlock size="sm" variant={tool.result?.success ? "default" : "destructive"}>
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

  return (
    <TraceCollapsible>
      <TraceCollapsibleTrigger>{line}</TraceCollapsibleTrigger>
      <TraceCollapsibleContent>{renderDetails()}</TraceCollapsibleContent>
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
  const { phases, totalToolCalls, totalPythonCalls } = React.useMemo(
    () => buildPhaseGroups(events),
    [events]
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

  return (
    <div className="flex flex-col overflow-hidden rounded-2xl border bg-card">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b bg-muted/30 px-4 py-2.5">
        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <span className="font-medium text-foreground">执行链追踪</span>
          <Badge variant="outline">{phases.length} 个阶段</Badge>
          <Badge variant="outline">{totalToolCalls} 次工具调用</Badge>
          {totalPythonCalls > 0 && (
            <Badge variant="secondary">{totalPythonCalls} 次 Python</Badge>
          )}
        </div>

        {phases.length > 0 && (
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
        )}
      </div>

      <MessageScrollerProvider autoScroll>
        <MessageScroller className="h-[68vh] min-h-80">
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
                        <TraceTitle>工作区输入材料</TraceTitle>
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

              {phases.length === 0 ? (
                <MessageScrollerItem messageId="waiting">
                  <Trace>
                    <TraceLine status="running">
                      <TraceIcon>
                        <TerminalIcon />
                      </TraceIcon>
                      <TraceTitle>
                        等待 AI Agent 启动工作区分析…
                      </TraceTitle>
                    </TraceLine>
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
                                {summaryParts.join(" · ") || phase.latestMessage}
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
                                          <TraceCollapsible key={item.id}>
                                            <TraceCollapsibleTrigger>
                                              <TraceLine>
                                                <TraceIcon>
                                                  <BrainIcon />
                                                </TraceIcon>
                                                <TraceTitle>思考过程</TraceTitle>
                                                <TraceDescription>
                                                  {item.text.length} 字
                                                </TraceDescription>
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

                                      return (
                                        <ToolTraceRow
                                          key={item.id}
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
