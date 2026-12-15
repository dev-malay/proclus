import { ClaudeProvider } from "./claude";
import { OpenAICompatibleProvider } from "./openaiCompatible";
import { PROVIDERS, type AgentConfig } from "./providers";
import type { ProviderClient } from "./types";

// Build the streaming client that matches the configured provider. The catalog
// supplies the wire protocol, base URL, and any provider quirks, so callers only
// pass the resolved run configuration.
export function createProviderClient(config: AgentConfig): ProviderClient {
  const spec = PROVIDERS[config.provider];

  if (spec.protocol === "anthropic") {
    return new ClaudeProvider({
      apiKey: config.apiKey,
      model: config.model,
    });
  }

  return new OpenAICompatibleProvider({
    baseURL: spec.baseURL,
    apiKey: config.apiKey,
    model: config.model,
    echoReasoning: "echoReasoning" in spec ? spec.echoReasoning : false,
    echoToolExtra: "echoToolExtra" in spec ? spec.echoToolExtra : false,
    promptCacheKey:
      "promptCacheKey" in spec ? spec.promptCacheKey : undefined,
    reasoningEffort:
      "reasoningEffort" in spec ? spec.reasoningEffort : undefined,
    maxTokensField: "maxTokensField" in spec ? spec.maxTokensField : undefined
  });
}
