import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { db } from "@repo/db";

export const WEB_ORIGIN = process.env["WEB_ORIGIN"] ?? "http://localhost:5173";

const githubClientId = process.env["GITHUB_CLIENT_ID"];
const githubClientSecret = process.env["GITHUB_CLIENT_SECRET"];

// GitHub sign-in is on only when its OAuth app is configured, so local dev without credentials still boots.
const github =
  githubClientId && githubClientSecret
    ? { clientId: githubClientId, clientSecret: githubClientSecret }
    : null;

export const githubEnabled = github !== null;


export const auth = betterAuth({
  database: drizzleAdapter(db, { provider: "pg" }),
  emailAndPassword: { enabled: true },
  socialProviders: github ? { github } : {},
  trustedOrigins: [WEB_ORIGIN],
});
