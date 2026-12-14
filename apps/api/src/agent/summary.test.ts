import { describe, expect, test } from "bun:test"
import { mergeSummaries, parseProjectSummary } from "./summary"

describe("parseProjectSummary", () => {
  test("reads the fixed summary layout", () => {
    const summary = parseProjectSummary(
      [
        "App: A calm todo app with projects and filters.",
        "",
        "Completed:",
        "- Added task editing",
        "- Added localStorage persistence",
        "",
        "Issues:",
        "- None"
      ].join("\n")
    )

    expect(summary).toEqual({
      description: "A calm todo app with projects and filters.",
      features: ["Added task editing", "Added localStorage persistence"],
      issues: [],
      files: []
    })
  })

  test("accepts markdown headings and numbered items", () => {
    const summary = parseProjectSummary(
      [
        "### App",
        "**A timer app**",
        "### Completed",
        "1. Added start and stop",
        "### Known issues",
        "- Timer drifts after sleep"
      ].join("\n")
    )

    expect(summary.description).toBe("A timer app")
    expect(summary.features).toEqual(["Added start and stop"])
    expect(summary.issues).toEqual(["Timer drifts after sleep"])
  })

  test("falls back to the first line and bullet list", () => {
    const summary = parseProjectSummary(
      "Built a small notes app.\n- Add notes\n- Delete notes"
    )

    expect(summary.description).toBe("Built a small notes app.")
    expect(summary.features).toEqual(["Add notes", "Delete notes"])
    expect(summary.issues).toEqual([])
  })
})

describe("mergeSummaries", () => {
  const previous = {
    description: "A todo app with projects",
    features: ["Create tasks", "Filter by project"],
    issues: ["Sidebar overflows on small screens"],
    files: ["src/App.tsx"]
  }

  test("keeps earlier features and applies the new state", () => {
    const merged = mergeSummaries(previous, {
      description: "A todo app with projects and due dates",
      features: ["Create tasks", "Add due dates"],
      issues: [],
      files: ["src/App.tsx", "src/components/TaskModal.tsx"]
    })

    expect(merged).toEqual({
      description: "A todo app with projects and due dates",
      features: ["Create tasks", "Filter by project", "Add due dates"],
      issues: [],
      files: ["src/App.tsx", "src/components/TaskModal.tsx"]
    })
  })

  test("keeps the earlier description when the reply has none", () => {
    const merged = mergeSummaries(previous, {
      description: "Generated app",
      features: [],
      issues: [],
      files: []
    })

    expect(merged.description).toBe("A todo app with projects")
    expect(merged.features).toEqual(previous.features)
  })

  test("returns the first summary when none exists yet", () => {
    const next = {
      description: "A timer app",
      features: ["Start the timer"],
      issues: [],
      files: ["src/App.tsx"]
    }

    expect(mergeSummaries(null, next)).toBe(next)
  })
})
