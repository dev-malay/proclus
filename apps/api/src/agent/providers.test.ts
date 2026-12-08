import { describe, expect, test } from "bun:test";
import { PROVIDER_IDS, PROVIDERS, resolveAgentConfig } from "./providers";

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
  test("defaults to DeepSeek", () => {
    expect(resolveAgentConfig({ DEEPSEEK_API_KEY: "sk-test" })).toEqual({
      provider: "deepseek",
      model: "deepseek-flash",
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
