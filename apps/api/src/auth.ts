import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { db } from "@repo/db";

export const WEB_ORIGIN = process.env.WEB_ORIGIN ?? "http://localhost:5173";

// GitHub sign-in is on only when its OAuth app is configured, so local dev without credentials still boots.
const github =
  process.env.GITHUB_CLIENT_ID && process.env.GITHUB_CLIENT_SECRET
    ? { clientId: process.env.GITHUB_CLIENT_ID, clientSecret: process.env.GITHUB_CLIENT_SECRET }: null;

export const githubEnabled = github !== null;


export const auth = betterAuth({
  database: drizzleAdapter(db, { provider: "pg" }),
  emailAndPassword: { enabled: true },
  socialProviders: github ? { github } : {},
  trustedOrigins: [WEB_ORIGIN],
});
