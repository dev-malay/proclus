```
██████╗ ██████╗  ██████╗  ██████╗██╗     ██╗   ██╗███████╗
██╔══██╗██╔══██╗██╔═══██╗██╔════╝██║     ██║   ██║██╔════╝
██████╔╝██████╔╝██║   ██║██║     ██║     ██║   ██║███████╗
██╔═══╝ ██╔══██╗██║   ██║██║     ██║     ██║   ██║╚════██║
██║     ██║  ██║╚██████╔╝╚██████╗███████╗╚██████╔╝███████║
╚═╝     ╚═╝  ╚═╝ ╚═════╝  ╚═════╝╚══════╝ ╚═════╝ ╚══════╝
```

A prompt-to-app builder built with Bun, TypeScript, and Turborepo. Generates React apps in local workspaces with compact project context instead of transcript replay, batched file tools, provider retries with fallback, TypeScript validation that gates every build before it is marked done, a code viewer with source downloads, and snapshots for successful and partial edits.

**Run:** API (`:4000`) · Web (`:5173`) · Preview proxy (`/projects/:id/preview/`) · Deploy: Render single Docker service

---

## Architecture

```mermaid
flowchart LR
    subgraph Client
        WEB["Web App<br/>Vite + React<br/>:5173 dev<br/>same origin in prod"]
    end

    subgraph API
        HTTP["Elysia HTTP<br/>:4000 or Render PORT<br/>API + static web"]
        AUTH["Better Auth<br/>email + GitHub"]
        LIVE["SSE Live Sessions<br/>build events"]
        PROXY["Preview Proxy<br/>/projects/:id/preview/"]
        PREVIEW["Preview Manager<br/>Vite dev server"]
    end

    subgraph Agent
        LOOP["Agent Loop<br/>steps + file tools"]
        CTX["Compact Context<br/>24k chars"]
        VALIDATE["Validation<br/>tsc + repairs"]
    end

    subgraph Providers
        GEM["Gemini<br/>primary"]
        GROQ["Groq<br/>fallback"]
        RETRY["Retry + Cooldown<br/>3 attempts"]
    end

    subgraph Storage
        PG[("Postgres<br/>projects, builds,<br/>messages, snapshots")]
        WS[("Workspaces<br/>ephemeral + hydrated")]
        SNAP[("Snapshot Files<br/>local disk or Postgres")]
    end

    WEB --> HTTP
    HTTP --> AUTH
    HTTP --> LIVE
    HTTP --> PROXY
    PROXY --> PREVIEW
    HTTP --> LOOP
    LOOP --> CTX
    LOOP --> VALIDATE
    LOOP --> RETRY
    RETRY --> GEM
    RETRY --> GROQ
    LOOP --> WS
    VALIDATE --> WS
    LOOP --> PG
    VALIDATE --> SNAP
    PREVIEW --> WS
    SNAP -. hydrate .-> WS
    LIVE --> WEB
```

---

## Features

### Agent Loop
- **One Turn, Many Files**: New builds plan and write the app in a single model turn. `write_files` takes up to 8 complete files per call, so a simple app costs 3 to 5 model calls.
- **Batched Edits**: Edit builds use `edit_files` for up to 12 ordered patches in one call. A file is read again only when it is missing from the context, an edit fails, or validation names it.
- **Step Budgets**: 8 steps for a new build, 10 for an edit, and 6 for a repair. Every step reports text, tool activity, and usage on the event stream.
- **One Build Per Project**: A second build request gets `409 build_in_progress` instead of two loops editing the same files.
- **Run Budget**: 50k input tokens and 12k output tokens per run, with 6k output tokens per step. Simple apps target 20k to 40k input and 8k to 12k output tokens.

### Compact Context
- **No Transcript Replay**: Each build starts from a 24,000 character picture: project summary, recent requests, current file tree, and the most important files. Failed builds contribute only their error.
- **File Selection**: Key files such as `src/App.tsx` and `src/index.css` come first, then recently edited files, capped at 3,500 characters each.
- **Project Summary**: A JSONB summary records description, features, issues, and files, so later builds know what the app does without rereading everything.
- **Repair Context**: A repair run gets only the errors, the file tree, and the failing files, never the earlier conversation.

