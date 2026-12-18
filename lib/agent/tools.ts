import fs from "node:fs/promises";
import path from "node:path";
import { generateText, tool, type LanguageModel } from "ai";
import { z } from "zod";

import { runPythonInWorkspace } from "@/lib/agent/python-runner";
import { renderHtmlReport } from "@/lib/report/render-html";
import { deriveReportSummary, ReportDataSchema } from "@/lib/report/schema";
import type { TaskStage } from "@/lib/storage/types";
import {
  appendTaskEvent,
  categorizeFilename,
  readTaskMeta,
  resolveSafeWorkspacePath,
  updateTaskMeta,
} from "@/lib/storage/workspace";

interface WorkspaceFileEntry {
  path: string;
  size: number;
  category: string;
}

async function listDirRecursive(
  taskDir: string,
  subDir: string,
  out: WorkspaceFileEntry[],
  limit = 400
): Promise<void> {
  if (out.length >= limit) return;
  const startAbs = path.join(taskDir, subDir);
  try {
    const entries = await fs.readdir(startAbs, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (out.length >= limit) break;
      const rel = `${subDir}/${entry.name}`;
      if (entry.isDirectory()) {
        await listDirRecursive(taskDir, rel, out, limit);
      } else if (entry.isFile()) {
        const st = await fs.stat(path.join(taskDir, rel)).catch(() => null);
        out.push({
          path: rel,
          size: st?.size ?? 0,
          category: categorizeFilename(entry.name),
        });
      }
    }
  } catch {
    // Subdirectory might not exist yet.
  }
}

export interface CreateAuditToolsOptions {
  taskId: string;
  taskDir: string;
  model: LanguageModel;
  hasJournalGuidelines: boolean;
  onReportSaved?: () => void;
}

