/**
 * Context-overflow detection (0.4.3): a provider rejecting the request because the prompt does not fit the model's
 * context window. Claude Code and OpenCode both compact and retry once on this error; OpenCode relies on it alone for
 * models whose window is unknown. Pure: works on the error a stream reported (any adapter).
 */
import type { LlmErrorInfo } from "../../../shared/src/index";

const PATTERNS: RegExp[] = [
  /prompt is too long/i, // Anthropic
  /input length and `?max_tokens`? exceed context limit/i, // Anthropic (input + max_tokens over the window)
  /context[_ ]length[_ ]exceeded/i, // OpenAI code
  /maximum context length/i, // OpenAI-compatible (vLLM, OpenRouter, DeepSeek…)
  /exceeds? (?:the )?(?:model'?s? )?context (?:window|length|limit)/i,
  /context window (?:is )?(?:exceeded|too small)/i,
  /input token count.{0,40}exceeds/i, // Gemini
  /exceeds the maximum number of tokens allowed/i, // Gemini
  /(?:input|prompt|request) (?:is )?too (?:long|large) for (?:the )?(?:model|context)/i,
  /reduce the length of the (?:messages|prompt|input)/i,
  /too many (?:input |prompt )?tokens/i,
];

const num = (s: string | undefined) => (s ? Number(s.replace(/[,_\s]/g, "")) : NaN);
const ok = (n: number) => (Number.isFinite(n) && n > 0 ? n : undefined);

export interface ContextOverflow {
  /** Prompt size the provider counted, when its message says. */
  requested?: number;
  /** The window (maximum) the provider named, when its message says. */
  max?: number;
}

/** The overflow a provider error reports, or null when it is another error (rate limit, max_tokens too high…). */
export function contextOverflow(err: LlmErrorInfo | null | undefined): ContextOverflow | null {
  if (!err || err.code === "aborted") return null;
  const msg = `${err.code ?? ""} ${err.message ?? ""}`;
  if (err.status !== undefined && err.status !== 400 && err.status !== 413 && err.status !== 422) return null;
  if (!PATTERNS.some((p) => p.test(msg))) return null;
  let m: RegExpExecArray | null;
  if ((m = /(\d[\d,]*)\s*\+\s*(\d[\d,]*)\s*>\s*(\d[\d,]*)/.exec(msg))) return { requested: ok(num(m[1])), max: ok(num(m[3])) };
  if ((m = /(\d[\d,]*)\s*tokens?\s*>\s*(\d[\d,]*)/i.exec(msg))) return { requested: ok(num(m[1])), max: ok(num(m[2])) };
  if ((m = /input token count\D{0,4}(\d[\d,]*)\D{0,4}exceeds the maximum number of tokens allowed\D{0,4}(\d[\d,]*)/i.exec(msg))) {
    return { requested: ok(num(m[1])), max: ok(num(m[2])) };
  }
  const max = /maximum context length is (\d[\d,]*)/i.exec(msg);
  const req = /(?:resulted in|requested|you requested|your (?:messages|prompt|input) (?:resulted in|has|contains)) (\d[\d,]*) tokens/i.exec(msg);
  return { ...(ok(num(req?.[1])) ? { requested: ok(num(req?.[1])) } : {}), ...(ok(num(max?.[1])) ? { max: ok(num(max?.[1])) } : {}) };
}
