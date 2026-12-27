/**
 * 0.4.3: compaction aligned with Codex / Claude Code / OpenCode and made visible.
 *  - trigger = provider-reported active context (input incl. cached + output) + estimate of what was appended since;
 *  - overflow recovery: a provider "prompt is too long" rejection compacts toward 70% and redoes the step once;
 *  - thrashing guard; failures are never silent: every attempt is a notice (SSE, run step, conversation log);
 *  - context usage of every model call (indicator + details), and the settings that decide it.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { builtinRegistry, type Tool } from "../src/agent/tools";
import { conversations, runSteps, runs } from "../src/db/schema";
import { contextOverflow } from "../src/llm";
import { keptUserMessages } from "../src/agent/context";
import { Harness, callsReply, convOf, errorReply, lastEvent, runIdOf, textReply, type Reply } from "./harness";

const probe: Tool = {
  name: "probe", description: "returns a long report", risk: "read",
  parameters: { type: "object", properties: { n: { type: "integer" } } },
  async execute(args: any) { return `report ${args?.n}: ${"lorem ".repeat(500)}`; },
};
const cjk: Tool = {
  name: "cjk", description: "returns long Chinese text", risk: "read",
  parameters: { type: "object", properties: {} },
  async execute() { return "這是一段很長的中文內容。".repeat(3000); }, // 36,000 characters ≈ 36,000 tokens
};
const h = new Harness({ tools: builtinRegistry().register(probe).register(cjk), guardsOff: true });

const call = (n: number, promptTokens: number): Reply => callsReply([{ id: `c${n}`, name: "probe", args: { n } }], [promptTokens, 10]);
/** Summarizer requests (no tools offered) get a summary; agent requests come from `agent`. */
const script = (agent: Reply[], summary: () => Reply = () => textReply("- Objective: probes\n- Next step: continue")) => {
  const queue = [...agent];
  return Array.from({ length: agent.length * 3 + 10 }, () => (body: any): Reply => (!body.tools?.length ? summary() : queue.shift() ?? textReply("done")));
};
const steps = async (runId: string) => (await h.t.database.db.select().from(runSteps).where(eq(runSteps.runId, runId))).sort((a, b) => a.seq - b.seq);
const notices = (evs: any[]) => evs.filter((e) => e.type === "compaction").map((e) => e.notice);
let provId = "";

async function setModel(contextLength: number | null) {
  await h.client().req("PUT", `/providers/${provId}/models`, { models: [{ modelId: "mock-1", capabilities: { tools: true, vision: true }, ...(contextLength ? { contextLength } : {}) }] });
}

beforeAll(async () => {
  await h.setup();
  provId = (await h.client().get("/providers")).body.find((p: any) => p.type === "llm").id;
});
afterAll(() => h.teardown());
beforeEach(async () => {
  h.script = [];
  h.llmBodies = [];
  const c = h.client();
  const s = (await c.get("/settings/memory")).body;
  await c.req("PUT", "/settings/memory", { ...s, compaction: { ...s.compaction, enabled: true, threshold: 0.9 } });
  await setModel(20_000); // effective window 20,000 → budget min(18,000, 20,000 − 3,000) = 17,000
});

