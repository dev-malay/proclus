import type { SnapshotRecord } from "./manager";

// public history shape
export type SnapshotSummary = {
  id: string;
  buildId: string | null;
  label: string;
  fileCount: number;
  sizeBytes: number;
  createdAt: Date;
  restoredAt: Date | null;
};

export function snapshotSummary(row: SnapshotRecord): SnapshotSummary {
  return {
    id: row.id,
    buildId: row.buildId,
    label: row.label,
    fileCount: row.fileCount,
    sizeBytes: row.sizeBytes,
    createdAt: row.createdAt,
    restoredAt: row.restoredAt
  };
}

export function snapshotSummaries(rows: SnapshotRecord[]): SnapshotSummary[] {
  return rows.map(snapshotSummary);
}
