/**
 * 0.4.0 per-project model generation parameters (projects.generation): route validation, resolution precedence
 * (message options > project > nothing) on the outgoing provider request, blank fields never sent, non-project
 * conversations unchanged, side calls (auto-title) unaffected, and the project's max output tokens per reply leaving
 * the run-level token budget («全部權限» token limit, input + output) alone.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { builtinRegistry, type Tool } from "../src/agent/tools";
import { parseGeneration, resolveRunOptions, storedGeneration } from "../src/lib/generation";
import { buildHttpRequest, type LlmConfig } from "../src/llm";
import type { ChatRequest } from "../../shared/src/index";
import { Harness, callsReply, convOf, lastEvent, textReply } from "./harness";

const probe: Tool = {
  name: "probe", description: "read probe", risk: "read",
  parameters: { type: "object", properties: {} },
  async execute() { return "ok"; },
};
const h = new Harness({ tools: builtinRegistry().register(probe), guardsOff: true });
const call = (id: string, tokens?: [number, number]) => callsReply([{ id, name: "probe", args: {} }], tokens);
/** The generation-related fields of an outgoing OpenAI-compatible request body. */
const genOf = (b: any) => {
  const o: Record<string, unknown> = {};
  for (const k of ["temperature", "top_p", "max_tokens", "max_completion_tokens", "reasoning_effort"]) if (k in b) o[k] = b[k];
  return o;
};

beforeAll(async () => {
  await h.setup();
  // mark the mock model as a reasoning model so reasoning_effort is not stripped by prepare()
  const c = h.client();
  const prov = (await c.get("/providers")).body.find((p: any) => p.name === "Mock");
  expect((await c.req("PUT", `/providers/${prov.id}/models`, { models: [{ modelId: "mock-1", capabilities: { tools: true, vision: true, reasoning: true } }] })).status).toBe(200);
});
afterAll(() => h.teardown());
beforeEach(async () => {
  h.script = [];
  h.llmBodies = [];
  await h.t.database.query(`DELETE FROM settings WHERE key IN ('permission_mode','full_mode_caps')`);
});

