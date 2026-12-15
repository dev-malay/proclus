// The builder agent prefers Gemini and falls back through a provider chain.
// Every provider except Claude speaks the OpenAI-compatible Chat Completions
// API, so the catalog records the base URL and protocol the client layer needs.

export type ProviderId =
  | "deepseek"
  | "openai"
  | "claude"
  | "gemini"
  | "opencode"
  | "groq";

export type ProviderProtocol = "openai" | "anthropic";

type BaseProviderSpec = {
  label: string;
  defaultModel: string;
  envKey: string;
};

type OpenAIProviderSpec = BaseProviderSpec & {
  protocol: "openai";
  baseURL: string;
  // DeepSeek rejects a follow-up tool turn unless the assistant's prior
  // reasoning is echoed back. Other compatible providers reject the field.
  echoReasoning?: boolean;
  // Gemini requires the thought signature from the original tool call.
  echoToolExtra?: boolean;
  // Stable cache key for providers with explicit prefix cache routing.
  promptCacheKey?: string;
  // Free tiers cap tokens per minute. A capped provider is skipped when the
  // request does not fit.
  maxRequestTokens?: number;
  // Lowest supported reasoning effort. Gemini 3 models cannot disable
  // thinking, so the builder keeps them at the minimal level.
  reasoningEffort?: "none" | "minimal" | "low" | "medium" | "high";
  // openai reasoning models use this field instead of max_tokens.
  maxTokensField?: "max_tokens" | "max_completion_tokens";
};

type AnthropicProviderSpec = BaseProviderSpec & {
  protocol: "anthropic";
  baseURL: null;
};

export type ProviderSpec = OpenAIProviderSpec | AnthropicProviderSpec;

export const PROVIDERS = {
  deepseek: {
    label: "DeepSeek",
    protocol: "openai",
    baseURL: "https://api.deepseek.com",
    defaultModel: "deepseek-flash",
    envKey: "DEEPSEEK_API_KEY",
    echoReasoning: true,
  },
  openai: {
    label: "OpenAI",
    protocol: "openai",
    baseURL: "https://api.openai.com/v1",
    defaultModel: "gpt-5.4-mini",
    envKey: "OPENAI_API_KEY",
    maxTokensField: "max_completion_tokens",
    promptCacheKey: "proclus-builder"
  },
  claude: {
    label: "Claude",
    protocol: "anthropic",
    baseURL: null,
    defaultModel: "claude-haiku-4-5",
    envKey: "ANTHROPIC_API_KEY",
  },
  gemini: {
    label: "Gemini",
    protocol: "openai",
    baseURL: "https://generativelanguage.googleapis.com/v1beta/openai",
    defaultModel: "gemini-3.6-flash",
    envKey: "GEMINI_API_KEY",
    echoToolExtra: true,
    reasoningEffort: "minimal"
  },
  opencode: {
    label: "OpenCode",
    protocol: "openai",
    baseURL: "https://opencode.ai/inference/openai/v1",
    defaultModel: "deepseek-v4.1-flash",
    envKey: "OPENCODE_API_KEY",
  },
  groq: {
    label: "Groq",
    protocol: "openai",
    baseURL: "https://api.groq.com/openai/v1",
    defaultModel: "openai/gpt-oss-120b",
    envKey: "GROQ_API_KEY",
    // The free tier allows 8000 tokens per minute, so Groq is a fallback for
    // requests that fit inside that window.
    maxRequestTokens: 8_000
  },
} as const satisfies Record<ProviderId, ProviderSpec>;

export const PROVIDER_IDS = Object.keys(PROVIDERS) as readonly ProviderId[];

export const DEFAULT_PROVIDER: ProviderId = "gemini";

export type AgentConfig = {
  provider: ProviderId;
  model: string;
  apiKey: string;
};

export type AgentCandidate = AgentConfig & {
  // A capped provider is skipped when input plus requested output exceeds the
  // cap.
  maxRequestTokens?: number;
};

// Gemini is the primary free provider. Groq's free tier only accepts small
// requests, so it stays at the end of the default chain.
const DEFAULT_FALLBACKS: readonly ProviderId[] = ["gemini", "groq"];
const MAX_KEYS_PER_PROVIDER = 5;

type FallbackEntry = {
  provider: ProviderId;
  model?: string;
};

export function isProviderId(value: string): value is ProviderId {
  return Object.hasOwn(PROVIDERS, value);
}

