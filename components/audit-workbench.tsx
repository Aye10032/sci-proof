"use client";

import * as React from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  AlertCircleIcon,
  ArchiveIcon,
  BanIcon,
  BrainCircuitIcon,
  CheckCircle2Icon,
  ClockIcon,
  CpuIcon,
  FileSpreadsheetIcon,
  FileTextIcon,
  FolderUpIcon,
  GlobeIcon,
  ImageIcon,
  Loader2Icon,
  PresentationIcon,
  SparklesIcon,
  Trash2Icon,
  UploadCloudIcon,
  XIcon,
  ZapIcon,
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
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Separator } from "@/components/ui/separator";
import { Slider } from "@/components/ui/slider";
import { Spinner } from "@/components/ui/spinner";
import { Textarea } from "@/components/ui/textarea";
import { Toggle } from "@/components/ui/toggle";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import type { QueueSummary } from "@/lib/agent/scheduler";
import type {
  ModelProfileId,
  PublicAppConfig,
  ThinkingLevel,
} from "@/lib/config/env";
import {
  clearRecentTasks as clearStoredRecentTasks,
  getRecentTasksServerSnapshot,
  getRecentTasksSnapshot,
  patchRecentTasks,
  removeRecentTasks,
  subscribeRecentTasks,
  upsertRecentTask,
  type RecentTaskEntry,
} from "@/lib/storage/recent-tasks";
import { deriveTitleFromUploadNames } from "@/lib/storage/task-title";
import type { TaskStatus } from "@/lib/storage/types";
import { cn } from "@/lib/utils";

type UiThinkingLevel = "low" | "medium" | "high";

const THINKING_STOPS: Array<{
  value: UiThinkingLevel;
  label: string;
  hint: string;
}> = [
  {
    value: "low",
    label: "低",
    hint: "轻量推理，节省耗时",
  },
  {
    value: "medium",
    label: "中",
    hint: "平衡速度与推理深度",
  },
  {
    value: "high",
    label: "高",
    hint: "深度推演，适合复杂数据核查",
  },
];

function normalizeUiThinkingLevel(level: ThinkingLevel): UiThinkingLevel {
  if (level === "high") return "high";
  if (level === "low" || level === "minimal" || level === "none") {
    return "low";
  }
  return "medium";
}

function thinkingLevelToIndex(level: UiThinkingLevel): number {
  const idx = THINKING_STOPS.findIndex((stop) => stop.value === level);
  return idx >= 0 ? idx : 1;
}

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