describe("project generation: validation", () => {
  it("create / update store valid sets, clear with null or all-blank, and reject out-of-range values (localized)", async () => {
    const c = h.client();
    let r = await c.post("/projects", { name: "Code", generation: { temperature: 0.2, topP: 0.9, maxTokens: 4096, reasoningEffort: "low", reasoningBudgetTokens: 2048 } });
    expect(r.status).toBe(201);
    expect(r.body.generation).toEqual({ temperature: 0.2, topP: 0.9, maxTokens: 4096, reasoningEffort: "low", reasoningBudgetTokens: 2048 });
    const id = r.body.id;
    expect((await c.get(`/projects/${id}`)).body.generation).toEqual(r.body.generation);

    // PATCH replaces the whole set; blank (null / "") fields are dropped
    r = await c.req("PATCH", `/projects/${id}`, { generation: { temperature: 0, topP: null, maxTokens: "", reasoningEffort: "" } });
    expect(r.status).toBe(200);
    expect(r.body.generation).toEqual({ temperature: 0 });
    // other PATCHes leave it alone
    r = await c.req("PATCH", `/projects/${id}`, { description: "x" });
    expect(r.body.generation).toEqual({ temperature: 0 });
    // every field blank → null; explicit null → null
    expect((await c.req("PATCH", `/projects/${id}`, { generation: { temperature: null } })).body.generation).toBeNull();
    await c.req("PATCH", `/projects/${id}`, { generation: { maxTokens: 10 } });
    expect((await c.req("PATCH", `/projects/${id}`, { generation: null })).body.generation).toBeNull();
    // a project created without it has none
    expect((await c.post("/projects", { name: "Plain" })).body.generation).toBeNull();

    const bad: [unknown, string][] = [
      [{ temperature: 2.5 }, "溫度必須是 0 到 2 之間的數字"],
      [{ temperature: -0.1 }, "溫度必須是 0 到 2 之間的數字"],
      [{ temperature: "0.5" }, "溫度必須是 0 到 2 之間的數字"],
      [{ topP: 1.01 }, "top_p 必須是 0 到 1 之間的數字"],
      [{ maxTokens: 0 }, "單次回覆輸出上限必須是 1 到 1,000,000 之間的整數"],
      [{ maxTokens: 1.5 }, "單次回覆輸出上限必須是 1 到 1,000,000 之間的整數"],
      [{ maxTokens: 1_000_001 }, "單次回覆輸出上限必須是 1 到 1,000,000 之間的整數"],
      [{ reasoningEffort: "extreme" }, "思考強度必須是 minimal、low、medium 或 high"],
      [{ reasoningBudgetTokens: -5 }, "思考預算必須是 1 到 1,000,000 之間的整數"],
      ["fast", "generation 必須是物件或 null"],
      [[0.2], "generation 必須是物件或 null"],
    ];
    for (const [generation, message] of bad) {
      const res = await c.req("PATCH", `/projects/${id}`, { generation });
      expect(res.status, JSON.stringify(generation)).toBe(400);
      expect(res.body.message).toBe(message);
      expect((await c.post("/projects", { name: "Bad", generation })).status).toBe(400);
    }
    // English catalog
    const en = await c.req("PATCH", `/projects/${id}`, { generation: { temperature: 3 } }, { headers: { "x-edgemind-locale": "en" } });
    expect(en.status).toBe(400);
    expect(en.body.message).toBe("Temperature must be a number from 0 to 2");
    // nothing invalid was stored
    expect((await c.get(`/projects/${id}`)).body.generation).toBeNull();
  });

  it("parseGeneration / storedGeneration unit behaviour", () => {
    expect(parseGeneration({})).toBeNull();
    expect(parseGeneration({ temperature: 1, extra: 5 })).toEqual({ temperature: 1 });
    expect(() => parseGeneration(5)).toThrow();
    // stored rows are read defensively, field by field
    expect(storedGeneration({ temperature: 9, topP: 0.5, reasoningEffort: "nope", maxTokens: 100 })).toEqual({ topP: 0.5, maxTokens: 100 });
    expect(storedGeneration(null)).toBeNull();
    expect(storedGeneration("x")).toBeNull();
  });
});