### File Tools
- `list_files`: List project files and folders, omitting generated folders.
- `read_file`: Read a UTF-8 file with offset and limit.
- `write_file` and `write_files`: Create or overwrite one file, or up to 8 files per call.
- `edit_file` and `edit_files`: Replace exact text, with up to 12 ordered edits per call.
- `delete_file`: Remove a file.
- Every path resolves through the workspace manager, and every failure returns as a tool result the model can correct.

### Provider Fallback
- **Chain**: Gemini is the default primary on the free tier. The default fallback is Gemini then Groq, `AGENT_FALLBACKS` overrides the chain, and `none` disables it.
- **Retries**: 3 attempts per candidate with 1s and 2s backoff. `Retry-After` and Groq retry hints are respected.
- **Cooldowns**: 429 cools for 60s, 503 for 30s, auth failures for 5 minutes, and missing models for 10 minutes. Short cooldowns are waited out, up to 60s per cooldown and 90s per model call.
- **Stream Safety**: A silent provider times out after 30s and the next candidate takes over. Partial streams are never retried, so output is not duplicated.
- **Free Tier Fit**: Groq requests are capped at 8,000 tokens and receive a reduced output budget instead of being skipped.
- **Thought Signatures**: Gemini thought signatures are captured from tool-call fragments, including streams that omit the OpenAI `index` field, and replayed on later turns. When a replayed tool turn has no signature on its first call, such as mixed-provider history, the request uses Gemini's `skip_thought_signature_validator` placeholder instead of failing with a 400.

### Validation
- **Compile Gate**: The workspace is type-checked after every mutation batch and again after the run. A build is not marked done until validation passes.
- **Repairs**: A failed validation starts a repair run with two attempts maximum. The repair gets a fresh context with the errors, the file tree, and the failing files.
- **Failure Visibility**: A build that still fails is saved with its error, and the chat shows that error after a reload.
- **Provider Outage Recovery**: A build whose files validate is completed with a local recovery summary if the provider fails after a mutation. Database or local errors still fail the build.

### Code Viewer + Download
- **Current Workspace**: The Code tab lists the project's current workspace files, hydrating from the latest snapshot when the workspace is missing, and opens key files first (`src/App.tsx`, `src/index.css`, `src/main.tsx`, `index.html`).
- **Safe Reads**: `GET /projects/:id/code/file?path=...` returns UTF-8 text up to 256 KB and rejects symlinks, path traversal, ignored files, and binary or oversized content.
- **Source Download**: `GET /projects/:id/code/download` returns a zip archive of up to 1,000 source files and 10 MB, with generated and secret files omitted.

### Snapshots + Restore
- **When Snapshots Save**: A snapshot is created after a build validates, with a manifest of file paths, sizes, and SHA-256 hashes. Failed and stopped builds that changed workspace files also save a partial snapshot labeled `Incomplete build: <prompt>` or `Stopped build: <prompt>`, and a snapshot failure never hides the build error.
- **History**: `GET /projects/:id/snapshots` returns newest first, and the History tab refreshes when a build finishes or fails. Clicking an entry restores that snapshot's files.
- **Restore**: Restoring a snapshot, by clicking it in History or calling `POST /projects/:id/snapshots/:snapshotId/restore`, first saves the current files in a safety snapshot, stops the preview, and marks the restored snapshot.
- **Retention**: 20 snapshots per project by default, older snapshots are removed.
- **Persistent Storage**: `SNAPSHOT_STORAGE=postgres` keeps snapshot files in Postgres, and a missing workspace is hydrated from the latest snapshot after an ephemeral restart.

### Preview
- **Per-Project Dev Server**: Each project gets a Vite preview server on demand, with template modules linked in.
- **Same-Origin Proxy**: Preview pages and assets are served under `/projects/:id/preview/` through the API origin, so remote deployments need only one public port.
- **Remote URLs**: Preview links are built from forwarded host headers, so they work behind Render and the authenticated proxy checks project ownership.
- **Idle Shutdown**: A quiet preview stops after 10 minutes so ports do not pile up.

### Deployment
- **Single Service**: One Docker image builds the web app and serves `apps/web/dist`, the API, auth, and previews from one origin.
- **Startup Safety**: The container runs database migrations before the API starts, and stale `running` builds are marked failed on boot.
- **Free Tier Ready**: `render.yaml` targets a free Render Web Service with `/health`, `SNAPSHOT_STORAGE=postgres`, and secrets kept out of the image.

