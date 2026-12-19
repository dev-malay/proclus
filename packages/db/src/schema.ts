import { relations } from "drizzle-orm";
import { bigserial, boolean, index, integer, jsonb, pgTable, primaryKey, text, timestamp } from "drizzle-orm/pg-core";

// Better auth managed tables.  drizzle adapter reads these at runtime

export const user = pgTable("user", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  email: text("email").notNull().unique(),
  emailVerified: boolean("email_verified").default(false).notNull(),
  image: text("image"),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .defaultNow()
    .$onUpdate(() => new Date())
    .notNull(),
});

export const session = pgTable(
  "session",
  {
    id: text("id").primaryKey(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    token: text("token").notNull().unique(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .$onUpdate(() => new Date())
      .notNull(),
    ipAddress: text("ip_address"),
    userAgent: text("user_agent"),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
  },
  (table) => [index("session_userId_idx").on(table.userId)],
);

export const account = pgTable(
  "account",
  {
    id: text("id").primaryKey(),
    accountId: text("account_id").notNull(),
    providerId: text("provider_id").notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    accessToken: text("access_token"),
    refreshToken: text("refresh_token"),
    idToken: text("id_token"),
    accessTokenExpiresAt: timestamp("access_token_expires_at", { withTimezone: true }),
    refreshTokenExpiresAt: timestamp("refresh_token_expires_at", { withTimezone: true }),
    scope: text("scope"),
    password: text("password"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .$onUpdate(() => new Date())
      .notNull()
  },
  (table) => [index("account_userId_idx").on(table.userId)],
);

export const verification = pgTable(
  "verification",
  {
    id: text("id").primaryKey(),
    identifier: text("identifier").notNull(),
    value: text("value").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull()
  },
  (table) => [index("verification_identifier_idx").on(table.identifier)],
);


// The structured project summary saved after a successful build. The agent
// reads it instead of replaying every stored message.
export type ProjectSummaryData = {
  description: string;
  features: string[];
  issues: string[];
  files: string[];
};

export const project = pgTable("project", {
  id: text("id").primaryKey().$defaultFn(() => crypto.randomUUID()),
  userId: text("user_id").notNull().references(() => user.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  summary: jsonb("summary").$type<ProjectSummaryData>(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
});

// One row per build request. The transcript hangs off this, so a failed or
// stopped run still keeps everything the model actually saw and wrote.
export const agentBuild = pgTable(
  "agent_build",
  {
    id: text("id").primaryKey().$defaultFn(() => crypto.randomUUID()),
    projectId: text("project_id")
      .notNull()
      .references(() => project.id, { onDelete: "cascade" }),
    prompt: text("prompt").notNull(),
    status: text("status").notNull().default("running"),
    finishReason: text("finish_reason"),
    error: text("error"),
    promptTokens: integer("prompt_tokens").notNull().default(0),
    completionTokens: integer("completion_tokens").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull()
  },
  (table) => [index("agent_build_project_id_idx").on(table.projectId)]
);

// The role sits in its own column so history can be filtered later without
// opening the JSON. Content keeps the exact provider shape for replay.
export const agentMessage = pgTable(
  "agent_message",
  {
    id: text("id").primaryKey().$defaultFn(() => crypto.randomUUID()),
    seq: bigserial("seq", { mode: "number" }).notNull(),
    buildId: text("build_id")
      .notNull()
      .references(() => agentBuild.id, { onDelete: "cascade" }),
    projectId: text("project_id")
      .notNull()
      .references(() => project.id, { onDelete: "cascade" }),
    role: text("role").notNull(),
    content: jsonb("content").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull()
  },
  (table) => [
    index("agent_message_project_seq_idx").on(table.projectId, table.seq),
    index("agent_message_build_id_idx").on(table.buildId)
  ]
);

// frozen copy of a project's workspace
// files under SNAPSHOTS_DIR; history stats on the row
export const projectSnapshot = pgTable(
  "project_snapshot",
  {
    id: text("id").primaryKey().$defaultFn(() => crypto.randomUUID()),
    projectId: text("project_id")
      .notNull()
      .references(() => project.id, { onDelete: "cascade" }),
    buildId: text("build_id").references(() => agentBuild.id, {
      onDelete: "set null"
    }),
    label: text("label").notNull(),
    fileCount: integer("file_count").notNull(),
    sizeBytes: integer("size_bytes").notNull(),
    manifestHash: text("manifest_hash").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    restoredAt: timestamp("restored_at", { withTimezone: true })
  },
  (table) => [
    index("project_snapshot_project_created_idx").on(table.projectId, table.createdAt),
    index("project_snapshot_build_id_idx").on(table.buildId)
  ]
);

// Snapshot files stored in Postgres so ephemeral deployments keep history.
export const projectSnapshotFile = pgTable(
  "project_snapshot_file",
  {
    snapshotId: text("snapshot_id").notNull(),
    projectId: text("project_id")
      .notNull()
      .references(() => project.id, { onDelete: "cascade" }),
    path: text("path").notNull(),
    size: integer("size").notNull(),
    sha256: text("sha256").notNull(),
    content: text("content").notNull()
  },
  (table) => [
    primaryKey({ columns: [table.snapshotId, table.path] }),
    index("project_snapshot_file_project_snapshot_idx").on(
      table.projectId,
      table.snapshotId
    )
  ]
);

export const userRelations = relations(user, ({ many }) => ({
  sessions: many(session),
  accounts: many(account),
  projects: many(project),
}));

export const sessionRelations = relations(session, ({ one }) => ({
  user: one(user, {
    fields: [session.userId],
    references: [user.id]
  })
}));

export const accountRelations = relations(account, ({ one }) => ({
  user: one(user, {
    fields: [account.userId],
    references: [user.id]}),
}));


export const projectRelations = relations(project, ({ one, many }) => ({
  user: one(user, {
    fields: [project.userId],
    references: [user.id]
  }),
  builds: many(agentBuild),
  snapshots: many(projectSnapshot)
}));

export const agentBuildRelations = relations(agentBuild, ({ one, many }) => ({
  project: one(project, {
    fields: [agentBuild.projectId],
    references: [project.id]
  }),
  messages: many(agentMessage),
  snapshots: many(projectSnapshot)
}));

export const projectSnapshotRelations = relations(projectSnapshot, ({ one }) => ({
  project: one(project, {
    fields: [projectSnapshot.projectId],
    references: [project.id]
  }),
  build: one(agentBuild, {
    fields: [projectSnapshot.buildId],
    references: [agentBuild.id]
  })
}));

export const agentMessageRelations = relations(agentMessage, ({ one }) => ({
  build: one(agentBuild, {
    fields: [agentMessage.buildId],
    references: [agentBuild.id]
  }),
  project: one(project, {
    fields: [agentMessage.projectId],
    references: [project.id]
  })
}));








