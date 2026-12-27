/**
 * M10: automatic memory + conversation compaction.
 *  - Auto recall: every model step gets the top-K memories relevant to the latest user turn (vector with a
 *    similarity floor, keyword fallback), cached per segment so a multi-step run embeds the query once.
 *  - Auto extraction: after a run completes, a helper model reads the last exchange plus related existing
 *    memories and returns JSON ops (add / update / none); source = "auto".
 *  - Compaction: when the prompt nears the working context (the model's window, capped by maxContextTokens), it is
 *    shrunk in two stages, which also work inside one long agent task (one user message, many tool steps):
 *      1. elision: tool results (and very long tool-call arguments) older than the recent kept window are sent as short
 *         English stubs (conversations.elidedUpTo marks how far; stored messages are never changed);
 *      2. summary: if still over budget, the older part of the branch is summarized into conversations.summary
 *         (summaryUpTo = last covered message) and assembleContext sends the summary instead. The cut lands before a
 *         user message or at a step boundary (before an assistant message that follows a complete tool-results
 *         group), so every tool call keeps its result; an in-turn cut keeps the turn's user request verbatim (pinned).
 */
import { recordLlmUsage, spendStatus } from "../usage";
import { BadInput } from "../lib/errors";
import { eq } from "drizzle-orm";
import { DEFAULT_MEMORY_SETTINGS, type MemorySettingsDTO } from "../../../shared/src/index";
import type { Database } from "../db/client";
import { conversations, memories, runs } from "../db/schema";
import { getSetting } from "../lib/settings";
import { collect, resolveModel, streamChat, type ResolvedModel } from "../llm";
import { loadBranch, type MessageRow } from "../agent/context";
import { elideMessage, elidedIndex, elisionCut, isElidablePart, messageTokens } from "./elide";
import { embedFields, searchMemories, type MemorySearchCtx } from "../tools/memory";
import { AGENT_RULES_LOCALE, LocalizedError, deploymentLocale, errorText, lmsg, pt, type Locale } from "../i18n";

type Fetch = typeof fetch;

export async function getMemorySettings(database: Database): Promise<MemorySettingsDTO> {
  const v = (await getSetting<Partial<MemorySettingsDTO>>(database, "memory_settings")) ?? {};
  const emb = (await getSetting<string>(database, "embedding_model_id")) ?? null;
  return {
    ...DEFAULT_MEMORY_SETTINGS,
    ...v,
    embeddingModelId: emb || null,
    compaction: { ...DEFAULT_MEMORY_SETTINGS.compaction, ...(v.compaction ?? {}) },
  };
}

export function normalizeMemorySettings(body: any): Partial<MemorySettingsDTO> {
  const out: Partial<MemorySettingsDTO> = {};
  const num = (v: unknown, min: number, max: number, d: number) => (typeof v === "number" && Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : d);
  const D = DEFAULT_MEMORY_SETTINGS;
  out.autoRecall = body?.autoRecall !== undefined ? !!body.autoRecall : D.autoRecall;
  out.recallK = Math.round(num(body?.recallK, 1, 20, D.recallK));
  out.minScore = num(body?.minScore, 0, 1, D.minScore);
  out.autoExtract = body?.autoExtract !== undefined ? !!body.autoExtract : D.autoExtract;
  out.helperModelId = typeof body?.helperModelId === "string" && body.helperModelId ? body.helperModelId : null;
  const c = body?.compaction ?? {};
  out.compaction = {
    enabled: c.enabled !== undefined ? !!c.enabled : D.compaction.enabled,
    threshold: num(c.threshold, 0.3, 0.95, D.compaction.threshold),
    defaultContextTokens: Math.round(num(c.defaultContextTokens, 4000, 10_000_000, D.compaction.defaultContextTokens)),
    keepRecentRatio: num(c.keepRecentRatio, 0.05, 0.6, D.compaction.keepRecentRatio),
    maxContextTokens: normalizeMaxContextTokens(c.maxContextTokens),
  };
  return out;
}

/** Bounds of compaction.maxContextTokens (the optional absolute cap on the working context). */
export const MAX_CONTEXT_TOKENS_MIN = 8_000;
export const MAX_CONTEXT_TOKENS_MAX = 10_000_000;

/**
 * compaction.maxContextTokens: absent → the default (200,000); null / "" / 0 → no cap (only the ratio of the model's
 * window); a number → clamped to [8,000, 10,000,000]. Anything else (a non-numeric string, an object…) is invalid.
 */
