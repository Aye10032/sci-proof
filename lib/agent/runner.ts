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

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asNonEmptyString(value: unknown, fallback = ""): string {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed || fallback;
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  return fallback;
}

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((item) => (typeof item === "string" ? item.trim() : ""))
    .filter(Boolean);
}

function asNonNegativeInt(value: unknown, fallback = 0): number {
  const num =
    typeof value === "number"
      ? value
      : typeof value === "string"
        ? Number.parseInt(value, 10)
        : NaN;
  if (!Number.isFinite(num) || num < 0) return fallback;
  return Math.floor(num);
}

function normalizeEnum<T extends string>(
  value: unknown,
  allowed: readonly T[],
  fallback: T
): T {
  if (typeof value === "string") {
    const lower = value.trim().toLowerCase() as T;
    if (allowed.includes(lower)) return lower;
  }
  return fallback;
}

export function extractJsonObjectFromText(text: string): unknown | null {
  const stripped = text.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
  if (!stripped) return null;

  const fencedMatches = stripped.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi);
  for (const match of fencedMatches) {
    const candidate = match[1]?.trim();
    if (!candidate) continue;
    try {
      const parsed = JSON.parse(candidate) as unknown;
      if (isPlainObject(parsed)) return parsed;
    } catch {
      // Try next block.
    }
  }

  const firstBrace = stripped.indexOf("{");
  const lastBrace = stripped.lastIndexOf("}");
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    try {
      const parsed = JSON.parse(
        stripped.slice(firstBrace, lastBrace + 1)
      ) as unknown;
      if (isPlainObject(parsed)) return parsed;
    } catch {
      return null;
    }
  }
  return null;
}

