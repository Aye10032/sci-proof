import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import type { LanguageModel } from "ai";

import {
  getModelProfileConfig,
  type ModelProfileConfig,
  type ModelProfileId,
  type ThinkingLevel,
} from "@/lib/config/env";

export function createModelForProfile(profileId: ModelProfileId): {
  model: LanguageModel;
  config: ModelProfileConfig;
} {
  const config = getModelProfileConfig(profileId);
  if (!config.configured) {
    throw new Error(
      `模型配置不完整：请在环境变量中配置 ${
        profileId === "local" ? "LOCAL_MODEL_*" : "ONLINE_MODEL_*"
      }`
    );
  }

  const provider = createOpenAICompatible({
    name: `sciproof-${profileId}`,
    baseURL: config.baseUrl,
    apiKey: config.apiKey,
    includeUsage: true,
  });

  return {
    model: provider.chatModel(config.modelName),
    config,
  };
}

export type ReasoningOption =
  | "none"
  | "minimal"
  | "low"
  | "medium"
  | "high"
  | undefined;

export function resolveReasoningOption(
  thinkingLevel: ThinkingLevel
): ReasoningOption {
  if (thinkingLevel === "provider-default") {
    return undefined;
  }
  return thinkingLevel;
}
