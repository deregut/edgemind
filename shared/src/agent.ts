// Agent loop: permission modes, tool risk levels, SSE / polling event shapes.
import type { LlmErrorInfo, Message, Part, StreamEvent } from "./llm";

export const RISK_LEVELS = ["read", "write", "dangerous", "external"] as const;
export type RiskLevel = (typeof RISK_LEVELS)[number];
export const RISK_LABELS: Record<RiskLevel, string> = { read: "讀取", write: "寫入", dangerous: "危險", external: "外部副作用" };

export const PERMISSION_MODES = ["plan", "normal", "auto_edit", "full", "custom"] as const;
export type PermissionMode = (typeof PERMISSION_MODES)[number];
export const PERMISSION_MODE_LABELS: Record<PermissionMode, string> = {
  plan: "唯讀（Plan）",
  normal: "一般",
  auto_edit: "自動編輯",
  full: "全部權限",
  custom: "自訂",
};

export type PolicyAction = "allow" | "ask" | "deny";
export type PolicyScope = "global" | "project" | "conversation";

/** Optional rule on a tool policy. A rule-bearing policy only applies when every target matches. */
export interface PolicyRule {
  /** e.g. "docs/**" or ["docs/**", "*.md"] */
  pathGlob?: string | string[];
  /** e.g. ["api.example.com", "*.github.com"] */
  domains?: string[];
}

export type ApprovalDecision = "allow_once" | "allow_conversation" | "deny";

export type RunStatus = "pending" | "running" | "paused" | "waiting_approval" | "stopping" | "completed" | "failed" | "stopped";
export const TERMINAL_RUN_STATUSES: RunStatus[] = ["completed", "failed", "stopped"];

export interface PendingApprovalDTO {
  id: string;
  toolCallId: string;
  toolName: string;
  args: unknown;
  risk: RiskLevel | "unknown";
  reason: string;
  /** "plan" = plan review (setting planApproval): args `{ items }`; approve or describe changes via POST /runs/:id/plan. "question" = ask_user (answer instead of allow/deny); "client" = client-side tool (code_run python in the browser), the web app executes it and POSTs /runs/:id/client-results. Default "approval". */
  kind?: "approval" | "question" | "client" | "plan";
}

export interface StoredMessageDTO {
  id: string;
  parentId: string | null;
  role: Message["role"];
  parts: Part[];
  runId: string | null;
  createdAt: string;
}

// ---------------- Compaction visibility (0.4.3) ----------------

/** Why a compaction ran: automatic (before a model step), after the provider rejected a too-long prompt, or 壓縮現在. */
export type CompactionSource = "auto" | "overflow" | "manual";

/**
 * One compaction attempt as shown in the chat timeline (anchored after `anchorId`, the branch leaf it compacted).
 * `ok: false` = it failed or could not get the context under the budget; `reason` says why, `error` carries the message.
 */
export interface CompactionNoticeDTO {
  id: string;
  at: string;
  source: CompactionSource;
  ok: boolean;
  anchorId: string | null;
  runId: string | null;
  /** Messages whose old tool outputs were newly cleared (stage 1). */
  elidedMessages?: number;
  /** Messages folded into the summary (stage 2). */
  summarizedMessages?: number;
  /** Active context before / after, in tokens (provider-reported when available, else estimated). */
  beforeTokens?: number;
  afterTokens?: number;
  /** Compaction threshold and effective window (tokens) at the time. */
  budget?: number;
  window?: number;
  /** nothing_to_cut | still_over_budget | summary_failed | overflow_retry_failed | thrashing | disabled | error */
  reason?: string;
  error?: string;
}

/** Active context after one model call, with the settings that decide when compaction starts. */
export interface ContextUsageDTO {
  at: string;
  runId: string | null;
  /** Model step number within the run. */
  step?: number;
  /** input (incl. cached / cache-write) + output tokens of the last call: the active context (Codex-style). */
  tokens: number;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens?: number;
  /** true when the provider reported no usage and `tokens` is an estimate. */
  estimated?: boolean;
  /** Effective window = min(model context length or default, maxContextTokens). */
  window: number;
  /** Compaction starts when the active context reaches this. */
  budget: number;
  /** The model's configured context length (null = unknown, `window` uses the default). */
  contextLength: number | null;
  /** Window learned from a provider rejection (unknown context length). */
  learnedWindow?: number | null;
  defaultContextTokens: number;
  maxContextTokens: number | null;
  threshold: number;
  compactionEnabled: boolean;
}

/** Events on the /api/chat SSE stream (and mirrored, at step granularity, by run_steps polling). */
export type AgentEvent =
  | { type: "run"; runId: string; conversationId: string; userMessageId: string | null; status: RunStatus }
  | Exclude<StreamEvent, { type: "finish" } | { type: "error" }>
  | { type: "message"; message: StoredMessageDTO }
  | { type: "tool-result"; callId: string; name: string; result: unknown; isError?: boolean }
  | { type: "approval-required"; approvals: PendingApprovalDTO[] }
  /**
   * Segment budget reached: re-POST /api/chat { runId, action: "continue" } to resume. `mode: "background"` means the
   * step that was cut is finishing in background mode (the next POST answers 202), so the client must keep the text it
   * already streamed until the background output catches up. `reason: "deadline"` means the step was cut by the
   * platform's hard limit and will be regenerated from its start: the client must replace that text, never append.
   */
  | { type: "continue"; runId: string; mode?: "stream" | "background"; reason?: "budget" | "deadline" | "deadline_limit"; attempt?: number }
  /** Reader-only: live text of the step being generated (GET /runs/:id/stream). Always replaces, never appends. */
  | { type: "live"; text: string; reasoning: string }
  | {
      type: "done"; status: RunStatus; reason?: string;
      /** The limit that ended a run stopped by a step / token / cost cap (resumable with `continue`). */ limit?: number;
      /** Token cap stops: the last step's tokens when that step alone used at least the whole allowance. */ stepTokens?: number;
    }
  | { type: "error"; error: LlmErrorInfo }
  /** Compaction started (summarizing can take a while); its result follows as `compaction`. */
  | { type: "compaction-start"; source: CompactionSource }
  | { type: "compaction"; notice: CompactionNoticeDTO }
  /** Active context after a model call (context usage indicator). */
  | { type: "context-usage"; usage: ContextUsageDTO };