export function normalizeMaxContextTokens(v: unknown): number | null {
  if (v === undefined) return DEFAULT_MEMORY_SETTINGS.compaction.maxContextTokens;
  if (v === null || v === "" || v === 0) return null;
  const n = typeof v === "string" && /^\s*\d+\s*$/.test(v) ? Number(v) : v;
  if (typeof n !== "number" || !Number.isFinite(n) || n < 0) throw new BadInput(lmsg("memory.maxContextTokensInvalid", { min: MAX_CONTEXT_TOKENS_MIN, max: MAX_CONTEXT_TOKENS_MAX }));
  return Math.round(Math.min(MAX_CONTEXT_TOKENS_MAX, Math.max(MAX_CONTEXT_TOKENS_MIN, n)));
}

/** Output reserve under the effective window (OpenCode: max(15% of the window, 16,000); windows under 32K keep 15%). */
export function outputReserve(window: number): number {
  return window < 32_000 ? Math.floor(window * 0.15) : Math.max(Math.floor(window * 0.15), 16_000);
}

/** Recent user messages of a summarized part kept verbatim (Codex keeps ~20,000 tokens of them). */
export const KEEP_USER_MESSAGES_TOKENS = 20_000;

export interface CompactionBudget {
  /** Effective window: the model's context length (else a learned window, else the default) capped by maxContextTokens. */
  window: number;
  /** Compaction starts when the active context reaches this: min(threshold × window, window − outputReserve). */
  budget: number;
  /** Tokens of recent messages kept verbatim (keepRecentRatio × window). */
  keep: number;
  /** Tokens of the summarized part's user messages kept verbatim. */
  userKeep: number;
  /** Whether the window comes from the model's configured context length (or a learned one), not the default. */
  contextLengthKnown: boolean;
}

/**
 * Working-context budget for a model. `learnedWindow`: the maximum a provider reported when it rejected a too-long
 * prompt (used only when the model has no configured context length).
 */
export function compactionBudget(model: { contextLength?: number | null }, s: MemorySettingsDTO, learnedWindow?: number | null): CompactionBudget {
  const known = model.contextLength || learnedWindow || null;
  const modelWindow = known || s.compaction.defaultContextTokens;
  const cap = s.compaction.maxContextTokens;
  const window = cap ? Math.min(modelWindow, cap) : modelWindow;
  const budget = Math.max(1, Math.min(Math.floor(window * s.compaction.threshold), window - outputReserve(window)));
  return {
    window,
    budget,
    keep: Math.floor(window * s.compaction.keepRecentRatio),
    userKeep: Math.min(KEEP_USER_MESSAGES_TOKENS, Math.floor(window * 0.1)),
    contextLengthKnown: !!known,
  };
}

// ---------------- auto recall ----------------

/** Cache of recalled sections per (conversation, query) for the lifetime of one segment. */
export function memoryRecaller(ctx: Omit<MemorySearchCtx, "conversationId" | "projectId">) {
  const cache = new Map<string, string>();
  return async (input: { conversationId: string; projectId: string | null; query: string; locale?: Locale }): Promise<string> => {
    const q = input.query.trim().slice(0, 2000);
    if (!q) return "";
    const key = `${input.conversationId}|${input.locale ?? ""}|${q}`;
    const hit = cache.get(key);
    if (hit !== undefined) return hit;
    const s = await getMemorySettings(ctx.database);
    let text = "";
    if (s.autoRecall) {
      const r = await searchMemories({ ...ctx, conversationId: input.conversationId, projectId: input.projectId }, q, s.recallK, { minScore: s.minScore }).catch(() => null);
      if (r?.results.length) {
        const label = { global: pt(input.locale, "prompt.memory.index.global"), project: pt(input.locale, "prompt.memory.index.project"), conversation: pt(input.locale, "prompt.memory.index.thisConversation") } as Record<string, string>;
        text =
          pt(input.locale, "prompt.memory.index.possiblyRelevantLongTermMemories") +
          r.results.map((m) => pt(input.locale, "prompt.memory.index.id", { scope: label[m.scope] ?? m.scope, content: m.content.replace(/\s+/g, " ").slice(0, 500), id: m.id })).join("\n");
      }
    }
    cache.set(key, text);
    return text;
  };
}

// ---------------- token estimate & compaction ----------------

