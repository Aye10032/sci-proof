"use client";

import * as React from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  AlertCircleIcon,
  ArchiveIcon,
  BrainCircuitIcon,
  CheckCircle2Icon,
  ClockIcon,
  CpuIcon,
  FileSpreadsheetIcon,
  FileTextIcon,
  FolderUpIcon,
  GlobeIcon,
  ImageIcon,
  PresentationIcon,
  SparklesIcon,
  Trash2Icon,
  UploadCloudIcon,
  XIcon,
} from "lucide-react";

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import {
  Field,
  FieldDescription,
  FieldGroup,
  FieldLabel,
} from "@/components/ui/field";
import { Spinner } from "@/components/ui/spinner";
import { Textarea } from "@/components/ui/textarea";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import type { QueueSummary } from "@/lib/agent/scheduler";
import type {
  ModelProfileId,
  PublicAppConfig,
  ThinkingLevel,
} from "@/lib/config/env";
import { deriveTitleFromUploadNames } from "@/lib/storage/task-title";
import { cn } from "@/lib/utils";

interface RecentTaskEntry {
  id: string;
  title?: string;
  createdAt: string;
  expiresAt: string;
  modelLabel: string;
  fileCount: number;
  hasGuidelines: boolean;
}

const RECENT_TASKS_KEY = "sciproof_recent_tasks";
const RECENT_TASKS_EVENT = "sciproof:recent-tasks";
const EMPTY_RECENT_TASKS: RecentTaskEntry[] = [];

let cachedRecentRaw: string | null = null;
let cachedRecentList: RecentTaskEntry[] = EMPTY_RECENT_TASKS;

function subscribeRecentTasks(onStoreChange: () => void): () => void {
  if (typeof window === "undefined") return () => {};
  const handler = () => onStoreChange();
  window.addEventListener("storage", handler);
  window.addEventListener(RECENT_TASKS_EVENT, handler);
  return () => {
    window.removeEventListener("storage", handler);
    window.removeEventListener(RECENT_TASKS_EVENT, handler);
  };
}

function getRecentTasksSnapshot(): RecentTaskEntry[] {
  if (typeof window === "undefined") return EMPTY_RECENT_TASKS;
  try {
    const raw = window.localStorage.getItem(RECENT_TASKS_KEY);
    if (raw === cachedRecentRaw) {
      return cachedRecentList;
    }
    cachedRecentRaw = raw;
    if (!raw) {
      cachedRecentList = EMPTY_RECENT_TASKS;
      return cachedRecentList;
    }
    const parsed = JSON.parse(raw) as RecentTaskEntry[];
    const now = Date.now();
    cachedRecentList = parsed
      .filter(
        (item) =>
          item &&
          typeof item.id === "string" &&
          (!item.expiresAt || Date.parse(item.expiresAt) > now)
      )
      .slice(0, 8);
    return cachedRecentList;
  } catch {
    cachedRecentList = EMPTY_RECENT_TASKS;
    return cachedRecentList;
  }
}

function getRecentTasksServerSnapshot(): RecentTaskEntry[] {
  return EMPTY_RECENT_TASKS;
}

const THINKING_OPTIONS: Array<{
  value: ThinkingLevel;
  label: string;
  hint: string;
}> = [
  { value: "none", label: "关闭", hint: "快速响应，跳过深度思考" },
  { value: "low", label: "低", hint: "轻量推理，节省耗时" },
  { value: "medium", label: "中", hint: "平衡速度与推理深度" },
  { value: "high", label: "高", hint: "深度推演，适合复杂数据核查" },
  { value: "provider-default", label: "默认", hint: "沿用模型服务端默认策略" },
];

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function formatContextWindow(tokens: number): string {
  if (tokens >= 1000) {
    return `${Math.round(tokens / 1024)}K`;
  }
  return String(tokens);
}

