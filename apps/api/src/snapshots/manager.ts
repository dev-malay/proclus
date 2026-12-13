import { and, desc, eq } from "drizzle-orm";
import { db, projectSnapshot } from "@repo/db";
import {
  type WorkspaceManager,
  workspaces as defaultWorkspaces
} from "../agent/workspace";
import {
  SnapshotError,
  snapshotStorage as defaultStorage,
  type SnapshotStorage
} from "./storage";

// snapshot creation and history queries
// sql stays behind the store interface so callers stay testable

export type SnapshotRecord = {
  id: string;
  projectId: string;
  buildId: string | null;
  label: string;
  fileCount: number;
  sizeBytes: number;
  manifestHash: string;
  createdAt: Date;
  restoredAt: Date | null;
};

export type NewSnapshot = Omit<SnapshotRecord, "restoredAt">;

export type CreateSnapshotInput = {
  label: string;
  buildId?: string | null;
  // snapshot ids kept when retention runs
  keep?: string[];
};

export type SnapshotStore = {
  insert(input: NewSnapshot): Promise<SnapshotRecord>;
  list(projectId: string): Promise<SnapshotRecord[]>;
  find(projectId: string, snapshotId: string): Promise<SnapshotRecord | null>;
  remove(projectId: string, snapshotId: string): Promise<boolean>;
  markRestored(
    projectId: string,
    snapshotId: string,
    restoredAt: Date
  ): Promise<SnapshotRecord>;
};

export type SnapshotManagerOptions = {
  store?: SnapshotStore;
  storage?: SnapshotStorage;
  workspaces?: WorkspaceManager;
  now?: () => Date;
  newId?: () => string;
  retentionLimit?: number;
};

const DEFAULT_RETENTION_LIMIT = 20;

const snapshotColumns = {
  id: projectSnapshot.id,
  projectId: projectSnapshot.projectId,
  buildId: projectSnapshot.buildId,
  label: projectSnapshot.label,
  fileCount: projectSnapshot.fileCount,
  sizeBytes: projectSnapshot.sizeBytes,
  manifestHash: projectSnapshot.manifestHash,
  createdAt: projectSnapshot.createdAt,
  restoredAt: projectSnapshot.restoredAt
};

export const postgresSnapshots: SnapshotStore = {
  async insert(input) {
    const [row] = await db
      .insert(projectSnapshot)
      .values(input)
      .returning(snapshotColumns);

    if (!row) throw new SnapshotError("could not create snapshot row");

    return row;
  },

  async list(projectId) {
    return db
      .select(snapshotColumns)
      .from(projectSnapshot)
      .where(eq(projectSnapshot.projectId, projectId))
      .orderBy(
        desc(projectSnapshot.createdAt),
        desc(projectSnapshot.id)
      );
  },

  async find(projectId, snapshotId) {
    const [row] = await db
      .select(snapshotColumns)
      .from(projectSnapshot)
      .where(
        and(
          eq(projectSnapshot.projectId, projectId),
          eq(projectSnapshot.id, snapshotId)
        )
      )
      .limit(1);

    return row ?? null;
  },

  async remove(projectId, snapshotId) {
    const rows = await db
      .delete(projectSnapshot)
      .where(
        and(
          eq(projectSnapshot.projectId, projectId),
          eq(projectSnapshot.id, snapshotId)
        )
      )
      .returning({ id: projectSnapshot.id });

    return rows.length > 0;
  },

  async markRestored(projectId, snapshotId, restoredAt) {
    const [row] = await db
      .update(projectSnapshot)
      .set({ restoredAt })
      .where(
        and(
          eq(projectSnapshot.projectId, projectId),
          eq(projectSnapshot.id, snapshotId)
        )
      )
      .returning(snapshotColumns);

    if (!row) throw new SnapshotError("could not mark snapshot restored");

    return row;
  }
};

export class SnapshotManager {
  private readonly store: SnapshotStore;
  private readonly storage: SnapshotStorage;
  private readonly workspaces: WorkspaceManager;
  private readonly now: () => Date;
  private readonly newId: () => string;
  private readonly retentionLimit: number;

  constructor(options: SnapshotManagerOptions = {}) {
    this.store = options.store ?? postgresSnapshots;
    this.storage = options.storage ?? defaultStorage;
    this.workspaces = options.workspaces ?? defaultWorkspaces;
    this.now = options.now ?? (() => new Date());
    this.newId = options.newId ?? (() => crypto.randomUUID());
    this.retentionLimit = normalizeRetentionLimit(
      options.retentionLimit ?? envRetentionLimit()
    );
  }

  // capture first; remove the folder if the row fails
  async create(
    projectId: string,
    input: CreateSnapshotInput
  ): Promise<SnapshotRecord> {
    const label = input.label.trim();

    if (!label) throw new SnapshotError("snapshot label is required");

    if (!(await this.workspaces.exists(projectId))) {
      throw new SnapshotError(`workspace is missing for project "${projectId}"`);
    }

    const id = this.newId();
    const createdAt = this.now();
    const capture = await this.storage.capture({
      projectId,
      snapshotId: id,
      sourceDir: this.workspaces.dirFor(projectId),
      createdAt
    });

    try {
      const row = await this.store.insert({
        id,
        projectId,
        buildId: input.buildId ?? null,
        label,
        fileCount: capture.fileCount,
        sizeBytes: capture.sizeBytes,
        manifestHash: capture.manifestHash,
        createdAt
      });

      try {
        await this.prune(
          projectId,
          new Set([...(input.keep ?? []), row.id])
        );
      } catch (error) {
        // retention never fails  new snapshot
        console.error("snapshot retention failed", error);
      }

      return row;
    } catch (error) {
      await this.storage.remove(projectId, id).catch(() => {});
      throw error;
    }
  }

  list(projectId: string): Promise<SnapshotRecord[]> {
    return this.store.list(projectId);
  }

  get(projectId: string, snapshotId: string): Promise<SnapshotRecord | null> {
    return this.store.find(projectId, snapshotId);
  }

  markRestored(
    projectId: string,
    snapshotId: string,
    restoredAt: Date = this.now()
  ): Promise<SnapshotRecord> {
    return this.store.markRestored(projectId, snapshotId, restoredAt);
  }

  // remove rows and folders beyond the retention limit
  private async prune(projectId: string, keep: Set<string>): Promise<void> {
    const rows = await this.store.list(projectId);
    const stale = rows.filter(
      (row, index) => index >= this.retentionLimit && !keep.has(row.id)
    );

    for (const row of stale) {
      await this.store.remove(projectId, row.id);
      await this.storage.remove(projectId, row.id).catch((error) => {
        console.error(
          `snapshot folder cleanup failed for "${row.id}"`,
          error
        );
      });
    }
  }
}

function envRetentionLimit(): number {
  const raw = process.env["SNAPSHOT_RETENTION_LIMIT"]?.trim();
  return raw ? Number(raw) : DEFAULT_RETENTION_LIMIT;
}

function normalizeRetentionLimit(value: number): number {
  return Number.isSafeInteger(value) && value > 0
    ? value
    : DEFAULT_RETENTION_LIMIT;
}

// shared instance
export const snapshotManager = new SnapshotManager();




