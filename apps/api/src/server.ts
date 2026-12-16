import { Elysia, t } from "elysia";
import { cors } from "@elysiajs/cors";
import { and, desc, eq } from "drizzle-orm";
import { agentBuild, db, project } from "@repo/db";
import { auth, githubEnabled, WEB_ORIGIN } from "./auth";
import { AgentBusyError } from "./agent/agent";
import { startTrackedBuild } from "./agent/buildRunner";
import {
  closeLive,
  createEventQueue,
  finishLive,
  getLive,
  publish,
  startLive,
  subscribe,
  unsubscribe,
  type StreamEvent
} from "./agent/liveSessions";
import { sseResponse } from "./agent/sse";
import { postgresTranscripts } from "./agent/transcript";
import { workspaces } from "./agent/workspace";
import { previews } from "./preview/preview";
import { getSession } from "./session";
import { snapshotSummaries, snapshotSummary } from "./snapshots/history";
import { snapshotManager } from "./snapshots/manager";
import { SnapshotNotFoundError, snapshotRestore } from "./snapshots/restore";


const PORT = 4000;
const HEARTBEAT_MS = 8_000;

export const app = new Elysia()
  // credentials +explicit origin so the browser sends/accepts auth cookies corss
  .use(cors({ origin: WEB_ORIGIN, credentials: true }))
  // Better Auth routes (sign-up/in/out, session) mount at /api/auth/*
  .mount(auth.handler)
  // What the signin screen needs to know before anyone is signed in
  .get("/config", () => ({
    github: githubEnabled
  }))
  .get("/health", () => ({ status: "ok" }))
  // List the signed-in user's projects, newest first.
  .get("/projects", async ({ request, set }) => {
    const session = await getSession(request.headers);

    if (!session) {
      set.status = 401;
      return { error: "unauthorized" };
    }

    return db
      .select({
        id: project.id,
        name: project.name,
        createdAt: project.createdAt,
        updatedAt: project.updatedAt
      })
      .from(project)
      .where(eq(project.userId, session.user.id))
      .orderBy(desc(project.createdAt));
  })
  // Create a project for the signed-in user.
  .post(
    "/projects",
    async ({ request, body, set }) => {
      const session = await getSession(request.headers);

      if (!session) {
        set.status = 401;
        return { error: "unauthorized" };
      }

      const [row] = await db
        .insert(project)
        .values({ userId: session.user.id, name: body.name.trim() })
        .returning({
          id: project.id,
          name: project.name,
          createdAt: project.createdAt,
          updatedAt: project.updatedAt
        });

      if (!row) {
        set.status = 500;
        return { error: "project_not_created" };
      }

      // Scaffold the local workspace now so a project is ready before the
      // builder opens. A failure removes the row instead of leaving a project
      // that can never run.
      try {
        await workspaces.ensure(row.id);
      } catch (error) {
        await db.delete(project).where(eq(project.id, row.id));
        console.error("workspace creation failed", error);
        set.status = 500;
        return { error: "workspace_failed" };
      }

      set.status = 201;
      return row;
    },
    {
      body: t.Object({
        name: t.String({ minLength: 1, maxLength: 100, pattern: "\\S" })
      })
    }
  )
  // Start a build for one project. The response comes back as soon as the
  // build row exists; progress arrives on the project event stream.
  .post(
    "/projects/:id/builds",
    async ({ params, request, body, set }) => {
      const session = await getSession(request.headers);

      if (!session) {
        set.status = 401;
        return { error: "unauthorized" };
      }

      if (!(await ownsProject(session.user.id, params.id))) {
        set.status = 404;
        return { error: "project_not_found" };
      }

      let live: ReturnType<typeof startLive>;

      try {
        live = startLive(params.id);
      } catch (error) {
        if (error instanceof AgentBusyError) {
          set.status = 409;
          return { error: "build_in_progress" };
        }

        console.error("build channel failed", error);
        set.status = 500;
        return { error: "build_failed" };
      }

      try {
        const started = await startTrackedBuild(params.id, body.prompt.trim(), {
          onEvent: (event) => publish(live, event)
        });
        live.buildId = started.buildId;

        void started.completion.then(
          () => finishLive(live, "done"),
          (error) => {
            publish(live, {
              type: "build_failed",
              message: safeMessage(error)
            });
            finishLive(live, "error");
          }
        );

        set.status = 202;
        return { buildId: started.buildId, status: "running" };
      } catch (error) {
        closeLive(live);

        if (error instanceof AgentBusyError) {
          set.status = 409;
          return { error: "build_in_progress" };
        }

        console.error("build start failed", error);
        set.status = 500;
        return { error: "build_failed" };
      }
    },
    {
      body: t.Object({
        prompt: t.String({ minLength: 1, maxLength: 100_000, pattern: "\\S" })
      })
    }
  )
  // SSE feed for the project's active build. Saved history is loaded from
  // /messages; `after` (or Last-Event-ID) resumes from the in-memory buffer.
  .get("/projects/:id/events", async ({ params, request, set }) => {
    const session = await getSession(request.headers);

    if (!session) {
      set.status = 401;
      return { error: "unauthorized" };
    }

    if (!(await ownsProject(session.user.id, params.id))) {
      set.status = 404;
      return { error: "project_not_found" };
    }

    const live = getLive(params.id);

    // A project with no running or recently finished build has nothing to send.
    if (!live) return new Response(null, { status: 204 });

    const queue = createEventQueue<StreamEvent>();
    const subscriber = {
      push: (event: StreamEvent) => queue.push(event),
      end: () => queue.finish()
    };
    const { attached, replay } = subscribe(live, subscriber, readAfter(request));

    queue.push(attached);
    for (const event of replay) queue.push(event);
    if (live.status !== "running") queue.finish();

    const heartbeat = setInterval(
      () => queue.push({ type: "ping" }),
      HEARTBEAT_MS
    );

    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      clearInterval(heartbeat);
      unsubscribe(live, subscriber);
    };

    return sseResponse(queue, request.signal, cleanup);
  })
  // Saved chat for the builder. The live stream only carries the current run.
  .get("/projects/:id/messages", async ({ params, request, set }) => {
    const session = await getSession(request.headers);

    if (!session) {
      set.status = 401;
      return { error: "unauthorized" };
    }

    if (!(await ownsProject(session.user.id, params.id))) {
      set.status = 404;
      return { error: "project_not_found" };
    }

    try {
      return await postgresTranscripts.loadHistory(params.id);
    } catch (error) {
      console.error("message load failed", error);
      set.status = 500;
      return { error: "messages_failed" };
    }
  })
  
  // Recent builds with token usage, oldest first so the chat can match them.
  .get("/projects/:id/builds", async ({ params, request, set }) => {
    const session = await getSession(request.headers);

    if (!session) {
      set.status = 401;
      return { error: "unauthorized" };
    }

    if (!(await ownsProject(session.user.id, params.id))) {
      set.status = 404;
      return { error: "project_not_found" };
    }

    try {
      const rows = await db
        .select({
          id: agentBuild.id,
          prompt: agentBuild.prompt,
          status: agentBuild.status,
          finishReason: agentBuild.finishReason,
          error: agentBuild.error,
          promptTokens: agentBuild.promptTokens,
          completionTokens: agentBuild.completionTokens,
          createdAt: agentBuild.createdAt
        })
        .from(agentBuild)
        .where(eq(agentBuild.projectId, params.id))
        .orderBy(desc(agentBuild.createdAt))
        .limit(50);

      return rows.reverse();
    } catch (error) {
      console.error("build usage load failed", error);
      set.status = 500;
      return { error: "builds_failed" };
    }
  })
  // snapshot history, newest first
  .get("/projects/:id/snapshots", async ({ params, request, set }) => {
    const session = await getSession(request.headers);

    if (!session) {
      set.status = 401;
      return { error: "unauthorized" };
    }

    if (!(await ownsProject(session.user.id, params.id))) {
      set.status = 404;
      return { error: "project_not_found" };
    }

    try {
      return snapshotSummaries(await snapshotManager.list(params.id));
    } catch (error) {
      console.error("snapshot history failed", error);
      set.status = 500;
      return { error: "snapshots_failed" };
    }
  })
  // restore a snapshot and keep the current files in a safety snapshot
  .post(
    "/projects/:id/snapshots/:snapshotId/restore",
    async ({ params, request, set }) => {
      const session = await getSession(request.headers);

      if (!session) {
        set.status = 401;
        return { error: "unauthorized" };
      }

      if (!(await ownsProject(session.user.id, params.id))) {
        set.status = 404;
        return { error: "project_not_found" };
      }

      try {
        const result = await snapshotRestore.restore(
          params.id,
          params.snapshotId
        );

        return {
          snapshot: snapshotSummary(result.snapshot),
          safetySnapshot: snapshotSummary(result.safetySnapshot)
        };
      } catch (error) {
        if (error instanceof SnapshotNotFoundError) {
          set.status = 404;
          return { error: "snapshot_not_found" };
        }

        console.error("snapshot restore failed", error);
        set.status = 500;
        return { error: "restore_failed" };
      }
    }
  )
  // Start the project's local dev server, or return the one already running.
  .post("/projects/:id/preview", async ({ params, request, set }) => {
    const session = await getSession(request.headers);

    if (!session) {
      set.status = 401;
      return { error: "unauthorized" };
    }

    if (!(await ownsProject(session.user.id, params.id))) {
      set.status = 404;
      return { error: "project_not_found" };
    }

    try {
      return await previews.start(params.id);
    } catch (error) {
      console.error("preview start failed", error);
      set.status = 500;
      return {
        error: "preview_failed",
        message: "The preview could not start. Try again."
      };
    }
  })
  .listen(PORT);
  

console.log(`api server -> http://localhost:${PORT}`);

async function ownsProject(userId: string, projectId: string): Promise<boolean> {
  const [row] = await db
    .select({ id: project.id })
    .from(project)
    .where(and(eq(project.id, projectId), eq(project.userId, userId)))
    .limit(1);

  return Boolean(row);
}

function readAfter(request: Request): number | undefined {
  const url = new URL(request.url);
  const raw =
    url.searchParams.get("after") ?? request.headers.get("last-event-id");

  if (!raw) return undefined;

  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : undefined;
}

function safeMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.slice(0, 500);
}
