import type { AgentEvent } from "@/lib/storage/types";

type EventListener = (event: AgentEvent) => void;

export type TaskAbortReason = "cancelled" | "deleted";

interface EventBusStore {
  listeners: Map<string, Set<EventListener>>;
  runningTasks: Set<string>;
  abortControllers: Map<string, AbortController>;
  abortReasons: Map<string, TaskAbortReason>;
  abortListeners: Map<string, (taskId: string, reason: TaskAbortReason) => void>;
}

const globalForBus = globalThis as typeof globalThis & {
  __sciproofEventBus?: EventBusStore;
};

function getStore(): EventBusStore {
  if (!globalForBus.__sciproofEventBus) {
    globalForBus.__sciproofEventBus = {
      listeners: new Map(),
      runningTasks: new Set(),
      abortControllers: new Map(),
      abortReasons: new Map(),
      abortListeners: new Map(),
    };
  } else {
    // Lazily backfill new fields onto existing HMR global store.
    if (!globalForBus.__sciproofEventBus.abortReasons) {
      globalForBus.__sciproofEventBus.abortReasons = new Map();
    }
    if (!globalForBus.__sciproofEventBus.abortListeners) {
      globalForBus.__sciproofEventBus.abortListeners = new Map();
    }
  }
  return globalForBus.__sciproofEventBus;
}

export function subscribeTaskEvents(
  taskId: string,
  listener: EventListener
): () => void {
  const { listeners } = getStore();
  let set = listeners.get(taskId);
  if (!set) {
    set = new Set();
    listeners.set(taskId, set);
  }
  set.add(listener);

  return () => {
    const current = listeners.get(taskId);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) {
      listeners.delete(taskId);
    }
  };
}

export function publishTaskEvent(taskId: string, event: AgentEvent): void {
  const { listeners } = getStore();
  const set = listeners.get(taskId);
  if (!set) return;
  for (const listener of set) {
    try {
      listener(event);
    } catch {
      // Ignore subscriber errors so one broken stream does not break others.
    }
  }
}

export function registerRunningTask(
  taskId: string,
  controller: AbortController
): void {
  const store = getStore();
  const existingReason = store.abortReasons.get(taskId);
  if (existingReason) {
    controller.abort(
      new Error(
        existingReason === "cancelled"
          ? "Task cancelled by user"
          : "Task deleted or aborted"
      )
    );
    return;
  }
  store.runningTasks.add(taskId);
  store.abortControllers.set(taskId, controller);
}

export function unregisterRunningTask(taskId: string): void {
  const store = getStore();
  store.runningTasks.delete(taskId);
  store.abortControllers.delete(taskId);
}

export function abortRunningTask(
  taskId: string,
  reason: TaskAbortReason = "deleted"
): void {
  const store = getStore();
  store.abortReasons.set(taskId, reason);
  const controller = store.abortControllers.get(taskId);
  if (controller) {
    controller.abort(
      new Error(
        reason === "cancelled"
          ? "Task cancelled by user"
          : "Task deleted or aborted"
      )
    );
  }
  store.runningTasks.delete(taskId);
  store.abortControllers.delete(taskId);

  for (const listener of store.abortListeners.values()) {
    try {
      listener(taskId, reason);
    } catch {
      // Ignore listener errors so abort propagation always completes.
    }
  }
}

export function getTaskAbortReason(
  taskId: string
): TaskAbortReason | undefined {
  return getStore().abortReasons.get(taskId);
}

export function clearTaskAbortReason(taskId: string): void {
  getStore().abortReasons.delete(taskId);
}

export function setTaskAbortListener(
  key: string,
  fn: (taskId: string, reason: TaskAbortReason) => void
): void {
  getStore().abortListeners.set(key, fn);
}

export function isTaskRunning(taskId: string): boolean {
  return getStore().runningTasks.has(taskId);
}