describe("unit: overflow detection, kept user messages", () => {
  it("recognizes each provider's context-overflow rejection and parses sizes; other 400s are not overflows", () => {
    expect(contextOverflow({ message: "HTTP 400: prompt is too long: 208310 tokens > 200000 maximum", status: 400, code: "invalid_request_error" })).toEqual({ requested: 208310, max: 200000 });
    expect(contextOverflow({ message: "HTTP 400: input length and `max_tokens` exceed context limit: 188240 + 21333 > 200000, decrease input length or `max_tokens` and try again", status: 400 })).toEqual({ requested: 188240, max: 200000 });
    expect(contextOverflow({ message: "HTTP 400: This model's maximum context length is 128000 tokens. However, your messages resulted in 130123 tokens.", status: 400, code: "context_length_exceeded" })).toEqual({ requested: 130123, max: 128000 });
    expect(contextOverflow({ message: "HTTP 400: The input token count (1200000) exceeds the maximum number of tokens allowed (1048576).", status: 400, code: "INVALID_ARGUMENT" })).toEqual({ requested: 1200000, max: 1048576 });
    expect(contextOverflow({ message: "Request exceeds the model's context window", code: "invalid_request_error" })).toEqual({});
    // not overflows: output cap, rate limit, abort
    expect(contextOverflow({ message: "HTTP 400: max_tokens: 64000 > 32000, which is the maximum allowed number of output tokens for claude-opus-4-1", status: 400 })).toBeNull();
    expect(contextOverflow({ message: "HTTP 429: too many requests", status: 429 })).toBeNull();
    expect(contextOverflow({ message: "aborted", code: "aborted" })).toBeNull();
  });

  it("keeps the newest user messages of a summarized part verbatim within the budget (Codex-style)", () => {
    const u = (text: string) => ({ role: "user", parts: [{ type: "text" as const, text }] });
    const a = { role: "assistant", parts: [{ type: "text" as const, text: "reply" }] };
    expect(keptUserMessages([u("first request"), a, u("second request"), a], 100)).toBe("- first request\n- second request");
    expect(keptUserMessages([u("x".repeat(400)), a, u("second request"), a], 50)).toBe("- second request");
    expect(keptUserMessages([u("first"), a, u("pinned")], 100, 2)).toBe("- first");
    expect(keptUserMessages([u("first")], 0)).toBe("");
  });
});

