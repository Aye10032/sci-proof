import { z } from "zod";
import type { ReportSummary } from "@/lib/storage/types";

export const ReportVerificationStatusSchema = z.enum([
  "mismatch",
  "suspicious",
  "unverifiable",
]);

export const ReportSeveritySchema = z.enum([
  "critical",
  "high",
  "medium",
  "low",
]);

export const ReportImageStatusSchema = z.enum(["warning", "issue"]);

export const JournalComplianceStatusSchema = z.enum([
  "warning",
  "fail",
  "manual_check",
]);

export const ChecklistStatusSchema = z.enum([
  "pass",
  "warning",
  "fail",
  "not_applicable",
]);

export type ChecklistStatus = z.infer<typeof ChecklistStatusSchema>;

export interface StandardChecklistDefinition {
  id: string;
  name: string;
  description: string;
  requiresGuidelines?: boolean;
}

export const STANDARD_CHECKLIST_ITEMS: readonly StandardChecklistDefinition[] =
  [
    {
      id: "data_reuse",
      name: "数据复用与挪用审查",
      description:
        "排查跨组、跨实验、跨表格或跨时间点的数据块完全重复、复制粘贴、线性平移/缩放 (X+c, k*X) 或异常挪用。",
    },
    {
      id: "randomness",
      name: "随机数与合成数据特征审查",
      description:
        "检验原始数据是否存在人工编造或随机数生成特征（尾数/末位数字分布异常、Benford 偏离、人为凑整、不自然均匀/重复随机模式、方差/均值异常及 GRIM/GRIMMER 粒度不可能值）。",
    },
    {
      id: "text_data_consistency",
      name: "文本与原始数据数值一致性",
      description:
        "将正文、摘要及表格中的样本量 n、均值、SD/SEM、百分比、倍率与变化方向同原始数据重算结果逐项交叉比对。",
    },
    {
      id: "statistical_validity",
      name: "统计方法、显著性与口径核查",
      description:
        "复现 t 检验、ANOVA、卡方、相关系数、p 值与显著性星号；排查 SD/SEM 混用、检验单位混淆（细胞池化 vs 生物重复）及分母口径不一致。",
    },
    {
      id: "formula_integrity",
      name: "表格公式与硬编码篡改审查",
      description:
        "双模式检查 Excel 公式逻辑与缓存值，排查同列公式被个别硬编码覆盖、手工加减偏移量或缓存与公式结果不符。",
    },
    {
      id: "figure_text_consistency",
      name: "图文一致性核查",
      description:
        "结合视觉核对与源数据，检查插图坐标轴、柱高、误差线、显著性星号、图注描述及图表编号映射是否与正文和数据一致。",
    },
    {
      id: "image_duplication",
      name: "实验图像复用与异常编辑审查",
      description:
        "通过感知哈希（含翻转/旋转变体）与视觉比对，排查实验插图跨图复用、裁切拼接或翻转冒充不同实验组。",
    },
    {
      id: "data_traceability",
      name: "原始数据完整度与可追溯性",
      description:
        "核查关键表图与模型结果的逐样本原始记录、批次/样本 ID 与分组键是否完整可独立复现。",
    },
    {
      id: "journal_compliance",
      name: "期刊投稿规范合规审查",
      description:
        "对照目标期刊投稿指南，逐项核查字数、结构、排版、图表、参考文献及伦理/数据可用性声明。",
      requiresGuidelines: true,
    },
  ];

export const ChecklistItemSchema = z.object({
  id: z
    .string()
    .min(1)
    .describe("检查项唯一标识，优先使用标准清单 ID（如 data_reuse、randomness）"),
  name: z.string().min(1).describe("检查项中文名称"),
  status: ChecklistStatusSchema,
  summary: z
    .string()
    .min(1)
    .describe("一句话简洁结论（通过项只在此处概括，不在正文展开细节）"),
  issueCount: z.number().int().nonnegative().optional(),
});

