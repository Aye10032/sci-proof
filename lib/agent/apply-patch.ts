import fs from "node:fs/promises";
import path from "node:path";

import type { PatchAppliedFileSummary } from "@/lib/storage/types";
import { resolveSafeWorkspacePath } from "@/lib/storage/workspace";

/**
 * TypeScript port of `codex-rs/apply-patch` (`parser.rs`, `seek_sequence.rs`, `file_update.rs`).
 *
 * Supports the Codex Patch Grammar:
 * *** Begin Patch
 * *** Add File: work/foo.py
 * +print("hello")
 * *** Update File: work/report-data.json
 * @@ "riskLevel":
 * -  "riskLevel": "low",
 * +  "riskLevel": "high",
 * *** Delete File: work/old.txt
 * *** End Patch
 */

const BEGIN_PATCH_MARKER = "*** Begin Patch";
const END_PATCH_MARKER = "*** End Patch";
const ADD_FILE_MARKER = "*** Add File: ";
const DELETE_FILE_MARKER = "*** Delete File: ";
const UPDATE_FILE_MARKER = "*** Update File: ";
const MOVE_TO_MARKER = "*** Move to: ";
const EOF_MARKER = "*** End of File";
const CHANGE_CONTEXT_MARKER = "@@ ";
const EMPTY_CHANGE_CONTEXT_MARKER = "@@";

export interface UpdateFileChunk {
  changeContext: string | null;
  oldLines: string[];
  newLines: string[];
  contextLineIndices: Array<[number, number]>;
  isEndOfFile: boolean;
}

export type PatchHunk =
  | {
      kind: "add";
      path: string;
      contents: string;
    }
  | {
      kind: "delete";
      path: string;
    }
  | {
      kind: "update";
      path: string;
      movePath: string | null;
      chunks: UpdateFileChunk[];
    };

export class PatchApplyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PatchApplyError";
  }
}

function normalizeUnicodePunctuation(s: string): string {
  let out = "";
  for (const ch of s.trim()) {
    switch (ch) {
      case "\u2010":
      case "\u2011":
      case "\u2012":
      case "\u2013":
      case "\u2014":
      case "\u2015":
      case "\u2212":
        out += "-";
        break;
      case "\u2018":
      case "\u2019":
      case "\u201A":
      case "\u201B":
        out += "'";
        break;
      case "\u201C":
      case "\u201D":
      case "\u201E":
      case "\u201F":
        out += '"';
        break;
      case "\u00A0":
      case "\u2002":
      case "\u2003":
      case "\u2004":
      case "\u2005":
      case "\u2006":
      case "\u2007":
      case "\u2008":
      case "\u2009":
      case "\u200A":
      case "\u202F":
      case "\u205F":
      case "\u3000":
        out += " ";
        break;
      default:
        out += ch;
    }
  }
  return out;
}

/**
 * 4-pass progressive fuzzy sequence seeker ported directly from
 * `codex-rs/apply-patch/src/seek_sequence.rs`.
 */
export function seekSequence(
  lines: readonly string[],
  pattern: readonly string[],
  start: number,
  eof: boolean
): number | null {
  if (pattern.length === 0) {
    return start;
  }
  if (pattern.length > lines.length) {
    return null;
  }

  const searchStart =
    eof && lines.length >= pattern.length
      ? Math.max(start, lines.length - pattern.length)
      : start;
  const maxStart = lines.length - pattern.length;

  const tryFrom = (
    fromIdx: number,
    cmp: (a: string, b: string) => boolean
  ): number | null => {
    for (let i = fromIdx; i <= maxStart; i += 1) {
      let ok = true;
      for (let p = 0; p < pattern.length; p += 1) {
        if (!cmp(lines[i + p], pattern[p])) {
          ok = false;
          break;
        }
      }
      if (ok) return i;
    }
    return null;
  };

  const runPasses = (fromIdx: number): number | null => {
    // Pass 1: exact match
    const exact = tryFrom(fromIdx, (a, b) => a === b);
    if (exact !== null) return exact;
    // Pass 2: ignore trailing whitespace
    const rstrip = tryFrom(fromIdx, (a, b) => a.trimEnd() === b.trimEnd());
    if (rstrip !== null) return rstrip;
    // Pass 3: ignore leading & trailing whitespace
    const trimmed = tryFrom(fromIdx, (a, b) => a.trim() === b.trim());
    if (trimmed !== null) return trimmed;
    // Pass 4: normalized Unicode dashes/quotes/spaces
    return tryFrom(
      fromIdx,
      (a, b) =>
        normalizeUnicodePunctuation(a) === normalizeUnicodePunctuation(b)
    );
  };

  const primary = runPasses(searchStart);
  if (primary !== null) return primary;
  if (eof && searchStart > start) {
    return runPasses(start);
  }
  return null;
}