### API
| Method | Path | Description |
|---|---|---|
| `GET` | `/config` | Public flags the sign-in screen needs (GitHub enabled) |
| `GET` | `/health` | Health check, returns `{"status":"ok"}` |
| `GET` | `/projects` | List the signed-in user's projects, newest first |
| `POST` | `/projects` | Create a project and scaffold its workspace |
| `POST` | `/projects/:id/builds` | Start a build, returns `202` with `buildId` |
| `GET` | `/projects/:id/events` | SSE stream for the project's live build |
| `GET` | `/projects/:id/messages` | Stored conversation turns |
| `GET` | `/projects/:id/builds` | Recent builds with token usage and errors |
| `GET` | `/projects/:id/snapshots` | Snapshot history, newest first |
| `POST` | `/projects/:id/snapshots/:snapshotId/restore` | Restore a snapshot, keeping a safety copy |
| `GET` | `/projects/:id/code` | List the current workspace source files |
| `GET` | `/projects/:id/code/file?path=...` | Read one UTF-8 source file, 256 KB max |
| `GET` | `/projects/:id/code/download` | Download the current workspace source as a zip |
| `POST` | `/projects/:id/preview` | Start or reuse the project preview server |
| `GET` | `/projects/:id/preview` | Redirect to the project preview base path |
| `GET` | `/projects/:id/preview/*` | Authenticated proxy to the project preview server |
| `GET` | `/*` | Built web app with SPA fallback |
| `*` | `/api/auth/*` | Better Auth sign-up, sign-in, sign-out, session |

---

## Getting Started

### Prerequisites
- Bun 1.4 or newer. The Docker image uses Bun 1.4.4.
- Docker for Postgres. Redis is in the compose file but not used yet.
- A provider API key. Gemini and Groq both have free tiers.

### Setup

```bash
bun install
cp .env.example .env
docker compose up -d
bun run --cwd packages/db db:migrate
bun run dev
```

The API listens on `:4000` and the web app on `:5173`. Vite prints the web URL on startup.

### Environment

| Variable | Default | Description |
|---|---|---|
| `DATABASE_URL` | `postgres://postgres:postgres@localhost:5432/proclus` | Postgres connection string |
| `PORT` | `4000` | API HTTP port, Render injects its own value |
| `REDIS_URL` | `redis://localhost:6379` | Reserved for future coordination |
| `WEB_ORIGIN` | `RENDER_EXTERNAL_URL` or `http://localhost:5173` | Allowed browser origin for CORS and auth |
| `VITE_API_URL` | `http://localhost:4000` in dev, same origin in production | Web build-time API base URL |
| `RENDER_EXTERNAL_URL` | _(set by Render)_ | Public HTTPS origin used for auth, CORS, and preview URLs |
| `BETTER_AUTH_SECRET` | _(empty)_ | Signing secret for sessions, generated by `render.yaml` |
| `BETTER_AUTH_URL` | `RENDER_EXTERNAL_URL` when set | Better Auth base URL |
| `GITHUB_CLIENT_ID` | _(empty)_ | GitHub OAuth client id, GitHub sign-in is off when unset |
| `GITHUB_CLIENT_SECRET` | _(empty)_ | GitHub OAuth client secret |
| `AGENT_PROVIDER` | `gemini` | Primary provider: `deepseek`, `openai`, `claude`, `gemini`, `opencode`, `groq` |
| `AGENT_MODEL` | provider default | Model override for the primary provider |
| `AGENT_FALLBACKS` | `gemini, groq` | Fallback chain as `provider` or `provider:model`, `none` disables it |
| `WORKSPACES_DIR` | `.proclus/workspaces` | Generated app folders, relative paths resolve from the repo root |
| `WORKSPACE_TEMPLATE_DIR` | `apps/react-template` | Template copied into each new workspace |
| `SNAPSHOT_STORAGE` | `local` | Snapshot file storage: `local` or `postgres` |
| `SNAPSHOTS_DIR` | `.proclus/snapshots` | Local snapshot storage root, used when `SNAPSHOT_STORAGE=local` |
| `WEB_DIST_DIR` | `apps/web/dist` | Built web app directory served by the API |
| `SNAPSHOT_RETENTION_LIMIT` | `20` | Snapshots kept per project |
| `LIVE_BUILD_TTL_MS` | `60000` | How long a finished build stays on the event stream |
| `PREVIEW_IDLE_TTL_MS` | `600000` | Idle preview shutdown |
| `DEEPSEEK_API_KEY` | _(empty)_ | DeepSeek key |
| `OPENAI_API_KEY` | _(empty)_ | OpenAI key |
| `ANTHROPIC_API_KEY` | _(empty)_ | Claude key |
| `GEMINI_API_KEY` | _(empty)_ | Gemini key, extra keys use `GEMINI_API_KEY_2` or a comma list |
| `OPENCODE_API_KEY` | _(empty)_ | OpenCode gateway key |
| `GROQ_API_KEY` | _(empty)_ | Groq key |
| `ADMIN_EMAILS` | _(empty)_ | Reserved for admin access lists |