describe("project generation: resolution", () => {
  it("resolveRunOptions: message > project > nothing, field by field", () => {
    const project = { temperature: 0.2, topP: 0.8, maxTokens: 1000, reasoningEffort: "high" as const, reasoningBudgetTokens: 4000 };
    expect(resolveRunOptions(undefined, null)).toEqual({});
    expect(resolveRunOptions({ temperature: 1 }, null)).toEqual({ temperature: 1 });
    expect(resolveRunOptions(undefined, project)).toEqual({ temperature: 0.2, topP: 0.8, maxTokens: 1000, reasoning: { effort: "high", budgetTokens: 4000 } });
    expect(resolveRunOptions({ temperature: 0.9, reasoning: { effort: "low" } }, project)).toEqual({
      temperature: 0.9, topP: 0.8, maxTokens: 1000, reasoning: { effort: "low", budgetTokens: 4000 },
    });
    expect(resolveRunOptions({ maxTokens: 50 }, { temperature: 0.3 })).toEqual({ maxTokens: 50, temperature: 0.3 });
    expect(resolveRunOptions({}, { reasoningBudgetTokens: 2048 })).toEqual({ reasoning: { budgetTokens: 2048 } });
    // temperature 0 is a value, not blank
    expect(resolveRunOptions({ temperature: 0 }, { temperature: 0.7 })).toEqual({ temperature: 0 });
  });

  it("the outgoing provider request: project values apply, message options override per field, blanks are never sent", async () => {
    const c = h.client();
    const p = (await c.post("/projects", { name: "Writing", generation: { temperature: 0.8, topP: 0.95, maxTokens: 3000, reasoningEffort: "medium" } })).body;

    // project values only
    h.script = [textReply("a")];
    let r = await h.chat({ content: "hi", projectId: p.id });
    expect(lastEvent(r.events)).toMatchObject({ type: "done", status: "completed" });
    const conv = convOf(r.events);
    expect(genOf(h.llmBodies[0])).toEqual({ temperature: 0.8, top_p: 0.95, max_tokens: 3000, reasoning_effort: "medium" });

    // message options override field by field; the rest still come from the project
    h.script = [textReply("b")];
    await h.chat({ content: "again", conversationId: conv, options: { temperature: 0.1, reasoning: { effort: "high" } } });
    expect(genOf(h.llmBodies[1])).toEqual({ temperature: 0.1, top_p: 0.95, max_tokens: 3000, reasoning_effort: "high" });
    h.script = [textReply("b2")];
    await h.chat({ content: "top", conversationId: conv, options: { topP: 0.5, maxTokens: 77 } });
    expect(genOf(h.llmBodies[2])).toEqual({ temperature: 0.8, top_p: 0.5, max_tokens: 77, reasoning_effort: "medium" });

    // blank project fields are not sent at all (reasoning models reject temperature / top_p)
    await c.req("PATCH", `/projects/${p.id}`, { generation: { reasoningEffort: "low" } });
    h.script = [textReply("c")];
    await h.chat({ content: "reasoning only", conversationId: conv });
    const body = h.llmBodies[3];
    expect(genOf(body)).toEqual({ reasoning_effort: "low" });
    expect(body).not.toHaveProperty("temperature");
    expect(body).not.toHaveProperty("top_p");
    expect(body).not.toHaveProperty("max_tokens");

    // cleared set: nothing sent
    await c.req("PATCH", `/projects/${p.id}`, { generation: null });
    h.script = [textReply("d")];
    await h.chat({ content: "defaults", conversationId: conv });
    expect(genOf(h.llmBodies[4])).toEqual({});

    // every model step of a multi-step run gets the parameters (not just the first)
    await c.req("PATCH", `/projects/${p.id}`, { generation: { temperature: 0.25 } });
    h.llmBodies = [];
    h.script = [call("t1"), textReply("done")];
    r = await h.chat({ content: "use a tool", conversationId: conv });
    expect(lastEvent(r.events)).toMatchObject({ type: "done", status: "completed" });
    expect(h.llmBodies.map((b) => b.temperature)).toEqual([0.25, 0.25]);
  });

  it("non-project conversations are unchanged: only message options are sent", async () => {
    await h.client().post("/projects", { name: "Other", generation: { temperature: 0.1, topP: 0.2, maxTokens: 99 } });
    h.script = [textReply("x"), textReply("y")];
    await h.chat({ content: "loose" });
    expect(genOf(h.llmBodies[0])).toEqual({});
    await h.chat({ content: "loose with options", options: { temperature: 1.2, topP: 0.7 } });
    expect(genOf(h.llmBodies[1])).toEqual({ temperature: 1.2, top_p: 0.7 });
  });

  it("side calls (auto-title) keep their own behaviour and never get the project's parameters", async () => {
    const c = h.client();
    const p = (await c.post("/projects", { name: "Titles", generation: { temperature: 1.5, topP: 0.3 } })).body;
    h.script = [textReply("answer")];
    const conv = convOf((await h.chat({ content: "名字是什麼", projectId: p.id })).events);
    h.llmBodies = [];
    h.script = [textReply("標題")];
    expect((await c.post(`/conversations/${conv}/auto-title`)).status).toBe(200);
    expect(h.llmBodies.length).toBe(1);
    expect(genOf(h.llmBodies[0])).toEqual({ max_tokens: 60 });
  });
});

