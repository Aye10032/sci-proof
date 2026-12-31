"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import {
  AlertCircleIcon,
  ArrowLeftIcon,
  BanIcon,
  CheckCircle2Icon,
  CircleStopIcon,
  ClockIcon,
  CopyIcon,
  DownloadIcon,
  ExternalLinkIcon,
  FileCheck2Icon,
  LayersIcon,
  Loader2Icon,
  Trash2Icon,
  ZapIcon,
} from "lucide-react";

import { AgentTrace } from "@/components/agent-trace";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Progress } from "@/components/ui/progress";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  patchRecentTasks,
  removeRecentTask,
} from "@/lib/storage/recent-tasks";
import { resolveTaskDisplayTitle } from "@/lib/storage/task-title";
import type { AgentEvent, TaskMeta, TaskStage } from "@/lib/storage/types";
import { cn } from "@/lib/utils";

const STAGE_ORDER_BASE: Array<{ key: TaskStage; label: string }> = [
  { key: "inspect", label: "解析材料" },
  { key: "data_audit", label: "数据核查" },
  { key: "figure_audit", label: "插图比对" },
  { key: "reporting", label: "生成报告" },
];

const STAGE_ORDER_WITH_JOURNAL: Array<{ key: TaskStage; label: string }> = [
  { key: "inspect", label: "解析材料" },
  { key: "data_audit", label: "数据核查" },
  { key: "figure_audit", label: "插图比对" },
  { key: "journal_audit", label: "投稿规范" },
  { key: "reporting", label: "生成报告" },
];

const RISK_STYLE: Record<
  "low" | "medium" | "high" | "critical",
  { label: string; variant: "secondary" | "outline" | "destructive" }