function unwrapLenientHeredoc(lines: string[]): string[] {
  if (lines.length < 4) return lines;
  const first = lines[0].trim();
  const last = lines[lines.length - 1].trim();
  const heredocMatch = /^(?:apply_patch\s+)?<<[-~]?\s*['"]?([A-Za-z0-9_]+)['"]?$/.exec(
    first
  );
  if (heredocMatch && last === heredocMatch[1]) {
    return lines.slice(1, -1);
  }
  return lines;
}

function isHunkHeader(line: string): boolean {
  const trimmed = line.trimStart();
  return (
    trimmed.startsWith(ADD_FILE_MARKER) ||
    trimmed.startsWith(DELETE_FILE_MARKER) ||
    trimmed.startsWith(UPDATE_FILE_MARKER) ||
    trimmed === END_PATCH_MARKER
  );
}

export function parsePatch(rawPatch: string): PatchHunk[] {
  let lines = rawPatch.replace(/\r\n/g, "\n").trim().split("\n");
  lines = unwrapLenientHeredoc(lines);

  if (lines.length < 2) {
    throw new PatchApplyError(
      "invalid patch: patch must start with '*** Begin Patch' and end with '*** End Patch'"
    );
  }

  if (lines[0].trim() !== BEGIN_PATCH_MARKER) {
    throw new PatchApplyError(
      `invalid patch: first line must be '${BEGIN_PATCH_MARKER}', got '${lines[0]}'`
    );
  }
  if (lines[lines.length - 1].trim() !== END_PATCH_MARKER) {
    throw new PatchApplyError(
      `invalid patch: last line must be '${END_PATCH_MARKER}', got '${
        lines[lines.length - 1]
      }'`
    );
  }

  const hunks: PatchHunk[] = [];
  let idx = 1;
  const endIdx = lines.length - 1;

  if (idx < endIdx && lines[idx].trimStart().startsWith("*** Environment ID: ")) {
    idx += 1;
  }

  while (idx < endIdx) {
    const header = lines[idx].trim();
    if (!header) {
      idx += 1;
      continue;
    }

    if (header.startsWith(ADD_FILE_MARKER)) {
      const targetPath = header.slice(ADD_FILE_MARKER.length).trim();
      if (!targetPath) {
        throw new PatchApplyError(
          `invalid hunk at line ${idx + 1}: missing filename in Add File`
        );
      }
      idx += 1;
      const addedLines: string[] = [];
      while (idx < endIdx && !isHunkHeader(lines[idx])) {
        const l = lines[idx];
        if (!l.startsWith("+")) {
          throw new PatchApplyError(
            `invalid hunk at line ${
              idx + 1
            }: Add File lines must start with '+', got '${l}'`
          );
        }
        addedLines.push(l.slice(1));
        idx += 1;
      }
      const contents =
        addedLines.length > 0 ? `${addedLines.join("\n")}\n` : "";
      hunks.push({ kind: "add", path: targetPath, contents });
      continue;
    }

    if (header.startsWith(DELETE_FILE_MARKER)) {
      const targetPath = header.slice(DELETE_FILE_MARKER.length).trim();
      if (!targetPath) {
        throw new PatchApplyError(
          `invalid hunk at line ${idx + 1}: missing filename in Delete File`
        );
      }
      idx += 1;
      hunks.push({ kind: "delete", path: targetPath });
      continue;
    }

    if (header.startsWith(UPDATE_FILE_MARKER)) {
      const targetPath = header.slice(UPDATE_FILE_MARKER.length).trim();
      if (!targetPath) {
        throw new PatchApplyError(
          `invalid hunk at line ${idx + 1}: missing filename in Update File`
        );
      }
      idx += 1;
      let movePath: string | null = null;
      if (idx < endIdx && lines[idx].trim().startsWith(MOVE_TO_MARKER)) {
        movePath = lines[idx].trim().slice(MOVE_TO_MARKER.length).trim();
        idx += 1;
      }

      const chunks: UpdateFileChunk[] = [];
      while (idx < endIdx && !isHunkHeader(lines[idx])) {
        let changeContext: string | null = null;
        const rawLine = lines[idx];
        if (rawLine.trim() === EMPTY_CHANGE_CONTEXT_MARKER) {
          idx += 1;
        } else if (rawLine.startsWith(CHANGE_CONTEXT_MARKER)) {
          changeContext = rawLine.slice(CHANGE_CONTEXT_MARKER.length);
          idx += 1;
        } else if (chunks.length > 0) {
          throw new PatchApplyError(
            `invalid hunk at line ${
              idx + 1
            }: expected '@@' context header or next '***' hunk, got '${rawLine}'`
          );
        }

        const chunk: UpdateFileChunk = {
          changeContext,
          oldLines: [],
          newLines: [],
          contextLineIndices: [],
          isEndOfFile: false,
        };

        let readChangeLines = 0;
        while (idx < endIdx && !isHunkHeader(lines[idx])) {
          const cl = lines[idx];
          if (cl.trim() === EOF_MARKER) {
            chunk.isEndOfFile = true;
            idx += 1;
            break;
          }
          if (
            readChangeLines > 0 &&
            (cl.trim() === EMPTY_CHANGE_CONTEXT_MARKER ||
              cl.startsWith(CHANGE_CONTEXT_MARKER))
          ) {
            break;
          }

          if (cl === "") {
            // Empty context line where model omitted trailing single space
            chunk.contextLineIndices.push([
              chunk.oldLines.length,
              chunk.newLines.length,
            ]);
            chunk.oldLines.push("");
            chunk.newLines.push("");
          } else if (cl.startsWith(" ")) {
            const text = cl.slice(1);
            chunk.contextLineIndices.push([
              chunk.oldLines.length,
              chunk.newLines.length,
            ]);
            chunk.oldLines.push(text);
            chunk.newLines.push(text);
          } else if (cl.startsWith("-")) {
            chunk.oldLines.push(cl.slice(1));
          } else if (cl.startsWith("+")) {
            chunk.newLines.push(cl.slice(1));
          } else {
            throw new PatchApplyError(
              `invalid patch line ${
                idx + 1
              }: expected '+', '-', or ' ' prefix, got '${cl}'`
            );
          }
          readChangeLines += 1;
          idx += 1;
        }

        if (readChangeLines > 0 || changeContext !== null) {
          chunks.push(chunk);
        }
      }

      if (chunks.length === 0 && !movePath) {
        throw new PatchApplyError(
          `invalid Update File hunk for '${targetPath}': no changes or Move to specified`
        );
      }
      hunks.push({ kind: "update", path: targetPath, movePath, chunks });
      continue;
    }

    throw new PatchApplyError(
      `invalid hunk header at line ${idx + 1}: '${lines[idx]}'`
    );
  }

  if (hunks.length === 0) {
    throw new PatchApplyError("invalid patch: patch contains no file hunks");
  }

  return hunks;
}

