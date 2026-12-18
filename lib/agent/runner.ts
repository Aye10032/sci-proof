import fs from "node:fs/promises";
import path from "node:path";
import {
  generateText,
  isStepCount,
  Output,
  ToolLoopAgent,
  type LanguageModel,
} from "ai";

import { buildInitialPrompt, buildSystemPrompt } from "@/lib/agent/prompts";
import {
  createModelForProfile,
  resolveReasoningOption,
  type ReasoningOption,
} from "@/lib/agent/provider";
import { createAuditTools } from "@/lib/agent/tools";
import { getAgentMaxSteps } from "@/lib/config/env";
import { renderHtmlReport } from "@/lib/report/render-html";
import {
  deriveReportSummary,
  ReportDataSchema,
  type ReportData,
} from "@/lib/report/schema";
import {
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

function isReasoningUnsupportedError(err: unknown): boolean {
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
  return (
    msg.includes("reasoning") ||
    msg.includes("thinking") ||
    msg.includes("effort") ||
    msg.includes("unknown parameter") ||
    msg.includes("unrecognized")
  );
}

function summarizeToolValue(value: unknown, maxLen = 6000): unknown {
  if (typeof value === "string") {
    return value.length > maxLen
      ? `${value.slice(0, maxLen)}\n...[已截断 ${value.length - maxLen} 字符]`
      : value;
  }
  if (Array.isArray(value)) {
    return value.slice(0, 60).map((item) => summarizeToolValue(item, 1500));
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = summarizeToolValue(v, k === "code" || k === "stdout" || k === "stderr" ? 12000 : 3000);
    }
    return out;
  }
  return value;
}