---

## Deployment

The repository deploys as one Render Web Service built from the `Dockerfile`. The service serves the built web app, API, auth, preview proxy, and preview assets from one origin, so Better Auth `SameSite=Lax` cookies work without cross-site settings.

### Render

1. Create a free Neon Postgres database and copy its connection string. Render free Postgres expires after 30 days, so Neon avoids a forced database replacement.
2. Push the repository to GitHub.
3. In Render, create a Blueprint from `render.yaml`, or create a Docker Web Service pointing at the repository.
4. Set `DATABASE_URL`, `GEMINI_API_KEY`, and `GROQ_API_KEY`. Render generates `BETTER_AUTH_SECRET`.
5. Deploy. The container runs `bun run --cwd packages/db db:migrate` before starting the API, and Render checks `/health`.

`render.yaml` configures the free plan and `SNAPSHOT_STORAGE=postgres`. Snapshot files persist in the `project_snapshot_file` table, and a missing workspace is restored from the latest snapshot on demand, including when the Code tab or a source download requests files. Builds that were running before a restart are marked failed on startup.

### Docker

```bash
docker build -t proclus .
docker run --rm -p 4000:4000 \
  -e DATABASE_URL=postgres://postgres:postgres@host.docker.internal:5432/proclus \
  -e BETTER_AUTH_SECRET=change-me \
  -e SNAPSHOT_STORAGE=postgres \
  proclus
```

The app is then at `http://localhost:4000` and `/health` returns `{"status":"ok"}`. The container applies migrations and starts the API on `PORT`.

### Free Tier Notes

- Render free services spin down after 15 minutes of inactivity and wake in about a minute.
- The free instance has 512 MB RAM and an ephemeral filesystem. Workspaces are rebuilt from Postgres snapshots when needed.
- Render free Postgres expires after 30 days, so use Neon free Postgres for `DATABASE_URL`.
- Shared Gemini and Groq keys hit free daily limits quickly. Add rate limits or per-user keys before opening a public instance.
- Previews run inside the same container and are reachable remotely at `https://<service>.onrender.com/projects/<project-id>/preview/`. Each active preview uses extra memory, so the 10-minute idle shutdown matters on the free tier.

---

## Project Structure

```
proclus/
├── apps/
│   ├── api/                        # Elysia HTTP API :4000
│   │   └── src/
│   │       ├── server.ts           # routes, auth, builds, snapshots, preview proxy
│   │       ├── code.ts             # workspace listing, safe file reads, source zip
│   │       ├── web.ts              # built web static serving and SPA fallback
│   │       ├── auth.ts             # Better Auth email/password + GitHub
│   │       ├── session.ts          # session lookup from request headers
│   │       ├── agent/
│   │       │   ├── agent.ts        # agent loop, prompts, step budgets
│   │       │   ├── buildRunner.ts  # build lifecycle, validation, snapshots
│   │       │   ├── context.ts      # compact project context
│   │       │   ├── fileTools.ts    # list, read, write, edit, delete
│   │       │   ├── validation.ts   # type check and repair context
│   │       │   ├── providerRunner.ts # retries, cooldowns, fallback
│   │       │   ├── providers.ts    # provider catalog
│   │       │   ├── openaiCompatible.ts # OpenAI-compatible adapter
│   │       │   ├── claude.ts       # Anthropic adapter
│   │       │   ├── liveSessions.ts # in-memory build event queues
│   │       │   ├── sse.ts          # SSE response helper
│   │       │   ├── summary.ts      # project summary
│   │       │   ├── transcript.ts   # build and message persistence
│   │       │   └── workspace.ts    # workspace layout, hydration, path safety
│   │       ├── preview/
│   │       │   ├── preview.ts      # preview manager with idle shutdown
│   │       │   ├── proxy.ts        # same-origin preview reverse proxy
│   │       │   └── vite.ts         # Vite server startup
│   │       └── snapshots/
│   │           ├── manager.ts      # snapshot creation and history
│   │           ├── storage.ts      # local disk and Postgres snapshot storage
│   │           ├── hydrate.ts      # latest snapshot workspace hydration
│   │           ├── restore.ts      # restore with safety snapshot
│   │           └── history.ts      # public history shape
│   ├── web/                        # Vite + React builder UI :5173
│   │   └── src/
│   │       ├── screens/            # login, signup, projects, builder
│   │       └── lib/                # API client, feed state, tests
│   └── react-template/             # Vite + React + TypeScript template
├── packages/
│   ├── db/                         # Drizzle schema and migrations
│   ├── ui/                         # Shared React components
│   ├── eslint-config/              # Shared ESLint config
│   └── typescript-config/          # Shared tsconfigs
├── .dockerignore                   # Build context exclusions
├── Dockerfile                      # Single-service image for web, API, previews
├── docker-compose.yml              # Local Postgres and Redis
├── render.yaml                     # Render free Docker web service blueprint
└── turbo.json                      # build, dev, lint, test pipelines
```