function getFileTypeMeta(name: string): {
  label: string;
  Icon: React.ComponentType<{ className?: string }>;
} {
  const lower = name.toLowerCase();
  if (lower.endsWith(".zip")) {
    return { label: "压缩包", Icon: ArchiveIcon };
  }
  if (/\.(docx?|txt|md|rtf)$/i.test(lower)) {
    return { label: "论文稿件", Icon: FileTextIcon };
  }
  if (/\.(xlsx?|csv|tsv)$/i.test(lower)) {
    return { label: "原始数据", Icon: FileSpreadsheetIcon };
  }
  if (/\.(png|jpe?g|webp|tiff?|bmp)$/i.test(lower)) {
    return { label: "实验插图", Icon: ImageIcon };
  }
  if (/\.(pptx?)$/i.test(lower)) {
    return { label: "演示文稿", Icon: PresentationIcon };
  }
  return { label: "其他文件", Icon: FileTextIcon };
}

export function AuditWorkbench({
  config,
  initialQueue,
}: {
  config: PublicAppConfig;
  initialQueue?: QueueSummary;
}) {
  const router = useRouter();
  const fileInputRef = React.useRef<HTMLInputElement | null>(null);

  const initialModel: ModelProfileId = config.models.online.configured
    ? "online"
    : config.models.local.configured
      ? "local"
      : "online";

  const [files, setFiles] = React.useState<File[]>([]);
  const [isDragging, setIsDragging] = React.useState(false);
  const [journalGuidelines, setJournalGuidelines] = React.useState("");
  const [modelProfile, setModelProfile] =
    React.useState<ModelProfileId>(initialModel);
  const [thinkingLevel, setThinkingLevel] = React.useState<ThinkingLevel>(
    config.models[initialModel].defaultThinking
  );
  const [submitting, setSubmitting] = React.useState(false);
  const [errorMsg, setErrorMsg] = React.useState<string | null>(null);
  const [queueStatus, setQueueStatus] = React.useState<QueueSummary>(
    initialQueue ?? { runningCount: 0, queuedCount: 0, maxConcurrent: 1 }
  );

  React.useEffect(() => {
    let active = true;

    const fetchQueueStatus = async () => {
      try {
        const res = await fetch("/api/tasks", { cache: "no-store" });
        if (!res.ok) return;
        const data = (await res.json()) as Partial<QueueSummary>;
        if (
          active &&
          typeof data.runningCount === "number" &&
          typeof data.queuedCount === "number" &&
          typeof data.maxConcurrent === "number"
        ) {
          setQueueStatus({
            runningCount: data.runningCount,
            queuedCount: data.queuedCount,
            maxConcurrent: data.maxConcurrent,
          });
        }
      } catch {
        // Ignore transient polling failures.
      }
    };

    const onFocus = () => {
      void fetchQueueStatus();
    };
    window.addEventListener("focus", onFocus);
    const timer = setInterval(() => {
      void fetchQueueStatus();
    }, 10_000);

    return () => {
      active = false;
      window.removeEventListener("focus", onFocus);
      clearInterval(timer);
    };
  }, []);

  const isQueueBusy = queueStatus.runningCount >= queueStatus.maxConcurrent;
  const aheadWhenSubmitted = queueStatus.runningCount + queueStatus.queuedCount;
  const recentTasks = React.useSyncExternalStore(
    subscribeRecentTasks,
    getRecentTasksSnapshot,
    getRecentTasksServerSnapshot
  );
  const backfilledIdsRef = React.useRef<Set<string>>(new Set());

  React.useEffect(() => {
    const missing = recentTasks.filter(
      (item) => !item.title && !backfilledIdsRef.current.has(item.id)
    );
    if (missing.length === 0) return;
    for (const item of missing) {
      backfilledIdsRef.current.add(item.id);
    }

    let active = true;
    void Promise.all(
      missing.map(async (item) => {
        try {
          const res = await fetch(`/api/tasks/${encodeURIComponent(item.id)}`, {
            cache: "no-store",
          });
          if (!res.ok) return null;
          const data = (await res.json()) as { meta?: { title?: string } };
          const title = data.meta?.title?.trim();
          return title ? { id: item.id, title } : null;
        } catch {
          return null;
        }
      })
    ).then((results) => {
      if (!active) return;
      const found = new Map<string, string>();
      for (const r of results) {
        if (r) found.set(r.id, r.title);
      }
      if (found.size === 0) return;
      try {
        const raw = window.localStorage.getItem(RECENT_TASKS_KEY);
        if (!raw) return;
        const parsed = JSON.parse(raw) as RecentTaskEntry[];
        let changed = false;
        const updated = parsed.map((entry) => {
          const nextTitle = found.get(entry.id);
          if (nextTitle && !entry.title) {
            changed = true;
            return { ...entry, title: nextTitle };
          }
          return entry;
        });
        if (changed) {
          window.localStorage.setItem(
            RECENT_TASKS_KEY,
            JSON.stringify(updated)
          );
          window.dispatchEvent(new Event(RECENT_TASKS_EVENT));
        }
      } catch {
        // Ignore storage errors.
      }
    });

    return () => {
      active = false;
    };
  }, [recentTasks]);

  const totalBytes = React.useMemo(
    () => files.reduce((sum, f) => sum + f.size, 0),
    [files]
  );
  const maxBytes = config.maxUploadMb * 1024 * 1024;
  const isOverSize = totalBytes > maxBytes;

  const selectedModel = config.models[modelProfile];
  const hasAnyConfiguredModel =
    config.models.local.configured || config.models.online.configured;
  const hasGuidelines = journalGuidelines.trim().length > 0;

  const appendFiles = React.useCallback((incoming: FileList | File[]) => {
    const list = Array.from(incoming);
    if (list.length === 0) return;
    setErrorMsg(null);
    setFiles((prev) => {
      const seen = new Set(prev.map((f) => `${f.name}:${f.size}:${f.lastModified}`));
      const next = [...prev];
      for (const file of list) {
        const key = `${file.name}:${file.size}:${file.lastModified}`;
        if (!seen.has(key)) {
          seen.add(key);
          next.push(file);
        }
      }
      return next;
    });
  }, []);

  const removeFileAt = (idx: number) => {
    setFiles((prev) => prev.filter((_, i) => i !== idx));
  };

  const handleModelChange = (nextValues: string[]) => {
    const next = nextValues[0] as ModelProfileId | undefined;
    if (!next) return;
    setModelProfile(next);
    setThinkingLevel(config.models[next].defaultThinking);
    setErrorMsg(null);
  };

  const handleThinkingChange = (nextValues: string[]) => {
    const next = nextValues[0] as ThinkingLevel | undefined;
    if (!next) return;
    setThinkingLevel(next);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);

    if (files.length === 0) {
      setErrorMsg("请先上传论文稿件、原始数据表格、插图或打包后的 .zip 压缩包。");
      return;
    }
    if (isOverSize) {
      setErrorMsg(
        `当前文件总大小为 ${formatBytes(totalBytes)}，已超出上限 ${config.maxUploadMb} MB。`
      );
      return;
    }
    if (!selectedModel.configured) {
      setErrorMsg(
        `所选的“${selectedModel.label}”尚未在环境变量中配置完成，请切换模型或先补充 .env 配置。`
      );
      return;
    }

    setSubmitting(true);
    try {
      const formData = new FormData();
      formData.append("modelProfile", modelProfile);
      formData.append("thinkingLevel", thinkingLevel);
      formData.append("journalGuidelines", journalGuidelines);
      for (const file of files) {
        formData.append("files", file);
      }

      const res = await fetch("/api/tasks", {
        method: "POST",
        body: formData,
      });
      const json = (await res.json()) as {
        taskId?: string;
        meta?: {
          id: string;
          title?: string;
          createdAt: string;
          expiresAt: string;
          modelLabel: string;
          files: unknown[];
          hasJournalGuidelines: boolean;
        };
        error?: string;
      };

      if (!res.ok || !json.taskId) {
        throw new Error(json.error || "提交审查任务失败");
      }

      if (json.meta) {
        const entry: RecentTaskEntry = {
          id: json.meta.id,
          title:
            json.meta.title ||
            deriveTitleFromUploadNames(files.map((f) => f.name)),
          createdAt: json.meta.createdAt,
          expiresAt: json.meta.expiresAt,
          modelLabel: json.meta.modelLabel,
          fileCount: json.meta.files.length,
          hasGuidelines: json.meta.hasJournalGuidelines,
        };
        try {
          const next = [
            entry,
            ...recentTasks.filter((t) => t.id !== entry.id),
          ].slice(0, 8);
          window.localStorage.setItem(RECENT_TASKS_KEY, JSON.stringify(next));
          window.dispatchEvent(new Event(RECENT_TASKS_EVENT));
        } catch {
          // Ignore storage errors.
        }
      }

      router.push(`/tasks/${json.taskId}`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "创建任务失败");
      setSubmitting(false);
    }
  };

  const clearRecentTasks = () => {
    try {
      window.localStorage.removeItem(RECENT_TASKS_KEY);
      window.dispatchEvent(new Event(RECENT_TASKS_EVENT));
    } catch {
      // Ignore storage errors.
    }
  };

  return (
    <div className="mx-auto flex w-full max-w-6xl flex-col gap-6 px-4 py-8 sm:px-6">
      <section className="flex flex-col gap-2">
        <h1 className="text-2xl font-semibold tracking-tight sm:text-3xl">
          论文与原始数据交叉审查工作台
        </h1>
        <p className="max-w-3xl text-sm text-muted-foreground">
          上传论文正文、原始实验数据（Excel/CSV）及论文插图或打包压缩包，AI
          Agent
          将在隔离工作区中自动编写并运行 Python
          脚本重算检验数值一致性、异常重复与图像复用风险，并生成可下载的独立
          HTML 审查报告。
        </p>
      </section>

      <form
        onSubmit={handleSubmit}
        className="grid grid-cols-1 items-start gap-6 lg:grid-cols-12"
      >
        <div className="flex flex-col gap-6 lg:col-span-7">
          <Card>
            <CardHeader>
              <CardTitle>1. 上传论文稿件与原始数据材料</CardTitle>
              <CardDescription>
                支持多文件直接上传，或打包成 .zip 压缩包一并上传（单次上限{" "}
                {config.maxUploadMb} MB）
              </CardDescription>
            </CardHeader>
            <CardContent className="flex flex-col gap-4">
              <div
                role="button"
                tabIndex={0}
                onClick={() => fileInputRef.current?.click()}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    fileInputRef.current?.click();
                  }
                }}
                onDragOver={(e) => {
                  e.preventDefault();
                  setIsDragging(true);
                }}
                onDragLeave={(e) => {
                  e.preventDefault();
                  setIsDragging(false);
                }}
                onDrop={(e) => {
                  e.preventDefault();
                  setIsDragging(false);
                  if (e.dataTransfer.files?.length) {
                    appendFiles(e.dataTransfer.files);
                  }
                }}
                className={cn(
                  "flex cursor-pointer flex-col items-center justify-center gap-3 rounded-2xl border-2 border-dashed px-6 py-8 text-center transition-colors outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/30",
                  isDragging
                    ? "border-primary bg-muted/60"
                    : "border-border bg-muted/20 hover:bg-muted/40"
                )}
              >
                <span className="flex size-12 items-center justify-center rounded-2xl bg-background border shadow-xs">
                  <UploadCloudIcon className="size-5 text-muted-foreground" />
                </span>
                <div className="flex flex-col gap-1">
                  <span className="text-sm font-medium">
                    拖拽文件或 .zip 压缩包到此处，或点击选择文件
                  </span>
                  <span className="text-xs text-muted-foreground">
                    建议包含论文正文 + 原始表格数据 + 实验插图，AI 将自动关联核查
                  </span>
                </div>
                <div className="flex flex-wrap justify-center gap-1.5 pt-1">
                  <Badge variant="secondary">论文: .docx / .doc / .txt / .md</Badge>
                  <Badge variant="secondary">数据: .xlsx / .xls / .csv / .tsv</Badge>
                  <Badge variant="secondary">图表: .png / .jpg / .pptx / .ppt</Badge>
                  <Badge variant="secondary">打包: .zip</Badge>
                </div>
                <input
                  ref={fileInputRef}
                  type="file"
                  multiple
                  accept=".docx,.doc,.txt,.md,.rtf,.xlsx,.xls,.csv,.tsv,.png,.jpg,.jpeg,.webp,.tif,.tiff,.bmp,.pptx,.ppt,.zip"
                  className="hidden"
                  onChange={(e) => {
                    if (e.target.files?.length) {
                      appendFiles(e.target.files);
                    }
                    e.target.value = "";
                  }}
                />
              </div>

              {files.length > 0 && (
                <div className="flex flex-col gap-2">
                  <div className="flex items-center justify-between text-xs text-muted-foreground">
                    <span>
                      已选 {files.length} 个文件（合计{" "}
                      <span
                        className={cn(
                          "font-medium",
                          isOverSize ? "text-destructive" : "text-foreground"
                        )}
                      >
                        {formatBytes(totalBytes)}
                      </span>{" "}
                      / {config.maxUploadMb} MB）
                    </span>
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      onClick={() => setFiles([])}
                    >
                      <Trash2Icon data-icon="inline-start" />
                      清空列表
                    </Button>
                  </div>

                  <div className="flex max-h-60 flex-col gap-1.5 overflow-y-auto rounded-2xl border bg-muted/20 p-2">
                    {files.map((file, idx) => {
                      const meta = getFileTypeMeta(file.name);
                      const FileIcon = meta.Icon;
                      return (
                        <div
                          key={`${file.name}-${file.size}-${file.lastModified}`}
                          className="flex items-center justify-between gap-2 rounded-xl bg-background px-3 py-2 text-sm border"
                        >
                          <div className="flex min-w-0 items-center gap-2.5">
                            <FileIcon className="size-4 shrink-0 text-muted-foreground" />
                            <span className="truncate font-medium">
                              {file.name}
                            </span>
                          </div>
                          <div className="flex shrink-0 items-center gap-2">
                            <Badge variant="outline">{meta.label}</Badge>
                            <span className="text-xs text-muted-foreground tabular-nums">
                              {formatBytes(file.size)}
                            </span>
                            <Button
                              type="button"
                              variant="ghost"
                              size="icon-xs"
                              aria-label={`移除 ${file.name}`}
                              onClick={() => removeFileAt(idx)}
                            >
                              <XIcon />
                            </Button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <CardTitle>2. 期刊投稿要求（可选）</CardTitle>
                <Badge variant={hasGuidelines ? "default" : "secondary"}>
                  {hasGuidelines
                    ? "已启用双阶段审查（数据 + 投稿规范）"
                    : "未填写 · 仅执行数据核查"}
                </Badge>
              </div>
              <CardDescription>
                如即将投稿，可将目标期刊的 Author Guidelines / 投稿要求粘贴到下方，AI
                将在完成数据审查后额外对照检查论文格式、字数、结构与声明是否符合要求。
              </CardDescription>
            </CardHeader>
            <CardContent>
              <FieldGroup>
                <Field>
                  <FieldLabel htmlFor="journal-guidelines">
                    目标期刊投稿规范文本
                  </FieldLabel>
                  <Textarea
                    id="journal-guidelines"
                    rows={7}
                    value={journalGuidelines}
                    onChange={(e) => setJournalGuidelines(e.target.value)}
                    placeholder="例如：
- 字数要求：正文不超过 5000 词，摘要不超过 250 词（结构化摘要：Background, Methods, Results, Conclusions）
- 格式要求：Times New Roman 12pt，双倍行距，行号连续
- 图表与引用：最多 6 张图表，参考文献采用 Vancouver 数字上标格式
- 伦理声明：需包含伦理审批号、利益冲突声明、数据可用性声明 (Data Availability Statement)"
                  />
                  <FieldDescription>
                    留空则跳过期刊规范检查，仅专注进行数据一致性、异常排查与图像核查。
                  </FieldDescription>
                </Field>
              </FieldGroup>
            </CardContent>
          </Card>
        </div>

        <div className="flex flex-col gap-6 lg:col-span-5">
          <Card>
            <CardHeader>
              <CardTitle>3. 模型与推理设置</CardTitle>
            </CardHeader>
            <CardContent className="flex flex-col gap-5">
              <FieldGroup>
                <Field>
                  <FieldLabel>选择分析模型</FieldLabel>
                  <ToggleGroup
                    value={[modelProfile]}
                    onValueChange={handleModelChange}
                    className="grid w-full grid-cols-2 gap-2"
                  >
                    <ToggleGroupItem
                      value="local"
                      variant="outline"
                      disabled={!config.models.local.configured}
                      className="h-auto flex-col items-start gap-1 rounded-2xl px-3 py-2.5 text-left"
                    >
                      <div className="flex w-full items-center justify-between gap-1">
                        <span className="flex items-center gap-1.5 font-medium">
                          <CpuIcon className="size-3.5" />
                          {config.models.local.label}
                        </span>
                        <Badge
                          variant={
                            config.models.local.configured
                              ? "secondary"
                              : "outline"
                          }
                        >
                          {config.models.local.configured ? "就绪" : "未配置"}
                        </Badge>
                      </div>
                      <span className="w-full truncate font-mono text-xs text-muted-foreground">
                        {config.models.local.modelName
                          ? `${config.models.local.modelName} · ${formatContextWindow(
                              config.models.local.contextWindow
                            )}`
                          : "未设置 LOCAL_MODEL_NAME"}
                      </span>
                    </ToggleGroupItem>

                    <ToggleGroupItem
                      value="online"
                      variant="outline"
                      disabled={!config.models.online.configured}
                      className="h-auto flex-col items-start gap-1 rounded-2xl px-3 py-2.5 text-left"
                    >
                      <div className="flex w-full items-center justify-between gap-1">
                        <span className="flex items-center gap-1.5 font-medium">
                          <GlobeIcon className="size-3.5" />
                          {config.models.online.label}
                        </span>
                        <Badge
                          variant={
                            config.models.online.configured
                              ? "secondary"
                              : "outline"
                          }
                        >
                          {config.models.online.configured ? "就绪" : "未配置"}
                        </Badge>
                      </div>
                      <span className="w-full truncate font-mono text-xs text-muted-foreground">
                        {config.models.online.modelName
                          ? `${config.models.online.modelName} · ${formatContextWindow(
                              config.models.online.contextWindow
                            )}`
                          : "未设置 ONLINE_MODEL_NAME"}
                      </span>
                    </ToggleGroupItem>
                  </ToggleGroup>
                  <FieldDescription>
                    涉密未发表原始数据建议优先使用本地模型；复杂多模态与深度统计审查推荐在线大模型。上下文接近模型窗口{" "}
                    {Math.round(config.compactThreshold * 100)}% 时将自动触发压缩。
                  </FieldDescription>
                </Field>

                <Field>
                  <FieldLabel className="flex items-center gap-1.5">
                    <BrainCircuitIcon className="size-3.5 text-muted-foreground" />
                    Thinking Level（思考强度）
                  </FieldLabel>
                  <ToggleGroup
                    value={[thinkingLevel]}
                    onValueChange={handleThinkingChange}
                    className="grid w-full grid-cols-5 gap-1.5"
                  >
                    {THINKING_OPTIONS.map((opt) => (
                      <ToggleGroupItem
                        key={opt.value}
                        value={opt.value}
                        variant="outline"
                        size="sm"
                        className="w-full justify-center"
                      >
                        {opt.label}
                      </ToggleGroupItem>
                    ))}
                  </ToggleGroup>
                  <FieldDescription>
                    {
                      THINKING_OPTIONS.find((o) => o.value === thinkingLevel)
                        ?.hint
                    }
                    （若所用模型接口不支持该参数，系统将自动降级为默认推理模式）。
                  </FieldDescription>
                </Field>
              </FieldGroup>

              {!hasAnyConfiguredModel && (
                <Alert variant="destructive">
                  <AlertCircleIcon />
                  <AlertTitle>尚未配置可用模型</AlertTitle>
                  <AlertDescription>
                    请在项目根目录创建 <code className="font-mono">.env.local</code>{" "}
                    （可参考 <code className="font-mono">.env.example</code>），配置{" "}
                    <code className="font-mono">LOCAL_MODEL_*</code> 或{" "}
                    <code className="font-mono">ONLINE_MODEL_*</code> 后重启服务。
                  </AlertDescription>
                </Alert>
              )}

              {hasAnyConfiguredModel && !selectedModel.configured && (
                <Alert variant="destructive">
                  <AlertCircleIcon />
                  <AlertTitle>当前所选模型未配置完整</AlertTitle>
                  <AlertDescription>
                    请切换为已就绪的另一个模型，或在环境变量中补充对应模型的 URL、API
                    Key 与名称。
                  </AlertDescription>
                </Alert>
              )}

              <Alert>
                <ClockIcon />
                <AlertTitle>临时工作区与 {config.retentionDays} 天自动清理</AlertTitle>
                <AlertDescription>
                  上传的论文与原始数据仅存放于本次任务的临时隔离工作区，不做永久保存，
                  {config.retentionDays} 天后将自动彻底删除（您也可在报告页面随时手动立即删除）。
                </AlertDescription>
              </Alert>

              {isQueueBusy && (
                <Alert>
                  <ClockIcon />
                  <AlertTitle>当前有审查任务正在进行，提交后将自动排队</AlertTitle>
                  <AlertDescription>
                    为保证核查稳定性与算力资源，系统同时仅允许执行 {queueStatus.maxConcurrent} 个审查任务（单人串行）。现在提交将排在等待队列第{" "}
                    {queueStatus.queuedCount + 1} 位（前方共 {aheadWhenSubmitted} 个任务），前序任务结束或取消后将自动开始，您也可随时在任务页手动取消排队。
                  </AlertDescription>
                </Alert>
              )}

              {errorMsg && (
                <Alert variant="destructive">
                  <AlertCircleIcon />
                  <AlertTitle>无法启动审查</AlertTitle>
                  <AlertDescription>{errorMsg}</AlertDescription>
                </Alert>
              )}
            </CardContent>
            <CardFooter className="flex flex-col gap-2">
              <Button
                type="submit"
                size="lg"
                className="w-full"
                disabled={
                  submitting ||
                  files.length === 0 ||
                  isOverSize ||
                  !selectedModel.configured
                }
              >
                {submitting ? (
                  <>
                    <Spinner data-icon="inline-start" />
                    {isQueueBusy
                      ? "正在上传并加入排队…"
                      : "正在上传并启动 AI Agent…"}
                  </>
                ) : isQueueBusy ? (
                  <>
                    <ClockIcon data-icon="inline-start" />
                    提交并加入排队（前方 {aheadWhenSubmitted} 个）
                  </>
                ) : (
                  <>
                    <SparklesIcon data-icon="inline-start" />
                    开始 AI 深度审查
                  </>
                )}
              </Button>
            </CardFooter>
          </Card>

          <Card>
            <CardHeader>
              <div className="flex items-center justify-between gap-2">
                <CardTitle>近期审查任务</CardTitle>
                {recentTasks.length > 0 && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    onClick={clearRecentTasks}
                  >
                    清除记录
                  </Button>
                )}
              </div>
              <CardDescription>
                仅保存在当前浏览器本地，{config.retentionDays} 天内可随时回到任务页查看或下载报告
              </CardDescription>
            </CardHeader>
            <CardContent>
              {recentTasks.length === 0 ? (
                <div className="flex flex-col items-center justify-center gap-2 rounded-2xl border border-dashed py-6 text-center text-xs text-muted-foreground">
                  <FolderUpIcon className="size-5 opacity-60" />
                  <span>暂无历史任务，提交文件后将生成专属任务链接</span>
                </div>
              ) : (
                <div className="flex flex-col gap-2">
                  {recentTasks.map((task) => {
                    const displayTitle = task.title || task.id;
                    return (
                      <Link
                        key={task.id}
                        href={`/tasks/${task.id}`}
                        className="flex items-center justify-between gap-3 rounded-xl border bg-muted/20 px-3 py-2.5 text-sm transition-colors hover:bg-muted/50"
                      >
                        <div className="flex min-w-0 flex-1 flex-col gap-1">
                          <span
                            className="truncate text-sm font-medium text-foreground"
                            title={displayTitle}
                          >
                            {displayTitle}
                          </span>
                          <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                            <Badge variant="outline">{task.modelLabel}</Badge>
                            {task.hasGuidelines && (
                              <Badge variant="secondary">含投稿审查</Badge>
                            )}
                            <span>
                              {task.fileCount} 个文件 ·{" "}
                              {new Date(task.createdAt).toLocaleString(
                                "zh-CN",
                                {
                                  hour12: false,
                                }
                              )}
                            </span>
                          </div>
                        </div>
                        <CheckCircle2Icon className="size-4 shrink-0 text-muted-foreground" />
                      </Link>
                    );
                  })}
                </div>
              )}
            </CardContent>
          </Card>
        </div>
      </form>
    </div>
  );
}