// Accept the company name for Claude since its key uses the Anthropic name.
export function normalizeProviderId(value: string): ProviderId | null {
  const id = value.trim().toLowerCase();

  if (id === "anthropic") return "claude";
  return isProviderId(id) ? id : null;
}

// Read the primary key and any numbered or comma separated extras. Multiple
// keys for one provider become candidates, so a dead key can be skipped.
function apiKeysFor(
  spec: ProviderSpec,
  env: Record<string, string | undefined>
): string[] {
  const keys: string[] = [];
  const primary = env[spec.envKey]?.trim();

  if (primary) {
    for (const part of primary.split(",")) {
      const key = part.trim();
      if (key) keys.push(key);
    }
  }

  for (let index = 2; index <= MAX_KEYS_PER_PROVIDER; index += 1) {
    const key = env[`${spec.envKey}_${index}`]?.trim();
    if (key) keys.push(key);
  }

  return [...new Set(keys)];
}

function fallbackEntries(
  env: Record<string, string | undefined>
): FallbackEntry[] {
  const raw = env["AGENT_FALLBACKS"]?.trim();

  if (!raw) {
    return DEFAULT_FALLBACKS.map((provider) => ({ provider }));
  }
  // console.log("fallbackEntries", raw);

  if (raw.toLowerCase() === "none") return [];

  return raw
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean)
    .map((value) => {
      const separator = value.indexOf(":");
      const name = separator === -1 ? value : value.slice(0, separator);
      const provider = normalizeProviderId(name);

      if (!provider) {
        throw new Error(
          `AGENT_FALLBACKS has unknown provider "${name}" (expected provider or provider:model)`
        );
      }

      const model =
        separator === -1 ? "" : value.slice(separator + 1).trim();
      return { provider, model: model || undefined };
    });
}

function candidateFor(
  provider: ProviderId,
  model: string,
  apiKey: string
): AgentCandidate {
  const spec = PROVIDERS[provider];
  const candidate: AgentCandidate = { provider, model, apiKey };

  if ("maxRequestTokens" in spec) {
    candidate.maxRequestTokens = spec.maxRequestTokens;
  }

  return candidate;
}

function addUnique(target: AgentCandidate[], candidate: AgentCandidate): void {
  const exists = target.some(
    (item) =>
      item.provider === candidate.provider &&
      item.model === candidate.model &&
      item.apiKey === candidate.apiKey
  );

  if (!exists) target.push(candidate);
}

// Resolve the provider chain for a run. The first candidate is the primary
// model, followed by extra keys and fallback providers. The env argument is
// injectable so tests can cover every branch without the real environment.
export function resolveAgentCandidates(
  env: Record<string, string | undefined> = process.env
): AgentCandidate[] {
  const requested = env["AGENT_PROVIDER"]?.trim() || DEFAULT_PROVIDER;
  const provider = normalizeProviderId(requested);

  if (!provider) {
    throw new Error(
      `AGENT_PROVIDER must be one of ${PROVIDER_IDS.join(", ")} (got "${requested}")`
    );
  }

  const spec = PROVIDERS[provider];
  const model = env["AGENT_MODEL"]?.trim() || spec.defaultModel;
  const keys = apiKeysFor(spec, env);

  if (keys.length === 0) {
    throw new Error(
      `${spec.envKey} is not set (required for the ${spec.label} provider)`
    );
  }

  const candidates: AgentCandidate[] = [];

  for (const key of keys) {
    addUnique(candidates, candidateFor(provider, model, key));
  }

  for (const entry of fallbackEntries(env)) {
    const fallbackSpec = PROVIDERS[entry.provider];
    const fallbackModel = entry.model ?? fallbackSpec.defaultModel;

    for (const key of apiKeysFor(fallbackSpec, env)) {
      addUnique(candidates, candidateFor(entry.provider, fallbackModel, key));
    }
  }

  return candidates;
}

// Resolve only the primary provider, model, and key.
export function resolveAgentConfig(
  env: Record<string, string | undefined> = process.env
): AgentConfig {
  const [primary] = resolveAgentCandidates(env);

  if (!primary) {
    throw new Error("no agent provider is configured");
  }

  return {
    provider: primary.provider,
    model: primary.model,
    apiKey: primary.apiKey
  };
  // console.log("resolveAgentConfig", returnValue);
}
