import { describe, expect, test } from "bun:test";
import {
  PROVIDER_IDS,
  PROVIDERS,
  resolveAgentCandidates,
  resolveAgentConfig
} from "./providers";

describe("provider catalog", () => {
  test("lists the six supported providers", () => {
    expect(PROVIDER_IDS).toEqual([
      "deepseek",
      "openai",
      "claude",
      "gemini",
      "opencode",
      "groq",
    ]);
  });

  test("gives every provider a default model and a distinct key", () => {
    const envKeys = new Set<string>();

    for (const id of PROVIDER_IDS) {
      const spec = PROVIDERS[id];

      expect(spec.defaultModel.length).toBeGreaterThan(0);
      expect(spec.envKey.length).toBeGreaterThan(0);
      envKeys.add(spec.envKey);
    }

    expect(envKeys.size).toBe(PROVIDER_IDS.length);
  });
});

describe("resolveAgentConfig", () => {
  test("defaults to Gemini", () => {
    expect(resolveAgentConfig({ GEMINI_API_KEY: "sk-test" })).toEqual({
      provider: "gemini",
      model: "gemini-3.6-flash",
      apiKey: "sk-test",
    });
  });

  test("resolves every provider from its own key", () => {
    for (const id of PROVIDER_IDS) {
      const spec = PROVIDERS[id];

      expect(
        resolveAgentConfig({ AGENT_PROVIDER: id, [spec.envKey]: "test-key" }),
      ).toEqual({ provider: id, model: spec.defaultModel, apiKey: "test-key" });
    }
  });

  test("reads a model override and trims it", () => {
    expect(
      resolveAgentConfig({
        AGENT_PROVIDER: "groq",
        AGENT_MODEL: "  my-model  ",
        GROQ_API_KEY: "gsk-test",
      }),
    ).toEqual({ provider: "groq", model: "my-model", apiKey: "gsk-test" });
  });

  test("accepts the anthropic alias for Claude", () => {
    expect(
      resolveAgentConfig({
        AGENT_PROVIDER: "anthropic",
        ANTHROPIC_API_KEY: "sk-ant-test",
      }),
    ).toEqual({
      provider: "claude",
      model: "claude-haiku-4-5",
      apiKey: "sk-ant-test",
    });
  });

  test("falls back to the default model when AGENT_MODEL is blank", () => {
    expect(
      resolveAgentConfig({
        AGENT_PROVIDER: "opencode",
        AGENT_MODEL: "   ",
        OPENCODE_API_KEY: "key",
      }).model,
    ).toBe("deepseek-v4.1-flash");
  });

  test("rejects an unknown provider and lists the valid ids", () => {
    expect(() => resolveAgentConfig({ AGENT_PROVIDER: "mistral" })).toThrow(
      'AGENT_PROVIDER must be one of deepseek, openai, claude, gemini, opencode, groq (got "mistral")',
    );
  });

  test("reports the missing key for the selected provider", () => {
    expect(() => resolveAgentConfig({ AGENT_PROVIDER: "openai" })).toThrow(
      "OPENAI_API_KEY is not set (required for the OpenAI provider)",
    );
  });

  test("treats a blank key as missing", () => {
    expect(() =>
      resolveAgentConfig({ AGENT_PROVIDER: "gemini", GEMINI_API_KEY: "   " }),
    ).toThrow("GEMINI_API_KEY is not set (required for the Gemini provider)");
  });
});

describe("resolveAgentCandidates", () => {
  test("keeps the primary key first and adds extra keys", () => {
    const candidates = resolveAgentCandidates({
      AGENT_PROVIDER: "gemini",
      GEMINI_API_KEY: "key-1, key-2",
      GEMINI_API_KEY_3: "key-3"
    });

    expect(candidates.map((candidate) => candidate.apiKey)).toEqual([
      "key-1",
      "key-2",
      "key-3"
    ]);
    expect(
      candidates.every((candidate) => candidate.provider === "gemini")
    ).toBe(true);
  });

  test("adds Gemini and Groq after a paid primary", () => {
    const candidates = resolveAgentCandidates({
      AGENT_PROVIDER: "deepseek",
      DEEPSEEK_API_KEY: "sk-deepseek",
      GEMINI_API_KEY: "gemini-key",
      GROQ_API_KEY: "groq-key"
    });

    expect(
      candidates.map((candidate) => `${candidate.provider}:${candidate.model}`)
    ).toEqual([
      "deepseek:deepseek-flash",
      "gemini:gemini-3.6-flash",
      "groq:openai/gpt-oss-120b"
    ]);
    expect(candidates.at(-1)?.maxRequestTokens).toBe(8_000);
  });

  test("honors an explicit fallback model", () => {
    const candidates = resolveAgentCandidates({
      AGENT_PROVIDER: "gemini",
      GEMINI_API_KEY: "gemini-key",
      AGENT_FALLBACKS: "groq:openai/gpt-oss-20b, deepseek",
      GROQ_API_KEY: "groq-key",
      DEEPSEEK_API_KEY: "sk-deepseek"
    });

    expect(
      candidates.map((candidate) => `${candidate.provider}:${candidate.model}`)
    ).toEqual([
      "gemini:gemini-3.6-flash",
      "groq:openai/gpt-oss-20b",
      "deepseek:deepseek-flash"
    ]);
  });

  test("skips fallbacks that have no key", () => {
    const candidates = resolveAgentCandidates({
      AGENT_PROVIDER: "gemini",
      GEMINI_API_KEY: "gemini-key",
      AGENT_FALLBACKS: "groq, deepseek"
    });

    expect(candidates).toHaveLength(1);
  });

  test("allows the fallback chain to be disabled", () => {
    const candidates = resolveAgentCandidates({
      AGENT_PROVIDER: "gemini",
      GEMINI_API_KEY: "gemini-key",
      GROQ_API_KEY: "groq-key",
      AGENT_FALLBACKS: "none"
    });

    expect(candidates).toHaveLength(1);
  });

  test("does not repeat the primary provider", () => {
    const candidates = resolveAgentCandidates({
      AGENT_PROVIDER: "gemini",
      GEMINI_API_KEY: "gemini-key",
      GROQ_API_KEY: "groq-key"
    });

    expect(candidates.map((candidate) => candidate.provider)).toEqual([
      "gemini",
      "groq"
    ]);
  });

  test("rejects an unknown fallback provider", () => {
    expect(() =>
      resolveAgentCandidates({
        AGENT_PROVIDER: "gemini",
        GEMINI_API_KEY: "gemini-key",
        AGENT_FALLBACKS: "mistral"
      })
    ).toThrow(
      'AGENT_FALLBACKS has unknown provider "mistral" (expected provider or provider:model)'
    );
  });
});