function applyChunksToContent(
  originalContent: string,
  displayPath: string,
  chunks: readonly UpdateFileChunk[]
): string {
  const hadTrailingNewline = originalContent.endsWith("\n");
  const normalized = originalContent.replace(/\r\n/g, "\n");
  const rawSplit = normalized.split("\n");
  const originalLines =
    hadTrailingNewline && rawSplit[rawSplit.length - 1] === ""
      ? rawSplit.slice(0, -1)
      : rawSplit;

  const replacements: Array<{
    start: number;
    deleteCount: number;
    insertLines: string[];
  }> = [];

  let lineIndex = 0;

  for (const chunk of chunks) {
    if (chunk.changeContext !== null) {
      let ctxIdx = seekSequence(
        originalLines,
        [chunk.changeContext],
        lineIndex,
        false
      );
      if (ctxIdx === null) {
        const needle = chunk.changeContext.trim();
        if (needle.length >= 2) {
          for (let i = lineIndex; i < originalLines.length; i += 1) {
            if (originalLines[i].includes(needle)) {
              ctxIdx = i;
              break;
            }
          }
        }
      }
      if (ctxIdx === null) {
        throw new PatchApplyError(
          `Failed to find context '${chunk.changeContext}' in ${displayPath}`
        );
      }
      lineIndex = ctxIdx + 1;
    }

    if (chunk.oldLines.length === 0) {
      replacements.push({
        start: originalLines.length,
        deleteCount: 0,
        insertLines: [...chunk.newLines],
      });
      continue;
    }

    let pattern = chunk.oldLines;
    let newSlice = chunk.newLines;
    let found = seekSequence(
      originalLines,
      pattern,
      lineIndex,
      chunk.isEndOfFile
    );

    if (
      found === null &&
      pattern.length > 0 &&
      pattern[pattern.length - 1] === ""
    ) {
      pattern = pattern.slice(0, -1);
      if (newSlice.length > 0 && newSlice[newSlice.length - 1] === "") {
        newSlice = newSlice.slice(0, -1);
      }
      found = seekSequence(
        originalLines,
        pattern,
        lineIndex,
        chunk.isEndOfFile
      );
    }

    if (found === null) {
      throw new PatchApplyError(
        `Failed to find expected lines in ${displayPath}:\n${chunk.oldLines.join(
          "\n"
        )}`
      );
    }

    let oldStart = 0;
    let newStart = 0;
    for (const [oldCtx, newCtx] of chunk.contextLineIndices) {
      if (oldCtx >= pattern.length || newCtx >= newSlice.length) {
        break;
      }
      if (oldStart !== oldCtx || newStart !== newCtx) {
        replacements.push({
          start: found + oldStart,
          deleteCount: oldCtx - oldStart,
          insertLines: newSlice.slice(newStart, newCtx),
        });
      }
      oldStart = oldCtx + 1;
      newStart = newCtx + 1;
    }
    if (oldStart !== pattern.length || newStart !== newSlice.length) {
      replacements.push({
        start: found + oldStart,
        deleteCount: pattern.length - oldStart,
        insertLines: newSlice.slice(newStart),
      });
    }

    lineIndex = found + pattern.length;
  }

  replacements.sort((a, b) => a.start - b.start);

  const nextLines = [...originalLines];
  for (let i = replacements.length - 1; i >= 0; i -= 1) {
    const rep = replacements[i];
    nextLines.splice(rep.start, rep.deleteCount, ...rep.insertLines);
  }

  if (nextLines.length === 0) return "";
  return hadTrailingNewline || originalContent.length === 0
    ? `${nextLines.join("\n")}\n`
    : nextLines.join("\n");
}

