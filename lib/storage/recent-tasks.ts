import type { TaskStatus } from "@/lib/storage/types";

export interface RecentTaskEntry {
  id: string;
  title?: string;
  status?: TaskStatus;
  queuePosition?: number;
  createdAt: string;
  expiresAt: string;
  modelLabel: string;
  fileCount: number;
  hasGuidelines: boolean;
}

const RECENT_TASKS_KEY = "sciproof_recent_tasks";
const RECENT_TASKS_EVENT = "sciproof:recent-tasks";
const MAX_RECENT_TASKS = 8;
const EMPTY_RECENT_TASKS: RecentTaskEntry[] = [];

let cachedRecentRaw: string | null = null;
let cachedRecentList: RecentTaskEntry[] = EMPTY_RECENT_TASKS;

function dispatchRecentTasksChange(): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new Event(RECENT_TASKS_EVENT));
}

function readRawRecentTasks(): RecentTaskEntry[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = window.localStorage.getItem(RECENT_TASKS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as RecentTaskEntry[];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function writeRawRecentTasks(entries: RecentTaskEntry[]): void {
  if (typeof window === "undefined") return;
  try {
    if (entries.length === 0) {
      window.localStorage.removeItem(RECENT_TASKS_KEY);
    } else {
      window.localStorage.setItem(
        RECENT_TASKS_KEY,
        JSON.stringify(entries.slice(0, MAX_RECENT_TASKS))
      );
    }
    dispatchRecentTasksChange();
  } catch {
    // Ignore storage errors.
  }
}

export function subscribeRecentTasks(onStoreChange: () => void): () => void {
  if (typeof window === "undefined") return () => {};
  const handler = () => onStoreChange();
  window.addEventListener("storage", handler);
  window.addEventListener(RECENT_TASKS_EVENT, handler);
  return () => {
    window.removeEventListener("storage", handler);
    window.removeEventListener(RECENT_TASKS_EVENT, handler);
  };
}

export function getRecentTasksSnapshot(): RecentTaskEntry[] {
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
      .slice(0, MAX_RECENT_TASKS);
    return cachedRecentList;
  } catch {
    cachedRecentList = EMPTY_RECENT_TASKS;
    return cachedRecentList;
  }
}

export function getRecentTasksServerSnapshot(): RecentTaskEntry[] {
  return EMPTY_RECENT_TASKS;
}

export function upsertRecentTask(entry: RecentTaskEntry): void {
  const current = readRawRecentTasks();
  const next = [entry, ...current.filter((t) => t.id !== entry.id)].slice(
    0,
    MAX_RECENT_TASKS
  );
  writeRawRecentTasks(next);
}

export function removeRecentTasks(taskIds: Iterable<string>): void {
  const toRemove = new Set(taskIds);
  if (toRemove.size === 0) return;
  const current = readRawRecentTasks();
  const next = current.filter((item) => !toRemove.has(item.id));
  if (next.length !== current.length) {
    writeRawRecentTasks(next);
  }
}

export function removeRecentTask(taskId: string): void {
  removeRecentTasks([taskId]);
}

export function patchRecentTasks(
  updatesById: Map<
    string,
    Partial<Pick<RecentTaskEntry, "title" | "status" | "queuePosition">>
  >
): void {
  if (updatesById.size === 0) return;
  const current = readRawRecentTasks();
  let changed = false;
  const updated = current.map((entry) => {
    const patch = updatesById.get(entry.id);
    if (!patch) return entry;

    let next = entry;
    if (patch.title && patch.title !== entry.title) {
      next = { ...next, title: patch.title };
    }
    if (patch.status !== undefined && patch.status !== entry.status) {
      next = { ...next, status: patch.status };
    }
    if ("queuePosition" in patch && patch.queuePosition !== entry.queuePosition) {
      next = { ...next, queuePosition: patch.queuePosition };
    }
    if (next !== entry) {
      changed = true;
    }
    return next;
  });
  if (changed) {
    writeRawRecentTasks(updated);
  }
}

export function clearRecentTasks(): void {
  writeRawRecentTasks([]);
}