export function coerceDraftReportData(
  raw: unknown,
  meta: Pick<TaskMeta, "id" | "files">
): ReportData | null {
  const direct = ReportDataSchema.safeParse(raw);
  if (direct.success) {
    return direct.data;
  }

  if (!isPlainObject(raw)) {
    return null;
  }

  const parsedChecklist = Array.isArray(raw.checklist)
    ? raw.checklist
        .filter(isPlainObject)
        .map((item, idx) => ({
          id: asNonEmptyString(item.id, `check_${idx + 1}`),
          name: asNonEmptyString(item.name, `检查项 ${idx + 1}`),
          status: normalizeEnum(
            item.status,
            ["pass", "warning", "fail", "not_applicable"] as const,
            "not_applicable"
          ),
          summary: asNonEmptyString(item.summary, "详见报告内容。"),
          ...(item.issueCount !== undefined
            ? { issueCount: asNonNegativeInt(item.issueCount, 0) }
            : {}),
        }))
    : [];

  const firstNonPassChecklistId = parsedChecklist.find(
    (item) => item.status === "fail" || item.status === "warning"
  )?.id;

  const verificationMatrix = Array.isArray(raw.verificationMatrix)
    ? raw.verificationMatrix
        .filter(isPlainObject)
        .filter((row) => String(row.status ?? "").trim().toLowerCase() !== "match")
        .map((row) => ({
          item: asNonEmptyString(row.item, "未命名核查项"),
          manuscriptClaim: asNonEmptyString(row.manuscriptClaim, "未提供"),
          rawDataResult: asNonEmptyString(row.rawDataResult, "未提供"),
          status: normalizeEnum(
            row.status,
            ["mismatch", "suspicious", "unverifiable"] as const,
            "unverifiable"
          ),
          sourceFiles: asStringArray(row.sourceFiles),
          notes: asNonEmptyString(row.notes, ""),
        }))
    : [];

  const defaultIssueChecklistId =
    firstNonPassChecklistId || "text_data_consistency";

  const issues = Array.isArray(raw.issues)
    ? raw.issues
        .filter(isPlainObject)
        .map((issue, idx) => ({
          id: asNonEmptyString(
            issue.id,
            `ISSUE-${String(idx + 1).padStart(2, "0")}`
          ),
          title: asNonEmptyString(issue.title, `待复核问题 ${idx + 1}`),
          category: asNonEmptyString(issue.category, "数据核查"),
          checklistId: asNonEmptyString(
            issue.checklistId,
            defaultIssueChecklistId
          ),
          severity: normalizeEnum(
            issue.severity,
            ["critical", "high", "medium", "low"] as const,
            "medium"
          ),
          description: asNonEmptyString(issue.description, "详见执行证据。"),
          manuscriptLocation: asNonEmptyString(
            issue.manuscriptLocation,
            "待核对"
          ),
          rawDataLocation: asNonEmptyString(issue.rawDataLocation, "待核对"),
          evidence: asNonEmptyString(issue.evidence, "详见执行轨迹日志。"),
          ...(typeof issue.recomputationCode === "string" &&
          issue.recomputationCode.trim()
            ? { recomputationCode: issue.recomputationCode }
            : {}),
          figurePaths: asStringArray(issue.figurePaths),
          recommendation: asNonEmptyString(
            issue.recommendation,
            "请结合原始数据复核。"
          ),
        }))
    : [];

  const imageAudit = Array.isArray(raw.imageAudit)
    ? raw.imageAudit
        .filter(isPlainObject)
        .filter((img) => String(img.status ?? "").trim().toLowerCase() !== "pass")
        .map((img) => ({
          file: asNonEmptyString(img.file, "未命名图像"),
          method: asNonEmptyString(img.method, "综合核查"),
          status: normalizeEnum(
            img.status,
            ["warning", "issue"] as const,
            "warning"
          ),
          findings: asNonEmptyString(img.findings, "详见执行轨迹日志。"),
          ...(typeof img.figurePath === "string" && img.figurePath.trim()
            ? { figurePath: img.figurePath.trim() }
            : {}),
        }))
    : [];

  const embeddedFigures = Array.isArray(raw.embeddedFigures)
    ? raw.embeddedFigures
        .filter(isPlainObject)
        .map((fig) => ({
          title: asNonEmptyString(fig.title, "核查对比图"),
          path: asNonEmptyString(fig.path, ""),
          caption: asNonEmptyString(fig.caption, ""),
        }))
        .filter((fig) => fig.path.length > 0)
    : [];

  const journalCompliance = isPlainObject(raw.journalCompliance)
    ? {
        targetGuidelinesSummary: asNonEmptyString(
          raw.journalCompliance.targetGuidelinesSummary,
          "用户提供的期刊投稿要求"
        ),
        overallStatus: normalizeEnum(
          raw.journalCompliance.overallStatus,
          ["compliant", "minor_revisions", "major_revisions"] as const,
          "minor_revisions"
        ),
        items: Array.isArray(raw.journalCompliance.items)
          ? raw.journalCompliance.items
              .filter(isPlainObject)
              .filter(
                (item) => String(item.status ?? "").trim().toLowerCase() !== "pass"
              )
              .map((item) => ({
                requirement: asNonEmptyString(item.requirement, "投稿规范条目"),
                category: asNonEmptyString(item.category, "综合"),
                status: normalizeEnum(
                  item.status,
                  ["warning", "fail", "manual_check"] as const,
                  "manual_check"
                ),
                currentManuscriptState: asNonEmptyString(
                  item.currentManuscriptState,
                  "请结合执行轨迹确认"
                ),
                suggestion: asNonEmptyString(
                  item.suggestion,
                  "请对照期刊要求人工复核"
                ),
              }))
          : [],
      }
    : undefined;

  const rawSummary = asNonEmptyString(raw.executiveSummary, "");
  const hasStructuredItems =
    parsedChecklist.length > 0 ||
    verificationMatrix.length > 0 ||
    issues.length > 0 ||
    imageAudit.length > 0 ||
    Boolean(journalCompliance);

  if (!rawSummary && !hasStructuredItems) {
    return null;
  }

  const derivedRiskLevel = issues.some((i) => i.severity === "critical")
    ? "critical"
    : issues.some((i) => i.severity === "high")
      ? "high"
      : issues.some((i) => i.severity === "medium")
        ? "medium"
        : "low";

  const checklist =
    parsedChecklist.length > 0
      ? parsedChecklist
      : [
          {
            id: "text_data_consistency",
            name: "综合数据与完整性审查",
            status: issues.length > 0 ? ("fail" as const) : ("warning" as const),
            summary:
              rawSummary || "报告草稿未提供完整审查清单，请结合下方异常明细核查。",
            issueCount: issues.length,
          },
        ];

  const rawOverview = isPlainObject(raw.manuscriptOverview)
    ? raw.manuscriptOverview
    : {};
  const filesAnalyzed = asStringArray(rawOverview.filesAnalyzed);

  const normalized = {
    title: asNonEmptyString(raw.title, `SciProof 科研材料审查报告 (${meta.id})`),
    riskLevel: normalizeEnum(
      raw.riskLevel,
      ["low", "medium", "high", "critical"] as const,
      derivedRiskLevel
    ),
    executiveSummary:
      rawSummary || "已基于工作区核查结果整理出结构化审查条目，详见下方明细。",
    checklist,
    manuscriptOverview: {
      filesAnalyzed:
        filesAnalyzed.length > 0
          ? filesAnalyzed
          : meta.files.map((f) => f.relativePath),
      ...(rawOverview.wordCountEstimate !== undefined
        ? {
            wordCountEstimate: asNonNegativeInt(rawOverview.wordCountEstimate),
          }
        : {}),
      tablesChecked: asNonNegativeInt(rawOverview.tablesChecked, 0),
      figuresChecked: asNonNegativeInt(
        rawOverview.figuresChecked,
        meta.files.filter((f) => f.category === "figure").length
      ),
      spreadsheetsChecked: asNonNegativeInt(
        rawOverview.spreadsheetsChecked,
        meta.files.filter((f) => f.category === "data").length
      ),
    },
    verificationMatrix,
    issues,
    imageAudit,
    embeddedFigures,
    ...(journalCompliance ? { journalCompliance } : {}),
    methodologyNotes: asNonEmptyString(
      raw.methodologyNotes,
      "本次审查基于上传的工作区原始材料通过 Python 自动化重算、图像哈希比对及文本交叉核验完成。"
    ),
  };

  const checked = ReportDataSchema.safeParse(normalized);
  return checked.success ? checked.data : null;
}

