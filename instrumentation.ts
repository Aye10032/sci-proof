const globalForTimer = globalThis as typeof globalThis & {
  __sciproofCleanupTimerStarted?: boolean;
};

export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs") {
    return;
  }

  const { cleanupExpiredTasks } = await import("@/lib/storage/cleanup");

  void cleanupExpiredTasks({ force: true }).catch(() => {});

  if (!globalForTimer.__sciproofCleanupTimerStarted) {
    globalForTimer.__sciproofCleanupTimerStarted = true;
    const interval = setInterval(() => {
      void cleanupExpiredTasks({ force: true }).catch(() => {});
    }, 6 * 60 * 60 * 1000);
    interval.unref?.();
  }
}
