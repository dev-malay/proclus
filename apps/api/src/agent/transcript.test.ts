import { describe, expect, test } from "bun:test"
import { toChatMessage, TranscriptError } from "./transcript"

describe("toChatMessage", () => {
  test("restores plain text turns", () => {
    expect(toChatMessage("system", "rules")).toEqual({
      role: "system",
      content: "rules"
    })
    expect(toChatMessage("user", "build a page")).toEqual({
      role: "user",
      content: "build a page"
    })
  })

  test("restores a structured assistant turn", () => {
    const message = toChatMessage("assistant", {
      text: "working",
      reasoning: "plan",
      toolCalls: [
        {
          id: "call_1",
          name: "write_file",
          arguments: { path: "src/App.tsx" },
          providerData: { signature: "abc" }
        }
      ]
    })

    expect(message).toEqual({
      role: "assistant",
      content: {
        text: "working",
        reasoning: "plan",
        toolCalls: [
          {
            id: "call_1",
            name: "write_file",
            arguments: { path: "src/App.tsx" },
            providerData: { signature: "abc" }
          }
        ]
      }
    })
  })

  test("restores tool results", () => {
    expect(
      toChatMessage("tool", [
        { id: "call_1", content: "wrote src/App.tsx", ok: true },
        { id: "call_2", content: "file not found", ok: false }
      ])
    ).toEqual({
      role: "tool",
      content: [
        { id: "call_1", content: "wrote src/App.tsx", ok: true },
        { id: "call_2", content: "file not found", ok: false }
      ]
    })
  })

  test("rejects unknown roles and malformed content", () => {
    expect(() => toChatMessage("robot", "hi")).toThrow(TranscriptError)
    expect(() => toChatMessage("user", 42)).toThrow("valid text")
    expect(() => toChatMessage("assistant", { text: "missing fields" })).toThrow(
      "valid assistant"
    )
    expect(() =>
      toChatMessage("assistant", {
        text: "x",
        reasoning: "",
        toolCalls: [{ id: "1", name: "read_file", arguments: [] }]
      })
    ).toThrow("valid tool call")
    expect(() => toChatMessage("tool", [{ id: "1", content: "x" }])).toThrow(
      "valid tool"
    )
  })
})
