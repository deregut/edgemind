/**
 * Per-project model generation parameters (projects.generation) and how a run's request options are resolved.
 *
 * Precedence, field by field: the message's chat options (`POST /api/chat` `options`) → the project's set → nothing.
 * A field that ends up unset is not sent to the provider at all (reasoning models often reject temperature / top_p).
 * Only the main agent run uses this; side calls (titles, compaction summaries, memory extraction) and the `subagent`
 * tool keep their own fixed behaviour and never get the project's parameters.
 */
import { GENERATION_LIMITS, REASONING_EFFORTS, type ProjectGeneration, type ReasoningEffort } from "../../../shared/src/index";
import type { RunOptions } from "../agent/store";
import { BadInput } from "./errors";
import { lmsg } from "../i18n";

const blank = (v: unknown) => v === undefined || v === null || v === "";
const isEffort = (v: unknown): v is ReasoningEffort => typeof v === "string" && (REASONING_EFFORTS as readonly string[]).includes(v);

/**
 * Validates a project's `generation` input. null / an object with every field blank → null (provider defaults).
 * A field that is present but out of range is rejected (BadInput), never silently dropped.
 */
export function parseGeneration(v: unknown): ProjectGeneration | null {
  if (v === null) return null;
  if (typeof v !== "object" || Array.isArray(v)) throw new BadInput(lmsg("workspace.generationMustBeAnObject"));
  const g = v as Record<string, unknown>;
  const out: ProjectGeneration = {};
  const L = GENERATION_LIMITS;
  if (!blank(g.temperature)) {
    const t = g.temperature;
    if (typeof t !== "number" || !Number.isFinite(t) || t < L.temperature.min || t > L.temperature.max) throw new BadInput(lmsg("workspace.generationTemperatureRange"));
    out.temperature = t;
  }
  if (!blank(g.topP)) {
    const t = g.topP;
    if (typeof t !== "number" || !Number.isFinite(t) || t < L.topP.min || t > L.topP.max) throw new BadInput(lmsg("workspace.generationTopPRange"));
    out.topP = t;
  }
  if (!blank(g.maxTokens)) {
    const t = g.maxTokens;
    if (typeof t !== "number" || !Number.isInteger(t) || t < L.maxTokens.min || t > L.maxTokens.max) throw new BadInput(lmsg("workspace.generationMaxTokensRange"));
    out.maxTokens = t;
  }
  if (!blank(g.reasoningEffort)) {
    if (!isEffort(g.reasoningEffort)) throw new BadInput(lmsg("workspace.generationReasoningEffort"));
    out.reasoningEffort = g.reasoningEffort;
  }
  if (!blank(g.reasoningBudgetTokens)) {
    const t = g.reasoningBudgetTokens;
    if (typeof t !== "number" || !Number.isInteger(t) || t < L.reasoningBudgetTokens.min || t > L.reasoningBudgetTokens.max)
      throw new BadInput(lmsg("workspace.generationReasoningBudgetRange"));
    out.reasoningBudgetTokens = t;
  }
  return Object.keys(out).length ? out : null;
}

/** Reads a stored jsonb value defensively (bad / hand-edited rows are treated field by field, never thrown). */
export function storedGeneration(v: unknown): ProjectGeneration | null {
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const g = v as Record<string, unknown>;
  const out: ProjectGeneration = {};
  const L = GENERATION_LIMITS;
  const num = (x: unknown, min: number, max: number, int = false) => typeof x === "number" && Number.isFinite(x) && x >= min && x <= max && (!int || Number.isInteger(x));
  if (num(g.temperature, L.temperature.min, L.temperature.max)) out.temperature = g.temperature as number;
  if (num(g.topP, L.topP.min, L.topP.max)) out.topP = g.topP as number;
  if (num(g.maxTokens, L.maxTokens.min, L.maxTokens.max, true)) out.maxTokens = g.maxTokens as number;
  if (isEffort(g.reasoningEffort)) out.reasoningEffort = g.reasoningEffort;
  if (num(g.reasoningBudgetTokens, L.reasoningBudgetTokens.min, L.reasoningBudgetTokens.max, true)) out.reasoningBudgetTokens = g.reasoningBudgetTokens as number;
  return Object.keys(out).length ? out : null;
}

/**
 * The options a model step is sent with: message options override the project's set field by field.
 * Without a project set the message options are returned unchanged (non-project conversations behave as before).
 */
export function resolveRunOptions(message: RunOptions | undefined, project: ProjectGeneration | null | undefined): RunOptions {
  if (!project) return message ?? {};
  const m = message ?? {};
  const o: RunOptions = {};
  const temperature = m.temperature ?? project.temperature;
  const topP = m.topP ?? project.topP;
  const maxTokens = m.maxTokens ?? project.maxTokens;
  if (temperature !== undefined) o.temperature = temperature;
  if (topP !== undefined) o.topP = topP;
  if (maxTokens !== undefined) o.maxTokens = maxTokens;
  const effort = m.reasoning?.effort ?? project.reasoningEffort;
  const budgetTokens = m.reasoning?.budgetTokens ?? project.reasoningBudgetTokens;
  if (m.reasoning || effort !== undefined || budgetTokens !== undefined) {
    o.reasoning = { ...(effort !== undefined ? { effort } : {}), ...(budgetTokens !== undefined ? { budgetTokens } : {}) };
  }
  return o;
}
