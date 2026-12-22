import fs from "node:fs/promises";
import path from "node:path";
import { generateText, Output, type LanguageModel } from "ai";

import { TurnDiffTracker } from "@/lib/agent/diff-tracker";
import { getAgentMaxDepth } from "@/lib/config/env";
import {
  createModelForProfile,
  resolveReasoningOption,
} from "@/lib/agent/provider";
import {
  detectSandboxCapabilities,
  lockWorkspaceEvidenceReadOnly,
} from "@/lib/agent/sandbox";
import { runCodexTurnLoop } from "@/lib/agent/turn-loop";
import { UnifiedExecProcessManager } from "@/lib/agent/unified-exec";
import {
  renderHtmlReport,
  resolveEmbeddedReportImages,
} from "@/lib/report/render-html";
import {
  deriveReportSummary,
  ReportDataSchema,
  type ReportData,
} from "@/lib/report/schema";
import {
  clearTaskAbortReason,
  getTaskAbortReason,
  registerRunningTask,
  unregisterRunningTask,
} from "@/lib/storage/event-bus";
import type { TaskMeta, TaskStage } from "@/lib/storage/types";
import {
  appendTaskEvent,
  getTaskDir,
  readTaskEvents,
  readTaskMeta,
  updateTaskMeta,
} from "@/lib/storage/workspace";

async function tryAdoptDraftReportFromWorkDir(
  taskDir: string
): Promise<ReportData | null> {
  const candidates = [
    path.join(taskDir, "work", "report-data.json"),
    path.join(taskDir, "report-data.json"),
  ];
  for (const filePath of candidates) {
    try {
      const raw = await fs.readFile(/*turbopackIgnore: true*/ filePath, "utf-8");
      const parsed = JSON.parse(raw) as unknown;
      const checked = ReportDataSchema.safeParse(parsed);
      if (checked.success) {
        return checked.data;
      }
    } catch {
      // Try next candidate.
    }
  }
  return null;
}

