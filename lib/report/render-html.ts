import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

import { getPythonBin } from "@/lib/config/env";
import {
  normalizeChecklist,
  STANDARD_CHECKLIST_ITEMS,
  type ChecklistStatus,
  type ReportData,
  type ReportIssue,
} from "@/lib/report/schema";
import type { UploadedFileInfo } from "@/lib/storage/types";
import { resolveSafeWorkspacePath } from "@/lib/storage/workspace";

const execFileAsync = promisify(execFile);
const MAX_INLINE_REPORT_IMAGE_BYTES = 4 * 1024 * 1024;

export interface ReportRenderContext {
  taskId: string;
  createdAt: string;
  expiresAt: string;
  modelLabel: string;
  modelName: string;
  thinkingLevel: string;
  files: UploadedFileInfo[];
  resolvedImages?: Record<string, string>;
}

/**
 * Resolves all workspace image paths referenced in `ReportData` (`embeddedFigures`,
 * `issues[].figurePaths`, `imageAudit[].figurePath`) into self-contained Base64
 * `data:image/...;base64,...` URIs so the downloaded `report.html` works 100% offline.
 */
export async function resolveEmbeddedReportImages(
  taskDir: string,
  data: ReportData
): Promise<Record<string, string>> {
  const candidates = new Set<string>();
  for (const fig of data.embeddedFigures ?? []) {
    if (fig.path?.trim()) candidates.add(fig.path.trim());
  }
  for (const issue of data.issues) {
    for (const p of issue.figurePaths ?? []) {
      if (p?.trim()) candidates.add(p.trim());
    }
  }
  for (const img of data.imageAudit) {
    if (img.figurePath?.trim()) candidates.add(img.figurePath.trim());
  }

  const resolved: Record<string, string> = {};
  if (candidates.size === 0) {
    return resolved;
  }

  const pythonBin = getPythonBin();

  for (const rawPath of candidates) {
    let absPath: string;
    try {
      absPath = resolveSafeWorkspacePath(taskDir, rawPath);
    } catch {
      continue;
    }

    const st = await fs.stat(absPath).catch(() => null);
    if (!st || !st.isFile()) continue;

    const ext = path.extname(absPath).toLowerCase();
    const directMime =
      ext === ".png"
        ? "image/png"
        : ext === ".jpg" || ext === ".jpeg"
          ? "image/jpeg"
          : ext === ".webp"
            ? "image/webp"
            : null;

    if (directMime && st.size <= MAX_INLINE_REPORT_IMAGE_BYTES) {
      const buf = await fs.readFile(absPath).catch(() => null);
      if (buf) {
        resolved[rawPath] = `data:${directMime};base64,${buf.toString("base64")}`;
      }
      continue;
    }

    // Convert `.tif`/`.tiff`/`.bmp` or downscale >4MB figures into optimized PNG via Pillow.
    try {
      const pyScript = [
        "import base64, io, sys",
        "from PIL import Image",
        "img = Image.open(sys.argv[1])",
        'if img.mode not in ("RGB", "RGBA"):',
        '    img = img.convert("RGB")',
        "if max(img.size) > 1800:",
        "    img.thumbnail((1800, 1800), Image.Resampling.LANCZOS)",
        "buf = io.BytesIO()",
        'img.save(buf, format="PNG", optimize=True)',
        'sys.stdout.write(base64.b64encode(buf.getvalue()).decode("ascii"))',
      ].join("\n");

      const { stdout } = await execFileAsync(pythonBin, ["-c", pyScript, absPath], {
        timeout: 12_000,
        maxBuffer: 12 * 1024 * 1024,
      });
      if (stdout) {
        resolved[rawPath] = `data:image/png;base64,${stdout.trim()}`;
      }
    } catch {
      // Skip unreadable/corrupt figure gracefully without failing report generation.
    }
  }

  return resolved;
}