function buildCompactDiffPreview(
  relPath: string,
  oldContent: string | null,
  newContent: string | null
): string {
  const maxLines = 120;
  if (oldContent === null && newContent !== null) {
    const lines = newContent.replace(/\n$/, "").split("\n");
    const preview = lines
      .slice(0, maxLines)
      .map((l) => `+${l}`)
      .join("\n");
    const more =
      lines.length > maxLines
        ? `\n... (+${lines.length - maxLines} more lines)`
        : "";
    return `--- /dev/null\n+++ b/${relPath}\n${preview}${more}`;
  }
  if (oldContent !== null && newContent === null) {
    const lines = oldContent.replace(/\n$/, "").split("\n");
    const preview = lines
      .slice(0, 40)
      .map((l) => `-${l}`)
      .join("\n");
    return `--- a/${relPath}\n+++ /dev/null\n${preview}`;
  }

  const oldLines = (oldContent ?? "").replace(/\n$/, "").split("\n");
  const newLines = (newContent ?? "").replace(/\n$/, "").split("\n");
  const diffLines: string[] = [`--- a/${relPath}`, `+++ b/${relPath}`];

  let prefix = 0;
  while (
    prefix < oldLines.length &&
    prefix < newLines.length &&
    oldLines[prefix] === newLines[prefix]
  ) {
    prefix += 1;
  }
  let oldEnd = oldLines.length - 1;
  let newEnd = newLines.length - 1;
  while (
    oldEnd >= prefix &&
    newEnd >= prefix &&
    oldLines[oldEnd] === newLines[newEnd]
  ) {
    oldEnd -= 1;
    newEnd -= 1;
  }

  const ctxBefore = Math.max(0, prefix - 2);
  for (let i = ctxBefore; i < prefix; i += 1) {
    diffLines.push(` ${oldLines[i]}`);
  }
  for (let i = prefix; i <= oldEnd && diffLines.length < maxLines; i += 1) {
    diffLines.push(`-${oldLines[i]}`);
  }
  for (let i = prefix; i <= newEnd && diffLines.length < maxLines; i += 1) {
    diffLines.push(`+${newLines[i]}`);
  }
  const ctxAfterEnd = Math.min(newLines.length, newEnd + 3);
  for (
    let i = newEnd + 1;
    i < ctxAfterEnd && diffLines.length < maxLines;
    i += 1
  ) {
    diffLines.push(` ${newLines[i]}`);
  }
  return diffLines.join("\n");
}