export const ReportIssueSchema = z.object({
  id: z.string().describe("问题编号，如 ISSUE-01"),
  title: z.string().describe("问题简明标题"),
  category: z
    .string()
    .describe(
      "问题分类，如 数值不一致 / 重复数据 / 随机数异常 / 统计异常 / 公式覆盖 / 图文不一致 / 图像疑似重复"
    ),
  checklistId: z
    .string()
    .min(1)
    .describe("关联的审查清单 ID（如 data_reuse、randomness、text_data_consistency）"),
  severity: ReportSeveritySchema,
  description: z.string().describe("问题的详细说明与风险解释"),
  manuscriptLocation: z.string().describe("论文中的位置（章节/段落/表图编号）"),
  rawDataLocation: z.string().describe("原始数据中的位置（文件名/Sheet/行列范围）"),
  evidence: z
    .string()
    .describe("具体数值对比、哈希值、统计量或异常证据（请勿与 description 完全重复）"),
  recomputationCode: z
    .string()
    .optional()
    .describe("复现该核查结果的 Python 核心代码片段"),
  figurePaths: z
    .array(z.string())
    .default([])
    .describe(
      "可选：关联的工作区核查对比图路径列表（如 work/plots/issue_01_compare.png），渲染报告时将自动以 Base64 内嵌到独立 HTML 中"
    ),
  recommendation: z.string().describe("给作者的具体核对与修正建议"),
});

export const ReportDataSchema = z.object({
  title: z
    .string()
    .min(1)
    .describe("审查报告标题，例如：论文《...》数据一致性与投稿规范审查报告"),
  riskLevel: z
    .enum(["low", "medium", "high", "critical"])
    .describe("综合学术不端与数据风险评级"),
  executiveSummary: z
    .string()
    .min(1)
    .describe("面向作者与审稿人的总体审查结论摘要（中文）"),
  checklist: z
    .array(ChecklistItemSchema)
    .min(1)
    .describe("置顶展示的标准化审查清单（必须覆盖每一项核心审查维度，通过项仅在此处简要确认）"),
  manuscriptOverview: z.object({
    filesAnalyzed: z.array(z.string()).default([]),
    wordCountEstimate: z.number().int().nonnegative().optional(),
    tablesChecked: z.number().int().nonnegative().default(0),
    figuresChecked: z.number().int().nonnegative().default(0),
    spreadsheetsChecked: z.number().int().nonnegative().default(0),
  }),
  verificationMatrix: z
    .array(
      z.object({
        item: z.string().describe("核查指标或论断名称，例如 表1-对照组均值±SD"),
        manuscriptClaim: z.string().describe("论文正文/表格中报告的数值或结论"),
        rawDataResult: z.string().describe("基于原始数据通过 Python 重算得到的结果"),
        status: ReportVerificationStatusSchema,
        sourceFiles: z.array(z.string()).default([]),
        notes: z.string().default(""),
      })
    )
    .default([])
    .describe("仅保留异常或待核验条目（mismatch / suspicious / unverifiable）"),
  issues: z.array(ReportIssueSchema).default([]),
  imageAudit: z
    .array(
      z.object({
        file: z.string().describe("图像文件或提取来源路径"),
        method: z.string().describe("检查方法（如 感知哈希比对 / 视觉多模态检查 / 像素统计）"),
        status: ReportImageStatusSchema,
        findings: z.string().describe("发现与说明"),
        figurePath: z
          .string()
          .optional()
          .describe(
            "可选：需要内嵌展示的原图或复用高亮对比图路径（如 work/plots/fig2_dup_box.png 或 input/fig2.png）"
          ),
      })
    )
    .default([])
    .describe("仅保留异常或待注意图像条目（warning / issue）"),
  embeddedFigures: z
    .array(
      z.object({
        title: z.string().describe("图表标题，如 表1各组均值与SD重算对比图"),
        path: z.string().describe("工作区图像相对路径，如 work/plots/table1_recomp.png"),
        caption: z.string().default("").describe("图表核查说明与结论注解"),
      })
    )
    .default([])
    .describe("可选：由 Python/matplotlib 生成并内嵌到独立 HTML 报告中的可视化验证与取证对比图集"),
  journalCompliance: z
    .object({
      targetGuidelinesSummary: z
        .string()
        .describe("用户提供的期刊投稿要求摘要（需写明核对总数与已符合条数）"),
      overallStatus: z.enum([
        "compliant",
        "minor_revisions",
        "major_revisions",
      ]),
      items: z
        .array(
          z.object({
            requirement: z.string().describe("投稿要求条目"),
            category: z
              .string()
              .describe("所属维度，如 字数限制 / 排版格式 / 参考文献 / 伦理声明 / 图表规范"),
            status: JournalComplianceStatusSchema,
            currentManuscriptState: z.string().describe("当前论文稿件的实际情况"),
            suggestion: z.string().describe("修改建议或需要人工确认的内容"),
          })
        )
        .default([])
        .describe("仅保留待修正或需人工核对条目（warning / fail / manual_check）"),
    })
    .optional(),
  methodologyNotes: z
    .string()
    .default(
      "本次审查基于上传的工作区原始材料通过 Python 自动化重算、图像哈希比对及文本交叉核验完成。"
    ),
});

