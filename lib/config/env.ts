import fs from "node:fs";
import path from "node:path";

export type ModelProfileId = "local" | "online";

export type ThinkingLevel =
  | "provider-default"
  | "none"
  | "minimal"
  | "low"
  | "medium"
  | "high";

export const VALID_THINKING_LEVELS: readonly ThinkingLevel[] = [
  "provider-default",
  "none",
  "minimal",
  "low",
  "medium",
  "high",
] as const;

export interface ModelProfileConfig {
  id: ModelProfileId;
  label: string;
  modelName: string;
  baseUrl: string;
  apiKey: string;
  defaultThinking: ThinkingLevel;
  contextWindow: number;
  configured: boolean;
}

export interface PublicModelInfo {
  id: ModelProfileId;
  label: string;
  modelName: string;
  configured: boolean;
  defaultThinking: ThinkingLevel;
  contextWindow: number;
}

export interface PublicAppConfig {
  models: Record<ModelProfileId, PublicModelInfo>;
  retentionDays: number;
  maxUploadMb: number;
  compactThreshold: number;
  subAgentsAvailable: boolean;
}

const PLACEHOLDER_KEYS = new Set([
  "",
  "sk-your-api-key-here",
  "your-api-key",
  "replace-me",
]);

function parseThinkingLevel(
  raw: string | undefined,
  fallback: ThinkingLevel = "medium"
): ThinkingLevel {
  const trimmed = raw?.trim().toLowerCase();
  if (
    trimmed === "provider-default" ||
    trimmed === "none" ||
    trimmed === "minimal" ||
    trimmed === "low" ||
    trimmed === "medium" ||
    trimmed === "high"
  ) {
    return trimmed;
  }
  return fallback;
}

function parsePositiveInt(
  raw: string | undefined,
  fallback: number,
  min = 1
): number {
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < min) return fallback;
  return parsed;
}

export function normalizeThinkingLevel(
  raw: unknown,
  fallback: ThinkingLevel = "medium"
): ThinkingLevel {
  if (typeof raw === "string") {
    return parseThinkingLevel(raw, fallback);
  }
  return fallback;
}

export function getModelProfileConfig(id: ModelProfileId): ModelProfileConfig {
  const prefix = id === "local" ? "LOCAL_MODEL" : "ONLINE_MODEL";
  const defaultLabel = id === "local" ? "本地模型" : "在线大模型";

  const label = process.env[`${prefix}_LABEL`]?.trim() || defaultLabel;
  const modelName = process.env[`${prefix}_NAME`]?.trim() || "";
  const baseUrl = process.env[`${prefix}_BASE_URL`]?.trim() || "";
  const rawApiKey = process.env[`${prefix}_API_KEY`]?.trim() || "";
  const defaultThinking = parseThinkingLevel(
    process.env[`${prefix}_DEFAULT_THINKING`],
    "medium"
  );
  const defaultContextWindow = id === "local" ? 65_536 : 128_000;
  const contextWindow = parsePositiveInt(
    process.env[`${prefix}_CONTEXT_WINDOW`],
    defaultContextWindow,
    4096
  );

  const hasEndpoint = Boolean(baseUrl && modelName);
  const configured =
    id === "local"
      ? hasEndpoint
      : hasEndpoint && !PLACEHOLDER_KEYS.has(rawApiKey);

  const apiKey =
    id === "local" ? rawApiKey || "local-model" : rawApiKey;

  return {
    id,
    label,
    modelName,
    baseUrl,
    apiKey,
    defaultThinking,
    contextWindow,
    configured,
  };
}

export function getRetentionDays(): number {
  return parsePositiveInt(process.env.RETENTION_DAYS, 10, 1);
}

export function getMaxUploadMb(): number {
  return parsePositiveInt(process.env.MAX_UPLOAD_MB, 100, 1);
}

export function getMaxUploadBytes(): number {
  return getMaxUploadMb() * 1024 * 1024;
}

export function getMaxConcurrentTasks(): number {
  return parsePositiveInt(process.env.MAX_CONCURRENT_TASKS, 1, 1);
}

function parseMaxSteps(raw: string | undefined, min = 1): number {
  if (!raw?.trim()) return Infinity;
  const lower = raw.trim().toLowerCase();
  if (
    lower === "inf" ||
    lower === "infinity" ||
    lower === "unlimited" ||
    lower === "0"
  ) {
    return Infinity;
  }
  const parsed = Number.parseInt(lower, 10);
  if (!Number.isFinite(parsed) || parsed < min) return Infinity;
  return parsed;
}

export function getAgentMaxSteps(): number {
  return parseMaxSteps(process.env.AGENT_MAX_STEPS, 5);
}

export function getSubAgentMaxSteps(): number {
  return parseMaxSteps(process.env.SUBAGENT_MAX_STEPS, 4);
}

export function getAgentMaxDepth(): number {
  return parsePositiveInt(process.env.AGENT_MAX_DEPTH, 1, 0);
}

export function getAgentMaxThreads(): number {
  return parsePositiveInt(
    process.env.AGENT_MAX_THREADS ?? process.env.AGENT_MAX_CONCURRENCY,
    6,
    1
  );
}

export function getContextCompactThreshold(): number {
  const raw = process.env.CONTEXT_COMPACT_THRESHOLD?.trim();
  if (!raw) return 0.75;
  const parsed = Number.parseFloat(raw);
  if (!Number.isFinite(parsed)) return 0.75;
  return Math.min(0.95, Math.max(0.4, parsed));
}

export function getContextKeepRecentExchanges(): number {
  return parsePositiveInt(process.env.CONTEXT_KEEP_RECENT_EXCHANGES, 4, 1);
}

export function getPythonTimeoutMs(): number {
  return parsePositiveInt(process.env.PYTHON_EXEC_TIMEOUT_MS, 60_000, 5_000);
}

export function getDataDir(): string {
  const raw = process.env.DATA_DIR?.trim() || "./data";
  return path.resolve(/*turbopackIgnore: true*/ process.cwd(), raw);
}

export function getPythonBin(): string {
  const envBin = process.env.PYTHON_BIN?.trim();
  if (envBin) {
    return path.isAbsolute(envBin)
      ? envBin
      : path.resolve(/*turbopackIgnore: true*/ process.cwd(), envBin);
  }
  const venvPython = path.resolve(
    /*turbopackIgnore: true*/ process.cwd(),
    ".venv",
    "bin",
    "python"
  );
  if (fs.existsSync(venvPython)) {
    return venvPython;
  }
  return "python3";
}

export function getPublicAppConfig(): PublicAppConfig {
  const local = getModelProfileConfig("local");
  const online = getModelProfileConfig("online");

  return {
    models: {
      local: {
        id: local.id,
        label: local.label,
        modelName: local.modelName,
        configured: local.configured,
        defaultThinking: local.defaultThinking,
        contextWindow: local.contextWindow,
      },
      online: {
        id: online.id,
        label: online.label,
        modelName: online.modelName,
        configured: online.configured,
        defaultThinking: online.defaultThinking,
        contextWindow: online.contextWindow,
      },
    },
    retentionDays: getRetentionDays(),
    maxUploadMb: getMaxUploadMb(),
    compactThreshold: getContextCompactThreshold(),
    subAgentsAvailable: getAgentMaxDepth() > 0,
  };
}
