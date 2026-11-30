import { Elysia } from "elysia";
import { cors } from "@elysiajs/cors";
import { auth, githubEnabled, WEB_ORIGIN } from "./auth";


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
  .listen(PORT);
  

console.log(`api server -> http://localhost:${PORT}`);
