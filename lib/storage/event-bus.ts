import type { AgentEvent } from "@/lib/storage/types";

type EventListener = (event: AgentEvent) => void;

interface EventBusStore {
  listeners: Map<string, Set<EventListener>>;
  runningTasks: Set<string>;
  abortControllers: Map<string, AbortController>;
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
    };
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
  store.runningTasks.add(taskId);
  store.abortControllers.set(taskId, controller);
}

export function unregisterRunningTask(taskId: string): void {
  const store = getStore();
  store.runningTasks.delete(taskId);
  store.abortControllers.delete(taskId);
}

export function abortRunningTask(taskId: string): void {
  const store = getStore();
  const controller = store.abortControllers.get(taskId);
  if (controller) {
    controller.abort(new Error("Task deleted or aborted"));
  }
  store.runningTasks.delete(taskId);
  store.abortControllers.delete(taskId);
}

export function isTaskRunning(taskId: string): boolean {
  return getStore().runningTasks.has(taskId);
}
