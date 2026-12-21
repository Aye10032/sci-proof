import fs from "node:fs/promises";
import path from "node:path";

import { unlockWorkspaceForDeletion } from "@/lib/agent/sandbox";
import { getRetentionDays } from "@/lib/config/env";
import { abortRunningTask } from "@/lib/storage/event-bus";
import {
  getTasksRootDir,
  isTaskExpired,
  readTaskMeta,
  validateTaskId,
} from "@/lib/storage/workspace";

const CLEANUP_THROTTLE_MS = 30 * 60 * 1000;

const globalForCleanup = globalThis as typeof globalThis & {
  __sciproofLastCleanupAt?: number;
  __sciproofCleanupPromise?: Promise<number> | null;
};

export async function cleanupExpiredTasks(options?: {
  force?: boolean;
}): Promise<number> {
  const now = Date.now();
  const last = globalForCleanup.__sciproofLastCleanupAt ?? 0;

  if (!options?.force && now - last < CLEANUP_THROTTLE_MS) {
    return 0;
  }
  if (globalForCleanup.__sciproofCleanupPromise) {
    return globalForCleanup.__sciproofCleanupPromise;
  }

  const run = async (): Promise<number> => {
    let deletedCount = 0;
    const rootDir = getTasksRootDir();
    const retentionMs = getRetentionDays() * 24 * 60 * 60 * 1000;

    try {
      const entries = await fs.readdir(rootDir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const id = entry.name;
        const fullDir = path.join(rootDir, id);

        let expired = false;
        if (validateTaskId(id)) {
          const meta = await readTaskMeta(id);
          if (meta) {
            expired = isTaskExpired(meta);
          } else {
            const stat = await fs.stat(fullDir).catch(() => null);
            if (stat && Date.now() - stat.mtimeMs > retentionMs) {
              expired = true;
            }
          }
        } else {
          const stat = await fs.stat(fullDir).catch(() => null);
          if (stat && Date.now() - stat.mtimeMs > retentionMs) {
            expired = true;
          }
        }

        if (expired) {
          if (validateTaskId(id)) {
            abortRunningTask(id);
          }
          await unlockWorkspaceForDeletion(fullDir).catch(() => {});
          await fs.rm(fullDir, { recursive: true, force: true }).catch(() => {});
          deletedCount += 1;
        }
      }
    } catch {
      // Tasks root may not exist yet on first run.
    } finally {
      globalForCleanup.__sciproofLastCleanupAt = Date.now();
      globalForCleanup.__sciproofCleanupPromise = null;
    }

    return deletedCount;
  };

  globalForCleanup.__sciproofCleanupPromise = run();
  return globalForCleanup.__sciproofCleanupPromise;
}
