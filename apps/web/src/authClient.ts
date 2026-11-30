import { createAuthClient } from "better-auth/react";

// Points at the API server; the client sends/stores the session cookie cors
export const authClient = createAuthClient({
  baseURL: import.meta.env.VITE_API_URL ?? "http://localhost:4000",
});
