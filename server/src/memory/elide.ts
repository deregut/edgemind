/**
 * Token estimates and compaction stage 1 (tool-output elision), shared by context assembly (agent/context.ts), the
 * file guards (agent/guards.ts) and compaction (./index.ts). No database access, no imports from the agent: pure.
 */
import type { Message, Part } from "../../../shared/src/index";
import { AGENT_RULES_LOCALE, pt } from "../i18n";

/** The fields of a stored message row the helpers read. */
type Row = { id: string; role: string; parts: Part[] };


/** Rough token estimate: CJK ≈ 1 token/char, other text ≈ 1 token/4 chars, images ≈ 1000. */
export function estimateTokens(text: string): number {
  let cjk = 0;
  for (const ch of text) if (/[\u3000-\u9fff\uac00-\ud7af\uff00-\uffef]/.test(ch)) cjk++;
  return Math.ceil(cjk + (text.length - cjk) / 4);
}

export function partTokens(p: Part): number {
  switch (p.type) {
    case "text":
    case "reasoning":
      return estimateTokens(p.text ?? "");
    case "tool_call":
      return estimateTokens(JSON.stringify(p.args ?? {})) + 10;
    case "tool_result":
      return estimateTokens(typeof p.result === "string" ? p.result : JSON.stringify(p.result ?? "")) + 10;
    case "image":
      return 1000;
    case "file":
      return 2000;
    default:
      return 50;
  }
}

export const messageTokens = (m: Pick<Message, "parts">) => m.parts.reduce((n, p) => n + partTokens(p), 4);

// ---------------- stage 1: tool-output elision ----------------

/** Tool results up to this many characters are always sent verbatim (eliding them would save nothing). */
export const ELIDE_MIN_RESULT_CHARS = 600;
/** Tool-call arguments longer than this (e.g. file_write content) are replaced by a stub once elided. */
export const ELIDE_MIN_ARG_CHARS = 1000;

const resultText = (r: unknown): string => (typeof r === "string" ? r : JSON.stringify(r ?? "") ?? "");

/** Whether eliding this part changes it (a long tool result, or a tool call with a long argument). */
export function isElidablePart(p: Part): boolean {
  if (p.type === "tool_result") return resultText(p.result).length > ELIDE_MIN_RESULT_CHARS;
  if (p.type === "tool_call") return Object.values((p.args ?? {}) as Record<string, unknown>).some((v) => resultText(v).length > ELIDE_MIN_ARG_CHARS);
  return false;
}

/** The part as it is sent once elided: a long tool result / argument becomes a short English stub (model-facing). */
export function elidePart(p: Part): Part {
  if (p.type === "tool_result") {
    const t = resultText(p.result);
    if (t.length <= ELIDE_MIN_RESULT_CHARS) return p;
    return { ...p, result: pt(AGENT_RULES_LOCALE, "prompt.memory.elidedToolOutput", { name: p.name || "tool", chars: t.length }) };
  }
  if (p.type === "tool_call" && p.args && typeof p.args === "object" && !Array.isArray(p.args)) {
    let changed = false;
    const args: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(p.args as Record<string, unknown>)) {
      const t = resultText(v);
      if (t.length > ELIDE_MIN_ARG_CHARS) {
        args[k] = pt(AGENT_RULES_LOCALE, "prompt.memory.elidedToolArgument", { chars: t.length });
        changed = true;
      } else args[k] = v;
    }
    return changed ? { ...p, args } : p;
  }
  return p;
}

export function elideMessage<M extends { parts: Part[] }>(m: M): M {
  return m.parts.some(isElidablePart) ? { ...m, parts: m.parts.map(elidePart) } : m;
}

/** Index (exclusive) of the branch prefix whose tool outputs are elided (0 when none / the marker is not on this branch). */
export function elidedIndex(branch: Pick<Row, "id">[], elidedUpTo: string | null | undefined): number {
  if (!elidedUpTo) return 0;
  const i = branch.findIndex((m) => m.id === elidedUpTo);
  return i < 0 ? 0 : i + 1;
}

/**
 * Where to move the elision marker: the exclusive end of the prefix to elide so the rest (sent verbatim) fits in
 * `keepTokens`. The latest step (the last assistant or user message and what follows it) is never elided: the model
 * must see the output it just asked for. Null when the marker would not advance.
 */
export function elisionCut(branch: Pick<Row, "role" | "parts">[], coveredUntil: number, elidedUntil: number, keepTokens: number): number | null {
  let lastStep = -1;
  for (let i = branch.length - 1; i >= 0; i--) if (branch[i].role === "assistant" || branch[i].role === "user") { lastStep = i; break; }
  if (lastStep < 0) return null;
  let kept = 0;
  let e = branch.length;
  for (let i = branch.length - 1; i >= coveredUntil; i--) {
    kept += messageTokens(branch[i]);
    if (kept > keepTokens) break;
    e = i;
  }
  e = Math.min(e, lastStep);
  const from = Math.max(coveredUntil, elidedUntil);
  if (e <= from) return null;
  return branch.slice(from, e).some((m) => m.parts.some(isElidablePart)) ? e : null;
}