export function createAuditTools(opts: CreateAuditToolsOptions) {
  return {
    list_workspace_files: tool({
      description:
        "列出工作区 input/ 和 work/ 目录下的所有文件、大小和分类。开始分析前务必先调用此工具盘点材料。",
      inputSchema: z.object({
        directory: z
          .enum(["all", "input", "work"])
          .default("all")
          .describe("要列出的目录范围"),
      }),
      execute: async ({ directory }) => {
        const files: WorkspaceFileEntry[] = [];
        if (directory === "all" || directory === "input") {
          await listDirRecursive(opts.taskDir, "input", files);
        }
        if (directory === "all" || directory === "work") {
          await listDirRecursive(opts.taskDir, "work", files);
        }
        return {
          totalFiles: files.length,
          hasJournalGuidelines: opts.hasJournalGuidelines,
          guidelinesFile: opts.hasJournalGuidelines ? "guidelines.txt" : null,
          files,
        };
      },
    }),

    read_text_file: tool({
      description:
        "分页读取工作区内的纯文本文件（如 .txt、.md、.csv、.tsv、guidelines.txt 或 Python 输出日志），禁止用于读取二进制文件（如 .docx/.xlsx/.pptx/.png）。",
      inputSchema: z.object({
        relativePath: z
          .string()
          .describe("相对于工作区根目录的文件路径，如 guidelines.txt 或 input/paper.txt"),
        startLine: z
          .number()
          .int()
          .min(1)
          .default(1)
          .describe("起始行号（从 1 开始）"),
        maxLines: z
          .number()
          .int()
          .min(1)
          .max(400)
          .default(200)
          .describe("最多读取行数"),
      }),
      execute: async ({ relativePath, startLine, maxLines }) => {
        const absPath = resolveSafeWorkspacePath(opts.taskDir, relativePath);
        const stat = await fs.stat(absPath);
        if (!stat.isFile()) {
          throw new Error(`目标不是文件: ${relativePath}`);
        }
        if (stat.size > 5 * 1024 * 1024) {
          throw new Error(
            `文件过大 (${stat.size} bytes)，请使用 run_python 分块或统计读取`
          );
        }
        const raw = await fs.readFile(absPath, "utf-8");
        const lines = raw.split(/\r?\n/);
        const startIdx = Math.max(0, startLine - 1);
        const sliced = lines.slice(startIdx, startIdx + maxLines);
        return {
          relativePath,
          totalLines: lines.length,
          startLine,
          returnedLines: sliced.length,
          hasMore: startIdx + sliced.length < lines.length,
          content: sliced.join("\n"),
        };
      },
    }),

    run_python: tool({
      description:
        "在当前任务隔离工作区中执行 Python 代码（已预装 pandas, numpy, scipy, openpyxl, xlrd, python-docx, python-pptx, Pillow, imagehash, matplotlib；工作目录即为工作区根目录，可通过 input/... 访问上传文件，将中间产物写入 work/...）。所有统计重算、文档提取、表格公式与重复值检测、图像哈希比对必须通过本工具用代码精确计算。",
      inputSchema: z.object({
        code: z.string().min(1).describe("要执行的完整 Python 3 脚本内容"),
        scriptName: z
          .string()
          .optional()
          .describe("脚本标识名称（如 inspect_docx / audit_xlsx / hash_images）"),
      }),
      execute: async ({ code, scriptName }, { abortSignal }) => {
        return runPythonInWorkspace({
          taskDir: opts.taskDir,
          code,
          scriptName,
          abortSignal,
        });
      },
    }),

    inspect_image: tool({
      description:
        "使用当前多模态模型直接查看工作区内的图像文件（如论文插图、实验图表、电泳/显微图、提取出的图片），核对图中坐标轴、柱状图高度、标注数值、样本量 n 或异常拼接痕迹。若当前模型不支持视觉输入，将返回提示改用 Python 进行图像分析。",
      inputSchema: z.object({
        relativePath: z
          .string()
          .describe("图像相对路径（如 input/fig1.png 或 work/extracted_images/img1.png）"),
        question: z
          .string()
          .describe("针对该图像的具体核查问题（如读取图注与数值、对比正文声称结果）"),
      }),
      execute: async ({ relativePath, question }, { abortSignal }) => {
        const absPath = resolveSafeWorkspacePath(opts.taskDir, relativePath);
        const ext = path.extname(absPath).toLowerCase();
        let imgBuffer = await fs.readFile(absPath);
        let mediaType = "image/png";

        if (ext === ".jpg" || ext === ".jpeg") {
          mediaType = "image/jpeg";
        } else if (ext === ".webp") {
          mediaType = "image/webp";
        } else if (ext === ".png") {
          mediaType = "image/png";
        } else {
          // Convert .tif/.tiff/.bmp or other formats to PNG inside work/ via Python Pillow
          const convertedRel = `work/_vision_${Date.now()}.png`;
          const convResult = await runPythonInWorkspace({
            taskDir: opts.taskDir,
            scriptName: "convert_image",
            abortSignal,
            code: [
              "from PIL import Image",
              `img = Image.open(${JSON.stringify(relativePath)}).convert("RGB")`,
              `img.save(${JSON.stringify(convertedRel)}, "PNG")`,
              `print(img.size)`,
            ].join("\n"),
          });
          if (convResult.exitCode !== 0) {
            return {
              supported: false,
              relativePath,
              message: `无法将图像转换为 PNG 进行视觉查看：${convResult.stderr || convResult.stdout}`,
            };
          }
          const convertedAbs = resolveSafeWorkspacePath(
            opts.taskDir,
            convertedRel
          );
          imgBuffer = await fs.readFile(convertedAbs);
          mediaType = "image/png";
        }

        try {
          const res = await generateText({
            model: opts.model,
            abortSignal,
            messages: [
              {
                role: "user",
                content: [
                  {
                    type: "text",
                    text: `请作为科研学术诚信核查专家仔细查看这张图片 (${relativePath}) 并回答问题：\n${question}`,
                  },
                  {
                    type: "image",
                    image: imgBuffer,
                    mediaType,
                  },
                ],
              },
            ],
          });

          return {
            supported: true,
            relativePath,
            analysis: res.text,
          };
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          return {
            supported: false,
            relativePath,
            message: `当前模型或接口不支持多模态图像输入（${msg}）。请改用 run_python 中的 Pillow / imagehash / numpy 进行像素、尺寸、重复度及直方图分析。`,
          };
        }
      },
    }),

    update_progress: tool({
      description:
        "向前端实时汇报当前审查阶段和进展说明，便于用户了解分析进度。",
      inputSchema: z.object({
        stage: z.enum([
          "inspect",
          "data_audit",
          "figure_audit",
          "journal_audit",
          "reporting",
        ]),
        message: z.string().min(1).describe("简明中文进度描述"),
      }),
      execute: async ({ stage, message }) => {
        await updateTaskMeta(opts.taskId, {
          stage: stage as TaskStage,
          stageMessage: message,
        });
        await appendTaskEvent(opts.taskId, {
          type: "status",
          status: "running",
          stage: stage as TaskStage,
          message,
        });
        return { ok: true, stage, message };
      },
    }),

    save_report: tool({
      description:
        "生成并保存最终的结构化审查报告（会自动渲染为可下载的独立 HTML 文件 report.html）。所有核查完成后必须调用此工具！",
      inputSchema: ReportDataSchema,
      execute: async (reportData) => {
        const meta = await readTaskMeta(opts.taskId);
        if (!meta) {
          throw new Error("任务元数据不存在，无法保存报告");
        }

        const html = renderHtmlReport(reportData, {
          taskId: meta.id,
          createdAt: meta.createdAt,
          expiresAt: meta.expiresAt,
          modelLabel: meta.modelLabel,
          modelName: meta.modelName,
          thinkingLevel: meta.thinkingLevel,
          files: meta.files,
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
          stageMessage: "已生成结构化 HTML 审查报告",
        });

        await appendTaskEvent(opts.taskId, {
          type: "report_ready",
          summary,
        });

        opts.onReportSaved?.();

        return {
          saved: true,
          reportBytes: Buffer.byteLength(html, "utf-8"),
          summary,
        };
      },
    }),
  };
}
