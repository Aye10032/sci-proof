import { startTaskExecution } from "@/lib/agent/runner";
import { getMaxConcurrentTasks } from "@/lib/config/env";
import {
  abortRunningTask,
  clearTaskAbortReason,
  setTaskAbortListener,
} from "@/lib/storage/event-bus";
import type { TaskMeta } from "@/lib/storage/types";
import {
  appendTaskEvent,
  readTaskMeta,
  updateTaskMeta,
} from "@/lib/storage/workspace";

interface TaskSchedulerStore {
  activeTasks: Set<string>;
  activePromises: Map<string, Promise<void>>;
  pendingQueue: string[];
  pendingWritePromises: Map<string, Promise<void>>;
}

export interface QueueSummary {
  runningCount: number;
  queuedCount: number;
  maxConcurrent: number;
}

export interface TaskQueuePosition {
  position: number;
  ahead: number;
  waitingTotal: number;
  message: string;
}

export type EnqueueTaskResult =
  | { startedImmediately: true }
  | {
      startedImmediately: false;
      position: number;
      ahead: number;
      waitingTotal: number;
    };

export type CancelTaskResult =
  | { ok: true; status: "cancelled"; meta: TaskMeta }
  | { ok: false; status: "not_found" }
  | { ok: false; status: "already_finished"; meta: TaskMeta };

const globalForScheduler = globalThis as typeof globalThis & {
  __sciproofTaskScheduler?: TaskSchedulerStore;
};

function getSchedulerStore(): TaskSchedulerStore {
  if (!globalForScheduler.__sciproofTaskScheduler) {
    globalForScheduler.__sciproofTaskScheduler = {
      activeTasks: new Set(),
      activePromises: new Map(),
      pendingQueue: [],
      pendingWritePromises: new Map(),
    };
  }
  setTaskAbortListener("scheduler", (taskId, reason) => {
    if (reason === "deleted") {
      const store = globalForScheduler.__sciproofTaskScheduler;
      if (!store) return;
      const idx = store.pendingQueue.indexOf(taskId);
      if (idx >= 0) {
        store.pendingQueue.splice(idx, 1);
        void broadcastQueuePositions();
      }
    }
  });
  return globalForScheduler.__sciproofTaskScheduler;
}

export function formatQueueStageMessage(
  position: number,
  ahead: number
): string {
  if (ahead <= 1) {
    return `前方有 1 个审查任务正在进行，您排在等待队列第 ${position} 位，完成后将自动开始…`;
  }
  return `前方还有 ${ahead} 个审查任务，您排在等待队列第 ${position} 位，完成后将自动开始…`;
}

export function getQueueSummary(): QueueSummary {
  const store = getSchedulerStore();
  return {
    runningCount: store.activeTasks.size,
    queuedCount: store.pendingQueue.length,
    maxConcurrent: getMaxConcurrentTasks(),
  };
}

export function isTaskActive(taskId: string): boolean {
  return getSchedulerStore().activeTasks.has(taskId);
}

export function getTaskQueuePosition(
  taskId: string
): TaskQueuePosition | null {
  const store = getSchedulerStore();
  const idx = store.pendingQueue.indexOf(taskId);
  if (idx < 0) return null;
  const position = idx + 1;
  const ahead = store.activeTasks.size + idx;
  const waitingTotal = store.pendingQueue.length;
  return {
    position,
    ahead,
    waitingTotal,
    message: formatQueueStageMessage(position, ahead),
  };
}

function chainPendingWrite(
  store: TaskSchedulerStore,
  taskId: string,
  fn: () => Promise<void>
): Promise<void> {
  const prev = store.pendingWritePromises.get(taskId) ?? Promise.resolve();
  const next = prev
    .catch(() => {})
    .then(fn)
    .catch(() => {});
  store.pendingWritePromises.set(taskId, next);
  void next.finally(() => {
    if (store.pendingWritePromises.get(taskId) === next) {
      store.pendingWritePromises.delete(taskId);
    }
  });
  return next;
}

function broadcastQueuePositions(): Promise<void> {
  const store = getSchedulerStore();
  const snapshot = [...store.pendingQueue];
  const writes: Promise<void>[] = [];

  for (const taskId of snapshot) {
    const idx = store.pendingQueue.indexOf(taskId);
    if (idx < 0) continue;
    const position = idx + 1;
    const ahead = store.activeTasks.size + idx;
    const waitingTotal = store.pendingQueue.length;
    const message = formatQueueStageMessage(position, ahead);

    writes.push(
      chainPendingWrite(store, taskId, async () => {
        if (!store.pendingQueue.includes(taskId)) return;
        const meta = await readTaskMeta(taskId);
        if (!meta || meta.status !== "queued") return;
        if (!store.pendingQueue.includes(taskId)) return;
        await updateTaskMeta(taskId, {
          queuePosition: position,
          queueAhead: ahead,
          stageMessage: message,
        });
        await appendTaskEvent(taskId, {
          type: "queue_update",
          position,
          ahead,
          waitingTotal,
          message,
        });
      })
    );
  }

  return Promise.all(writes).then(() => undefined);
}

function dispatchTask(taskId: string): void {
  const store = getSchedulerStore();
  store.activeTasks.add(taskId);

  const runPromise = (async () => {
    try {
      await store.pendingWritePromises.get(taskId)?.catch(() => {});
      await startTaskExecution(taskId);
    } finally {
      store.activeTasks.delete(taskId);
      store.activePromises.delete(taskId);
      pumpQueue();
    }
  })();

  store.activePromises.set(taskId, runPromise);
  void runPromise;
}

