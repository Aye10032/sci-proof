import type { PatchAppliedFileSummary } from "@/lib/storage/types";

/**
 * Tracks files created or modified under `work/` across turns (`TurnDiffTracker` in `codex-rs`).
 */
export class TurnDiffTracker {
  private readonly touched = new Map<
    string,
    {
      action: PatchAppliedFileSummary["action"];
      lastDiff: string;
      updateCount: number;
    }
  >();

  recordPatchFiles(files: readonly PatchAppliedFileSummary[]): void {
    for (const file of files) {
      const targetPath = file.moveTo ?? file.path;
      if (file.moveTo && file.moveTo !== file.path) {
        this.touched.delete(file.path);
      }
      if (file.action === "delete") {
        this.touched.set(file.path, {
          action: "delete",
          lastDiff: file.diff,
          updateCount: (this.touched.get(file.path)?.updateCount ?? 0) + 1,
        });
      } else {
        const prev = this.touched.get(targetPath);
        this.touched.set(targetPath, {
          action: prev?.action === "add" ? "add" : file.action,
          lastDiff: file.diff,
          updateCount: (prev?.updateCount ?? 0) + 1,
        });
      }
    }
  }

  listTouchedFiles(): Array<{
    path: string;
    action: PatchAppliedFileSummary["action"];
    updateCount: number;
  }> {
    return Array.from(this.touched.entries()).map(([path, info]) => ({
      path,
      action: info.action,
      updateCount: info.updateCount,
    }));
  }
}