export { ELIDE_MIN_ARG_CHARS, ELIDE_MIN_RESULT_CHARS, elideMessage, elidePart, elidedIndex, elisionCut, estimateTokens, isElidablePart, messageTokens, partTokens } from "./elide";

function renderForSummary(rows: MessageRow[], maxChars: number, locale?: Locale): string {
  const lines: string[] = [];
  for (const r of rows) {
    if (r.role === "system") continue; // run notices (agent/loop.ts) aren't part of the conversation's content
    for (const p of r.parts) {
      if (p.type === "text" && p.text.trim()) lines.push(pt(locale, "prompt.common.sep5", { name: r.role === "user" ? pt(locale, "prompt.common.user") : pt(locale, "prompt.memory.index.assistant"), error: p.text.trim() }));
      else if (p.type === "tool_call") lines.push(pt(locale, "prompt.memory.index.assistantCalledTool", { name: p.name, args: JSON.stringify(p.args ?? {}).slice(0, 300) }));
      else if (p.type === "tool_result") {
        const t = typeof p.result === "string" ? p.result : JSON.stringify(p.result ?? "");
        lines.push(pt(locale, "prompt.memory.index.toolResult", { isError: p.isError ? pt(locale, "prompt.common.error2") : "", p1: t.slice(0, 600) }));
      }
    }
  }
  let out = lines.join("\n");
  if (out.length > maxChars) out = pt(locale, "prompt.memory.index.omitted", { maxChars: out.slice(0, maxChars / 2), maxChars2: out.slice(-maxChars / 2) });
  return out;
}

// ---------------- stage 2: summary ----------------

/** The last user message before branch index `i` (the request an in-turn cut at `i` keeps verbatim), or -1. */
export function pinnedUserIndex(branch: Pick<MessageRow, "role">[], i: number): number {
  for (let j = Math.min(i, branch.length) - 1; j >= 0; j--) if (branch[j].role === "user") return j;
  return -1;
}

/**
 * Whether the kept part may start at branch index `i`: before a user message (a turn boundary), or at a step boundary —
 * before an assistant message that follows a complete step (its tool results / a run notice), with a user request
 * before it to pin. Never right after the user message (that would summarize only the request, which stays anyway).
 */
export function isCutBoundary(branch: Pick<MessageRow, "role">[], i: number): boolean {
  if (i <= 0 || i >= branch.length) return false;
  if (branch[i].role === "user") return true;
  return branch[i].role === "assistant" && branch[i - 1].role !== "user" && pinnedUserIndex(branch, i) >= 0;
}

/**
 * Decide whether the active branch needs compaction and where to cut. Returns the index (exclusive) of the branch
 * prefix to summarize, always at a cut boundary (isCutBoundary), or null. Sizes count the prefix up to `elidedUntil`
 * as elided and, for an in-turn cut, the pinned user request. When even the latest step exceeds `keepTokens`, the cut
 * keeps just that step: a single long task never stays unbounded.
 */
export function compactionCut(
  branch: MessageRow[], coveredUntil: number, budgetTokens: number, keepTokens: number, systemTokens: number, opts: { elidedUntil?: number } = {},
): number | null {
  const elidedUntil = opts.elidedUntil ?? 0;
  const sizes = branch.map((m, i) => messageTokens(i < elidedUntil ? elideMessage(m) : m));
  const live = sizes.slice(coveredUntil).reduce((a, b) => a + b, 0) + systemTokens;
  if (live <= budgetTokens) return null;
  // keep the longest recent suffix that starts at a cut boundary and fits in keepTokens
  let kept = 0;
  let cut = -1;
  let latest = -1;
  for (let i = branch.length - 1; i > coveredUntil; i--) {
    kept += sizes[i];
    if (!isCutBoundary(branch, i)) continue;
    if (latest < 0) latest = i;
    const pin = branch[i].role === "user" ? 0 : sizes[pinnedUserIndex(branch, i)];
    if (kept + pin <= keepTokens) cut = i;
    else if (kept > keepTokens) break;
  }
  // even the latest step exceeds keepTokens: keep just that step (null when there is no boundary to cut at)
  if (cut < 0) return latest > coveredUntil ? latest : null;
  return cut;
}

