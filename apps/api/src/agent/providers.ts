// The builder agent talks to one provider per run. Every provider except Claude
// speaks the OpenAI-compatible Chat Completions API, so the catalog records the
// base URL and protocol the client layer needs.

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
    reasoningEffort: "minimal",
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
  },
} as const satisfies Record<ProviderId, ProviderSpec>;

export const PROVIDER_IDS = Object.keys(PROVIDERS) as readonly ProviderId[];

export const DEFAULT_PROVIDER: ProviderId = "deepseek";

export type AgentConfig = {
  provider: ProviderId;
  model: string;
  apiKey: string;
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

// Resolve the provider, model, and key for a run. The env argument is injectable
// so tests can cover every branch without touching the real process environment.
export function resolveAgentConfig(
  env: Record<string, string | undefined> = process.env,
): AgentConfig {
  const requested = env["AGENT_PROVIDER"]?.trim() || DEFAULT_PROVIDER;
  const provider = normalizeProviderId(requested);

  if (!provider) {
    throw new Error(
      `AGENT_PROVIDER must be one of ${PROVIDER_IDS.join(", ")} (got "${requested}")`,
    );
  }

  const spec = PROVIDERS[provider];
  const model = env["AGENT_MODEL"]?.trim() || spec.defaultModel;
  const apiKey = env[spec.envKey]?.trim();

  if (!apiKey) {
    throw new Error(
      `${spec.envKey} is not set (required for the ${spec.label} provider)`,
    );
  }

  return { provider, model, apiKey };
}
