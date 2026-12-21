import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";

import {
  applyPatchInWorkspace,
  extractInterceptedApplyPatch,
  PatchApplyError,
} from "@/lib/agent/apply-patch";
import type { TurnDiffTracker } from "@/lib/agent/diff-tracker";
import { RespondToModelError } from "@/lib/agent/parallel";
import { defineCoreTool, ToolRouter } from "@/lib/agent/router";
import type { UnifiedExecProcessManager } from "@/lib/agent/unified-exec";
import {
  renderHtmlReport,
  resolveEmbeddedReportImages,
} from "@/lib/report/render-html";
import { deriveReportSummary, ReportDataSchema } from "@/lib/report/schema";
import type { PlanStepItem, TaskStage } from "@/lib/storage/types";
import {
  appendTaskEvent,
  readTaskMeta,
  resolveSafeWorkspacePath,
  updateTaskMeta,
} from "@/lib/storage/workspace";

/**
 * Codex-aligned Core Toolset for Paper Data Auditing & Report Writing.
 *
 * Tools mirrored from `codex-rs/core/src/tools/spec_plan.rs`:
 * 1. `exec_command` (`unified_exec/exec_command.rs`, `shell_spec.rs`)
 * 2. `write_stdin` (`unified_exec/write_stdin.rs`, `shell_spec.rs`)
 * 3. `apply_patch` (`handlers/apply_patch.rs`, `apply_patch.lark`)
 * 4. `view_image` (`handlers/view_image.rs` — direct multimodal context injection)
 * 5. `update_plan` (`handlers/plan.rs`, `plan_spec.rs`)
 * 6. `publish_report` (validates incremental `work/report-data.json` against `ReportDataSchema` & embeds figures into `report.html`)
 */

const MAX_VIEW_IMAGE_BYTES = 8 * 1024 * 1024;

function inferStageFromPlan(
  plan: readonly PlanStepItem[],
  hasJournalGuidelines: boolean
): { stage: TaskStage; activeText: string } {
  const active =
    plan.find((p) => p.status === "in_progress") ??
    plan.find((p) => p.status === "pending") ??
    plan[plan.length - 1];

  const text = active?.step ?? "正在执行核查计划…";
  const lower = text.toLowerCase();

  if (
    lower.includes("报告") ||
    lower.includes("report") ||
    lower.includes("汇总") ||
    lower.includes("定稿")
  ) {
    return { stage: "reporting", activeText: text };
  }
  if (
    hasJournalGuidelines &&
    (lower.includes("期刊") ||
      lower.includes("投稿") ||
      lower.includes("格式") ||
      lower.includes("guideline") ||
      lower.includes("合规") ||
      lower.includes("字数") ||
      lower.includes("引用") ||
      lower.includes("参考文献"))
  ) {
    return { stage: "journal_audit", activeText: text };
  }
  if (
    lower.includes("图") ||
    lower.includes("image") ||
    lower.includes("figure") ||
    lower.includes("哈希") ||
    lower.includes("hash") ||
    lower.includes("视觉") ||
    lower.includes("插图")
  ) {
    return { stage: "figure_audit", activeText: text };
  }
  if (
    lower.includes("重算") ||
    lower.includes("数据") ||
    lower.includes("统计") ||
    lower.includes("表格") ||
    lower.includes("公式") ||
    lower.includes("excel") ||
    lower.includes("csv") ||
    lower.includes("重复") ||
    lower.includes("p值") ||
    lower.includes("均值")
  ) {
    return { stage: "data_audit", activeText: text };
  }
  return { stage: "inspect", activeText: text };
}

export interface CreateCodexToolRouterOptions {
  taskId: string;
  taskDir: string;
  execManager: UnifiedExecProcessManager;
  diffTracker: TurnDiffTracker;
  hasJournalGuidelines: boolean;
  isVisionSupported: () => boolean;
  onReportPublished: () => void;
}

