ALTER TABLE "conversations" ADD COLUMN "compaction_log" jsonb;--> statement-breakpoint
ALTER TABLE "conversations" ADD COLUMN "context_usage" jsonb;