/**
 * Compaction visibility (0.4.3): every compaction attempt (automatic, after a provider overflow rejection, 壓縮現在) is
 * kept on the conversation (compaction_log, newest last, capped) so the chat shows it after a reload, and the active
 * context after each model call (context_usage) feeds the chat's context usage indicator.
 */
import { eq } from "drizzle-orm";
import type { CompactionNoticeDTO, ContextUsageDTO } from "../../../shared/src/index";
import type { Database } from "../db/client";
import { conversations } from "../db/schema";

/** Compaction notices kept per conversation. */
export const COMPACTION_LOG_MAX = 50;

export function newNoticeId(): string {
  return globalThis.crypto.randomUUID();
}

/** Append a notice to the conversation's compaction log (keeping the newest COMPACTION_LOG_MAX). */
export async function appendCompactionLog(database: Database, conversationId: string, notice: CompactionNoticeDTO): Promise<void> {
  const [row] = await database.db.select({ log: conversations.compactionLog }).from(conversations).where(eq(conversations.id, conversationId)).limit(1);
  const log = [...(Array.isArray(row?.log) ? row.log : []), notice].slice(-COMPACTION_LOG_MAX);
  await database.db.update(conversations).set({ compactionLog: log }).where(eq(conversations.id, conversationId));
}

export async function saveContextUsage(database: Database, conversationId: string, usage: ContextUsageDTO): Promise<void> {
  await database.db.update(conversations).set({ contextUsage: usage }).where(eq(conversations.id, conversationId));
}

/** The conversation's compaction notices (oldest first). */
export function compactionLogOf(v: unknown): CompactionNoticeDTO[] {
  return Array.isArray(v) ? (v as CompactionNoticeDTO[]).filter((n) => n && typeof n === "object" && typeof n.id === "string") : [];
}
