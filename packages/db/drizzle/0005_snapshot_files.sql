CREATE TABLE "project_snapshot_file" (
	"snapshot_id" text NOT NULL,
	"project_id" text NOT NULL,
	"path" text NOT NULL,
	"size" integer NOT NULL,
	"sha256" text NOT NULL,
	"content" text NOT NULL,
	CONSTRAINT "project_snapshot_file_snapshot_id_path_pk" PRIMARY KEY("snapshot_id","path")
);
--> statement-breakpoint
ALTER TABLE "project_snapshot_file" ADD CONSTRAINT "project_snapshot_file_project_id_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."project"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "project_snapshot_file_project_snapshot_idx" ON "project_snapshot_file" USING btree ("project_id","snapshot_id");