function pumpQueue(): void {
  const store = getSchedulerStore();
  const maxConcurrent = getMaxConcurrentTasks();
  let dispatched = false;

  while (store.activeTasks.size < maxConcurrent && store.pendingQueue.length > 0) {
    const nextId = store.pendingQueue.shift()!;
    dispatchTask(nextId);
    dispatched = true;
  }

  if (dispatched) {
    void broadcastQueuePositions();
  }
}

export async function enqueueTask(taskId: string): Promise<EnqueueTaskResult> {
  const store = getSchedulerStore();

  if (store.activeTasks.has(taskId)) {
    return { startedImmediately: true };
  }

  const existingIdx = store.pendingQueue.indexOf(taskId);
  if (existingIdx >= 0) {
    const position = existingIdx + 1;
    const ahead = store.activeTasks.size + existingIdx;
    return {
      startedImmediately: false,
      position,
      ahead,
      waitingTotal: store.pendingQueue.length,
    };
  }

  clearTaskAbortReason(taskId);

  // Reserve active slot or push into pending queue synchronously before any await.
  if (store.activeTasks.size < getMaxConcurrentTasks()) {
    dispatchTask(taskId);
    return { startedImmediately: true };
  }

  store.pendingQueue.push(taskId);
  const position = store.pendingQueue.length;
  const ahead = store.activeTasks.size + position - 1;
  const waitingTotal = store.pendingQueue.length;
  const message = formatQueueStageMessage(position, ahead);

  await chainPendingWrite(store, taskId, async () => {
    if (!store.pendingQueue.includes(taskId)) return;
    await updateTaskMeta(taskId, {
      status: "queued",
      stage: "init",
      stageMessage: message,
      queuePosition: position,
      queueAhead: ahead,
    });
    await appendTaskEvent(taskId, {
      type: "queue_update",
      position,
      ahead,
      waitingTotal,
      message,
    });
  });

  return {
    startedImmediately: false,
    position,
    ahead,
    waitingTotal,
  };
}

export async function cancelTask(taskId: string): Promise<CancelTaskResult> {
  const store = getSchedulerStore();
  const meta = await readTaskMeta(taskId);
  if (!meta) {
    return { ok: false, status: "not_found" };
  }

  if (
    meta.status === "completed" ||
    meta.status === "failed" ||
    meta.status === "cancelled"
  ) {
    return { ok: false, status: "already_finished", meta };
  }

  const pendingIdx = store.pendingQueue.indexOf(taskId);
  if (pendingIdx >= 0) {
    store.pendingQueue.splice(pendingIdx, 1);
    await store.pendingWritePromises.get(taskId)?.catch(() => {});
    const message = "排队任务已由用户手动取消。";
    const updated = await updateTaskMeta(taskId, {
      status: "cancelled",
      stageMessage: message,
      queuePosition: undefined,
      queueAhead: undefined,
    });
    await appendTaskEvent(taskId, {
      type: "status",
      status: "cancelled",
      stage: meta.stage,
      message,
    });
    void broadcastQueuePositions();
    return { ok: true, status: "cancelled", meta: updated ?? meta };
  }

  if (store.activeTasks.has(taskId)) {
    const activePromise = store.activePromises.get(taskId);
    abortRunningTask(taskId, "cancelled");
    if (activePromise) {
      await Promise.race([
        activePromise.catch(() => {}),
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 3000);
          timer.unref?.();
        }),
      ]);
    }
    let latest = await readTaskMeta(taskId);
    if (latest && (latest.status === "running" || latest.status === "queued")) {
      const message = "审查任务已由用户手动取消。";
      latest =
        (await updateTaskMeta(taskId, {
          status: "cancelled",
          stageMessage: message,
          queuePosition: undefined,
          queueAhead: undefined,
        })) ?? latest;
      await appendTaskEvent(taskId, {
        type: "status",
        status: "cancelled",
        stage: latest.stage,
        message,
      });
    }
    return { ok: true, status: "cancelled", meta: latest ?? meta };
  }

  // Orphaned queued/running task (e.g., after a server restart).
  const message = "审查任务已由用户手动取消。";
  const updated = await updateTaskMeta(taskId, {
    status: "cancelled",
    stageMessage: message,
    queuePosition: undefined,
    queueAhead: undefined,
  });
  await appendTaskEvent(taskId, {
    type: "status",
    status: "cancelled",
    stage: meta.stage,
    message,
  });
  return { ok: true, status: "cancelled", meta: updated ?? meta };
}

export async function prepareTaskForDeletion(taskId: string): Promise<void> {
  const store = getSchedulerStore();

  const pendingIdx = store.pendingQueue.indexOf(taskId);
  if (pendingIdx >= 0) {
    store.pendingQueue.splice(pendingIdx, 1);
    await store.pendingWritePromises.get(taskId)?.catch(() => {});
    void broadcastQueuePositions();
    return;
  }

  if (store.activeTasks.has(taskId)) {
    const activePromise = store.activePromises.get(taskId);
    abortRunningTask(taskId, "deleted");
    if (activePromise) {
      await Promise.race([
        activePromise.catch(() => {}),
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 2500);
          timer.unref?.();
        }),
      ]);
    }
  }
}
