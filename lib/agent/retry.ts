/**
 * Codex-aligned stream error classification and exponential backoff retry policy.
 *
 * Ported from `codex-rs/core/src/responses_retry.rs`.
 */

export const MAX_SAMPLING_RETRIES = 4;
const BASE_RETRY_DELAYS_MS = [2_000, 5_000, 10_000, 20_000] as const;
const MAX_RETRY_DELAY_MS = 60_000;

function extractErrorStatus(err: unknown): number | undefined {
  if (!err || typeof err !== "object") return undefined;
  const rec = err as Record<string, unknown>;
  if (typeof rec.statusCode === "number") return rec.statusCode;
  if (typeof rec.status === "number") return rec.status;
  if (rec.cause && typeof rec.cause === "object") {
    return extractErrorStatus(rec.cause);
  }
  return undefined;
}

function extractRetryAfterMs(err: unknown): number | undefined {
  if (!err || typeof err !== "object") return undefined;
  const rec = err as Record<string, unknown>;
  const headers = rec.responseHeaders as Record<string, string> | undefined;
  if (!headers) return undefined;

  const raw =
    headers["retry-after"] ??
    headers["Retry-After"] ??
    headers["retry-after-ms"];
  if (!raw) return undefined;

  if (headers["retry-after-ms"]) {
    const ms = Number.parseFloat(raw);
    if (Number.isFinite(ms) && ms > 0) {
      return Math.min(MAX_RETRY_DELAY_MS, Math.ceil(ms));
    }
  }

  const secs = Number.parseFloat(raw);
  if (Number.isFinite(secs) && secs > 0) {
    return Math.min(MAX_RETRY_DELAY_MS, Math.ceil(secs * 1000));
  }

  const dateMs = Date.parse(raw);
  if (Number.isFinite(dateMs)) {
    const delta = dateMs - Date.now();
    if (delta > 0) {
      return Math.min(MAX_RETRY_DELAY_MS, delta);
    }
  }
  return undefined;
}

export function formatErrorMessage(err: unknown): string {
  if (err instanceof Error) {
    const causeMsg =
      err.cause instanceof Error ? ` (${err.cause.message})` : "";
    return `${err.message}${causeMsg}`;
  }
  return String(err);
}

export function isReasoningUnsupportedError(err: unknown): boolean {
  const msg = formatErrorMessage(err).toLowerCase();
  return (
    msg.includes("reasoning") ||
    msg.includes("thinking") ||
    msg.includes("reasoning_effort") ||
    (msg.includes("effort") &&
      (msg.includes("unsupported") ||
        msg.includes("unknown") ||
        msg.includes("invalid"))) ||
    msg.includes("unknown parameter") ||
    msg.includes("unrecognized")
  );
}

export function isVisionUnsupportedError(err: unknown): boolean {
  const status = extractErrorStatus(err);
  const msg = formatErrorMessage(err).toLowerCase();
  if (status && status >= 500) return false;
  return (
    msg.includes("image_url") ||
    msg.includes("vision") ||
    msg.includes("multimodal") ||
    msg.includes("does not support image") ||
    msg.includes("image input") ||
    msg.includes("expected string") ||
    msg.includes("content must be a string")
  );
}

export function isContextWindowExceededError(err: unknown): boolean {
  const msg = formatErrorMessage(err).toLowerCase();
  return (
    msg.includes("context_length_exceeded") ||
    msg.includes("maximum context length") ||
    msg.includes("context window") ||
    msg.includes("prompt is too long") ||
    msg.includes("too many tokens") ||
    msg.includes("input length") ||
    msg.includes("exceeds the model's maximum")
  );
}

export interface StreamRetryDecision {
  shouldRetry: boolean;
  delayMs: number;
  reason: string;
}

export function computeStreamRetryDecision(
  err: unknown,
  attempt: number
): StreamRetryDecision {
  if (attempt > MAX_SAMPLING_RETRIES) {
    return { shouldRetry: false, delayMs: 0, reason: "retry limit exhausted" };
  }

  const status = extractErrorStatus(err);
  const msg = formatErrorMessage(err);
  const lower = msg.toLowerCase();

  // Never retry authentication/permission errors or explicit context/schema errors here.
  if (status === 401 || status === 403 || status === 404) {
    return { shouldRetry: false, delayMs: 0, reason: "terminal HTTP status" };
  }

  const isRateLimit =
    status === 429 ||
    lower.includes("rate limit") ||
    lower.includes("too many requests") ||
    lower.includes("429");

  const isServerTransient =
    status === 408 ||
    status === 409 ||
    status === 500 ||
    status === 502 ||
    status === 503 ||
    status === 504 ||
    status === 529 ||
    lower.includes("overloaded") ||
    lower.includes("temporarily unavailable") ||
    lower.includes("bad gateway") ||
    lower.includes("gateway timeout") ||
    lower.includes("service unavailable");

  const isNetworkTransient =
    lower.includes("econnreset") ||
    lower.includes("etimedout") ||
    lower.includes("econnrefused") ||
    lower.includes("epipe") ||
    lower.includes("und_err_socket") ||
    lower.includes("socket hang up") ||
    lower.includes("fetch failed") ||
    lower.includes("network") ||
    lower.includes("terminated") ||
    lower.includes("premature close") ||
    lower.includes("stream closed");

  if (!isRateLimit && !isServerTransient && !isNetworkTransient) {
    return { shouldRetry: false, delayMs: 0, reason: "non-retryable error" };
  }

  const serverRetryAfter = extractRetryAfterMs(err);
  const fallbackBase =
    BASE_RETRY_DELAYS_MS[
      Math.min(attempt - 1, BASE_RETRY_DELAYS_MS.length - 1)
    ];
  const jitter = Math.floor(Math.random() * 600);
  const delayMs = Math.min(
    MAX_RETRY_DELAY_MS,
    (serverRetryAfter ?? fallbackBase) + jitter
  );

  const reason = isRateLimit
    ? "模型接口触发限流 (429)"
    : isServerTransient
      ? `模型服务端繁忙 (${status ?? "5xx"})`
      : "网络连接瞬时中断";

  return {
    shouldRetry: true,
    delayMs,
    reason: `${reason}：${msg.slice(0, 180)}`,
  };
}

export async function sleepWithAbort(
  delayMs: number,
  abortSignal?: AbortSignal
): Promise<void> {
  if (delayMs <= 0) return;
  if (abortSignal?.aborted) {
    throw new Error("Aborted");
  }

  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error("Aborted"));
    };
    const timer = setTimeout(() => {
      abortSignal?.removeEventListener("abort", onAbort);
      resolve();
    }, delayMs);
    abortSignal?.addEventListener("abort", onAbort, { once: true });
  });
}