function resolveWritableWorkPath(
  taskDir: string,
  rawRelPath: string
): { absPath: string; normalizedRel: string } {
  const cleaned = rawRelPath.trim().replace(/\\/g, "/").replace(/^\.\//, "");
  const absPath = resolveSafeWorkspacePath(taskDir, cleaned);
  const workRoot = path.resolve(taskDir, "work");
  if (absPath !== workRoot && !absPath.startsWith(workRoot + path.sep)) {
    throw new PatchApplyError(
      `apply_patch may only write inside 'work/' (read-only evidence such as 'input/' cannot be modified): rejected '${rawRelPath}'`
    );
  }
  const normalizedRel = path
    .relative(path.resolve(taskDir), absPath)
    .replace(/\\/g, "/");
  return { absPath, normalizedRel };
}

export interface ApplyPatchResult {
  summaryText: string;
  files: PatchAppliedFileSummary[];
}

export async function applyPatchInWorkspace(
  taskDir: string,
  rawPatch: string
): Promise<ApplyPatchResult> {
  const hunks = parsePatch(rawPatch);

  // Phase 1: Validate all paths and compute all updated file contents atomically in memory before writing.
  type PlannedWrite =
    | {
        action: "add";
        rel: string;
        abs: string;
        content: string;
        diff: string;
      }
    | {
        action: "delete";
        rel: string;
        abs: string;
        diff: string;
      }
    | {
        action: "update" | "move";
        rel: string;
        abs: string;
        moveToRel?: string;
        moveToAbs?: string;
        content: string;
        diff: string;
      };

  const virtualContents = new Map<string, string | null>();
  const planned: PlannedWrite[] = [];

  const readCurrentText = async (abs: string, rel: string): Promise<string> => {
    if (virtualContents.has(abs)) {
      const val = virtualContents.get(abs);
      if (val === null || val === undefined) {
        throw new PatchApplyError(`Failed to read deleted file '${rel}'`);
      }
      return val;
    }
    try {
      return await fs.readFile(abs, "utf-8");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new PatchApplyError(`Failed to read file to update '${rel}': ${msg}`);
    }
  };

  for (const hunk of hunks) {
    if (hunk.kind === "add") {
      const { absPath, normalizedRel } = resolveWritableWorkPath(
        taskDir,
        hunk.path
      );
      virtualContents.set(absPath, hunk.contents);
      planned.push({
        action: "add",
        rel: normalizedRel,
        abs: absPath,
        content: hunk.contents,
        diff: buildCompactDiffPreview(normalizedRel, null, hunk.contents),
      });
    } else if (hunk.kind === "delete") {
      const { absPath, normalizedRel } = resolveWritableWorkPath(
        taskDir,
        hunk.path
      );
      const existing = await readCurrentText(absPath, normalizedRel);
      virtualContents.set(absPath, null);
      planned.push({
        action: "delete",
        rel: normalizedRel,
        abs: absPath,
        diff: buildCompactDiffPreview(normalizedRel, existing, null),
      });
    } else {
      const { absPath, normalizedRel } = resolveWritableWorkPath(
        taskDir,
        hunk.path
      );
      const original = await readCurrentText(absPath, normalizedRel);
      const nextContent =
        hunk.chunks.length > 0
          ? applyChunksToContent(original, normalizedRel, hunk.chunks)
          : original;

      if (hunk.movePath) {
        const dest = resolveWritableWorkPath(taskDir, hunk.movePath);
        virtualContents.set(absPath, null);
        virtualContents.set(dest.absPath, nextContent);
        planned.push({
          action: "move",
          rel: normalizedRel,
          abs: absPath,
          moveToRel: dest.normalizedRel,
          moveToAbs: dest.absPath,
          content: nextContent,
          diff: buildCompactDiffPreview(
            dest.normalizedRel,
            original,
            nextContent
          ),
        });
      } else {
        virtualContents.set(absPath, nextContent);
        planned.push({
          action: "update",
          rel: normalizedRel,
          abs: absPath,
          content: nextContent,
          diff: buildCompactDiffPreview(normalizedRel, original, nextContent),
        });
      }
    }
  }

  // Phase 2: Commit changes to disk.
  const summaryLines = ["Success. Updated the following files:"];
  const fileSummaries: PatchAppliedFileSummary[] = [];

  for (const op of planned) {
    if (op.action === "add") {
      await fs.mkdir(path.dirname(op.abs), { recursive: true });
      await fs.writeFile(op.abs, op.content, "utf-8");
      summaryLines.push(`A ${op.rel}`);
      fileSummaries.push({ path: op.rel, action: "add", diff: op.diff });
    } else if (op.action === "delete") {
      await fs.rm(op.abs, { force: true });
      summaryLines.push(`D ${op.rel}`);
      fileSummaries.push({ path: op.rel, action: "delete", diff: op.diff });
    } else if (op.action === "move" && op.moveToAbs && op.moveToRel) {
      await fs.mkdir(path.dirname(op.moveToAbs), { recursive: true });
      await fs.writeFile(op.moveToAbs, op.content, "utf-8");
      if (op.moveToAbs !== op.abs) {
        await fs.rm(op.abs, { force: true });
      }
      summaryLines.push(`M ${op.rel} -> ${op.moveToRel}`);
      fileSummaries.push({
        path: op.rel,
        action: "move",
        moveTo: op.moveToRel,
        diff: op.diff,
      });
    } else {
      await fs.mkdir(path.dirname(op.abs), { recursive: true });
      await fs.writeFile(op.abs, op.content, "utf-8");
      summaryLines.push(`M ${op.rel}`);
      fileSummaries.push({ path: op.rel, action: "update", diff: op.diff });
    }
  }

  return {
    summaryText: summaryLines.join("\n"),
    files: fileSummaries,
  };
}

/**
 * Detects if an `exec_command` shell command is actually invoking `apply_patch`
 * via heredoc (matching Codex `intercept_apply_patch` in `exec_command.rs`).
 */
export function extractInterceptedApplyPatch(cmd: string): string | null {
  const trimmed = cmd.trim();
  if (!trimmed.startsWith("apply_patch")) {
    return null;
  }
  const beginIdx = trimmed.indexOf(BEGIN_PATCH_MARKER);
  const endIdx = trimmed.lastIndexOf(END_PATCH_MARKER);
  if (beginIdx < 0 || endIdx < beginIdx) {
    return null;
  }
  return trimmed.slice(beginIdx, endIdx + END_PATCH_MARKER.length);
}