async function ensureFallbackReport(params: {
  taskId: string;
  taskDir: string;
  model: LanguageModel;
  meta: TaskMeta;
  finalAssistantText: string;
  abortSignal: AbortSignal;
}): Promise<void> {
  const events = await readTaskEvents(params.taskId);
  const traceLines = events
    .filter((e) => e.type === "assistant_text" || e.type === "tool_result")
    .slice(-20)
    .map((e) => {
      if (e.type === "assistant_text") {
        return `[步骤 ${e.step} 分析]\n${e.text.slice(0, 1200)}`;
      }
      if (e.type === "tool_result") {
        return `[工具 ${e.toolName} (${e.success ? "成功" : "失败"})]\n${JSON.stringify(e.output).slice(0, 1000)}`;
      }
      return "";
    })
    .join("\n\n");

  let reportData: ReportData | null = null;
  try {
    const synthesis = await generateText({
      model: params.model,
      abortSignal: params.abortSignal,
      output: Output.object({
        schema: ReportDataSchema,
      }),
      prompt: `你刚才对科研论文与原始数据进行了核查，但尚未调用 save_report 工具。请基于以下执行记录与最终分析文本，整理成完整的结构化审查报告 JSON（严格遵守 schema，使用简体中文，不可编造未在日志中出现的数值）：

${params.finalAssistantText ? `## 最终分析结论\n${params.finalAssistantText}\n\n` : ""}
## 执行轨迹摘录
${traceLines}`,
    });
    reportData = synthesis.output;
  } catch {
    reportData = {
      title: `SciProof 科研材料审查报告 (${params.meta.id})`,
      riskLevel: "medium",
      executiveSummary:
        params.finalAssistantText ||
        "AI Agent 已完成工作区分析，但未能以结构化工具格式提交完整明细，以下为自动汇总结果，请结合执行轨迹查看详情。",
      manuscriptOverview: {
        filesAnalyzed: params.meta.files.map((f) => f.relativePath),
        tablesChecked: 0,
        figuresChecked: params.meta.files.filter((f) => f.category === "figure")
          .length,
        spreadsheetsChecked: params.meta.files.filter(
          (f) => f.category === "data"
        ).length,
      },
      verificationMatrix: [],
      issues: [],
      imageAudit: [],
      ...(params.meta.hasJournalGuidelines
        ? {
            journalCompliance: {
              targetGuidelinesSummary: "用户提供了期刊投稿要求（guidelines.txt）",
              overallStatus: "minor_revisions" as const,
              items: [
                {
                  requirement: "完整投稿规范逐条核对",
                  category: "综合",
                  status: "manual_check" as const,
                  currentManuscriptState:
                    params.finalAssistantText.slice(0, 500) ||
                    "请查看执行轨迹中的模型输出详情",
                  suggestion: "建议结合左侧执行轨迹中的分析记录逐条确认。",
                },
              ],
            },
          }
        : {}),
      methodologyNotes:
        "本次报告由自动兜底汇总机制生成，完整代码运行日志与中间输出可在任务详情页的“Agent 执行轨迹”标签中查看。",
    };
  }

  const html = renderHtmlReport(reportData, {
    taskId: params.meta.id,
    createdAt: params.meta.createdAt,
    expiresAt: params.meta.expiresAt,
    modelLabel: params.meta.modelLabel,
    modelName: params.meta.modelName,
    thinkingLevel: params.meta.thinkingLevel,
    files: params.meta.files,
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

async function runAgentLoop(params: {
  taskId: string;
  taskDir: string;
  meta: TaskMeta;
  model: LanguageModel;
  reasoning: ReasoningOption;
  abortSignal: AbortSignal;
}): Promise<{ reportSaved: boolean; finalText: string; stepsDone: number }> {
  let reportSaved = false;
  let stepsDone = 0;
  let activeStep = 1;
  let reasoningBuf = "";
  let textBuf = "";
  let finalText = "";

  const flushReasoning = async (stepNum: number) => {
    const trimmed = reasoningBuf.trim();
    reasoningBuf = "";
    if (!trimmed) return;
    await appendTaskEvent(params.taskId, {
      type: "reasoning",
      step: stepNum,
      text: trimmed,
    });
  };

  const flushText = async (stepNum: number) => {
    const trimmed = textBuf.trim();
    textBuf = "";
    if (!trimmed) return;
    finalText = trimmed;
    await appendTaskEvent(params.taskId, {
      type: "assistant_text",
      step: stepNum,
      text: trimmed,
    });
  };

  const tools = createAuditTools({
    taskId: params.taskId,
    taskDir: params.taskDir,
    model: params.model,
    hasJournalGuidelines: params.meta.hasJournalGuidelines,
    onReportSaved: () => {
      reportSaved = true;
    },
  });

  const agent = new ToolLoopAgent({
    model: params.model,
    instructions: buildSystemPrompt(params.meta.hasJournalGuidelines),
    tools,
    reasoning: params.reasoning,
    stopWhen: isStepCount(getAgentMaxSteps()),
    onStepStart: async ({ stepNumber }) => {
      activeStep = stepNumber + 1;
      await appendTaskEvent(params.taskId, {
        type: "step_start",
        step: activeStep,
      });
    },
    onToolExecutionStart: async ({ toolCall }) => {
      await flushReasoning(activeStep);
      await flushText(activeStep);
      await appendTaskEvent(params.taskId, {
        type: "tool_call",
        step: activeStep,
        toolCallId: toolCall.toolCallId,
        toolName: toolCall.toolName,
        input: summarizeToolValue(toolCall.input),
      });
    },
    onToolExecutionEnd: async ({ toolCall, toolExecutionMs, toolOutput }) => {
      const success = toolOutput.type === "tool-result";
      const rawOut =
        toolOutput.type === "tool-result"
          ? toolOutput.output
          : {
              error:
                toolOutput.error instanceof Error
                  ? toolOutput.error.message
                  : String(toolOutput.error),
            };
      await appendTaskEvent(params.taskId, {
        type: "tool_result",
        step: activeStep,
        toolCallId: toolCall.toolCallId,
        toolName: toolCall.toolName,
        durationMs: Math.round(toolExecutionMs),
        success,
        output: summarizeToolValue(rawOut),
      });
    },
    onStepEnd: async ({ stepNumber }) => {
      stepsDone = stepNumber + 1;
      await flushReasoning(activeStep);
      await flushText(activeStep);
      await updateTaskMeta(params.taskId, {
        stepCount: stepsDone,
      });
    },
  });

  const streamResult = await agent.stream({
    prompt: buildInitialPrompt(params.meta),
    abortSignal: params.abortSignal,
  });

  for await (const part of streamResult.fullStream) {
    if (params.abortSignal.aborted) break;
    switch (part.type) {
      case "reasoning-delta": {
        reasoningBuf += part.text;
        break;
      }
      case "reasoning-end": {
        await flushReasoning(activeStep);
        break;
      }
      case "text-delta": {
        textBuf += part.text;
        break;
      }
      case "text-end": {
        await flushText(activeStep);
        break;
      }
      case "error": {
        throw part.error instanceof Error
          ? part.error
          : new Error(String(part.error));
      }
      default:
        break;
    }
  }

  await flushReasoning(activeStep);
  await flushText(activeStep);

  return { reportSaved, finalText, stepsDone };
}

export async function startTaskExecution(taskId: string): Promise<void> {
  const controller = new AbortController();
  registerRunningTask(taskId, controller);

  try {
    const meta = await readTaskMeta(taskId);
    if (!meta) return;

    const taskDir = getTaskDir(taskId);
    const { model } = createModelForProfile(meta.modelProfile);
    const reasoning = resolveReasoningOption(meta.thinkingLevel);

    await updateTaskMeta(taskId, {
      status: "running",
      stage: "inspect",
      stageMessage: `正在连接 ${meta.modelLabel} (${meta.modelName}) 开始工作区分析…`,
    });
    await appendTaskEvent(taskId, {
      type: "status",
      status: "running",
      stage: "inspect",
      message: `已启动 AI Code Interpreter（${meta.modelLabel} · ${meta.modelName} · Thinking: ${meta.thinkingLevel}）`,
    });

    let outcome: { reportSaved: boolean; finalText: string; stepsDone: number };
    try {
      outcome = await runAgentLoop({
        taskId,
        taskDir,
        meta,
        model,
        reasoning,
        abortSignal: controller.signal,
      });
    } catch (err) {
      const currentMeta = await readTaskMeta(taskId);
      const canFallbackReasoning =
        reasoning !== undefined &&
        (currentMeta?.stepCount ?? 0) === 0 &&
        !currentMeta?.reportReady &&
        isReasoningUnsupportedError(err) &&
        !controller.signal.aborted;

      if (!canFallbackReasoning) {
        throw err;
      }

      await appendTaskEvent(taskId, {
        type: "status",
        status: "running",
        stage: "inspect",
        message:
          "当前模型接口不支持显式 Thinking Level 参数，已自动切换为默认推理模式重试…",
      });

      outcome = await runAgentLoop({
        taskId,
        taskDir,
        meta,
        model,
        reasoning: undefined,
        abortSignal: controller.signal,
      });
    }

    if (controller.signal.aborted) {
      return;
    }

    if (!outcome.reportSaved) {
      const refreshedMeta = (await readTaskMeta(taskId)) ?? meta;
      await appendTaskEvent(taskId, {
        type: "status",
        status: "running",
        stage: "reporting",
        message: "正在整理并生成最终 HTML 审查报告…",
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

    await updateTaskMeta(taskId, {
      status: "completed",
      stage: "done" as TaskStage,
      stageMessage: "审查完成，HTML 报告已就绪，可在线预览或下载。",
    });
    await appendTaskEvent(taskId, {
      type: "status",
      status: "completed",
      stage: "done",
      message: "全部审查流程已完成。",
    });
  } catch (err) {
    if (controller.signal.aborted) {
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
    unregisterRunningTask(taskId);
  }
}