export async function summarize(
  model: ResolvedModel, previousSummary: string | null, rows: MessageRow[], signal?: AbortSignal, locale?: Locale,
  usage?: { database: Database; runId?: string | null; conversationId?: string | null },
): Promise<string> {
  const transcript = renderForSummary(rows, 60_000, locale);
  const b = await collect(
    streamChat(
      model.cfg,
      {
        model: model.model,
        // model-facing instructions: English in every locale (the summary itself follows the user's language)
        system: pt(AGENT_RULES_LOCALE, "prompt.memory.index.youCompressTheEarlierPart"),
        messages: [
          {
            role: "user",
            parts: [{ type: "text", text: pt(locale, "prompt.memory.index.conversationToMergeIntoThe", { previousSummary: previousSummary ? pt(locale, "prompt.memory.index.previousSummary", { previousSummary }) : "", transcript }) }],
          },
        ],
        // room for a structured summary even when the helper is a reasoning model
        maxTokens: 8000,
      },
      { signal, locale },
    ),
  );
  if (b.usage && usage?.conversationId) {
    await recordLlmUsage(usage.database, { providerId: model.providerId, model: model.model, modelRowId: model.modelRowId, runId: usage.runId ?? null, conversationId: usage.conversationId, usage: b.usage }).catch(() => {});
  }
  if (b.error) throw new LocalizedError(lmsg("prompt.memory.index.summarizationFailed", { message: b.error.message }));
  const text = b.message().parts.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("").trim();
  if (!text) throw new LocalizedError(lmsg("prompt.memory.index.theSummarizationModelReturnedNothing"));
  return text.slice(0, 16_000);
}

/** Index (exclusive) of the branch prefix covered by the stored summary (0 when none / not on this branch). */
export function coveredIndex(branch: MessageRow[], summaryUpTo: string | null): number {
  if (!summaryUpTo) return 0;
  const i = branch.findIndex((m) => m.id === summaryUpTo);
  return i < 0 ? 0 : i + 1;
}

export interface CompactResult {
  compacted: boolean;
  /** Messages summarized (stage 2). */
  summarizedMessages?: number;
  /** Messages whose tool outputs were newly elided (stage 1). */
  elidedMessages?: number;
  /**
   * Why the context is not (fully) under the target: nothing_to_cut (no old tool output to clear and no boundary to
   * summarize at), still_over_budget (cleared what it could, nothing left to summarize), summary_failed (`error`).
   */
  reason?: "nothing_to_cut" | "still_over_budget" | "summary_failed" | "disabled";
  error?: string;
}

export interface CompactOptions {
  /** Manual 壓縮現在: always summarize (keeps keepRecentRatio × window verbatim), even when compaction is off. */
  force?: boolean;
  /** Estimated tokens of the rest of the prompt (system + tool schemas), used when `promptTokens` is absent. */
  systemTokens?: number;
  /** Estimated tokens of the whole prompt as it would be sent now (system + tools + messages). */
  promptTokens?: number;
  /**
   * The active context as the trigger measured it (provider-reported usage + estimate of what was added since). With
   * `promptTokens` it calibrates the estimates (a provider count above the estimate makes every message count more).
   */
  activeTokens?: number;
  /** Aim for this many (calibrated) tokens instead of the budget, e.g. 70% of a prompt the provider rejected. */
  targetTokens?: number;
  /** Window learned from a provider rejection (model without a configured context length). */
  learnedWindow?: number | null;
  signal?: AbortSignal;
  helper?: ResolvedModel | null;
  locale?: Locale;
  /** Record the summarizer's token usage on this run / conversation. */
  runId?: string | null;
}

/**
 * Compact the conversation's active branch (or always when `force`, which summarizes), like Claude Code: stage 1 clears
 * old tool outputs; stage 2 summarizes the older part when that is not enough (see the header comment). Never throws for
 * a failed summary (reason summary_failed, with whatever stage 1 already did); only an abort propagates.
 */