---

## API Documentation

All project routes require a signed-in session cookie. Better Auth mounts at `/api/auth/*`. Sign up with `POST /api/auth/sign-up/email`, or sign in with `POST /api/auth/sign-in/email`, and keep the cookie jar for the examples below.

### `POST /projects`

```bash
curl -X POST http://localhost:4000/projects \
  -H 'Content-Type: application/json' \
  -b cookies.txt \
  -d '{"name":"Hello world"}'
```

```json
{
  "id": "51ce1622-5583-4d86-a0e4-ee1a12b43781",
  "name": "Hello world",
  "createdAt": "2026-12-16T00:00:00.000Z",
  "updatedAt": "2026-12-16T00:00:00.000Z"
}
```

### `POST /projects/:id/builds`

```bash
curl -X POST http://localhost:4000/projects/$PROJECT_ID/builds \
  -H 'Content-Type: application/json' \
  -b cookies.txt \
  -d '{"prompt":"Build a hello world app with a centered heading"}'
```

```json
{
  "buildId": "1ce598f5-cc3f-451d-be56-61f1b4e9fa2f",
  "status": "running"
}
```

### `GET /projects/:id/events`

```bash
curl -N http://localhost:4000/projects/$PROJECT_ID/events \
  -b cookies.txt \
  -H 'Accept: text/event-stream'
```

```
retry: 3000

id: 1
data: {"type":"text","delta":"Writing the app.","seq":1}

id: 2
data: {"type":"tool_start","id":"call_1","name":"write_files","target":"2 files","seq":2}

id: 3
data: {"type":"done","text":"Built the app.","finishReason":"stop","steps":2,"usage":{"promptTokens":5205,"completionTokens":1703,"totalTokens":6908},"seq":3}
```

### `GET /projects/:id/messages`

```bash
curl http://localhost:4000/projects/$PROJECT_ID/messages -b cookies.txt
```

```json
[
  {
    "role": "user",
    "content": "Build a hello world app with a centered heading"
  },
  {
    "role": "assistant",
    "content": {
      "text": "Built the app.",
      "reasoning": "",
      "toolCalls": []
    }
  }
]
```

### `GET /projects/:id/builds`

```bash
curl http://localhost:4000/projects/$PROJECT_ID/builds -b cookies.txt
```

```json
[
  {
    "id": "1ce598f5-cc3f-451d-be56-61f1b4e9fa2f",
    "prompt": "Build a hello world app with a centered heading",
    "status": "done",
    "finishReason": "stop",
    "error": null,
    "promptTokens": 5205,
    "completionTokens": 1703,
    "createdAt": "2026-12-16T00:00:00.000Z"
  }
]
```

### `GET /projects/:id/snapshots`

```bash
curl http://localhost:4000/projects/$PROJECT_ID/snapshots -b cookies.txt
```

```json
[
  {
    "id": "81444f10-1738-498d-9ba4-eaa796fac0e4",
    "buildId": "1ce598f5-cc3f-451d-be56-61f1b4e9fa2f",
    "label": "Build a hello world app with a centered heading",
    "fileCount": 8,
    "sizeBytes": 6177,
    "createdAt": "2026-12-16T00:00:00.000Z",
    "restoredAt": null
  }
]
```

