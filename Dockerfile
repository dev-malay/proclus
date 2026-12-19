FROM oven/bun:1.4.4-slim

WORKDIR /app

COPY package.json bun.lock turbo.json ./
COPY apps ./apps
COPY packages ./packages

RUN bun install --frozen-lockfile
RUN bun run --cwd apps/web build

RUN mkdir -p /app/.proclus && chown -R bun:bun /app/.proclus

ENV NODE_ENV=production
ENV PORT=4000

USER bun

EXPOSE 4000

CMD ["sh", "-c", "bun run --cwd packages/db db:migrate && bun apps/api/src/server.ts"]