export async function maybeCompact(database: Database, conversationId: string, leafId: string, model: ResolvedModel, opts: CompactOptions = {}): Promise<CompactResult> {
  const s = await getMemorySettings(database);
  if (!s.compaction.enabled && !opts.force) return { compacted: false, reason: "disabled" };
  const [conv] = await database.db.select().from(conversations).where(eq(conversations.id, conversationId)).limit(1);
  if (!conv) return { compacted: false, reason: "nothing_to_cut" };
  const branch = await loadBranch(database, conversationId, leafId);
  const covered = coveredIndex(branch, conv.summaryUpTo);
  let elided = elidedIndex(branch, conv.elidedUpTo);
  const { budget: ratioBudget, keep: ratioKeep } = compactionBudget(model, s, opts.learnedWindow);
  const liveOf = (until: number) => branch.slice(covered).reduce((n, m, k) => n + messageTokens(covered + k < until ? elideMessage(m) : m), 0);
  // Calibration: estimates × scale ≈ provider tokens. Work in estimate units from here on.
  const scale = opts.activeTokens && opts.promptTokens ? Math.min(4, Math.max(0.5, opts.activeTokens / opts.promptTokens)) : 1;
  const target = opts.force ? 0 : Math.floor((opts.targetTokens ?? ratioBudget) / scale);
  // Fixed part of the prompt: whatever the caller measured beyond the branch messages (system, tools, memories…).
  const systemTokens = opts.promptTokens !== undefined ? Math.max(0, opts.promptTokens - liveOf(elided)) : (opts.systemTokens ?? 0);
  // keepTokens counts messages only; keep at most half of what the target leaves after the fixed prompt, so a
  // compaction always leaves room to grow instead of compacting again on the very next step.
  const keep = opts.force ? ratioKeep : Math.min(Math.floor(ratioKeep / scale), Math.max(0, Math.floor((target - systemTokens) / 2)));
  // What a compaction aims for: a quarter of the message room under the target stays free, so the next steps do not hit
  // the threshold again at once (clearing just below it made every following step compact again — thrashing).
  const goal = opts.force ? 0 : systemTokens + Math.floor(Math.max(0, target - systemTokens) * 0.75);
  let elidedMessages = 0;

  // stage 1: clear tool outputs older than the kept window (Claude Code clears older tool outputs first)
  if (!opts.force) {
    const e = elisionCut(branch, covered, elided, keep);
    if (e !== null) {
      const from = Math.max(covered, elided);
      elidedMessages = branch.slice(from, e).filter((m) => m.parts.some(isElidablePart)).length;
      elided = e;
      await database.db.update(conversations).set({ elidedUpTo: branch[e - 1].id }).where(eq(conversations.id, conversationId));
      if (liveOf(elided) + systemTokens <= goal) return { compacted: true, elidedMessages };
    }
  }

  // stage 2: summarize the older part (turn or step boundary)
  const cut = compactionCut(branch, covered, goal, keep, systemTokens, { elidedUntil: elided });
  if (cut === null || cut <= covered) {
    return elidedMessages ? { compacted: true, elidedMessages, reason: "still_over_budget" } : { compacted: false, reason: "nothing_to_cut" };
  }
  const prev = covered > 0 ? conv.summary : null;
  let summary: string;
  try {
    summary = await summarize(opts.helper ?? model, prev, branch.slice(covered, cut), opts.signal, opts.locale, { database, runId: opts.runId ?? null, conversationId });
  } catch (e) {
    if (opts.signal?.aborted) throw e;
    return { compacted: elidedMessages > 0, ...(elidedMessages ? { elidedMessages } : {}), reason: "summary_failed", error: opts.locale ? errorText(opts.locale, e) : (e as Error).message };
  }
  await database.db.update(conversations).set({ summary, summaryUpTo: branch[cut - 1].id, summaryUpdatedAt: new Date() }).where(eq(conversations.id, conversationId));
  return { compacted: true, summarizedMessages: cut - covered, ...(elidedMessages ? { elidedMessages } : {}) };
}

export async function helperModel(database: Database, encKey: Uint8Array, fetchFn: Fetch | undefined, fallbackModelRowId: string | null): Promise<ResolvedModel | null> {
  const s = await getMemorySettings(database);
  for (const id of [s.helperModelId, fallbackModelRowId]) {
    if (!id) continue;
    try {
      return await resolveModel(database, encKey, id, fetchFn);
    } catch {
      /* try the next one */
    }
  }
  return null;
}

// ---------------- auto extraction ----------------

const textOf = (rows: MessageRow[], role: string) =>
  rows.filter((m) => m.role === role).flatMap((m) => m.parts.flatMap((p) => (p.type === "text" ? [p.text] : []))).join("\n").trim();

function parseOps(raw: string): { op: string; id?: string; content?: string; scope?: string }[] {
  const m = /```(?:json)?\s*([\s\S]*?)```/.exec(raw);
  const body = (m ? m[1] : raw).trim();
  const start = body.indexOf("[");
  const end = body.lastIndexOf("]");
  if (start < 0 || end < start) return [];
  try {
    const v = JSON.parse(body.slice(start, end + 1));
    return Array.isArray(v) ? v.filter((x) => x && typeof x === "object") : [];
  } catch {
    return [];
  }
}

