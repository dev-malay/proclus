import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { db } from "@repo/db";

function envUrl(name: string): string | undefined {
  const value = process.env[name]?.trim();
  return value ? value : undefined;
}

const renderUrl = envUrl("RENDER_EXTERNAL_URL");

export const WEB_ORIGIN =
  envUrl("WEB_ORIGIN") ?? renderUrl ?? "http://localhost:5173";

const authBaseURL = envUrl("BETTER_AUTH_URL") ?? renderUrl;
const githubClientId = envUrl("GITHUB_CLIENT_ID");
const githubClientSecret = envUrl("GITHUB_CLIENT_SECRET");

// GitHub sign-in is on only when its OAuth app is configured, so local dev without credentials still boots.
const github =
  githubClientId && githubClientSecret
    ? { clientId: githubClientId, clientSecret: githubClientSecret }
    : null;

export const githubEnabled = github !== null;

export const auth = betterAuth({
  ...(authBaseURL ? { baseURL: authBaseURL } : {}),
  database: drizzleAdapter(db, { provider: "pg" }),
  emailAndPassword: { enabled: true },
  socialProviders: github ? { github } : {},
  trustedOrigins: [WEB_ORIGIN]
});