export type ReportData = z.infer<typeof ReportDataSchema>;
export type ReportIssue = z.infer<typeof ReportIssueSchema>;
export type ChecklistItem = z.infer<typeof ChecklistItemSchema>;

export interface NormalizedChecklistItem {
  id: string;
  name: string;
  description?: string;
  status: ChecklistStatus;
  summary: string;
  issueCount: number;
  targetSection?: "issues-section" | "image-audit-section" | "journal-section";
}

const STANDARD_BY_ID = new Map(
  STANDARD_CHECKLIST_ITEMS.map((item) => [item.id, item])
);
const STANDARD_BY_NAME = new Map(
  STANDARD_CHECKLIST_ITEMS.map((item) => [item.name, item])
);

export function normalizeChecklist(
  data: ReportData
): NormalizedChecklistItem[] {
  const issueCountById = new Map<string, number>();
  for (const issue of data.issues) {
    const cid = issue.checklistId.trim();
    issueCountById.set(cid, (issueCountById.get(cid) ?? 0) + 1);
  }

  const imageAuditCount = data.imageAudit.length;
  const journalItemCount = data.journalCompliance?.items.length ?? 0;

  const resolveTarget = (
    id: string,
    status: ChecklistStatus,
    linkedCount: number
  ): NormalizedChecklistItem["targetSection"] => {
    if (status === "pass" || status === "not_applicable") return undefined;
    if (id === "journal_compliance" && journalItemCount > 0) {
      return "journal-section";
    }
    if (linkedCount > 0) return "issues-section";
    if (id === "image_duplication" && imageAuditCount > 0) {
      return "image-audit-section";
    }
    return undefined;
  };

  const standardEntries = new Map<string, NormalizedChecklistItem>();
  const customEntries: NormalizedChecklistItem[] = [];

  for (const raw of data.checklist) {
    const def =
      STANDARD_BY_ID.get(raw.id.trim()) ??
      STANDARD_BY_NAME.get(raw.name.trim());
    const id = def?.id ?? raw.id.trim();
    const linkedCount = issueCountById.get(id) ?? 0;
    const entry: NormalizedChecklistItem = {
      id,
      name: raw.name.trim() || def?.name || id,
      description: def?.description,
      status: raw.status,
      summary: raw.summary.trim(),
      issueCount: raw.issueCount ?? linkedCount,
      targetSection: resolveTarget(id, raw.status, linkedCount),
    };
    if (def) {
      standardEntries.set(def.id, entry);
    } else {
      customEntries.push(entry);
    }
  }

  const ordered: NormalizedChecklistItem[] = [];
  for (const def of STANDARD_CHECKLIST_ITEMS) {
    const item = standardEntries.get(def.id);
    if (item) {
      ordered.push(item);
    }
  }
  return [...ordered, ...customEntries];
}

export function deriveReportSummary(data: ReportData): ReportSummary {
  const issueCounts = {
    critical: 0,
    high: 0,
    medium: 0,
    low: 0,
  };
  for (const issue of data.issues) {
    issueCounts[issue.severity] += 1;
  }

  const verificationCounts = {
    mismatch: 0,
    suspicious: 0,
    unverifiable: 0,
  };
  for (const row of data.verificationMatrix) {
    verificationCounts[row.status] += 1;
  }

  const checklist = normalizeChecklist(data);
  const checklistCounts = {
    pass: 0,
    warning: 0,
    fail: 0,
    not_applicable: 0,
    total: checklist.length,
  };
  for (const item of checklist) {
    checklistCounts[item.status] += 1;
  }

  let journalCompliance: ReportSummary["journalCompliance"];
  if (data.journalCompliance) {
    const counts = {
      overallStatus: data.journalCompliance.overallStatus,
      warning: 0,
      fail: 0,
      manual_check: 0,
    };
    for (const item of data.journalCompliance.items) {
      counts[item.status] += 1;
    }
    journalCompliance = counts;
  }

  return {
    title: data.title,
    riskLevel: data.riskLevel,
    executiveSummary: data.executiveSummary,
    issueCounts,
    verificationCounts,
    checklistCounts,
    journalCompliance,
  };
}