describe("project generation: provider mapping of the resolved options", () => {
  const caps = { tools: true, reasoning: true };
  const toReq = (o: ReturnType<typeof resolveRunOptions>): ChatRequest => ({
    model: "m", messages: [{ role: "user", parts: [{ type: "text", text: "hi" }] }],
    ...(o.maxTokens ? { maxTokens: o.maxTokens } : {}),
    ...(o.temperature !== undefined ? { temperature: o.temperature } : {}),
    ...(o.topP !== undefined ? { topP: o.topP } : {}),
    ...(o.reasoning ? { reasoning: o.reasoning } : {}),
  });
  const body = (c: Omit<LlmConfig, "apiKey">, o: ReturnType<typeof resolveRunOptions>) => buildHttpRequest({ apiKey: "k", capabilities: caps, ...c } as LlmConfig, toReq(o)).body as any;

  it("thinking budget reaches Anthropic / Gemini; blank temperature / top_p are absent everywhere", () => {
    const o = resolveRunOptions(undefined, { reasoningBudgetTokens: 3000 });
    const a = body({ protocol: "anthropic", baseUrl: "https://api.anthropic.com" }, o);
    expect(a.thinking).toEqual({ type: "enabled", budget_tokens: 3000 });
    expect(a).not.toHaveProperty("temperature");
    expect(a).not.toHaveProperty("top_p");
    const g = body({ protocol: "gemini", baseUrl: "https://generativelanguage.googleapis.com" }, o);
    expect(g.generationConfig.thinkingConfig).toEqual({ includeThoughts: true, thinkingBudget: 3000 });
    expect(g.generationConfig).not.toHaveProperty("temperature");
    expect(g.generationConfig).not.toHaveProperty("topP");

    const r = body({ protocol: "openai", baseUrl: "https://api.openai.com/v1", openaiApi: "responses" }, resolveRunOptions(undefined, { reasoningEffort: "high", maxTokens: 900 }));
    expect(r.reasoning).toMatchObject({ effort: "high" });
    expect(r.max_output_tokens).toBe(900);
    expect(r).not.toHaveProperty("temperature");
    expect(r).not.toHaveProperty("top_p");
  });

  it("sampling values map to each protocol's field names", () => {
    const o = resolveRunOptions(undefined, { temperature: 0.2, topP: 0.9, maxTokens: 1234 });
    const a = body({ protocol: "anthropic", baseUrl: "https://api.anthropic.com" }, o);
    expect(a).toMatchObject({ temperature: 0.2, top_p: 0.9, max_tokens: 1234 });
    const g = body({ protocol: "gemini", baseUrl: "https://generativelanguage.googleapis.com" }, o);
    expect(g.generationConfig).toMatchObject({ temperature: 0.2, topP: 0.9, maxOutputTokens: 1234 });
    const oc = body({ protocol: "openai", baseUrl: "https://api.openai.com/v1" }, o);
    expect(oc).toMatchObject({ temperature: 0.2, top_p: 0.9, max_completion_tokens: 1234 });
  });
});

describe("project max output tokens per reply vs the run-level token budget", () => {
  it("the project's maxTokens is only sent per call; the full-mode token limit (input + output) still stops the run at the same point", async () => {
    const c = h.client();
    await c.req("PUT", "/permissions/mode", { scope: "global", mode: "full" });
    await c.req("PUT", "/settings/agent", { fullModeCaps: { maxSteps: null, maxTokens: 1000, maxCostUsd: null } });

    const runOnce = async (projectId?: string) => {
      h.llmBodies = [];
      // 2 × (400 + 200) = 1200 ≥ 1000 after the second step → stopped before a third model call
      h.script = [call("a", [400, 200]), call("b", [400, 200]), textReply("never")];
      const r = await h.chat({ content: "loop", ...(projectId ? { projectId } : {}) });
      return { done: lastEvent(r.events), calls: h.llmBodies.length, maxTokens: h.llmBodies.map((b) => b.max_tokens) };
    };

    const none = await runOnce();
    // a per-reply limit far above the run budget (and one far below it) changes nothing about when the run stops
    const big = (await c.post("/projects", { name: "Big", generation: { maxTokens: 500_000 } })).body;
    const small = (await c.post("/projects", { name: "Small", generation: { maxTokens: 50 } })).body;
    const withBig = await runOnce(big.id);
    const withSmall = await runOnce(small.id);

    for (const x of [none, withBig, withSmall]) {
      expect(x.done).toEqual({ type: "done", status: "completed", reason: "full_mode_token_cap", limit: 1000 });
      expect(x.calls).toBe(2);
    }
    expect(none.maxTokens).toEqual([undefined, undefined]);
    expect(withBig.maxTokens).toEqual([500_000, 500_000]);
    expect(withSmall.maxTokens).toEqual([50, 50]);
    // the run-level setting itself is untouched by project values
    expect((await c.get("/settings/agent")).body.fullModeCaps).toMatchObject({ maxTokens: 1000 });
  });
});