describe("trigger from provider-reported usage", () => {
  it("compacts when the provider's count (not the small estimate) reaches the budget; notices + usage are visible live and after a reload", async () => {
    h.script = script([call(0, 1000), call(1, 2000), call(2, 16_990), textReply("all done", [5000, 10])]);
    const r = await h.chat({ content: "run three probes" });
    expect(lastEvent(r.events)).toMatchObject({ type: "done", status: "completed" });
    expect(r.events.some((e) => e.type === "compaction-start")).toBe(true);
    const [n] = notices(r.events);
    expect(n).toMatchObject({ ok: true, source: "auto", budget: 17_000, window: 20_000 });
    expect(n.beforeTokens).toBeGreaterThanOrEqual(17_000); // 16,990 + 10 output + the estimated tool result appended since
    expect(n.afterTokens).toBeLessThan(n.beforeTokens);
    expect(n.elidedMessages).toBeGreaterThan(0);
    // usage of every model call, live
    const usage = r.events.filter((e) => e.type === "context-usage").map((e: any) => e.usage);
    expect(usage.map((u) => u.tokens)).toEqual([1010, 2010, 17_000, 5010]);
    expect(usage[0]).toMatchObject({ window: 20_000, budget: 17_000, contextLength: 20_000, compactionEnabled: true, threshold: 0.9, step: 1 });

    // after a reload: the notice (anchored on the branch) and the latest usage come with the messages
    const conv = convOf(r.events);
    const m = (await h.client().get(`/conversations/${conv}/messages`)).body;
    expect(m.compactions).toHaveLength(1);
    expect(m.compactions[0].id).toBe(n.id);
    expect(m.messages.map((x: any) => x.id)).toContain(m.compactions[0].anchorId);
    expect(m.contextUsage).toMatchObject({ tokens: 5010, window: 20_000 });
    // step log (background polling / SSE tap) has the same
    const st = await steps(runIdOf(r.events));
    expect(st.filter((s) => s.kind === "compacted")).toHaveLength(1);
    expect(st.filter((s) => s.kind === "usage")).toHaveLength(4);
    // diagnostics: settings as they apply to the model, each call's usage
    const ctx = (await h.client().get(`/conversations/${conv}/context`)).body;
    expect(ctx.settings).toMatchObject({ window: 20_000, budget: 17_000, contextLength: 20_000, contextLengthKnown: true, compactionEnabled: true });
    expect(ctx.calls.map((u: any) => u.tokens)).toEqual([1010, 2010, 17_000, 5010]);
  });

  it("an attempt that cannot cut anything is a visible failed notice (nothing_to_cut), and the run still continues", async () => {
    h.script = script([call(0, 17_500), textReply("finished", [17_600, 10])]);
    const r = await h.chat({ content: "one huge probe" });
    expect(lastEvent(r.events)).toMatchObject({ type: "done", status: "completed" });
    const ns = notices(r.events);
    expect(ns).toHaveLength(1);
    expect(ns[0]).toMatchObject({ ok: false, reason: "nothing_to_cut", source: "auto" });
    expect((await steps(runIdOf(r.events))).some((s) => s.kind === "compaction_failed")).toBe(true);
  });

  it("a failing summarizer is a visible failed notice with its error (0.4.2 swallowed it), and the run continues", async () => {
    const talk = (n: number, p: number): Reply => ({
      sse: `data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: "assistant", content: `Step ${n}: ${"long reasoning text ".repeat(150)}` } }] })}\n\n`
        + callsReply([{ id: `s${n}`, name: "echo", args: { text: "ok" } }], [p, 10]).sse,
    });
    h.script = script([talk(0, 2000), talk(1, 3000), talk(2, 17_200), textReply("finished", [6000, 10])], () => errorReply(500, { error: { message: "summarizer exploded" } }));
    const r = await h.chat({ content: "talk a lot" });
    expect(lastEvent(r.events)).toMatchObject({ type: "done", status: "completed" });
    const ns = notices(r.events);
    expect(ns.length).toBeGreaterThan(0);
    expect(ns[0]).toMatchObject({ ok: false, reason: "summary_failed" });
    expect(ns[0].error).toContain("summarizer exploded");
  });

  it("compaction disabled: usage and diagnostics say so, nothing is compacted", async () => {
    const c = h.client();
    const s = (await c.get("/settings/memory")).body;
    await c.req("PUT", "/settings/memory", { ...s, compaction: { ...s.compaction, enabled: false } });
    await setModel(null);
    h.script = script([call(0, 200_000), textReply("finished", [200_000, 10])]);
    const r = await h.chat({ content: "no compaction please" });
    expect(notices(r.events)).toHaveLength(0);
    const u = r.events.find((e) => e.type === "context-usage") as any;
    expect(u.usage).toMatchObject({ compactionEnabled: false, contextLength: null, window: 128_000 });
    const ctx = (await c.get(`/conversations/${convOf(r.events)}/context`)).body;
    expect(ctx.settings).toMatchObject({ compactionEnabled: false, contextLengthKnown: false, contextLength: null, defaultContextTokens: 128_000 });
  });
});

describe("overflow recovery", () => {
  const tooLong = errorReply(400, { error: { type: "invalid_request_error", message: "prompt is too long: 30000 tokens > 20000 maximum" } });

  it("a 'prompt is too long' rejection compacts toward 70% and redoes the step once; the window is learned for an unknown model", async () => {
    await setModel(null); // unknown context length: default 128,000 → the budget is never reached by these small prompts
    h.script = script([call(0, 1000), call(1, 2000), tooLong, textReply("recovered", [4000, 10])]);
    const r = await h.chat({ content: "overflow please" });
    expect(lastEvent(r.events)).toMatchObject({ type: "done", status: "completed" });
    const [n] = notices(r.events);
    expect(n).toMatchObject({ source: "overflow", beforeTokens: 30_000, window: 20_000 });
    expect(n.elidedMessages ?? n.summarizedMessages).toBeGreaterThan(0);
    const run = (await h.t.database.db.select().from(runs).where(eq(runs.id, runIdOf(r.events))))[0];
    expect((run.checkpoint as any).learnedWindow).toBe(20_000);
    const ctx = (await h.client().get(`/conversations/${convOf(r.events)}/context`)).body;
    expect(ctx.settings).toMatchObject({ learnedWindow: 20_000, contextLengthKnown: true, window: 20_000 });
  });

  it("a second rejection after compacting is a visible error (context_overflow), never a silent loop", async () => {
    h.script = script([call(0, 1000), call(1, 2000), tooLong, tooLong]);
    const r = await h.chat({ content: "overflow twice" });
    expect(lastEvent(r.events)).toMatchObject({ type: "done", status: "failed", reason: "context_overflow" });
    const err = r.events.find((e) => e.type === "error") as any;
    expect(err.error.code).toBe("context_overflow");
    expect(err.error.message).toContain("prompt is too long");
  });
});

