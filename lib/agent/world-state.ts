import fs from "node:fs/promises";
import path from "node:path";

import {
  summarizeAgentStatusKind,
  type SubAgentSummarySnapshot,
} from "@/lib/agent/multi-agent/types";
import { detectSandboxCapabilities } from "@/lib/agent/sandbox";
import type { UnifiedExecProcessManager } from "@/lib/agent/unified-exec";
import type { PlanStepItem, TaskMeta } from "@/lib/storage/types";

/**
 * Codex-aligned `<environment_context>` & WorldState renderer.
 *
 * Mirrors:
 * - `codex-rs/core/src/context/environment_context.rs`
 * - `codex-rs/core/src/context/world_state/environment.rs`
 */

function escapeXml(raw: string): string {
  return raw
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

async function listWorkArtifacts(
  taskDir: string,
  maxItems = 80
): Promise<Array<{ path: string; bytes: number }>> {
  const workRoot = path.join(taskDir, "work");
  const items: Array<{ path: string; bytes: number }> = [];

  async function walk(relSub: string): Promise<void> {
    if (items.length >= maxItems) return;
    const abs = path.join(taskDir, relSub);
    let entries;
    try {
      entries = await fs.readdir(abs, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (items.length >= maxItems) break;
      // Skip internal hidden directories (.tmp, .mplconfig, .vision_cache)
      if (entry.name.startsWith(".")) continue;
      const childRel = `${relSub}/${entry.name}`;
      if (entry.isDirectory()) {
        await walk(childRel);
      } else if (entry.isFile()) {
        const st = await fs.stat(path.join(taskDir, childRel)).catch(() => null);
        items.push({ path: childRel, bytes: st?.size ?? 0 });
      }
    }
  }

  try {
    await fs.access(workRoot);
    await walk("work");
  } catch {
    // `work/` may be empty initially.
  }
  return items;
}

export async function renderEnvironmentContextXml(params: {
  taskDir: string;
  meta: TaskMeta;
  execManager?: UnifiedExecProcessManager;
  currentPlan?: readonly PlanStepItem[];
  subagents?: readonly SubAgentSummarySnapshot[];
}): Promise<string> {
  const caps = detectSandboxCapabilities();
  const readOnlyRoots = params.meta.hasJournalGuidelines
    ? ["input/", "guidelines.txt"]
    : ["input/"];
  const writableRoots = ["work/"];
  const workArtifacts = await listWorkArtifacts(params.taskDir);
  const activeSessions = params.execManager?.listActiveSessions() ?? [];
  const planSteps = params.currentPlan ?? params.meta.plan?.steps ?? [];
  const subagents = params.subagents ?? [];

  const cliTools = [
    "python3",
    caps.hasRipgrep ? "rg" : "grep",
    caps.hasSoffice ? "soffice (LibreOffice headless)" : null,
  ]
    .filter(Boolean)
    .join(", ");

  const lines: string[] = [
    "<environment_context>",
    `  <cwd>${escapeXml(params.taskDir)}</cwd>`,
    `  <current_date>${escapeXml(new Date().toISOString().slice(0, 10))}</current_date>`,
    "  <timezone>Asia/Shanghai</timezone>",
    `  <sandbox mode="${escapeXml(caps.mode)}" network_enabled="${caps.networkIsolated ? "false" : "restricted"}" />`,
    "  <filesystem>",
    `    Managed, restricted. Read-only evidence roots: ${escapeXml(JSON.stringify(readOnlyRoots))}`,
    `    Writable workspace roots: ${escapeXml(JSON.stringify(writableRoots))}`,
    "  </filesystem>",
    "  <runtime>",
    `    <python>${escapeXml(caps.pythonBin)} (pandas, numpy, scipy, openpyxl, xlrd, python-docx, python-pptx, Pillow, imagehash, matplotlib)</python>`,
    `    <cli_tools>${escapeXml(cliTools)}</cli_tools>`,
    "  </runtime>",
  ];

  if (workArtifacts.length > 0) {
    lines.push("  <work_artifacts>");
    for (const item of workArtifacts) {
      lines.push(
        `    <file path="${escapeXml(item.path)}" bytes="${item.bytes}" />`
      );
    }
    lines.push("  </work_artifacts>");
  }

  if (activeSessions.length > 0) {
    lines.push("  <command_sessions>");
    for (const sess of activeSessions) {
      lines.push(
        `    <session id="${sess.sessionId}" running_seconds="${sess.runningSeconds}" cmd="${escapeXml(sess.cmd.slice(0, 160))}" />`
      );
    }
    lines.push("  </command_sessions>");
  }

  if (planSteps.length > 0) {
    lines.push("  <active_plan>");
    for (const step of planSteps) {
      lines.push(
        `    <step status="${escapeXml(step.status)}">${escapeXml(step.step)}</step>`
      );
    }
    lines.push("  </active_plan>");
  }

  if (subagents.length > 0) {
    lines.push("  <subagents>");
    for (const agent of subagents) {
      lines.push(
        `    <agent id="${escapeXml(agent.agentId)}" nickname="${escapeXml(agent.nickname)}" status="${escapeXml(summarizeAgentStatusKind(agent.status))}" />`
      );
    }
    lines.push("  </subagents>");
  }

  lines.push("</environment_context>");
  return lines.join("\n");
}

/**
 * Selects only the domain audit skill modules relevant to the uploaded files
 * so context stays crisp and high-signal (Codex modular skill injection pattern).
 */
export function renderRelevantAuditSkills(meta: TaskMeta): string {
  const categories = new Set(meta.files.map((f) => f.category));
  const exts = new Set(
    meta.files.map((f) => path.extname(f.name).toLowerCase())
  );

  const sections: string[] = [];

  if (categories.has("manuscript") || categories.has("presentation")) {
    sections.push(`### Skill Playbook · 稿件与演示文稿深度解析
- \`.docx\`：用 \`python-docx\` 提取全部段落（保留标题层级、总词数/字符数、摘要字数、字体/字号/行距排版属性）及所有表格单元格；同时用 \`zipfile\` 检查 \`word/media/\` 是否内嵌图片并解压至 \`work/extracted_docx_images/\`。
- \`.doc\` / \`.ppt\`：通过 \`exec_command\` 运行 \`soffice --headless --convert-to docx --outdir work/converted <input_path>\`（或 \`pptx\`）后再用 Python 解析。
- \`.pptx\`：用 \`python-pptx\` 提取每页文本、表格、内嵌 Chart 原始序列数值及 \`ppt/media/\` 图片至 \`work/extracted_pptx_images/\`。
- \`.txt\` / \`.md\` / \`.rtf\`：优先用 \`rg\` 快速检索关键统计量声明（如 \`p\\s*[<=>]\`、\`±\`、\`SD\`、\`SEM\`、\`n\\s*=\`），并用 Python 提取表格与段落。`);
  }

  if (categories.has("data") || exts.has(".xlsx") || exts.has(".xls") || exts.has(".csv") || exts.has(".tsv") || categories.has("manuscript")) {
    sections.push(`### Skill Playbook · 原始数据重算与学术不端统计取证
1. **双模式解析 \`.xlsx\`**：必须用 \`openpyxl\` 同时以 \`data_only=False\`（审查公式逻辑、是否存在某列大多为 \`=AVERAGE(...)\` 而个别单元格被硬编码篡改或手加偏移量 \`+0.5\`）和 \`data_only=True\`（读取缓存值）对比核查。
2. **逐项统计重算**：用 \`numpy\` / \`pandas\` / \`scipy.stats\` 精确重算论文声称的样本量 $n$、均值 (Mean)、标准差 (SD，注意区分 \`ddof=1\` 样本标准差与 \`ddof=0\`)、标准误 (SEM)、中位数/IQR、构成比/百分比（核对分母与合计是否为 100%）、t 检验 / ANOVA / 卡方 / 相关系数及 $p$ 值。
3. **高危异常信号筛查**：
   - 排查 **SD 与 SEM 混用**（论文写 \`Mean ± SD\` 但数值实际等于 \`SEM = SD / sqrt(n)\`）；
   - 排查 **GRIM 粒度不可能值**（整数计数/李克特量表在小样本 $n$ 下不可能出现的均值小数）；
   - 排查 **跨表/跨组/跨时间点重复数据块**（完全相同行/列，或线性平移 \`X + c\` / 缩放 \`k * X\` 造假痕迹）、零方差或异常尾数凑整。
4. **生成可视化核查对比图**：当发现显著数值偏差、可疑重复分布或异常趋势时，用 \`matplotlib\` 绘制清晰的“论文声称值 vs 原始数据重算值”对比图保存至 \`work/plots/*.png\`，并在报告 JSON 的 \`embeddedFigures\` 或对应 \`issues[].figurePaths\` 中引用，使其自动内嵌进最终独立 HTML 报告。`);
  }

  if (
    categories.has("figure") ||
    exts.has(".docx") ||
    exts.has(".doc") ||
    exts.has(".pptx") ||
    exts.has(".ppt")
  ) {
    sections.push(`### Skill Playbook · 实验插图感知哈希与多模态视觉取证
1. **全向感知哈希矩阵**：对 \`input/\` 上传图片及从 \`.docx/.pptx\` 解压出的所有图片，用 \`Pillow\` + \`imagehash\` 计算 \`phash\` 与 \`dhash\`，并同时覆盖 **原图、水平翻转、垂直翻转、90°/180°/270° 旋转** 变体，排查跨图复用、同图裁切或翻转冒充不同实验组（汉明距离较小时重点复核；可生成并排高亮对比图存至 \`work/plots/\` 并在 \`imageAudit[].figurePath\` 中关联）。
2. **原生多模态 \`view_image\` 视觉核对**：对关键结果图（柱状图、折线图、散点图、Western Blot 条带、显微图像），直接调用 \`view_image(path=...)\` 将图像载入你的对话上下文，亲眼核对坐标轴刻度、柱高、误差线方向、显著性星号、样本量标注是否与正文及原始 Excel 重算结果一致。`);
  }

  if (meta.hasJournalGuidelines) {
    sections.push(`### Skill Playbook · 目标期刊投稿规范逐条核查（已提供 \`guidelines.txt\`）
- 通过 \`exec_command\` 读取工作区根目录 \`guidelines.txt\`，拆解所有硬性条款（总字数/摘要字数及结构、标题层级、字体字号行距页边距、图表总数上限与图注规范、参考文献格式与数量、伦理审批/知情同意/利益冲突/基金资助/Data Availability 声明等）。
- 用 Python 脚本量化检查稿件实际状态，逐条写入 \`work/report-data.json\` 的 \`journalCompliance\` 对象（\`pass\` / \`warning\` / \`fail\` / \`manual_check\`），对需人工复核的条目（如双盲匿名化是否彻底、印刷级原图 DPI）标为 \`manual_check\` 并给出明确操作指引。`);
  }

  return sections.join("\n\n");
}