async function tryAdoptDraftReportFromWorkDir(
  taskDir: string,
  meta: TaskMeta
): Promise<ReportData | null> {
  const candidates = [
    path.join(taskDir, "work", "report-data.json"),
    path.join(taskDir, "report-data.json"),
  ];
  for (const filePath of candidates) {
    try {
      const raw = await fs.readFile(/*turbopackIgnore: true*/ filePath, "utf-8");
      const parsed = JSON.parse(raw) as unknown;
      const checked = coerceDraftReportData(parsed, meta);
      if (checked) {
        return checked;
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
}): Promise<boolean> {
  // First check whether the agent already wrote a usable `work/report-data.json`.
  let reportData: ReportData | null = await tryAdoptDraftReportFromWorkDir(
    params.taskDir,
    params.meta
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

    const synthesisPrompt = `你刚才对科研论文与原始数据进行了核查，但尚未成功通过 publish_report 发布报告。请基于以下执行记录、工作区草稿与最终分析文本，整理成完整的结构化审查报告 JSON（严格遵守 schema，使用简体中文，绝不可编造未在日志中出现的数值）：

要求：
1. 必须填写置顶 \`checklist\` 数组（覆盖 data_reuse、randomness、text_data_consistency、statistical_validity、formula_integrity、figure_text_consistency、image_duplication、data_traceability${
      params.meta.hasJournalGuidelines ? "、journal_compliance" : ""
    }，每项含 id, name, status ["pass"|"warning"|"fail"|"not_applicable"], summary, issueCount）。
2. 通过项与不适用项只在 \`checklist\` 给出一句话结论；\`verificationMatrix\` 仅保留 mismatch/suspicious/unverifiable，\`imageAudit\` 仅保留 warning/issue${
      params.meta.hasJournalGuidelines
        ? "，`journalCompliance.items` 仅保留 warning/fail/manual_check"
        : ""
    }，严禁把一致/通过项写入明细数组。
3. 每条 issue 请填写对应的 \`checklistId\`，并保证 \`description\` 与 \`evidence\` 不完全重复。

${
  params.finalAssistantText
    ? `## 最终分析结论\n${params.finalAssistantText}\n\n`
    : ""
}## 执行轨迹摘录
${traceLines}${draftRawSnippet}`;

    try {
      const synthesis = await generateText({
        model: params.model,
        abortSignal: params.abortSignal,
        output: Output.object({
          schema: ReportDataSchema,
        }),
        prompt: synthesisPrompt,
      });
      reportData = coerceDraftReportData(synthesis.output, params.meta);
    } catch {
      // Fallback to plain JSON text generation for local models without strict json_schema support.
      try {
        const plain = await generateText({
          model: params.model,
          abortSignal: params.abortSignal,
          prompt: `${synthesisPrompt}

请**仅输出一个合法的 JSON 对象**（不要输出解释性文字），包含字段：
title, riskLevel ("low"|"medium"|"high"|"critical"), executiveSummary, checklist (Array<{ id, name, status, summary, issueCount? }>), manuscriptOverview ({ filesAnalyzed, tablesChecked, figuresChecked, spreadsheetsChecked }), verificationMatrix (仅 mismatch/suspicious/unverifiable), issues (含 checklistId), imageAudit (仅 warning/issue), embeddedFigures${
            params.meta.hasJournalGuidelines
              ? ", journalCompliance (items 仅 warning/fail/manual_check)"
              : ""
          }, methodologyNotes。`,
        });
        const extracted = extractJsonObjectFromText(plain.text);
        reportData = coerceDraftReportData(extracted, params.meta);
      } catch {
        reportData = null;
      }
    }
  }

  if (!reportData) {
    return false;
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
  return true;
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
      const fallbackReady = await ensureFallbackReport({
        taskId,
        taskDir,
        model,
        meta: refreshedMeta,
        finalAssistantText: outcome.finalText,
        abortSignal: controller.signal,
      });
      if (!fallbackReady && !controller.signal.aborted) {
        throw new Error(
          "审查流程已结束，但模型未能生成有效的结构化报告数据，请在「Agent 执行轨迹」中查看已产生的分析记录或重试。"
        );
      }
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
