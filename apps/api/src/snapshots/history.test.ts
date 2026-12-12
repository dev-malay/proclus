import { describe, expect, test } from "bun:test";
import { snapshotSummaries, snapshotSummary } from "./history";
import type { SnapshotRecord } from "./manager";

const createdAt = new Date("2026-01-01T00:00:00.000Z");
const restoredAt = new Date("2026-01-02T00:00:00.000Z");

const first: SnapshotRecord = {
  id: "snapshot-1",
  projectId: "project-1",
  buildId: "build-1",
  label: "first",
  fileCount: 3,
  sizeBytes: 120,
  manifestHash: "a".repeat(64),
  createdAt,
  restoredAt: null
};

const second: SnapshotRecord = {
  ...first,
  id: "snapshot-2",
  buildId: null,
  label: "second",
  restoredAt
};

describe("snapshotSummaries", () => {
  test("returns public history fields in order", () => {
    const rows = snapshotSummaries([second, first]);

    expect(rows).toEqual([
      {
        id: "snapshot-2",
        buildId: null,
        label: "second",
        fileCount: 3,
        sizeBytes: 120,
        createdAt,
        restoredAt
      },
      {
        id: "snapshot-1",
        buildId: "build-1",
        label: "first",
        fileCount: 3,
        sizeBytes: 120,
        createdAt,
        restoredAt: null
      }
    ]);
  });

  test("leaves internal fields out of the response", () => {
    const [row] = snapshotSummaries([first]);

    expect(row).not.toHaveProperty("projectId");
    expect(row).not.toHaveProperty("manifestHash");
  });
});

describe("snapshotSummary", () => {
  test("maps one snapshot to the public fields", () => {
    expect(snapshotSummary(first)).toEqual({
      id: "snapshot-1",
      buildId: "build-1",
      label: "first",
      fileCount: 3,
      sizeBytes: 120,
      createdAt,
      restoredAt: null
    });
  });
});