### `POST /projects/:id/snapshots/:snapshotId/restore`

```bash
curl -X POST http://localhost:4000/projects/$PROJECT_ID/snapshots/$SNAPSHOT_ID/restore \
  -b cookies.txt
```

```json
{
  "snapshot": {
    "id": "81444f10-1738-498d-9ba4-eaa796fac0e4",
    "buildId": "1ce598f5-cc3f-451d-be56-61f1b4e9fa2f",
    "label": "Build a hello world app with a centered heading",
    "fileCount": 8,
    "sizeBytes": 6177,
    "createdAt": "2026-12-16T00:00:00.000Z",
    "restoredAt": "2026-12-16T00:05:00.000Z"
  },
  "safetySnapshot": {
    "id": "b2b1d7aa-9c1e-4a6e-b8f3-0f3f8f0c9a21",
    "buildId": null,
    "label": "Before restore",
    "fileCount": 8,
    "sizeBytes": 6180,
    "createdAt": "2026-12-16T00:05:00.000Z",
    "restoredAt": null
  }
}
```

The History tab calls this route when you click a snapshot. Restoring saves a `Before restore: ...` safety snapshot first, so the previous state can be restored too.

### `GET /projects/:id/code`

```bash
curl http://localhost:4000/projects/$PROJECT_ID/code -b cookies.txt
```

```json
{
  "files": [
    {
      "path": "index.html",
      "size": 318
    },
    {
      "path": "src/App.tsx",
      "size": 1240
    }
  ]
}
```

### `GET /projects/:id/code/file?path=...`

```bash
curl "http://localhost:4000/projects/$PROJECT_ID/code/file?path=src%2FApp.tsx" \
  -b cookies.txt
```

```json
{
  "path": "src/App.tsx",
  "size": 1240,
  "content": "export default function App() { ... }\n"
}
```

Reads are capped at 256 KB. Binary files, invalid UTF-8, symlinks, traversal paths, and ignored entries return an error.

### `GET /projects/:id/code/download`

```bash
curl -L http://localhost:4000/projects/$PROJECT_ID/code/download \
  -b cookies.txt \
  -o project.zip
```

Returns `application/zip` with `Content-Disposition: attachment; filename="proclus-51ce1622.zip"` and the current workspace source files. Ignored folders such as `node_modules`, `dist`, `.git`, and `.env` are omitted. Archives are capped at 1,000 files and 10 MB.

### `POST /projects/:id/preview`

```bash
curl -X POST http://localhost:4000/projects/$PROJECT_ID/preview -b cookies.txt
```

```json
{
  "url": "http://localhost:4000/projects/51ce1622-5583-4d86-a0e4-ee1a12b43781/preview/"
}
```

Open the returned URL with the session cookie. `GET /projects/:id/preview/*` proxies pages and assets to the project's Vite server, so previews work through the same public origin in production.

---

## Write Lifecycle

```
prompt → create build → load compact context → model turn
       → file tools → validate → repair (max 2) → done → snapshot
                      ↘ validation fails or stopped
                        → error or stopped → partial snapshot if files changed
```

- **New build**: 8 steps, plan and write the app in one turn.
- **Edit build**: 10 steps, batched patches, validation after each batch.
- **Repair**: 6 steps, fresh context with only the errors, the file tree, and the failing files.
- **Recovery**: A build whose files validate is completed with a local summary if the provider fails after a mutation. Database or local errors still fail the build.
- **Snapshots**: Successful builds create a snapshot. Failed and stopped builds that changed workspace files also save a partial snapshot with an `Incomplete build:` or `Stopped build:` label; a snapshot failure never hides the build error. History shows the label, file count, size, and restore time.
- **Restore**: Clicking a snapshot in History restores its files, saves the previous state as a safety snapshot, refreshes the Code tab, and restarts the preview.
- **Code access**: The Code tab lists and reads the current workspace files, and its download action serves a zip of the source. Both hydrate a missing workspace from the latest snapshot first.
- **Persistence**: Snapshots stay on local disk by default and move to Postgres with `SNAPSHOT_STORAGE=postgres`. Missing workspaces hydrate from the latest snapshot after a restart.
- **Live stream**: Events stay in memory for `LIVE_BUILD_TTL_MS`, so a reload can resume with `after` or `Last-Event-ID`.

---

## License

MIT
