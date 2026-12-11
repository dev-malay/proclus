CREATE TABLE "project_snapshot" (
	"id" text PRIMARY KEY NOT NULL,
	"project_id" text NOT NULL,
	"build_id" text,
	"label" text NOT NULL,
	"file_count" integer NOT NULL,
	"size_bytes" integer NOT NULL,
	"manifest_hash" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"restored_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "project_snapshot" ADD CONSTRAINT "project_snapshot_project_id_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."project"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_snapshot" ADD CONSTRAINT "project_snapshot_build_id_agent_build_id_fk" FOREIGN KEY ("build_id") REFERENCES "public"."agent_build"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "project_snapshot_project_created_idx" ON "project_snapshot" USING btree ("project_id","created_at");--> statement-breakpoint
CREATE INDEX "project_snapshot_build_id_idx" ON "project_snapshot" USING btree ("build_id");