async function ensureFallbackReport(params: {
  taskId: string;
  taskDir: string;
  model: LanguageModel;
  meta: TaskMeta;
  finalAssistantText: string;
  abortSignal: AbortSignal;
}): Promise<void> {
  // First check whether the agent already wrote a valid `work/report-data.json` before running out of steps.
  let reportData: ReportData | null = await tryAdoptDraftReportFromWorkDir(
    params.taskDir
  );

  if (!reportData) {
    const events = await readTaskEvents(params.taskId);
    const traceLines = events
      .filter((e) => e.type === "assistant_text" || e.type === "tool_result")
      .slice(-24)
      .map((e) => {
        if (e.type === "assistant_text") {
          const actor = e.agentNickname
            ? `子智能体 ${e.agentNickname} · 步骤 ${e.step}`
            : `主智能体 · 步骤 ${e.step}`;
          return `[${actor} 分析]\n${e.text.slice(0, 1400)}`;
        }
        if (e.type === "tool_result") {
          const actor = e.agentNickname ? ` (${e.agentNickname})` : "";
          return `[工具 ${e.toolName}${actor} (${
            e.success ? "成功" : "失败"
          })]\n${JSON.stringify(e.output).slice(0, 1200)}`;
        }
        return "";
      })
      .join("\n\n");

    let draftRawSnippet = "";
    try {
      const draftRaw = await fs.readFile(
        path.join(params.taskDir, "work", "report-data.json"),
        "utf-8"
      );
      draftRawSnippet = `\n\n## 工作区未完成草稿 work/report-data.json\n${draftRaw.slice(
        0,
        12_000
      )}`;
    } catch {
      // No partial draft file.
    }

    try {
      const synthesis = await generateText({
        model: params.model,
        abortSignal: params.abortSignal,
        output: Output.object({
          schema: ReportDataSchema,
        }),
        prompt: `你刚才对科研论文与原始数据进行了核查，但尚未成功通过 publish_report 发布报告。请基于以下执行记录、工作区草稿与最终分析文本，整理成完整的结构化审查报告 JSON（严格遵守 schema，使用简体中文，绝不可编造未在日志中出现的数值）：

${
  params.finalAssistantText
    ? `## 最终分析结论\n${params.finalAssistantText}\n\n`
    : ""
}## 执行轨迹摘录
${traceLines}${draftRawSnippet}`,
      });
      reportData = synthesis.output;
    } catch {
      reportData = {
        title: `SciProof 科研材料审查报告 (${params.meta.id})`,
        riskLevel: "medium",
        executiveSummary:
          params.finalAssistantText ||
          "智能体已完成工作区核查，但未能以结构化工具提交完整报告，以下为自动归档结果，请结合执行轨迹查看详情。",
        manuscriptOverview: {
          filesAnalyzed: params.meta.files.map((f) => f.relativePath),
          tablesChecked: 0,
          figuresChecked: params.meta.files.filter(
            (f) => f.category === "figure"
          ).length,
          spreadsheetsChecked: params.meta.files.filter(
            (f) => f.category === "data"
          ).length,
        },
        verificationMatrix: [],
        issues: [],
        imageAudit: [],
        embeddedFigures: [],
        ...(params.meta.hasJournalGuidelines
          ? {
              journalCompliance: {
                targetGuidelinesSummary:
                  "用户提供了期刊投稿要求（guidelines.txt）",
                overallStatus: "minor_revisions" as const,
                items: [
                  {
                    requirement: "完整投稿规范逐条核对",
                    category: "综合",
                    status: "manual_check" as const,
                    currentManuscriptState:
                      params.finalAssistantText.slice(0, 500) ||
                      "请查看执行轨迹中的分析记录",
                    suggestion: "建议结合执行轨迹标签页中的代码核查输出逐条确认。",
                  },
                ],
              },
            }
          : {}),
        methodologyNotes:
          "本次报告由自动兜底汇总机制生成，完整代码运行日志与中间产物可在任务详情页的“Agent 执行轨迹”标签中查看。",
      };
    }
  }

  const resolvedImages = await resolveEmbeddedReportImages(
    params.taskDir,
    reportData
  );

  const html = renderHtmlReport(reportData, {
    taskId: params.meta.id,
    createdAt: params.meta.createdAt,
    expiresAt: params.meta.expiresAt,
    modelLabel: params.meta.modelLabel,
    modelName: params.meta.modelName,
    thinkingLevel: params.meta.thinkingLevel,
    files: params.meta.files,
    resolvedImages,
  });

  await fs.writeFile(
    path.join(params.taskDir, "report-data.json"),
    JSON.stringify(reportData, null, 2),
    "utf-8"
  );
  await fs.writeFile(path.join(params.taskDir, "report.html"), html, "utf-8");

  const summary = deriveReportSummary(reportData);
  await updateTaskMeta(params.taskId, {
    reportReady: true,
    reportSummary: summary,
  });
  await appendTaskEvent(params.taskId, {
    type: "report_ready",
    summary,
  });
}

async function finalizeCancelledTask(taskId: string): Promise<void> {
  const latest = await readTaskMeta(taskId);
  if (!latest || latest.status === "cancelled") {
    return;
  }
  const message = "审查任务已由用户手动取消。";
  await updateTaskMeta(taskId, {
    status: "cancelled",
    stageMessage: message,
    queuePosition: undefined,
    queueAhead: undefined,
  }).catch(() => {});
  await appendTaskEvent(taskId, {
    type: "status",
    status: "cancelled",
    stage: latest.stage,
    message,
  }).catch(() => {});
}

export async function startTaskExecution(taskId: string): Promise<void> {
  const preAbortReason = getTaskAbortReason(taskId);
  if (preAbortReason === "deleted") {
    clearTaskAbortReason(taskId);
    return;
  }
  if (preAbortReason === "cancelled") {
    await finalizeCancelledTask(taskId);
    clearTaskAbortReason(taskId);
    return;
  }

  const controller = new AbortController();
  registerRunningTask(taskId, controller);

  if (controller.signal.aborted) {
    const reason = getTaskAbortReason(taskId);
    if (reason === "cancelled") {
      await finalizeCancelledTask(taskId);
    }
    unregisterRunningTask(taskId);
    clearTaskAbortReason(taskId);
    return;
  }

  let execManager: UnifiedExecProcessManager | null = null;

  try {
    const meta = await readTaskMeta(taskId);
    if (!meta) return;

    const taskDir = getTaskDir(taskId);
    await lockWorkspaceEvidenceReadOnly(taskDir);

    const sandboxCaps = detectSandboxCapabilities();
    const { model } = createModelForProfile(meta.modelProfile);
    const reasoning = resolveReasoningOption(meta.thinkingLevel);

    execManager = new UnifiedExecProcessManager(taskDir);
    const diffTracker = new TurnDiffTracker();

    const sandboxLabel =
      sandboxCaps.mode === "bwrap-isolated"
        ? "bwrap 断网只读沙箱"
        : sandboxCaps.mode === "bwrap-fs-only"
          ? "bwrap 文件系统只读沙箱"
          : "只读证据锁沙箱";

    await updateTaskMeta(taskId, {
      status: "running",
      stage: "inspect",
      sandboxMode: sandboxCaps.mode,
      stageMessage: `正在连接 ${meta.modelLabel} (${meta.modelName}) 启动审查沙箱…`,
      queuePosition: undefined,
      queueAhead: undefined,
    });

    const fastMode = Boolean(meta.fastMode) && getAgentMaxDepth() > 0;
    const maxDepth = fastMode ? getAgentMaxDepth() : 0;
    const modeLabel = fastMode ? "Fast 模式（并行子 Agent）" : "标准模式（单 Agent）";

    await appendTaskEvent(taskId, {
      type: "status",
      status: "running",
      stage: "inspect",
      message: `已启动审查引擎（${meta.modelLabel} · ${meta.modelName} · Thinking: ${meta.thinkingLevel} · ${modeLabel} · ${sandboxLabel}）`,
    });

    const outcome = await runCodexTurnLoop({
      taskId,
      taskDir,
      meta,
      model,
      reasoning,
      execManager,
      diffTracker,
      abortSignal: controller.signal,
      maxDepth,
    });

    if (controller.signal.aborted) {
      if (getTaskAbortReason(taskId) === "cancelled") {
        await finalizeCancelledTask(taskId);
      }
      return;
    }

    if (!outcome.reportPublished) {
      const refreshedMeta = (await readTaskMeta(taskId)) ?? meta;
      await appendTaskEvent(taskId, {
        type: "status",
        status: "running",
        stage: "reporting",
        message: "正在校验并组装最终独立 HTML 审查报告…",
      });
      await ensureFallbackReport({
        taskId,
        taskDir,
        model,
        meta: refreshedMeta,
        finalAssistantText: outcome.finalText,
        abortSignal: controller.signal,
      });
    }

    if (controller.signal.aborted) {
      if (getTaskAbortReason(taskId) === "cancelled") {
        await finalizeCancelledTask(taskId);
      }
      return;
    }

    // Mark all remaining plan steps completed on clean finish if a plan exists.
    const latestMeta = await readTaskMeta(taskId);
    const completedPlan = latestMeta?.plan
      ? {
          ...latestMeta.plan,
          steps: latestMeta.plan.steps.map((s) => ({
            ...s,
            status: "completed" as const,
          })),
          updatedAt: new Date().toISOString(),
        }
      : undefined;

    await updateTaskMeta(taskId, {
      status: "completed",
      stage: "done" as TaskStage,
      stageMessage: "审查完成，独立 HTML 报告已就绪，可在线预览或下载。",
      ...(completedPlan ? { plan: completedPlan } : {}),
    });
    await appendTaskEvent(taskId, {
      type: "status",
      status: "completed",
      stage: "done",
      message: "全部审查流程已完成。",
    });
  } catch (err) {
    if (controller.signal.aborted) {
      if (getTaskAbortReason(taskId) === "cancelled") {
        await finalizeCancelledTask(taskId);
      }
      return;
    }
    const message = err instanceof Error ? err.message : String(err);
    await updateTaskMeta(taskId, {
      status: "failed",
      stage: "error",
      stageMessage: `审查失败：${message}`,
      error: message,
    }).catch(() => {});
    await appendTaskEvent(taskId, {
      type: "error",
      message,
    }).catch(() => {});
    await appendTaskEvent(taskId, {
      type: "status",
      status: "failed",
      stage: "error",
      message: `任务异常中止：${message}`,
    }).catch(() => {});
  } finally {
    execManager?.disposeAll();
    unregisterRunningTask(taskId);
    clearTaskAbortReason(taskId);
  }
}
