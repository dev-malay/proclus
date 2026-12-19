import { createAuthClient } from "better-auth/react";

// Same origin in production; local dev points at the local API.
const baseURL =
  import.meta.env.VITE_API_URL ??
  (import.meta.env.DEV ? "http://localhost:4000" : "");

export const authClient = createAuthClient({ baseURL });
