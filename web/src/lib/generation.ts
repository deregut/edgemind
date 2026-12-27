/**
 * Project "Model parameters" form ↔ ProjectGeneration. Every field is a string in the form; a blank field means
 * "provider default" and is left out of the saved set (so it is never sent to the provider).
 */
import { GENERATION_LIMITS, REASONING_EFFORTS, type ProjectGeneration, type ReasoningEffort } from "@edgemind/shared";

export interface GenerationForm {
  temperature: string;
  topP: string;
  maxTokens: string;
  reasoningEffort: string;
  reasoningBudgetTokens: string;
}

/** i18n keys of the validation errors (also used as the error's identity in tests). */
export type GenerationError =
  | "project.generationTemperatureRange"
  | "project.generationTopPRange"
  | "project.generationMaxTokensRange"
  | "project.generationBudgetRange";

export function generationToForm(g: ProjectGeneration | null | undefined): GenerationForm {
  const s = (v: number | undefined) => (v === undefined ? "" : String(v));
  return {
    temperature: s(g?.temperature),
    topP: s(g?.topP),
    maxTokens: s(g?.maxTokens),
    reasoningEffort: g?.reasoningEffort ?? "",
    reasoningBudgetTokens: s(g?.reasoningBudgetTokens),
  };
}

const num = (v: string): number | null | undefined => {
  const x = v.trim();
  if (!x) return undefined; // blank
  const n = Number(x);
  return Number.isFinite(n) ? n : null; // null = not a number
};

/** Form → the value PATCHed as `generation` (null when every field is blank), or the first validation error. */
export function formToGeneration(f: GenerationForm): { ok: true; value: ProjectGeneration | null } | { ok: false; error: GenerationError } {
  const L = GENERATION_LIMITS;
  const out: ProjectGeneration = {};
  const t = num(f.temperature);
  if (t !== undefined) {
    if (t === null || t < L.temperature.min || t > L.temperature.max) return { ok: false, error: "project.generationTemperatureRange" };
    out.temperature = t;
  }
  const p = num(f.topP);
  if (p !== undefined) {
    if (p === null || p < L.topP.min || p > L.topP.max) return { ok: false, error: "project.generationTopPRange" };
    out.topP = p;
  }
  const m = num(f.maxTokens);
  if (m !== undefined) {
    if (m === null || !Number.isInteger(m) || m < L.maxTokens.min || m > L.maxTokens.max) return { ok: false, error: "project.generationMaxTokensRange" };
    out.maxTokens = m;
  }
  if (f.reasoningEffort && (REASONING_EFFORTS as readonly string[]).includes(f.reasoningEffort)) out.reasoningEffort = f.reasoningEffort as ReasoningEffort;
  const b = num(f.reasoningBudgetTokens);
  if (b !== undefined) {
    if (b === null || !Number.isInteger(b) || b < L.reasoningBudgetTokens.min || b > L.reasoningBudgetTokens.max) return { ok: false, error: "project.generationBudgetRange" };
    out.reasoningBudgetTokens = b;
  }
  return { ok: true, value: Object.keys(out).length ? out : null };
}
