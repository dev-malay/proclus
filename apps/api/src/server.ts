import { Elysia } from "elysia";

const PORT = 4000;

export const app = new Elysia()
  .get("/health", () => ({ status: "ok" }))
  .listen(PORT);

console.log(`api server -> http://localhost:${PORT}`);
