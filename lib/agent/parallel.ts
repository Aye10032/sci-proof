/**
 * Codex-aligned `AsyncRwLock` and `FunctionCallError` hierarchy.
 *
 * Ports:
 * - `codex-rs/tools/src/function_call_error.rs` (`RespondToModel` vs `Fatal`)
 * - `codex-rs/core/src/tools/parallel.rs` (`RwLock` read/write tool admission gate)
 */

export class RespondToModelError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RespondToModelError";
  }
}

export class FatalToolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FatalToolError";
  }
}

/**
 * Fair async reader-writer lock:
 * - Tools with `supportsParallel = true` acquire a shared read lock.
 * - Tools with `supportsParallel = false` acquire an exclusive write lock.
 * - Pending writers block new readers so exclusive tools never starve.
 */
export class AsyncRwLock {
  private activeReaders = 0;
  private activeWriter = false;
  private readonly queue: Array<{
    exclusive: boolean;
    grant: () => void;
    cancel: (err: Error) => void;
  }> = [];

  async acquireRead(abortSignal?: AbortSignal): Promise<() => void> {
    if (abortSignal?.aborted) {
      throw new AbortLockError();
    }
    if (!this.activeWriter && this.queue.length === 0) {
      this.activeReaders += 1;
      return this.createRelease(false);
    }
    return this.enqueue(false, abortSignal);
  }

  async acquireWrite(abortSignal?: AbortSignal): Promise<() => void> {
    if (abortSignal?.aborted) {
      throw new AbortLockError();
    }
    if (!this.activeWriter && this.activeReaders === 0 && this.queue.length === 0) {
      this.activeWriter = true;
      return this.createRelease(true);
    }
    return this.enqueue(true, abortSignal);
  }

  private enqueue(
    exclusive: boolean,
    abortSignal?: AbortSignal
  ): Promise<() => void> {
    return new Promise<() => void>((resolve, reject) => {
      const entry = {
        exclusive,
        grant: () => {
          abortSignal?.removeEventListener("abort", onAbort);
          resolve(this.createRelease(exclusive));
        },
        cancel: (err: Error) => {
          reject(err);
        },
      };

      const onAbort = () => {
        const idx = this.queue.indexOf(entry);
        if (idx >= 0) {
          this.queue.splice(idx, 1);
          entry.cancel(new AbortLockError());
          this.pump();
        }
      };

      if (abortSignal) {
        abortSignal.addEventListener("abort", onAbort, { once: true });
      }
      this.queue.push(entry);
    });
  }

  private createRelease(exclusive: boolean): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (exclusive) {
        this.activeWriter = false;
      } else {
        this.activeReaders = Math.max(0, this.activeReaders - 1);
      }
      this.pump();
    };
  }

  private pump(): void {
    if (this.activeWriter || this.queue.length === 0) {
      return;
    }

    const head = this.queue[0];
    if (head.exclusive) {
      if (this.activeReaders === 0) {
        this.queue.shift();
        this.activeWriter = true;
        head.grant();
      }
      return;
    }

    while (this.queue.length > 0 && !this.queue[0].exclusive) {
      const nextReader = this.queue.shift()!;
      this.activeReaders += 1;
      nextReader.grant();
    }
  }
}

export class AbortLockError extends Error {
  constructor() {
    super("aborted before dispatch");
    this.name = "AbortLockError";
  }
}