describe("thrashing guard", () => {
  it("stops with a clear error when the context refills to the limit right after compacting, several times in a row", async () => {
    h.script = script(Array.from({ length: 12 }, (_, i) => call(i, 17_500)));
    const r = await h.chat({ content: "keep probing", maxSteps: 50 });
    expect(lastEvent(r.events)).toMatchObject({ type: "done", status: "failed", reason: "compaction_thrashing" });
    const ns = notices(r.events);
    expect(ns.at(-1)).toMatchObject({ ok: false, reason: "thrashing" });
    expect(ns.filter((n) => n.elidedMessages || n.summarizedMessages)).toHaveLength(3);
    expect((r.events.find((e) => e.type === "error") as any).error.code).toBe("compaction_thrashing");
  });
});

describe("manual 壓縮現在 and tool-result token cap", () => {
  it("records a manual notice in the conversation log; refused while a run is active", async () => {
    await setModel(null);
    h.script = [textReply("A1")];
    const conv = convOf((await h.chat({ content: "short question one" })).events);
    h.script = [textReply("A2")];
    await h.chat({ conversationId: conv, content: "short question two" });
    h.script = [textReply("- summary of the two questions")];
    const c = h.client();
    const mc = await c.post(`/conversations/${conv}/compact`);
    expect(mc.body).toMatchObject({ compacted: true, summarizedMessages: 2, notice: { ok: true, source: "manual", summarizedMessages: 2, runId: null } });
    expect(mc.body.notice.beforeTokens).toBeGreaterThan(0);
    const m = (await c.get(`/conversations/${conv}/messages`)).body;
    expect(m.compactions.map((n: any) => n.source)).toEqual(["manual"]);
    expect(m.compactions[0].anchorId).toBe(m.conversation.activeLeafId);

    // a failing summarizer: a failed manual notice, no exception
    h.script = [errorReply(500, { error: { message: "helper down" } })];
    const bad = await c.post(`/conversations/${conv}/compact`);
    expect(bad.status).toBe(200);
    expect(bad.body.notice).toMatchObject({ ok: false, source: "manual" });

    const [row] = await h.t.database.db.insert(runs).values({ conversationId: conv, status: "running" }).returning();
    const busy = await c.post(`/conversations/${conv}/compact`);
    expect(busy.status).toBe(409);
    await h.t.database.db.update(runs).set({ status: "stopped" }).where(eq(runs.id, row.id));
    const [cv] = await h.t.database.db.select().from(conversations).where(eq(conversations.id, conv));
    expect(cv.compactionLog).toHaveLength(2);
  });

  it("caps a stored tool result by estimated tokens too, so CJK output is not ~4× larger than the character cap implies", async () => {
    h.script = [callsReply([{ id: "k1", name: "cjk", args: {} }]), textReply("ok")];
    const r = await h.chat({ content: "long chinese" });
    const tr = (await steps(runIdOf(r.events))).find((s) => s.kind === "tool_result")!.payload as any;
    const text = String(tr.result);
    expect(text.length).toBeLessThan(14_000);
    expect(text.length).toBeGreaterThan(12_000);
  });
});