export interface ExtractResult {
  added: number;
  updated: number;
  skipped?: string;
}

/** After a completed run: extract durable facts from the last exchange (user turn → final answer). */
export async function extractMemories(database: Database, encKey: Uint8Array, fetchFn: Fetch, runId: string): Promise<ExtractResult> {
  const s = await getMemorySettings(database);
  if (!s.autoExtract) return { added: 0, updated: 0, skipped: "disabled" };
  const [run] = await database.db.select().from(runs).where(eq(runs.id, runId)).limit(1);
  if (!run || run.status !== "completed") return { added: 0, updated: 0, skipped: "not_completed" };
  const [conv] = await database.db.select().from(conversations).where(eq(conversations.id, run.conversationId)).limit(1);
  if (!conv?.activeLeafId) return { added: 0, updated: 0, skipped: "no_leaf" };
  const branch = await loadBranch(database, conv.id, conv.activeLeafId);
  const lastUser = branch.map((m) => m.role).lastIndexOf("user");
  if (lastUser < 0) return { added: 0, updated: 0, skipped: "no_user" };
  const exchange = branch.slice(lastUser);
  const userText = textOf(exchange, "user");
  if (userText.length < 8) return { added: 0, updated: 0, skipped: "too_short" };
  const assistantText = textOf(exchange, "assistant");
  const model = await helperModel(database, encKey, fetchFn, run.modelId);
  if (!model) return { added: 0, updated: 0, skipped: "no_model" };
  const spend = await spendStatus(database);
  if (spend.daily === "blocked" || spend.monthly === "blocked") return { added: 0, updated: 0, skipped: "spend_cap" };
  // the run's language (interactive turns store it; otherwise the deployment setting) — zh-TW when never chosen
  const locale: Locale = (run.checkpoint as { locale?: Locale } | null)?.locale ?? (await deploymentLocale(database));

  const ctx: MemorySearchCtx = { database, encKey, fetch: fetchFn, conversationId: conv.id, projectId: conv.projectId, runId };
  const related = await searchMemories(ctx, userText.slice(0, 1000), 8).catch(() => ({ results: [] as { id: string; scope: string; content: string }[] }));
  const existing = related.results.map((m) => `- id=${m.id} [${m.scope}] ${m.content}`).join("\n") || pt(locale, "prompt.common.none");

  const b = await collect(
    streamChat(model.cfg, {
      model: model.model,
      system:
        pt(locale, "prompt.memory.index.youExtractInformationWorthRemembering"),
      messages: [
        {
          role: "user",
          parts: [{
            type: "text",
            text: pt(locale, "prompt.memory.index.existingRelatedMemoriesUserAssistant", { existing, project: conv.projectId ? pt(locale, "prompt.memory.index.thisConversationBelongsToA") : "", userText: userText.slice(0, 4000), assistantText: assistantText.slice(0, 2000) }),
          }],
        },
      ],
      maxTokens: 600,
    }, { locale }),
  );
  if (b.usage) await recordLlmUsage(database, { providerId: model.providerId, model: model.model, modelRowId: model.modelRowId, runId, conversationId: conv.id, usage: b.usage }).catch(() => {});
  if (b.error) return { added: 0, updated: 0, skipped: `model_error: ${b.error.message}` };
  const ops = parseOps(b.message().parts.flatMap((p) => (p.type === "text" ? [p.text] : [])).join(""));
  const known = new Set(related.results.map((m) => m.id));
  let added = 0;
  let updated = 0;
  for (const op of ops.slice(0, 8)) {
    const content = typeof op.content === "string" ? op.content.trim().slice(0, 1000) : "";
    if (!content || /(sk-|ghp_|github_pat_|AKIA)[A-Za-z0-9_]{8,}/.test(content)) continue;
    if (op.op === "update" && typeof op.id === "string" && known.has(op.id)) {
      const { fields } = await embedFields({ database, fetch: fetchFn, encKey, runId }, content);
      await database.db.update(memories).set({ content, ...fields, updatedAt: new Date() }).where(eq(memories.id, op.id));
      updated++;
    } else if (op.op === "add" && added < 5) {
      const scope = op.scope === "project" && conv.projectId ? "project" : "global";
      const { fields } = await embedFields({ database, fetch: fetchFn, encKey, runId }, content);
      await database.db.insert(memories).values({ scope, content, source: "auto", projectId: scope === "project" ? conv.projectId : null, ...fields });
      added++;
    }
  }
  return { added, updated };
}
