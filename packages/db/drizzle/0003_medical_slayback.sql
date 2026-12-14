ALTER TABLE "agent_build" ADD COLUMN "prompt_tokens" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "agent_build" ADD COLUMN "completion_tokens" integer DEFAULT 0 NOT NULL;