export function escapeHtml(input: string | number | undefined | null): string {
  if (input === undefined || input === null) return "";
  return String(input)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function formatDate(iso: string): string {
  try {
    return new Date(iso).toLocaleString("zh-CN", {
      hour12: false,
      timeZone: "Asia/Shanghai",
    });
  } catch {
    return iso;
  }
}

function extractBasename(rawPath: string): string {
  const normalized = rawPath.replace(/\\/g, "/").replace(/\/+$/, "");
  const parts = normalized.split("/");
  return parts[parts.length - 1] || rawPath;
}

function toChineseSectionNum(num: number): string {
  const labels = ["一", "二", "三", "四", "五", "六", "七", "八", "九", "十"];
  return labels[num - 1] ?? String(num);
}

const RISK_META: Record<
  ReportData["riskLevel"],
  { label: string; badgeClass: string; desc: string }
> = {
  low: {
    label: "低风险 · 基本一致",
    badgeClass: "badge-pass",
    desc: "未发现明显数据造假或关键统计矛盾，建议留意轻微表述细节。",
  },
  medium: {
    label: "中风险 · 存在可疑偏差",
    badgeClass: "badge-warn",
    desc: "发现若干数值偏差、待核实异常或格式瑕疵，建议投稿前逐项复核。",
  },
  high: {
    label: "高风险 · 存在显著矛盾",
    badgeClass: "badge-high",
    desc: "发现多处正文与原始数据不一致、重复数据或统计异常，强烈建议修正后再投稿。",
  },
  critical: {
    label: "极高风险 · 严重学术不端隐患",
    badgeClass: "badge-critical",
    desc: "存在严重的数值冲突、疑似数据重复/篡改或图像复用迹象，必须立即彻查原始记录。",
  },
};

const SEVERITY_ORDER: Record<ReportIssue["severity"], number> = {
  critical: 0,
  high: 1,
  medium: 2,
  low: 3,
};

const SEVERITY_LABEL: Record<ReportIssue["severity"], string> = {
  critical: "严重",
  high: "高风险",
  medium: "中风险",
  low: "低风险",
};

const CHECKLIST_STATUS_META: Record<
  ChecklistStatus,
  { label: string; badgeCls: string; cardCls: string; iconSvg: string }
> = {
  pass: {
    label: "通过",
    badgeCls: "badge-pass",
    cardCls: "cl-pass",
    iconSvg: `<svg viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M3.2 8.4L6.4 11.6L12.8 4.8" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
  },
  fail: {
    label: "未通过",
    badgeCls: "badge-critical",
    cardCls: "cl-fail",
    iconSvg: `<svg viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M4.2 4.2L11.8 11.8M11.8 4.2L4.2 11.8" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>`,
  },
  warning: {
    label: "待核实",
    badgeCls: "badge-warn",
    cardCls: "cl-warning",
    iconSvg: `<svg viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M8 3.6V8.6M8 11.7V11.8" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>`,
  },
  not_applicable: {
    label: "不适用",
    badgeCls: "badge-muted",
    cardCls: "cl-na",
    iconSvg: `<svg viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M3.5 8H12.5" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>`,
  },
};

const VERIFICATION_LABEL: Record<
  "mismatch" | "suspicious" | "unverifiable",
  { label: string; cls: string }
> = {
  mismatch: { label: "不一致", cls: "badge-critical" },
  suspicious: { label: "存疑", cls: "badge-warn" },
  unverifiable: { label: "待核实", cls: "badge-muted" },
};

const IMAGE_STATUS_LABEL: Record<
  "warning" | "issue",
  { label: string; cls: string }
> = {
  warning: { label: "待注意", cls: "badge-warn" },
  issue: { label: "异常", cls: "badge-critical" },
};

const JOURNAL_OVERALL_LABEL: Record<
  "compliant" | "minor_revisions" | "major_revisions",
  { label: string; cls: string }
> = {
  compliant: { label: "基本符合投稿要求", cls: "badge-pass" },
  minor_revisions: { label: "需小幅调整格式/内容", cls: "badge-warn" },
  major_revisions: { label: "存在多项不符，需重点修改", cls: "badge-critical" },
};

const JOURNAL_ITEM_LABEL: Record<
  "warning" | "fail" | "manual_check",
  { label: string; cls: string }
> = {
  warning: { label: "建议优化", cls: "badge-warn" },
  fail: { label: "不符合", cls: "badge-critical" },
  manual_check: { label: "需人工核对", cls: "badge-muted" },
};

function renderFileChips(sourceFiles: string[]): string {
  if (!sourceFiles.length) return "";
  return `<div class="file-chips">${sourceFiles
    .map((src) => {
      const trimmed = src.trim();
      if (!trimmed) return "";
      return `<span class="file-chip" title="${escapeHtml(trimmed)}">${escapeHtml(
        extractBasename(trimmed)
      )}</span>`;
    })
    .filter(Boolean)
    .join("")}</div>`;
}

export function renderHtmlReport(
  data: ReportData,
  ctx: ReportRenderContext
): string {
  const risk = RISK_META[data.riskLevel];
  const checklist = normalizeChecklist(data);
  const checklistNameById = new Map(checklist.map((item) => [item.id, item.name]));
  for (const def of STANDARD_CHECKLIST_ITEMS) {
    if (!checklistNameById.has(def.id)) {
      checklistNameById.set(def.id, def.name);
    }
  }

  const checklistCounts = {
    pass: 0,
    warning: 0,
    fail: 0,
    not_applicable: 0,
  };
  for (const item of checklist) {
    checklistCounts[item.status] += 1;
  }

  const counts = { critical: 0, high: 0, medium: 0, low: 0 };
  for (const issue of data.issues) {
    counts[issue.severity] += 1;
  }

  const sortedIssues = [...data.issues].sort(
    (a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity]
  );

  const verificationRows = data.verificationMatrix;
  const imageRows = data.imageAudit;
  const journalItems = data.journalCompliance?.items ?? [];

  const renderedFigPaths = new Set<string>();
  const checklistHtml = checklist
    .map((item) => {
      const meta = CHECKLIST_STATUS_META[item.status];
      let actionHtml = "";
      if (item.targetSection === "issues-section" && item.issueCount > 0) {
        actionHtml = `<button type="button" class="cl-jump" data-jump-target="issues-section" data-filter-checklist="${escapeHtml(
          item.id
        )}">查看 ${item.issueCount} 项问题 ↓</button>`;
      } else if (item.targetSection === "image-audit-section") {
        actionHtml = `<button type="button" class="cl-jump" data-jump-target="image-audit-section">查看图像详情 ↓</button>`;
      } else if (item.targetSection === "journal-section") {
        actionHtml = `<button type="button" class="cl-jump" data-jump-target="journal-section">查看待修正项 ↓</button>`;
      }

      return `
      <div class="cl-card ${meta.cardCls}">
        <div class="cl-icon" aria-hidden="true">${meta.iconSvg}</div>
        <div class="cl-body">
          <div class="cl-head">
            <span class="cl-name">${escapeHtml(item.name)}</span>
            <span class="badge ${meta.badgeCls}">${escapeHtml(meta.label)}</span>
          </div>
          <p class="cl-summary">${escapeHtml(item.summary)}</p>
          ${actionHtml ? `<div class="cl-actions">${actionHtml}</div>` : ""}
        </div>
      </div>`;
    })
    .join("\n");

  const checklistHeaderBadges: string[] = [];
  checklistHeaderBadges.push(
    `<span class="badge badge-pass">通过 ${checklistCounts.pass}</span>`
  );
  if (checklistCounts.fail > 0) {
    checklistHeaderBadges.push(
      `<span class="badge badge-critical">未通过 ${checklistCounts.fail}</span>`
    );
  }
  if (checklistCounts.warning > 0) {
    checklistHeaderBadges.push(
      `<span class="badge badge-warn">待核实 ${checklistCounts.warning}</span>`
    );
  }
  if (checklistCounts.not_applicable > 0) {
    checklistHeaderBadges.push(
      `<span class="badge badge-muted">不适用 ${checklistCounts.not_applicable}</span>`
    );
  }

  let nextSectionNumber = 2;

  const hasAnyDownstreamAnomaly =
    sortedIssues.length > 0 ||
    verificationRows.length > 0 ||
    imageRows.length > 0 ||
    journalItems.length > 0;

  let issuesSectionHtml = "";
  if (sortedIssues.length > 0) {
    const secNum = toChineseSectionNum(nextSectionNumber++);
    const issuesHtml = sortedIssues
      .map((issue) => {
        const cid = issue.checklistId.trim();
        const checklistLabel = checklistNameById.get(cid);
        const sevCls =
          issue.severity === "critical"
            ? "badge-critical"
            : issue.severity === "high"
              ? "badge-high"
              : issue.severity === "medium"
                ? "badge-warn"
                : "badge-muted";
        const codeBlock = issue.recomputationCode
          ? `<details class="code-details">
              <summary>查看 Python 验证脚本片段</summary>
              <pre><code>${escapeHtml(issue.recomputationCode)}</code></pre>
            </details>`
          : "";
        const issueFigures = (issue.figurePaths ?? [])
          .map((fp) => {
            const trimmed = fp.trim();
            const uri = ctx.resolvedImages?.[trimmed];
            if (!uri) return "";
            renderedFigPaths.add(trimmed);
            return `<figure class="embedded-fig">
              <img src="${uri}" alt="${escapeHtml(issue.title)}" loading="lazy" />
              <figcaption class="mono-sm" title="${escapeHtml(trimmed)}">${escapeHtml(
                extractBasename(trimmed)
              )}</figcaption>
            </figure>`;
          })
          .filter(Boolean)
          .join("\n");
        const issueFiguresBlock = issueFigures
          ? `<div class="issue-figures-grid">${issueFigures}</div>`
          : "";

        const descNorm = issue.description.trim();
        const evNorm = issue.evidence.trim();
        const showEvidence = evNorm.length > 0 && evNorm !== descNorm;
        const evidenceBlock = showEvidence
          ? `<div class="evidence-box">
              <div class="meta-k">核查证据</div>
              <pre>${escapeHtml(issue.evidence)}</pre>
            </div>`
          : "";

        const searchText = escapeHtml(
          `${issue.id} ${issue.title} ${issue.category} ${checklistLabel ?? ""} ${issue.description} ${issue.manuscriptLocation} ${issue.rawDataLocation} ${showEvidence ? issue.evidence : ""} ${issue.recommendation}`
        ).toLowerCase();

        return `
        <article class="issue-card sev-${escapeHtml(issue.severity)}" data-severity="${escapeHtml(
          issue.severity
        )}" data-checklist-id="${escapeHtml(cid)}" data-search="${searchText}">
          <div class="issue-head">
            <div class="issue-title-wrap">
              <span class="mono-id">${escapeHtml(issue.id)}</span>
              <h3>${escapeHtml(issue.title)}</h3>
            </div>
            <div class="issue-badges">
              ${
                checklistLabel && checklistLabel !== issue.category
                  ? `<span class="badge badge-outline">${escapeHtml(checklistLabel)}</span>`
                  : `<span class="badge badge-outline">${escapeHtml(issue.category)}</span>`
              }
              <span class="badge ${sevCls}">${escapeHtml(SEVERITY_LABEL[issue.severity])}</span>
            </div>
          </div>
          <p class="issue-desc">${escapeHtml(issue.description)}</p>
          <div class="issue-grid">
            <div>
              <span class="meta-k">论文位置</span>
              <span class="meta-v">${escapeHtml(issue.manuscriptLocation || "-")}</span>
            </div>
            <div>
              <span class="meta-k">原始数据位置</span>
              <span class="meta-v mono-sm">${escapeHtml(issue.rawDataLocation || "-")}</span>
            </div>
          </div>
          ${evidenceBlock}
          ${issueFiguresBlock}
          <div class="recommend-box">
            <strong>修改建议：</strong>${escapeHtml(issue.recommendation)}
          </div>
          ${codeBlock}
        </article>`;
      })
      .join("\n");

    const filterPills: string[] = [
      `<button class="pill active" type="button" data-filter="all">全部 (${sortedIssues.length})</button>`,
    ];
    for (const sev of ["critical", "high", "medium", "low"] as const) {
      if (counts[sev] > 0) {
        filterPills.push(
          `<button class="pill" type="button" data-filter="${sev}">${SEVERITY_LABEL[sev]} (${counts[sev]})</button>`
        );
      }
    }

    issuesSectionHtml = `
    <section class="section" id="issues-section">
      <div class="section-head">
        <h2>${secNum}、问题与疑点详情</h2>
        <span class="badge badge-outline">仅列示异常 · 共 ${sortedIssues.length} 项</span>
      </div>
      <div class="toolbar">
        <div class="toolbar-left">
          <div class="filter-pills" role="group" aria-label="按严重程度筛选">
            ${filterPills.join("\n            ")}
          </div>
          <div class="active-filter-chip hidden" id="checklist-filter-chip">
            <span id="checklist-filter-label"></span>
            <button type="button" id="clear-checklist-filter" class="chip-close">显示全部 ×</button>
          </div>
        </div>
        <input class="search-input" id="search-input" type="search" placeholder="搜索问题、表格、文件名…" />
      </div>
      <div class="issue-list" id="issue-list">
        ${issuesHtml}
      </div>
      <div class="empty-box hidden" id="issues-empty-filter">当前筛选条件下没有匹配的问题。</div>
    </section>`;
  } else if (!hasAnyDownstreamAnomaly) {
    const secNum = toChineseSectionNum(nextSectionNumber++);
    issuesSectionHtml = `
    <section class="section" id="issues-section">
      <div class="section-head">
        <h2>${secNum}、问题与疑点详情</h2>
        <span class="badge badge-pass">0 项异常</span>
      </div>
      <div class="all-pass-box">
        <div class="all-pass-icon" aria-hidden="true">${CHECKLIST_STATUS_META.pass.iconSvg}</div>
        <div>
          <strong>全部核心审查项均已通过，未发现需要重点修正的异常问题。</strong>
          <div class="all-pass-sub">已通过项均已在上方审查清单中确认，下方不再冗长罗列一致明细。</div>
        </div>
      </div>
    </section>`;
  }

  let matrixSectionHtml = "";
  if (verificationRows.length > 0) {
    const secNum = toChineseSectionNum(nextSectionNumber++);
    const verificationRowsHtml = verificationRows
      .map((row) => {
        const st = VERIFICATION_LABEL[row.status];
        const chips = renderFileChips(row.sourceFiles);
        const notesHtml = row.notes?.trim()
          ? `<div class="cell-note">补充说明：${escapeHtml(row.notes.trim())}</div>`
          : "";
        return `
        <tr data-search="${escapeHtml(
          `${row.item} ${row.manuscriptClaim} ${row.rawDataResult} ${row.sourceFiles.join(" ")} ${row.notes}`
        ).toLowerCase()}">
          <td>
            <div class="cell-item-title">${escapeHtml(row.item)}</div>
            ${chips}
          </td>
          <td>${escapeHtml(row.manuscriptClaim)}</td>
          <td>
            <div>${escapeHtml(row.rawDataResult)}</div>
            ${notesHtml}
          </td>
          <td><span class="badge ${st.cls}">${escapeHtml(st.label)}</span></td>
        </tr>`;
      })
      .join("\n");

    matrixSectionHtml = `
    <section class="section" id="matrix-section">
      <div class="section-head">
        <h2>${secNum}、异常与待核验数值对照明细</h2>
        <span class="badge badge-outline">共 ${verificationRows.length} 项异常/待核验</span>
      </div>
      <div class="table-wrap">
        <table id="matrix-table">
          <colgroup>
            <col style="width:26%" />
            <col style="width:24%" />
            <col style="width:38%" />
            <col style="width:12%" />
          </colgroup>
          <thead>
            <tr>
              <th>核查项与数据来源</th>
              <th>论文报告值</th>
              <th>原始数据重算与核验说明</th>
              <th>核验状态</th>
            </tr>
          </thead>
          <tbody>
            ${verificationRowsHtml}
          </tbody>
        </table>
      </div>
    </section>`;
  }

  let imageAuditSectionHtml = "";
  if (imageRows.length > 0) {
    const secNum = toChineseSectionNum(nextSectionNumber++);
    const imageRowsHtml = imageRows
      .map((img) => {
        const st = IMAGE_STATUS_LABEL[img.status];
        const trimmedPath = img.figurePath?.trim();
        const figUri = trimmedPath ? ctx.resolvedImages?.[trimmedPath] : undefined;
        if (figUri && trimmedPath) {
          renderedFigPaths.add(trimmedPath);
        }
        const previewHtml = figUri
          ? `<div class="table-fig-wrap">
              <img src="${figUri}" alt="${escapeHtml(img.file)}" loading="lazy" />
            </div>`
          : "";
        return `
        <tr>
          <td class="mono-sm">${escapeHtml(img.file)}</td>
          <td>${escapeHtml(img.method)}</td>
          <td><span class="badge ${st.cls}">${escapeHtml(st.label)}</span></td>
          <td>${escapeHtml(img.findings)}${previewHtml}</td>
        </tr>`;
      })
      .join("\n");

    imageAuditSectionHtml = `
    <section class="section" id="image-audit-section">
      <div class="section-head">
        <h2>${secNum}、异常插图与图像取证详情</h2>
        <span class="badge badge-outline">共 ${imageRows.length} 项异常/待注意</span>
      </div>
      <div class="table-wrap">
        <table>
          <colgroup>
            <col style="width:28%" />
            <col style="width:20%" />
            <col style="width:12%" />
            <col style="width:40%" />
          </colgroup>
          <thead>
            <tr>
              <th>图像文件 / 来源</th>
              <th>核查方法</th>
              <th>结论</th>
              <th>异常发现与说明</th>
            </tr>
          </thead>
          <tbody>
            ${imageRowsHtml}
          </tbody>
        </table>
      </div>
    </section>`;
  }

  // Deduplicate embeddedFigures already displayed in issues or abnormal images.
  const embeddedGalleryItems = (data.embeddedFigures ?? [])
    .map((fig) => {
      const trimmed = fig.path?.trim();
      if (!trimmed || renderedFigPaths.has(trimmed)) return "";
      const uri = ctx.resolvedImages?.[trimmed];
      if (!uri) return "";
      renderedFigPaths.add(trimmed);
      return `<figure class="embedded-fig">
        <div class="embedded-fig-title">${escapeHtml(fig.title)}</div>
        <img src="${uri}" alt="${escapeHtml(fig.title)}" loading="lazy" />
        ${
          fig.caption
            ? `<figcaption>${escapeHtml(fig.caption)}</figcaption>`
            : `<figcaption class="mono-sm" title="${escapeHtml(trimmed)}">${escapeHtml(
                extractBasename(trimmed)
              )}</figcaption>`
        }
      </figure>`;
    })
    .filter(Boolean);

  let embeddedGallerySectionHtml = "";
  if (embeddedGalleryItems.length > 0) {
    const secNum = toChineseSectionNum(nextSectionNumber++);
    embeddedGallerySectionHtml = `
    <section class="section" id="embedded-figures-section">
      <div class="section-head">
        <h2>${secNum}、可视化取证对比图集</h2>
        <span class="badge badge-outline">共 ${embeddedGalleryItems.length} 幅补充图表</span>
      </div>
      <div class="gallery-grid">
        ${embeddedGalleryItems.join("\n")}
      </div>
    </section>`;
  }

  let journalSectionHtml = "";
  if (data.journalCompliance && journalItems.length > 0) {
    const secNum = toChineseSectionNum(nextSectionNumber++);
    const jc = data.journalCompliance;
    const overall = JOURNAL_OVERALL_LABEL[jc.overallStatus];
    const rows = journalItems
      .map((item) => {
        const st = JOURNAL_ITEM_LABEL[item.status];
        return `
        <tr>
          <td><span class="badge badge-outline">${escapeHtml(item.category)}</span></td>
          <td><strong>${escapeHtml(item.requirement)}</strong></td>
          <td><span class="badge ${st.cls}">${escapeHtml(st.label)}</span></td>
          <td>${escapeHtml(item.currentManuscriptState)}</td>
          <td>${escapeHtml(item.suggestion)}</td>
        </tr>`;
      })
      .join("\n");

    journalSectionHtml = `
    <section class="section" id="journal-section">
      <div class="section-head">
        <h2>${secNum}、期刊投稿规范待修正项</h2>
        <span class="badge ${overall.cls}">${escapeHtml(overall.label)}</span>
      </div>
      <p class="section-lead">${escapeHtml(jc.targetGuidelinesSummary)}</p>
      <div class="table-wrap">
        <table>
          <colgroup>
            <col style="width:14%" />
            <col style="width:24%" />
            <col style="width:12%" />
            <col style="width:25%" />
            <col style="width:25%" />
          </colgroup>
          <thead>
            <tr>
              <th>检查维度</th>
              <th>投稿要求</th>
              <th>状态</th>
              <th>当前稿件情况</th>
              <th>修改建议</th>
            </tr>
          </thead>
          <tbody>
            ${rows}
          </tbody>
        </table>
      </div>
    </section>`;
  }

  const filesRowsHtml = ctx.files
    .map(
      (f) => `
      <tr>
        <td class="mono-sm">${escapeHtml(f.relativePath)}</td>
        <td><span class="badge badge-outline">${escapeHtml(f.category)}</span></td>
        <td>${escapeHtml(formatBytes(f.size))}</td>
        <td>${escapeHtml(f.fromZip || "直传")}</td>
      </tr>`
    )
    .join("\n");

  const checklistIssuesCount = checklistCounts.fail + checklistCounts.warning;
  const checklistLabelsJson = JSON.stringify(
    Object.fromEntries(checklistNameById)
  ).replace(/</g, "\\u003c");

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${escapeHtml(data.title)} - SciProof 审查报告</title>
  <style>
    :root {
      --bg: #f8fafc;
      --card: #ffffff;
      --text: #0f172a;
      --muted: #475569;
      --border: #e2e8f0;
      --subtle: #f1f5f9;
      --accent: #1d4ed8;
      --pass-bg: #dcfce7;
      --pass-fg: #166534;
      --pass-border: #86efac;
      --warn-bg: #fef3c7;
      --warn-fg: #92400e;
      --warn-border: #fcd34d;
      --high-bg: #ffedd5;
      --high-fg: #9a3412;
      --crit-bg: #fee2e2;
      --crit-fg: #991b1b;
      --crit-border: #fca5a5;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 24px 24px 56px;
      background: var(--bg);
      color: var(--text);
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Noto Sans SC", "PingFang SC", "Microsoft YaHei", sans-serif;
      line-height: 1.65;
      font-size: 14px;
    }
    .container {
      max-width: 1400px;
      width: 100%;
      margin: 0 auto;
      display: flex;
      flex-direction: column;
      gap: 20px;
    }
    .hero {
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 14px;
      padding: 24px 28px;
      display: flex;
      flex-direction: column;
      gap: 14px;
    }
    .hero-top {
      display: flex;
      justify-content: space-between;
      align-items: flex-start;
      gap: 16px;
      flex-wrap: wrap;
    }
    .brand {
      font-size: 12px;
      font-weight: 700;
      letter-spacing: 0.08em;
      text-transform: uppercase;
      color: var(--accent);
    }
    h1 {
      margin: 4px 0 0;
      font-size: 22px;
      line-height: 1.35;
      color: var(--text);
    }
    .hero-actions {
      display: flex;
      gap: 8px;
      flex-wrap: wrap;
    }
    .btn {
      appearance: none;
      border: 1px solid var(--border);
      background: var(--card);
      color: var(--text);
      padding: 7px 14px;
      border-radius: 8px;
      font-size: 13px;
      font-weight: 500;
      cursor: pointer;
    }
    .btn:hover { background: var(--subtle); }
    .btn-primary {
      background: var(--text);
      color: #fff;
      border-color: var(--text);
    }
    .btn-primary:hover { opacity: 0.9; background: var(--text); }
    .meta-bar {
      display: flex;
      flex-wrap: wrap;
      gap: 10px 24px;
      font-size: 12px;
      color: var(--muted);
      border-top: 1px solid var(--border);
      padding-top: 12px;
    }
    .summary-banner {
      background: var(--subtle);
      border-radius: 10px;
      padding: 14px 16px;
      display: flex;
      flex-direction: column;
      gap: 8px;
    }
    .summary-banner-top {
      display: flex;
      align-items: center;
      gap: 10px;
      flex-wrap: wrap;
    }
    .kpi-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(175px, 1fr));
      gap: 12px;
    }
    .kpi {
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 14px 18px;
    }
    .kpi-label { font-size: 12px; color: var(--muted); }
    .kpi-value { font-size: 24px; font-weight: 700; margin-top: 4px; font-variant-numeric: tabular-nums; }
    .kpi-value.kpi-sm { font-size: 17px; padding-top: 6px; }
    .kpi-pass { color: var(--pass-fg); }
    .kpi-danger { color: var(--crit-fg); }
    .section {
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 14px;
      padding: 22px 26px;
      display: flex;
      flex-direction: column;
      gap: 14px;
    }
    .section-head {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 12px;
      flex-wrap: wrap;
    }
    .head-badges {
      display: flex;
      align-items: center;
      gap: 6px;
      flex-wrap: wrap;
    }
    h2 {
      margin: 0;
      font-size: 17px;
      font-weight: 700;
    }
    h3 {
      margin: 0;
      font-size: 15px;
      font-weight: 600;
    }
    .section-lead {
      margin: 0;
      color: var(--muted);
      font-size: 13px;
    }
    .badge {
      display: inline-flex;
      align-items: center;
      padding: 2px 9px;
      border-radius: 999px;
      font-size: 12px;
      font-weight: 600;
      white-space: nowrap;
    }
    .badge-pass { background: var(--pass-bg); color: var(--pass-fg); }
    .badge-warn { background: var(--warn-bg); color: var(--warn-fg); }
    .badge-high { background: var(--high-bg); color: var(--high-fg); }
    .badge-critical { background: var(--crit-bg); color: var(--crit-fg); }
    .badge-muted { background: var(--subtle); color: var(--muted); }
    .badge-outline {
      background: transparent;
      border: 1px solid var(--border);
      color: var(--muted);
    }

    /* Checklist Grid */
    .checklist-grid {
      display: grid;
      grid-template-columns: 1fr;
      gap: 12px;
    }
    @media (min-width: 860px) {
      .checklist-grid {
        grid-template-columns: repeat(2, minmax(0, 1fr));
      }
    }
    .cl-card {
      display: flex;
      align-items: flex-start;
      gap: 12px;
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 14px 16px;
      background: var(--card);
    }
    .cl-card.cl-pass {
      border-color: var(--pass-border);
      background: #f0fdf4;
    }
    .cl-card.cl-fail {
      border-color: var(--crit-border);
      background: #fef2f2;
    }
    .cl-card.cl-warning {
      border-color: var(--warn-border);
      background: #fffbeb;
    }
    .cl-card.cl-na {
      background: #f8fafc;
    }
    .cl-icon {
      width: 26px;
      height: 26px;
      border-radius: 999px;
      flex-shrink: 0;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      margin-top: 1px;
    }
    .cl-icon svg {
      width: 14px;
      height: 14px;
    }
    .cl-pass .cl-icon { background: var(--pass-bg); color: var(--pass-fg); }
    .cl-fail .cl-icon { background: var(--crit-bg); color: var(--crit-fg); }
    .cl-warning .cl-icon { background: var(--warn-bg); color: var(--warn-fg); }
    .cl-na .cl-icon { background: #e2e8f0; color: var(--muted); }
    .cl-body {
      min-width: 0;
      flex: 1;
      display: flex;
      flex-direction: column;
      gap: 4px;
    }
    .cl-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      flex-wrap: wrap;
    }
    .cl-name {
      font-weight: 700;
      font-size: 14px;
      color: var(--text);
    }
    .cl-summary {
      margin: 0;
      font-size: 13px;
      color: var(--muted);
      line-height: 1.5;
    }
    .cl-actions {
      margin-top: 4px;
    }
    .cl-jump {
      appearance: none;
      border: none;
      background: transparent;
      padding: 0;
      color: var(--accent);
      font-size: 12px;
      font-weight: 600;
      cursor: pointer;
    }
    .cl-jump:hover { text-decoration: underline; }

    .all-pass-box {
      display: flex;
      align-items: center;
      gap: 14px;
      border: 1px solid var(--pass-border);
      background: #f0fdf4;
      color: var(--pass-fg);
      border-radius: 12px;
      padding: 18px 20px;
    }
    .all-pass-icon {
      width: 34px;
      height: 34px;
      border-radius: 999px;
      background: var(--pass-bg);
      color: var(--pass-fg);
      display: inline-flex;
      align-items: center;
      justify-content: center;
      flex-shrink: 0;
    }
    .all-pass-icon svg { width: 18px; height: 18px; }
    .all-pass-sub { font-size: 13px; color: #166534; opacity: 0.9; margin-top: 2px; }

    .toolbar {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 10px;
      flex-wrap: wrap;
    }
    .toolbar-left {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
    }
    .filter-pills {
      display: flex;
      gap: 6px;
      flex-wrap: wrap;
    }
    .pill {
      border: 1px solid var(--border);
      background: var(--card);
      color: var(--muted);
      padding: 5px 12px;
      border-radius: 999px;
      font-size: 12px;
      cursor: pointer;
    }
    .pill.active {
      background: var(--text);
      color: #fff;
      border-color: var(--text);
    }
    .active-filter-chip {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      background: #eff6ff;
      border: 1px solid #bfdbfe;
      color: #1e40af;
      border-radius: 999px;
      padding: 4px 10px;
      font-size: 12px;
      font-weight: 500;
    }
    .chip-close {
      appearance: none;
      border: none;
      background: transparent;
      color: #1d4ed8;
      font-size: 12px;
      font-weight: 600;
      cursor: pointer;
      padding: 0 2px;
    }
    .chip-close:hover { text-decoration: underline; }
    .search-input {
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 6px 12px;
      font-size: 13px;
      min-width: 240px;
    }

    /* Tables — spacious fixed layout preventing column crushing */
    .table-wrap {
      overflow-x: auto;
      border: 1px solid var(--border);
      border-radius: 10px;
    }
    table {
      width: 100%;
      min-width: 880px;
      table-layout: fixed;
      border-collapse: collapse;
      font-size: 13px;
      text-align: left;
    }
    th, td {
      padding: 11px 14px;
      border-bottom: 1px solid var(--border);
      vertical-align: top;
      overflow-wrap: break-word;
      word-break: normal;
    }
    th {
      background: var(--subtle);
      font-weight: 600;
      color: var(--muted);
      font-size: 12px;
    }
    tr:last-child td { border-bottom: none; }
    .cell-item-title {
      font-weight: 600;
      color: var(--text);
    }
    .cell-note {
      margin-top: 6px;
      font-size: 12px;
      color: var(--muted);
    }
    .file-chips {
      display: flex;
      flex-wrap: wrap;
      gap: 4px;
      margin-top: 6px;
    }
    .file-chip {
      display: inline-flex;
      max-width: 100%;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-size: 11px;
      color: var(--muted);
      background: var(--subtle);
      border: 1px solid var(--border);
      border-radius: 6px;
      padding: 2px 7px;
    }

    .empty-cell, .empty-box {
      text-align: center;
      color: var(--muted);
      padding: 20px;
    }
    .issue-list {
      display: flex;
      flex-direction: column;
      gap: 12px;
    }
    .issue-card {
      border: 1px solid var(--border);
      border-left-width: 4px;
      border-radius: 10px;
      padding: 16px 18px;
      display: flex;
      flex-direction: column;
      gap: 10px;
    }
    .issue-card.sev-critical { border-left-color: #dc2626; }
    .issue-card.sev-high { border-left-color: #ea580c; }
    .issue-card.sev-medium { border-left-color: #d97706; }
    .issue-card.sev-low { border-left-color: #64748b; }
    .issue-head {
      display: flex;
      justify-content: space-between;
      align-items: flex-start;
      gap: 12px;
      flex-wrap: wrap;
    }
    .issue-title-wrap {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
    }
    .issue-badges { display: flex; gap: 6px; flex-wrap: wrap; }
    .mono-id {
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-size: 12px;
      background: var(--subtle);
      padding: 2px 6px;
      border-radius: 6px;
    }
    .mono-sm {
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-size: 12px;
      overflow-wrap: anywhere;
      word-break: normal;
    }
    .issue-desc { margin: 0; }
    .issue-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(260px, 1fr));
      gap: 12px;
      background: var(--subtle);
      padding: 10px 14px;
      border-radius: 8px;
    }
    .meta-k {
      display: block;
      font-size: 11px;
      color: var(--muted);
      font-weight: 600;
      margin-bottom: 2px;
    }
    .meta-v { font-size: 13px; }
    .evidence-box pre, .code-details pre {
      margin: 6px 0 0;
      padding: 10px 12px;
      background: #0f172a;
      color: #e2e8f0;
      border-radius: 8px;
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-size: 12px;
      overflow-x: auto;
      white-space: pre-wrap;
      word-break: break-word;
    }
    .recommend-box {
      background: #eff6ff;
      border: 1px solid #bfdbfe;
      color: #1e3a8a;
      padding: 10px 14px;
      border-radius: 8px;
      font-size: 13px;
    }
    .code-details summary {
      cursor: pointer;
      font-size: 12px;
      font-weight: 600;
      color: var(--accent);
    }
    .gallery-grid, .issue-figures-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(340px, 1fr));
      gap: 14px;
    }
    .embedded-fig {
      margin: 0;
      border: 1px solid var(--border);
      border-radius: 10px;
      background: var(--subtle);
      padding: 12px;
      display: flex;
      flex-direction: column;
      gap: 8px;
    }
    .embedded-fig-title {
      font-size: 13px;
      font-weight: 600;
      color: var(--text);
    }
    .embedded-fig img, .table-fig-wrap img {
      max-width: 100%;
      height: auto;
      border-radius: 6px;
      border: 1px solid var(--border);
      background: #fff;
      display: block;
    }
    .embedded-fig figcaption {
      font-size: 12px;
      color: var(--muted);
    }
    .table-fig-wrap {
      margin-top: 8px;
      max-width: 480px;
    }

    /* Appendix collapsible */
    .appendix-details {
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 14px;
      overflow: hidden;
    }
    .appendix-details > summary {
      list-style: none;
      cursor: pointer;
      padding: 16px 26px;
      font-size: 15px;
      font-weight: 600;
      color: var(--muted);
      display: flex;
      justify-content: space-between;
      align-items: center;
      user-select: none;
    }
    .appendix-details > summary::-webkit-details-marker { display: none; }
    .appendix-details > summary:hover { background: var(--subtle); color: var(--text); }
    .appendix-summary-meta {
      font-size: 12px;
      font-weight: 500;
      color: var(--muted);
    }
    .appendix-body {
      padding: 4px 26px 22px;
      border-top: 1px solid var(--border);
      display: flex;
      flex-direction: column;
      gap: 14px;
    }

    .hidden { display: none !important; }
    @media (max-width: 768px) {
      body { padding: 14px 12px 40px; }
      .hero, .section { padding: 16px; }
      .appendix-details > summary { padding: 14px 16px; }
      .appendix-body { padding: 4px 16px 16px; }
      .search-input { width: 100%; min-width: 0; }
    }
    @media print {
      body { background: #fff; padding: 0; }
      .hero-actions, .toolbar, .cl-actions { display: none !important; }
      .section, .hero, .kpi, .cl-card { break-inside: avoid; }
      .code-details[open] pre, .evidence-box pre {
        background: #f8fafc;
        color: #0f172a;
        border: 1px solid var(--border);
      }
    }
  </style>
</head>
<body>
  <main class="container">
    <header class="hero">
      <div class="hero-top">
        <div>
          <div class="brand">SciProof · 论文数据完整性与投稿审查报告</div>
          <h1>${escapeHtml(data.title)}</h1>
        </div>
        <div class="hero-actions">
          <button class="btn" type="button" id="toggle-code-btn">展开/折叠全部代码</button>
          <button class="btn btn-primary" type="button" onclick="window.print()">打印 / 另存为 PDF</button>
        </div>
      </div>

      <div class="summary-banner">
        <div class="summary-banner-top">
          <span class="badge ${risk.badgeClass}">${escapeHtml(risk.label)}</span>
          <span>${escapeHtml(risk.desc)}</span>
        </div>
        <div>${escapeHtml(data.executiveSummary)}</div>
      </div>

      <div class="meta-bar">
        <span>任务编号：<strong class="mono-sm">${escapeHtml(ctx.taskId)}</strong></span>
        <span>审查模型：<strong>${escapeHtml(ctx.modelLabel)} (${escapeHtml(ctx.modelName)})</strong></span>
        <span>Thinking Level：<strong>${escapeHtml(ctx.thinkingLevel)}</strong></span>
        <span>生成时间：<strong>${escapeHtml(formatDate(ctx.createdAt))}</strong></span>
        <span>自动清理时间：<strong>${escapeHtml(formatDate(ctx.expiresAt))}</strong></span>
      </div>
    </header>

    <section class="kpi-grid" aria-label="核心统计指标">
      <div class="kpi">
        <div class="kpi-label">清单通过项</div>
        <div class="kpi-value kpi-pass">${checklistCounts.pass} / ${checklist.length}</div>
      </div>
      <div class="kpi">
        <div class="kpi-label">未通过 / 待核实项</div>
        <div class="kpi-value${checklistIssuesCount > 0 ? " kpi-danger" : ""}">${checklistIssuesCount}</div>
      </div>
      <div class="kpi">
        <div class="kpi-label">严重 / 高风险问题</div>
        <div class="kpi-value${counts.critical + counts.high > 0 ? " kpi-danger" : ""}">${counts.critical + counts.high}</div>
      </div>
      <div class="kpi">
        <div class="kpi-label">中 / 低风险问题</div>
        <div class="kpi-value">${counts.medium + counts.low}</div>
      </div>
      <div class="kpi">
        <div class="kpi-label">核查覆盖范围</div>
        <div class="kpi-value kpi-sm">${data.manuscriptOverview.tablesChecked} 表 · ${data.manuscriptOverview.figuresChecked} 图 · ${data.manuscriptOverview.spreadsheetsChecked} 数据文件</div>
      </div>
    </section>

    <section class="section" id="checklist-section">
      <div class="section-head">
        <h2>一、核心审查清单（Audit Checklist）</h2>
        <div class="head-badges">
          ${checklistHeaderBadges.join("\n          ")}
        </div>
      </div>
      <p class="section-lead">已通过的检查项仅在此清单确认，下方不再展开细节；以下正文仅列示未通过或存在疑点的具体问题。</p>
      <div class="checklist-grid">
        ${checklistHtml}
      </div>
    </section>

    ${issuesSectionHtml}

    ${matrixSectionHtml}

    ${imageAuditSectionHtml}

    ${embeddedGallerySectionHtml}

    ${journalSectionHtml}

    <details class="appendix-details" id="appendix-section">
      <summary>
        <span>附录：上传材料清单与核查方法说明</span>
        <span class="appendix-summary-meta">共 ${ctx.files.length} 个文件 · 点击展开 ▾</span>
      </summary>
      <div class="appendix-body">
        <p class="section-lead" style="margin-top:10px">${escapeHtml(data.methodologyNotes)}</p>
        <div class="table-wrap">
          <table>
            <colgroup>
              <col style="width:48%" />
              <col style="width:16%" />
              <col style="width:14%" />
              <col style="width:22%" />
            </colgroup>
            <thead>
              <tr>
                <th>工作区文件路径</th>
                <th>分类</th>
                <th>大小</th>
                <th>上传来源</th>
              </tr>
            </thead>
            <tbody>
              ${filesRowsHtml}
            </tbody>
          </table>
        </div>
      </div>
    </details>
  </main>

  <script>
    (function () {
      var activeFilter = 'all';
      var activeChecklistId = '';
      var query = '';
      var checklistLabels = ${checklistLabelsJson};
      var pills = document.querySelectorAll('.pill[data-filter]');
      var issues = document.querySelectorAll('.issue-card');
      var matrixRows = document.querySelectorAll('#matrix-table tbody tr[data-search]');
      var searchInput = document.getElementById('search-input');
      var toggleBtn = document.getElementById('toggle-code-btn');
      var chipWrap = document.getElementById('checklist-filter-chip');
      var chipLabel = document.getElementById('checklist-filter-label');
      var clearChipBtn = document.getElementById('clear-checklist-filter');
      var emptyFilterBox = document.getElementById('issues-empty-filter');
      var codeExpanded = false;

      function applyFilters() {
        var visibleIssues = 0;
        for (var i = 0; i < issues.length; i++) {
          var card = issues[i];
          var sev = card.getAttribute('data-severity') || '';
          var cid = card.getAttribute('data-checklist-id') || '';
          var text = card.getAttribute('data-search') || '';
          var matchSev = activeFilter === 'all' || sev === activeFilter;
          var matchCl = !activeChecklistId || cid === activeChecklistId;
          var matchQ = !query || text.indexOf(query) !== -1;
          var show = matchSev && matchCl && matchQ;
          card.classList.toggle('hidden', !show);
          if (show) visibleIssues++;
        }
        if (emptyFilterBox) {
          emptyFilterBox.classList.toggle('hidden', visibleIssues > 0);
        }
        if (chipWrap && chipLabel) {
          if (activeChecklistId) {
            chipLabel.textContent = '已筛选：' + (checklistLabels[activeChecklistId] || activeChecklistId);
            chipWrap.classList.remove('hidden');
          } else {
            chipWrap.classList.add('hidden');
          }
        }
        for (var j = 0; j < matrixRows.length; j++) {
          var row = matrixRows[j];
          var rText = row.getAttribute('data-search') || '';
          row.classList.toggle('hidden', Boolean(query && rText.indexOf(query) === -1));
        }
      }

      for (var i = 0; i < pills.length; i++) {
        pills[i].addEventListener('click', function () {
          activeFilter = this.getAttribute('data-filter') || 'all';
          for (var k = 0; k < pills.length; k++) {
            pills[k].classList.toggle('active', pills[k] === this);
          }
          applyFilters();
        });
      }

      if (clearChipBtn) {
        clearChipBtn.addEventListener('click', function () {
          activeChecklistId = '';
          applyFilters();
        });
      }

      var jumpBtns = document.querySelectorAll('.cl-jump[data-jump-target]');
      for (var m = 0; m < jumpBtns.length; m++) {
        jumpBtns[m].addEventListener('click', function () {
          var targetId = this.getAttribute('data-jump-target');
          var filterCid = this.getAttribute('data-filter-checklist') || '';
          if (targetId === 'issues-section' && filterCid) {
            activeChecklistId = filterCid;
            activeFilter = 'all';
            for (var p = 0; p < pills.length; p++) {
              pills[p].classList.toggle('active', pills[p].getAttribute('data-filter') === 'all');
            }
            applyFilters();
          }
          var el = targetId ? document.getElementById(targetId) : null;
          if (el && el.scrollIntoView) {
            el.scrollIntoView({ behavior: 'smooth', block: 'start' });
          }
        });
      }

      if (searchInput) {
        searchInput.addEventListener('input', function () {
          query = (this.value || '').trim().toLowerCase();
          applyFilters();
        });
      }

      if (toggleBtn) {
        toggleBtn.addEventListener('click', function () {
          codeExpanded = !codeExpanded;
          var details = document.querySelectorAll('.code-details');
          for (var i = 0; i < details.length; i++) {
            details[i].open = codeExpanded;
          }
        });
      }
    })();
  </script>
</body>
</html>`;
}