> = {
  low: { label: "低风险 · 基本一致", variant: "secondary" },
  medium: { label: "中风险 · 存在可疑偏差", variant: "outline" },
  high: { label: "高风险 · 存在显著矛盾", variant: "destructive" },
  critical: { label: "极高风险 · 严重学术不端隐患", variant: "destructive" },
};

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms} ms`;
  const sec = Math.floor(ms / 1000);
  if (sec < 60) return `${sec} 秒`;
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  return `${min} 分 ${rem} 秒`;
}

function formatTokens(tokens: number): string {
  if (tokens >= 1000) {
    return `${(tokens / 1000).toFixed(tokens >= 10000 ? 0 : 1)}K`;
  }
  return String(tokens);
}

function getStageProgress(
  stage: TaskStage,
  status: TaskMeta["status"],
  hasJournal: boolean
): number {
  if (status === "completed" || stage === "done") return 100;
  const order = hasJournal ? STAGE_ORDER_WITH_JOURNAL : STAGE_ORDER_BASE;
  const idx = order.findIndex((s) => s.key === stage);
  if (idx < 0) return 8;
  return Math.min(92, Math.round(((idx + 0.6) / order.length) * 100));
}

export function TaskMonitor({ taskId }: { taskId: string }) {
  const router = useRouter();
  const [meta, setMeta] = React.useState<TaskMeta | null>(null);
  const [events, setEvents] = React.useState<AgentEvent[]>([]);
  const [loading, setLoading] = React.useState(true);
  const [fatalError, setFatalError] = React.useState<{
    status: number;
    message: string;
  } | null>(null);
  const [activeTab, setActiveTab] = React.useState<"trace" | "report">("trace");
  const [copied, setCopied] = React.useState(false);
  const [cancelling, setCancelling] = React.useState(false);
  const [cancelError, setCancelError] = React.useState<string | null>(null);
  const [deleting, setDeleting] = React.useState(false);
  const [nowMs, setNowMs] = React.useState(() => Date.now());
  const autoSwitchedRef = React.useRef(false);
  const eventSourceRef = React.useRef<EventSource | null>(null);

  const mergeEvents = React.useCallback((incoming: AgentEvent[]) => {
    if (incoming.length === 0) return;
    setEvents((prev) => {
      const seen = new Set(prev.map((e) => e.seq));
      const added = incoming.filter((e) => !seen.has(e.seq));
      if (added.length === 0) return prev;
      return [...prev, ...added].sort((a, b) => a.seq - b.seq);
    });
  }, []);

  React.useEffect(() => {
    let active = true;
    let es: EventSource | null = null;

    async function init() {
      setLoading(true);
      setFatalError(null);
      try {
        const res = await fetch(`/api/tasks/${encodeURIComponent(taskId)}`, {
          cache: "no-store",
        });
        if (!res.ok) {
          if (res.status === 404 || res.status === 410) {
            removeRecentTask(taskId);
          }
          const errJson = (await res.json().catch(() => ({}))) as {
            error?: string;
          };
          if (active) {
            setFatalError({
              status: res.status,
              message: errJson.error || "无法加载该审查任务",
            });
            setLoading(false);
          }
          return;
        }

        const data = (await res.json()) as {
          meta: TaskMeta;
          events: AgentEvent[];
        };
        if (!active) return;

        setMeta(data.meta);
        setEvents(data.events);
        if (data.meta.reportReady && !autoSwitchedRef.current) {
          autoSwitchedRef.current = true;
          setActiveTab("report");
        }
        setLoading(false);

        if (
          data.meta.status === "queued" ||
          data.meta.status === "running"
        ) {
          const lastSeq =
            data.events.length > 0
              ? data.events[data.events.length - 1].seq
              : 0;
          es = new EventSource(
            `/api/tasks/${encodeURIComponent(taskId)}/stream?afterSeq=${lastSeq}`
          );
          eventSourceRef.current = es;

          es.onmessage = (msg) => {
            if (!active) return;
            try {
              const ev = JSON.parse(msg.data) as AgentEvent;
              mergeEvents([ev]);

              setMeta((prev) => {
                if (!prev) return prev;
                if (ev.type === "queue_update") {
                  return {
                    ...prev,
                    status: "queued",
                    stageMessage: ev.message,
                    queuePosition: ev.position,
                    queueAhead: ev.ahead,
                  };
                }
                if (ev.type === "status") {
                  return {
                    ...prev,
                    status: ev.status,
                    stage: ev.stage,
                    stageMessage: ev.message,
                    ...(ev.status !== "queued"
                      ? { queuePosition: undefined, queueAhead: undefined }
                      : {}),
                  };
                }
                if (ev.type === "step_start") {
                  if (ev.agentId) return prev;
                  return {
                    ...prev,
                    stepCount: Math.max(prev.stepCount, ev.step),
                  };
                }
                if (ev.type === "plan_update") {
                  return {
                    ...prev,
                    plan: {
                      explanation: ev.explanation,
                      steps: ev.plan,
                      updatedAt: ev.ts,
                    },
                  };
                }
                if (ev.type === "context_usage") {
                  if (ev.agentId) {
                    return {
                      ...prev,
                      totalTokens: Math.max(prev.totalTokens ?? 0, ev.totalTokens),
                    };
                  }
                  return {
                    ...prev,
                    contextTokens: ev.inputTokens,
                    contextEstimated: ev.estimated,
                    totalTokens: ev.totalTokens,
                  };
                }
                if (ev.type === "compaction") {
                  if (ev.agentId) return prev;
                  return {
                    ...prev,
                    contextTokens: ev.afterTokensEstimate,
                    contextEstimated: true,
                    compactionCount: (prev.compactionCount ?? 0) + 1,
                  };
                }
                if (ev.type === "report_ready") {
                  return {
                    ...prev,
                    reportReady: true,
                    reportSummary: ev.summary,
                  };
                }
                if (ev.type === "error") {
                  return {
                    ...prev,
                    error: ev.message,
                  };
                }
                return prev;
              });

              if (ev.type === "report_ready" && !autoSwitchedRef.current) {
                autoSwitchedRef.current = true;
                setActiveTab("report");
              }

              if (
                ev.type === "status" &&
                (ev.status === "completed" ||
                  ev.status === "failed" ||
                  ev.status === "cancelled")
              ) {
                es?.close();
                if (eventSourceRef.current === es) {
                  eventSourceRef.current = null;
                }
                void fetch(`/api/tasks/${encodeURIComponent(taskId)}`, {
                  cache: "no-store",
                })
                  .then((r) => (r.ok ? r.json() : null))
                  .then((fresh) => {
                    if (active && fresh?.meta) {
                      setMeta(fresh.meta as TaskMeta);
                    }
                  })
                  .catch(() => {});
              }
            } catch {
              // Ignore malformed SSE payload.
            }
          };

          es.onerror = () => {
            // EventSource retries automatically unless closed by server on completion.
          };
        }
      } catch {
        if (active) {
          setFatalError({ status: 500, message: "网络异常，无法连接服务器" });
          setLoading(false);
        }
      }
    }

    void init();
    return () => {
      active = false;
      es?.close();
      if (eventSourceRef.current === es) {
        eventSourceRef.current = null;
      }
    };
  }, [taskId, mergeEvents]);

  const metaId = meta?.id;
  const metaStatus = meta?.status;
  const metaQueuePosition = meta?.queuePosition;
  React.useEffect(() => {
    if (!metaId || !metaStatus) return;
    patchRecentTasks(
      new Map([
        [
          metaId,
          {
            status: metaStatus,
            queuePosition: metaQueuePosition,
          },
        ],
      ])
    );
  }, [metaId, metaStatus, metaQueuePosition]);

  React.useEffect(() => {
    if (!meta || (meta.status !== "queued" && meta.status !== "running")) {
      return;
    }
    const timer = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [meta]);

  const handleCopyLink = async () => {
    try {
      await navigator.clipboard.writeText(window.location.href);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // Ignore clipboard failures.
    }
  };

  const handleCancelTask = async () => {
    setCancelling(true);
    setCancelError(null);
    try {
      const res = await fetch(
        `/api/tasks/${encodeURIComponent(taskId)}/cancel`,
        { method: "POST" }
      );
      const data = (await res.json().catch(() => ({}))) as {
        meta?: TaskMeta;
        error?: string;
      };
      if (data.meta) {
        setMeta(data.meta);
      }
      if (!res.ok) {
        setCancelError(data.error || "取消任务失败，请稍后重试");
        return;
      }
      eventSourceRef.current?.close();
      eventSourceRef.current = null;
    } catch {
      setCancelError("网络异常，取消任务失败");
    } finally {
      setCancelling(false);
    }
  };

  const handleDeleteTask = async () => {
    setDeleting(true);
    try {
      const res = await fetch(`/api/tasks/${encodeURIComponent(taskId)}`, {
        method: "DELETE",
      });
      if (res.ok || res.status === 404 || res.status === 410) {
        removeRecentTask(taskId);
        router.push("/");
      } else {
        setDeleting(false);
      }
    } catch {
      setDeleting(false);
    }
  };

  if (loading) {
    return (
      <div
        data-slot="task-detail-page"
        className="mx-auto flex min-h-0 w-full max-w-[1480px] flex-1 flex-col gap-4 px-4 py-4 sm:overflow-hidden sm:px-6"
      >
        <Skeleton className="h-9 w-full shrink-0 rounded-2xl" />
        <Skeleton className="h-36 w-full shrink-0 rounded-2xl" />
        <Skeleton className="min-h-80 w-full flex-1 rounded-2xl sm:min-h-0" />
      </div>
    );
  }

  if (fatalError || !meta) {
    return (
      <div className="mx-auto flex w-full max-w-3xl flex-col gap-4 px-4 py-12 sm:px-6">
        <Alert variant="destructive">
          <AlertCircleIcon />
          <AlertTitle>
            {fatalError?.status === 410 ? "任务已过期清理" : "无法打开任务"}
          </AlertTitle>
          <AlertDescription>
            {fatalError?.message || "未找到该任务或数据已被销毁。"}
          </AlertDescription>
        </Alert>
        <div>
          <Button onClick={() => router.push("/")}>
            <ArrowLeftIcon data-icon="inline-start" />
            返回工作台新建审查任务
          </Button>
        </div>
      </div>
    );
  }

  const stageOrder = meta.hasJournalGuidelines
    ? STAGE_ORDER_WITH_JOURNAL
    : STAGE_ORDER_BASE;
  const activeStageIdx = stageOrder.findIndex((s) => s.key === meta.stage);
  const planSteps = meta.plan?.steps ?? [];
  const completedPlanCount = planSteps.filter(
    (s) => s.status === "completed"
  ).length;
  const hasActivePlanStep = planSteps.some((s) => s.status === "in_progress");
  const progressValue =
    meta.status === "completed" || meta.stage === "done"
      ? 100
      : meta.status === "queued"
        ? 0
        : planSteps.length > 0
          ? Math.min(
              95,
              Math.max(
                10,
                Math.round(
                  ((completedPlanCount + (hasActivePlanStep ? 0.45 : 0)) /
                    planSteps.length) *
                    100
                )
              )
            )
          : getStageProgress(
              meta.stage,
              meta.status,
              meta.hasJournalGuidelines
            );

  const elapsedMs = Math.max(
    0,
    (meta.status === "completed" ||
    meta.status === "failed" ||
    meta.status === "cancelled"
      ? Date.parse(meta.updatedAt)
      : nowMs) - Date.parse(meta.createdAt)
  );
  const daysLeft = Math.max(
    0,
    Math.ceil(
      (Date.parse(meta.expiresAt) - nowMs) / (24 * 60 * 60 * 1000)
    )
  );

  const displayTitle = resolveTaskDisplayTitle(meta);
  const reportUrl = `/api/tasks/${encodeURIComponent(taskId)}/report`;
  const downloadUrl = `${reportUrl}?download=1`;

  return (
    <div
      data-slot="task-detail-page"
      className="mx-auto flex min-h-0 w-full max-w-[1480px] flex-1 flex-col gap-4 px-4 py-4 sm:overflow-hidden sm:px-6"
    >
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2.5">
          <Button variant="outline" size="sm" onClick={() => router.push("/")}>
            <ArrowLeftIcon data-icon="inline-start" />
            新建审查
          </Button>
          <span
            className="max-w-xs truncate text-sm font-semibold sm:max-w-md"
            title={displayTitle}
          >
            {displayTitle}
          </span>
          {displayTitle !== meta.id && (
            <span
              className="font-mono text-xs text-muted-foreground"
              title={`任务 ID: ${meta.id}`}
            >
              #{meta.id.slice(0, 8)}
            </span>
          )}
          <Badge variant="outline">{meta.modelLabel}</Badge>
          <Badge variant="secondary" className="font-mono">
            {meta.modelName}
          </Badge>
          <Badge variant="outline">Thinking: {meta.thinkingLevel}</Badge>
          {meta.fastMode ? (
            <Badge variant="default">
              <ZapIcon data-icon="inline-start" />
              Fast · 并行子 Agent
            </Badge>
          ) : (
            <Badge variant="outline">标准 · 单 Agent</Badge>
          )}
          {typeof meta.compactionCount === "number" &&
            meta.compactionCount > 0 && (
              <Badge variant="secondary">
                已压缩上下文 {meta.compactionCount} 次
              </Badge>
            )}
          {meta.hasJournalGuidelines && (
            <Badge variant="default">含期刊投稿规范审查</Badge>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Badge variant="outline">
            <ClockIcon data-icon="inline-start" />
            剩余约 {daysLeft} 天自动删除
          </Badge>
          <Button variant="outline" size="sm" onClick={handleCopyLink}>
            <CopyIcon data-icon="inline-start" />
            {copied ? "已复制链接" : "复制任务链接"}
          </Button>

          {(meta.status === "queued" || meta.status === "running") && (
            <AlertDialog>
              <AlertDialogTrigger
                render={
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={cancelling || deleting}
                  >
                    <CircleStopIcon data-icon="inline-start" />
                    {cancelling
                      ? "正在取消…"
                      : meta.status === "queued"
                        ? "取消排队"
                        : "取消审查"}
                  </Button>
                }
              />
              <AlertDialogContent>
                <AlertDialogHeader>
                  <AlertDialogTitle>
                    {meta.status === "queued"
                      ? "确认取消排队？"
                      : "确认手动取消当前审查？"}
                  </AlertDialogTitle>
                  <AlertDialogDescription>
                    {meta.status === "queued"
                      ? "取消后该任务将退出等待队列，后续排队任务会自动前移。"
                      : "取消后将立刻中止正在运行的分析流程并释放执行名额，让下一位排队的任务立即开始。已上传文件和历史轨迹会暂时保留（您也可随后手动删除数据）。"}
                  </AlertDialogDescription>
                </AlertDialogHeader>
                <AlertDialogFooter>
                  <AlertDialogCancel>继续等待</AlertDialogCancel>
                  <AlertDialogAction onClick={handleCancelTask}>
                    {meta.status === "queued" ? "确认取消排队" : "确认取消审查"}
                  </AlertDialogAction>
                </AlertDialogFooter>
              </AlertDialogContent>
            </AlertDialog>
          )}

          <AlertDialog>
            <AlertDialogTrigger
              render={
                <Button variant="destructive" size="sm" disabled={deleting}>
                  <Trash2Icon data-icon="inline-start" />
                  立即删除数据
                </Button>
              }
            />
            <AlertDialogContent>
              <AlertDialogHeader>
                <AlertDialogTitle>确认立即删除任务与上传数据？</AlertDialogTitle>
                <AlertDialogDescription>
                  这将立刻终止正在运行或排队的任务（如有）并释放执行名额让下一位任务继续，同时永久删除工作区内的所有上传文件、中间脚本及
                  HTML 报告，无法恢复。
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel>取消</AlertDialogCancel>
                <AlertDialogAction
                  variant="destructive"
                  onClick={handleDeleteTask}
                >
                  确认删除
                </AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>
        </div>
      </div>

      {!(
        activeTab === "report" &&
        meta.status === "completed" &&
        meta.reportReady
      ) && (
      <Card size="sm" className="shrink-0">
        <CardHeader>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              {meta.status === "queued" ? (
                <ClockIcon className="size-4 text-primary" />
              ) : meta.status === "running" ? (
                <Loader2Icon className="size-4 animate-spin text-primary" />
              ) : meta.status === "completed" ? (
                <CheckCircle2Icon className="size-4 text-primary" />
              ) : meta.status === "cancelled" ? (
                <BanIcon className="size-4 text-muted-foreground" />
              ) : (
                <AlertCircleIcon className="size-4 text-destructive" />
              )}
              <CardTitle>{meta.stageMessage}</CardTitle>
              {meta.status === "queued" && (
                <Badge variant="secondary">
                  排队中 · 第 {meta.queuePosition ?? 1} 位
                </Badge>
              )}
              {meta.status === "cancelled" && (
                <Badge variant="outline">已取消</Badge>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
              <span>已执行 {meta.stepCount} 步</span>
              {planSteps.length > 0 && (
                <>
                  <span>·</span>
                  <span>
                    计划 {completedPlanCount} / {planSteps.length}
                  </span>
                </>
              )}
              {typeof meta.contextTokens === "number" &&
                meta.contextWindow > 0 && (
                  <>
                    <span>·</span>
                    <span>
                      上下文 {meta.contextEstimated ? "约 " : ""}
                      {formatTokens(meta.contextTokens)} /{" "}
                      {formatTokens(meta.contextWindow)} (
                      {Math.min(
                        100,
                        Math.round(
                          (meta.contextTokens / meta.contextWindow) * 100
                        )
                      )}
                      %)
                    </span>
                  </>
                )}
              <span>·</span>
              <span>耗时 {formatDuration(elapsedMs)}</span>
            </div>
          </div>
          <CardDescription>
            共 {meta.files.length} 个工作区文件（{formatBytes(meta.totalBytes)}）
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          <Progress value={progressValue} />
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4 md:grid-cols-5">
            {stageOrder.map((st, idx) => {
              const isDone =
                meta.status === "completed" ||
                (activeStageIdx >= 0 && idx < activeStageIdx);
              const isActive =
                meta.status !== "completed" &&
                meta.status !== "failed" &&
                meta.status !== "cancelled" &&
                meta.status !== "queued" &&
                activeStageIdx === idx;
              return (
                <div
                  key={st.key}
                  className={cn(
                    "flex items-center gap-2 rounded-xl border px-3 py-2 text-xs",
                    isDone && "border-primary/30 bg-primary/5 text-foreground",
                    isActive &&
                      "border-primary bg-muted font-medium text-foreground",
                    !isDone && !isActive && "text-muted-foreground"
                  )}
                >
                  <span className="font-mono text-[11px]">{idx + 1}.</span>
                  <span>{st.label}</span>
                </div>
              );
            })}
          </div>

          {cancelError && (
            <Alert variant="destructive">
              <AlertCircleIcon />
              <AlertTitle>取消操作未成功</AlertTitle>
              <AlertDescription>{cancelError}</AlertDescription>
            </Alert>
          )}

          {meta.status === "queued" && (
            <Alert>
              <ClockIcon />
              <AlertTitle>当前正在排队等待执行</AlertTitle>
              <AlertDescription>
                系统同时仅允许执行 1 个审查任务。您当前排在第{" "}
                {meta.queuePosition ?? 1} 位，前方有 {meta.queueAhead ?? 1}{" "}
                个任务。无需刷新页面，轮到您后将自动启动审查；如需退出，可点击右上角“取消排队”。
              </AlertDescription>
            </Alert>
          )}

          {meta.status === "cancelled" && (
            <Alert>
              <BanIcon />
              <AlertTitle>任务已手动取消</AlertTitle>
              <AlertDescription>
                当前审查任务已被取消，执行名额已释放给队列中的下一位用户。如需重新审查，请点击左上角“新建审查”。
              </AlertDescription>
            </Alert>
          )}

          {meta.status === "failed" && meta.error && (
            <Alert variant="destructive">
              <AlertCircleIcon />
              <AlertTitle>执行过程出现异常</AlertTitle>
              <AlertDescription className="max-h-24 overflow-y-auto">
                {meta.error}
              </AlertDescription>
            </Alert>
          )}
        </CardContent>
      </Card>
      )}

      <Tabs
        value={activeTab}
        onValueChange={(v) => setActiveTab(v as "trace" | "report")}
        className="min-h-0 flex-1"
      >
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-3">
          <TabsList>
            <TabsTrigger value="trace">
              <LayersIcon className="size-3.5" />
              Agent 执行轨迹 ({meta.stepCount})
            </TabsTrigger>
            <TabsTrigger value="report" disabled={!meta.reportReady}>
              <FileCheck2Icon className="size-3.5" />
              HTML 审查报告 {meta.reportReady ? "· 已就绪" : "· 生成中"}
            </TabsTrigger>
          </TabsList>

          {meta.reportReady && (
            <div className="flex flex-wrap items-center gap-2">
              <a
                href={reportUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex h-8 items-center justify-center gap-1.5 rounded-2xl border border-border bg-background px-3 text-sm font-medium text-foreground hover:bg-muted"
              >
                <ExternalLinkIcon className="size-3.5" />
                新窗口预览
              </a>
              <a
                href={downloadUrl}
                download={`sciproof-report-${meta.id}.html`}
                className="inline-flex h-8 items-center justify-center gap-1.5 rounded-2xl bg-primary px-3 text-sm font-medium text-primary-foreground hover:bg-primary/90"
              >
                <DownloadIcon className="size-3.5" />
                下载 HTML 报告
              </a>
            </div>
          )}
        </div>

        <TabsContent
          value="trace"
          className="flex min-h-0 flex-1 flex-col pt-1"
        >
          <AgentTrace meta={meta} events={events} />
        </TabsContent>

        <TabsContent
          value="report"
          className="flex min-h-0 flex-1 flex-col gap-3 pt-1"
        >
          {meta.reportReady && meta.reportSummary ? (
            <>
              <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 rounded-2xl border bg-card px-4 py-2.5 text-xs">
                <div className="flex min-w-0 flex-wrap items-center gap-2">
                  <span className="truncate font-medium text-foreground">
                    {meta.reportSummary.title}
                  </span>
                  <Badge
                    variant={RISK_STYLE[meta.reportSummary.riskLevel].variant}
                  >
                    {RISK_STYLE[meta.reportSummary.riskLevel].label}
                  </Badge>
                </div>
                <div className="flex flex-wrap items-center gap-2 text-muted-foreground">
                  <span>
                    清单{" "}
                    <strong className="text-foreground">
                      {meta.reportSummary.checklistCounts.pass}
                    </strong>{" "}
                    通过 /{" "}
                    <strong className="text-destructive">
                      {meta.reportSummary.checklistCounts.fail}
                    </strong>{" "}
                    未通过
                    {meta.reportSummary.checklistCounts.warning > 0
                      ? ` / ${meta.reportSummary.checklistCounts.warning} 待核实`
                      : ""}
                  </span>
                  <span>·</span>
                  <span>
                    严重{" "}
                    <strong className="text-destructive">
                      {meta.reportSummary.issueCounts.critical}
                    </strong>
                  </span>
                  <span>·</span>
                  <span>
                    高风险{" "}
                    <strong className="text-foreground">
                      {meta.reportSummary.issueCounts.high}
                    </strong>
                  </span>
                  <span>·</span>
                  <span>
                    中/低风险{" "}
                    <strong className="text-foreground">
                      {meta.reportSummary.issueCounts.medium +
                        meta.reportSummary.issueCounts.low}
                    </strong>
                  </span>
                  <span>·</span>
                  <span>耗时 {formatDuration(elapsedMs)}</span>
                  {meta.reportSummary.journalCompliance && (
                    <>
                      <span>·</span>
                      <span>
                        投稿规范{" "}
                        <strong className="text-destructive">
                          {meta.reportSummary.journalCompliance.fail}
                        </strong>{" "}
                        不符 /{" "}
                        <strong className="text-foreground">
                          {meta.reportSummary.journalCompliance.warning +
                            meta.reportSummary.journalCompliance.manual_check}
                        </strong>{" "}
                        待核对
                      </span>
                    </>
                  )}
                </div>
              </div>

              <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-2xl border bg-background">
                <iframe
                  title="SciProof HTML 审查报告预览"
                  src={reportUrl}
                  sandbox="allow-scripts allow-modals"
                  className="min-h-80 w-full flex-1 border-0 bg-white sm:min-h-0"
                />
              </div>
            </>
          ) : (
            <Card className="flex flex-1 items-center justify-center">
              <CardContent className="flex items-center justify-center gap-2 py-12 text-sm text-muted-foreground">
                <Spinner />
                <span>HTML 审查报告正在生成中，完成后将自动展示…</span>
              </CardContent>
            </Card>
          )}
        </TabsContent>
      </Tabs>
    </div>
  );
}
