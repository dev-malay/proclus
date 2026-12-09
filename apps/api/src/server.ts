import { Elysia, t } from "elysia";
import { cors } from "@elysiajs/cors";
import { desc, eq } from "drizzle-orm";
import { db, project } from "@repo/db";
import { auth, githubEnabled, WEB_ORIGIN } from "./auth";
import { workspaces } from "./agent/workspace";
import { getSession } from "./session";


const PORT = 4000;

export const app = new Elysia()
  // credentials +explicit origin so the browser sends/accepts auth cookies corss
  .use(cors({ origin: WEB_ORIGIN, credentials: true }))
  // Better Auth routes (sign-up/in/out, session) mount at /api/auth/*
  .mount(auth.handler)
  // What the signin screen needs to know before anyone is signed in
  .get("/config", () => ({
    github: githubEnabled,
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
        updatedAt: project.updatedAt,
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
          updatedAt: project.updatedAt,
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
        name: t.String({ minLength: 1, maxLength: 100, pattern: "\\S" })})
    }
  )
  .listen(PORT);
  

console.log(`api server -> http://localhost:${PORT}`);
