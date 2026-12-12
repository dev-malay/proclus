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
};

export type SnapshotStore = {
  insert(input: NewSnapshot): Promise<SnapshotRecord>;
  list(projectId: string): Promise<SnapshotRecord[]>;
  find(projectId: string, snapshotId: string): Promise<SnapshotRecord | null>;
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
};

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

  constructor(options: SnapshotManagerOptions = {}) {
    this.store = options.store ?? postgresSnapshots;
    this.storage = options.storage ?? defaultStorage;
    this.workspaces = options.workspaces ?? defaultWorkspaces;
    this.now = options.now ?? (() => new Date());
    this.newId = options.newId ?? (() => crypto.randomUUID());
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
      return await this.store.insert({
        id,
        projectId,
        buildId: input.buildId ?? null,
        label,
        fileCount: capture.fileCount,
        sizeBytes: capture.sizeBytes,
        manifestHash: capture.manifestHash,
        createdAt
      });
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
}

// shared instance
export const snapshotManager = new SnapshotManager();