function getRecentTaskStatusUi(
  status?: TaskStatus,
  queuePosition?: number
): {
  label: string;
  tooltip: string;
  badgeClass: string;
  cardClass: string;
  iconClass: string;
  Icon: React.ComponentType<{ className?: string }>;
} {
  if (status === "running") {
    return {
      label: "运行中",
      tooltip: "正在审查中",
      badgeClass:
        "border-blue-500/30 bg-blue-500/10 text-blue-700 dark:border-blue-400/30 dark:bg-blue-400/15 dark:text-blue-300",
      cardClass:
        "border-blue-500/30 bg-blue-500/[0.04] hover:bg-blue-500/[0.08]",
      iconClass: "animate-spin text-blue-600 dark:text-blue-400",
      Icon: Loader2Icon,
    };
  }
  if (status === "queued") {
    return {
      label: queuePosition ? `排队 #${queuePosition}` : "排队中",
      tooltip: queuePosition
        ? `等待排队 · 第 ${queuePosition} 位`
        : "排队等待中",
      badgeClass:
        "border-amber-500/30 bg-amber-500/10 text-amber-800 dark:border-amber-400/30 dark:bg-amber-400/15 dark:text-amber-300",
      cardClass:
        "border-amber-500/25 bg-amber-500/[0.03] hover:bg-amber-500/[0.07]",
      iconClass: "text-amber-600 dark:text-amber-400",
      Icon: ClockIcon,
    };
  }
  if (status === "completed") {
    return {
      label: "已完成",
      tooltip: "审查已完成",
      badgeClass:
        "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:border-emerald-400/30 dark:bg-emerald-400/15 dark:text-emerald-300",
      cardClass: "bg-muted/20 hover:bg-muted/50",
      iconClass: "text-emerald-600 dark:text-emerald-400",
      Icon: CheckCircle2Icon,
    };
  }
  if (status === "failed") {
    return {
      label: "失败",
      tooltip: "审查执行失败",
      badgeClass: "border-destructive/30 bg-destructive/10 text-destructive",
      cardClass: "bg-muted/20 hover:bg-muted/50",
      iconClass: "text-destructive",
      Icon: AlertCircleIcon,
    };
  }
  if (status === "cancelled") {
    return {
      label: "已取消",
      tooltip: "审查已取消",
      badgeClass: "border-border bg-muted text-muted-foreground",
      cardClass: "bg-muted/20 hover:bg-muted/50",
      iconClass: "text-muted-foreground",
      Icon: BanIcon,
    };
  }
  return {
    label: "同步中…",
    tooltip: "正在同步任务状态",
    badgeClass: "border-border bg-muted/60 text-muted-foreground",
    cardClass: "bg-muted/20 hover:bg-muted/50",
    iconClass: "text-muted-foreground/70",
    Icon: ClockIcon,
  };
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
  const inFlightSubmitRef = React.useRef(false);
  const shouldResetAfterSubmitRef = React.useRef(false);
  const prevIdsKeyRef = React.useRef<string | null>(null);
  const wasHiddenRef = React.useRef(false);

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
  const [thinkingLevel, setThinkingLevel] = React.useState<UiThinkingLevel>(
    () => normalizeUiThinkingLevel(config.models[initialModel].defaultThinking)
  );
  const [fastMode, setFastMode] = React.useState(false);
  const [submitting, setSubmitting] = React.useState(false);
  const [errorMsg, setErrorMsg] = React.useState<string | null>(null);
  const [queueStatus, setQueueStatus] = React.useState<QueueSummary>(
    initialQueue ?? { runningCount: 0, queuedCount: 0, maxConcurrent: 1 }
  );

  React.useLayoutEffect(() => {
    if (shouldResetAfterSubmitRef.current) {
      shouldResetAfterSubmitRef.current = false;
      setSubmitting(false);
      setFiles([]);
      setErrorMsg(null);
    }
    return () => {
      setIsDragging(false);
      if (shouldResetAfterSubmitRef.current) {
        shouldResetAfterSubmitRef.current = false;
        setSubmitting(false);
        setFiles([]);
        setErrorMsg(null);
      } else if (!inFlightSubmitRef.current) {
        setSubmitting(false);
      }
    };
  }, []);

  const recentTasks = React.useSyncExternalStore(
    subscribeRecentTasks,
    getRecentTasksSnapshot,
    getRecentTasksServerSnapshot
  );
  const recentTaskIdsKey = recentTasks.map((t) => t.id).join(",");
  const hasActiveRecentTask = recentTasks.some(
    (t) => t.status === "running" || t.status === "queued"
  );
  const isQueueActive =
    hasActiveRecentTask ||
    queueStatus.runningCount > 0 ||
    queueStatus.queuedCount > 0;

  React.useEffect(() => {
    let active = true;

    const fetchLiveStatus = async () => {
      try {
        const query = recentTaskIdsKey
          ? `?ids=${encodeURIComponent(recentTaskIdsKey)}`
          : "";
        const res = await fetch(`/api/tasks${query}`, { cache: "no-store" });
        if (!res.ok) return;
        const data = (await res.json()) as Partial<QueueSummary> & {
          tasks?: Record<
            string,
            {
              status: TaskStatus;
              title?: string;
              queuePosition?: number;
              reportReady?: boolean;
            } | null
          >;
        };
        if (!active) return;

        if (
          typeof data.runningCount === "number" &&
          typeof data.queuedCount === "number" &&
          typeof data.maxConcurrent === "number"
        ) {
          const nextRunning = data.runningCount;
          const nextQueued = data.queuedCount;
          const nextMax = data.maxConcurrent;
          setQueueStatus((prev) =>
            prev.runningCount === nextRunning &&
            prev.queuedCount === nextQueued &&
            prev.maxConcurrent === nextMax
              ? prev
              : {
                  runningCount: nextRunning,
                  queuedCount: nextQueued,
                  maxConcurrent: nextMax,
                }
          );
        }

        if (data.tasks) {
          const deletedIds: string[] = [];
          const updates = new Map<
            string,
            Partial<Pick<RecentTaskEntry, "title" | "status" | "queuePosition">>
          >();
          for (const [id, info] of Object.entries(data.tasks)) {
            if (info === null) {
              deletedIds.push(id);
            } else if (info && typeof info.status === "string") {
              updates.set(id, {
                status: info.status,
                queuePosition:
                  info.status === "queued" ? info.queuePosition : undefined,
                ...(info.title ? { title: info.title } : {}),
              });
            }
          }
          if (deletedIds.length > 0) {
            removeRecentTasks(deletedIds);
          }
          if (updates.size > 0) {
            patchRecentTasks(updates);
          }
        }
      } catch {
        // Ignore transient polling failures.
      }
    };

    const shouldFetchNow =
      wasHiddenRef.current || prevIdsKeyRef.current !== recentTaskIdsKey;
    wasHiddenRef.current = false;
    prevIdsKeyRef.current = recentTaskIdsKey;
    if (shouldFetchNow) {
      void fetchLiveStatus();
    }

    const onFocus = () => {
      void fetchLiveStatus();
    };
    window.addEventListener("focus", onFocus);
    const intervalMs = isQueueActive ? 4_000 : 10_000;
    const timer = setInterval(() => {
      void fetchLiveStatus();
    }, intervalMs);

    return () => {
      active = false;
      wasHiddenRef.current = true;
      window.removeEventListener("focus", onFocus);
      clearInterval(timer);
    };
  }, [recentTaskIdsKey, isQueueActive]);

  const isQueueBusy = queueStatus.runningCount >= queueStatus.maxConcurrent;
  const aheadWhenSubmitted = queueStatus.runningCount + queueStatus.queuedCount;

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

  const modelOptions = React.useMemo(
    () => [
      { value: "online" as const, model: config.models.online },
      { value: "local" as const, model: config.models.local },
    ],
    [config.models.local, config.models.online]
  );

  const modelSelectItems = React.useMemo(
    () =>
      modelOptions.map((opt) => ({
        value: opt.value,
        label: opt.model.modelName
          ? `${opt.model.label} · ${opt.model.modelName}`
          : opt.model.label,
      })),
    [modelOptions]
  );

  const thinkingIndex = thinkingLevelToIndex(thinkingLevel);
  const activeThinking = THINKING_STOPS[thinkingIndex] ?? THINKING_STOPS[1];
  const isFastActive = fastMode && config.subAgentsAvailable;

  const appendFiles = React.useCallback((incoming: FileList | File[]) => {
    const list = Array.from(incoming);
    if (list.length === 0) return;
    setErrorMsg(null);
    setFiles((prev) => {
      const seen = new Set(
        prev.map((f) => `${f.name}:${f.size}:${f.lastModified}`)
      );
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

  const handleModelValueChange = (next: ModelProfileId | null) => {
    if (!next) return;
    setModelProfile(next);
    setThinkingLevel(normalizeUiThinkingLevel(config.models[next].defaultThinking));
    setErrorMsg(null);
  };

  const handleThinkingSliderChange = (next: number | readonly number[]) => {
    const raw = Array.isArray(next) ? next[0] : next;
    if (typeof raw !== "number" || !Number.isFinite(raw)) return;
    const clamped = Math.min(
      THINKING_STOPS.length - 1,
      Math.max(0, Math.round(raw))
    );
    const stop = THINKING_STOPS[clamped];
    if (stop) {
      setThinkingLevel(stop.value);
    }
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

    inFlightSubmitRef.current = true;
    setSubmitting(true);
    try {
      const formData = new FormData();
      formData.append("modelProfile", modelProfile);
      formData.append("thinkingLevel", thinkingLevel);
      formData.append("fastMode", String(fastMode && config.subAgentsAvailable));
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
          status?: TaskStatus;
          queuePosition?: number;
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
          status: json.meta.status,
          queuePosition: json.meta.queuePosition,
          createdAt: json.meta.createdAt,
          expiresAt: json.meta.expiresAt,
          modelLabel: json.meta.modelLabel,
          fileCount: json.meta.files.length,
          hasGuidelines: json.meta.hasJournalGuidelines,
        };
        upsertRecentTask(entry);
      }

      inFlightSubmitRef.current = false;
      shouldResetAfterSubmitRef.current = true;
      router.push(`/tasks/${json.taskId}`);
    } catch (err) {
      inFlightSubmitRef.current = false;
      setErrorMsg(err instanceof Error ? err.message : "创建任务失败");
      setSubmitting(false);
    }
  };

  const clearRecentTasks = () => {
    clearStoredRecentTasks();
  };

  return (
    <div className="mx-auto flex w-full max-w-6xl flex-col gap-5 px-4 py-6 sm:px-6">
      <section className="flex flex-col gap-1.5">
        <h1 className="text-2xl font-semibold tracking-tight sm:text-3xl">
          论文与原始数据交叉审查工作台
        </h1>
        <p className="max-w-3xl text-sm text-muted-foreground">
          上传论文正文、原始实验数据或 .zip 压缩包，AI Agent 将在隔离沙箱中自动编写并运行
          Python 脚本交叉核验数值与插图，生成独立 HTML 审查报告。
        </p>
      </section>

      <div className="grid grid-cols-1 items-start gap-6 lg:grid-cols-12">
        <form
          onSubmit={handleSubmit}
          className="flex flex-col gap-3 lg:col-span-8"
        >
          <Card>
            <CardContent className="flex flex-col gap-4">
              <div className="flex flex-col gap-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-sm font-medium text-foreground">
                    上传论文与原始数据
                  </span>
                  <div className="flex items-center gap-2 text-xs text-muted-foreground">
                    {files.length > 0 ? (
                      <>
                        <span>
                          已选 {files.length} 个 ·{" "}
                          <span
                            className={cn(
                              "font-medium tabular-nums",
                              isOverSize
                                ? "text-destructive"
                                : "text-foreground"
                            )}
                          >
                            {formatBytes(totalBytes)}
                          </span>{" "}
                          / {config.maxUploadMb} MB
                        </span>
                        <Button
                          type="button"
                          variant="ghost"
                          size="xs"
                          onClick={() => setFiles([])}
                        >
                          <Trash2Icon data-icon="inline-start" />
                          清空
                        </Button>
                      </>
                    ) : (
                      <span>支持多文件或 .zip（上限 {config.maxUploadMb} MB）</span>
                    )}
                  </div>
                </div>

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
                    "flex cursor-pointer flex-col gap-3 rounded-2xl border-2 border-dashed px-4 py-4 transition-colors outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/30 sm:flex-row sm:items-center sm:justify-between",
                    isDragging
                      ? "border-primary bg-muted/60"
                      : "border-border bg-muted/20 hover:bg-muted/40"
                  )}
                >
                  <div className="flex min-w-0 items-center gap-3">
                    <span className="flex size-9 shrink-0 items-center justify-center rounded-xl border bg-background shadow-xs">
                      <UploadCloudIcon className="size-4 text-muted-foreground" />
                    </span>
                    <div className="flex min-w-0 flex-col gap-0.5">
                      <span className="truncate text-sm font-medium text-foreground">
                        拖拽文件或 .zip 到此处，或点击上传
                      </span>
                      <span className="truncate text-xs text-muted-foreground">
                        支持 .docx / .xlsx / .csv / .png / .pptx / .zip
                      </span>
                    </div>
                  </div>
                  <Badge variant="outline" className="hidden shrink-0 sm:inline-flex">
                    选择文件
                  </Badge>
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
                  <div className="flex max-h-44 flex-col gap-1.5 overflow-y-auto rounded-2xl border bg-muted/20 p-2">
                    {files.map((file, idx) => {
                      const meta = getFileTypeMeta(file.name);
                      const FileIcon = meta.Icon;
                      return (
                        <div
                          key={`${file.name}-${file.size}-${file.lastModified}`}
                          className="flex items-center justify-between gap-2 rounded-xl border bg-background px-3 py-1.5 text-sm"
                        >
                          <div className="flex min-w-0 items-center gap-2">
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
                )}
              </div>

              <Separator />

              <FieldGroup>
                <Field>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <FieldLabel htmlFor="journal-guidelines">
                      期刊投稿要求（可选）
                    </FieldLabel>
                    <Badge variant={hasGuidelines ? "default" : "secondary"}>
                      {hasGuidelines
                        ? "已启用双阶段审查（数据 + 投稿规范）"
                        : "未填写 · 仅执行数据核查"}
                    </Badge>
                  </div>
                  <FieldDescription>
                    如即将投稿，可将目标期刊的 Author Guidelines / 投稿要求粘贴到下方，AI
                    将在完成数据审查后额外对照检查论文格式、字数、结构与声明是否符合要求。
                  </FieldDescription>
                  <Textarea
                    id="journal-guidelines"
                    rows={7}
                    className="min-h-40 resize-y"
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

              {!hasAnyConfiguredModel && (
                <Alert variant="destructive">
                  <AlertCircleIcon />
                  <AlertTitle>尚未配置可用模型</AlertTitle>
                  <AlertDescription>
                    请在项目根目录创建 <code className="font-mono">.env.local</code>{" "}
                    （参考 <code className="font-mono">.env.example</code>），配置{" "}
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

              {isQueueBusy && (
                <Alert>
                  <ClockIcon />
                  <AlertTitle>当前有审查任务正在进行，提交后将自动排队</AlertTitle>
                  <AlertDescription>
                    系统同时仅允许执行 {queueStatus.maxConcurrent} 个审查任务（单人串行）。现在提交将排在等待队列第{" "}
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

            <CardFooter className="flex flex-wrap items-center justify-between gap-2.5 border-t bg-muted/20 md:flex-nowrap">
              <div className="flex w-full flex-wrap items-center gap-2 md:w-auto md:min-w-0 md:flex-1 md:flex-nowrap">
                <Select
                  items={modelSelectItems}
                  value={modelProfile}
                  onValueChange={handleModelValueChange}
                >
                  <SelectTrigger
                    aria-label="选择分析模型"
                    className="w-auto max-w-full min-w-0 shrink bg-background ring-1 ring-border md:max-w-60"
                  >
                    <SelectValue className="min-w-0">
                      {(val: ModelProfileId | null) => {
                        const id = val ?? modelProfile;
                        const info = config.models[id];
                        const Icon = id === "local" ? CpuIcon : GlobeIcon;
                        return (
                          <span
                            className="flex min-w-0 flex-1 items-center gap-1.5"
                            title={
                              info.modelName
                                ? `${info.label} · ${info.modelName}`
                                : info.label
                            }
                          >
                            <Icon className="shrink-0 text-muted-foreground" />
                            <span className="max-w-24 shrink-0 truncate font-medium">
                              {info.label}
                            </span>
                            {info.modelName && (
                              <span className="min-w-0 truncate font-mono text-xs text-muted-foreground">
                                {info.modelName}
                              </span>
                            )}
                          </span>
                        );
                      }}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectContent
                    align="start"
                    alignItemWithTrigger={false}
                    side="bottom"
                    className="w-72"
                  >
                    <SelectGroup>
                      {modelOptions.map(({ value, model }) => {
                        const Icon = value === "local" ? CpuIcon : GlobeIcon;
                        return (
                          <SelectItem
                            key={value}
                            value={value}
                            disabled={!model.configured}
                          >
                            <Icon className="text-muted-foreground" />
                            <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                              <div className="flex items-center justify-between gap-2">
                                <span className="font-medium">
                                  {model.label}
                                </span>
                                <span className="text-xs text-muted-foreground">
                                  {model.configured
                                    ? formatContextWindow(model.contextWindow)
                                    : "未配置"}
                                </span>
                              </div>
                              <span className="truncate font-mono text-xs text-muted-foreground">
                                {model.modelName ||
                                  (value === "local"
                                    ? "未设置 LOCAL_MODEL_NAME"
                                    : "未设置 ONLINE_MODEL_NAME")}
                              </span>
                            </div>
                          </SelectItem>
                        );
                      })}
                    </SelectGroup>
                  </SelectContent>
                </Select>

                <div className="flex h-8 shrink-0 items-center gap-2 rounded-2xl border bg-background px-2.5">
                  <Tooltip>
                    <TooltipTrigger
                      render={
                        <span className="flex shrink-0 cursor-default items-center gap-1 text-xs" />
                      }
                    >
                      <BrainCircuitIcon className="size-3.5 text-muted-foreground" />
                      <span className="text-muted-foreground">思考</span>
                      <span className="w-4 text-center font-medium text-foreground">
                        {activeThinking.label}
                      </span>
                    </TooltipTrigger>
                    <TooltipContent>
                      思考强度：{activeThinking.label} — {activeThinking.hint}
                    </TooltipContent>
                  </Tooltip>
                  <div className="w-20 shrink-0 xl:w-24">
                    <Slider
                      aria-label="Thinking Level 思考强度"
                      min={0}
                      max={THINKING_STOPS.length - 1}
                      step={1}
                      value={[thinkingIndex]}
                      onValueChange={handleThinkingSliderChange}
                    />
                  </div>
                </div>

                <Tooltip>
                  <TooltipTrigger
                    render={
                      <Toggle
                        variant="outline"
                        pressed={isFastActive}
                        disabled={!config.subAgentsAvailable}
                        onPressedChange={(pressed) => setFastMode(pressed)}
                        aria-label="切换 Fast 模式（并行子 Agent）"
                        className={cn(
                          "h-8 shrink-0 cursor-pointer gap-1.5 rounded-2xl px-2.5 text-xs font-medium transition-all",
                          isFastActive
                            ? "border-amber-500/60 bg-amber-500/15 text-amber-800 shadow-xs ring-1 ring-amber-500/20 hover:bg-amber-500/20 hover:text-amber-900 aria-pressed:bg-amber-500/15 dark:border-amber-400/50 dark:bg-amber-400/15 dark:text-amber-300 dark:ring-amber-400/20 dark:hover:bg-amber-400/20 dark:hover:text-amber-200 dark:aria-pressed:bg-amber-400/15"
                            : "border-border bg-background text-muted-foreground hover:bg-muted/70 hover:text-foreground"
                        )}
                      />
                    }
                  >
                    <ZapIcon
                      className={cn(
                        "size-3.5 transition-all",
                        isFastActive
                          ? "fill-amber-500 text-amber-500 dark:fill-amber-400 dark:text-amber-400"
                          : "text-muted-foreground/70"
                      )}
                    />
                    <span>Fast</span>
                    <span
                      aria-hidden="true"
                      className={cn(
                        "relative inline-flex h-3.5 w-6 shrink-0 items-center rounded-full transition-colors",
                        isFastActive
                          ? "bg-amber-500 dark:bg-amber-400"
                          : "bg-muted-foreground/25"
                      )}
                    >
                      <span
                        className={cn(
                          "block size-2.5 rounded-full shadow-xs transition-transform duration-200",
                          isFastActive
                            ? "translate-x-3 bg-white dark:bg-zinc-950"
                            : "translate-x-0.5 bg-background"
                        )}
                      />
                    </span>
                  </TooltipTrigger>
                  <TooltipContent>
                    {!config.subAgentsAvailable
                      ? "服务端已通过 AGENT_MAX_DEPTH=0 禁用子 Agent，无法开启 Fast 模式"
                      : isFastActive
                        ? "Fast 模式已开启：允许派生并行子 Agent 加速审查（交接可能略微降低精准度）"
                        : "Fast 模式已关闭：单 Agent 端到端独立审查，精准度更高；点击开启并行子 Agent"}
                  </TooltipContent>
                </Tooltip>
              </div>

              <Button
                type="submit"
                className="ml-auto shrink-0"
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
                    {isQueueBusy ? "正在加入排队…" : "正在启动审查…"}
                  </>
                ) : isQueueBusy ? (
                  <>
                    <ClockIcon data-icon="inline-start" />
                    提交并排队（前方 {aheadWhenSubmitted} 个）
                  </>
                ) : (
                  <>
                    <SparklesIcon data-icon="inline-start" />
                    开始审查
                  </>
                )}
              </Button>
            </CardFooter>
          </Card>

          <div className="flex flex-wrap items-center justify-between gap-2 px-1 text-xs text-muted-foreground">
            <span>
              隔离临时工作区 · {config.retentionDays} 天后自动彻底清理（可随时手动删除）
            </span>
            <span>
              上下文窗口 {formatContextWindow(selectedModel.contextWindow)} · 达{" "}
              {Math.round(config.compactThreshold * 100)}% 自动压缩
            </span>
          </div>
        </form>

        <aside className="lg:col-span-4">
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
                <div className="flex flex-col items-center justify-center gap-2 rounded-2xl border border-dashed py-8 text-center text-xs text-muted-foreground">
                  <FolderUpIcon className="size-5 opacity-60" />
                  <span>暂无历史任务，提交文件后将生成专属任务链接</span>
                </div>
              ) : (
                <div className="flex flex-col gap-2">
                  {recentTasks.map((task) => {
                    const displayTitle = task.title || task.id;
                    const statusUi = getRecentTaskStatusUi(
                      task.status,
                      task.queuePosition
                    );
                    const StatusIcon = statusUi.Icon;
                    return (
                      <Link
                        key={task.id}
                        href={`/tasks/${task.id}`}
                        className={cn(
                          "flex items-center justify-between gap-3 rounded-xl border px-3 py-2.5 text-sm transition-colors",
                          statusUi.cardClass
                        )}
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
                            <Badge
                              variant="outline"
                              className={statusUi.badgeClass}
                            >
                              {statusUi.label}
                            </Badge>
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
                        <Tooltip>
                          <TooltipTrigger
                            render={
                              <span
                                aria-label={statusUi.tooltip}
                                className="flex shrink-0 items-center justify-center"
                              />
                            }
                          >
                            <StatusIcon
                              className={cn("size-4", statusUi.iconClass)}
                            />
                          </TooltipTrigger>
                          <TooltipContent>{statusUi.tooltip}</TooltipContent>
                        </Tooltip>
                      </Link>
                    );
                  })}
                </div>
              )}
            </CardContent>
          </Card>
        </aside>
      </div>
    </div>
  );
}
