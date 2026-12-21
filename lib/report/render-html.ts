import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

import { getPythonBin } from "@/lib/config/env";
import type { ReportData } from "@/lib/report/schema";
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

const SEVERITY_LABEL: Record<"critical" | "high" | "medium" | "low", string> = {
  critical: "严重",
  high: "高风险",
  medium: "中风险",
  low: "低风险",
};

const VERIFICATION_LABEL: Record<
  "match" | "mismatch" | "suspicious" | "unverifiable",
  { label: string; cls: string }
> = {
  match: { label: "一致", cls: "badge-pass" },
  mismatch: { label: "不一致", cls: "badge-critical" },
  suspicious: { label: "存疑", cls: "badge-warn" },
  unverifiable: { label: "待核实/缺少原始数据", cls: "badge-muted" },
};

const IMAGE_STATUS_LABEL: Record<
  "pass" | "warning" | "issue",
  { label: string; cls: string }
> = {
  pass: { label: "通过", cls: "badge-pass" },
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
  "pass" | "warning" | "fail" | "manual_check",
  { label: string; cls: string }
> = {
  pass: { label: "符合", cls: "badge-pass" },
  warning: { label: "建议优化", cls: "badge-warn" },
  fail: { label: "不符合", cls: "badge-critical" },
  manual_check: { label: "需人工核对", cls: "badge-muted" },
};

export function renderHtmlReport(
  data: ReportData,
  ctx: ReportRenderContext
): string {
  const risk = RISK_META[data.riskLevel];
  const counts = { critical: 0, high: 0, medium: 0, low: 0 };
  for (const issue of data.issues) {
    counts[issue.severity] += 1;
  }

  const verificationRowsHtml =
    data.verificationMatrix.length === 0
      ? `<tr><td colspan="6" class="empty-cell">暂无数值对照条目</td></tr>`
      : data.verificationMatrix
          .map((row) => {
            const st = VERIFICATION_LABEL[row.status];
            return `
            <tr data-search="${escapeHtml(
              `${row.item} ${row.manuscriptClaim} ${row.rawDataResult} ${row.notes}`
            ).toLowerCase()}">
              <td><strong>${escapeHtml(row.item)}</strong></td>
              <td>${escapeHtml(row.manuscriptClaim)}</td>
              <td>${escapeHtml(row.rawDataResult)}</td>
              <td><span class="badge ${st.cls}">${escapeHtml(st.label)}</span></td>
              <td class="mono-sm">${escapeHtml(row.sourceFiles.join(", ") || "-")}</td>
              <td>${escapeHtml(row.notes || "-")}</td>
            </tr>`;
          })
          .join("\n");

  const issuesHtml =
    data.issues.length === 0
      ? `<div class="empty-box">未检测到明显的数据异常或冲突问题。</div>`
      : data.issues
          .map((issue) => {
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
                const uri = ctx.resolvedImages?.[fp.trim()];
                if (!uri) return "";
                return `<figure class="embedded-fig">
                  <img src="${uri}" alt="${escapeHtml(issue.title)}" loading="lazy" />
                  <figcaption class="mono-sm">${escapeHtml(fp)}</figcaption>
                </figure>`;
              })
              .filter(Boolean)
              .join("\n");
            const issueFiguresBlock = issueFigures
              ? `<div class="issue-figures-grid">${issueFigures}</div>`
              : "";
            return `
            <article class="issue-card sev-${escapeHtml(issue.severity)}" data-severity="${escapeHtml(issue.severity)}" data-search="${escapeHtml(
              `${issue.id} ${issue.title} ${issue.category} ${issue.description} ${issue.manuscriptLocation} ${issue.rawDataLocation} ${issue.evidence} ${issue.recommendation}`
            ).toLowerCase()}">
              <div class="issue-head">
                <div class="issue-title-wrap">
                  <span class="mono-id">${escapeHtml(issue.id)}</span>
                  <h3>${escapeHtml(issue.title)}</h3>
                </div>
                <div class="issue-badges">
                  <span class="badge badge-outline">${escapeHtml(issue.category)}</span>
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
                  <span class="meta-v">${escapeHtml(issue.rawDataLocation || "-")}</span>
                </div>
              </div>
              <div class="evidence-box">
                <div class="meta-k">核查证据</div>
                <pre>${escapeHtml(issue.evidence)}</pre>
              </div>
              ${issueFiguresBlock}
              <div class="recommend-box">
                <strong>修改建议：</strong>${escapeHtml(issue.recommendation)}
              </div>
              ${codeBlock}
            </article>`;
          })
          .join("\n");

  const imageRowsHtml =
    data.imageAudit.length === 0
      ? `<tr><td colspan="4" class="empty-cell">本次上传材料未包含需要检查的插图，或未记录插图核查项。</td></tr>`
      : data.imageAudit
          .map((img) => {
            const st = IMAGE_STATUS_LABEL[img.status];
            const figUri = img.figurePath
              ? ctx.resolvedImages?.[img.figurePath.trim()]
              : undefined;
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

  const journalSectionHtml = data.journalCompliance
    ? (() => {
        const jc = data.journalCompliance;
        const overall = JOURNAL_OVERALL_LABEL[jc.overallStatus];
        const rows =
          jc.items.length === 0
            ? `<tr><td colspan="5" class="empty-cell">未列出具体投稿规范检查项</td></tr>`
            : jc.items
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
        return `
        <section class="section" id="journal-section">
          <div class="section-head">
            <h2>四、期刊投稿规范审查</h2>
            <span class="badge ${overall.cls}">${escapeHtml(overall.label)}</span>
          </div>
          <p class="section-lead">${escapeHtml(jc.targetGuidelinesSummary)}</p>
          <div class="table-wrap">
            <table>
              <thead>
                <tr>
                  <th style="width:12%">检查维度</th>
                  <th style="width:24%">投稿要求</th>
                  <th style="width:12%">状态</th>
                  <th style="width:26%">当前稿件情况</th>
                  <th style="width:26%">修改建议</th>
                </tr>
              </thead>
              <tbody>
                ${rows}
              </tbody>
            </table>
          </div>
        </section>`;
      })()
    : "";

  const embeddedGalleryItems = (data.embeddedFigures ?? [])
    .map((fig) => {
      const uri = ctx.resolvedImages?.[fig.path.trim()];
      if (!uri) return "";
      return `<figure class="embedded-fig">
        <div class="embedded-fig-title">${escapeHtml(fig.title)}</div>
        <img src="${uri}" alt="${escapeHtml(fig.title)}" loading="lazy" />
        ${
          fig.caption
            ? `<figcaption>${escapeHtml(fig.caption)}</figcaption>`
            : `<figcaption class="mono-sm">${escapeHtml(fig.path)}</figcaption>`
        }
      </figure>`;
    })
    .filter(Boolean);

  const embeddedGallerySectionHtml =
    embeddedGalleryItems.length > 0
      ? `<section class="section" id="embedded-figures-section">
          <div class="section-head">
            <h2>可视化重算与取证对比图集</h2>
            <span class="badge badge-outline">共 ${embeddedGalleryItems.length} 幅内嵌图表</span>
          </div>
          <div class="gallery-grid">
            ${embeddedGalleryItems.join("\n")}
          </div>
        </section>`
      : "";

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
      --warn-bg: #fef3c7;
      --warn-fg: #92400e;
      --high-bg: #ffedd5;
      --high-fg: #9a3412;
      --crit-bg: #fee2e2;
      --crit-fg: #991b1b;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 28px 18px 64px;
      background: var(--bg);
      color: var(--text);
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Noto Sans SC", "PingFang SC", "Microsoft YaHei", sans-serif;
      line-height: 1.65;
      font-size: 14px;
    }
    .container {
      max-width: 1100px;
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
      gap: 12px 24px;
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
      grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
      gap: 12px;
    }
    .kpi {
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 14px 16px;
    }
    .kpi-label { font-size: 12px; color: var(--muted); }
    .kpi-value { font-size: 24px; font-weight: 700; margin-top: 4px; }
    .section {
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 14px;
      padding: 22px 24px;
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
    .toolbar {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 10px;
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
      padding: 5px 11px;
      border-radius: 999px;
      font-size: 12px;
      cursor: pointer;
    }
    .pill.active {
      background: var(--text);
      color: #fff;
      border-color: var(--text);
    }
    .search-input {
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 6px 11px;
      font-size: 13px;
      min-width: 220px;
    }
    .table-wrap {
      overflow-x: auto;
      border: 1px solid var(--border);
      border-radius: 10px;
    }
    table {
      width: 100%;
      border-collapse: collapse;
      font-size: 13px;
      text-align: left;
    }
    th, td {
      padding: 10px 12px;
      border-bottom: 1px solid var(--border);
      vertical-align: top;
    }
    th {
      background: var(--subtle);
      font-weight: 600;
      color: var(--muted);
      font-size: 12px;
    }
    tr:last-child td { border-bottom: none; }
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
      padding: 16px;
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
      word-break: break-all;
    }
    .issue-desc { margin: 0; }
    .issue-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
      gap: 10px;
      background: var(--subtle);
      padding: 10px 12px;
      border-radius: 8px;
    }
    .meta-k {
      display: block;
      font-size: 11px;
      color: var(--muted);
      font-weight: 600;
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
      padding: 10px 12px;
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
      grid-template-columns: repeat(auto-fit, minmax(300px, 1fr));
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
      max-width: 420px;
    }
    .hidden { display: none !important; }
    @media print {
      body { background: #fff; padding: 0; }
      .hero-actions, .toolbar { display: none !important; }
      .section, .hero, .kpi { break-inside: avoid; }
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
        <div class="kpi-label">严重 / 高风险问题</div>
        <div class="kpi-value">${counts.critical + counts.high}</div>
      </div>
      <div class="kpi">
        <div class="kpi-label">中 / 低风险问题</div>
        <div class="kpi-value">${counts.medium + counts.low}</div>
      </div>
      <div class="kpi">
        <div class="kpi-label">已核查数据表格</div>
        <div class="kpi-value">${data.manuscriptOverview.spreadsheetsChecked}</div>
      </div>
      <div class="kpi">
        <div class="kpi-label">已核查论文表 / 图</div>
        <div class="kpi-value">${data.manuscriptOverview.tablesChecked} / ${data.manuscriptOverview.figuresChecked}</div>
      </div>
      <div class="kpi">
        <div class="kpi-label">上传材料文件数</div>
        <div class="kpi-value">${ctx.files.length}</div>
      </div>
    </section>

    <section class="section">
      <div class="section-head">
        <h2>一、数值交叉核验矩阵</h2>
        <span class="badge badge-outline">共 ${data.verificationMatrix.length} 项对照</span>
      </div>
      <div class="table-wrap">
        <table id="matrix-table">
          <thead>
            <tr>
              <th style="width:16%">核查项</th>
              <th style="width:20%">论文报告值</th>
              <th style="width:22%">原始数据重算结果</th>
              <th style="width:12%">核验状态</th>
              <th style="width:14%">来源文件</th>
              <th style="width:16%">备注</th>
            </tr>
          </thead>
          <tbody>
            ${verificationRowsHtml}
          </tbody>
        </table>
      </div>
    </section>

    <section class="section">
      <div class="section-head">
        <h2>二、发现的问题与疑点详情</h2>
        <span class="badge badge-outline">共 ${data.issues.length} 项</span>
      </div>
      <div class="toolbar">
        <div class="filter-pills" role="group" aria-label="按严重程度筛选">
          <button class="pill active" type="button" data-filter="all">全部 (${data.issues.length})</button>
          <button class="pill" type="button" data-filter="critical">严重 (${counts.critical})</button>
          <button class="pill" type="button" data-filter="high">高风险 (${counts.high})</button>
          <button class="pill" type="button" data-filter="medium">中风险 (${counts.medium})</button>
          <button class="pill" type="button" data-filter="low">低风险 (${counts.low})</button>
        </div>
        <input class="search-input" id="search-input" type="search" placeholder="搜索问题、表格、文件名…" />
      </div>
      <div class="issue-list" id="issue-list">
        ${issuesHtml}
      </div>
    </section>

    <section class="section">
      <div class="section-head">
        <h2>三、插图与实验图像核查</h2>
        <span class="badge badge-outline">共 ${data.imageAudit.length} 项</span>
      </div>
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th style="width:26%">图像文件 / 来源</th>
              <th style="width:20%">核查方法</th>
              <th style="width:12%">结论</th>
              <th style="width:42%">检查结果与说明</th>
            </tr>
          </thead>
          <tbody>
            ${imageRowsHtml}
          </tbody>
        </table>
      </div>
    </section>

    ${embeddedGallerySectionHtml}

    ${journalSectionHtml}

    <section class="section">
      <div class="section-head">
        <h2>${data.journalCompliance ? "五" : "四"}、上传材料清单与核查方法说明</h2>
      </div>
      <p class="section-lead">${escapeHtml(data.methodologyNotes)}</p>
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th style="width:48%">工作区文件路径</th>
              <th style="width:16%">分类</th>
              <th style="width:14%">大小</th>
              <th style="width:22%">上传来源</th>
            </tr>
          </thead>
          <tbody>
            ${filesRowsHtml}
          </tbody>
        </table>
      </div>
    </section>
  </main>

  <script>
    (function () {
      var activeFilter = 'all';
      var query = '';
      var pills = document.querySelectorAll('.pill[data-filter]');
      var issues = document.querySelectorAll('.issue-card');
      var matrixRows = document.querySelectorAll('#matrix-table tbody tr[data-search]');
      var searchInput = document.getElementById('search-input');
      var toggleBtn = document.getElementById('toggle-code-btn');
      var codeExpanded = false;

      function applyFilters() {
        for (var i = 0; i < issues.length; i++) {
          var card = issues[i];
          var sev = card.getAttribute('data-severity');
          var text = card.getAttribute('data-search') || '';
          var matchSev = activeFilter === 'all' || sev === activeFilter;
          var matchQ = !query || text.indexOf(query) !== -1;
          card.classList.toggle('hidden', !(matchSev && matchQ));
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
