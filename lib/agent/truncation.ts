/**
 * Codex-aligned two-tier output truncation system.
 *
 * Ports:
 * - `codex-rs/utils/head-tail-buffer/src/lib.rs` (`HeadTailBuffer`)
 * - `codex-rs/utils/string/src/truncate.rs` (`plan_token_truncation`, `truncate_middle_chars`)
 * - `codex-rs/utils/output-truncation/src/lib.rs` (`TruncationPolicy`, `formatted_truncate_text`)
 * - `codex-rs/core/src/unified_exec/output.rs` (`CapturedStream`)
 */

export const APPROX_BYTES_PER_TOKEN = 4;
export const UNIFIED_EXEC_OUTPUT_MAX_BYTES = 1024 * 1024; // 1 MiB collection cap
export const DEFAULT_EXEC_MAX_OUTPUT_TOKENS = 10_000;
export const MAX_EXEC_OUTPUT_TOKENS_CAP = 30_000;

export type TruncationPolicy =
  | { kind: "bytes"; bytes: number }
  | { kind: "tokens"; tokens: number };

export function bytesPolicy(bytes: number): TruncationPolicy {
  return { kind: "bytes", bytes: Math.max(0, Math.floor(bytes)) };
}

export function tokensPolicy(tokens: number): TruncationPolicy {
  return { kind: "tokens", tokens: Math.max(0, Math.floor(tokens)) };
}

export function policyByteBudget(policy: TruncationPolicy): number {
  return policy.kind === "bytes"
    ? policy.bytes
    : approxBytesForTokens(policy.tokens);
}

export function policyTokenBudget(policy: TruncationPolicy): number {
  return policy.kind === "tokens"
    ? policy.tokens
    : approxTokensFromByteCount(policy.bytes);
}

export function withSerializationAllowance(
  policy: TruncationPolicy,
  factor = 1.2
): TruncationPolicy {
  return policy.kind === "bytes"
    ? bytesPolicy(Math.floor(policy.bytes * factor))
    : tokensPolicy(Math.floor(policy.tokens * factor));
}

export function approxTokenCount(text: string): number {
  if (!text) return 0;
  const byteLen = Buffer.byteLength(text, "utf-8");
  return Math.ceil(byteLen / APPROX_BYTES_PER_TOKEN);
}

export function approxBytesForTokens(tokens: number): number {
  return Math.max(0, Math.floor(tokens)) * APPROX_BYTES_PER_TOKEN;
}

export function approxTokensFromByteCount(bytes: number): number {
  if (bytes <= 0) return 0;
  return Math.ceil(bytes / APPROX_BYTES_PER_TOKEN);
}

export function formatOutputOmissionMarker(omittedBytes: number): string {
  return `[... omitted ${omittedBytes} bytes ...]`;
}

/**
 * Symmetric capped byte buffer (50% head, 50% tail) matching `HeadTailBuffer`
 * in `codex-rs/utils/head-tail-buffer/src/lib.rs`.
 */
export class HeadTailBuffer {
  private readonly headBudget: number;
  private readonly tailBudget: number;
  private readonly headChunks: Buffer[] = [];
  private headLen = 0;
  private tailBuf: Buffer = Buffer.alloc(0);
  private omitted = 0;

  constructor(maxBytes: number = UNIFIED_EXEC_OUTPUT_MAX_BYTES) {
    const cap = Math.max(64, Math.floor(maxBytes));
    this.headBudget = Math.floor(cap / 2);
    this.tailBudget = cap - this.headBudget;
  }

  get retainedBytes(): number {
    return this.headLen + this.tailBuf.byteLength;
  }

  get omittedBytes(): number {
    return this.omitted;
  }

  get totalBytes(): number {
    return this.retainedBytes + this.omitted;
  }

  pushChunk(chunk: Buffer | string): void {
    const buf =
      typeof chunk === "string" ? Buffer.from(chunk, "utf-8") : chunk;
    if (buf.byteLength === 0) return;

    const remainingHead = Math.max(0, this.headBudget - this.headLen);
    let rest = buf;
    if (remainingHead > 0) {
      const take = Math.min(remainingHead, buf.byteLength);
      this.headChunks.push(Buffer.from(buf.subarray(0, take)));
      this.headLen += take;
      rest = buf.subarray(take);
    }

    if (rest.byteLength === 0) return;
    this.pushTail(rest);
  }

  private pushTail(chunk: Buffer): void {
    if (this.tailBudget <= 0) {
      this.omitted += chunk.byteLength;
      return;
    }

    const remainingTail = Math.max(
      0,
      this.tailBudget - this.tailBuf.byteLength
    );
    const excessTail = Math.max(0, chunk.byteLength - remainingTail);
    this.omitted += excessTail;

    if (excessTail === 0) {
      this.tailBuf = Buffer.concat([this.tailBuf, chunk]);
      return;
    }

    if (excessTail < this.tailBuf.byteLength) {
      const keptExisting = this.tailBuf.subarray(excessTail);
      this.tailBuf = Buffer.concat([keptExisting, chunk]);
    } else {
      const skip = excessTail - this.tailBuf.byteLength;
      this.tailBuf = Buffer.from(chunk.subarray(skip));
    }
  }

  toBytes(): Buffer {
    return Buffer.concat([...this.headChunks, this.tailBuf]);
  }

  toBytesWithOmissionMarker(): Buffer {
    if (this.omitted === 0) {
      return this.toBytes();
    }
    const marker = Buffer.from(
      `\n${formatOutputOmissionMarker(this.omitted)}\n`,
      "utf-8"
    );
    return Buffer.concat([...this.headChunks, marker, this.tailBuf]);
  }