export function createCodexToolRouter(
  opts: CreateCodexToolRouterOptions
): ToolRouter {
  const router = new ToolRouter();

  // 1. `exec_command` — Unified Exec command & interactive PTY/REPL launcher
  router.register(
    defineCoreTool({
      name: "exec_command",
      supportsParallel: true,
      description:
        "Runs a shell or Python command in the isolated workspace sandbox, returning output or a `session_id` for ongoing interaction via `write_stdin`.\n" +
        "- `input/` (and `guidelines.txt`) are read-only; write all scripts, converted files, plots, and `work/report-data.json` inside `work/`.\n" +
        "- Supports both one-shot commands (`rg`, `python3 work/audit.py`, `soffice --headless ...`) and persistent interactive Python REPL sessions (`python3 -i -u`).",
      inputSchema: z.object({
        cmd: z.string().min(1).describe("Shell command to execute."),
        workdir: z
          .string()
          .optional()
          .describe("Working directory relative to workspace root. Defaults to workspace root."),
        tty: z
          .boolean()
          .optional()
          .describe("True allocates a PTY for the command; false or omitted uses plain pipes."),
        yield_time_ms: z
          .number()
          .optional()
          .describe("Wait time in milliseconds before yielding output or returning a running session_id. Defaults to 10000 ms (range 250-30000 ms)."),
        max_output_tokens: z
          .number()
          .optional()
          .describe("Output token budget. Defaults to 10000 tokens."),
        shell: z
          .string()
          .optional()
          .describe("Shell binary to launch. Defaults to /bin/bash."),
        login: z
          .boolean()
          .optional()
          .describe("Request login-shell startup. Omit to inherit."),
      }),
      execute: async (args, ctx) => {
        // Match Codex `intercept_apply_patch`: intercept heredoc `apply_patch <<'EOF'` calls inside `exec_command`.
        const interceptedPatch = extractInterceptedApplyPatch(args.cmd);
        if (interceptedPatch) {
          try {
            const patchRes = await applyPatchInWorkspace(
              opts.taskDir,
              interceptedPatch
            );
            opts.diffTracker.recordPatchFiles(patchRes.files);
            await appendTaskEvent(opts.taskId, {
              type: "patch_applied",
              step: ctx.step,
              toolCallId: ctx.toolCallId,
              files: patchRes.files,
            });
            return {
              modelText: patchRes.summaryText,
              logOutput: {
                interceptedApplyPatch: true,
                summary: patchRes.summaryText,
                files: patchRes.files,
              },
            };
          } catch (err) {
            if (err instanceof PatchApplyError) {
              throw new RespondToModelError(err.message);
            }
            throw err;
          }
        }

        const res = await opts.execManager.execCommand({
          cmd: args.cmd,
          workdir: args.workdir,
          tty: args.tty,
          yieldTimeMs: args.yield_time_ms,
          maxOutputTokens: args.max_output_tokens,
          shell: args.shell,
          login: args.login,
          abortSignal: ctx.abortSignal,
          onOutputDelta: (chunk) => {
            void appendTaskEvent(opts.taskId, {
              type: "exec_output_delta",
              step: ctx.step,
              toolCallId: ctx.toolCallId,
              chunk,
            });
          },
        });

        return {
          modelText: res.modelText,
          success: res.exitCode === undefined || res.exitCode === 0,
          logOutput: {
            chunkId: res.chunkId,
            wallTimeSeconds: res.wallTimeSeconds,
            exitCode: res.exitCode ?? null,
            sessionId: res.sessionId ?? null,
            originalTokenCount: res.originalTokenCount ?? null,
            sandboxMode: res.sandboxMode,
            output: res.logText,
          },
        };
      },
    })
  );

  // 2. `write_stdin` — Interact with or poll a running `exec_command` session (e.g. persistent Python REPL)
  router.register(
    defineCoreTool({
      name: "write_stdin",
      supportsParallel: true,
      description:
        "Writes characters to an existing unified exec session (`session_id` returned by `exec_command`) and returns recent output. Pass empty `chars` to poll a still-running command without writing.",
      inputSchema: z.object({
        session_id: z
          .number()
          .int()
          .describe("Identifier of the running unified exec session."),
        chars: z
          .string()
          .optional()
          .describe("Characters to write to stdin (include trailing '\\n' to submit a line in REPLs). Defaults to empty, which polls without writing."),
        yield_time_ms: z
          .number()
          .optional()
          .describe("Wait before yielding output (250-30000 ms)."),
        max_output_tokens: z
          .number()
          .optional()
          .describe("Output token budget. Defaults to 10000 tokens."),
      }),
      execute: async (args, ctx) => {
        let res;
        try {
          res = await opts.execManager.writeStdin({
            sessionId: args.session_id,
            chars: args.chars,
            yieldTimeMs: args.yield_time_ms,
            maxOutputTokens: args.max_output_tokens,
            abortSignal: ctx.abortSignal,
            onOutputDelta: (chunk) => {
              void appendTaskEvent(opts.taskId, {
                type: "exec_output_delta",
                step: ctx.step,
                toolCallId: ctx.toolCallId,
                chunk,
              });
            },
          });
        } catch (err) {
          throw new RespondToModelError(
            err instanceof Error ? err.message : String(err)
          );
        }

        return {
          modelText: res.modelText,
          success: res.exitCode === undefined || res.exitCode === 0,
          logOutput: {
            chunkId: res.chunkId,
            wallTimeSeconds: res.wallTimeSeconds,
            exitCode: res.exitCode ?? null,
            sessionId: res.sessionId ?? null,
            output: res.logText,
          },
        };
      },
    })
  );

  // 3. `apply_patch` — Codex Patch tool for creating/incrementally updating scripts & `work/report-data.json`
  router.register(
    defineCoreTool({
      name: "apply_patch",
      supportsParallel: false,
      description:
        "Creates, updates, moves, or deletes text files under `work/` using Codex patch format (`*** Begin Patch` ... `*** End Patch`).\n" +
        "Ideal for incrementally writing and refining `work/report-data.json` or reusable Python verification scripts.\n" +
        "Format:\n" +
        "*** Begin Patch\n" +
        "*** Add File: work/example.json\n" +
        "+{\n" +
        '+  "title": "..."\n' +
        "+}\n" +
        "*** Update File: work/example.json\n" +
        "@@\n" +
        '-  "title": "..."\n' +
        '+  "title": "Updated"\n' +
        "*** End Patch",
      inputSchema: z.object({
        patch: z
          .string()
          .min(1)
          .describe("Complete patch text bounded by '*** Begin Patch' and '*** End Patch'."),
      }),
      execute: async ({ patch }, ctx) => {
        try {
          const res = await applyPatchInWorkspace(opts.taskDir, patch);
          opts.diffTracker.recordPatchFiles(res.files);
          await appendTaskEvent(opts.taskId, {
            type: "patch_applied",
            step: ctx.step,
            toolCallId: ctx.toolCallId,
            files: res.files,
          });
          return {
            modelText: res.summaryText,
            logOutput: {
              summary: res.summaryText,
              files: res.files,
            },
          };
        } catch (err) {
          if (err instanceof PatchApplyError) {
            throw new RespondToModelError(err.message);
          }
          throw err;
        }
      },
    })
  );

  // 4. `view_image` — Direct multimodal context attachment (Codex `view_image.rs`)
  router.register(
    defineCoreTool({
      name: "view_image",
      supportsParallel: true,
      description:
        "Attach a local image from the workspace (`input/...` or `work/...`) directly into your conversation context so you can visually inspect axes, bar heights, error bars, gel/blot bands, labels, or comparison plots yourself.",
      inputSchema: z.object({
        path: z
          .string()
          .min(1)
          .describe("Workspace-relative path to an image file (e.g. 'input/fig1.png', 'work/extracted/img1.png', or 'work/plots/compare.png')."),
        detail: z
          .enum(["high", "original"])
          .optional()
          .describe("Optional detail hint: omit or 'high' for resized high-detail inspection; 'original' preserves full resolution up to byte limits."),
      }),
      execute: async ({ path: relPath, detail }, ctx) => {
        if (!opts.isVisionSupported()) {
          throw new RespondToModelError(
            "view_image is not allowed because the current model endpoint does not support image inputs. Use Python (`Pillow`, `imagehash`, `numpy`) via `exec_command` for quantitative image analysis instead."
          );
        }

        let absPath: string;
        try {
          absPath = resolveSafeWorkspacePath(opts.taskDir, relPath);
        } catch (err) {
          throw new RespondToModelError(
            `unable to resolve image path '${relPath}': ${
              err instanceof Error ? err.message : String(err)
            }`
          );
        }

        const st = await fs.stat(absPath).catch(() => null);
        if (!st) {
          throw new RespondToModelError(`unable to locate image at '${relPath}'`);
        }
        if (!st.isFile()) {
          throw new RespondToModelError(`image path '${relPath}' is not a file`);
        }

        // Normalize / resize via Pillow inside Unified Exec so `.tif`/`.tiff`/`.bmp` and huge high-DPI figures
        // always decode cleanly and fit within safe request limits.
        const maxDim = detail === "original" ? 3200 : 1600;
        const hash = crypto
          .createHash("sha1")
          .update(`${relPath}:${st.mtimeMs}:${maxDim}`)
          .digest("hex")
          .slice(0, 12);
        const cacheDir = path.join(opts.taskDir, "work", ".vision_cache");
        await fs.mkdir(cacheDir, { recursive: true });
        const normalizedRel = `work/.vision_cache/${hash}.png`;
        const normalizedAbs = path.join(opts.taskDir, normalizedRel);

        const shellQuote = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;
        const pyCmd = [
          `python3 - ${shellQuote(relPath)} ${shellQuote(normalizedRel)} ${maxDim} <<'PY'`,
          "import json, sys",
          "from PIL import Image",
          "src, dst, max_dim = sys.argv[1], sys.argv[2], int(sys.argv[3])",
          "img = Image.open(src)",
          "orig_w, orig_h = img.size",
          'if img.mode not in ("RGB", "RGBA"):',
          '    img = img.convert("RGB")',
          "if max(orig_w, orig_h) > max_dim:",
          "    img.thumbnail((max_dim, max_dim), Image.Resampling.LANCZOS)",
          'img.save(dst, format="PNG", optimize=True)',
          'print(json.dumps({"width": img.size[0], "height": img.size[1], "origWidth": orig_w, "origHeight": orig_h}))',
          "PY",
        ].join("\n");

        const prepRes = await opts.execManager.execCommand({
          cmd: pyCmd,
          yieldTimeMs: 15_000,
          abortSignal: ctx.abortSignal,
        });

        if (prepRes.exitCode !== 0) {
          throw new RespondToModelError(
            "unable to process image: invalid or unsupported image data"
          );
        }

        let dims: {
          width?: number;
          height?: number;
          origWidth?: number;
          origHeight?: number;
        } = {};
        try {
          const lastLine = prepRes.rawOutput.text
            .trim()
            .split("\n")
            .pop();
          if (lastLine) {
            dims = JSON.parse(lastLine) as typeof dims;
          }
        } catch {
          // Non-fatal metadata parse.
        }

        const fileBytes = await fs.readFile(normalizedAbs);
        if (fileBytes.byteLength > MAX_VIEW_IMAGE_BYTES) {
          throw new RespondToModelError(
            `image '${relPath}' exceeds maximum sanitized image budget (${fileBytes.byteLength} bytes)`
          );
        }

        const normalizedDisplayPath = path
          .relative(opts.taskDir, absPath)
          .replace(/\\/g, "/");

        await appendTaskEvent(opts.taskId, {
          type: "image_view",
          step: ctx.step,
          toolCallId: ctx.toolCallId,
          path: normalizedDisplayPath,
          previewPath: normalizedRel,
          width: dims.origWidth ?? dims.width,
          height: dims.origHeight ?? dims.height,
          mediaType: "image/png",
        });

        const resizeNote =
          dims.origWidth &&
          dims.width &&
          (dims.origWidth !== dims.width || dims.origHeight !== dims.height)
            ? ` (original ${dims.origWidth}x${dims.origHeight}, resized to ${dims.width}x${dims.height})`
            : dims.width && dims.height
              ? ` (${dims.width}x${dims.height})`
              : "";

        return {
          modelText: `Attached image '${normalizedDisplayPath}'${resizeNote} to context.`,
          logOutput: {
            path: normalizedDisplayPath,
            detail: detail ?? "high",
            width: dims.origWidth ?? dims.width,
            height: dims.origHeight ?? dims.height,
            note: `<image data URL omitted: ${fileBytes.byteLength} bytes>`,
          },
          imageAttachment: {
            path: normalizedDisplayPath,
            mediaType: "image/png",
            data: fileBytes,
            width: dims.width,
            height: dims.height,
          },
        };
      },
    })
  );

  // 5. `update_plan` — Exact Codex checklist plan tool (`plan_spec.rs` / `plan.rs`)
  router.register(
    defineCoreTool({
      name: "update_plan",
      supportsParallel: false,
      description:
        "Updates the audit task plan.\n" +
        "Provide an optional explanation and a list of plan items, each with a `step` and `status` (`pending`, `in_progress`, or `completed`).\n" +
        "At most one step can be `in_progress` at a time.",
      inputSchema: z.object({
        explanation: z
          .string()
          .optional()
          .describe("Optional explanation for this plan update or key intermediate discovery."),
        plan: z
          .array(
            z.object({
              step: z.string().min(1).describe("Task step text (in Simplified Chinese)."),
              status: z
                .enum(["pending", "in_progress", "completed"])
                .describe("Step status."),
            })
          )
          .min(1)
          .describe("The ordered list of audit steps."),
      }),
      execute: async ({ explanation, plan }, ctx) => {
        const inProgressCount = plan.filter(
          (item) => item.status === "in_progress"
        ).length;
        if (inProgressCount > 1) {
          throw new RespondToModelError(
            "Invalid plan: at most one step can be 'in_progress' at a time."
          );
        }

        const { stage, activeText } = inferStageFromPlan(
          plan,
          opts.hasJournalGuidelines
        );
        const stageMessage = explanation?.trim() || activeText;

        await updateTaskMeta(opts.taskId, {
          stage,
          stageMessage,
          plan: {
            explanation: explanation?.trim() || undefined,
            steps: plan,
            updatedAt: new Date().toISOString(),
          },
        });

        await appendTaskEvent(opts.taskId, {
          type: "plan_update",
          step: ctx.step,
          explanation: explanation?.trim() || undefined,
          plan,
        });

        await appendTaskEvent(opts.taskId, {
          type: "status",
          status: "running",
          stage,
          message: stageMessage,
        });

        return {
          modelText: "Plan updated",
          logOutput: {
            explanation: explanation ?? null,
            stepsTotal: plan.length,
            completedSteps: plan.filter((s) => s.status === "completed").length,
            plan,
          },
        };
      },
    })
  );

  // 6. `publish_report` — Validates `work/report-data.json` with compiler-grade feedback & renders standalone HTML with embedded charts
  router.register(
    defineCoreTool({
      name: "publish_report",
      supportsParallel: false,
      description:
        "Validates the structured audit report JSON file in `work/` (default `work/report-data.json`) against `ReportDataSchema`, embeds all referenced verification plots/figures as inline Base64 images, and generates the final downloadable `report.html`.\n" +
        "Build or update `work/report-data.json` first using Python (`exec_command`) or `apply_patch`, then call `publish_report`.",
      inputSchema: z.object({
        path: z
          .string()
          .default("work/report-data.json")
          .describe("Workspace-relative path to the structured report JSON file. Defaults to 'work/report-data.json'."),
      }),
      execute: async ({ path: reportRelPath }) => {
        let reportAbsPath: string;
        try {
          reportAbsPath = resolveSafeWorkspacePath(opts.taskDir, reportRelPath);
        } catch (err) {
          throw new RespondToModelError(
            `Invalid report path '${reportRelPath}': ${
              err instanceof Error ? err.message : String(err)
            }`
          );
        }

        let rawJson: string;
        try {
          rawJson = await fs.readFile(reportAbsPath, "utf-8");
        } catch {
          throw new RespondToModelError(
            `Report JSON file not found at '${reportRelPath}'. Write the report JSON to 'work/report-data.json' via Python or 'apply_patch' before calling 'publish_report'.`
          );
        }

        let parsedJson: unknown;
        try {
          parsedJson = JSON.parse(rawJson);
        } catch (err) {
          throw new RespondToModelError(
            `Invalid JSON syntax in '${reportRelPath}': ${
              err instanceof Error ? err.message : String(err)
            }. Fix the JSON syntax (for example via 'apply_patch' or Python 'json.dump') and call 'publish_report' again.`
          );
        }

        const checked = ReportDataSchema.safeParse(parsedJson);
        if (!checked.success) {
          const formattedIssues = checked.error.issues
            .slice(0, 25)
            .map(
              (issue) =>
                `- ${issue.path.join(".") || "<root>"}: ${issue.message}`
            )
            .join("\n");
          throw new RespondToModelError(
            `Report schema validation failed for '${reportRelPath}':\n${formattedIssues}\n\nUpdate '${reportRelPath}' using 'apply_patch' or Python to fix these fields, then call 'publish_report' again.`
          );
        }

        const reportData = checked.data;
        const meta = await readTaskMeta(opts.taskId);
        if (!meta) {
          throw new RespondToModelError("Task metadata not found.");
        }

        const resolvedImages = await resolveEmbeddedReportImages(
          opts.taskDir,
          reportData
        );

        const html = renderHtmlReport(reportData, {
          taskId: meta.id,
          createdAt: meta.createdAt,
          expiresAt: meta.expiresAt,
          modelLabel: meta.modelLabel,
          modelName: meta.modelName,
          thinkingLevel: meta.thinkingLevel,
          files: meta.files,
          resolvedImages,
        });

        await fs.writeFile(
          path.join(opts.taskDir, "report-data.json"),
          JSON.stringify(reportData, null, 2),
          "utf-8"
        );
        await fs.writeFile(
          path.join(opts.taskDir, "report.html"),
          html,
          "utf-8"
        );

        const summary = deriveReportSummary(reportData);
        await updateTaskMeta(opts.taskId, {
          reportReady: true,
          reportSummary: summary,
          stage: "reporting",
          stageMessage: "已通过 Schema 校验并生成独立 HTML 审查报告",
        });

        await appendTaskEvent(opts.taskId, {
          type: "report_ready",
          summary,
        });

        opts.onReportPublished();

        const reportBytes = Buffer.byteLength(html, "utf-8");
        const embeddedCount = Object.keys(resolvedImages).length;
        return {
          modelText: `Report validated and published to report.html (${reportBytes} bytes, ${embeddedCount} embedded figure(s), ${reportData.verificationMatrix.length} verification items, ${reportData.issues.length} issues).`,
          logOutput: {
            saved: true,
            sourcePath: reportRelPath,
            reportBytes,
            embeddedFiguresCount: embeddedCount,
            summary,
          },
        };
      },
    })
  );

  return router;
}