  snapshotCapturedStream(): CapturedStream {
    return {
      text: this.toBytesWithOmissionMarker().toString("utf-8"),
      omittedBytes: this.omitted,
    };
  }
}

export interface CapturedStream {
  text: string;
  omittedBytes: number;
}

/**
 * Slices a UTF-8 string keeping at most `leftBytes` from the beginning and
 * `rightBytes` from the end without splitting Unicode surrogate pairs or UTF-8 multi-byte chars.
 */
function splitUtf8HeadTail(
  input: string,
  leftBudgetBytes: number,
  rightBudgetBytes: number
): { prefix: string; suffix: string; removedChars: number; removedBytes: number } {
  const totalBytes = Buffer.byteLength(input, "utf-8");
  if (totalBytes <= leftBudgetBytes + rightBudgetBytes) {
    return { prefix: input, suffix: "", removedChars: 0, removedBytes: 0 };
  }

  const codePoints = Array.from(input);
  const byteLengths = codePoints.map((cp) => Buffer.byteLength(cp, "utf-8"));

  let prefixCount = 0;
  let usedLeft = 0;
  while (prefixCount < codePoints.length) {
    const next = usedLeft + byteLengths[prefixCount];
    if (next > leftBudgetBytes) break;
    usedLeft = next;
    prefixCount += 1;
  }

  let suffixStart = codePoints.length;
  let usedRight = 0;
  while (suffixStart > prefixCount) {
    const prevIdx = suffixStart - 1;
    const next = usedRight + byteLengths[prevIdx];
    if (next > rightBudgetBytes) break;
    usedRight = next;
    suffixStart = prevIdx;
  }

  const removedChars = Math.max(0, suffixStart - prefixCount);
  const removedBytes = Math.max(0, totalBytes - usedLeft - usedRight);
  return {
    prefix: codePoints.slice(0, prefixCount).join(""),
    suffix: codePoints.slice(suffixStart).join(""),
    removedChars,
    removedBytes,
  };
}

export function truncateMiddleChars(text: string, maxBytes: number): string {
  const totalBytes = Buffer.byteLength(text, "utf-8");
  if (totalBytes <= maxBytes) return text;
  const leftBudget = Math.floor(maxBytes / 2);
  const rightBudget = maxBytes - leftBudget;
  const { prefix, suffix, removedChars } = splitUtf8HeadTail(
    text,
    leftBudget,
    rightBudget
  );
  return `${prefix}…${removedChars} chars truncated…${suffix}`;
}

export function truncateMiddleTokens(text: string, maxTokens: number): string {
  const maxBytes = approxBytesForTokens(maxTokens);
  const totalBytes = Buffer.byteLength(text, "utf-8");
  if (totalBytes <= maxBytes) return text;
  const leftBudget = Math.floor(maxBytes / 2);
  const rightBudget = maxBytes - leftBudget;
  const { prefix, suffix, removedBytes } = splitUtf8HeadTail(
    text,
    leftBudget,
    rightBudget
  );
  const removedTokens = approxTokensFromByteCount(removedBytes);
  return `${prefix}…${removedTokens} tokens truncated…${suffix}`;
}

export function truncateText(text: string, policy: TruncationPolicy): string {
  return policy.kind === "bytes"
    ? truncateMiddleChars(text, policy.bytes)
    : truncateMiddleTokens(text, policy.tokens);
}

export function countOutputLines(text: string): number {
  if (!text) return 0;
  let count = 1;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) {
      count += 1;
    }
  }
  if (text.endsWith("\n")) {
    count -= 1;
  }
  return Math.max(1, count);
}

export function formattedTruncateText(
  content: string,
  policy: TruncationPolicy
): string {
  const byteLen = Buffer.byteLength(content, "utf-8");
  if (byteLen <= policyByteBudget(policy)) {
    return content;
  }
  const originalTokenCount = approxTokenCount(content);
  const totalLines = countOutputLines(content);
  const header = `Warning: truncated output (original token count: ${originalTokenCount})\nTotal output lines: ${totalLines}\n\n`;
  const snippet = truncateText(content, policy);
  return `${header}${snippet}`;
}

/**
 * Renders a `CapturedStream` under a model-facing `TruncationPolicy`, matching
 * `CapturedStream::render` in `codex-rs/core/src/unified_exec/output.rs`.
 */
export function renderCapturedStream(
  captured: CapturedStream,
  policy?: TruncationPolicy,
  originalTokens?: number
): string {
  if (!policy) {
    return captured.text;
  }
  if (captured.omittedBytes === 0) {
    return formattedTruncateText(captured.text, policy);
  }

  const truncated = truncateText(captured.text, policy);
  const marker = formatOutputOmissionMarker(captured.omittedBytes);
  const notice = truncated.includes(marker) ? "" : `${marker}\n`;
  const rawBytes = Buffer.byteLength(captured.text, "utf-8");

  if (rawBytes <= policyByteBudget(policy)) {
    return notice ? `${notice}${truncated}` : truncated;
  }

  const tokens = originalTokens ?? approxTokenCount(captured.text);
  return `Warning: truncated output (original token count: ${tokens})\n${notice}\n${truncated}`;
}

export function resolveExecMaxTokens(requested?: number): number {
  if (typeof requested !== "number" || !Number.isFinite(requested)) {
    return DEFAULT_EXEC_MAX_OUTPUT_TOKENS;
  }
  return Math.min(
    MAX_EXEC_OUTPUT_TOKENS_CAP,
    Math.max(64, Math.floor(requested))
  );
}
